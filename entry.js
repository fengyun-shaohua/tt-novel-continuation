import { getContext } from '/scripts/extensions.js';
import { extension_prompt_roles, extension_prompt_types } from '/scripts/extension-prompts.js';
import { init as baseInit } from './index.js';
import { isContinuedNovelFloor, resolveCurrentTargetChapterIndex, resolveTimelineHooks } from './context-assembler.js';
import { refreshReaderWidgets } from './reader-ui.js';
import { loadLedger, loadNovelData, pruneLedgerAfterChapter, saveLedger } from './storage.js';

const EXTENSION_PROMPT_TRAILER_TAG = 'novel_continuation_state_trailer';
const REMOVE_PREFIX_REGEX = /^(?:\[?(?:清除|删除|移除|清空|退场|下线|失效|作废|已清除|已退场|已离场|已消耗|remove|delete|clear)\]?(?:[:：\s—\-]|$))/i;
const HOOK_RESOLVE_PREFIX_REGEX = /^[\[【]?(?:已填坑|已回收|完成|已完成|已解决|已过期|恢复|清除|删除|移除|失效|作废|取消|resolved?|clear|delete|remove)[\]】]?[:：\s\-—]*/i;

/** @type {Map<string, string>} */
let activeHookRefMap = new Map();

function stripXmlAttrAndHookTags(text) {
    return String(text || '')
        .replace(/<attr\b[^>]*>/gi, '')
        .replace(/<\/attr>/gi, '')
        .replace(/<hook\b[^>]*>/gi, '')
        .replace(/<\/hook>/gi, '')
        .trim();
}

function stripChapterSuffix(text) {
    return String(text || '')
        .replace(/[\(（]\s*第?\s*\d+\s*[章节]起?\s*[\)）]/g, '')
        .trim();
}

function extractClearFlagAndClean(text) {
    const raw = stripXmlAttrAndHookTags(text);
    const hasRemoveTag = /^[\[【]?(?:清除|删除|移除|清空|退场|下线|失效|作废|remove|delete|clear)[\]】]?(?:[:：\s\-—|｜]|$)/i.test(raw);
    const cleaned = raw
        .replace(/^[\[【]?(?:清除|删除|移除|清空|退场|下线|失效|作废|remove|delete|clear)[\]】]?[:：\s\-—]*/i, '')
        .trim();
    return { hasRemoveTag, cleaned };
}

function normalizeWorldStateEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;

    const rawCat = extractClearFlagAndClean(entry.category || '状态');
    const rawName = extractClearFlagAndClean(entry.name || '');
    const rawState = stripXmlAttrAndHookTags(entry.state || '');

    const isRemoval = Boolean(
        entry.removed
        || rawCat.hasRemoveTag
        || rawName.hasRemoveTag
        || REMOVE_PREFIX_REGEX.test(rawState),
    );

    let category = rawCat.cleaned
        .replace(/^[\[【](?:状态|人物|地点|势力|物品|卷次|时间线|原著时间线对照)[\]】]\s*/i, '')
        .trim() || '状态';

    let name = stripChapterSuffix(
        rawName.cleaned.replace(/^[\[【](?:状态|人物|地点|势力|物品|卷次|时间线|原著时间线对照)[\]】]\s*/i, ''),
    ).trim();

    let state = stripChapterSuffix(rawState);

    // Recover canonical names when LLM accidentally put `<attr name="状态">（第X章起）` as name
    if (!name || name === '状态') {
        if (['地点', '卷次', '原著时间线对照', '时间线'].includes(category)) {
            name = category;
            category = '状态';
        } else if (/^(?:大周|大武|苍茫|苍玄|圣迹|圣宫|混元天|万兽天|古源天)/.test(state) && state.length <= 60) {
            name = '地点';
        } else if (/^第\s*\d+\s*卷/.test(state)) {
            name = '卷次';
        } else if (/(?:阶段|期（ch#|武瑶仍|卫青青仍|均不在)/.test(state)) {
            name = '原著时间线对照';
        } else {
            const leadMatch = state.match(/^([^\s（(：:；;]{2,8})(?:（([^）)]{2,8})）)?[：:；;]/);
            if (leadMatch) {
                name = leadMatch[1];
                category = '人物';
            }
        }
    }

    // Handle `[状态] 沈算盘|沈清禾` style category
    if (/^沈算盘$/i.test(category) && name) {
        category = '人物';
    }
    if (['地点', '卷次', '原著时间线对照', '时间线'].includes(name)) {
        category = '状态';
    }

    if (!name) return null;
    if (!isRemoval && !state) return null;

    const normGroup = (category === '人物' || category === '状态') ? '实体' : category;
    const dedupeKey = `${normGroup}|${name.toLowerCase()}`;

    return {
        ...entry,
        id: `${category}_${name}_ch${Number(entry.effectiveChapter || 0)}`,
        category,
        name,
        state,
        removed: isRemoval,
        dedupeKey,
    };
}

