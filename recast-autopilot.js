import { getContext } from '/scripts/extensions.js';
import { init as entryInit } from './entry.js';
import { resolveCurrentTargetChapterIndex } from './context-assembler.js';
import { refreshReaderWidgets } from './reader-ui.js';
import { loadLedger, loadNovelData, normalizeRecastConfig, saveLedger } from './storage.js';

const RECAST_AP_VERSION = '1.9.15';

function stripNonProseTags(raw) {
    return String(raw || '')
        .replace(/<(?:thinking|think|think_nya|report_nya)\b[^>]*>[\s\S]*?<\/(?:thinking|think|think_nya|report_nya)>(?:\s*<!--\s*<\/think>\s*-->)?/gi, '')
        .replace(/<novel_state>[\s\S]*?<\/novel_state>/gi, '')
        .replace(/<\/?game\b[^>]*>/gi, '')
        .trim();
}

export function buildRecastChapterPrompt({ recastCfg, srcChapter, cursor, extraNote = '' }) {
    const mappings = Array.isArray(recastCfg?.mappings) ? recastCfg.mappings : [];
    const pairs = mappings
        .filter(m => m && (m.fromName || m.toName))
        .map(m => (m.fromName && m.toName ? `${m.fromName}→${m.toName}` : (m.toName || m.fromName)))
        .join('、');
    const titlePart = srcChapter?.title ? `《${srcChapter.title}》` : '';
    const lines = [
        `【逐章换角仿写 · 对照原著第 ${cursor} 章${titlePart}】`,
        `请严格按换角映射（${pairs || '已配置角色替换表'}）重塑本章正文：保留原著段长节奏、文风笔触与剧情骨架，但让新角色 100% 按其资料库真实性格、外貌着装与语感演出，严禁机械改名换皮或残留被替换原名。`,
    ];
    const note = String(extraNote || '').trim();
    if (note) {
        lines.push(`【本轮连写额外侧重要求】：${note}`);
    }
    return lines.join('\n');
}

export function computeRecastBatchPlan({ startCursor, totalChapters, mode = 'count', count = 5, endCursor = 0 }) {
    const safeTotal = Math.max(1, Math.floor(Number(totalChapters) || 1));
    const safeStart = Math.max(1, Math.min(safeTotal, Math.floor(Number(startCursor) || 1)));
    const remaining = Math.max(1, safeTotal - safeStart + 1);
    let targetEnd = safeStart;
    if (mode === 'range') {
        targetEnd = Math.max(safeStart, Math.min(safeTotal, Math.floor(Number(endCursor) || safeStart)));
    } else {
        const safeCount = Math.max(1, Math.min(remaining, Math.floor(Number(count) || 1)));
        targetEnd = safeStart + safeCount - 1;
    }
    return {
        startCursor: safeStart,
        endCursor: targetEnd,
        totalSteps: targetEnd - safeStart + 1,
        totalChapters: safeTotal,
    };
}

function installDirectRecastOutlineBypass() {
    const orig = globalThis.novelContinuation_interceptGeneration;
    if (typeof orig !== 'function' || orig.__ttRecastDirectBypassWrapped) {
        return;
    }

    const wrapped = async function (chat, contextSize, abort, type) {
        const directPrompt = globalThis.__TT_NOVEL_RECAST_DIRECT_PROMPT__;
        let lastUserRef = null;
        if (directPrompt && Array.isArray(chat) && chat.length > 0) {
            const candidate = chat[chat.length - 1];
            if (candidate && candidate.is_user) {
                lastUserRef = candidate;
                lastUserRef.mes = directPrompt;
            }
            globalThis.__TT_NOVEL_PENDING_BLACKBOX_OUTLINE__ = null;
        }

        const res = await orig(chat, contextSize, abort, type);

        // If entry.js blackbox hook injected an unrelated stale outline while running Direct Recast AutoPilot,
        // restore our exact per-chapter Recast prompt so each chapter strictly tracks its target source chapter.
        if (directPrompt && lastUserRef) {
            lastUserRef.mes = directPrompt;
            globalThis.__TT_NOVEL_LAST_USED_OUTLINE_ID__ = null;
        }
        return res;
    };

    wrapped.__ttRecastDirectBypassWrapped = true;
    globalThis.novelContinuation_interceptGeneration = wrapped;
}

