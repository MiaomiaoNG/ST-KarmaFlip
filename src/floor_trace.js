// No chat mutations. SillyTavern restores these timestamps from swipe_info
// when the active alternative changes, even if its index has changed.
const accountKey = 'ST-KarmaFlip.floorTrace';
let queue = Promise.resolve();
let pending = null;
let popup = null;
let revision = 0;
let listener;
const defaults = { primary: '#1677ff', secondary: '#ffffff', onSecondary: '#202938' };
let colors = defaults;

export function setFloorTraceTheme(palette) {
    colors = [palette?.primary, palette?.secondary, palette?.onSecondary].every(value => /^#[\da-f]{6}$/i.test(value))
        ? palette : defaults;
}

function chatKey(ctx) {
    const id = ctx.chatId ?? ctx.getCurrentChatId?.();
    if (id == null || id === '') return null;
    const avatar = ctx.groupId ? null : ctx.characters?.[ctx.characterId]?.avatar;
    return JSON.stringify([ctx.groupId ?? null, avatar ?? null, id]);
}

function messageKey(chat, message) {
    if (!chat || !message || message.is_user || message.is_system || !message.send_date || !message.gen_finished) return null;
    return JSON.stringify([chat, message.send_date, message.gen_finished]);
}

function databaseName(ctx, create) {
    const account = ctx.accountStorage;
    if (!account) return accountKey;
    let id = account.getItem(accountKey);
    if (!id && create) {
        id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        account.setItem(accountKey, id);
    }
    return id ? accountKey + '.' + id : null;
}

// Serialize against reset and immediate follow-up continuations. No database
// connection, cursor or history cache is kept open between operations.
function enqueue(task) {
    const result = queue.then(task);
    queue = result.catch(error => console.warn('[KarmaFlip] 楼层溯源存储不可用', error));
    return result;
}

function access(name, key, model, previous) {
    return new Promise((resolve, reject) => {
        const open = indexedDB.open(name, 1);
        open.onupgradeneeded = () => open.result.createObjectStore('models');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            try {
                const tx = db.transaction('models', model ? 'readwrite' : 'readonly');
                const store = tx.objectStore('models');
                const read = model && !previous ? null : store.get(previous || key);
                if (!read) store.put([model], key);
                else if (model) read.onsuccess = () => {
                    const models = Array.isArray(read.result) ? read.result : [];
                    if (models.at(-1) !== model) models.push(model);
                    store.put(models, key);
                };
                tx.oncomplete = () => resolve(read?.result);
                tx.onabort = () => reject(tx.error);
            } catch (error) {
                reject(error);
            } finally {
                db.close();
            }
        };
    });
}

export function clearFloorTraces(ctx) {
    resetTraceRequest();
    return enqueue(async () => {
        const name = databaseName(ctx, false);
        if (!name) return;
        if (!globalThis.indexedDB) {
            if (ctx.accountStorage) throw new Error('无法访问楼层记录');
            return;
        }
        await new Promise((resolve, reject) => {
            const request = indexedDB.deleteDatabase(name);
            request.onsuccess = resolve;
            request.onerror = () => reject(request.error);
            request.onblocked = () => reject(new Error('楼层记录仍被其他窗口使用'));
        });
        ctx.accountStorage?.removeItem(accountKey);
    });
}

export function resetTraceRequest() {
    pending = null;
    hideFloorTrace();
}

export function beginFloorTrace(ctx, type) {
    pending = null;
    const chat = chatKey(ctx);
    if (!chat || !Array.isArray(ctx.chat)) return null;
    const last = ctx.chat.at(-1);
    const continuation = ['continue', 'append', 'appendFinal'].includes(type);
    pending = {
        chat, type, last: continuation || type === 'swipe' ? last : null, length: ctx.chat.length, continuation,
        previous: continuation ? messageKey(chat, last) : null,
        processor: ctx.streamingProcessor,
    };
    return pending;
}

export function acceptFloorTrace(trace, model) {
    if (trace && trace === pending) trace.model = String(model || '').trim();
}

export function receiveFloorTrace(ctx, id, type) {
    const trace = pending;
    if (!trace?.model || trace.chat !== chatKey(ctx) || !Number.isInteger(id)) return;
    const message = ctx.chat?.[id];
    const key = messageKey(trace.chat, message);
    if (!key || typeof message.mes !== 'string' || !message.mes.trim() || message.mes === '...' || key === trace.previous) return;
    if (trace.processor && Number.isInteger(trace.processor.messageId) && trace.processor.messageId !== id) return;
    if (trace.continuation || trace.type === 'swipe') {
        if (message !== trace.last) return;
        if (trace.continuation ? !['append', 'appendFinal', 'continue'].includes(type) : type !== 'swipe') return;
    } else {
        if (id !== trace.length || !['normal', 'regenerate', undefined].includes(type)) return;
    }
    pending = null;
    enqueue(() => access(databaseName(ctx, true), key, trace.model, trace.previous));
}

export function hideFloorTrace() {
    revision++;
    popup?.remove();
    popup = null;
    window.removeEventListener('scroll', hideFloorTrace, true);
    window.removeEventListener('resize', hideFloorTrace);
    window.visualViewport?.removeEventListener('resize', hideFloorTrace);
    window.visualViewport?.removeEventListener('scroll', hideFloorTrace);
}

