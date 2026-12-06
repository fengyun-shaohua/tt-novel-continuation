import { getContext } from '/scripts/extensions.js';
import { extension_prompt_roles, extension_prompt_types } from '/scripts/extension-prompts.js';
import { init as baseInit } from './index.js';
import { isContinuedNovelFloor, resolveCurrentTargetChapterIndex, resolveTimelineHooks } from './context-assembler.js';
import { refreshReaderWidgets } from './reader-ui.js';
import { loadLedger, loadNovelData, pruneLedgerAfterChapter, saveLedger } from './storage.js';

const EXTENSION_PROMPT_TRAILER_TAG = 'novel_continuation_state_trailer';
const REMOVE_PREFIX_REGEX = /^(?:\[?(?:清除|删除|移除|清空|退场|下线|失效|作废|已清除|已退场|已离场|已消耗|remove|delete|clear)\]?(?:[:：\s—\-]|$))/i;
const HOOK_RESOLVE_PREFIX_REGEX = /^[\[【]?(?:已填坑|已回收|完成|已完成|已解决|已过期|恢复|清除|删除|移除|失效|作废|取消|resolved?|clear|delete|remove)[\]】]?[:：\s\-—]*/i;
const DEFAULT_ANTI_HOMOGENIZATION_BRIEF = '【防同质化强制轮换指令】：严禁连续两章重复相同的玩法套路（如章章微缩钻子宫或门外敲门）！本次生成的每章分镜必须轮换完全不同的核心玩法、体位、地点与苦主配菜互动形式（如：单向落地窗前悬空火车便当/后入、桌下深喉含精接视频电话、鞋袜/连裤袜足交腿交、妇科椅透明扩阴器内窥投屏、涨奶泌乳与乳交、双女同榻叠罗汉、公共场合食堂同桌遥控锁精塞忍耐、仅在关键节点使用微缩子宫回归），并稳步推进剧情与新角色进度！';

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

    // 5. Mark completed or already-past draftOutline chapters as `sent: true` so stale outlines are NEVER reused
    if (Array.isArray(ledger.draftOutline?.chapters) && ledger.draftOutline.chapters.length > 0) {
        let maxDoneCh = 0;
        for (const s of (ledger.summaries || [])) {
            const idx = Number(s?.chapterIndex || 0);
            if (idx > maxDoneCh) maxDoneCh = idx;
        }
        try {
            const chat = getContext()?.chat;
            if (Array.isArray(chat)) {
                for (const m of chat) {
                    if (m && !m.is_user && !m.is_system) {
                        const idx = Number(m.extra?.novelChapterIndex || 0);
                        if (idx > maxDoneCh) maxDoneCh = idx;
                    }
                }
            }
        } catch {
            // Ignore
        }
        const usedId = globalThis.__TT_NOVEL_LAST_USED_OUTLINE_ID__;
        for (const ch of ledger.draftOutline.chapters) {
            if (!ch) continue;
            if (
                (usedId && ch.id === usedId)
                || (maxDoneCh > 0 && Number(ch.chapterIndex || 0) > 0 && Number(ch.chapterIndex) <= maxDoneCh)
            ) {
                ch.sent = true;
            }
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

    const wbRuleReplacement = [
        '- `<worldbook>` …… `</worldbook>` 内严格按纯文本 `- 类别|名称：最新状态` 书写（**严禁**包裹 `<attr>` 标签、**严禁**在名称里写 `[状态]` 或 `（第X章起）` 后缀！）：',
        '  · 新增或更新状态：`- 人物|角色名：最新境界/持有物/处境`、`- 状态|地点：当前精确位置`、`- 状态|原著时间线对照：当前阶段`',
        '  · **主动清除旧状态（类 MVU 删除能力）**：若某配角已退场不再同行、某一次性道具已耗尽或某过时临时状态需移除，务必写 `- [清除] 人物|角色名：退场/失效原因`（或 `- [清除] 状态|旧条目名：原因`），系统会自动从后续状态面板中彻底抹除！',
    ].join('\n');
    updatedPrompt = updatedPrompt.replace(
        /- `<worldbook>`[\s\S]*?(?=\n- `<hooks>`)/,
        wbRuleReplacement,
    );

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

function findMatchingPendingOutline(chapters, targetIdx) {
    if (!Array.isArray(chapters) || chapters.length === 0) return null;
    const exactUnsent = chapters.find(
        c => Number(c?.chapterIndex) === Number(targetIdx) && !c?.sent && String(c?.text || '').trim(),
    );
    if (exactUnsent) return exactUnsent;

    const exactAny = chapters.find(
        c => Number(c?.chapterIndex) === Number(targetIdx) && String(c?.text || '').trim(),
    );
    if (exactAny) return exactAny;

    // Only accept unsent chapters that are NOT from an older, already-completed chapterIndex
    return chapters.find(
        c => !c?.sent
            && (!c?.chapterIndex || Number(c.chapterIndex) >= Number(targetIdx))
            && String(c?.text || '').trim(),
    ) || null;
}

async function applyBlackboxSilentOutlineIfNeeded(chat, type) {
    if (type === 'quiet' || type === 'impersonate' || type === 'continue') return;
    if (!Array.isArray(chat) || chat.length === 0) return;
    const lastMsg = chat[chat.length - 1];
    if (!lastMsg || !lastMsg.is_user) return;

    const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
    const chapters = Array.isArray(ledger?.draftOutline?.chapters) ? ledger.draftOutline.chapters : [];
    if (chapters.length === 0) return;

    const context = getContext();
    const excludeFlashback = ledger?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
    const recastCfg = ledger?.narrativeConfig?.recast || null;
    const targetIdx = resolveCurrentTargetChapterIndex(
        context?.chat || chat,
        novelData,
        false,
        excludeFlashback,
        recastCfg,
    );

    const pending = globalThis.__TT_NOVEL_PENDING_BLACKBOX_OUTLINE__
        || findMatchingPendingOutline(chapters, targetIdx);
    globalThis.__TT_NOVEL_PENDING_BLACKBOX_OUTLINE__ = null;

    if (!pending || !String(pending.text || '').trim()) return;
    const outlineBody = String(pending.text).trim();

    if (!String(lastMsg.mes || '').includes(outlineBody.slice(0, 40))) {
        const userNote = String(lastMsg.mes || '')
            .replace(/^【作者\/总编的本章执笔大纲指令[^】]*】：\s*/i, '')
            .replace(/^🔒【黑箱(?:盲盒|自动连写)[^】]*】\s*/i, '')
            .trim();
        const combined = userNote && !/^(继续|开写|开始|下一章|写下一章|盲盒开写)$/i.test(userNote)
            ? `${outlineBody}\n\n【作者本章临时加戏/侧重指令（最高优先级）】：\n${userNote}`
            : outlineBody;

        lastMsg.mes = combined;
        globalThis.__TT_NOVEL_LAST_USED_OUTLINE_ID__ = pending.id;

        const liveChat = context?.chat;
        if (Array.isArray(liveChat) && liveChat.length > 0) {
            for (let i = liveChat.length - 1; i >= 0; i -= 1) {
                if (liveChat[i]?.is_user) {
                    liveChat[i].extra = liveChat[i].extra || {};
                    liveChat[i].extra.novelAuthorOutline = combined;
                    if (document.body.classList.contains('tt-novel-blackbox') && String(liveChat[i].mes || '').length > 120) {
                        liveChat[i].mes = `🔒【黑箱盲盒开写 · 第 ${pending.chapterIndex || targetIdx} 章】`;
                    }
                    break;
                }
            }
        }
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

        try {
            await applyBlackboxSilentOutlineIfNeeded(chat, type);
        } catch (err) {
            console.warn('[小说续写阅读器] 黑箱模式静默注入大纲失败：', err);
        }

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

function installBlackboxAndAutoPilotSuite() {
    if (globalThis.__TT_NOVEL_BLACKBOX_BOOTED__) return;
    globalThis.__TT_NOVEL_BLACKBOX_BOOTED__ = true;

    const context = getContext();
    const extSettings = context?.extensionSettings?.novel_continuation
        || (context && context.extensionSettings ? (context.extensionSettings.novel_continuation = {}) : {});

    if (extSettings.blackboxMode === undefined) {
        extSettings.blackboxMode = true;
    }
    document.body.classList.toggle('tt-novel-blackbox', Boolean(extSettings.blackboxMode));

    const apState = globalThis.__TT_NOVEL_AUTOPILOT_STATE__ || (globalThis.__TT_NOVEL_AUTOPILOT_STATE__ = {
        running: false,
        aborted: false,
        done: 0,
        total: 0,
        label: '',
    });

    let styleEl = document.getElementById('tt-novel-blackbox-style');
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'tt-novel-blackbox-style';
        document.head.appendChild(styleEl);
    }
    styleEl.textContent = `
        body.tt-novel-blackbox [data-outline-text],
        body.tt-novel-blackbox #tt-novel-outline-brief,
        body.tt-novel-blackbox #tt-novel-bp-seed,
        body.tt-novel-blackbox #tt-novel-bp-premise,
        body.tt-novel-blackbox [data-vol-field="goal"],
        body.tt-novel-blackbox [data-vol-field="keyTurns"],
        body.tt-novel-blackbox [data-vol-field="endingHook"],
        body.tt-novel-blackbox .tt-novel-outline-card summary strong {
            filter: blur(9px);
            user-select: none;
            transition: filter 0.2s ease;
        }
        body.tt-novel-blackbox [data-outline-text]:focus,
        body.tt-novel-blackbox #tt-novel-outline-brief:focus,
        body.tt-novel-blackbox #tt-novel-bp-seed:focus,
        body.tt-novel-blackbox #tt-novel-bp-premise:focus,
        body.tt-novel-blackbox [data-vol-field="goal"]:focus,
        body.tt-novel-blackbox [data-vol-field="keyTurns"]:focus,
        body.tt-novel-blackbox [data-vol-field="endingHook"]:focus,
        body.tt-novel-blackbox .tt-novel-outline-card summary:hover strong {
            filter: none;
            user-select: auto;
        }
        .tt-novel-pill.tt-novel-blackbox-btn.active {
            background: rgba(168, 85, 247, 0.24);
            border-color: rgba(192, 132, 252, 0.6);
            color: #f3e8ff;
        }
        .tt-novel-pill.tt-novel-blind-write-btn {
            background: rgba(236, 72, 153, 0.2);
            border-color: rgba(244, 114, 182, 0.55);
            color: #fce7f3;
        }
        .tt-novel-pill.tt-novel-autopilot-btn {
            background: rgba(16, 185, 129, 0.2);
            border-color: rgba(52, 211, 153, 0.55);
            color: #d1fae5;
        }
        .tt-novel-pill.tt-novel-autopilot-btn.running {
            background: rgba(239, 68, 68, 0.28);
            border-color: rgba(248, 113, 113, 0.7);
            color: #fee2e2;
            animation: ttNovelApPulse 1.8s infinite;
        }
        @keyframes ttNovelApPulse {
            0%, 100% { opacity: 1; }
            50% { opacity: 0.72; }
        }
        #tt-novel-autopilot-modal {
            position: fixed;
            inset: 0;
            z-index: 10050;
            background: rgba(0, 0, 0, 0.55);
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
        }
        #tt-novel-autopilot-modal .tt-ap-card {
            width: min(380px, 94vw);
            background: var(--SmartThemeBlurTintColor, #1a1b26);
            border: 1px solid rgba(255, 255, 255, 0.16);
            border-radius: 14px;
            padding: 16px;
            color: var(--SmartThemeBodyColor, #e5e7eb);
            box-shadow: 0 18px 42px rgba(0, 0, 0, 0.55);
            display: flex;
            flex-direction: column;
            gap: 12px;
        }
        #tt-novel-autopilot-modal .tt-ap-title {
            font-size: 15px;
            font-weight: 700;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        #tt-novel-autopilot-modal .tt-ap-presets {
            display: flex;
            gap: 8px;
            flex-wrap: wrap;
        }
        #tt-novel-autopilot-modal .tt-ap-presets button {
            flex: 1;
            min-width: 72px;
            padding: 6px 8px;
            border-radius: 8px;
            border: 1px solid rgba(255, 255, 255, 0.18);
            background: rgba(255, 255, 255, 0.06);
            color: inherit;
            cursor: pointer;
            font-size: 13px;
        }
        #tt-novel-autopilot-modal .tt-ap-presets button.active {
            background: rgba(16, 185, 129, 0.28);
            border-color: rgba(52, 211, 153, 0.7);
        }
        #tt-novel-autopilot-modal .tt-ap-row {
            display: flex;
            align-items: center;
            gap: 8px;
            font-size: 13px;
        }
        #tt-novel-autopilot-modal .tt-ap-actions {
            display: flex;
            justify-content: flex-end;
            gap: 8px;
            margin-top: 4px;
        }
    `;

    const updateAutoPilotBtnUi = () => {
        const btn = document.getElementById('tt-novel-btn-autopilot');
        if (!btn) return;
        btn.classList.toggle('running', Boolean(apState.running));
        btn.innerHTML = apState.running
            ? `<span>⏹ ${apState.label || `连写中 ${apState.done}/${apState.total}`}</span>`
            : '<span>⚡ 自动连写</span>';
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
            if (apState.aborted) {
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

    const autoReplenishOutlineInBackground = async (extraNote, batchSize = 5) => {
        const prevLedger = await loadLedger();
        const prevUpdatedAt = Number(prevLedger?.draftOutline?.updatedAt || 0);
        const paceMode = prevLedger?.draftOutline?.paceMode || 'slow';
        const sceneCount = Number(prevLedger?.draftOutline?.sceneCount) || 4;
        const briefToUse = String(extraNote || '').trim() || DEFAULT_ANTI_HOMOGENIZATION_BRIEF;

        if (typeof globalThis.__TT_NOVEL_HANDLERS__?.onGenerateDirectorOutline === 'function') {
            await globalThis.__TT_NOVEL_HANDLERS__.onGenerateDirectorOutline({
                userBrief: briefToUse,
                chapterCount: batchSize,
                paceMode,
                sceneCount,
            });
            return;
        }

        const wbBtn = document.getElementById('tt-novel-btn-workbench');
        if (!wbBtn) throw new Error('未找到小说工作台入口');

        const overlayBefore = document.getElementById('tt-novel-wb-overlay');
        const prevVis = overlayBefore ? overlayBefore.style.visibility : '';
        if (overlayBefore) overlayBefore.style.visibility = 'hidden';

        wbBtn.click();
        await new Promise(r => setTimeout(r, 220));
        const overlay = document.getElementById('tt-novel-wb-overlay');
        if (overlay) overlay.style.visibility = 'hidden';

        const createTab = document.querySelector('#tt-novel-wb-tabs [data-tab="create"]');
        if (createTab && !createTab.classList.contains('active')) {
            createTab.click();
            await new Promise(r => setTimeout(r, 120));
        }
        const sceneBtn = document.querySelector('[data-create-sub="scene"]');
        if (sceneBtn && !sceneBtn.classList.contains('active')) {
            sceneBtn.click();
            await new Promise(r => setTimeout(r, 120));
        }
        const chSel = document.getElementById('tt-novel-outline-chapters');
        if (chSel) {
            chSel.value = String(batchSize);
            chSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const briefEl = document.getElementById('tt-novel-outline-brief');
        if (briefEl) {
            briefEl.value = briefToUse;
            briefEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const genBtn = document.getElementById('tt-novel-outline-generate')
            || document.getElementById('tt-novel-outline-auto');
        if (!genBtn) {
            if (overlay) overlay.style.visibility = prevVis;
            throw new Error('未找到自动构思大纲按钮');
        }
        genBtn.click();
        await new Promise(r => setTimeout(r, 150));
        document.getElementById('tt-novel-wb-close')?.click();
        if (overlay) overlay.style.visibility = prevVis;

        for (let i = 0; i < 120; i += 1) {
            if (apState.aborted) return;
            await new Promise(r => setTimeout(r, 1500));
            const cur = await loadLedger();
            if (Number(cur?.draftOutline?.updatedAt || 0) > prevUpdatedAt && (cur?.draftOutline?.chapters || []).some(c => !c?.sent)) {
                return;
            }
        }
        throw new Error('后台自动补齐大纲超时，请检查模型连接');
    };

    const runAutoPilotLoop = async ({ count = 5, autoOutline = true, batchSize = 5, extraNote = '' }) => {
        if (apState.running) return;
        apState.running = true;
        apState.aborted = false;
        apState.done = 0;
        apState.total = count;
        updateAutoPilotBtnUi();

        document.body.classList.add('tt-novel-blackbox', 'tt-novel-hide-user-floors');
        globalThis.toastr?.info?.(`已启动「⚡ 全自动黑箱连写」：计划连续写作 ${count} 章（大纲用完时后台自动静默补齐）。随时点底栏红色停止按钮即可中止。`, '小说续写阅读器');

        try {
            for (let step = 1; step <= count; step += 1) {
                if (apState.aborted) break;

                let [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
                const excludeFlashback = ledger?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
                const recastCfg = ledger?.narrativeConfig?.recast || null;
                const targetIdx = resolveCurrentTargetChapterIndex(
                    getContext()?.chat || [],
                    novelData,
                    false,
                    excludeFlashback,
                    recastCfg,
                );

                let chapters = Array.isArray(ledger?.draftOutline?.chapters) ? ledger.draftOutline.chapters : [];
                let pending = findMatchingPendingOutline(chapters, targetIdx);

                if (!pending && autoOutline) {
                    apState.label = `补大纲 (${step}/${count})`;
                    updateAutoPilotBtnUi();
                    globalThis.toastr?.info?.(`第 ${targetIdx} 章待写分镜为空，后台正在静默构思接下来 ${batchSize} 章差异化黑箱分镜...`, '自动连写');
                    await autoReplenishOutlineInBackground(extraNote, batchSize);
                    if (apState.aborted) break;
                    await new Promise(r => setTimeout(r, 800));
                    ledger = await loadLedger();
                    chapters = Array.isArray(ledger?.draftOutline?.chapters) ? ledger.draftOutline.chapters : [];
                    pending = findMatchingPendingOutline(chapters, targetIdx);
                }

                if (apState.aborted) break;

                if (pending) {
                    globalThis.__TT_NOVEL_PENDING_BLACKBOX_OUTLINE__ = pending;
                }

                apState.label = `写第${targetIdx}章 (${step}/${count})`;
                updateAutoPilotBtnUi();

                const prevChatLen = (getContext()?.chat || []).length;
                const ta = document.getElementById('send_textarea');
                if (!ta) throw new Error('未找到聊天输入框');

                ta.value = extraNote
                    ? `🔒【黑箱自动连写 · 第 ${targetIdx} 章】${extraNote}`
                    : `🔒【黑箱自动连写 · 第 ${targetIdx} 章】`;
                ta.dispatchEvent(new Event('input', { bubbles: true }));
                ta.dispatchEvent(new Event('change', { bubbles: true }));

                const waitPromise = waitForNextGenerationDone(prevChatLen);
                await new Promise(r => setTimeout(r, 120));
                const sb = document.getElementById('send_but');
                if (!sb || sb.classList.contains('displayNone')) {
                    throw new Error('当前正处于生成中或发送按钮不可用');
                }
                sb.click();

                const res = await waitPromise;
                if (apState.aborted || res.status === 'aborted' || res.status === 'stopped') {
                    globalThis.toastr?.warning?.(`已手动中止自动连写（已完成 ${apState.done}/${count} 章）`, '自动连写');
                    break;
                }
                if (res.status === 'timeout') {
                    globalThis.toastr?.error?.(`第 ${targetIdx} 章生成超时，已自动暂停连写（已完成 ${apState.done}/${count} 章）`, '自动连写');
                    break;
                }

                apState.label = `归档第${targetIdx}章 (${step}/${count})`;
                updateAutoPilotBtnUi();
                await new Promise(r => setTimeout(r, 3500));

                const liveChat = getContext()?.chat || [];
                const lastFloor = liveChat[liveChat.length - 1];
                if (!lastFloor || lastFloor.is_user || String(lastFloor.mes || '').trim().length < 80) {
                    globalThis.toastr?.error?.(`第 ${targetIdx} 章未正常生成有效正文，已自动暂停连写以防浪费额度（已完成 ${apState.done}/${count} 章）`, '自动连写');
                    break;
                }

                apState.done = step;
                if (step < count && !apState.aborted) {
                    globalThis.toastr?.success?.(`第 ${targetIdx} 章已完成（${step}/${count}），即将自动开写下一章...`, '自动连写');
                }
            }

            if (!apState.aborted && apState.done >= count) {
                globalThis.toastr?.success?.(`🎉 自动连写任务全部完成！共连续生成 ${apState.done} 章。`, '自动连写');
            }
        } catch (err) {
            globalThis.toastr?.error?.(`自动连写中断：${err?.message || err}`, '自动连写');
        } finally {
            apState.running = false;
            apState.label = '';
            updateAutoPilotBtnUi();
        }
    };

    const openAutoPilotDialog = () => {
        document.getElementById('tt-novel-autopilot-modal')?.remove();
        const modal = document.createElement('div');
        modal.id = 'tt-novel-autopilot-modal';
        modal.innerHTML = `
            <div class="tt-ap-card">
                <div class="tt-ap-title">
                    <span>⚡ 全自动黑箱连写（托管挂机）</span>
                    <button type="button" class="menu_button tt-novel-btn-sm" data-ap-close>✕</button>
                </div>
                <div style="font-size:12px;opacity:0.82;line-height:1.5;">
                    自动逐章盲盒续写；当待写分镜队列用完时，后台自动静默补齐新大纲（强制跨章轮换不同玩法防同质化，全程黑箱防剧透），写完一章自动归档并开写下一章。
                </div>
                <div class="tt-ap-presets">
                    <button type="button" data-ap-preset="3">连写 3 章</button>
                    <button type="button" data-ap-preset="5" class="active">连写 5 章</button>
                    <button type="button" data-ap-preset="10">连写 10 章</button>
                </div>
                <div class="tt-ap-row">
                    <label for="tt-ap-count" style="white-space:nowrap;">自定义章数：</label>
                    <input id="tt-ap-count" type="number" min="1" max="30" value="5" class="text_pole" style="width:80px;" />
                    <label for="tt-ap-batch" style="white-space:nowrap;margin-left:8px;">每次补大纲：</label>
                    <select id="tt-ap-batch" class="text_pole" style="width:76px;">
                        <option value="3">3 章</option>
                        <option value="5" selected>5 章</option>
                        <option value="8">8 章</option>
                    </select>
                </div>
                <label class="tt-ap-row" style="cursor:pointer;">
                    <input id="tt-ap-auto-outline" type="checkbox" checked />
                    <span>大纲队列写完后，后台自动静默生成差异化新大纲（零剧透）</span>
                </label>
                <input id="tt-ap-note" type="text" class="text_pole" placeholder="本轮连写偏好（可选，留空自动启用八大玩法轮换防同质化）" />
                <div class="tt-ap-actions">
                    <button type="button" class="menu_button" data-ap-close>取消</button>
                    <button type="button" class="menu_button tt-novel-btn-primary" id="tt-ap-start">🚀 开始自动连写</button>
                </div>
            </div>
        `;
        modal.addEventListener('click', (e) => {
            if (e.target === modal || e.target?.closest?.('[data-ap-close]')) {
                modal.remove();
                return;
            }
            const pBtn = e.target?.closest?.('[data-ap-preset]');
            if (pBtn) {
                modal.querySelectorAll('[data-ap-preset]').forEach(b => b.classList.remove('active'));
                pBtn.classList.add('active');
                const inp = modal.querySelector('#tt-ap-count');
                if (inp) inp.value = pBtn.getAttribute('data-ap-preset');
            }
        });
        modal.querySelector('#tt-ap-start')?.addEventListener('click', () => {
            const count = Math.max(1, Math.min(30, Number(modal.querySelector('#tt-ap-count')?.value) || 5));
            const batchSize = Math.max(1, Math.min(8, Number(modal.querySelector('#tt-ap-batch')?.value) || 5));
            const autoOutline = Boolean(modal.querySelector('#tt-ap-auto-outline')?.checked);
            const extraNote = String(modal.querySelector('#tt-ap-note')?.value || '').trim();
            modal.remove();
            void runAutoPilotLoop({ count, autoOutline, batchSize, extraNote });
        });
        document.body.appendChild(modal);
    };

    document.addEventListener('click', async (ev) => {
        const sendBtn = ev.target?.closest?.('[data-action="send-outline-ch"]');
        if (!sendBtn || !document.body.classList.contains('tt-novel-blackbox')) return;
        ev.preventDefault();
        ev.stopPropagation();
        const outlineId = sendBtn.getAttribute('data-id');
        const ledger = await loadLedger();
        const chObj = (ledger?.draftOutline?.chapters || []).find(c => c.id === outlineId)
            || (ledger?.draftOutline?.chapters || []).find(c => !c.sent)
            || ledger?.draftOutline?.chapters?.[0];
        if (!chObj || !chObj.text) return;
        globalThis.__TT_NOVEL_PENDING_BLACKBOX_OUTLINE__ = {
            id: chObj.id,
            chapterIndex: chObj.chapterIndex,
            title: chObj.title,
            text: chObj.text,
        };
        const ta = document.getElementById('send_textarea');
        if (ta) {
            ta.value = `🔒【黑箱盲盒开写 · 第 ${chObj.chapterIndex || 1} 章】`;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
        }
        document.querySelector('#tt-novel-wb-close')?.click();
        requestAnimationFrame(() => {
            const sb = document.getElementById('send_but');
            if (sb && !sb.classList.contains('displayNone')) sb.click();
        });
    }, true);

    const ensureQuickbarButtons = () => {
        const bar = document.getElementById('tt-novel-quickbar') || document.querySelector('.tt-novel-quickbar');
        if (!bar) return;

        if (!document.getElementById('tt-novel-btn-blackbox')) {
            const bbBtn = document.createElement('button');
            bbBtn.type = 'button';
            bbBtn.id = 'tt-novel-btn-blackbox';
            bbBtn.className = `tt-novel-pill tt-novel-blackbox-btn ${document.body.classList.contains('tt-novel-blackbox') ? 'active' : ''}`;
            bbBtn.title = '切换黑箱防剧透模式（模糊隐藏大纲标题与正文，后台静默挂载分镜）';
            bbBtn.innerHTML = '<span>🙈 黑箱</span>';
            bbBtn.addEventListener('click', () => {
                const next = !document.body.classList.contains('tt-novel-blackbox');
                document.body.classList.toggle('tt-novel-blackbox', next);
                extSettings.blackboxMode = next;
                bbBtn.classList.toggle('active', next);
                getContext()?.saveSettingsDebounced?.();
                globalThis.toastr?.info?.(
                    next
                        ? '已开启「🙈 沉浸黑箱防剧透」：所有大纲与剧透标题已自动模糊遮蔽！'
                        : '已关闭黑箱防剧透遮罩（大纲恢复明文显示）',
                    '小说续写阅读器',
                );
            });
            bar.appendChild(bbBtn);
        }

        if (!document.getElementById('tt-novel-btn-blind-write')) {
            const bwBtn = document.createElement('button');
            bwBtn.type = 'button';
            bwBtn.id = 'tt-novel-btn-blind-write';
            bwBtn.className = 'tt-novel-pill tt-novel-blind-write-btn';
            bwBtn.title = '零剧透盲盒开写：不暴露大纲正文，后台自动挂载下一章分镜并立即生成';
            bwBtn.innerHTML = '<span>🎲 盲盒开写</span>';
            bwBtn.addEventListener('click', async () => {
                const [novelData, ledger] = await Promise.all([loadNovelData(), loadLedger()]);
                const excludeFlashback = ledger?.narrativeConfig?.excludeFlashbackFromAnchor !== false;
                const recastCfg = ledger?.narrativeConfig?.recast || null;
                const targetIdx = resolveCurrentTargetChapterIndex(
                    getContext()?.chat || [],
                    novelData,
                    false,
                    excludeFlashback,
                    recastCfg,
                );
                const chapters = Array.isArray(ledger?.draftOutline?.chapters) ? ledger.draftOutline.chapters : [];
                const pending = findMatchingPendingOutline(chapters, targetIdx);
                if (pending) {
                    globalThis.__TT_NOVEL_PENDING_BLACKBOX_OUTLINE__ = pending;
                }
                const ta = document.getElementById('send_textarea');
                if (ta) {
                    const extraNote = String(ta.value || '').replace(/^🔒【黑箱(?:盲盒|自动连写)[^】]*】\s*/i, '').trim();
                    ta.value = extraNote
                        ? `🔒【黑箱盲盒开写 · 第 ${targetIdx} 章】${extraNote}`
                        : `🔒【黑箱盲盒开写 · 第 ${targetIdx} 章】`;
                    ta.dispatchEvent(new Event('input', { bubbles: true }));
                    ta.dispatchEvent(new Event('change', { bubbles: true }));
                }
                document.querySelector('#tt-novel-wb-close')?.click();
                requestAnimationFrame(() => {
                    const sb = document.getElementById('send_but');
                    if (sb && !sb.classList.contains('displayNone')) sb.click();
                });
            });
            bar.appendChild(bwBtn);
        }

        if (!document.getElementById('tt-novel-btn-autopilot')) {
            const apBtn = document.createElement('button');
            apBtn.type = 'button';
            apBtn.id = 'tt-novel-btn-autopilot';
            apBtn.className = `tt-novel-pill tt-novel-autopilot-btn ${apState.running ? 'running' : ''}`;
            apBtn.title = '全自动黑箱连写：自动补大纲 + 自动逐章续写（运行中点击可随时停止）';
            apBtn.addEventListener('click', () => {
                if (apState.running) {
                    apState.aborted = true;
                    globalThis.toastr?.info?.('正在停止自动连写（当前正在生成的章节可点「中止请求」立即打断）', '自动连写');
                    updateAutoPilotBtnUi();
                } else {
                    openAutoPilotDialog();
                }
            });
            bar.appendChild(apBtn);
            updateAutoPilotBtnUi();
        }
    };

    ensureQuickbarButtons();
    const obs = new MutationObserver(() => ensureQuickbarButtons());
    obs.observe(document.body, { childList: true, subtree: true });
}

installLedgerBlueprintGuard();
installRecastInterceptorGuard();

let guardInitialized = false;

export async function init() {
    installLedgerBlueprintGuard();
    installRecastInterceptorGuard();
    await baseInit();
    installBlackboxAndAutoPilotSuite();
    if (guardInitialized) return;
    guardInitialized = true;

    const context = getContext();
    const { eventSource, eventTypes } = context || {};
    if (eventSource && eventTypes?.MESSAGE_DELETED) {
        eventSource.on(eventTypes.MESSAGE_DELETED, () => {
            void onMessageDeletedSyncRecast();
        });
    }
    if (eventSource && eventTypes?.MESSAGE_RECEIVED) {
        eventSource.on(eventTypes.MESSAGE_RECEIVED, async () => {
            try {
                const usedId = globalThis.__TT_NOVEL_LAST_USED_OUTLINE_ID__;
                if (!usedId) return;
                globalThis.__TT_NOVEL_LAST_USED_OUTLINE_ID__ = null;
                const ledger = await loadLedger();
                const ch = (ledger?.draftOutline?.chapters || []).find(c => c.id === usedId);
                if (ch && !ch.sent) {
                    ch.sent = true;
                    await saveLedger(ledger);
                }
            } catch {
                // Ignore
            }
        });
    }
}
