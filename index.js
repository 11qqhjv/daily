import { extension_settings, getContext } from '../../../extensions.js';

const MODULE_NAME = 'st_calendar_theater';
const METADATA_KEY = 'st_calendar_theater_data';
const FAB_POS_KEY = 'st_calendar_theater_fab_pos';

const defaultSettings = {
    readCount: 12,
    extractPrompt: `请仔细阅读以下剧情正文，从中提取或合理推断出角色们已经提到、约定或即将发生的【日程/行程】安排。
如果正文中没有明确写具体年份，请结合语境合理推断（若无年份线索，请默认使用 {{currentDate}} 所在年份和月份作为基准推算日期，务必输出 YYYY-MM-DD 格式）。

要求：
1. 只输出严格的 JSON 对象，不要包含任何解释、寒暄或多余文字。
2. JSON 格式如下：
{
  "events": [
    {
      "date": "YYYY-MM-DD",
      "time": "例如 14:00 或 上午/傍晚",
      "title": "简短行程标题（12字以内）",
      "location": "地点（未知可填 未指定）",
      "summary": "简短细节备注（30字以内）"
    }
  ]
}
3. 如果实在没有任何日程线索，可以结合当前剧情氛围为接下来1~3天合理构想1~2条符合人设的日常行程。

【参考信息】
角色名：{{char}}
玩家名：{{user}}
当前参考日期：{{currentDate}}

【近期正文】
{{chatLog}}`,
    theaterPrompt: `请根据以下信息，创作一篇轻松生动、符合角色性格与当前关系的【番外小剧场】。

【角色与背景】
角色名：{{char}}
玩家名：{{user}}
日期：{{date}}

【当日行程安排】
{{dayEvents}}

【近期主线参考（用于保持口吻与关系一致）】
{{chatLog}}

【创作要求】
1. 围绕当天的行程安排展开，写出小剧场画面感、角色互动和心理/动作细节。
2. 篇幅约 400~800 字，文风自然细腻，不要写成流水账。
3. 标题自拟（放在第一行），直接输出正文内容，不要多余解释。`,
};

const state = {
    isOpen: false,
    isBusy: false,
    viewYear: new Date().getFullYear(),
    viewMonth: new Date().getMonth(),
    selectedDate: formatDate(new Date()),
    mobileTab: 'calendar',
    modalOffset: { x: 0, y: 0 },
};

function formatDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = { ...defaultSettings };
    }
    return extension_settings[MODULE_NAME];
}

function saveSettings() {
    const context = getContext();
    if (typeof context.saveSettingsDebounced === 'function') {
        context.saveSettingsDebounced();
    }
}

function getChatData() {
    const context = getContext();
    const meta = context.chatMetadata || {};
    if (!meta[METADATA_KEY]) {
        meta[METADATA_KEY] = { events: {}, theaters: {} };
    }
    if (!meta[METADATA_KEY].events) meta[METADATA_KEY].events = {};
    if (!meta[METADATA_KEY].theaters) meta[METADATA_KEY].theaters = {};
    return meta[METADATA_KEY];
}

function saveChatData() {
    const context = getContext();
    if (typeof context.saveMetadataDebounced === 'function') {
        context.saveMetadataDebounced();
    } else if (typeof context.saveMetadata === 'function') {
        context.saveMetadata();
    }
}

function getRecentChatLog(count) {
    const context = getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const slice = chat.filter(m => !m.is_system && m.mes).slice(-count);
    return slice
        .map(m => {
            const name = m.name || (m.is_user ? (context.name1 || 'User') : (context.name2 || 'Char'));
            return `${name}：${m.mes}`;
        })
        .join('\n\n');
}

function fillTemplate(template, vars) {
    let result = template;
    for (const [k, v] of Object.entries(vars)) {
        result = result.replaceAll(`{{${k}}}`, v ?? '');
    }
    return result;
}

