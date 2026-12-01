import { extension_settings, getContext } from '/scripts/extensions.js';
import { extension_prompt_roles, extension_prompt_types } from '/scripts/extension-prompts.js';
import { oai_settings } from '/scripts/openai.js';
import { getPresetManager } from '/scripts/preset-manager.js';
import { getWorldInfoPrompt } from '/scripts/world-info.js';
import { deleteMessage, resetChatSurfaceView } from '/script.js';
import { download, escapeHtml } from '/scripts/utils.js';
import {
    buildDeepRewritePrompt,
    buildSurgicalDeclichePrompt,
    parseDeepRewriteResponse,
    scanStoryCliches,
    validateDraftForRewrite,
} from './cliche-guard.js';
import {
    buildNovelStateTrailerPrompt,
    buildSingleCallContinuationContext,
    buildUnarchivedRecentChaptersBridge,
    isContinuedNovelFloor,
    resolveActiveAnchorChapter,
    resolveCurrentTargetChapterIndex,
} from './context-assembler.js';
import {
    extractNovelStateBlock,
    extractTimelineLoreItems,
    lookupLoreEntriesByName,
    parseChapterRangeSpec,
    parseNovelTxt,
    parseSupplementaryDatabase,
    parseSupplementaryDatabaseDetailed,
    searchCanonDatabaseCjk,
    stripNonStoryBlocks,
} from './parser.js';
import {
    auditAndRepairDirectorOutline,
    auditAndRepairMasterBlueprint,
    generateDirectorOutline,
    generateMasterBlueprint,
    resolveEffectiveVolumeCount,
    resolveLatestChapterAnchor,
} from './outline-director.js';
import {
    applyReaderBodyClasses,
    clearReadingProgress,
    closeWorkbench,
    mountReaderUi,
    openWorkbench,
    refreshReaderWidgets,
    scrollToChatFloor,
    updateBridgeStatusUi,
    updateLiveProgress,
} from './reader-ui.js';
import { connectRemoteBridge, disconnectRemoteBridge } from './remote-bridge.js';
import {
    applyExtractedStateToLedger,
    clearNovelData,
    createEmptyCanonDb,
    createEmptyLedger,
    deleteGlobalLorePack,
    hasStoryBlueprint,
    listAvailableTavernWorldbooks,
    listGlobalLorePacks,
    loadActiveLoreBundle,
    loadCanonDb,
    loadLedger,
    loadNovelData,
    loadTavernWorldbookRawJson,
    mergeArchivedDataIntoLedger,
    normalizeNarrativeConfig,
    normalizeStoryBlueprint,
    normalizeTimelineRole,
    pruneLedgerAfterChapter,
    reindexNovelChapters,
    resolveBookTitle,
    saveCanonDb,
    saveGlobalLorePack,
    saveLedger,
    saveNovelData,
    syncWorldUpdatesToTavernLorebook,
} from './storage.js';
import {
    detectNovelNarrativeStructure,
    generateVolumeRecapAndAudit,
    rerunArchiveBatches,
    runStoryAndCharacterArchivePipeline,
    summarizeMissingChaptersBatch,
    summarizeSingleChapterState,
    synthesizeArchiveFromBatches,
} from './story-archiver.js';
import {
    buildDistillationPresetMessages,
    compressAndDeoverfitStyleCard,
    createAbortError,
    generateCustomStyleCard,
    isAbortError,
    runStyleDistillationPipeline,
    throwIfAborted,
} from './style-distiller.js';

const SETTINGS_KEY = 'novel_continuation';
const EXTENSION_PROMPT_TAG = 'novel_continuation_golden_context';
const EXTENSION_PROMPT_TRAILER_TAG = 'novel_continuation_state_trailer';
const BUNDLED_PURE_PRESET_NAME = 'TT小说续写专用-纯净版';
const BUNDLED_PURE_PRESET_URL = new URL('./presets/novel-continuation-pure.json', import.meta.url);

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    immersiveMode: true,
    hideUserFloors: true,
    hideReasoning: true,
    authorMode: true,
    foldUserOutlineFloors: true,
    enableAutoStateBlock: true,
    autoFallbackChapterSummary: true,
    syncToWorldInfo: true,
    mountAnchorChapters: 3,
    distillRounds: 2,
    distillPresetName: '__current__',
    bgApiMode: 'tavern',
    bgCustomApiUrl: '',
    bgCustomApiKey: '',
    bgCustomApiModel: '',
    bgCustomApiModelsCache: [],
    bgCustomTemperature: 0.7,
    autoDeepRewrite: false,
    rewriteModelMode: 'bg',
    rewriteTavernModel: '',
    rewriteCustomApiUrl: '',
    rewriteCustomApiKey: '',
    rewriteCustomApiModel: '',
    rewriteCustomApiModelsCache: [],
    clicheBlacklist: '',
    maxOriginalHits: 3,
    maxCanonHits: 4,
    maxRecentSummaries: 6,
    remoteBridgeUrl: '',
});

function getSettings() {
    if (!extension_settings[SETTINGS_KEY]) {
        extension_settings[SETTINGS_KEY] = { ...DEFAULT_SETTINGS };
    }
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (extension_settings[SETTINGS_KEY][k] === undefined) {
            extension_settings[SETTINGS_KEY][k] = v;
        }
    }
    return extension_settings[SETTINGS_KEY];
}

function saveExtensionSettings() {
    getContext()?.saveSettingsDebounced?.();
}

/**
 * Global generation interceptor registered in `manifest.json`.
 * Assembles the Single-Call Golden Context (`depth = 1`) and the dedicated `<novel_state>` / `<hooks>`
 * trailer (`depth = 0`) in local memory (<5ms, 0 extra API calls).
 */
globalThis.novelContinuation_interceptGeneration = async function (chat, _contextSize, _abort, type) {
    const settings = getSettings();
    const context = getContext();
    if (!settings.enabled || type === 'quiet' || type === 'impersonate') {
        context?.setExtensionPrompt?.(EXTENSION_PROMPT_TAG, '', extension_prompt_types.NONE, 0);
        context?.setExtensionPrompt?.(EXTENSION_PROMPT_TRAILER_TAG, '', extension_prompt_types.NONE, 0);
        return;
    }

    try {
        const [novelData, ledger, canonDb] = await Promise.all([loadNovelData(), loadLedger(), loadCanonDb()]);
        const loreBundle = await loadActiveLoreBundle(ledger, canonDb);
        const isRecastMode = Boolean(ledger?.narrativeConfig?.recast?.enabled && novelData?.chapters?.length);

        // In Recast Mode, strip original cutoff floors from the outgoing prompt so the LLM never
        // confuses the original novel's ending with the current Chapter-N recast sequence.
        // In standard continuation mode, keep the latest `mountAnchorChapters` (default 3, up to 20)
        // merged into ONE continuous assistant message so preset processors never truncate earlier anchors.
        if (Array.isArray(chat)) {
            const origPositions = [];
            chat.forEach((m, idx) => {
                if (m?.extra?.novelContinuationOrigin === 'original') {
                    origPositions.push(idx);
                }
            });
            if (origPositions.length > 0) {
                if (isRecastMode) {
                    for (let i = origPositions.length - 1; i >= 0; i -= 1) {
                        chat.splice(origPositions[i], 1);
                    }
                } else {
                    const anchorLimit = Math.max(1, Math.min(20, Number(settings.mountAnchorChapters) || 3));
                    const keptPositions = origPositions.slice(-anchorLimit);
                    const firstKeptPos = keptPositions[0];
                    const mergedText = keptPositions
                        .map(pos => String(chat[pos]?.mes || '').trim())
                        .filter(Boolean)
                        .join('\n\n---\n\n');
                    const lastKeptMsg = chat[keptPositions[keptPositions.length - 1]];
                    const mergedOrigMsg = {
                        ...lastKeptMsg,
                        mes: mergedText,
                        extra: {
                            ...(lastKeptMsg?.extra || {}),
                            novelContinuationOrigin: 'original',
                            novelMergedChapterCount: keptPositions.length,
                        },
                    };
                    const removeSet = new Set(origPositions.filter(pos => pos !== firstKeptPos));
                    chat[firstKeptPos] = mergedOrigMsg;
                    for (let i = chat.length - 1; i >= 0; i -= 1) {
                        if (removeSet.has(i)) {
                            chat.splice(i, 1);
                        }
                    }
                }
            }
        }

        const hasExternalLwbSummary = Boolean(
            context?.extensionPrompts?.LittleWhiteBox_StorySummary?.value
            && String(context.extensionPrompts.LittleWhiteBox_StorySummary.value).trim(),
        );
        const promptBlock = buildSingleCallContinuationContext({
            chat,
            novelData,
            ledger,
            canonDb,
            loreBundle,
            settings,
            generationType: type || 'normal',
            hasExternalLwbSummary,
        });
        const trailerBlock = buildNovelStateTrailerPrompt({
            chat,
            novelData,
            ledger,
            settings,
            generationType: type || 'normal',
        });

        if (promptBlock) {
            if (settings.authorMode !== false) {
                context?.setExtensionPrompt?.('PERSONA_DESCRIPTION', '', extension_prompt_types.NONE, 0);

                if (Array.isArray(chat) && (type === 'swipe' || type === 'regenerate')) {
                    const lastInLiveChat = Array.isArray(context?.chat) ? context.chat[context.chat.length - 1] : null;
                    const archivedOutline = String(lastInLiveChat?.extra?.novelAuthorOutline || '').trim();
                    const coreEndsWithUser = chat.length > 0 && Boolean(chat[chat.length - 1]?.is_user);
                    if (archivedOutline && !coreEndsWithUser) {
                        chat.push({
                            name: context?.name1 || '作者',
                            is_user: true,
                            is_system: false,
                            mes: archivedOutline,
                        });
                    }
                }

                if (Array.isArray(chat)) {
                    for (const msg of chat) {
                        if (msg?.is_user && typeof msg.mes === 'string' && msg.mes.trim() && !msg.mes.startsWith('【作者/总编')) {
                            msg.mes = `【作者/总编的本章执笔大纲指令（仅供AI遵照执笔，非剧中人台词，剧情中不存在玩家或{{user}}角色）】：\n${msg.mes.trim()}`;
                        }
                    }
                }
            }

            const lastMsgIsUser = Array.isArray(chat) && chat.length > 0 && Boolean(chat[chat.length - 1]?.is_user);
            const injectDepth = lastMsgIsUser ? 1 : 0;
            context?.setExtensionPrompt?.(
                EXTENSION_PROMPT_TAG,
                promptBlock,
                extension_prompt_types.IN_CHAT,
                injectDepth,
                false,
                extension_prompt_roles.SYSTEM,
            );
            if (trailerBlock) {
                context?.setExtensionPrompt?.(
                    EXTENSION_PROMPT_TRAILER_TAG,
                    trailerBlock,
                    extension_prompt_types.IN_CHAT,
                    0,
                    false,
                    extension_prompt_roles.SYSTEM,
                );
            } else {
                context?.setExtensionPrompt?.(EXTENSION_PROMPT_TRAILER_TAG, '', extension_prompt_types.NONE, 0);
            }
        } else {
            context?.setExtensionPrompt?.(EXTENSION_PROMPT_TAG, '', extension_prompt_types.NONE, 0);
            context?.setExtensionPrompt?.(EXTENSION_PROMPT_TRAILER_TAG, '', extension_prompt_types.NONE, 0);
        }
    } catch (error) {
        console.warn('[小说续写阅读器] 组装单次上下文时出错：', error);
    }
};

function isNovelProjectActive(novelData, ledger) {
    return Boolean(
        novelData?.chapters?.length
        || hasStoryBlueprint(ledger?.storyBlueprint)
        || ledger?.characters?.length
        || ledger?.chronicle?.length
        || ledger?.summaries?.length
        || ledger?.styleProfile?.styleCard,
    );
}

function scheduleFoldPrecedingUserOutlineFloor(msgRef) {
    setTimeout(async () => {
        const settings = getSettings();
        if (!settings.enabled || settings.authorMode === false || settings.foldUserOutlineFloors === false) return;

        const context = getContext();
        const chat = context?.chat;
        if (!Array.isArray(chat)) return;

        const currentIdx = chat.indexOf(msgRef);
        if (currentIdx < 1) return;
        if (!String(msgRef?.mes || '').trim()) return;

        const prevMsg = chat[currentIdx - 1];
        if (!prevMsg?.is_user) return;

        const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
        if (!isNovelProjectActive(novelData, ledger)) return;

        msgRef.extra = msgRef.extra || {};
        if (typeof prevMsg.mes === 'string' && prevMsg.mes.trim()) {
            msgRef.extra.novelAuthorOutline = prevMsg.mes.trim();
        }

        try {
            await deleteMessage(currentIdx - 1, undefined, false);
            await refreshReaderWidgets();
        } catch (err) {
            console.warn('[小说续写阅读器] 自动折叠用户大纲楼层失败：', err);
        }
    }, 260);
}

