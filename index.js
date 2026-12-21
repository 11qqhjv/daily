import { extension_settings, getContext } from '../../../extensions.js';

const MODULE_NAME = 'st_calendar_theater';
const METADATA_KEY = 'st_calendar_theater_data';

const defaultSettings = {
    readCount: 12,
    defaultYearMonth: '', // 留空则使用当前系统月份，也可在提取后自动跳转到最新行程月份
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

// 插件运行时状态
const state = {
    isOpen: false,
    isBusy: false,
    viewYear: new Date().getFullYear(),
    viewMonth: new Date().getMonth(), // 0-11
    selectedDate: formatDate(new Date()),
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

// 每个聊天独立的日历数据：{ events: { "YYYY-MM-DD": [ {id, time, title, location, summary} ] }, theaters: { "YYYY-MM-DD": { text, updatedAt } } }
function getChatData() {
    const context = getContext();
    const meta = context.chatMetadata || {};
    if (!meta[METADATA_KEY]) {
        meta[METADATA_KEY] = {
            events: {},
            theaters: {},
        };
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

// 从 LLM 返回文本中尽量容错地提取 JSON
function extractJsonObject(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;

    // 1. 尝试直接解析
    try {
        return JSON.parse(rawText.trim());
    } catch (_) {}

    // 2. 尝试匹配 ```json ... ``` 代码块
    const codeBlock = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (codeBlock && codeBlock[1]) {
        try {
            return JSON.parse(codeBlock[1].trim());
        } catch (_) {}
    }

    // 3. 尝试截取第一个 { 到最后一个 }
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
        renderDayDetail();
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

function buildUI() {
    if (document.getElementById('ct-fab')) return;

    // 悬浮开关按钮
    const fab = document.createElement('button');
    fab.id = 'ct-fab';
    fab.title = '打开日程日历与番外小剧场';
    fab.innerHTML = '📅';
    fab.addEventListener('click', toggleModal);
    document.body.appendChild(fab);

    // 主弹窗
    const overlay = document.createElement('div');
    overlay.id = 'ct-overlay';
    overlay.className = 'ct-hidden';
    overlay.innerHTML = `
        <div id="ct-modal">
            <div class="ct-header">
                <div class="ct-title">📅 日程日历 & 番外小剧场</div>
                <div class="ct-header-actions">
                    <button id="ct-extract-btn" class="ct-btn ct-btn-primary">✨ 从正文提取行程</button>
                    <button id="ct-close-btn" class="ct-btn ct-btn-icon" title="关闭">✕</button>
                </div>
            </div>

            <div id="ct-loading" class="ct-loading ct-hidden">
                <span class="ct-spinner"></span>
                <span id="ct-loading-text">处理中...</span>
            </div>

            <div class="ct-body">
                <div class="ct-calendar-pane">
                    <div class="ct-month-bar">
                        <button id="ct-prev-month" class="ct-btn ct-btn-icon">‹</button>
                        <div id="ct-month-label" class="ct-month-label"></div>
                        <button id="ct-next-month" class="ct-btn ct-btn-icon">›</button>
                    </div>
                    <div class="ct-weekdays">
                        <span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span>
                    </div>
                    <div id="ct-days-grid" class="ct-days-grid"></div>
                </div>

                <div class="ct-detail-pane">
                    <div class="ct-detail-header">
                        <h3 id="ct-selected-date-label"></h3>
                        <button id="ct-gen-theater-btn" class="ct-btn ct-btn-accent">🎭 生成当日番外小剧场</button>
                    </div>

                    <div id="ct-events-list" class="ct-events-list"></div>

                    <details class="ct-add-box">
                        <summary>＋ 手动添加当日行程</summary>
                        <div class="ct-add-form">
                            <input id="ct-add-time" type="text" placeholder="时间（如 14:00 / 傍晚）" />
                            <input id="ct-add-title" type="text" placeholder="标题（必填）" />
                            <input id="ct-add-loc" type="text" placeholder="地点（选填）" />
                            <input id="ct-add-sum" type="text" placeholder="备注（选填）" />
                            <button id="ct-add-submit" class="ct-btn ct-btn-primary">添加</button>
                        </div>
                    </details>

                    <div class="ct-theater-section">
                        <div class="ct-theater-header">
                            <span>📖 番外小剧场</span>
                            <div class="ct-theater-actions">
                                <button id="ct-copy-theater-btn" class="ct-btn ct-btn-sm">复制</button>
                                <button id="ct-clear-theater-btn" class="ct-btn ct-btn-sm ct-btn-danger">清空</button>
                            </div>
                        </div>
                        <div id="ct-theater-content" class="ct-theater-content"></div>
                    </div>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    // 事件绑定
    overlay.addEventListener('click', e => {
        if (e.target === overlay) toggleModal(false);
    });
    document.getElementById('ct-close-btn').addEventListener('click', () => toggleModal(false));
    document.getElementById('ct-extract-btn').addEventListener('click', handleExtractFromChat);
    document.getElementById('ct-prev-month').addEventListener('click', () => changeMonth(-1));
    document.getElementById('ct-next-month').addEventListener('click', () => changeMonth(1));
    document.getElementById('ct-gen-theater-btn').addEventListener('click', () => handleGenerateTheater(state.selectedDate));
    document.getElementById('ct-add-submit').addEventListener('click', handleAddManualEvent);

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
        renderDayDetail();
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
                <button id="ct-set-open-btn" class="menu_button">打开日历面板</button>
                <button id="ct-set-reset-btn" class="menu_button">恢复默认提示词</button>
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
    if (!label || !grid) return;

    const data = getChatData();
    label.textContent = `${state.viewYear}年 ${state.viewMonth + 1}月`;

    const firstDay = new Date(state.viewYear, state.viewMonth, 1);
    const daysInMonth = new Date(state.viewYear, state.viewMonth + 1, 0).getDate();
    // 转为周一=0 ... 周日=6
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
    grid.querySelectorAll('.ct-day[data-date]').forEach(btn => {
        btn.addEventListener('click', () => {
            state.selectedDate = btn.dataset.date;
            renderAll();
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
        eventsList.innerHTML = `<div class="ct-empty">这一天还没有安排~ 点击上方“从正文提取行程”或手动添加吧。</div>`;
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
                    <button class="ct-btn ct-btn-icon ct-del-event" data-id="${escapeHtml(ev.id)}" title="删除">✕</button>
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
        theaterContent.innerHTML = `<div class="ct-empty">还没有生成当天的番外小剧场，点击上方“生成当日番外小剧场”试试看！</div>`;
    }
}

// 初始化入口
function init() {
    getSettings();
    buildUI();
    buildSettingsPanel();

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