function extractJsonObject(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;

    try {
        return JSON.parse(rawText.trim());
    } catch (_) {}

    const codeBlock = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (codeBlock && codeBlock[1]) {
        try {
            return JSON.parse(codeBlock[1].trim());
        } catch (_) {}
    }

    const start = rawText.indexOf('{');
    const end = rawText.lastIndexOf('}');
    if (start !== -1 && end > start) {
        try {
            return JSON.parse(rawText.slice(start, end + 1));
        } catch (_) {}
    }

    return null;
}

async function callLLM(prompt) {
    const context = getContext();
    if (typeof context.generateQuietPrompt === 'function') {
        return await context.generateQuietPrompt(prompt, false, false);
    }
    throw new Error('当前 SillyTavern 版本未找到 generateQuietPrompt 接口');
}

function notify(type, message) {
    if (typeof window.toastr !== 'undefined' && typeof window.toastr[type] === 'function') {
        window.toastr[type](message, '日程日历');
    } else {
        console.log(`[CalendarTheater:${type}]`, message);
    }
}

function escapeHtml(str) {
    return String(str ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function isMobileViewport() {
    return window.innerWidth <= 768;
}

// ================= 拖拽工具（支持鼠标 + 手机触控） =================

function clamp(val, min, max) {
    return Math.min(Math.max(val, min), Math.max(min, max));
}

function applyFabPosition(fab, left, top) {
    const rect = fab.getBoundingClientRect();
    const w = rect.width || 48;
    const h = rect.height || 48;
    const clampedLeft = clamp(left, 6, window.innerWidth - w - 6);
    const clampedTop = clamp(top, 6, window.innerHeight - h - 6);

    fab.style.left = `${clampedLeft}px`;
    fab.style.top = `${clampedTop}px`;
    fab.style.right = 'auto';
    fab.style.bottom = 'auto';
    return { left: clampedLeft, top: clampedTop };
}

function isFabPosValid(pos) {
    if (!pos || typeof pos.left !== 'number' || typeof pos.top !== 'number') return false;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    if (!vw || !vh) return false;
    return pos.left >= -10 && pos.top >= -10 && pos.left <= vw - 30 && pos.top <= vh - 30;
}

function restoreFabPosition(fab) {
    try {
        const raw = localStorage.getItem(FAB_POS_KEY);
        if (!raw) return;
        const pos = JSON.parse(raw);
        if (isFabPosValid(pos)) {
            applyFabPosition(fab, pos.left, pos.top);
        } else {
            localStorage.removeItem(FAB_POS_KEY);
        }
    } catch (_) {}
}

function resetFabPosition() {
    try { localStorage.removeItem(FAB_POS_KEY); } catch (_) {}
    const fab = document.getElementById('ct-fab');
    if (fab) {
        fab.style.left = '';
        fab.style.top = '';
        fab.style.right = '';
        fab.style.bottom = '';
        fab.style.transform = '';
    }
}

function makeFabDraggable(fab) {
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let activePointerId = null;

    const onPointerDown = e => {
        if (e.button !== undefined && e.button !== 0) return;
        e.stopPropagation();
        dragging = true;
        moved = false;
        activePointerId = e.pointerId;
        const rect = fab.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        originLeft = rect.left;
        originTop = rect.top;
        try { fab.setPointerCapture?.(e.pointerId); } catch (_) {}
        fab.classList.add('ct-dragging');
    };

    const onPointerMove = e => {
        if (!dragging) return;
        if (activePointerId !== null && e.pointerId !== activePointerId) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!moved && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
            moved = true;
        }
        if (moved) {
            e.preventDefault();
            applyFabPosition(fab, originLeft + dx, originTop + dy);
        }
    };

    const endDrag = (e, cancelled = false) => {
        if (!dragging) return;
        if (activePointerId !== null && e.pointerId !== undefined && e.pointerId !== activePointerId) return;
        dragging = false;
        activePointerId = null;
        e.stopPropagation();
        fab.classList.remove('ct-dragging');
        try { fab.releasePointerCapture?.(e.pointerId); } catch (_) {}

        if (moved) {
            const rect = fab.getBoundingClientRect();
            const saved = applyFabPosition(fab, rect.left, rect.top);
            try {
                localStorage.setItem(FAB_POS_KEY, JSON.stringify(saved));
            } catch (_) {}
        } else if (!cancelled) {
            toggleModal();
        }
    };

    fab.addEventListener('pointerdown', onPointerDown);
    fab.addEventListener('pointermove', onPointerMove, { passive: false });
    fab.addEventListener('pointerup', e => endDrag(e, false));
    fab.addEventListener('pointercancel', e => endDrag(e, true));
    fab.addEventListener('dragstart', e => e.preventDefault());
    fab.addEventListener('contextmenu', e => e.preventDefault());

    const keepInView = () => {
        if (fab.style.left && fab.style.top) {
            const saved = applyFabPosition(fab, parseFloat(fab.style.left), parseFloat(fab.style.top));
            try { localStorage.setItem(FAB_POS_KEY, JSON.stringify(saved)); } catch (_) {}
        }
    };

    window.addEventListener('resize', keepInView);
    window.addEventListener('orientationchange', () => setTimeout(keepInView, 250));
    window.visualViewport?.addEventListener('resize', keepInView);
}

function applyModalTransform(modal) {
    const { x, y } = state.modalOffset;
    modal.style.transform = `translate3d(${x}px, ${y}px, 0)`;
}

function resetModalPosition() {
    state.modalOffset = { x: 0, y: 0 };
    const modal = document.getElementById('ct-modal');
    if (modal) applyModalTransform(modal);
}

function makeModalDraggable(modal, handle) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let baseOffsetX = 0;
    let baseOffsetY = 0;
    let minDx = 0;
    let maxDx = 0;
    let minDy = 0;
    let maxDy = 0;

    handle.addEventListener('pointerdown', e => {
        if (e.target.closest('button, input, textarea, select, a')) return;
        if (e.button !== undefined && e.button !== 0) return;

        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        baseOffsetX = state.modalOffset.x;
        baseOffsetY = state.modalOffset.y;

        const rect = modal.getBoundingClientRect();
        const marginX = 60;
        const marginBottom = 56;
        minDx = marginX - rect.right;
        maxDx = window.innerWidth - marginX - rect.left;
        minDy = 6 - rect.top;
        maxDy = window.innerHeight - marginBottom - rect.top;

        try { handle.setPointerCapture?.(e.pointerId); } catch (_) {}
        modal.classList.add('ct-dragging');
    });

    handle.addEventListener('pointermove', e => {
        if (!dragging) return;
        const dx = clamp(e.clientX - startX, minDx, maxDx);
        const dy = clamp(e.clientY - startY, minDy, maxDy);
        state.modalOffset = {
            x: baseOffsetX + dx,
            y: baseOffsetY + dy,
        };
        applyModalTransform(modal);
    });

    const endDrag = e => {
        if (!dragging) return;
        dragging = false;
        modal.classList.remove('ct-dragging');
        try { handle.releasePointerCapture?.(e.pointerId); } catch (_) {}
    };

    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);

    handle.addEventListener('dblclick', e => {
        if (e.target.closest('button')) return;
        resetModalPosition();
    });

    window.addEventListener('resize', () => {
        if (!state.isOpen) return;
        const rect = modal.getBoundingClientRect();
        if (
            rect.top < 0 ||
            rect.top > window.innerHeight - 50 ||
            rect.right < 60 ||
            rect.left > window.innerWidth - 60
        ) {
            resetModalPosition();
        }
    });
}

