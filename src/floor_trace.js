// No chat mutations. SillyTavern restores these timestamps from swipe_info
// when the active alternative changes, even if its index has changed.
const accountKey = 'ST-KarmaFlip.floorTrace';
let queue = Promise.resolve();
let pending = null;
let popup = null;
let revision = 0;
let listener;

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
}

function show(anchor, models) {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const label = document.createElement('div');
    label.textContent = models.join(' → ');
    label.style.cssText = 'font:500 13px/1.5 system-ui;color:white;background:#252934f5;border:1px solid #ffffff38;border-radius:10px;padding:7px 11px;box-shadow:0 3px 15px #0003;overflow-wrap:anywhere';
    root.append(label);
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;pointer-events:none;width:max-content;max-width:min(360px, calc(100vw - 16px));left:0;top:0';
    host.setAttribute('role', 'status');
    document.body.append(host);
    const rect = anchor.getBoundingClientRect();
    const { width, height } = host.getBoundingClientRect();
    host.style.left = Math.max(8, Math.min(innerWidth - width - 8, rect.left + (rect.width - width) / 2)) + 'px';
    host.style.top = Math.max(8, rect.top >= height + 16 ? rect.top - height - 8 : Math.min(rect.bottom + 8, innerHeight - height - 8)) + 'px';
    popup = host;
    popup.anchor = anchor;
    window.addEventListener('scroll', hideFloorTrace, { capture: true, passive: true });
    window.addEventListener('resize', hideFloorTrace);
}

export function bindFloorTrace(getContext, enabled) {
    if (listener) document.removeEventListener('click', listener, true);
    resetTraceRequest();
    listener = null;
    if (!enabled) return;
    listener = event => {
        const anchor = event.target.closest?.('#chat .mes[mesid] .mesIDDisplay');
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
        enqueue(async () => {
            const name = databaseName(ctx, false);
            if (!name || ticket !== revision) return;
            const models = await access(name, key);
            const current = getContext();
            if (ticket !== revision || !models?.length || !anchor.isConnected ||
                key !== messageKey(chatKey(current), current.chat?.[id])) return;
            show(anchor, models);
        });
    };
    document.addEventListener('click', listener, true);
}