function looseHookMatch(a, b) {
    const sa = stripXmlAttrAndHookTags(a).replace(/[\s，。！？、：；“”"'（）()\[\]【】]/g, '').toLowerCase();
    const sb = stripXmlAttrAndHookTags(b).replace(/[\s，。！？、：；“”"'（）()\[\]【】]/g, '').toLowerCase();
    if (!sa || !sb) return false;
    if (sa === sb || sa.includes(sb.slice(0, 8)) || sb.includes(sa.slice(0, 8))) return true;
    const minLen = Math.min(sa.length, sb.length);
    if (minLen < 4) return false;
    const bigramsA = new Set();
    for (let i = 0; i < sa.length - 1; i += 1) bigramsA.add(sa.slice(i, i + 2));
    let shared = 0;
    const totalB = Math.max(1, sb.length - 1);
    for (let i = 0; i < sb.length - 1; i += 1) {
        if (bigramsA.has(sb.slice(i, i + 2))) shared += 1;
    }
    return shared >= 3 && shared / Math.min(bigramsA.size, totalB) >= 0.45;
}

function resolveHookTargetInList(hooksList, refOrText, resolvedChapter) {
    const text = stripXmlAttrAndHookTags(refOrText);
    if (!text) return false;

    const idMatch = text.match(/\b(H\d+)\b/i);
    if (idMatch) {
        const mappedId = activeHookRefMap.get(idMatch[1].toUpperCase());
        if (mappedId) {
            const targetById = hooksList.find(h => h && h.id === mappedId && h.status !== 'resolved');
            if (targetById) {
                targetById.status = 'resolved';
                if (resolvedChapter > 0) targetById.resolvedChapter = resolvedChapter;
                return true;
            }
        }
    }

    const strippedTarget = text.replace(/^H\d+[:：\s\-—]*/i, '').trim();
    if (!strippedTarget) return false;
    const targetByText = hooksList.find(
        h => h && h.status !== 'resolved' && looseHookMatch(h.content, strippedTarget),
    );
    if (targetByText) {
        targetByText.status = 'resolved';
        if (resolvedChapter > 0) targetByText.resolvedChapter = resolvedChapter;
        return true;
    }
    return false;
}

function sanitizeLedgerBeforePersist(ledger) {
    if (!ledger || typeof ledger !== 'object') return;

    // 1. Deduplicate storyBlueprint.volumes (fixes reader-ui querySelectorAll('#tt-novel-bp-volumes [data-vol-id]') matching inner buttons)
    const volumes = ledger.storyBlueprint?.volumes;
    if (Array.isArray(volumes) && volumes.length > 1) {
        const seen = new Set();
        const deduped = [];
        for (const v of volumes) {
            if (!v || typeof v !== 'object') continue;
            const key = String(v.id || v.title || '').trim();
            if (key && seen.has(key)) continue;
            if (key) seen.add(key);
            deduped.push({
                ...v,
                index: deduped.length + 1,
            });
        }
        if (deduped.length !== volumes.length) {
            ledger.storyBlueprint.volumes = deduped;
        }
    }

    // 2. Replace older blueprint hook batches (`hook_bp_<ts>_*`) when a newer blueprint batch is merged
    if (Array.isArray(ledger.hooks) && ledger.hooks.length > 0) {
        const batchTimestamps = new Set();
        for (const h of ledger.hooks) {
            const m = String(h?.id || '').match(/^hook_bp_([a-z0-9]+)_\d+$/i);
            if (m) {
                const ts = parseInt(m[1], 36);
                if (Number.isFinite(ts) && ts > 0) batchTimestamps.add(ts);
            }
        }
        if (batchTimestamps.size > 1) {
            const maxTs = Math.max(...batchTimestamps);
            ledger.hooks = ledger.hooks.filter(h => {
                const m = String(h?.id || '').match(/^hook_bp_([a-z0-9]+)_\d+$/i);
                if (!m) return true;
                const ts = parseInt(m[1], 36);
                return !Number.isFinite(ts) || ts >= maxTs;
            });
        }
    }

    // 3. Normalize worldStates, deduplicate across formatting variations, and execute `[清除]` / `[退场]` tombstones
    if (Array.isArray(ledger.worldStates) && ledger.worldStates.length > 0) {
        const latestByKey = new Map();
        for (const rawEntry of ledger.worldStates) {
            const norm = normalizeWorldStateEntry(rawEntry);
            if (!norm) continue;
            const ch = Number(norm.effectiveChapter || 0);
            const upd = Number(norm.updatedAt || 0);
            const prev = latestByKey.get(norm.dedupeKey);
            if (
                !prev
                || ch > Number(prev.effectiveChapter || 0)
                || (ch === Number(prev.effectiveChapter || 0) && upd >= Number(prev.updatedAt || 0))
            ) {
                latestByKey.set(norm.dedupeKey, norm);
            }
        }
        const cleanedStates = [];
        for (const item of latestByKey.values()) {
            if (item.removed) continue;
            const { dedupeKey: _dk, removed: _rm, ...cleanItem } = item;
            cleanedStates.push(cleanItem);
        }
        cleanedStates.sort((a, b) => Number(a.effectiveChapter || 0) - Number(b.effectiveChapter || 0));
        ledger.worldStates = cleanedStates;
    }

    // 4. Normalize hooks, strip `<hook>` XML tags, and convert `[清除]/[恢复]/[已过期]` or `H1` refs into real resolutions
    if (Array.isArray(ledger.hooks) && ledger.hooks.length > 0) {
        const pendingClears = [];
        const keptHooks = [];
        for (const h of ledger.hooks) {
            if (!h || typeof h !== 'object') continue;
            const cleanContent = stripXmlAttrAndHookTags(h.content);
            if (!cleanContent) continue;
            if (h.autoExtracted && HOOK_RESOLVE_PREFIX_REGEX.test(cleanContent)) {
                const targetDesc = cleanContent.replace(HOOK_RESOLVE_PREFIX_REGEX, '').trim();
                if (targetDesc) {
                    pendingClears.push({
                        target: targetDesc,
                        chapter: Number(h.plantedChapter || 0),
                    });
                }
                continue;
            }
            keptHooks.push({
                ...h,
                content: cleanContent,
            });
        }
        for (const clr of pendingClears) {
            resolveHookTargetInList(keptHooks, clr.target, clr.chapter);
        }

        // Also check latest AI floor's extracted resolve hooks for `H1/H2` ID references that parser couldn't match by text
        try {
            const chat = getContext()?.chat;
            if (Array.isArray(chat) && chat.length > 0 && activeHookRefMap.size > 0) {
                for (let i = chat.length - 1; i >= 0; i -= 1) {
                    const m = chat[i];
                    if (m && !m.is_user && !m.is_system) {
                        const stateHooks = m.extra?.novelContinuationState?.hooks;
                        const chIdx = Number(m.extra?.novelChapterIndex || 0);
                        if (Array.isArray(stateHooks)) {
                            for (const sh of stateHooks) {
                                if (sh?.action === 'resolve' && sh.content) {
                                    resolveHookTargetInList(keptHooks, sh.content, chIdx);
                                }
                            }
                        }
                        break;
                    }
                }
            }
        } catch {
            // Ignore context read errors during early boot
        }

        ledger.hooks = keptHooks;
    }
}

function installLedgerBlueprintGuard() {
    const extStore = globalThis.__TAURITAVERN__?.api?.extension?.store;
    if (!extStore || typeof extStore.setJson !== 'function' || extStore.setJson.__ttBlueprintGuardWrapped) {
        return;
    }

    const origSetJson = extStore.setJson.bind(extStore);
    const wrappedSetJson = async function (params) {
        if (
            params
            && params.namespace === 'novel-continuation'
            && typeof params.key === 'string'
            && params.key.endsWith('__timeline_ledger_v1')
            && params.value
            && typeof params.value === 'object'
        ) {
            sanitizeLedgerBeforePersist(params.value);
        }
        return await origSetJson(params);
    };

    wrappedSetJson.__ttBlueprintGuardWrapped = true;
    extStore.setJson = wrappedSetJson;
}

function upgradeTrailerPromptWithStateControls(context, chat, novelData, ledger) {
    const curPrompt = context?.extensionPrompts?.[EXTENSION_PROMPT_TRAILER_TAG]?.value;
    if (!curPrompt || typeof curPrompt !== 'string') return;

    const nCfg = ledger?.narrativeConfig || {};
    const recastCfg = nCfg.recast || null;
    const excludeFlashback = nCfg.excludeFlashbackFromAnchor !== false;
    const targetChapterIndex = resolveCurrentTargetChapterIndex(chat, novelData, false, excludeFlashback, recastCfg);
    const openHooks = resolveTimelineHooks(ledger?.hooks || [], targetChapterIndex - 1).slice(-8);

    activeHookRefMap = new Map();
    const numberedHookLines = [];
    openHooks.forEach((h, idx) => {
        const refCode = `H${idx + 1}`;
        activeHookRefMap.set(refCode, h.id);
        const icon = h.status === 'pinned' ? '🎯' : '🔮';
        const cleanText = stripXmlAttrAndHookTags(h.content);
        numberedHookLines.push(`  - [${refCode}] ${icon} ${cleanText}`);
    });

    let updatedPrompt = curPrompt;

    // 1. Replace <worldbook> line instruction to add MVU-style `[清除]` ability and forbid `<attr>` / `[状态]` / `(第X章起)`
    const wbRuleReplacement = [
        '- `<worldbook>` …… `</worldbook>` 内严格按纯文本 `- 类别|名称：最新状态` 书写（**严禁**包裹 `<attr>` 标签、**严禁**在名称里写 `[状态]` 或 `（第X章起）` 后缀！）：',
        '  · 新增或更新状态：`- 人物|角色名：最新境界/持有物/处境`、`- 状态|地点：当前精确位置`、`- 状态|原著时间线对照：当前阶段`',
        '  · **主动清除旧状态（类 MVU 删除能力）**：若某配角已退场不再同行、某一次性道具已耗尽或某过时临时状态需移除，务必写 `- [清除] 人物|角色名：退场/失效原因`（或 `- [清除] 状态|旧条目名：原因`），系统会自动从后续状态面板中彻底抹除！',
    ].join('\n');
    updatedPrompt = updatedPrompt.replace(
        /- `<worldbook>`[\s\S]*?(?=\n- `<hooks>`)/,
        wbRuleReplacement,
    );

    // 2. Replace <hooks> line instruction + open hooks reference list with [H1]/[H2] IDs and `[清除]` support
    const hooksRuleReplacement = [
        '- `<hooks>` …… `</hooks>` 内按行填写（**严禁**写 `<hook>` XML 标签！）：',
        '  · 埋设新伏笔（仅限真正跨越数章的长线悬念，勿把“明天干嘛”写成伏笔；最多 1 条，无则写无）：`- [新伏笔] 一句话长线悬念`',
        '  · 回收或清理旧伏笔/过期短期安排（支持直接写编号 `H1`/`H2`）：`- [已填坑] H1：回收结果` 或 `- [清除] H2：短期任务已完成/已过期`',
    ].join('\n');
    updatedPrompt = updatedPrompt.replace(
        /- `<hooks>`[^\n]*(?:\n\s+[^\n]*)*(?=\n- `?<ref_cursor>|\n- `?<recast_cursor>|\n▸ 当前待填伏笔参考|$)/,
        hooksRuleReplacement,
    );

    if (numberedHookLines.length > 0) {
        const refBlock = `▸ 当前待填伏笔/待办列表（若已完成或已过期，务必用 \`[已填坑] H编号\` 或 \`[清除] H编号\` 消掉，避免堆积）：\n${numberedHookLines.join('\n')}`;
        if (/▸ 当前待填伏笔参考[\s\S]*$/.test(updatedPrompt)) {
            updatedPrompt = updatedPrompt.replace(/▸ 当前待填伏笔参考[\s\S]*$/, refBlock);
        } else {
            updatedPrompt = `${updatedPrompt}\n${refBlock}`;
        }
    }

    if (updatedPrompt !== curPrompt) {
        context.setExtensionPrompt?.(
            EXTENSION_PROMPT_TRAILER_TAG,
            updatedPrompt,
            extension_prompt_types.IN_CHAT,
            0,
            false,
            extension_prompt_roles.SYSTEM,
        );
    }
}

function installRecastInterceptorGuard() {
    const orig = globalThis.novelContinuation_interceptGeneration;
    if (typeof orig !== 'function' || orig.__ttRecastGuardWrapped) {
        return;
    }

    const wrapped = async function (chat, contextSize, abort, type) {
        const isRewriteOrContinue = type === 'swipe' || type === 'regenerate' || type === 'continue';
        let restoreCursor = null;

        if (isRewriteOrContinue) {
            try {
                const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
                const recastCfg = ledger?.narrativeConfig?.recast;
                if (recastCfg?.enabled && Array.isArray(novelData?.chapters) && novelData.chapters.length > 0) {
                    const excludeFlashback = ledger?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
                    const targetChIdx = resolveCurrentTargetChapterIndex(
                        chat,
                        novelData,
                        type === 'continue',
                        excludeFlashback,
                        recastCfg,
                    );
                    const context = getContext();
                    const lastLive = Array.isArray(context?.chat) ? context.chat[context.chat.length - 1] : null;
                    const fromLive = (
                        lastLive
                        && !lastLive.is_user
                        && Number(lastLive.extra?.novelChapterIndex) === targetChIdx
                        && Number(lastLive.extra?.novelContinuationState?.recastCursor) >= 1
                    ) ? Math.floor(Number(lastLive.extra.novelContinuationState.recastCursor)) : null;
                    const fromHistory = Number(ledger?.recastCursorHistory?.[String(targetChIdx)]);
                    const resolvedCursor = fromLive
                        || (Number.isFinite(fromHistory) && fromHistory >= 1 ? Math.floor(fromHistory) : null);

                    const currentCursor = Number(recastCfg.sourceCursorChapter || 1);
                    if (resolvedCursor && resolvedCursor !== currentCursor) {
                        restoreCursor = currentCursor;
                        ledger.narrativeConfig.recast.sourceCursorChapter = resolvedCursor;
                        await saveLedger(ledger);
                    }
                }
            } catch (err) {
                console.warn('[小说续写阅读器] 换角仿写重生成指针回退检查失败：', err);
            }
        }

        try {
            const res = await orig(chat, contextSize, abort, type);
            if (type !== 'quiet' && type !== 'impersonate' && type !== 'continue') {
                try {
                    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
                    upgradeTrailerPromptWithStateControls(getContext(), chat, novelData, ledger);
                } catch (err) {
                    console.warn('[小说续写阅读器] 注入状态清除指令失败：', err);
                }
            }
            return res;
        } finally {
            if (restoreCursor !== null) {
                try {
                    const latestLedger = await loadLedger();
                    if (latestLedger?.narrativeConfig?.recast) {
                        latestLedger.narrativeConfig.recast.sourceCursorChapter = restoreCursor;
                        await saveLedger(latestLedger);
                    }
                } catch (err) {
                    console.warn('[小说续写阅读器] 恢复换角仿写指针失败：', err);
                }
            }
        }
    };

    wrapped.__ttRecastGuardWrapped = true;
    globalThis.novelContinuation_interceptGeneration = wrapped;
}

async function onMessageDeletedSyncRecast() {
    try {
        const context = getContext();
        const chat = context?.chat;
        if (!Array.isArray(chat)) return;

        const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
        const isRecastMode = Boolean(ledger?.narrativeConfig?.recast?.enabled && novelData?.chapters?.length);
        const hasSummaries = Array.isArray(ledger?.summaries) && ledger.summaries.length > 0;
        const hasRecastHist = ledger?.recastCursorHistory && Object.keys(ledger.recastCursorHistory).length > 0;
        if (!hasSummaries && !hasRecastHist) return;

        let lastOrigIdx = -1;
        chat.forEach((m, idx) => {
            if (m?.extra?.novelContinuationOrigin === 'original') {
                lastOrigIdx = idx;
            }
        });

        let maxRemainingContinuedCh = 0;
        chat.forEach((m, idx) => {
            if (isContinuedNovelFloor(m, idx, lastOrigIdx)) {
                const chIdx = Number(m?.extra?.novelChapterIndex || 0);
                if (chIdx > maxRemainingContinuedCh) {
                    maxRemainingContinuedCh = chIdx;
                }
            }
        });

        const maxValidChapter = isRecastMode
            ? maxRemainingContinuedCh
            : Math.max(Number(novelData?.cutoffChapterIndex || 0), maxRemainingContinuedCh);

        const hasStaleSummary = (ledger.summaries || []).some(s => Number(s?.chapterIndex || 0) > maxValidChapter);
        const hasStaleRecast = Object.keys(ledger.recastCursorHistory || {}).some(k => Number(k) > maxValidChapter);
        if (!hasStaleSummary && !hasStaleRecast) return;

        await pruneLedgerAfterChapter(maxValidChapter);
        await refreshReaderWidgets();
    } catch (err) {
        console.warn('[小说续写阅读器] 删除楼层后同步回退进度失败：', err);
    }
}

installLedgerBlueprintGuard();
installRecastInterceptorGuard();

let guardInitialized = false;

export async function init() {
    installLedgerBlueprintGuard();
    installRecastInterceptorGuard();
    await baseInit();
    if (guardInitialized) return;
    guardInitialized = true;

    const context = getContext();
    const { eventSource, eventTypes } = context || {};
    if (eventSource && eventTypes?.MESSAGE_DELETED) {
        eventSource.on(eventTypes.MESSAGE_DELETED, () => {
            void onMessageDeletedSyncRecast();
        });
    }
}