// ================= 核心业务逻辑 =================

async function handleExtractFromChat() {
    if (state.isBusy) return;
    const context = getContext();
    const settings = getSettings();
    const chatLog = getRecentChatLog(Number(settings.readCount) || 12);

    if (!chatLog.trim()) {
        notify('warning', '当前聊天还没有足够的正文可以提取哦~');
        return;
    }

    state.isBusy = true;
    setLoadingUI(true, '正在读取正文并生成行程...');

    try {
        const prompt = fillTemplate(settings.extractPrompt, {
            char: context.name2 || '角色',
            user: context.name1 || '用户',
            currentDate: state.selectedDate || formatDate(new Date()),
            chatLog,
        });

        const raw = await callLLM(prompt);
        const parsed = extractJsonObject(raw);

        if (!parsed || !Array.isArray(parsed.events)) {
            console.error('[CalendarTheater] 无法解析的模型输出:', raw);
            notify('error', '提取结果不是有效 JSON，可以在控制台查看原始输出或调整提示词。');
            return;
        }

        const data = getChatData();
        let added = 0;
        let lastValidDate = '';

        for (const ev of parsed.events) {
            if (!ev || !ev.title) continue;
            const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(ev.date || '').trim())
                ? String(ev.date).trim()
                : state.selectedDate;

            if (!data.events[dateStr]) data.events[dateStr] = [];

            const isDuplicate = data.events[dateStr].some(
                old => old.title === ev.title && old.time === (ev.time || '')
            );
            if (!isDuplicate) {
                data.events[dateStr].push({
                    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                    time: String(ev.time || '全天').trim(),
                    title: String(ev.title).trim(),
                    location: String(ev.location || '未指定').trim(),
                    summary: String(ev.summary || '').trim(),
                });
                added++;
                lastValidDate = dateStr;
            }
        }

        if (lastValidDate) {
            const [y, m] = lastValidDate.split('-').map(Number);
            state.viewYear = y;
            state.viewMonth = m - 1;
            state.selectedDate = lastValidDate;
        }

        saveChatData();
        renderAll();
        if (isMobileViewport()) setMobileTab('detail');

        notify('success', added > 0 ? `成功提取并新增 ${added} 条行程！` : '提取完成，没有新增不重复的行程。');
    } catch (err) {
        console.error('[CalendarTheater] 提取失败:', err);
        notify('error', `提取行程失败：${err.message || err}`);
    } finally {
        state.isBusy = false;
        setLoadingUI(false);
    }
}