async function persistExtractedChapterState({
    msg,
    floorIndex,
    swipeId,
    extracted,
    chapterIndex,
    novelData,
    settings,
}) {
    if (!msg || !extracted?.hasState) return;
    const stateRecord = {
        chapterIndex,
        summary: extracted.summary,
        worldUpdates: extracted.worldUpdates || [],
        appearanceUpdates: extracted.appearanceUpdates || [],
        hooks: extracted.hooks || [],
        refCursor: extracted.refCursor ?? null,
        recastCursor: extracted.recastCursor ?? null,
    };
    msg.extra = msg.extra || {};
    msg.extra.novelContinuationState = stateRecord;
    msg.extra.novelContinuationStateBySwipe = msg.extra.novelContinuationStateBySwipe || {};
    msg.extra.novelContinuationStateBySwipe[swipeId] = stateRecord;

    const pureStoryText = stripNonStoryBlocks(msg.mes || '').replace(/<\/?game>/gi, '').trim();
    const firstLine = pureStoryText.split('\n').map(l => l.trim()).find(Boolean) || `第 ${chapterIndex} 章`;
    const chapterTitle = firstLine.replace(/^#+\s*/, '').slice(0, 40);

    await applyExtractedStateToLedger(stateRecord, chapterIndex, chapterTitle, floorIndex);

    if (settings?.syncToWorldInfo && stateRecord.worldUpdates.length > 0) {
        try {
            await syncWorldUpdatesToTavernLorebook(novelData?.title, stateRecord.worldUpdates, chapterIndex);
        } catch (err) {
            console.warn('[小说续写阅读器] 同步至酒馆世界书失败：', err);
        }
    }
}

const fallbackSummaryInFlight = new Set();

async function runFallbackSingleChapterSummary(msgRef, chapterIndex) {
    if (!msgRef || fallbackSummaryInFlight.has(msgRef)) return;
    const settings = getSettings();
    if (!settings.enabled || !settings.enableAutoStateBlock || !settings.autoFallbackChapterSummary) return;

    const context = getContext();
    const chat = context?.chat;
    if (!Array.isArray(chat)) return;
    const liveFloorIdx = chat.indexOf(msgRef);
    if (liveFloorIdx < 0) return;

    const swipeId = Number.isFinite(msgRef.swipe_id) ? msgRef.swipe_id : 0;
    if (msgRef.extra?.novelContinuationStateBySwipe?.[swipeId]?.summary) return;

    const draftCheck = validateDraftForRewrite(msgRef.mes || '');
    if (!draftCheck.ok) return;

    let caller;
    try {
        caller = createPresetModelCaller();
    } catch {
        return;
    }

    fallbackSummaryInFlight.add(msgRef);
    try {
        const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
        const pureStoryText = draftCheck.storyText;
        const firstLine = pureStoryText.split('\n').map(l => l.trim()).find(Boolean) || `第 ${chapterIndex} 章`;
        const chapterTitle = firstLine.replace(/^#+\s*/, '').slice(0, 40);

        const extracted = await summarizeSingleChapterState({
            novelTitle: resolveBookTitle(novelData, ledger),
            chapterIndex,
            chapterTitle,
            chapterText: pureStoryText,
            ledger,
            callModel: caller.callModel,
        });
        const currentFloorIdx = chat.indexOf(msgRef);
        if (currentFloorIdx < 0) return;
        const curSwipeId = Number.isFinite(msgRef.swipe_id) ? msgRef.swipe_id : 0;
        await persistExtractedChapterState({
            msg: msgRef,
            floorIndex: currentFloorIdx,
            swipeId: curSwipeId,
            extracted,
            chapterIndex,
            novelData,
            settings,
        });
        await context.saveChat?.();
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
    } catch (err) {
        console.warn(`[小说续写阅读器] 第 ${chapterIndex} 章兜底自动总结跳过：`, err?.message || err);
    } finally {
        fallbackSummaryInFlight.delete(msgRef);
    }
}

async function onMessageReceived(messageId, type) {
    const settings = getSettings();
    if (!settings.enabled || type === 'first_message' || type === 'impersonate' || type === 'quiet') return;

    const context = getContext();
    const chat = context?.chat;
    if (!Array.isArray(chat) || !chat[messageId]) return;

    const msg = chat[messageId];
    if (msg.is_user || msg.is_system) return;

    const [novelData, ledgerForIndex] = await Promise.all([loadNovelData(), loadLedger()]);
    const excludeFlashback = ledgerForIndex?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
    const recastCfg = ledgerForIndex?.narrativeConfig?.recast || null;
    msg.extra = msg.extra || {};
    if (!msg.extra.novelContinuationOrigin) {
        msg.extra.novelContinuationOrigin = 'continued';
    }

    const chapterIndex = Number(msg.extra.novelChapterIndex)
        || Math.max(1, resolveCurrentTargetChapterIndex(chat, novelData, true, excludeFlashback, recastCfg));
    msg.extra.novelChapterIndex = chapterIndex;

    const projectActive = isNovelProjectActive(novelData, ledgerForIndex);
    const shouldFoldUserOutline = Boolean(
        projectActive
        && settings.authorMode !== false
        && settings.foldUserOutlineFloors !== false
        && type !== 'continue',
    );

    const extracted = extractNovelStateBlock(msg.mes);
    if (extracted.hasState) {
        msg.mes = extracted.cleanText;
        const swipeId = Number.isFinite(msg.swipe_id) ? msg.swipe_id : 0;
        if (Array.isArray(msg.swipes) && msg.swipes[swipeId] !== undefined) {
            msg.swipes[swipeId] = extracted.cleanText;
        }

        context.updateMessageBlock?.(messageId, msg);
        await persistExtractedChapterState({
            msg,
            floorIndex: messageId,
            swipeId,
            extracted,
            chapterIndex,
            novelData,
            settings,
        });
    }

    // Synchronously capture preceding user outline before any async fold timer deletes that floor
    if (messageId >= 1 && chat[messageId - 1]?.is_user && typeof chat[messageId - 1].mes === 'string' && chat[messageId - 1].mes.trim()) {
        msg.extra.novelAuthorOutline = chat[messageId - 1].mes.trim();
    }

    // 0-API local cliché scan right after generation completes
    const clicheScan = scanStoryCliches(msg.mes, settings.clicheBlacklist);
    msg.extra.novelClicheHits = clicheScan.totalHits;

    await context.saveChat?.();
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();

    if (clicheScan.totalHits > 0 && !settings.autoDeepRewrite) {
        globalThis.toastr?.info?.(
            `第 ${chapterIndex} 章检测到 ${clicheScan.totalHits} 处八股词（${clicheScan.uniqueTerms.slice(0, 3).join('、')}），可在「工作台 → 精修重塑」一键处理`,
            '小说续写阅读器',
        );
    }

    if (shouldFoldUserOutline) {
        scheduleFoldPrecedingUserOutlineFloor(msg);
    }

    // Optional Auto Deep Diagnosis & Rewrite (strictly gated by empty/refusal validation + re-entry lock)
    let scheduledAutoRewrite = false;
    if (settings.autoDeepRewrite && projectActive && type !== 'continue') {
        const swipeId = Number.isFinite(msg.swipe_id) ? msg.swipe_id : 0;
        const doneMap = msg.extra.novelDeepRewrittenSwipes || {};
        if (!doneMap[swipeId] && !deepRewriteInFlight) {
            const draftCheck = validateDraftForRewrite(msg.mes);
            if (!draftCheck.ok) {
                updateLiveProgress('cliche', {
                    isRunning: false,
                    isError: true,
                    text: `已跳过第 ${chapterIndex} 章自动重塑：${draftCheck.reason}`,
                });
                globalThis.toastr?.warning?.(`${draftCheck.reason}`, '小说续写阅读器');
            } else {
                scheduledAutoRewrite = true;
                setTimeout(() => {
                    void runDeepRewriteLatestTask({ targetMsgRef: msg, triggerSource: 'auto' });
                }, 360);
            }
        }
    }

    // Fallback 1-call auto-summary if the chapter omitted `<novel_state>` and isn't about to be deep-rewritten
    if (
        !scheduledAutoRewrite
        && !extracted.hasState
        && settings.enableAutoStateBlock
        && settings.autoFallbackChapterSummary
        && projectActive
        && type !== 'continue'
    ) {
        const draftCheck = validateDraftForRewrite(msg.mes);
        if (draftCheck.ok) {
            setTimeout(() => {
                void runFallbackSingleChapterSummary(msg, chapterIndex);
            }, 420);
        }
    }
}

async function onMessageSwiped(messageId) {
    const settings = getSettings();
    if (!settings.enabled) return;
    const context = getContext();
    const msg = context?.chat?.[messageId];
    if (!msg || msg.is_user) return;

    const swipeId = Number.isFinite(msg.swipe_id) ? msg.swipe_id : 0;
    const swipeState = msg.extra?.novelContinuationStateBySwipe?.[swipeId];
    const chapterIndex = Number(msg.extra?.novelChapterIndex);
    if (swipeState && chapterIndex > 0) {
        msg.extra.novelContinuationState = swipeState;
        const pureStoryText = stripNonStoryBlocks(String(msg.mes || '')).replace(/<\/?game>/gi, '').trim();
        const firstLine = pureStoryText.split('\n').map(l => l.trim()).find(Boolean) || `第 ${chapterIndex} 章`;
        const chapterTitle = firstLine.replace(/^#+\s*/, '').slice(0, 40);
        await applyExtractedStateToLedger(swipeState, chapterIndex, chapterTitle, messageId);
        if (settings.syncToWorldInfo && swipeState.worldUpdates?.length > 0) {
            const novelData = await loadNovelData();
            await syncWorldUpdatesToTavernLorebook(novelData?.title, swipeState.worldUpdates, chapterIndex);
        }
    }
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
}

function createOriginalChapterFloor(ch, charName) {
    const formatted = `### ${ch.title}\n\n${ch.content}`;
    return {
        name: charName,
        is_user: false,
        is_system: false,
        send_date: Date.now(),
        mes: formatted,
        swipes: [formatted],
        swipe_id: 0,
        extra: {
            novelContinuationOrigin: 'original',
            novelChapterIndex: ch.index,
            novelChapterTitle: ch.title,
        },
    };
}

function createBookCoverFloor(novelData, maxChapter, charName) {
    const sampleTitle = novelData.chapters?.[0]?.title || '';
    const unit = /节\s*$/.test(sampleTitle.trim()) ? '节' : '章';
    const text = `**《${novelData.title}》**\n\n共 ${novelData.totalChapters} ${unit} · 当前夺舍节点：第 ${maxChapter} ${unit}（楼层 #1 ~ #${maxChapter} 与原著第 1 ~ ${maxChapter} ${unit} 一一对应）`;
    return {
        name: charName,
        is_user: false,
        is_system: true,
        send_date: Date.now(),
        mes: text,
        swipes: [text],
        swipe_id: 0,
        extra: {
            novelContinuationOrigin: 'cover',
            isSmallSys: true,
        },
    };
}

async function mountOriginalAnchorChaptersToChat(novelData, upToChapterIndex, { focusChapterIndex = null } = {}) {
    const context = getContext();
    if (!context || !Array.isArray(context.chat) || !novelData?.chapters?.length) return;

    const settings = getSettings();
    const maxChapter = Math.min(novelData.chapters.length, Math.max(1, upToChapterIndex));
    const focusTarget = focusChapterIndex
        ? Math.min(maxChapter, Math.max(1, focusChapterIndex))
        : maxChapter;
    const ledgerForMount = await loadLedger();
    const excludeFlashback = ledgerForMount?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
    const selectedChapters = novelData.chapters.filter(c => {
        if (!c || c.index < 1 || c.index > maxChapter) return false;
        if (c.timelineRole === 'skip' || c.timelineRole === 'reference') return false;
        if (excludeFlashback && c.timelineRole === 'flashback') return false;
        return true;
    });

    const continuedTail = context.chat.filter(
        (m, idx) => m?.extra?.novelContinuationOrigin === 'continued' || (idx > 0 && m?.is_user),
    );
    const charName = context.name2 || novelData.title || '原著';
    const coverFloor = createBookCoverFloor(novelData, maxChapter, charName);
    const originalFloors = selectedChapters.map(ch => createOriginalChapterFloor(ch, charName));

    context.chat.length = 0;
    context.chat.push(coverFloor);
    for (const floor of [...originalFloors, ...continuedTail]) {
        context.chat.push(floor);
    }

    if (context.chatMetadata) {
        context.chatMetadata.tainted = true;
    }
    try {
        await context.saveMetadata?.();
        await context.saveChat?.();
    } catch {
        // Ignore save errors on welcome screen
    }
    try {
        resetChatSurfaceView?.({ includeAuxiliary: true });
    } catch {
        // Ignore if surface not initialized
    }
    await context.printMessages?.();
    applyReaderBodyClasses(settings);

    const targetFloorIdx = context.chat.findIndex(
        f => f?.extra?.novelContinuationOrigin === 'original' && f?.extra?.novelChapterIndex === focusTarget,
    );
    if (targetFloorIdx >= 0) {
        await scrollToChatFloor(targetFloorIdx);
    } else if (context.chat.length > 1) {
        await scrollToChatFloor(context.chat.length - 1);
    }
}

async function handleViewOriginalChapter(targetChapterIndex) {
    const novelData = await loadNovelData();
    if (!novelData) return;

    const context = getContext();
    const chat = context?.chat || [];
    const existingFloorIdx = chat.findIndex(
        m => m?.extra?.novelContinuationOrigin === 'original' && Number(m?.extra?.novelChapterIndex) === targetChapterIndex,
    );

    novelData.viewingChapterIndex = targetChapterIndex;
    await saveNovelData(novelData);

    if (existingFloorIdx >= 0) {
        await scrollToChatFloor(existingFloorIdx);
        await refreshReaderWidgets();
        return;
    }

    const cutoff = Number(novelData.cutoffChapterIndex || novelData.totalChapters);
    const upTo = Math.max(cutoff, targetChapterIndex);
    await mountOriginalAnchorChaptersToChat(novelData, upTo, { focusChapterIndex: targetChapterIndex });
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
}

async function restoreNovelFloorsIfNeeded() {
    const settings = getSettings();
    if (!settings.enabled) return;
    const context = getContext();
    if (!Array.isArray(context?.chat)) return;

    const hasOriginalFloors = context.chat.some(m => m?.extra?.novelContinuationOrigin === 'original');
    if (hasOriginalFloors) return;

    const hasUserMessages = context.chat.some(m => m?.is_user);
    if (context.chat.length > 1 || hasUserMessages) return;

    const novelData = await loadNovelData();
    if (!novelData?.chapters?.length) return;

    const cutoff = novelData.cutoffChapterIndex || novelData.totalChapters;
    const focusChapter = novelData.viewingChapterIndex || cutoff;
    await mountOriginalAnchorChaptersToChat(novelData, cutoff, { focusChapterIndex: focusChapter });
}

async function handleCutoffFromChapter(targetChapterIndex) {
    const novelData = await loadNovelData();
    if (!novelData) return;

    const context = getContext();
    const hasAiFloors = Array.isArray(context?.chat) && context.chat.some(
        m => m?.extra?.novelContinuationOrigin === 'continued',
    );

    if (hasAiFloors) {
        const clearAi = window.confirm(
            `即将从【第 ${targetChapterIndex} 章】开始夺舍重续（第 1~${targetChapterIndex} 章全部导入聊天，第 ${targetChapterIndex + 1} 章及之后的原著将被自动屏蔽防剧透）。\n\n是否同时清空当前聊天里已生成的旧续写楼层，从第 ${targetChapterIndex} 章干净重续？`,
        );
        if (clearAi && Array.isArray(context?.chat)) {
            const kept = context.chat.filter(m => m?.extra?.novelContinuationOrigin === 'original');
            context.chat.length = 0;
            kept.forEach(m => context.chat.push(m));
        }
    }

    novelData.cutoffChapterIndex = targetChapterIndex;
    novelData.viewingChapterIndex = targetChapterIndex;
    await saveNovelData(novelData);
    await pruneLedgerAfterChapter(targetChapterIndex);
    clearReadingProgress();
    await mountOriginalAnchorChaptersToChat(novelData, targetChapterIndex, { focusChapterIndex: targetChapterIndex });
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    globalThis.toastr?.success?.(
        `已截断至第 ${targetChapterIndex} 章，现在可直接往下续写！`,
        '小说续写阅读器',
    );
}

/* ==========================================================================
   Shared Model, Preset Resolution & Background LLM Caller (Single Path!)
   ========================================================================== */
function getActiveApiModelLabel() {
    try {
        const src = String(oai_settings?.chat_completion_source || '').trim();
        const modelMap = {
            custom: oai_settings?.custom_model,
            openai: oai_settings?.openai_model,
            claude: oai_settings?.claude_model,
            makersuite: oai_settings?.google_model,
            vertexai: oai_settings?.vertexai_model,
            openrouter: oai_settings?.openrouter_model,
            deepseek: oai_settings?.deepseek_model,
            xai: oai_settings?.xai_model,
            groq: oai_settings?.groq_model,
            mistralai: oai_settings?.mistralai_model,
        };
        const model = String(modelMap[src] || oai_settings?.custom_model || oai_settings?.openai_model || '').trim();
        if (src && model) return `${src} / ${model}`;
        if (model) return model;
        if (src) return src;
    } catch {
        // Ignore if oai_settings unavailable
    }
    return '当前酒馆已连接模型';
}

function getAvailableOpenAiPresetNames() {
    try {
        const pm = getPresetManager('openai');
        const names = pm?.getAllPresets?.();
        return Array.isArray(names) ? names.filter(n => typeof n === 'string' && n.trim()) : [];
    } catch {
        return [];
    }
}

async function loadBundledPureNovelPreset() {
    const response = await fetch(BUNDLED_PURE_PRESET_URL.href, { cache: 'no-cache' });
    if (!response.ok) {
        throw new Error(`无法读取插件内置预设文件（HTTP ${response.status}）`);
    }
    const presetObj = await response.json();
    if (!presetObj || !Array.isArray(presetObj.prompts) || !Array.isArray(presetObj.prompt_order)) {
        throw new Error('插件内置预设 JSON 格式异常（缺少 prompts 或 prompt_order）');
    }
    return presetObj;
}

async function installBundledPureNovelPreset() {
    const pm = getPresetManager('openai');
    if (!pm || typeof pm.savePreset !== 'function') {
        throw new Error('未检测到对话补全（Chat Completion）预设管理器，请确认当前主 API 模式支持预设');
    }

    const presetObj = await loadBundledPureNovelPreset();
    const existingVal = pm.findPreset?.(BUNDLED_PURE_PRESET_NAME);
    const alreadyExists = existingVal !== undefined && existingVal !== null && String(existingVal) !== '';
    if (alreadyExists) {
        const confirmed = window.confirm(
            `酒馆中已存在预设「${BUNDLED_PURE_PRESET_NAME}」。\n是否用插件内置最新版覆盖并立即启用？（不会改动你的 API 地址、密钥或当前模型）`,
        );
        if (!confirmed) {
            return { cancelled: true, name: BUNDLED_PURE_PRESET_NAME };
        }
    }

    const context = getContext();
    const ev = context?.eventSource;
    const afterEvent = context?.eventTypes?.OAI_PRESET_CHANGED_AFTER;
    let settled = false;
    let resolveApplied = null;
    const onApplied = () => {
        if (settled) return;
        settled = true;
        resolveApplied?.();
    };
    const appliedPromise = (ev && afterEvent)
        ? new Promise((resolve) => {
            resolveApplied = resolve;
            ev.on?.(afterEvent, onApplied);
        })
        : Promise.resolve();

    try {
        const importReadyEvent = context?.eventTypes?.OAI_PRESET_IMPORT_READY;
        if (ev && importReadyEvent) {
            await ev.emit?.(importReadyEvent, { data: presetObj, presetName: BUNDLED_PURE_PRESET_NAME });
        }
        await pm.savePreset(BUNDLED_PURE_PRESET_NAME, presetObj);
        if (ev && afterEvent) {
            await Promise.race([
                appliedPromise,
                new Promise(resolve => setTimeout(resolve, 350)),
            ]);
        }
    } finally {
        if (ev && afterEvent) {
            ev.removeListener?.(afterEvent, onApplied);
        }
    }

    const settings = getSettings();
    settings.distillPresetName = '__current__';
    saveExtensionSettings();
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    globalThis.toastr?.success?.(
        `已导入并启用专用预设「${BUNDLED_PURE_PRESET_NAME}」（已保留原有 API 连接与模型配置）`,
        '小说续写阅读器',
    );
    return { cancelled: false, name: BUNDLED_PURE_PRESET_NAME };
}

async function exportBundledPureNovelPreset() {
    const presetObj = await loadBundledPureNovelPreset();
    await download(
        JSON.stringify(presetObj, null, 4),
        `${BUNDLED_PURE_PRESET_NAME}.json`,
        'application/json',
    );
}

function resolveSelectedDistillationPreset(presetSelection) {
    const selected = String(presetSelection ?? '').trim();
    if (!selected) {
        return { presetObj: null, label: '不使用预设（纯净直连）', isActivePreset: false };
    }

    const pm = getPresetManager('openai');
    const activeName = String(pm?.getSelectedPresetName?.() || oai_settings?.preset_settings_openai || '').trim();
    if (selected === '__current__' || (activeName && selected === activeName)) {
        if (Array.isArray(oai_settings?.prompts) && oai_settings.prompts.length > 0) {
            return {
                presetObj: oai_settings,
                label: activeName ? `当前酒馆预设：${activeName}` : '当前酒馆预设',
                isActivePreset: true,
            };
        }
        if (selected === '__current__') {
            return { presetObj: null, label: '不使用预设（当前非对话补全预设）', isActivePreset: false };
        }
    }

    let rawPreset = pm?.getCompletionPresetByName?.(selected);
    if (typeof rawPreset === 'string') {
        try {
            rawPreset = JSON.parse(rawPreset);
        } catch {
            rawPreset = null;
        }
    }
    if (!rawPreset || !Array.isArray(rawPreset.prompts)) {
        throw new Error(`未找到所选预设「${selected}」，请在「工作台 → 设置」中重新选择`);
    }
    return { presetObj: rawPreset, label: selected, isActivePreset: false };
}

function normalizeCustomApiBaseUrl(rawUrl) {
    return String(rawUrl || '')
        .trim()
        .replace(/\/chat\/completions\/?$/i, '')
        .replace(/\/models\/?$/i, '')
        .replace(/\/+$/, '');
}

function extractChatCompletionText(data) {
    if (!data) return '';
    if (typeof data === 'string') return data;
    if (data.error) {
        const msg = typeof data.error === 'string'
            ? data.error
            : (data.error.message || JSON.stringify(data.error));
        throw new Error(msg);
    }
    const msgContent = data?.choices?.[0]?.message?.content;
    if (typeof msgContent === 'string') return msgContent;
    if (Array.isArray(msgContent)) {
        return msgContent.map(part => (typeof part === 'string' ? part : (part?.text || ''))).join('');
    }
    if (typeof data?.choices?.[0]?.text === 'string') return data.choices[0].text;
    if (Array.isArray(data?.content)) {
        return data.content.map(part => part?.text || '').join('');
    }
    if (typeof data?.content === 'string') return data.content;
    return '';
}

const activeTaskControllers = new Map();

function beginBackgroundTaskController(taskKey) {
    const prev = activeTaskControllers.get(taskKey);
    if (prev) {
        try { prev.abort(); } catch { /* ignore */ }
    }
    const ctrl = new AbortController();
    activeTaskControllers.set(taskKey, ctrl);
    return ctrl;
}

function endBackgroundTaskController(taskKey, ctrl) {
    if (activeTaskControllers.get(taskKey) === ctrl) {
        activeTaskControllers.delete(taskKey);
    }
}

function stopBackgroundTask(taskKey) {
    const ctrl = activeTaskControllers.get(taskKey);
    if (ctrl) {
        try { ctrl.abort(); } catch { /* ignore */ }
        activeTaskControllers.delete(taskKey);
    }
    try {
        getContext()?.stopGeneration?.();
    } catch {
        // Ignore if Tavern is not generating
    }
    if (taskKey === 'cliche') {
        deepRewriteInFlight = false;
    }
    updateLiveProgress(taskKey, {
        isRunning: false,
        isError: false,
        text: '任务已手动停止（已完成的进度与切片均已安全保留）。',
    });
    globalThis.toastr?.info?.('已发送停止信号，当前后台任务将立即中止', '小说续写阅读器');
}

function splitTextIntoScanChunks(text, chunkSize = 1800, maxChunks = 8) {
    const clean = String(text || '').trim();
    if (!clean) return [];
    if (clean.length <= chunkSize) return [clean];
    const chunks = [];
    for (let pos = 0; pos < clean.length && chunks.length < maxChunks; pos += chunkSize) {
        chunks.push(clean.slice(pos, pos + chunkSize));
    }
    return chunks;
}

async function collectCanonTimelineContext({ ledger = null } = {}) {
    try {
        const canonDb = await loadCanonDb();
        const loreBundle = await loadActiveLoreBundle(ledger, canonDb);
        const timelineItems = extractTimelineLoreItems(loreBundle.items, {
            maxItems: 6,
            maxItemChars: 1800,
        });
        if (timelineItems.length === 0) return { text: '', titles: [] };
        return {
            text: timelineItems.map(it => `- [${it.category}] ${it.title}：\n${it.content}`).join('\n\n'),
            titles: timelineItems.map(it => it.title),
        };
    } catch (err) {
        console.warn('[小说续写阅读器] 提取原著时间线锚点失败（已安全忽略）：', err);
        return { text: '', titles: [] };
    }
}

async function collectActivatedTavernWorldInfo({
    novelData = null,
    ledger = null,
    extraTexts = [],
    planningMode = false,
    excludeLoreTitles = [],
} = {}) {
    const cfg = normalizeNarrativeConfig(ledger?.narrativeConfig);
    const context = getContext();
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    const scanTexts = [];
    const extraCap = planningMode ? 16000 : 2000;
    for (const extra of extraTexts || []) {
        const clean = stripNonStoryBlocks(String(extra || '')).trim();
        if (clean) scanTexts.push(planningMode ? clean.slice(0, extraCap) : clean.slice(-extraCap));
    }
    if (planningMode && ledger?.storyBlueprint) {
        const bp = ledger.storyBlueprint;
        const bpTexts = [
            bp.title,
            bp.premise,
            bp.worldRules,
            ...(bp.volumes || []).map(v => `${v.title} ${v.goal || ''} ${v.keyTurns || ''}`),
        ].filter(Boolean).join('\n');
        if (bpTexts.trim()) scanTexts.push(bpTexts.slice(0, 12000));
    }
    for (let i = chat.length - 1; i >= 0 && scanTexts.length < (planningMode ? 10 : 6); i -= 1) {
        const clean = stripNonStoryBlocks(String(chat[i]?.mes || '')).trim();
        if (clean) scanTexts.push(clean.slice(-1500));
    }
    const cutoff = Number(novelData?.cutoffChapterIndex || novelData?.chapters?.length || 0);
    const anchor = cutoff > 0
        ? resolveActiveAnchorChapter(novelData, cfg.excludeFlashbackFromAnchor !== false)
        : null;
    if (anchor?.content) {
        scanTexts.push(stripNonStoryBlocks(anchor.content).slice(-1200));
    }
    const charNames = (ledger?.characters || []).map(c => c?.name).filter(Boolean);
    const recastTargetNames = (cfg.recast?.mappings || []).map(m => m?.toName).filter(Boolean);
    const combinedNames = [...new Set([...charNames, ...recastTargetNames])];
    if (combinedNames.length > 0) {
        scanTexts.push(combinedNames.join(' '));
    }

    const blocks = [];

    // 1. Clean Global Reusable Lore Packs + per-chat Canon DB (works even when native Tavern WorldInfo is OFF!)
    try {
        const canonDb = await loadCanonDb();
        const loreBundle = await loadActiveLoreBundle(ledger, canonDb);
        const worldCoreCap = planningMode ? 3200 : 1500;
        if (loreBundle.worldCores.length > 0) {
            for (const wc of loreBundle.worldCores.slice(0, planningMode ? 3 : 2)) {
                blocks.push(`【纯净资料库核心世界观 · ${wc.packName}】\n${wc.digest.slice(0, worldCoreCap)}`);
            }
        }
        if (loreBundle.items.length > 0 && scanTexts.length > 0) {
            const hits = searchCanonDatabaseCjk(scanTexts.join('\n'), loreBundle.items, {
                topK: planningMode ? 20 : 5,
                maxItemChars: planningMode ? 1100 : 1300,
                pinnedNames: recastTargetNames,
                prioritizeTimeline: planningMode,
                excludeTitles: excludeLoreTitles,
            });
            if (hits.length > 0) {
                blocks.push(
                    '【纯净资料库精准检索词条】\n'
                    + hits.map(h => `- [${h.category}] ${h.title}：\n${h.content}`).join('\n\n'),
                );
            }
        }
    } catch (err) {
        console.warn('[小说续写阅读器] 读取全局资料库失败（已安全忽略）：', err);
    }

    // 2. Native Tavern WorldInfo bridge (when enabled)
    if (cfg.worldInfoMode !== 'off' && typeof getWorldInfoPrompt === 'function' && scanTexts.length > 0) {
        try {
            const maxCtx = Math.max(8192, Number(oai_settings?.openai_max_context) || 65536);
            const wiScanInput = planningMode
                ? scanTexts.flatMap(t => splitTextIntoScanChunks(t, 1800, 6)).slice(0, 14)
                : scanTexts;
            const wiRes = await getWorldInfoPrompt(wiScanInput, maxCtx, true);
            const wiText = [
                String(wiRes?.worldInfoBefore || '').trim(),
                String(wiRes?.worldInfoAfter || '').trim(),
            ].filter(Boolean).join('\n\n').trim();
            if (wiText) blocks.push(wiText);
        } catch (err) {
            console.warn('[小说续写阅读器] 读取酒馆世界书失败（已安全忽略）：', err);
        }
    }

    const combined = blocks.join('\n\n').trim();
    if (!combined) return '';

    const baseBudget = cfg.worldInfoBudgetChars || 12000;
    const budget = planningMode ? Math.max(22000, baseBudget) : baseBudget;
    if (combined.length <= budget) return combined;
    return `${combined.slice(0, budget)}\n……（设定与世界书内容较长，已按 ${budget} 字预算截断）`;
}

async function callCustomOpenAiViaHost({ baseUrl, apiKey, model, temperature, messages, signal = null }) {
    throwIfAborted(signal);
    const context = getContext();
    const headers = typeof context?.getRequestHeaders === 'function'
        ? { ...context.getRequestHeaders(), 'Content-Type': 'application/json' }
        : { 'Content-Type': 'application/json' };

    const response = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers,
        signal: signal || undefined,
        body: JSON.stringify({
            chat_completion_source: 'custom',
            custom_url: '',
            reverse_proxy: baseUrl,
            proxy_password: apiKey,
            model,
            messages,
            temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.7,
            max_tokens: 8192,
            stream: false,
            type: 'quiet',
        }),
    });

    const rawText = await response.text();
    let parsed = null;
    try {
        parsed = JSON.parse(rawText);
    } catch {
        // Non-JSON error body
    }
    if (!response.ok) {
        const errMsg = parsed?.error?.message || parsed?.message || rawText.slice(0, 240) || `HTTP ${response.status}`;
        throw new Error(`自定义 API 请求失败 (${response.status})：${errMsg}`);
    }
    return extractChatCompletionText(parsed ?? rawText);
}

async function fetchModelsFromCustomEndpoint(baseUrl, apiKey) {
    const context = getContext();
    const headers = typeof context?.getRequestHeaders === 'function'
        ? { ...context.getRequestHeaders(), 'Content-Type': 'application/json' }
        : { 'Content-Type': 'application/json' };

    const response = await fetch('/api/backends/chat-completions/status', {
        method: 'POST',
        headers,
        body: JSON.stringify({
            chat_completion_source: 'custom',
            custom_url: '',
            reverse_proxy: baseUrl,
            proxy_password: apiKey,
            bypass_status_check: false,
        }),
    });
    const result = await response.json();
    if (result?.error) {
        throw new Error(String(result.message || '连接自定义 API 失败'));
    }
    const rawList = Array.isArray(result?.data)
        ? result.data
        : (Array.isArray(result?.data?.data) ? result.data.data : []);
    return [...new Set(rawList.map(m => String(m?.id || m?.name || m || '').trim()).filter(Boolean))];
}

async function fetchCustomApiModels() {
    const settings = getSettings();
    const baseUrl = normalizeCustomApiBaseUrl(settings.bgCustomApiUrl);
    if (!baseUrl) {
        globalThis.toastr?.warning?.('请先填写自定义 API 的 Base URL（例如 https://api.xxx.com/v1）', '小说续写阅读器');
        return [];
    }
    const apiKey = String(settings.bgCustomApiKey || '').trim();
    const modelIds = await fetchModelsFromCustomEndpoint(baseUrl, apiKey);
    settings.bgCustomApiModelsCache = modelIds;
    if (!settings.bgCustomApiModel && modelIds.length > 0) {
        settings.bgCustomApiModel = modelIds[0];
    }
    saveExtensionSettings();
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    return modelIds;
}

async function fetchRewriteCustomModels() {
    const settings = getSettings();
    const baseUrl = normalizeCustomApiBaseUrl(settings.rewriteCustomApiUrl || settings.bgCustomApiUrl);
    if (!baseUrl) {
        globalThis.toastr?.warning?.('请先填写重塑专用（或后台设置里）自定义 API 的 Base URL', '小说续写阅读器');
        return [];
    }
    const apiKey = String(settings.rewriteCustomApiKey || settings.bgCustomApiKey || '').trim();
    const modelIds = await fetchModelsFromCustomEndpoint(baseUrl, apiKey);
    settings.rewriteCustomApiModelsCache = modelIds;
    if (!settings.rewriteCustomApiModel && modelIds.length > 0) {
        settings.rewriteCustomApiModel = modelIds[0];
    }
    saveExtensionSettings();
    await refreshReaderWidgets();
    return modelIds;
}

function getAvailableTavernModelsForActiveSource() {
    try {
        const src = String(oai_settings?.chat_completion_source || 'custom');
        const selectIdMap = {
            custom: 'model_custom_select',
            openai: 'model_openai_select',
            claude: 'model_claude_select',
            makersuite: 'model_google_select',
            vertexai: 'model_vertexai_select',
            openrouter: 'model_openrouter_select',
            deepseek: 'model_deepseek_select',
            xai: 'model_xai_select',
            groq: 'model_groq_select',
            mistralai: 'model_mistralai_select',
        };
        const el = document.getElementById(selectIdMap[src] || 'model_custom_select');
        if (!el) return [];
        return [...new Set(
            Array.from(el.querySelectorAll('option'))
                .map(opt => String(opt.value || '').trim())
                .filter(Boolean),
        )];
    } catch {
        return [];
    }
}

/**
 * Unified preset-wrapped LLM caller shared by:
 * 1) Story & Character Archiver (`story-archiver.js`)
 * 2) Multi-round Style Distiller (`style-distiller.js`)
 * 3) Director Outline Generator (`outline-director.js`)
 * 4) Deep Diagnosis & Rewrite / Surgical De-Cliché (`cliche-guard.js`, supporting dedicated rewrite model override!)
 */
function createPresetModelCaller({ role = 'bg', signal = null } = {}) {
    const context = getContext();
    const settings = getSettings();
    const resolvedPreset = resolveSelectedDistillationPreset(settings.distillPresetName);

    const substituteFn = typeof context?.substituteParams === 'function'
        ? (text) => context.substituteParams(text)
        : null;
    const preserveDirectives = Boolean(resolvedPreset.isActivePreset);

    const tagBackgroundSystemPrompt = (rawSystem, stage) => {
        const trimmed = String(rawSystem || '').trim();
        if (trimmed.includes('[小说续写阅读器后台任务')) return trimmed;
        const tag = stage ? `[小说续写阅读器后台任务 · ${String(stage).trim()}]` : '[小说续写阅读器后台任务]';
        return trimmed ? `${tag}\n${trimmed}` : tag;
    };

    const isRewriteCustom = role === 'rewrite' && settings.rewriteModelMode === 'custom';
    const isRewriteTavernOverride = role === 'rewrite' && settings.rewriteModelMode === 'tavern_override';
    const useCustomApi = isRewriteCustom || (!isRewriteTavernOverride && settings.bgApiMode === 'custom');

    if (useCustomApi) {
        const baseUrl = normalizeCustomApiBaseUrl(
            isRewriteCustom ? (settings.rewriteCustomApiUrl || settings.bgCustomApiUrl) : settings.bgCustomApiUrl,
        );
        const apiKey = String(
            isRewriteCustom ? (settings.rewriteCustomApiKey || settings.bgCustomApiKey) : settings.bgCustomApiKey,
        ).trim();
        const model = String(
            isRewriteCustom ? (settings.rewriteCustomApiModel || settings.bgCustomApiModel) : settings.bgCustomApiModel,
        ).trim();
        if (!baseUrl) {
            throw new Error(isRewriteCustom
                ? '重塑已选「独立自定义 API」，请先填写 Base URL（或在「设置」中填写后台自定义 API）'
                : '当前已选择「自定义 API」，请先在「工作台 → 设置」填写 Base URL');
        }
        if (!model) {
            throw new Error(isRewriteCustom
                ? '重塑已选「独立自定义 API」，请先选择或填写重塑模型名称'
                : '当前已选择「自定义 API」，请先在「工作台 → 设置」选择或填写模型名称');
        }
        const callModel = async ({ prompt, systemPrompt, stage = '' }) => {
            throwIfAborted(signal);
            const taggedSystemPrompt = tagBackgroundSystemPrompt(systemPrompt, stage);
            const messages = resolvedPreset.presetObj
                ? buildDistillationPresetMessages(resolvedPreset.presetObj, {
                    systemPrompt: taggedSystemPrompt,
                    userPrompt: prompt,
                    substitute: substituteFn,
                    preserveDirectives,
                })
                : [
                    ...(taggedSystemPrompt ? [{ role: 'system', content: taggedSystemPrompt }] : []),
                    { role: 'user', content: String(prompt || '').trim() },
                ];
            const reply = await callCustomOpenAiViaHost({
                baseUrl,
                apiKey,
                model,
                temperature: settings.bgCustomTemperature,
                messages,
                signal,
            });
            throwIfAborted(signal);
            return String(reply || '');
        };
        return {
            callModel,
            modelLabel: `自定义API / ${model}`,
            presetLabel: resolvedPreset.label,
        };
    }

    if (typeof context?.generateRaw !== 'function') {
        throw new Error('当前环境不支持 generateRaw 模型调用');
    }

    const overrideModel = isRewriteTavernOverride ? String(settings.rewriteTavernModel || '').trim() : '';
    if (isRewriteTavernOverride && !overrideModel) {
        throw new Error('重塑已选「复用酒馆连接 · 仅换模型名」，请先在「精修重塑」页填写或选择模型名（如 gemini-4-argon）');
    }
    const modelLabel = overrideModel || getActiveApiModelLabel();

    const callModel = async ({ prompt, systemPrompt, stage = '' }) => {
        throwIfAborted(signal);
        const taggedSystemPrompt = tagBackgroundSystemPrompt(systemPrompt, stage);
        const invokeRaw = async () => {
            if (resolvedPreset.presetObj) {
                const messages = buildDistillationPresetMessages(resolvedPreset.presetObj, {
                    systemPrompt: taggedSystemPrompt,
                    userPrompt: prompt,
                    substitute: substituteFn,
                    preserveDirectives,
                });
                return String(await context.generateRaw({ prompt: messages }) || '');
            }
            return String(await context.generateRaw({ prompt, systemPrompt: taggedSystemPrompt }) || '');
        };

        const runWithAbortRace = async (promise) => {
            if (!signal) return await promise;
            if (signal.aborted) throw createAbortError();
            return await new Promise((resolve, reject) => {
                const onAbort = () => reject(createAbortError());
                signal.addEventListener('abort', onAbort, { once: true });
                promise.then(
                    (val) => {
                        signal.removeEventListener('abort', onAbort);
                        if (signal.aborted) reject(createAbortError());
                        else resolve(val);
                    },
                    (err) => {
                        signal.removeEventListener('abort', onAbort);
                        reject(err);
                    },
                );
            });
        };

        if (!overrideModel) {
            return await runWithAbortRace(invokeRaw());
        }

        // One-shot scoped override of `generate_data.model` on Tavern's active connection
        // without mutating `oai_settings` or affecting normal chat turns.
        const ev = context?.eventSource;
        const evName = context?.eventTypes?.CHAT_COMPLETION_SETTINGS_READY;
        let applied = false;
        const modelOverrideHook = (data) => {
            if (applied || !data || typeof data !== 'object') return;
            applied = true;
            data.model = overrideModel;
        };
        if (ev && evName) {
            ev.on?.(evName, modelOverrideHook);
        }
        try {
            return await runWithAbortRace(invokeRaw());
        } finally {
            if (ev && evName) {
                ev.removeListener?.(evName, modelOverrideHook);
            }
        }
    };

    return {
        callModel,
        modelLabel: overrideModel ? `酒馆连接换模 / ${overrideModel}` : `酒馆API / ${modelLabel}`,
        presetLabel: resolvedPreset.label,
    };
}

function getRuntimeMeta() {
    const settings = getSettings();
    let presetLabel = '不使用预设（纯净直连）';
    try {
        presetLabel = resolveSelectedDistillationPreset(settings.distillPresetName).label;
    } catch {
        presetLabel = `${settings.distillPresetName}（未找到）`;
    }
    const activePresetName = String(
        getPresetManager('openai')?.getSelectedPresetName?.() || oai_settings?.preset_settings_openai || '',
    ).trim();
    const isCustom = settings.bgApiMode === 'custom';
    const bgModelLabel = isCustom
        ? `自定义API / ${settings.bgCustomApiModel || '未填模型'}`
        : `酒馆API / ${getActiveApiModelLabel()}`;

    let rewriteModelLabel = bgModelLabel;
    if (settings.rewriteModelMode === 'tavern_override') {
        rewriteModelLabel = `酒馆连接换模 / ${settings.rewriteTavernModel || '未填模型'}`;
    } else if (settings.rewriteModelMode === 'custom') {
        rewriteModelLabel = `独立自定义API / ${settings.rewriteCustomApiModel || settings.bgCustomApiModel || '未填模型'}`;
    }

    return {
        activeModel: bgModelLabel,
        rewriteModelLabel,
        tavernModel: getActiveApiModelLabel(),
        tavernModels: getAvailableTavernModelsForActiveSource(),
        bgApiMode: isCustom ? 'custom' : 'tavern',
        presetLabel,
        activePresetName,
        presetNames: getAvailableOpenAiPresetNames(),
        bundledPurePresetName: BUNDLED_PURE_PRESET_NAME,
    };
}

function collectContinuedChaptersFromChat(novelData) {
    const chat = getContext()?.chat || [];
    let lastOrigIdx = -1;
    chat.forEach((m, idx) => {
        if (m?.extra?.novelContinuationOrigin === 'original') lastOrigIdx = idx;
    });
    const cutoff = Number(novelData?.cutoffChapterIndex || 0);
    const list = [];
    let seq = 0;
    chat.forEach((m, idx) => {
        if (!isContinuedNovelFloor(m, idx, lastOrigIdx)) return;
        seq += 1;
        const chIdx = Number(m.extra?.novelChapterIndex) || (cutoff + seq);
        const cleanBody = stripNonStoryBlocks(m.mes || '').replace(/<\/?game>/gi, '').trim();
        if (!cleanBody) return;
        const firstLine = cleanBody.split('\n').map(l => l.trim()).find(Boolean) || `续写第 ${chIdx} 章`;
        list.push({
            index: chIdx,
            floorIndex: idx,
            title: firstLine.replace(/^#+\s*/, '').slice(0, 40),
            content: cleanBody,
            authorOutline: String(m.extra?.novelAuthorOutline || '').trim(),
        });
    });
    return list;
}

function getLatestClicheStatus() {
    const chat = getContext()?.chat || [];
    let lastOrigIdx = -1;
    chat.forEach((m, idx) => {
        if (m?.extra?.novelContinuationOrigin === 'original') lastOrigIdx = idx;
    });
    for (let i = chat.length - 1; i >= 0; i -= 1) {
        if (isContinuedNovelFloor(chat[i], i, lastOrigIdx)) {
            const msg = chat[i];
            const report = scanStoryCliches(msg.mes || '', getSettings().clicheBlacklist);
            return {
                hasContinuedFloor: true,
                floorIndex: i,
                chapterIndex: Number(msg.extra?.novelChapterIndex) || i,
                report,
            };
        }
    }
    return { hasContinuedFloor: false, floorIndex: -1, chapterIndex: 0, report: null };
}

/* ==========================================================================
   Background Tasks: Auto-Structure / Archive / Style Distillation / De-Cliché
   ========================================================================== */
async function applyDetectedNarrativeStructure(novelData, ledger, detected) {
    const refSet = new Set(detected.referenceIndices || []);
    const fbSet = new Set(detected.flashbackIndices || []);
    const skipSet = new Set(detected.skipIndices || []);
    const mainSet = new Set(detected.mainIndices || []);

    if (Array.isArray(novelData?.chapters)) {
        for (const ch of novelData.chapters) {
            const idx = Number(ch.index);
            if (skipSet.has(idx)) ch.timelineRole = 'skip';
            else if (refSet.has(idx)) ch.timelineRole = 'reference';
            else if (fbSet.has(idx)) ch.timelineRole = 'flashback';
            else if (mainSet.has(idx) || refSet.size > 0 || fbSet.size > 0 || skipSet.size > 0) ch.timelineRole = 'main';
        }
        await saveNovelData(novelData);
    }

    ledger.narrativeConfig = normalizeNarrativeConfig({
        ...(ledger.narrativeConfig || {}),
        ...(detected.narrativeConfig || {}),
    });
    ledger.refCursorBase = ledger.narrativeConfig.referenceCursorChapter || 0;

    if (Array.isArray(ledger.chronicle)) {
        for (const evt of ledger.chronicle) {
            const st = Number(evt.startChapter || 0);
            if (refSet.has(st)) evt.timelinePhase = 'reference';
            else if (fbSet.has(st)) evt.timelinePhase = 'flashback';
            else if (mainSet.has(st)) evt.timelinePhase = 'main';
        }
    }
    await saveLedger(ledger);
}

async function runAutoDetectNarrativeStructureTask() {
    const novelData = await loadNovelData();
    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    if (!novelData?.chapters?.length) {
        globalThis.toastr?.warning?.('请先导入原著小说 TXT/MD 文件后再自动识别', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('memory');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('memory', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    updateLiveProgress('memory', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] 自动分析全书视角结构与双线时间坐标（仅需 1 次 API）...`,
    });

    try {
        const detected = await detectNovelNarrativeStructure({
            novelData,
            continuedChapters,
            callModel: caller.callModel,
            signal: ctrl.signal,
        });
        const ledger = await loadLedger();
        await applyDetectedNarrativeStructure(novelData, ledger, detected);
        await mountOriginalAnchorChaptersToChat(novelData, novelData.cutoffChapterIndex, {
            focusChapterIndex: novelData.viewingChapterIndex || novelData.cutoffChapterIndex,
        });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();

        const nc = ledger.narrativeConfig;
        const summaryMsg = [
            nc.povMode === 'strict_limited' ? `锁定单视角「${nc.povCharacter}」` : '多视角/自动模式',
            nc.referenceTimelineMode
                ? `平行基准线「${nc.referencePovLabel || '基准线'}」(${detected.referenceIndices.length}章, 当前对齐#${nc.referenceCursorChapter})`
                : '常规单线推进',
            detected.reasoning ? `依据：${detected.reasoning}` : '',
        ].filter(Boolean).join(' · ');

        updateLiveProgress('memory', {
            isRunning: false,
            text: `自动识别并应用完成：${summaryMsg}`,
        });
        globalThis.toastr?.success?.(`已自动识别并配置：${summaryMsg}`, '小说续写阅读器');
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('memory', { isRunning: false, isError: false, text: '自动结构识别已手动停止。' });
            return;
        }
        updateLiveProgress('memory', {
            isRunning: false,
            isError: true,
            text: `自动识别失败：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`自动识别失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('memory', ctrl);
    }
}

async function runStoryArchiveTask(mode = 'full') {
    const novelData = await loadNovelData();
    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    if (!novelData?.chapters?.length && continuedChapters.length === 0) {
        globalThis.toastr?.warning?.('请先导入原著小说，或先写出至少 1 章原创/续写正文后再归档', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('memory');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('memory', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const existingLedger = await loadLedger();
    const bookTitle = resolveBookTitle(novelData, existingLedger);
    const worldInfoContext = await collectActivatedTavernWorldInfo({ novelData, ledger: existingLedger });
    const completedSliceBuffer = new Map(
        (mode === 'incremental' ? (existingLedger.archiveBatches || []) : []).map(b => [b.batchIndex, b]),
    );

    updateLiveProgress('memory', {
        isRunning: true,
        isError: false,
        resetLogs: true,
        text: `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 启动${mode === 'incremental' ? '增量' : '全本'}剧情与 4 维人物归档（并发上限 ≤ 2${worldInfoContext ? ' · 已贯通酒馆世界书' : ''}）...`,
    });

    try {
        const curCfg = normalizeNarrativeConfig(existingLedger.narrativeConfig);
        const hasManualRoles = Boolean(novelData?.chapters?.some(c => c.timelineRole && c.timelineRole !== 'main'));
        const isUnconfigured = curCfg.povMode === 'auto' && !curCfg.referenceTimelineMode && !hasManualRoles;
        if (mode === 'full' && curCfg.autoDetectOnArchive !== false && isUnconfigured && novelData?.chapters?.length >= 4) {
            updateLiveProgress('memory', {
                isRunning: true,
                text: `[${caller.modelLabel}] 正在自动识别全书叙事视角与双线结构...`,
            });
            const detected = await detectNovelNarrativeStructure({
                novelData,
                continuedChapters,
                callModel: caller.callModel,
                signal: ctrl.signal,
            });
            await applyDetectedNarrativeStructure(novelData, existingLedger, detected);
            await mountOriginalAnchorChaptersToChat(novelData, novelData.cutoffChapterIndex, {
                focusChapterIndex: novelData.viewingChapterIndex || novelData.cutoffChapterIndex,
            });
        }

        const result = await runStoryAndCharacterArchivePipeline({
            novelData: novelData || { title: bookTitle, cutoffChapterIndex: 0, totalChapters: 0, chapters: [] },
            continuedChapters,
            existingLedger,
            narrativeConfig: existingLedger.narrativeConfig,
            worldInfoContext,
            mode,
            maxConcurrency: 2,
            signal: ctrl.signal,
            callModel: caller.callModel,
            onSliceCompleted: async (slice) => {
                completedSliceBuffer.set(slice.batchIndex, slice);
                const latest = await loadLedger();
                latest.archiveBatches = [...completedSliceBuffer.values()].sort((a, b) => a.batchIndex - b.batchIndex);
                latest.archiveNeedsResynth = true;
                await saveLedger(latest);
            },
            onProgress: ({ step, totalSteps, label, logEntry }) => {
                if (ctrl.signal.aborted) return;
                updateLiveProgress('memory', {
                    isRunning: true,
                    text: `[${caller.modelLabel}] [${step}/${totalSteps}] ${label}`,
                    logEntry,
                });
            },
        });

        await mergeArchivedDataIntoLedger(result, { mode });
        const warnTail = result.failedBatchCount > 0
            ? ` 其中有 ${result.failedBatchCount} 个切片疑似道歉/失败，请在下方「分批切片管理」中单独重跑后点「重新合稿」！`
            : ' 全部切片均正常提取，续写自动生效！';
        updateLiveProgress('memory', {
            isRunning: false,
            text: `归档完成（至第 ${result.lastArchivedChapter} 章 · ${result.chronicle.length} 条编年史 · ${result.characters.length} 位人物灵魂卡 · ${result.hooks.length} 条伏笔）。${warnTail}`,
        });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(
            `已提炼 ${result.chronicle.length} 条剧情编年史、${result.characters.length} 位人物档案与 ${result.hooks.length} 条伏笔${result.failedBatchCount > 0 ? `（${result.failedBatchCount} 片需单独重跑）` : ''}！`,
            '小说续写阅读器',
        );
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('memory', {
                isRunning: false,
                isError: false,
                text: `归档已手动停止（已完成的 ${completedSliceBuffer.size} 个切片已自动保存，可随时继续或合稿）。`,
            });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('memory', {
            isRunning: false,
            isError: true,
            text: `归档失败：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`归档失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('memory', ctrl);
    }
}

async function runRerunArchiveBatchesTask(targetBatchIndices) {
    const novelData = await loadNovelData();
    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    const ledger = await loadLedger();
    const indices = Array.isArray(targetBatchIndices) ? targetBatchIndices : [Number(targetBatchIndices)];
    const validIndices = indices.filter(n => Number.isFinite(n) && n > 0);
    if (validIndices.length === 0 || !ledger.archiveBatches?.length) {
        globalThis.toastr?.warning?.('没有可重跑的切片记录', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('memory');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('memory', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    updateLiveProgress('memory', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 重跑 ${validIndices.length} 个切片（#${validIndices.join(', #')}）...`,
    });

    try {
        const { batches, refreshed } = await rerunArchiveBatches({
            novelData: novelData || { title: '当前小说', cutoffChapterIndex: 0, totalChapters: 0, chapters: [] },
            continuedChapters,
            existingBatches: ledger.archiveBatches,
            targetBatchIndices: validIndices,
            narrativeConfig: ledger.narrativeConfig,
            maxConcurrency: 2,
            signal: ctrl.signal,
            callModel: caller.callModel,
            onProgress: ({ step, totalSteps, label }) => {
                if (ctrl.signal.aborted) return;
                updateLiveProgress('memory', {
                    isRunning: true,
                    text: `[${caller.modelLabel}] [${step}/${totalSteps}] ${label}`,
                });
            },
        });

        ledger.archiveBatches = batches;
        const okRefreshed = refreshed.filter(b => b.status === 'ok').length;
        if (okRefreshed > 0) {
            ledger.archiveNeedsResynth = true;
        }
        await saveLedger(ledger);
        const stillBad = refreshed.filter(b => b.status !== 'ok').length;
        updateLiveProgress('memory', {
            isRunning: false,
            isError: stillBad > 0 && okRefreshed === 0,
            text: okRefreshed > 0
                ? `重跑完成：${okRefreshed}/${refreshed.length} 个切片已恢复正常。请点击「重新合稿总账」合并进编年史与人物卡。`
                : `重跑的 ${refreshed.length} 个切片仍疑似道歉或失败，建议在「设置」中切换自定义 API 或调整预设（例如选「不使用预设（纯净直连）」）后再重跑！`,
        });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('memory', { isRunning: false, isError: false, text: '切片重跑已手动停止。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('memory', {
            isRunning: false,
            isError: true,
            text: `切片重跑失败：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`切片重跑失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('memory', ctrl);
    }
}

async function runResynthArchiveTask() {
    const novelData = await loadNovelData();
    const ledger = await loadLedger();
    if (!ledger.archiveBatches?.length) {
        globalThis.toastr?.warning?.('尚无已保存的切片数据，请先执行一次全本通读归档', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('memory');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('memory', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const worldInfoContext = await collectActivatedTavernWorldInfo({ novelData, ledger });
    updateLiveProgress('memory', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 复用现有正常切片重新合稿总账（不重读原文${worldInfoContext ? ' · 已贯通世界书' : ''}）...`,
    });

    try {
        const synth = await synthesizeArchiveFromBatches({
            novelTitle: novelData?.title || '当前小说',
            batches: ledger.archiveBatches,
            existingLedger: ledger,
            narrativeConfig: ledger.narrativeConfig,
            worldInfoContext,
            mode: 'full',
            maxConcurrency: 2,
            signal: ctrl.signal,
            callModel: caller.callModel,
            onProgress: ({ step, totalSteps, label, logEntry }) => {
                if (ctrl.signal.aborted) return;
                updateLiveProgress('memory', {
                    isRunning: true,
                    text: `[${caller.modelLabel}] [${step}/${totalSteps}] ${label}`,
                    logEntry,
                });
            },
        });

        await mergeArchivedDataIntoLedger(synth, { mode: 'full' });
        updateLiveProgress('memory', {
            isRunning: false,
            text: `重新合稿完成：${synth.chronicle.length} 条编年史 · ${synth.characters.length} 位人物灵魂卡 · ${synth.hooks.length} 条伏笔（已复用全部正常切片）！`,
        });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(
            `重新合稿完成：${synth.chronicle.length} 条编年史 · ${synth.characters.length} 位人物灵魂卡！`,
            '小说续写阅读器',
        );
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('memory', { isRunning: false, isError: false, text: '重新合稿已手动停止（原总账与切片均未受损）。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('memory', {
            isRunning: false,
            isError: true,
            text: `重新合稿失败：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`重新合稿失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('memory', ctrl);
    }
}

async function runBackfillMissingChapterSummariesTask() {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    if (continuedChapters.length === 0) {
        globalThis.toastr?.warning?.('当前聊天中还没有已写出的原创或续写章节', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('memory');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('memory', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const bookTitle = resolveBookTitle(novelData, ledger);
    const context = getContext();
    const settings = getSettings();
    updateLiveProgress('memory', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] 扫描并批量补齐缺失的单章四要素总结（并发 ≤ 2）...`,
    });

    try {
        const res = await summarizeMissingChaptersBatch({
            novelTitle: bookTitle,
            chapters: continuedChapters,
            ledger,
            maxConcurrency: 2,
            signal: ctrl.signal,
            callModel: caller.callModel,
            onChapterCompleted: async ({ chapter, extracted }) => {
                const msg = Array.isArray(context?.chat) ? context.chat[chapter.floorIndex] : null;
                if (msg) {
                    const swipeId = Number.isFinite(msg.swipe_id) ? msg.swipe_id : 0;
                    await persistExtractedChapterState({
                        msg,
                        floorIndex: chapter.floorIndex,
                        swipeId,
                        extracted,
                        chapterIndex: chapter.index,
                        novelData: novelData || { title: bookTitle },
                        settings,
                    });
                } else {
                    await applyExtractedStateToLedger(extracted, chapter.index, chapter.title, chapter.floorIndex ?? null);
                }
            },
            onProgress: ({ step, totalSteps, label }) => {
                if (ctrl.signal.aborted) return;
                updateLiveProgress('memory', {
                    isRunning: true,
                    text: `[${caller.modelLabel}] [${step}/${totalSteps}] ${label}`,
                });
            },
        });

        await context?.saveChat?.();
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();

        if (res.summarizedCount === 0 && res.failedCount === 0) {
            updateLiveProgress('memory', {
                isRunning: false,
                text: '所有已写章节均已有单章精要总结，无需补齐！',
            });
            globalThis.toastr?.info?.('所有已写章节均已有单章总结，无需补齐', '小说续写阅读器');
        } else {
            const msgText = `批量补总结完成：成功补齐 ${res.summarizedCount} 章${res.failedCount > 0 ? `，跳过/失败 ${res.failedCount} 章` : ''}${res.skippedCount > 0 ? `（已拦截 ${res.skippedCount} 条空回/过短楼层）` : ''}！`;
            updateLiveProgress('memory', { isRunning: false, isError: res.summarizedCount === 0 && res.failedCount > 0, text: msgText });
            globalThis.toastr?.success?.(msgText, '小说续写阅读器');
        }
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('memory', { isRunning: false, isError: false, text: '批量补单章总结已手动停止（已补完的章节总结已自动保存）。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('memory', { isRunning: false, isError: true, text: `批量补单章总结失败：${error?.message || error}` });
        globalThis.toastr?.error?.(`批量补总结失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('memory', ctrl);
    }
}

async function runStyleDistillTask({ incremental = false, evaluateOnly = false } = {}) {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    const effectiveNovelData = novelData?.chapters?.length
        ? novelData
        : (continuedChapters.length >= 2
            ? {
                title: resolveBookTitle(novelData, ledger),
                cutoffChapterIndex: continuedChapters.length,
                totalChapters: continuedChapters.length,
                chapters: continuedChapters,
            }
            : null);
    if (!effectiveNovelData) {
        globalThis.toastr?.warning?.('请先导入原著小说、先创作至少 2 章正文，或在下方用「原创定制文风卡」粘贴参考范文/输入目标风格', '小说续写阅读器');
        return;
    }
    if ((incremental || evaluateOnly) && !ledger?.styleProfile?.styleCard) {
        globalThis.toastr?.warning?.('请先执行一次完整文风蒸馏，再进行盲测精炼或纯跑分验收', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('style');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('style', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const rounds = Math.max(1, Math.min(3, Number(getSettings().distillRounds) || 2));
    updateLiveProgress('style', {
        isRunning: true,
        isError: false,
        resetLogs: !(incremental || evaluateOnly),
        text: evaluateOnly
            ? `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 启动纯跑分盲测验收（不修改当前 ${String(ledger.styleProfile.styleCard).length} 字圣经）...`
            : (incremental
                ? `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 追加 1 轮全新真迹盲测与评分...`
                : `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 启动 ${rounds} 轮骨相对抗蒸馏（并发上限 ≤ 2）...`),
    });

    try {
        const styleProfile = await runStyleDistillationPipeline({
            novelData: effectiveNovelData,
            maxConcurrency: 2,
            rounds,
            existingProfile: (incremental || evaluateOnly) ? ledger.styleProfile : null,
            evaluateOnly,
            signal: ctrl.signal,
            callModel: caller.callModel,
            onProgress: ({ step, totalSteps, label, logEntry }) => {
                if (ctrl.signal.aborted) return;
                updateLiveProgress('style', {
                    isRunning: true,
                    text: `[${caller.modelLabel}] [${step}/${totalSteps}] ${label}`,
                    logEntry,
                });
            },
        });

        ledger.styleProfile = styleProfile;
        await saveLedger(ledger);
        const scoreChain = (styleProfile.roundHistory || [])
            .map(r => `${r.evaluateOnly ? '验' : 'R'}${r.round} ${r.score !== null ? `${r.score}分` : '?'}`)
            .join(' → ');
        updateLiveProgress('style', {
            isRunning: false,
            text: evaluateOnly
                ? `纯跑分验收完成：本轮 ${styleProfile.latestScore ?? '?'}/100 分（圣经保持 ${String(styleProfile.styleCard).length} 字未改 · 历程 ${scoreChain}），可展开下方卡片查看客观指标与真迹对照！`
                : `蒸馏完成（${String(styleProfile.styleCard).length} 字 · ${scoreChain || '已定稿'}），全过程已保存，后续每章自动生效！`,
        });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(
            evaluateOnly
                ? `纯跑分验收完成：${styleProfile.latestScore ?? '?'}/100 分（圣经未改动）！`
                : `原著文风骨相蒸馏完成（${scoreChain || '已定稿'}）！`,
            '小说续写阅读器',
        );
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('style', { isRunning: false, isError: false, text: '文风蒸馏任务已手动停止（原已保存文风卡未受影响）。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('style', {
            isRunning: false,
            isError: true,
            text: `${evaluateOnly ? '跑分验收' : '蒸馏'}失败：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`${evaluateOnly ? '跑分验收' : '文风蒸馏'}失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('style', ctrl);
    }
}

async function runCompressStyleCardTask() {
    const ledger = await loadLedger();
    const sp = ledger?.styleProfile;
    if (!sp?.styleCard || !String(sp.styleCard).trim()) {
        globalThis.toastr?.warning?.('当前还没有已生成的文风圣经可供提纯瘦身', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('style');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('style', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const beforeLen = String(sp.styleCard).length;
    updateLiveProgress('style', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 将 ${beforeLen} 字文风圣经去过拟合提纯至 ~2,200 字实战版...`,
    });

    try {
        const compressed = await compressAndDeoverfitStyleCard({
            novelTitle: sp.title || '当前小说',
            styleCard: sp.styleCard,
            fingerprintText: sp.fingerprintText || '',
            signal: ctrl.signal,
            callModel: caller.callModel,
            onProgress: (text) => {
                updateLiveProgress('style', { isRunning: true, isError: false, text });
            },
        });
        sp.styleCard = compressed;
        sp.distilledAt = Date.now();
        sp.processLog = Array.isArray(sp.processLog) ? sp.processLog : [];
        sp.processLog.push({
            id: `compress_${Date.now()}`,
            type: 'stage',
            title: `去过拟合提纯瘦身（${beforeLen} 字 → ${compressed.length} 字）`,
            summary: `已剥离单章原句剧透与冗余重复，保留全部核心骨相洞察，节省 ${Math.max(0, beforeLen - compressed.length)} 字上下文。`,
            detail: compressed,
        });
        await saveLedger(ledger);
        updateLiveProgress('style', {
            isRunning: false,
            text: `提纯瘦身完成：${beforeLen} 字 → ${compressed.length} 字！现在可以直接点击上方「纯跑分盲测验收 (不改圣经)」实测瘦身后的真实得分与真迹对比！`,
        });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(`文风圣经已提纯瘦身：${beforeLen} 字 → ${compressed.length} 字！`, '小说续写阅读器');
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('style', { isRunning: false, isError: false, text: '提纯瘦身已手动停止（原文风圣经未改动）。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('style', {
            isRunning: false,
            isError: true,
            text: `提纯瘦身失败：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`提纯瘦身失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('style', ctrl);
    }
}

async function runGenerateCustomStyleCardTask({ styleBrief = '', referenceSample = '' } = {}) {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const ctrl = beginBackgroundTaskController('style');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('style', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const bookTitle = resolveBookTitle(novelData, ledger);
    updateLiveProgress('style', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] 生成《${bookTitle}》原创定制文风骨相 DNA 执行卡...`,
    });

    try {
        const profile = await generateCustomStyleCard({
            novelTitle: bookTitle,
            genreAndTone: ledger?.storyBlueprint?.genreAndTone || '',
            styleBrief,
            referenceSample,
            signal: ctrl.signal,
            callModel: caller.callModel,
        });
        ledger.styleProfile = profile;
        await saveLedger(ledger);
        updateLiveProgress('style', {
            isRunning: false,
            text: `原创定制文风卡已生成（${profile.styleCard.length} 字），后续创作每章自动生效！`,
        });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(`定制文风卡已生成（${profile.styleCard.length} 字）！`, '小说续写阅读器');
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('style', { isRunning: false, isError: false, text: '定制文风卡生成已手动停止。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('style', { isRunning: false, isError: true, text: `生成定制文风卡失败：${error?.message || error}` });
        globalThis.toastr?.error?.(`生成定制文风卡失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('style', ctrl);
    }
}

async function handleSaveStoryBlueprint(blueprintPatch) {
    const ledger = await loadLedger();
    ledger.storyBlueprint = normalizeStoryBlueprint({
        ...(ledger.storyBlueprint || {}),
        ...(blueprintPatch || {}),
        updatedAt: Date.now(),
    });
    await saveLedger(ledger);
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
}

async function runGenerateMasterBlueprintTask({
    title = '',
    creationMode = 'original',
    genreAndTone = '',
    seedNotes = '',
    volumeCount = 4,
    chaptersPerVolume = 15,
} = {}) {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    const excludeFlashback = ledger?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
    const anchor = resolveLatestChapterAnchor(novelData, continuedChapters, { excludeFlashback });

    const ctrl = beginBackgroundTaskController('outline');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('outline', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const volInfo = resolveEffectiveVolumeCount(volumeCount, seedNotes);
    const effectiveVolumeCount = volInfo.volumeCount;

    const timelineInfo = await collectCanonTimelineContext({ ledger });
    const worldInfoContext = await collectActivatedTavernWorldInfo({
        novelData,
        ledger,
        extraTexts: [title, genreAndTone, seedNotes],
        planningMode: true,
        excludeLoreTitles: timelineInfo.titles,
    });
    updateLiveProgress('outline', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] 规划 L1 全书总纲 + ${effectiveVolumeCount} 卷路线图${volInfo.overriddenDefault ? '（已自动识别草稿卷数）' : ''} + 初始核心人物与伏笔${timelineInfo.text ? '（已置顶原著时间线锚点）' : ''}${worldInfoContext ? '（已贯通全量资料库/世界书）' : ''}...`,
    });

    try {
        const res = await generateMasterBlueprint({
            title: String(title || novelData?.title || ledger?.storyBlueprint?.title || '').trim(),
            creationMode,
            genreAndTone,
            seedNotes,
            volumeCount: effectiveVolumeCount,
            chaptersPerVolume,
            startChapter: anchor.nextChapterIndex,
            narrativeConfig: ledger.narrativeConfig,
            worldInfoContext,
            canonTimelineContext: timelineInfo.text,
            novelData,
            existingLedger: ledger,
            signal: ctrl.signal,
            callModel: caller.callModel,
        });

        const latestLedger = await loadLedger();
        latestLedger.storyBlueprint = normalizeStoryBlueprint(res.blueprint);
        await saveLedger(latestLedger);

        if (res.characters.length > 0 || res.hooks.length > 0) {
            await mergeArchivedDataIntoLedger(
                {
                    characters: res.characters,
                    hooks: res.hooks,
                    lastArchivedChapter: latestLedger.lastArchivedChapter || 0,
                },
                { mode: 'incremental' },
            );
        }

        const msgText = `已生成《${res.blueprint.title || '新书'}》完整蓝图：L1 总纲 + ${res.blueprint.volumes.length} 卷路线图 + ${res.characters.length} 位核心人物 + ${res.hooks.length} 条初始伏笔！`;
        updateLiveProgress('outline', { isRunning: false, text: msgText });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(msgText, '小说续写阅读器');
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('outline', { isRunning: false, isError: false, text: '全书总纲生成已手动停止。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('outline', { isRunning: false, isError: true, text: `生成全书总纲失败：${error?.message || error}` });
        globalThis.toastr?.error?.(`生成全书总纲失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('outline', ctrl);
    }
}

async function runAuditMasterBlueprintTask(draftBlueprint = null) {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const targetBp = normalizeStoryBlueprint(draftBlueprint || ledger?.storyBlueprint);
    if (!hasStoryBlueprint(targetBp)) {
        globalThis.toastr?.warning?.('请先生成或填写全书总纲与分卷路线图后再执行原著时间线核查', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('outline');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('outline', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const timelineInfo = await collectCanonTimelineContext({ ledger });
    const worldInfoContext = await collectActivatedTavernWorldInfo({
        novelData,
        ledger: { ...ledger, storyBlueprint: targetBp },
        extraTexts: [targetBp.title, targetBp.genreAndTone, targetBp.seedNotes, targetBp.premise],
        planningMode: true,
        excludeLoreTitles: timelineInfo.titles,
    });
    updateLiveProgress('outline', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] 对照原著资料库与设定草稿，逐卷审计并纠偏时间线、事件与人物归属...`,
    });

    try {
        const res = await auditAndRepairMasterBlueprint({
            blueprint: targetBp,
            seedNotes: targetBp.seedNotes,
            worldInfoContext,
            canonTimelineContext: timelineInfo.text,
            existingLedger: ledger,
            signal: ctrl.signal,
            callModel: caller.callModel,
        });
        const latestLedger = await loadLedger();
        latestLedger.storyBlueprint = normalizeStoryBlueprint(res.blueprint);
        await saveLedger(latestLedger);
        const msgText = `原著时间线审计与纠偏完成（${latestLedger.storyBlueprint.volumes.length} 卷已对齐，可在下方展开查看详细审计报告）！`;
        updateLiveProgress('outline', { isRunning: false, text: msgText });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(msgText, '小说续写阅读器');
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('outline', { isRunning: false, isError: false, text: '原著时间线审计已手动停止。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('outline', { isRunning: false, isError: true, text: `原著时间线审计失败：${error?.message || error}` });
        globalThis.toastr?.error?.(`原著时间线审计失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('outline', ctrl);
    }
}

async function runAuditDirectorOutlineTask() {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const savedChapters = Array.isArray(ledger?.draftOutline?.chapters)
        ? ledger.draftOutline.chapters.filter(c => c && String(c.text || '').trim())
        : [];
    if (savedChapters.length === 0) {
        globalThis.toastr?.warning?.('当前没有已生成的分章大纲可供核查', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('outline');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('outline', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const timelineInfo = await collectCanonTimelineContext({ ledger });
    const worldInfoContext = await collectActivatedTavernWorldInfo({
        novelData,
        ledger,
        extraTexts: [
            ...savedChapters.map(c => c.text),
            ledger?.storyBlueprint?.seedNotes || '',
            ledger?.storyBlueprint?.premise || '',
        ],
        planningMode: true,
        excludeLoreTitles: timelineInfo.titles,
    });
    updateLiveProgress('outline', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] 核查 ${savedChapters.length} 章分镜大纲的原著时间线与人物归属并自动纠偏...`,
    });

    try {
        const sampleTitle = novelData?.chapters?.[0]?.title || '';
        const chapterUnit = /节\s*$/.test(String(sampleTitle).trim()) ? '节' : '章';
        const res = await auditAndRepairDirectorOutline({
            chapters: savedChapters,
            blueprint: ledger.storyBlueprint,
            worldInfoContext,
            canonTimelineContext: timelineInfo.text,
            ledger,
            chapterUnit,
            signal: ctrl.signal,
            callModel: caller.callModel,
        });
        const latestLedger = await loadLedger();
        latestLedger.draftOutline = {
            ...(latestLedger.draftOutline || {}),
            chapters: res.chapters,
            outlineText: res.outlineText,
            canonAuditReport: res.auditReport,
            canonAuditUpdatedAt: res.auditedAt,
            updatedAt: res.auditedAt,
        };
        await saveLedger(latestLedger);
        const msgText = `已完成 ${res.chapters.length} 章分镜大纲的原著时间线审计与纠偏！`;
        updateLiveProgress('outline', { isRunning: false, text: msgText });
        await refreshReaderWidgets();
        globalThis.toastr?.success?.(msgText, '小说续写阅读器');
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('outline', { isRunning: false, isError: false, text: '分章大纲审计已手动停止。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('outline', { isRunning: false, isError: true, text: `分章大纲审计失败：${error?.message || error}` });
        globalThis.toastr?.error?.(`分章大纲审计失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('outline', ctrl);
    }
}

async function runGenerateVolumeRecapTask(volumeId) {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const volumes = ledger?.storyBlueprint?.volumes || [];
    const targetVol = volumes.find(v => v.id === volumeId);
    if (!targetVol) {
        globalThis.toastr?.warning?.('未找到指定的卷纲记录', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('outline');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('outline', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    const cutoff = Number(novelData?.cutoffChapterIndex || novelData?.chapters?.length || 0);
    const origChapters = (novelData?.chapters || []).filter(c => c && c.index >= 1 && c.index <= cutoff);
    const allChapters = [...origChapters, ...continuedChapters].sort((a, b) => Number(a.index) - Number(b.index));
    const bookTitle = resolveBookTitle(novelData, ledger);
    const worldInfoContext = await collectActivatedTavernWorldInfo({ novelData, ledger });

    updateLiveProgress('outline', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] 为第 ${targetVol.index} 卷《${targetVol.title}》生成卷级总复盘与 L2 卷纲偏离校准...`,
    });

    try {
        const res = await generateVolumeRecapAndAudit({
            novelTitle: bookTitle,
            volume: targetVol,
            allChapters,
            ledger,
            worldInfoContext,
            signal: ctrl.signal,
            callModel: caller.callModel,
        });

        const latestLedger = await loadLedger();
        const volToUpdate = (latestLedger.storyBlueprint?.volumes || []).find(v => v.id === volumeId);
        if (volToUpdate) {
            volToUpdate.recap = res.recap;
            volToUpdate.recapCheck = res.blueprintCheck;
            volToUpdate.recapUpdatedAt = res.updatedAt;
        }
        await saveLedger(latestLedger);

        if (res.resolvedHooks.length > 0 || res.carryoverHooks.length > 0) {
            const hookUpdates = [
                ...res.resolvedHooks.map(content => ({ action: 'resolve', content })),
                ...res.carryoverHooks.map(content => ({ action: 'add', content })),
            ];
            await applyExtractedStateToLedger(
                { summary: '', worldUpdates: [], appearanceUpdates: [], hooks: hookUpdates, refCursor: null },
                Number(targetVol.endChapter || 1),
                `第 ${targetVol.index} 卷复盘`,
                null,
            );
        }

        updateLiveProgress('outline', {
            isRunning: false,
            text: `第 ${targetVol.index} 卷《${targetVol.title}》复盘完成（覆盖 ${res.coveredChapters} 章 · 已回收 ${res.resolvedHooks.length} 条伏笔），已自动沉淀至后续卷纲与续写上下文！`,
        });
        await refreshReaderWidgets();
        globalThis.toastr?.success?.(`第 ${targetVol.index} 卷复盘与偏离校准已完成！`, '小说续写阅读器');
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('outline', { isRunning: false, isError: false, text: '卷末复盘已手动停止。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('outline', { isRunning: false, isError: true, text: `卷末复盘失败：${error?.message || error}` });
        globalThis.toastr?.error?.(`卷末复盘失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('outline', ctrl);
    }
}

async function runGenerateDirectorOutlineTask({
    userBrief = '',
    selectedHookIds = [],
    sceneCount = 4,
    chapterCount = 1,
    paceMode = 'slow',
} = {}) {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    const canStartFresh = Boolean(
        hasStoryBlueprint(ledger?.storyBlueprint)
        || ledger?.characters?.length
        || String(userBrief || '').trim(),
    );
    if (!novelData?.chapters?.length && continuedChapters.length === 0 && !canStartFresh) {
        globalThis.toastr?.warning?.('请先在上方填写全书总纲/脑洞（或导入原著小说）后再生成分章导演大纲', '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('outline');
    let caller;
    try {
        caller = createPresetModelCaller({ signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('outline', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const count = Math.max(1, Math.min(8, Number(chapterCount) || 1));
    const timelineInfo = await collectCanonTimelineContext({ ledger });
    const [canonDb, worldInfoContext] = await Promise.all([
        loadCanonDb(),
        collectActivatedTavernWorldInfo({
            novelData,
            ledger,
            extraTexts: [
                userBrief,
                ledger?.storyBlueprint?.premise || '',
                ledger?.storyBlueprint?.seedNotes || '',
            ],
            planningMode: true,
            excludeLoreTitles: timelineInfo.titles,
        }),
    ]);
    const loreBundle = await loadActiveLoreBundle(ledger, canonDb);
    updateLiveProgress('outline', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 结合最新结尾、人物灵魂卡${timelineInfo.text ? '、原著时间线锚点' : ''}${worldInfoContext ? '与纯净资料库/世界书' : ''}策划连续 ${count} 章原味分镜大纲...`,
    });

    try {
        const res = await generateDirectorOutline({
            novelData,
            continuedChapters,
            ledger,
            userBrief,
            selectedHookIds,
            sceneCount,
            chapterCount: count,
            paceMode,
            worldInfoContext,
            canonTimelineContext: timelineInfo.text,
            loreItems: loreBundle.items,
            signal: ctrl.signal,
            callModel: caller.callModel,
        });

        ledger.draftOutline = {
            userBrief: String(userBrief || '').trim(),
            outlineText: res.outlineText,
            chapters: res.chapters,
            sceneCount: Number(sceneCount) || 4,
            chapterCount: count,
            paceMode: paceMode || 'slow',
            selectedHookIds: [...(selectedHookIds || [])],
            targetChapterIndex: res.targetChapterIndex,
            updatedAt: res.generatedAt,
        };
        await saveLedger(ledger);
        const rangeLabel = res.chapters.length > 1
            ? `第 ${res.targetChapterIndex}~${res.endChapterIndex} 章（共 ${res.chapters.length} 章分镜队列）`
            : `第 ${res.targetChapterIndex} 章`;
        updateLiveProgress('outline', {
            isRunning: false,
            text: `${rangeLabel}分章大纲已生成，可微调后直接点「填入」或「开写此章」。`,
        });
        await refreshReaderWidgets();
        globalThis.toastr?.success?.(`${rangeLabel}原味导演大纲已就绪！`, '小说续写阅读器');
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('outline', { isRunning: false, isError: false, text: '大纲生成已手动停止（原已保存大纲未改动）。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('outline', {
            isRunning: false,
            isError: true,
            text: `生成大纲失败：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`生成导演大纲失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('outline', ctrl);
    }
}

function applyDirectorOutlineToChatInput(outlineText, { autoSend = false } = {}) {
    const text = String(outlineText || '').trim();
    if (!text) {
        globalThis.toastr?.warning?.('当前大纲内容为空，请先生成或输入大纲', '小说续写阅读器');
        return;
    }
    const textarea = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('send_textarea'));
    if (!textarea) {
        globalThis.toastr?.error?.('未找到聊天输入框 #send_textarea', '小说续写阅读器');
        return;
    }
    textarea.value = text;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
    closeWorkbench();
    textarea.focus();

    if (autoSend) {
        requestAnimationFrame(() => {
            const sendBtn = document.getElementById('send_but');
            if (sendBtn && !sendBtn.classList.contains('displayNone')) {
                sendBtn.click();
            } else {
                globalThis.toastr?.info?.('大纲已填入底部输入框，请点击发送按钮开始续写！', '小说续写阅读器');
            }
        });
    } else {
        globalThis.toastr?.success?.('原味导演大纲已填入底部聊天输入框，确认无误后直接点发送即可续写！', '小说续写阅读器');
    }
}

async function getLatestChapterAnchorInfo() {
    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const continuedChapters = collectContinuedChaptersFromChat(novelData);
    const excludeFlashback = ledger?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
    const recastConfig = ledger?.narrativeConfig?.recast || null;
    const anchor = resolveLatestChapterAnchor(novelData, continuedChapters, { excludeFlashback, recastConfig });
    const summarySet = new Set(
        (ledger?.summaries || [])
            .filter(s => s && Number(s.chapterIndex) > 0 && String(s.summary || '').trim())
            .map(s => Number(s.chapterIndex)),
    );
    const missingSummaryCount = continuedChapters.filter(c => !summarySet.has(Number(c.index))).length;
    return {
        ...anchor,
        continuedCount: continuedChapters.length,
        missingSummaryCount,
    };
}

let deepRewriteInFlight = false;

async function runDeepRewriteLatestTask({ targetMsgRef = null, triggerSource = 'manual', extraDirective = '' } = {}) {
    if (deepRewriteInFlight) {
        if (triggerSource === 'manual') {
            globalThis.toastr?.warning?.('当前已有深度诊断重塑任务正在执行，请稍候', '小说续写阅读器');
        }
        return;
    }

    const context = getContext();
    const chat = context?.chat;
    if (!Array.isArray(chat)) return;

    let msg = targetMsgRef;
    let floorIndex = msg ? chat.indexOf(msg) : -1;
    let chapterIndex = Number(msg?.extra?.novelChapterIndex || 0);

    if (!msg || floorIndex < 0) {
        const status = getLatestClicheStatus();
        if (!status.hasContinuedFloor) {
            if (triggerSource === 'manual') {
                globalThis.toastr?.warning?.('当前还没有 AI 续写章节可供深度重塑', '小说续写阅读器');
            }
            return;
        }
        floorIndex = status.floorIndex;
        chapterIndex = status.chapterIndex;
        msg = chat[floorIndex];
    }
    if (!msg) return;

    const rawOriginal = String(msg.mes || '');
    const draftCheck = validateDraftForRewrite(rawOriginal);
    if (!draftCheck.ok) {
        updateLiveProgress('cliche', {
            isRunning: false,
            isError: true,
            text: `已拦截第 ${chapterIndex || '?'} 章重塑：${draftCheck.reason}`,
        });
        globalThis.toastr?.warning?.(`${draftCheck.reason}`, '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('cliche');
    let caller;
    try {
        caller = createPresetModelCaller({ role: 'rewrite', signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('cliche', ctrl);
        updateLiveProgress('cliche', {
            isRunning: false,
            isError: true,
            text: `无法启动深度重塑：${err?.message || err}`,
        });
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    deepRewriteInFlight = true;
    const settings = getSettings();
    const beforeScan = scanStoryCliches(rawOriginal, settings.clicheBlacklist);
    const hadGameWrapper = /<game>[\s\S]*<\/game>/i.test(rawOriginal);
    const origSwipeId = Number.isFinite(msg.swipe_id) ? msg.swipe_id : 0;
    const modeTag = triggerSource === 'auto' ? '自动深度重塑' : '深度诊断重塑';

    updateLiveProgress('cliche', {
        isRunning: true,
        isError: false,
        text: `${modeTag}启动：正在使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 对第 ${chapterIndex || '?'} 章（初稿 ${draftCheck.charCount} 字）执行 5 项病灶诊断与推翻重写...`,
    });
    if (triggerSource === 'auto') {
        globalThis.toastr?.info?.(
            `初稿校验通过（${draftCheck.charCount} 字），正在用 [${caller.modelLabel}] 自动深度重塑第 ${chapterIndex || '?'} 章...`,
            '小说续写阅读器',
        );
    }

    try {
        const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
        const allContinued = collectContinuedChaptersFromChat(novelData);
        const prevContinued = chapterIndex > 0
            ? allContinued.filter(c => Number(c.index) < chapterIndex)
            : allContinued.slice(0, -1);
        const excludeFlashback = ledger?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
        const prevChapterAnchor = resolveLatestChapterAnchor(novelData, prevContinued, { excludeFlashback });
        const authorOutline = String(msg.extra?.novelAuthorOutline || '').trim();
        const worldInfoContext = await collectActivatedTavernWorldInfo({
            novelData,
            ledger,
            extraTexts: [draftCheck.storyText, authorOutline],
        });

        const effectiveChapterIndex = chapterIndex || (prevChapterAnchor?.nextChapterIndex || 1);
        const recentBridge = buildUnarchivedRecentChaptersBridge({
            novelData,
            continuedChapters: prevContinued,
            ledger,
            upToChapterIndex: effectiveChapterIndex - 1,
            excludeFlashback,
            maxItems: 8,
        });

        const { systemPrompt, prompt, driftSummary } = buildDeepRewritePrompt({
            draftText: draftCheck.storyText,
            chapterIndex: effectiveChapterIndex,
            authorOutline,
            prevChapterAnchor,
            novelData,
            ledger,
            scanReport: beforeScan,
            customBlacklistText: settings.clicheBlacklist,
            extraDirective,
            worldInfoContext,
            narrativeConfig: ledger?.narrativeConfig,
            recentChaptersBridgeLines: recentBridge.lines,
            includeNovelState: Boolean(settings.enableAutoStateBlock),
        });

        const rawOutput = await caller.callModel({
            stage: 'deep_diagnosis_rewrite',
            systemPrompt,
            prompt,
        });
        throwIfAborted(ctrl.signal);

        const { diagnosisPre, rewrittenContent, extractedState } = parseDeepRewriteResponse(rawOutput, draftCheck.charCount);
        const finalMes = hadGameWrapper ? `<game>\n${rewrittenContent}\n</game>` : rewrittenContent;

        // Re-resolve live floor index in case preceding user outline floor was folded during async call
        const liveFloorIdx = chat.indexOf(msg);
        if (liveFloorIdx < 0) {
            throw new Error('目标章节楼层在重写期间已移除，已取消写入');
        }

        if (!Array.isArray(msg.swipes) || msg.swipes.length === 0) {
            msg.swipes = [rawOriginal];
        }
        msg.swipes.push(finalMes);
        const newSwipeId = msg.swipes.length - 1;
        msg.swipe_id = newSwipeId;
        msg.mes = finalMes;

        const afterScan = scanStoryCliches(finalMes, settings.clicheBlacklist);
        const afterChars = rewrittenContent.replace(/\s+/g, '').length;

        msg.extra = msg.extra || {};
        msg.extra.novelClicheHits = afterScan.totalHits;
        msg.extra.novelDeepRewrittenSwipes = {
            ...(msg.extra.novelDeepRewrittenSwipes || {}),
            [origSwipeId]: true,
            [newSwipeId]: true,
        };
        if (extractedState?.hasState) {
            await persistExtractedChapterState({
                msg,
                floorIndex: liveFloorIdx,
                swipeId: newSwipeId,
                extracted: extractedState,
                chapterIndex: effectiveChapterIndex,
                novelData,
                settings,
            });
        } else if (msg.extra.novelContinuationStateBySwipe?.[origSwipeId]) {
            msg.extra.novelContinuationStateBySwipe[newSwipeId] = msg.extra.novelContinuationStateBySwipe[origSwipeId];
        }

        const freshLedger = await loadLedger();
        freshLedger.latestRewriteReport = {
            chapterIndex: effectiveChapterIndex,
            triggerSource,
            modelLabel: caller.modelLabel,
            presetLabel: caller.presetLabel,
            beforeChars: draftCheck.charCount,
            afterChars,
            beforeCliches: beforeScan.totalHits,
            afterCliches: afterScan.totalHits,
            driftSummary,
            diagnosisPre,
            createdAt: Date.now(),
        };
        await saveLedger(freshLedger);

        context.updateMessageBlock?.(liveFloorIdx, msg);
        await context.saveChat?.();
        updateLiveProgress('cliche', {
            isRunning: false,
            text: `${modeTag}完成（${caller.modelLabel}）：字数 ${draftCheck.charCount} → ${afterChars} 字 · 八股 ${beforeScan.totalHits} → ${afterScan.totalHits} 处（初稿已保留为上一页 Swipe，可随时左右滑动对比，下方可展开完整 5 项诊断报告）。`,
        });
        await refreshReaderWidgets();
        globalThis.toastr?.success?.(
            `第 ${effectiveChapterIndex} 章深度重塑完成（${afterChars} 字 · 八股 ${beforeScan.totalHits}→${afterScan.totalHits}），初稿已保留在上一页！`,
            '小说续写阅读器',
        );

        // If neither the original draft nor the rewrite emitted `<novel_state>`, run lightweight fallback summary
        if (
            settings.enableAutoStateBlock
            && settings.autoFallbackChapterSummary
            && !msg.extra?.novelContinuationStateBySwipe?.[newSwipeId]?.summary
        ) {
            setTimeout(() => {
                void runFallbackSingleChapterSummary(msg, effectiveChapterIndex);
            }, 300);
        }
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('cliche', { isRunning: false, isError: false, text: `${modeTag}已手动停止（原初稿已安全保留）。` });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('cliche', {
            isRunning: false,
            isError: true,
            text: `${modeTag}未覆盖原稿：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`深度重塑失败（原初稿已保留）：${error?.message || error}`, '小说续写阅读器');
    } finally {
        deepRewriteInFlight = false;
        endBackgroundTaskController('cliche', ctrl);
    }
}

async function runSurgicalDeclicheLatestTask() {
    const status = getLatestClicheStatus();
    if (!status.hasContinuedFloor) {
        globalThis.toastr?.warning?.('当前还没有 AI 续写章节可供精修', '小说续写阅读器');
        return;
    }

    const context = getContext();
    const msg = context?.chat?.[status.floorIndex];
    if (!msg) return;

    const rawOriginal = String(msg.mes || '');
    const draftCheck = validateDraftForRewrite(rawOriginal);
    if (!draftCheck.ok) {
        updateLiveProgress('cliche', {
            isRunning: false,
            isError: true,
            text: `已拦截局部精修：${draftCheck.reason}`,
        });
        globalThis.toastr?.warning?.(`${draftCheck.reason}`, '小说续写阅读器');
        return;
    }

    const ctrl = beginBackgroundTaskController('cliche');
    let caller;
    try {
        caller = createPresetModelCaller({ role: 'rewrite', signal: ctrl.signal });
    } catch (err) {
        endBackgroundTaskController('cliche', ctrl);
        globalThis.toastr?.warning?.(err?.message || String(err), '小说续写阅读器');
        return;
    }

    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const worldInfoContext = await collectActivatedTavernWorldInfo({
        novelData,
        ledger,
        extraTexts: [draftCheck.storyText],
    });
    const hadGameWrapper = /<game>[\s\S]*<\/game>/i.test(rawOriginal);

    updateLiveProgress('cliche', {
        isRunning: true,
        isError: false,
        text: `使用 [${caller.modelLabel}] · 预设 [${caller.presetLabel}] 对第 ${status.chapterIndex} 章执行局部去八股精修（原稿将自动保留为上一个分支）...`,
    });

    try {
        const { systemPrompt, prompt } = buildSurgicalDeclichePrompt({
            storyText: draftCheck.storyText,
            scanReport: status.report,
            styleProfile: ledger.styleProfile,
            customBlacklistText: getSettings().clicheBlacklist,
            worldInfoContext,
            narrativeConfig: ledger?.narrativeConfig,
        });
        const refinedRaw = await caller.callModel({ systemPrompt, prompt });
        throwIfAborted(ctrl.signal);
        const refinedCheck = validateDraftForRewrite(refinedRaw, {
            minChars: Math.min(120, Math.floor(draftCheck.charCount * 0.35)),
        });
        if (!refinedCheck.ok) {
            throw new Error(`精修返回异常（${refinedCheck.reason}），已保留原稿未覆盖`);
        }

        const finalMes = hadGameWrapper ? `<game>\n${refinedCheck.storyText}\n</game>` : refinedCheck.storyText;
        const liveFloorIdx = context.chat.indexOf(msg);
        if (liveFloorIdx < 0) {
            throw new Error('目标章节楼层已移除');
        }
        if (!Array.isArray(msg.swipes) || msg.swipes.length === 0) {
            msg.swipes = [rawOriginal];
        }
        msg.swipes.push(finalMes);
        msg.swipe_id = msg.swipes.length - 1;
        msg.mes = finalMes;

        const afterScan = scanStoryCliches(finalMes, getSettings().clicheBlacklist);
        msg.extra = msg.extra || {};
        msg.extra.novelClicheHits = afterScan.totalHits;

        context.updateMessageBlock?.(liveFloorIdx, msg);
        await context.saveChat?.();
        updateLiveProgress('cliche', {
            isRunning: false,
            text: `局部去八股完成！八股命中数由 ${status.report?.totalHits ?? 0} 处降至 ${afterScan.totalHits} 处（原稿已自动保留在上一条 Swipe 分支，可随时左右切换）。`,
        });
        await refreshReaderWidgets();
        globalThis.toastr?.success?.(
            `局部去八股完成：${status.report?.totalHits ?? 0} → ${afterScan.totalHits} 处！`,
            '小说续写阅读器',
        );
    } catch (error) {
        if (isAbortError(error) || ctrl.signal.aborted) {
            updateLiveProgress('cliche', { isRunning: false, isError: false, text: '局部去八股精修已手动停止（原稿已保留）。' });
            await refreshReaderWidgets();
            return;
        }
        updateLiveProgress('cliche', {
            isRunning: false,
            isError: true,
            text: `精修失败：${error?.message || error}`,
        });
        globalThis.toastr?.error?.(`局部去八股精修失败：${error?.message || error}`, '小说续写阅读器');
    } finally {
        endBackgroundTaskController('cliche', ctrl);
    }
}

async function handleUpdateNarrativeConfig(patch = {}) {
    const ledger = await loadLedger();
    ledger.narrativeConfig = normalizeNarrativeConfig({
        ...(ledger.narrativeConfig || {}),
        ...(patch || {}),
    });
    await saveLedger(ledger);
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
}

async function handleEditOriginalChapter(chapterIndex, patch = {}) {
    const novelData = await loadNovelData();
    if (!novelData?.chapters?.length) return;
    const target = novelData.chapters.find(c => Number(c.index) === Number(chapterIndex));
    if (!target) return;
    if (patch.title !== undefined) {
        target.title = String(patch.title || '').trim() || `第 ${target.index} 章`;
    }
    if (patch.content !== undefined) {
        const cleanContent = String(patch.content || '').trim();
        target.content = cleanContent;
        target.wordCount = cleanContent.replace(/\s+/g, '').length;
    }
    if (patch.timelineRole !== undefined) {
        target.timelineRole = normalizeTimelineRole(patch.timelineRole);
    }
    await saveNovelData(novelData);
    await mountOriginalAnchorChaptersToChat(novelData, novelData.cutoffChapterIndex, {
        focusChapterIndex: novelData.viewingChapterIndex || novelData.cutoffChapterIndex,
    });
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    globalThis.toastr?.success?.(`已保存第 ${target.index} 章修改`, '小说续写阅读器');
}

async function handleAddOriginalChapter({ title = '', content = '', timelineRole = 'main', insertAfterIndex = null } = {}) {
    const cleanContent = String(content || '').trim();
    if (!cleanContent) {
        globalThis.toastr?.warning?.('章节正文不能为空', '小说续写阅读器');
        return;
    }
    const existing = await loadNovelData();
    const novelData = existing || {
        title: '新建小说',
        totalChapters: 0,
        cutoffChapterIndex: 0,
        viewingChapterIndex: 1,
        chapters: [],
    };
    const newCh = {
        index: novelData.chapters.length + 1,
        title: String(title || '').trim() || `第 ${novelData.chapters.length + 1} 章`,
        content: cleanContent,
        wordCount: cleanContent.replace(/\s+/g, '').length,
        timelineRole: normalizeTimelineRole(timelineRole),
    };
    const insertPos = Number.isFinite(Number(insertAfterIndex)) && Number(insertAfterIndex) >= 0
        ? Math.min(novelData.chapters.length, Math.max(0, Number(insertAfterIndex)))
        : novelData.chapters.length;
    novelData.chapters.splice(insertPos, 0, newCh);
    const reindexed = reindexNovelChapters(novelData);
    if (!existing) {
        reindexed.cutoffChapterIndex = reindexed.totalChapters;
    }
    await saveNovelData(reindexed);
    await mountOriginalAnchorChaptersToChat(reindexed, reindexed.cutoffChapterIndex, {
        focusChapterIndex: Math.min(reindexed.totalChapters, insertPos + 1),
    });
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    globalThis.toastr?.success?.(`已新增章节（当前共 ${reindexed.totalChapters} 章）`, '小说续写阅读器');
}

async function handleDeleteOriginalChapter(chapterIndex) {
    const novelData = await loadNovelData();
    if (!novelData?.chapters?.length) return;
    const beforeLen = novelData.chapters.length;
    novelData.chapters = novelData.chapters.filter(c => Number(c.index) !== Number(chapterIndex));
    if (novelData.chapters.length === beforeLen) return;
    if (novelData.chapters.length === 0) {
        await clearNovelData();
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.info?.('已删除最后一章并清空原著目录', '小说续写阅读器');
        return;
    }
    if (Number(chapterIndex) <= Number(novelData.cutoffChapterIndex || beforeLen)) {
        novelData.cutoffChapterIndex = Math.max(1, Number(novelData.cutoffChapterIndex || beforeLen) - 1);
    }
    const reindexed = reindexNovelChapters(novelData);
    await saveNovelData(reindexed);
    await mountOriginalAnchorChaptersToChat(reindexed, reindexed.cutoffChapterIndex, {
        focusChapterIndex: Math.min(reindexed.cutoffChapterIndex, Math.max(1, Number(chapterIndex) - 1)),
    });
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    globalThis.toastr?.success?.(`已删除第 ${chapterIndex} 章（剩余 ${reindexed.totalChapters} 章并自动重排）`, '小说续写阅读器');
}

async function handleBulkUpdateOriginalChapters({ rangeText = '', action = 'mark_flashback' } = {}) {
    const novelData = await loadNovelData();
    if (!novelData?.chapters?.length) {
        globalThis.toastr?.warning?.('当前没有可操作的原著章节', '小说续写阅读器');
        return;
    }
    const indices = parseChapterRangeSpec(rangeText, novelData.chapters.length);
    if (indices.length === 0) {
        globalThis.toastr?.warning?.('请输入有效的章号或区间（例如：78-135 或 10, 12-15）', '小说续写阅读器');
        return;
    }
    const targetSet = new Set(indices);

    if (action === 'delete') {
        const remaining = novelData.chapters.filter(c => !targetSet.has(Number(c.index)));
        if (remaining.length === 0) {
            await clearNovelData();
            await refreshReaderWidgets();
            await refreshSettingsStatusCard();
            globalThis.toastr?.info?.(`已批量删除全部 ${indices.length} 章`, '小说续写阅读器');
            return;
        }
        const deletedBeforeCutoff = indices.filter(idx => idx <= Number(novelData.cutoffChapterIndex || novelData.chapters.length)).length;
        novelData.chapters = remaining;
        novelData.cutoffChapterIndex = Math.max(1, Number(novelData.cutoffChapterIndex || remaining.length) - deletedBeforeCutoff);
        const reindexed = reindexNovelChapters(novelData);
        await saveNovelData(reindexed);
        await mountOriginalAnchorChaptersToChat(reindexed, reindexed.cutoffChapterIndex, {
            focusChapterIndex: reindexed.cutoffChapterIndex,
        });
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(`已批量删除 ${indices.length} 章（剩余 ${reindexed.totalChapters} 章并已自动重排）`, '小说续写阅读器');
        return;
    }

    const roleMap = {
        mark_main: 'main',
        mark_reference: 'reference',
        mark_flashback: 'flashback',
        mark_skip: 'skip',
    };
    const nextRole = roleMap[action] || 'main';
    let touched = 0;
    for (const ch of novelData.chapters) {
        if (targetSet.has(Number(ch.index))) {
            ch.timelineRole = nextRole;
            touched += 1;
        }
    }
    await saveNovelData(novelData);
    await mountOriginalAnchorChaptersToChat(novelData, novelData.cutoffChapterIndex, {
        focusChapterIndex: novelData.viewingChapterIndex || novelData.cutoffChapterIndex,
    });
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    const roleLabelMap = {
        main: '主线正叙',
        reference: '基准时间线',
        flashback: '倒叙/插叙',
        skip: '跳过',
    };
    const roleName = roleLabelMap[nextRole] || '主线正叙';
    globalThis.toastr?.success?.(`已将 ${touched} 个章节标记为「${roleName}」`, '小说续写阅读器');
}

/* ==========================================================================
   Import & Settings Handlers
   ========================================================================== */
async function handleImportNovelFile(file) {
    try {
        const context = getContext();
        const hasActiveConversation = Boolean(
            context?.chatId
            || context?.getCurrentChatId?.()
            || context?.groupId
            || (context?.characterId !== undefined && context?.characterId !== null),
        );
        if (!hasActiveConversation) {
            globalThis.toastr?.warning?.('请先打开一个角色卡并进入具体对话后再导入小说（小说数据按对话独立绑定）', '小说续写阅读器');
            return;
        }
        const novelData = parseNovelTxt(await file.text(), file.name);
        if (novelData.totalChapters === 0) {
            globalThis.toastr?.warning?.('未能在文件中解析出有效文本内容', '小说续写阅读器');
            return;
        }
        await saveNovelData(novelData);
        await mountOriginalAnchorChaptersToChat(novelData, novelData.cutoffChapterIndex);
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(
            `已绑定当前对话并导入《${novelData.title}》（共 ${novelData.totalChapters} 章，#1~#${novelData.totalChapters} 一一对应）！`,
            '小说续写阅读器',
        );
    } catch (err) {
        globalThis.toastr?.error?.(`导入失败：${err?.message || err}`, '小说续写阅读器');
    }
}

async function handleImportCanonFiles(files) {
    const canonDb = await loadCanonDb();
    let addedCount = 0;
    let skippedDisabled = 0;
    let skippedNoise = 0;
    let sanitizedEjs = 0;
    for (const file of files) {
        const parsed = parseSupplementaryDatabaseDetailed(await file.text(), file.name);
        if (parsed.items.length > 0) {
            canonDb.sources = [...new Set([...(canonDb.sources || []), file.name])];
            canonDb.items.push(...parsed.items);
            addedCount += parsed.items.length;
        }
        skippedDisabled += parsed.stats.skippedDisabled;
        skippedNoise += parsed.stats.skippedNoise;
        sanitizedEjs += parsed.stats.sanitizedEjsCount;
    }
    await saveCanonDb(canonDb);
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    const cleanNote = (skippedDisabled || skippedNoise || sanitizedEjs)
        ? `（已过滤 ${skippedDisabled} 禁用 / ${skippedNoise} 跑团杂项，清洗 ${sanitizedEjs} 条 EJS）`
        : '';
    globalThis.toastr?.success?.(`已挂载 ${addedCount} 条私有补充设定${cleanNote}`, '小说续写阅读器');
}

async function importRawTextAsGlobalLorePack(rawText, sourceName) {
    const cleanName = String(sourceName || '同人资料库').replace(/\.(json|jsonl|md|txt)$/i, '').trim() || '同人资料库';
    const parsed = parseSupplementaryDatabaseDetailed(rawText, cleanName);
    if (parsed.items.length === 0) {
        throw new Error(`《${cleanName}》清洗后没有可用设定词条（可能全部为禁用或跑团规则）`);
    }
    const existingPacks = await listGlobalLorePacks();
    const matchedPrev = existingPacks.find(p => p && p.name === cleanName);
    const packId = matchedPrev?.id || `pack_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const packMeta = {
        id: packId,
        name: cleanName,
        sourceFile: String(sourceName || cleanName),
        importedAt: Date.now(),
        rawCount: parsed.stats.rawCount,
        keptEntries: parsed.stats.keptEntries,
        itemCount: parsed.stats.itemCount,
        worldCoreCount: parsed.stats.worldCoreCount,
        skippedDisabled: parsed.stats.skippedDisabled,
        skippedNoise: parsed.stats.skippedNoise,
        sanitizedEjsCount: parsed.stats.sanitizedEjsCount,
        splitLongCount: parsed.stats.splitLongCount,
        regexKeyCount: parsed.stats.regexKeyCount,
        totalChars: parsed.stats.totalChars,
    };
    await saveGlobalLorePack(packMeta, {
        id: packId,
        name: cleanName,
        worldCoreDigest: parsed.worldCoreDigest,
        items: parsed.items,
    });

    // Auto-enable this pack for the current novel chat
    const ledger = await loadLedger();
    const curIds = Array.isArray(ledger.narrativeConfig?.activeLorePackIds)
        ? ledger.narrativeConfig.activeLorePackIds
        : [];
    if (!curIds.includes(packId)) {
        ledger.narrativeConfig = normalizeNarrativeConfig({
            ...(ledger.narrativeConfig || {}),
            activeLorePackIds: [...curIds, packId],
        });
        await saveLedger(ledger);
    }
    return packMeta;
}

async function handleImportGlobalLoreFiles(files) {
    const imported = [];
    try {
        for (const file of files) {
            const meta = await importRawTextAsGlobalLorePack(await file.text(), file.name);
            imported.push(meta);
        }
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        const summary = imported
            .map(m => `《${m.name}》保留 ${m.keptEntries} 条核心（${m.itemCount} 块，跳过 ${m.skippedDisabled} 禁用/${m.skippedNoise} 杂项，清洗 ${m.sanitizedEjsCount} EJS）`)
            .join('；');
        globalThis.toastr?.success?.(`全局资料库已就绪并在当前对话启用：${summary}`, '小说续写阅读器');
    } catch (err) {
        globalThis.toastr?.error?.(`导入全局资料库失败：${err?.message || err}`, '小说续写阅读器');
    }
}

async function handleImportTavernWorldbookAsLorePack(bookName) {
    try {
        const rawJson = await loadTavernWorldbookRawJson(bookName);
        const meta = await importRawTextAsGlobalLorePack(rawJson, bookName);
        await refreshReaderWidgets();
        await refreshSettingsStatusCard();
        globalThis.toastr?.success?.(
            `已将酒馆世界书《${meta.name}》清洗为全局资料库：保留 ${meta.keptEntries} 条核心（${meta.itemCount} 块，跳过 ${meta.skippedDisabled} 禁用 / ${meta.skippedNoise} 跑团规则，清洗 ${meta.sanitizedEjsCount} 条 EJS）`,
            '小说续写阅读器',
        );
    } catch (err) {
        globalThis.toastr?.error?.(`导入世界书失败：${err?.message || err}`, '小说续写阅读器');
    }
}

async function handleToggleGlobalLorePack(packId, enabled) {
    const ledger = await loadLedger();
    const curIds = Array.isArray(ledger.narrativeConfig?.activeLorePackIds)
        ? [...ledger.narrativeConfig.activeLorePackIds]
        : [];
    const nextIds = enabled
        ? [...new Set([...curIds, packId])]
        : curIds.filter(id => id !== packId);
    ledger.narrativeConfig = normalizeNarrativeConfig({
        ...(ledger.narrativeConfig || {}),
        activeLorePackIds: nextIds,
    });
    await saveLedger(ledger);
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
}

async function handleDeleteGlobalLorePack(packId) {
    await deleteGlobalLorePack(packId);
    const ledger = await loadLedger();
    const curIds = Array.isArray(ledger.narrativeConfig?.activeLorePackIds)
        ? ledger.narrativeConfig.activeLorePackIds
        : [];
    if (curIds.includes(packId)) {
        ledger.narrativeConfig = normalizeNarrativeConfig({
            ...(ledger.narrativeConfig || {}),
            activeLorePackIds: curIds.filter(id => id !== packId),
        });
        await saveLedger(ledger);
    }
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();
    globalThis.toastr?.info?.('已删除该全局资料库包', '小说续写阅读器');
}

async function handleLookupLoreCharacter(name) {
    const query = String(name || '').trim();
    if (!query) return null;
    const [ledger, canonDb] = await Promise.all([loadLedger(), loadCanonDb()]);
    const loreBundle = await loadActiveLoreBundle(ledger, canonDb);
    const hit = lookupLoreEntriesByName(query, loreBundle.items, { maxChars: 1400 });
    if (hit?.summary) {
        return {
            title: hit.item.title,
            source: hit.item.source || '资料库',
            summary: hit.summary,
        };
    }
    // Fallback: also scan all installed global packs even if not yet toggled on
    const allPacks = await listGlobalLorePacks();
    for (const meta of allPacks) {
        const bundle = await loadActiveLoreBundle({ narrativeConfig: { activeLorePackIds: [meta.id] } }, null);
        const fallbackHit = lookupLoreEntriesByName(query, bundle.items, { maxChars: 1400 });
        if (fallbackHit?.summary) {
            return {
                title: fallbackHit.item.title,
                source: `${meta.name}（未勾选启用，建议前往设定库勾选）`,
                summary: fallbackHit.summary,
            };
        }
    }
    const charMatch = (ledger.characters || []).find(
        c => c?.name && String(c.name).trim().toLowerCase() === query.toLowerCase(),
    );
    if (charMatch) {
        return {
            title: charMatch.name,
            source: '人物灵魂档案',
            summary: [charMatch.canonFoundation, charMatch.currentAppearance, charMatch.voiceAndQuotes]
                .filter(Boolean)
                .join('\n'),
        };
    }
    return null;
}

function handleUpdateSetting(key, value) {
    const settings = getSettings();
    settings[key] = value;
    saveExtensionSettings();
    if (key === 'enabled' && !settings.enabled) {
        getContext()?.setExtensionPrompt?.(EXTENSION_PROMPT_TAG, '', extension_prompt_types.NONE, 0);
        getContext()?.setExtensionPrompt?.(EXTENSION_PROMPT_TRAILER_TAG, '', extension_prompt_types.NONE, 0);
    }
    applyReaderBodyClasses(settings);
    const masterChk = document.getElementById('tt-novel-chk-enabled-entry');
    if (masterChk && key === 'enabled') masterChk.checked = Boolean(value);
    void refreshSettingsStatusCard();
}

function handleToggleSetting(key) {
    const settings = getSettings();
    handleUpdateSetting(key, !settings[key]);
}

/* ==========================================================================
   Ultra-Compact Tavern Extension Settings Drawer Entry Card
   ========================================================================== */
function mountSettingsPanel() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('tt_novel_continuation_panel')) return;

    const settings = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'tt_novel_continuation_panel';
    wrapper.className = 'inline-drawer';
    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>小说创作与续写工作台 (v1.9)</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content tt-novel-settings-body">
            <div id="tt-novel-status-card" class="tt-novel-status-card">正在读取当前对话状态...</div>
            <div class="tt-novel-action-bar">
                <button type="button" id="tt-novel-open-workbench" class="menu_button tt-novel-btn-sm tt-novel-btn-primary">
                    打开工作台
                </button>
                <button type="button" id="tt-novel-quick-new-book" class="menu_button tt-novel-btn-sm">
                    新书立项
                </button>
                <label class="menu_button tt-novel-btn-sm tt-novel-file-label">
                    <i class="fa-solid fa-file-import"></i> 导入原著
                    <input type="file" id="tt-novel-quick-import" accept=".txt,.md,text/plain,text/markdown,*/*" hidden />
                </label>
            </div>
            <label class="checkbox_label">
                <input type="checkbox" id="tt-novel-chk-enabled-entry" ${settings.enabled ? 'checked' : ''} />
                <span>启用小说插件（关闭时还原普通聊天）</span>
            </label>
        </div>
    `;

    container.appendChild(wrapper);

    wrapper.querySelector('#tt-novel-open-workbench')?.addEventListener('click', () => {
        void openWorkbench('create');
    });
    wrapper.querySelector('#tt-novel-quick-new-book')?.addEventListener('click', () => {
        void openWorkbench('blueprint');
    });
    wrapper.querySelector('#tt-novel-quick-import')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (file) await handleImportNovelFile(file);
        e.target.value = '';
    });
    wrapper.querySelector('#tt-novel-chk-enabled-entry')?.addEventListener('change', (e) => {
        handleUpdateSetting('enabled', Boolean(e.target.checked));
    });

    void refreshSettingsStatusCard();
}

async function refreshSettingsStatusCard() {
    const card = document.getElementById('tt-novel-status-card');
    if (!card) return;

    const [novelData, ledger, canonDb, globalPacks] = await Promise.all([
        loadNovelData(),
        loadLedger(),
        loadCanonDb(),
        listGlobalLorePacks(),
    ]);
    const meta = getRuntimeMeta();
    const openHooksCount = (ledger?.hooks || []).filter(h => h.status !== 'resolved').length;
    const sp = ledger?.styleProfile;
    const bp = ledger?.storyBlueprint;
    const nCfg = normalizeNarrativeConfig(ledger?.narrativeConfig);
    const activePackCount = (nCfg.activeLorePackIds || []).filter(id => globalPacks.some(p => p.id === id)).length;
    const recastTag = nCfg.recast?.enabled
        ? ` · 换角仿写 #${nCfg.recast.sourceCursorChapter}`
        : '';
    const novelLine = novelData
        ? `<b>原著</b>：《${escapeHtml(novelData.title)}》（${novelData.totalChapters}章 · 锚点 #${novelData.cutoffChapterIndex}${escapeHtml(recastTag)}）`
        : (hasStoryBlueprint(bp)
            ? `<b>作品</b>：《${escapeHtml(bp.title || '新书立项')}》（${bp.creationMode === 'fanfic_new' ? '同人新开坑' : '原创世界观'} · ${bp.volumes?.length || 0}卷蓝图）`
            : '<b>作品</b>：尚未导入原著或立项新书');
    const scoreChain = Array.isArray(sp?.roundHistory) && sp.roundHistory.length > 0
        ? ` · ${sp.roundHistory.map(r => `R${r.round} ${r.score ?? '?'}分`).join('→')}`
        : '';
    const styleLine = sp?.styleCard
        ? `<b>文风</b>：${String(sp.styleCard).length}字${escapeHtml(scoreChain)}`
        : '<b>文风</b>：未生成';
    const memLine = `<b>设定</b>：${ledger.characters.length} 人物 · ${ledger.chronicle.length} 编年史 · ${openHooksCount} 伏笔 · ${activePackCount} 全局资料包 / ${canonDb.items.length} 私有设定`;
    const presetLine = `<b>通道</b>：<code>${escapeHtml(meta.activeModel)}</code> · <code>${escapeHtml(meta.presetLabel)}</code>`;

    card.innerHTML = `<div>${novelLine}</div><div>${styleLine}</div><div>${memLine}</div><div>${presetLine}</div>`;
}

let initialized = false;

export async function init() {
    if (initialized) return;
    initialized = true;

    const context = getContext();
    const settings = getSettings();

    mountSettingsPanel();
    mountReaderUi({
        getSettings,
        onUpdateSetting: handleUpdateSetting,
        onToggleSetting: handleToggleSetting,
        onStopTask: stopBackgroundTask,
        onAutoDetectNarrativeStructure: runAutoDetectNarrativeStructureTask,
        onUpdateNarrativeConfig: handleUpdateNarrativeConfig,
        onEditOriginalChapter: handleEditOriginalChapter,
        onAddOriginalChapter: handleAddOriginalChapter,
        onDeleteOriginalChapter: handleDeleteOriginalChapter,
        onBulkUpdateOriginalChapters: handleBulkUpdateOriginalChapters,
        onCutoffFromChapter: handleCutoffFromChapter,
        onViewChapter: handleViewOriginalChapter,
        onImportNovelFile: handleImportNovelFile,
        onImportCanonFiles: handleImportCanonFiles,
        onImportGlobalLoreFiles: handleImportGlobalLoreFiles,
        onImportTavernWorldbookAsLorePack: handleImportTavernWorldbookAsLorePack,
        onToggleGlobalLorePack: handleToggleGlobalLorePack,
        onDeleteGlobalLorePack: handleDeleteGlobalLorePack,
        onLookupLoreCharacter: handleLookupLoreCharacter,
        listAvailableTavernWorldbooks,
        onClearCanon: async () => {
            await saveCanonDb(createEmptyCanonDb());
            await refreshReaderWidgets();
            await refreshSettingsStatusCard();
            globalThis.toastr?.info?.('已清空当前对话的同人补充设定库', '小说续写阅读器');
        },
        onClearAll: async () => {
            if (!window.confirm('确定清空当前对话导入的原著、编年史、人物灵魂档案、文风与伏笔记录吗？')) return;
            await clearNovelData();
            await saveLedger(createEmptyLedger());
            await saveCanonDb(createEmptyCanonDb());
            clearReadingProgress();
            await refreshReaderWidgets();
            await refreshSettingsStatusCard();
        },
        onRunArchive: runStoryArchiveTask,
        onBackfillChapterSummaries: runBackfillMissingChapterSummariesTask,
        onRerunArchiveBatch: (batchIndex) => runRerunArchiveBatchesTask([batchIndex]),
        onRerunFailedArchiveBatches: async () => {
            const cur = await loadLedger();
            const bad = (cur.archiveBatches || []).filter(b => b.status !== 'ok').map(b => b.batchIndex);
            if (bad.length === 0) {
                globalThis.toastr?.info?.('当前所有切片均已正常，无需重跑', '小说续写阅读器');
                return;
            }
            await runRerunArchiveBatchesTask(bad);
        },
        onResynthArchive: runResynthArchiveTask,
        onFetchCustomModels: fetchCustomApiModels,
        onFetchRewriteCustomModels: fetchRewriteCustomModels,
        onInstallBundledPurePreset: installBundledPureNovelPreset,
        onExportBundledPurePreset: exportBundledPureNovelPreset,
        onRunStyleDistill: runStyleDistillTask,
        onGenerateCustomStyleCard: runGenerateCustomStyleCardTask,
        onCompressStyleCard: runCompressStyleCardTask,
        onSaveStoryBlueprint: handleSaveStoryBlueprint,
        onGenerateMasterBlueprint: runGenerateMasterBlueprintTask,
        onAuditMasterBlueprint: runAuditMasterBlueprintTask,
        onGenerateVolumeRecap: runGenerateVolumeRecapTask,
        onGenerateDirectorOutline: runGenerateDirectorOutlineTask,
        onAuditDirectorOutline: runAuditDirectorOutlineTask,
        onApplyOutlineToChat: applyDirectorOutlineToChatInput,
        getLatestChapterAnchorInfo,
        onRunDeclicheLatest: runSurgicalDeclicheLatestTask,
        onRunDeepRewriteLatest: (opts) => runDeepRewriteLatestTask({ triggerSource: 'manual', ...(opts || {}) }),
        onConnectBridge: (url) => {
            settings.remoteBridgeUrl = url;
            saveExtensionSettings();
            connectRemoteBridge(url, { getSettings, saveExtensionSettings }, updateBridgeStatusUi);
        },
        onDisconnectBridge: () => {
            disconnectRemoteBridge();
        },
        getRuntimeMeta,
        getLatestClicheStatus,
    });

    await restoreNovelFloorsIfNeeded();
    await refreshReaderWidgets();
    await refreshSettingsStatusCard();

    if (settings.remoteBridgeUrl) {
        connectRemoteBridge(settings.remoteBridgeUrl, { getSettings, saveExtensionSettings }, updateBridgeStatusUi);
    }

    const { eventSource, eventTypes } = context;
    if (eventSource && eventTypes) {
        eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
        if (eventTypes.MESSAGE_SWIPED) {
            eventSource.on(eventTypes.MESSAGE_SWIPED, onMessageSwiped);
        }
        eventSource.on(eventTypes.CHAT_CHANGED, async () => {
            applyReaderBodyClasses(getSettings());
            await restoreNovelFloorsIfNeeded();
            await refreshReaderWidgets();
            await refreshSettingsStatusCard();
        });
    }
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { void init(); }, { once: true });
    } else {
        void init();
    }
}