function installRecastAutoPilotSuite() {
    if (globalThis.__TT_NOVEL_RECAST_AP_BOOTED__) return;
    globalThis.__TT_NOVEL_RECAST_AP_BOOTED__ = true;

    let recastModeKnownActive = false;
    const refreshRecastModeCache = async () => {
        try {
            const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
            recastModeKnownActive = Boolean(
                ledger?.narrativeConfig?.recast?.enabled
                && Array.isArray(novelData?.chapters)
                && novelData.chapters.length > 0,
            );
        } catch {
            recastModeKnownActive = false;
        }
        return recastModeKnownActive;
    };

    const rState = globalThis.__TT_NOVEL_RECAST_AP_STATE__ || (globalThis.__TT_NOVEL_RECAST_AP_STATE__ = {
        running: false,
        aborted: false,
        done: 0,
        total: 0,
        curCursor: 0,
        endCursor: 0,
        label: '',
    });

    let styleEl = document.getElementById('tt-novel-recast-ap-style');
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'tt-novel-recast-ap-style';
        document.head.appendChild(styleEl);
    }
    styleEl.textContent = `
        #tt-novel-rc-batch-write {
            background: rgba(16, 185, 129, 0.22);
            border-color: rgba(52, 211, 153, 0.58);
            color: #d1fae5;
        }
        #tt-novel-rc-batch-write.running {
            background: rgba(239, 68, 68, 0.28);
            border-color: rgba(248, 113, 113, 0.72);
            color: #fee2e2;
        }
        #tt-novel-recast-ap-modal {
            position: fixed;
            inset: 0;
            z-index: 10060;
            background: rgba(0, 0, 0, 0.58);
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
        }
        #tt-novel-recast-ap-modal .tt-rap-card {
            width: min(420px, 95vw);
            background: var(--SmartThemeBlurTintColor, #1a1b26);
            border: 1px solid rgba(255, 255, 255, 0.16);
            border-radius: 14px;
            padding: 16px;
            color: var(--SmartThemeBodyColor, #e5e7eb);
            box-shadow: 0 18px 42px rgba(0, 0, 0, 0.58);
            display: flex;
            flex-direction: column;
            gap: 11px;
        }
        #tt-novel-recast-ap-modal .tt-rap-title {
            font-size: 15px;
            font-weight: 700;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        #tt-novel-recast-ap-modal .tt-rap-status {
            font-size: 12px;
            line-height: 1.5;
            padding: 8px 10px;
            border-radius: 8px;
            background: rgba(16, 185, 129, 0.12);
            border: 1px solid rgba(52, 211, 153, 0.28);
        }
        #tt-novel-recast-ap-modal .tt-rap-presets {
            display: flex;
            gap: 6px;
            flex-wrap: wrap;
        }
        #tt-novel-recast-ap-modal .tt-rap-presets button {
            flex: 1;
            min-width: 74px;
            padding: 6px 8px;
            border-radius: 8px;
            border: 1px solid rgba(255, 255, 255, 0.18);
            background: rgba(255, 255, 255, 0.06);
            color: inherit;
            cursor: pointer;
            font-size: 12.5px;
        }
        #tt-novel-recast-ap-modal .tt-rap-presets button.active {
            background: rgba(16, 185, 129, 0.28);
            border-color: rgba(52, 211, 153, 0.72);
        }
        #tt-novel-recast-ap-modal .tt-rap-row {
            display: flex;
            align-items: center;
            gap: 8px;
            font-size: 13px;
            flex-wrap: wrap;
        }
        #tt-novel-recast-ap-modal .tt-rap-actions {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
            margin-top: 4px;
        }
    `;

    const syncButtonsUi = () => {
        const quickBtn = document.getElementById('tt-novel-btn-autopilot');
        if (quickBtn) {
            if (rState.running) {
                const wantText = `⏹ ${rState.label || `换角连写 ${rState.done}/${rState.total}`}`;
                if (!quickBtn.classList.contains('running')) quickBtn.classList.add('running');
                if (quickBtn.textContent !== wantText) {
                    quickBtn.innerHTML = `<span>${wantText}</span>`;
                }
            } else if (!globalThis.__TT_NOVEL_AUTOPILOT_STATE__?.running) {
                const wantText = '⚡ 自动连写';
                if (quickBtn.classList.contains('running')) quickBtn.classList.remove('running');
                if (quickBtn.textContent !== wantText) {
                    quickBtn.innerHTML = `<span>${wantText}</span>`;
                }
            }
        }
        const rcBtn = document.getElementById('tt-novel-rc-batch-write');
        if (rcBtn) {
            const wantRunning = Boolean(rState.running);
            if (rcBtn.classList.contains('running') !== wantRunning) {
                rcBtn.classList.toggle('running', wantRunning);
            }
            const wantRcText = wantRunning
                ? `⏹ 停止连写 (${rState.done}/${rState.total})`
                : '⚡ 连续换角仿写';
            if (rcBtn.textContent !== wantRcText) {
                rcBtn.textContent = wantRcText;
            }
        }
    };

    const waitForNextGenerationDone = (prevChatLen, timeoutMs = 600000) => new Promise((resolve) => {
        let settled = false;
        let sawGenerating = false;
        const { eventSource, eventTypes } = getContext() || {};

        const finish = (outcome) => {
            if (settled) return;
            settled = true;
            clearInterval(pollTimer);
            clearTimeout(timeoutTimer);
            if (eventSource) {
                if (eventTypes?.GENERATION_ENDED) eventSource.removeListener?.(eventTypes.GENERATION_ENDED, onEnded);
                if (eventTypes?.GENERATION_STOPPED) eventSource.removeListener?.(eventTypes.GENERATION_STOPPED, onStopped);
            }
            resolve(outcome);
        };

        const onEnded = () => finish({ status: 'ended' });
        const onStopped = () => finish({ status: 'stopped' });

        if (eventSource) {
            if (eventTypes?.GENERATION_ENDED) eventSource.on(eventTypes.GENERATION_ENDED, onEnded);
            if (eventTypes?.GENERATION_STOPPED) eventSource.on(eventTypes.GENERATION_STOPPED, onStopped);
        }

        const pollTimer = setInterval(() => {
            if (rState.aborted) {
                finish({ status: 'aborted' });
                return;
            }
            const stopBtn = document.getElementById('mes_stop');
            const isBusy = Boolean(stopBtn && !stopBtn.classList.contains('displayNone') && stopBtn.offsetParent !== null);
            if (isBusy) sawGenerating = true;
            const curLen = (getContext()?.chat || []).length;
            if (sawGenerating && !isBusy && curLen > prevChatLen) {
                finish({ status: 'ended' });
            }
        }, 1000);

        const timeoutTimer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    });

    const cleanupFailedTurnFloors = async (prevChatLen) => {
        const ctx = getContext();
        const chat = ctx?.chat;
        if (!Array.isArray(chat) || chat.length <= prevChatLen) return;
        let removed = false;
        while (chat.length > prevChatLen) {
            const tail = chat[chat.length - 1];
            const pureLen = tail && !tail.is_user ? stripNonProseTags(tail.mes).length : 0;
            if (!tail || tail.is_user || pureLen < 200) {
                chat.pop();
                removed = true;
            } else {
                break;
            }
        }
        if (removed) {
            try {
                await ctx.saveChat?.();
                await ctx.reloadCurrentChat?.();
            } catch {
                // ignore
            }
        }
    };

    const ensureRecastCursorAdvanced = async ({ completedCursor, chapterIndex }) => {
        const ledger = await loadLedger();
        const recastCfg = ledger?.narrativeConfig?.recast;
        if (!recastCfg?.enabled || recastCfg.autoAdvanceCursor === false) return;

        const curStored = Math.max(1, Number(recastCfg.sourceCursorChapter || 1));
        if (curStored <= completedCursor) {
            ledger.recastCursorHistory = ledger.recastCursorHistory && typeof ledger.recastCursorHistory === 'object'
                ? ledger.recastCursorHistory
                : {};
            if (chapterIndex > 0) {
                ledger.recastCursorHistory[String(chapterIndex)] = completedCursor;
            }
            let maxDone = completedCursor;
            for (const v of Object.values(ledger.recastCursorHistory)) {
                const n = Number(v);
                if (Number.isFinite(n) && n > maxDone) maxDone = n;
            }
            recastCfg.sourceCursorChapter = maxDone + 1;
            await saveLedger(ledger);
            await refreshReaderWidgets();
        }
    };

    const runRecastAutoPilotLoop = async ({
        endCursor,
        totalSteps,
        extraNote = '',
        autoRetryOnce = true,
        hideUserFloor = true,
        delayMs = 1500,
    }) => {
        if (rState.running) return;
        rState.running = true;
        rState.aborted = false;
        rState.done = 0;
        rState.total = totalSteps;
        rState.endCursor = endCursor;
        syncButtonsUi();

        if (hideUserFloor) {
            document.body.classList.add('tt-novel-hide-user-floors');
        }

        globalThis.toastr?.info?.(
            `已启动「⚡ 连续换角仿写」：计划连续重塑 ${totalSteps} 章（截止原著 #${endCursor}）。随时点击底栏红色停止按钮可安全中止。`,
            '换角连写',
        );

        try {
            for (let step = 1; step <= totalSteps; step += 1) {
                if (rState.aborted) break;

                const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
                const totalCh = Array.isArray(novelData?.chapters) ? novelData.chapters.length : 0;
                const recastCfg = normalizeRecastConfig(ledger?.narrativeConfig?.recast);

                if (!recastCfg.enabled || totalCh === 0) {
                    globalThis.toastr?.warning?.('换角仿写模式未启用或未导入原著，已停止连写。', '换角连写');
                    break;
                }

                const curCursor = Math.max(1, Number(recastCfg.sourceCursorChapter) || 1);
                if (curCursor > totalCh || curCursor > endCursor) {
                    globalThis.toastr?.success?.(`已完成至原著第 ${Math.min(endCursor, totalCh)} 章，连写自动结束！`, '换角连写');
                    break;
                }

                const srcChapter = novelData.chapters[curCursor - 1] || null;
                rState.curCursor = curCursor;
                const promptText = buildRecastChapterPrompt({
                    recastCfg,
                    srcChapter,
                    cursor: curCursor,
                    extraNote,
                });

                const maxAttempts = autoRetryOnce ? 2 : 1;
                let chapterSucceeded = false;

                for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
                    if (rState.aborted) break;

                    rState.label = attempt > 1
                        ? `重试#${curCursor} (${step}/${totalSteps})`
                        : `换角#${curCursor} (${step}/${totalSteps})`;
                    syncButtonsUi();

                    const prevChatLen = (getContext()?.chat || []).length;
                    const ta = document.getElementById('send_textarea');
                    if (!ta) throw new Error('未找到聊天输入框 #send_textarea');

                    globalThis.__TT_NOVEL_RECAST_DIRECT_PROMPT__ = promptText;
                    ta.value = promptText;
                    ta.dispatchEvent(new Event('input', { bubbles: true }));
                    ta.dispatchEvent(new Event('change', { bubbles: true }));

                    const waitPromise = waitForNextGenerationDone(prevChatLen);
                    await new Promise(r => setTimeout(r, 150));

                    const sb = document.getElementById('send_but');
                    if (!sb || sb.classList.contains('displayNone')) {
                        globalThis.__TT_NOVEL_RECAST_DIRECT_PROMPT__ = null;
                        throw new Error('当前正处于生成中或发送按钮不可用');
                    }
                    sb.click();

                    const res = await waitPromise;
                    globalThis.__TT_NOVEL_RECAST_DIRECT_PROMPT__ = null;

                    if (rState.aborted || res.status === 'aborted' || res.status === 'stopped') {
                        globalThis.toastr?.warning?.(`已手动中止连续换角仿写（已完成 ${rState.done}/${totalSteps} 章）`, '换角连写');
                        break;
                    }
                    if (res.status === 'timeout') {
                        if (attempt < maxAttempts) {
                            globalThis.toastr?.warning?.(`原著 #${curCursor} 章生成超时，正在清理残缺楼层并重试...`, '换角连写');
                            await cleanupFailedTurnFloors(prevChatLen);
                            await new Promise(r => setTimeout(r, 2000));
                            continue;
                        }
                        globalThis.toastr?.error?.(`原著 #${curCursor} 章生成超时，已安全暂停（已完成 ${rState.done}/${totalSteps} 章）`, '换角连写');
                        break;
                    }

                    rState.label = `归档#${curCursor} (${step}/${totalSteps})`;
                    syncButtonsUi();
                    await new Promise(r => setTimeout(r, 3500));

                    const liveChat = getContext()?.chat || [];
                    const lastFloor = liveChat[liveChat.length - 1];
                    const pureLen = lastFloor && !lastFloor.is_user ? stripNonProseTags(lastFloor.mes).length : 0;

                    if (!lastFloor || lastFloor.is_user || pureLen < 200) {
                        if (attempt < maxAttempts) {
                            globalThis.toastr?.warning?.(
                                `原著 #${curCursor} 章正文过短或空回（${pureLen} 字），正在自动清理并重试一次...`,
                                '换角连写',
                            );
                            await cleanupFailedTurnFloors(prevChatLen);
                            await new Promise(r => setTimeout(r, 2000));
                            continue;
                        }
                        globalThis.toastr?.error?.(
                            `原著 #${curCursor} 章未生成有效正文（${pureLen} 字），已自动暂停以防浪费额度（已完成 ${rState.done}/${totalSteps} 章）`,
                            '换角连写',
                        );
                        break;
                    }

                    const excludeFlashback = ledger?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
                    const resolvedChIdx = Number(lastFloor.extra?.novelChapterIndex)
                        || resolveCurrentTargetChapterIndex(liveChat, novelData, true, excludeFlashback, recastCfg);

                    await ensureRecastCursorAdvanced({
                        completedCursor: curCursor,
                        chapterIndex: resolvedChIdx,
                    });

                    chapterSucceeded = true;
                    break;
                }

                if (!chapterSucceeded || rState.aborted) {
                    break;
                }

                rState.done = step;
                syncButtonsUi();

                if (step < totalSteps && !rState.aborted) {
                    globalThis.toastr?.success?.(
                        `原著 #${curCursor} 章换角仿写完成（${step}/${totalSteps}），即将自动开写下一章 #${curCursor + 1}...`,
                        '换角连写',
                    );
                    await new Promise(r => setTimeout(r, delayMs));
                }
            }

            if (!rState.aborted && rState.done > 0 && rState.done >= totalSteps) {
                globalThis.toastr?.success?.(`🎉 连续换角仿写全部完成！共连续生成 ${rState.done} 章。`, '换角连写');
            }
        } catch (err) {
            globalThis.toastr?.error?.(`连续换角仿写中断：${err?.message || err}`, '换角连写');
        } finally {
            globalThis.__TT_NOVEL_RECAST_DIRECT_PROMPT__ = null;
            rState.running = false;
            rState.label = '';
            syncButtonsUi();
        }
    };

    const openRecastAutoPilotDialog = async () => {
        const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
        const totalCh = Array.isArray(novelData?.chapters) ? novelData.chapters.length : 0;
        const recastCfg = normalizeRecastConfig(ledger?.narrativeConfig?.recast);

        if (!recastCfg.enabled || totalCh === 0) {
            globalThis.toastr?.warning?.('请先导入原著并开启「逐章换角仿写模式」', '换角连写');
            return;
        }

        const curCursor = Math.max(1, Math.min(totalCh, Number(recastCfg.sourceCursorChapter) || 1));
        const remaining = Math.max(1, totalCh - curCursor + 1);
        const srcChapter = novelData.chapters[curCursor - 1] || null;
        const defaultCount = Math.min(5, remaining);
        const defaultEnd = Math.min(totalCh, curCursor + defaultCount - 1);

        document.getElementById('tt-novel-autopilot-modal')?.remove();
        document.getElementById('tt-novel-recast-ap-modal')?.remove();
        const modal = document.createElement('div');
        modal.id = 'tt-novel-recast-ap-modal';
        modal.innerHTML = `
            <div class="tt-rap-card">
                <div class="tt-rap-title">
                    <span>⚡ 连续换角仿写（多章自动托管）</span>
                    <button type="button" class="menu_button tt-novel-btn-sm" data-rap-close>✕</button>
                </div>
                <div class="tt-rap-status">
                    当前对照原著：<b>#${curCursor} / ${totalCh}</b> ${srcChapter?.title ? `《${String(srcChapter.title).replace(/</g, '&lt;')}》` : ''}<br/>
                    剩余可仿写：<b>${remaining}</b> 章 · 直写换角模式（跳过额外大纲请求，每章写完自动推进原著指针并归档）
                </div>
                <div class="tt-rap-presets">
                    <button type="button" data-rap-count="3" ${defaultCount === 3 ? 'class="active"' : ''}>连写 3 章</button>
                    <button type="button" data-rap-count="5" ${defaultCount === 5 ? 'class="active"' : ''}>连写 5 章</button>
                    <button type="button" data-rap-count="8">连写 8 章</button>
                    <button type="button" data-rap-end="${totalCh}">写完剩余(${remaining})</button>
                </div>
                <div class="tt-rap-row">
                    <label for="tt-rap-count">连续写：</label>
                    <input id="tt-rap-count" type="number" min="1" max="${remaining}" value="${defaultCount}" class="text_pole" style="width:70px;" />
                    <span>章（从 <b>#${curCursor}</b> 写到原著 #</span>
                    <input id="tt-rap-end" type="number" min="${curCursor}" max="${totalCh}" value="${defaultEnd}" class="text_pole" style="width:74px;" />
                    <span>）</span>
                </div>
                <label class="tt-rap-row" style="cursor:pointer;">
                    <input id="tt-rap-retry" type="checkbox" checked />
                    <span>空回或正文不足 200 字时自动清理并重试 1 次（仍失败则安全暂停）</span>
                </label>
                <label class="tt-rap-row" style="cursor:pointer;">
                    <input id="tt-rap-hide-user" type="checkbox" checked />
                    <span>隐藏自动发送的指令楼层，保持小说阅读流畅</span>
                </label>
                <input id="tt-rap-note" type="text" class="text_pole" placeholder="本轮连写额外侧重要求（可选，如：重点放大人物心理反差与细节）" />
                <div class="tt-rap-actions">
                    <button type="button" class="menu_button" data-rap-close>取消</button>
                    <button type="button" class="menu_button tt-novel-btn-primary" id="tt-rap-start">🚀 开始连续换角仿写</button>
                </div>
            </div>
        `;

        const countInp = modal.querySelector('#tt-rap-count');
        const endInp = modal.querySelector('#tt-rap-end');

        const syncFromCount = () => {
            const plan = computeRecastBatchPlan({
                startCursor: curCursor,
                totalChapters: totalCh,
                mode: 'count',
                count: Number(countInp?.value) || 1,
            });
            if (countInp) countInp.value = String(plan.totalSteps);
            if (endInp) endInp.value = String(plan.endCursor);
        };
        const syncFromEnd = () => {
            const plan = computeRecastBatchPlan({
                startCursor: curCursor,
                totalChapters: totalCh,
                mode: 'range',
                endCursor: Number(endInp?.value) || curCursor,
            });
            if (countInp) countInp.value = String(plan.totalSteps);
            if (endInp) endInp.value = String(plan.endCursor);
        };

        countInp?.addEventListener('change', syncFromCount);
        endInp?.addEventListener('change', syncFromEnd);

        modal.addEventListener('click', (e) => {
            if (e.target === modal || e.target?.closest?.('[data-rap-close]')) {
                modal.remove();
                return;
            }
            const cBtn = e.target?.closest?.('[data-rap-count]');
            if (cBtn) {
                modal.querySelectorAll('.tt-rap-presets button').forEach(b => b.classList.remove('active'));
                cBtn.classList.add('active');
                if (countInp) countInp.value = cBtn.getAttribute('data-rap-count');
                syncFromCount();
                return;
            }
            const eBtn = e.target?.closest?.('[data-rap-end]');
            if (eBtn) {
                modal.querySelectorAll('.tt-rap-presets button').forEach(b => b.classList.remove('active'));
                eBtn.classList.add('active');
                if (endInp) endInp.value = eBtn.getAttribute('data-rap-end');
                syncFromEnd();
            }
        });

        modal.querySelector('#tt-rap-start')?.addEventListener('click', () => {
            const plan = computeRecastBatchPlan({
                startCursor: curCursor,
                totalChapters: totalCh,
                mode: 'range',
                endCursor: Number(endInp?.value) || curCursor,
            });
            const autoRetryOnce = Boolean(modal.querySelector('#tt-rap-retry')?.checked);
            const hideUserFloor = Boolean(modal.querySelector('#tt-rap-hide-user')?.checked);
            const extraNote = String(modal.querySelector('#tt-rap-note')?.value || '').trim();
            modal.remove();
            document.getElementById('tt-novel-wb-close')?.click();
            void runRecastAutoPilotLoop({
                endCursor: plan.endCursor,
                totalSteps: plan.totalSteps,
                extraNote,
                autoRetryOnce,
                hideUserFloor,
            });
        });

        document.body.appendChild(modal);
    };

    // Intercept bottom quickbar `⚡ 自动连写` synchronously in capture phase when Recast Mode is active
    document.addEventListener('click', (ev) => {
        const apBtn = ev.target?.closest?.('#tt-novel-btn-autopilot');
        if (!apBtn) return;

        if (rState.running) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            rState.aborted = true;
            globalThis.toastr?.info?.('正在停止连续换角仿写（当前生成中章节可点停止按钮立即打断）', '换角连写');
            syncButtonsUi();
            return;
        }

        const liveCheckbox = document.querySelector('#tt-novel-rc-enabled');
        const isRecastNow = liveCheckbox ? Boolean(liveCheckbox.checked) : recastModeKnownActive;
        if (isRecastNow) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            void openRecastAutoPilotDialog();
        }
    }, true);

    // Keep recastModeKnownActive in sync whenever the user toggles/saves Recast settings or switches chats
    document.addEventListener('click', (ev) => {
        if (ev.target?.closest?.('#tt-novel-rc-save, #tt-novel-rc-enabled, #tt-novel-rc-fill-write')) {
            setTimeout(() => { void refreshRecastModeCache(); }, 250);
        }
    }, true);
    const ctxEv = getContext();
    if (ctxEv?.eventSource && ctxEv?.eventTypes?.CHAT_CHANGED) {
        ctxEv.eventSource.on(ctxEv.eventTypes.CHAT_CHANGED, () => {
            setTimeout(() => { void refreshRecastModeCache(); }, 300);
        });
    }
    void refreshRecastModeCache();

    // Inject `⚡ 连续换角仿写` button inside the「创作 → 换角仿写」action bar
    const ensureRecastTabButton = () => {
        const fillBtn = document.getElementById('tt-novel-rc-fill-write');
        if (!fillBtn || !fillBtn.parentElement) return;
        const existing = document.getElementById('tt-novel-rc-batch-write');
        if (existing) {
            if (existing.disabled !== fillBtn.disabled) existing.disabled = fillBtn.disabled;
            return;
        }
        const batchBtn = document.createElement('button');
        batchBtn.type = 'button';
        batchBtn.id = 'tt-novel-rc-batch-write';
        batchBtn.className = 'menu_button tt-novel-btn-sm';
        batchBtn.disabled = fillBtn.disabled;
        batchBtn.textContent = rState.running ? `⏹ 停止连写 (${rState.done}/${rState.total})` : '⚡ 连续换角仿写';
        batchBtn.addEventListener('click', async () => {
            if (rState.running) {
                rState.aborted = true;
                globalThis.toastr?.info?.('正在停止连续换角仿写...', '换角连写');
                syncButtonsUi();
                return;
            }
            const rcChk = document.getElementById('tt-novel-rc-enabled');
            if (rcChk && !rcChk.checked) {
                rcChk.checked = true;
                rcChk.dispatchEvent(new Event('change', { bubbles: true }));
            }
            const saveBtn = document.getElementById('tt-novel-rc-save');
            if (saveBtn) {
                saveBtn.click();
                await new Promise(r => setTimeout(r, 250));
            }
            await refreshRecastModeCache();
            void openRecastAutoPilotDialog();
        });
        fillBtn.insertAdjacentElement('afterend', batchBtn);
        syncButtonsUi();
    };

    ensureRecastTabButton();
    document.addEventListener('click', (ev) => {
        if (ev.target?.closest?.('#tt-novel-btn-workbench, #tt-novel-wb-overlay')) {
            setTimeout(ensureRecastTabButton, 60);
            setTimeout(ensureRecastTabButton, 260);
        }
    }, true);
    document.addEventListener('change', (ev) => {
        if (ev.target?.closest?.('#tt-novel-wb-overlay')) {
            setTimeout(ensureRecastTabButton, 60);
        }
    }, true);

    console.log(`[tt-novel-continuation] recast-autopilot v${RECAST_AP_VERSION} active`);
}

export async function init() {
    if (!globalThis.__TT_NOVEL_ENTRY_BOOTED__) {
        globalThis.__TT_NOVEL_ENTRY_BOOTED__ = true;
        await entryInit();
    }
    installDirectRecastOutlineBypass();
    installRecastAutoPilotSuite();
}