async function handleGenerateTheater(dateStr) {
    if (state.isBusy) return;
    const data = getChatData();
    const events = data.events[dateStr] || [];

    if (events.length === 0) {
        notify('warning', '这一天还没有行程呢，先提取或手动添加一条吧~');
        return;
    }

    const context = getContext();
    const settings = getSettings();
    const chatLog = getRecentChatLog(Math.max(4, Math.min(8, Number(settings.readCount) || 8)));
    const dayEventsText = events
        .map((e, i) => `${i + 1}. [${e.time}] ${e.title} @ ${e.location}${e.summary ? `（${e.summary}）` : ''}`)
        .join('\n');

    state.isBusy = true;
    setLoadingUI(true, `正在创作 ${dateStr} 的番外小剧场...`);

    try {
        const prompt = fillTemplate(settings.theaterPrompt, {
            char: context.name2 || '角色',
            user: context.name1 || '用户',
            date: dateStr,
            dayEvents: dayEventsText,
            chatLog,
        });

        const text = await callLLM(prompt);
        if (!text || !text.trim()) {
            notify('warning', '模型返回了空内容，请重试。');
            return;
        }

        data.theaters[dateStr] = {
            text: text.trim(),
            updatedAt: new Date().toLocaleString(),
        };
        saveChatData();
        renderAll();
        if (isMobileViewport()) setMobileTab('detail');
        notify('success', `${dateStr} 的番外小剧场已生成！`);
    } catch (err) {
        console.error('[CalendarTheater] 生成小剧场失败:', err);
        notify('error', `生成失败：${err.message || err}`);
    } finally {
        state.isBusy = false;
        setLoadingUI(false);
    }
}

function handleAddManualEvent() {
    const titleInput = document.getElementById('ct-add-title');
    const timeInput = document.getElementById('ct-add-time');
    const locInput = document.getElementById('ct-add-loc');
    const sumInput = document.getElementById('ct-add-sum');

    const title = titleInput?.value?.trim();
    if (!title) {
        notify('warning', '请先填写行程标题');
        return;
    }

    const data = getChatData();
    if (!data.events[state.selectedDate]) {
        data.events[state.selectedDate] = [];
    }
    data.events[state.selectedDate].push({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        time: timeInput?.value?.trim() || '全天',
        title,
        location: locInput?.value?.trim() || '未指定',
        summary: sumInput?.value?.trim() || '',
    });

    titleInput.value = '';
    timeInput.value = '';
    locInput.value = '';
    sumInput.value = '';

    saveChatData();
    renderAll();
}

