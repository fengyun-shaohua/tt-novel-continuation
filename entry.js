import { getContext } from '/scripts/extensions.js';
import { init as baseInit } from './index.js';
import { isContinuedNovelFloor, resolveCurrentTargetChapterIndex } from './context-assembler.js';
import { refreshReaderWidgets } from './reader-ui.js';
import { loadLedger, loadNovelData, pruneLedgerAfterChapter, saveLedger } from './storage.js';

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

installRecastInterceptorGuard();

let guardInitialized = false;

export async function init() {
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
