import { getContext } from '/scripts/extensions.js';
import { init as baseInit } from './index.js';
import { isContinuedNovelFloor, resolveCurrentTargetChapterIndex } from './context-assembler.js';
import { refreshReaderWidgets } from './reader-ui.js';
import { loadLedger, loadNovelData, pruneLedgerAfterChapter, saveLedger } from './storage.js';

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

function installRecastInterceptorGuard() {
    const orig = globalThis.novelContinuation_interceptGeneration;
    if (typeof orig !== 'function' || orig.__ttRecastGuardWrapped) {
        return;
    }

    const wrapped = async function (chat, contextSize, abort, type) {
        const isRewriteOrContinue = type === 'swipe' || type === 'regenerate' || type === 'continue';
        if (!isRewriteOrContinue) {
            return await orig(chat, contextSize, abort, type);
        }

        let restoreCursor = null;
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

        try {
            return await orig(chat, contextSize, abort, type);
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