// Theme grids and generated prefixes can make the wrapper much wider than #123.
function numberRect(anchor) {
    const range = document.createRange();
    range.selectNodeContents(anchor);
    const rect = range.getBoundingClientRect();
    return rect.width && rect.height ? rect : anchor.getBoundingClientRect();
}

function clickedNumber(event) {
    const direct = event.target.closest?.('#chat .mes[mesid] .mesIDDisplay');
    if (direct) return direct;
    // Some themes put a decorative layer over the number. Only hit-test the
    // clicked message, never other rows or interactive controls.
    if (!event.detail || event.target.closest?.('.mes_text,button,a,input,textarea,select,[contenteditable=true]')) return null;
    const anchor = event.target.closest?.('#chat .mes[mesid]')?.querySelector('.mesAvatarWrapper .mesIDDisplay');
    if (!anchor) return null;
    const rect = numberRect(anchor);
    return rect.width && event.clientX >= rect.left && event.clientX <= rect.right &&
        event.clientY >= rect.top && event.clientY <= rect.bottom ? anchor : null;
}

function show(anchor, models, point) {
    const rect = numberRect(anchor);
    const view = window.visualViewport;
    const left = (view?.offsetLeft ?? 0) + 10;
    const top = (view?.offsetTop ?? 0) + 10;
    const right = left + (view?.width || innerWidth) - 20;
    const bottom = top + (view?.height || innerHeight) - 20;
    const visible = rect.width && rect.height;
    if (!visible && !point) return;
    const x = visible ? rect.left + rect.width / 2 : point.x;
    const above = (visible ? rect.top : point.y) - 11;
    const below = (visible ? rect.bottom : point.y) + 11;
    if (x < left - 10 || x > right + 10 || below < top || above > bottom) return;
    const space = Math.max(above - top, bottom - below);
    if (space < 36 || right - left < 48) return;
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const label = document.createElement('div');
    label.textContent = models.join(' → ');
    const { primary, secondary, onSecondary } = colors;
    label.style.cssText = `font:500 13px/1.5 system-ui;color:${onSecondary};background:${secondary};border:1px solid ${primary};border-radius:12px;padding:7px 11px;box-sizing:border-box;max-height:${space}px;overflow:auto;overflow-wrap:anywhere;box-shadow:0 3px 14px #0003`;
    const tail = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    root.append(label);
    host.style.cssText = `all:initial!important;position:fixed!important;display:block!important;z-index:2147483646!important;pointer-events:none!important;width:max-content!important;max-width:${Math.min(360, right - left)}px!important;visibility:hidden!important;left:0!important;top:0!important`;
    host.setAttribute('role', 'status');
    if (typeof host.showPopover === 'function') host.popover = 'manual';
    document.body.append(host);
    if (host.popover) host.showPopover();
    const { width, height } = host.getBoundingClientRect();
    const up = above - top >= height;
    const start = Math.max(left, Math.min(right - width, x - width / 2));
    const tip = x - start;
    const base = Math.max(17, Math.min(width - 17, tip));
    // An open polyline fills the join over the border without stroking its base.
    tail.style.cssText = `position:absolute;left:-10px;width:calc(100% + 20px);height:11px;${up ? 'top' : 'bottom'}:calc(100% - 1.5px);transform:scaleY(${up ? 1 : -1})`;
    const arrow = document.createElementNS(tail.namespaceURI, 'polyline');
    arrow.setAttribute('points', `${base + 2},0 ${tip + 10},10 ${base + 18},0`);
    arrow.setAttribute('stroke', primary);
    arrow.setAttribute('stroke-linejoin', 'round');
    arrow.setAttribute('fill', secondary);
    tail.append(arrow);
    root.append(tail);
    if (label.scrollHeight > label.clientHeight) label.style.pointerEvents = 'auto';
    host.style.setProperty('left', start + 'px', 'important');
    host.style.setProperty('top', (up ? above - height : below) + 'px', 'important');
    host.style.setProperty('visibility', 'visible', 'important');
    popup = host;
    popup.anchor = anchor;
    window.addEventListener('scroll', hideFloorTrace, { capture: true, passive: true });
    window.addEventListener('resize', hideFloorTrace);
    view?.addEventListener('resize', hideFloorTrace);
    view?.addEventListener('scroll', hideFloorTrace, { passive: true });
}

export function bindFloorTrace(getContext, enabled) {
    if (listener) document.removeEventListener('click', listener, true);
    resetTraceRequest();
    listener = null;
    if (!enabled) return;
    listener = event => {
        const anchor = clickedNumber(event);
        const same = anchor && popup?.anchor === anchor;
        if (popup) hideFloorTrace();
        else revision++;
        if (same || !anchor || document.body.classList.contains('no-mesIDDisplay')) return;
        const ctx = getContext();
        if (ctx.powerUserSettings?.mesIDDisplay_enabled === false) return;
        const id = Number(anchor.closest('.mes').getAttribute('mesid'));
        const key = messageKey(chatKey(ctx), ctx.chat?.[id]);
        if (!key) return;
        const ticket = revision;
        const point = event.detail ? { x: event.clientX, y: event.clientY } : null;
        enqueue(async () => {
            const name = databaseName(ctx, false);
            if (!name || ticket !== revision) return;
            const models = await access(name, key);
            const current = getContext();
            if (ticket !== revision || !models?.length || !anchor.isConnected ||
                key !== messageKey(chatKey(current), current.chat?.[id])) return;
            show(anchor, models, point);
        });
    };
    document.addEventListener('click', listener, true);
}