function handleDeleteEvent(dateStr, eventId) {
    const data = getChatData();
    if (!data.events[dateStr]) return;
    data.events[dateStr] = data.events[dateStr].filter(e => e.id !== eventId);
    if (data.events[dateStr].length === 0) {
        delete data.events[dateStr];
    }
    saveChatData();
    renderAll();
}

// ================= UI 构建与渲染 =================

function setMobileTab(tab) {
    state.mobileTab = tab;
    const modal = document.getElementById('ct-modal');
    if (modal) modal.dataset.mobileTab = tab;
    document.querySelectorAll('.ct-mobile-tab').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.tab === tab);
    });
}

function buildUI() {
    if (document.getElementById('ct-fab')) return;

    const fab = document.createElement('button');
    fab.id = 'ct-fab';
    fab.type = 'button';
    fab.title = '点击打开日程日历，按住可拖动位置';
    fab.setAttribute('aria-label', '打开日程日历');
    fab.innerHTML = '📅';
    document.body.appendChild(fab);

    restoreFabPosition(fab);
    makeFabDraggable(fab);

    // 兜底：若初始化时视口尺寸异常导致位置跑偏，延迟校正一次
    setTimeout(() => {
        const rect = fab.getBoundingClientRect();
        if (
            !rect.width ||
            rect.right < 0 ||
            rect.bottom < 0 ||
            rect.left > window.innerWidth ||
            rect.top > window.innerHeight
        ) {
            resetFabPosition();
        } else if (fab.style.left || fab.style.top) {
            const saved = applyFabPosition(fab, rect.left, rect.top);
            try { localStorage.setItem(FAB_POS_KEY, JSON.stringify(saved)); } catch (_) {}
        }
    }, 300);

    const overlay = document.createElement('div');
    overlay.id = 'ct-overlay';
    overlay.className = 'ct-hidden';
    overlay.innerHTML = `
        <div id="ct-modal" data-mobile-tab="calendar">
            <div class="ct-header" id="ct-drag-handle" title="按住可拖动窗口，双击居中">
                <div class="ct-title">
                    <span class="ct-drag-grip">⋮⋮</span>
                    <span>📅 日程日历</span>
                </div>
                <div class="ct-header-actions">
                    <button id="ct-extract-btn" type="button" class="ct-btn ct-btn-primary">✨ 提取行程</button>
                    <button id="ct-close-btn" type="button" class="ct-btn ct-btn-icon" title="关闭">✕</button>
                </div>
            </div>

            <div class="ct-mobile-tabs">
                <button type="button" class="ct-mobile-tab is-active" data-tab="calendar">📅 日历</button>
                <button type="button" class="ct-mobile-tab" data-tab="detail">📝 行程与番外</button>
            </div>

            <div id="ct-loading" class="ct-loading ct-hidden">
                <span class="ct-spinner"></span>
                <span id="ct-loading-text">处理中...</span>
            </div>

            <div class="ct-body">
                <div class="ct-calendar-pane">
                    <div class="ct-month-bar">
                        <button id="ct-prev-month" type="button" class="ct-btn ct-btn-icon">‹</button>
                        <div id="ct-month-label" class="ct-month-label"></div>
                        <button id="ct-next-month" type="button" class="ct-btn ct-btn-icon">›</button>
                    </div>
                    <div class="ct-weekdays">
                        <span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span>
                    </div>
                    <div id="ct-days-grid" class="ct-days-grid"></div>
                    <div class="ct-mobile-quickbar">
                        <span id="ct-mobile-picked-label"></span>
                        <button id="ct-mobile-goto-detail" type="button" class="ct-btn ct-btn-accent ct-btn-sm">查看当天 ›</button>
                    </div>
                </div>

                <div class="ct-detail-pane">
                    <div class="ct-detail-header">
                        <h3 id="ct-selected-date-label"></h3>
                        <button id="ct-gen-theater-btn" type="button" class="ct-btn ct-btn-accent">🎭 生成当日番外</button>
                    </div>

                    <div id="ct-events-list" class="ct-events-list"></div>

                    <details class="ct-add-box">
                        <summary>＋ 手动添加当日行程</summary>
                        <div class="ct-add-form">
                            <input id="ct-add-time" type="text" placeholder="时间（如 14:00 / 傍晚）" />
                            <input id="ct-add-title" type="text" placeholder="标题（必填）" />
                            <input id="ct-add-loc" type="text" placeholder="地点（选填）" />
                            <input id="ct-add-sum" type="text" placeholder="备注（选填）" />
                            <button id="ct-add-submit" type="button" class="ct-btn ct-btn-primary">添加</button>
                        </div>
                    </details>

                    <div class="ct-theater-section">
                        <div class="ct-theater-header">
                            <span>📖 番外小剧场</span>
                            <div class="ct-theater-actions">
                                <button id="ct-copy-theater-btn" type="button" class="ct-btn ct-btn-sm">复制</button>
                                <button id="ct-clear-theater-btn" type="button" class="ct-btn ct-btn-sm ct-btn-danger">清空</button>
                            </div>
                        </div>
                        <div id="ct-theater-content" class="ct-theater-content"></div>
                    </div>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    const modal = document.getElementById('ct-modal');
    const handle = document.getElementById('ct-drag-handle');
    makeModalDraggable(modal, handle);

    overlay.addEventListener('click', e => {
        if (e.target === overlay) toggleModal(false);
    });
    document.getElementById('ct-close-btn').addEventListener('click', () => toggleModal(false));
    document.getElementById('ct-extract-btn').addEventListener('click', handleExtractFromChat);
    document.getElementById('ct-prev-month').addEventListener('click', () => changeMonth(-1));
    document.getElementById('ct-next-month').addEventListener('click', () => changeMonth(1));
    document.getElementById('ct-gen-theater-btn').addEventListener('click', () => handleGenerateTheater(state.selectedDate));
    document.getElementById('ct-add-submit').addEventListener('click', handleAddManualEvent);

    document.querySelectorAll('.ct-mobile-tab').forEach(btn => {
        btn.addEventListener('click', () => setMobileTab(btn.dataset.tab));
    });
    document.getElementById('ct-mobile-goto-detail').addEventListener('click', () => setMobileTab('detail'));

    document.getElementById('ct-copy-theater-btn').addEventListener('click', async () => {
        const data = getChatData();
        const item = data.theaters[state.selectedDate];
        if (!item?.text) return notify('warning', '当前日期还没有小剧场可复制');
        try {
            await navigator.clipboard.writeText(item.text);
            notify('success', '已复制到剪贴板');
        } catch {
            notify('error', '复制失败，请手动选中文本复制');
        }
    });

    document.getElementById('ct-clear-theater-btn').addEventListener('click', () => {
        const data = getChatData();
        if (!data.theaters[state.selectedDate]) return;
        delete data.theaters[state.selectedDate];
        saveChatData();
        renderAll();
    });
}

function buildSettingsPanel() {
    const container = document.getElementById('extensions_settings');
    if (!container || document.getElementById('ct-settings-drawer')) return;

    const settings = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'ct-settings-drawer';
    wrapper.className = 'inline-drawer';
    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>日程日历与番外小剧场</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="ct-settings-block">
                <label>提取时读取最近聊天消息条数</label>
                <input id="ct-set-read-count" class="text_pole" type="number" min="2" max="50" value="${Number(settings.readCount) || 12}" />
            </div>
            <div class="ct-settings-block">
                <label>提取行程提示词（可用 {{char}} {{user}} {{currentDate}} {{chatLog}}）</label>
                <textarea id="ct-set-extract-prompt" class="text_pole" rows="6"></textarea>
            </div>
            <div class="ct-settings-block">
                <label>番外小剧场提示词（可用 {{char}} {{user}} {{date}} {{dayEvents}} {{chatLog}}）</label>
                <textarea id="ct-set-theater-prompt" class="text_pole" rows="6"></textarea>
            </div>
            <div class="ct-settings-actions">
                <button id="ct-set-open-btn" type="button" class="menu_button">打开日历面板</button>
                <button id="ct-set-reset-fab-btn" type="button" class="menu_button">重置悬浮球与窗口位置</button>
                <button id="ct-set-reset-btn" type="button" class="menu_button">恢复默认提示词</button>
            </div>
        </div>
    `;
    container.appendChild(wrapper);

    const readInput = document.getElementById('ct-set-read-count');
    const extractInput = document.getElementById('ct-set-extract-prompt');
    const theaterInput = document.getElementById('ct-set-theater-prompt');

    extractInput.value = settings.extractPrompt;
    theaterInput.value = settings.theaterPrompt;

    readInput.addEventListener('change', () => {
        settings.readCount = Math.max(2, Math.min(50, Number(readInput.value) || 12));
        readInput.value = settings.readCount;
        saveSettings();
    });
    extractInput.addEventListener('change', () => {
        settings.extractPrompt = extractInput.value;
        saveSettings();
    });
    theaterInput.addEventListener('change', () => {
        settings.theaterPrompt = theaterInput.value;
        saveSettings();
    });
    document.getElementById('ct-set-open-btn').addEventListener('click', () => toggleModal(true));
    document.getElementById('ct-set-reset-fab-btn').addEventListener('click', () => {
        resetFabPosition();
        resetModalPosition();
        notify('success', '已重置悬浮球和窗口位置');
    });
    document.getElementById('ct-set-reset-btn').addEventListener('click', () => {
        settings.readCount = defaultSettings.readCount;
        settings.extractPrompt = defaultSettings.extractPrompt;
        settings.theaterPrompt = defaultSettings.theaterPrompt;
        readInput.value = settings.readCount;
        extractInput.value = settings.extractPrompt;
        theaterInput.value = settings.theaterPrompt;
        saveSettings();
        notify('success', '已恢复默认设置');
    });
}

function toggleModal(force) {
    const overlay = document.getElementById('ct-overlay');
    if (!overlay) return;
    state.isOpen = typeof force === 'boolean' ? force : !state.isOpen;
    overlay.classList.toggle('ct-hidden', !state.isOpen);
    if (state.isOpen) {
        setMobileTab(state.mobileTab || 'calendar');
        renderAll();
    }
}

function setLoadingUI(show, text = '处理中...') {
    const bar = document.getElementById('ct-loading');
    const label = document.getElementById('ct-loading-text');
    const extractBtn = document.getElementById('ct-extract-btn');
    const genBtn = document.getElementById('ct-gen-theater-btn');

    if (bar) bar.classList.toggle('ct-hidden', !show);
    if (label) label.textContent = text;
    if (extractBtn) extractBtn.disabled = show;
    if (genBtn) genBtn.disabled = show;
}

function changeMonth(delta) {
    const d = new Date(state.viewYear, state.viewMonth + delta, 1);
    state.viewYear = d.getFullYear();
    state.viewMonth = d.getMonth();
    renderCalendar();
}

function renderAll() {
    renderCalendar();
    renderDayDetail();
}

function renderCalendar() {
    const label = document.getElementById('ct-month-label');
    const grid = document.getElementById('ct-days-grid');
    const pickedLabel = document.getElementById('ct-mobile-picked-label');
    if (!label || !grid) return;

    const data = getChatData();
    label.textContent = `${state.viewYear}年 ${state.viewMonth + 1}月`;

    const firstDay = new Date(state.viewYear, state.viewMonth, 1);
    const daysInMonth = new Date(state.viewYear, state.viewMonth + 1, 0).getDate();
    const startOffset = (firstDay.getDay() + 6) % 7;

    let html = '';
    for (let i = 0; i < startOffset; i++) {
        html += '<div class="ct-day ct-day-empty"></div>';
    }

    const todayStr = formatDate(new Date());
    for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${state.viewYear}-${String(state.viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const events = data.events[dateStr] || [];
        const hasTheater = Boolean(data.theaters[dateStr]?.text);

        const classes = ['ct-day'];
        if (dateStr === state.selectedDate) classes.push('ct-day-selected');
        if (dateStr === todayStr) classes.push('ct-day-today');
        if (events.length > 0) classes.push('ct-day-has-events');

        const dots = [];
        if (events.length > 0) dots.push(`<span class="ct-dot ct-dot-event" title="${events.length} 条行程">${events.length}</span>`);
        if (hasTheater) dots.push(`<span class="ct-dot ct-dot-theater" title="已有番外小剧场">剧</span>`);

        html += `
            <button type="button" class="${classes.join(' ')}" data-date="${dateStr}">
                <span class="ct-day-num">${day}</span>
                <span class="ct-day-dots">${dots.join('')}</span>
            </button>
        `;
    }

    grid.innerHTML = html;

    if (pickedLabel) {
        const evCount = (data.events[state.selectedDate] || []).length;
        const hasTh = Boolean(data.theaters[state.selectedDate]?.text);
        pickedLabel.textContent = `已选 ${state.selectedDate}（${evCount} 条行程${hasTh ? ' · 有番外' : ''}）`;
    }

    grid.querySelectorAll('.ct-day[data-date]').forEach(btn => {
        btn.addEventListener('click', () => {
            state.selectedDate = btn.dataset.date;
            renderAll();
            if (isMobileViewport()) {
                setMobileTab('detail');
            }
        });
    });
}

function renderDayDetail() {
    const dateLabel = document.getElementById('ct-selected-date-label');
    const eventsList = document.getElementById('ct-events-list');
    const theaterContent = document.getElementById('ct-theater-content');
    if (!dateLabel || !eventsList || !theaterContent) return;

    const data = getChatData();
    const events = data.events[state.selectedDate] || [];
    const theater = data.theaters[state.selectedDate];

    dateLabel.textContent = `${state.selectedDate} 行程`;

    if (events.length === 0) {
        eventsList.innerHTML = `<div class="ct-empty">这一天还没有安排~ 点击上方“提取行程”或手动添加吧。</div>`;
    } else {
        eventsList.innerHTML = events
            .map(
                ev => `
                <div class="ct-event-card">
                    <div class="ct-event-main">
                        <div class="ct-event-top">
                            <span class="ct-event-time">${escapeHtml(ev.time)}</span>
                            <span class="ct-event-title">${escapeHtml(ev.title)}</span>
                        </div>
                        <div class="ct-event-meta">📍 ${escapeHtml(ev.location)}</div>
                        ${ev.summary ? `<div class="ct-event-sum">${escapeHtml(ev.summary)}</div>` : ''}
                    </div>
                    <button type="button" class="ct-btn ct-btn-icon ct-del-event" data-id="${escapeHtml(ev.id)}" title="删除">✕</button>
                </div>
            `
            )
            .join('');

        eventsList.querySelectorAll('.ct-del-event').forEach(btn => {
            btn.addEventListener('click', () => handleDeleteEvent(state.selectedDate, btn.dataset.id));
        });
    }

    if (theater?.text) {
        theaterContent.innerHTML = `
            <div class="ct-theater-time">更新于：${escapeHtml(theater.updatedAt || '')}</div>
            <div class="ct-theater-text">${escapeHtml(theater.text)}</div>
        `;
    } else {
        theaterContent.innerHTML = `<div class="ct-empty">还没有生成当天的番外小剧场，点击上方“生成当日番外”试试看！</div>`;
    }
}

function init() {
    getSettings();
    buildUI();
    buildSettingsPanel();

    // 如果扩展设置容器还没准备好，短时间重试
    if (!document.getElementById('ct-settings-drawer')) {
        let tries = 0;
        const timer = setInterval(() => {
            if (document.getElementById('extensions_settings')) {
                buildSettingsPanel();
                clearInterval(timer);
            } else if (++tries > 20) {
                clearInterval(timer);
            }
        }, 300);
    }

    const context = getContext();
    if (context.eventSource && context.event_types?.CHAT_CHANGED) {
        context.eventSource.on(context.event_types.CHAT_CHANGED, () => {
            if (state.isOpen) renderAll();
        });
    }
}

if (typeof window.jQuery === 'function') {
    window.jQuery(init);
} else {
    document.addEventListener('DOMContentLoaded', init);
}