import { makeId } from './compat.js';
import { clearDiagnostics } from './runtime_diagnostics.js';

const MODULE_KEY = 'STApiSwitcher';
const OLD_STORAGE_KEY = 'karmaflip_state_v4';
const LEGACY_STORAGE_KEYS = [OLD_STORAGE_KEY, 'karmaflip_state_v1'];
const MAX_STORED_LOGS = 50;
const DEFAULT_PERSIST_DELAY = 1200;
let persistenceEnabled = false;
let pendingPersist = false;
let persistTimer = null;
let cachedState = null;
let legacyMigration = null;
let detachedSettings = null;
let enabledPersistDirty = false;
let modePersistDirty = false;
let lightPersistDirty = false;
let pendingState = null;
let persistHooksBound = false;
const runtimeScopes = {};
const LOG_EVENT_NAME = 'STKarmaFlip:logs-updated';
const usageStats = new Map();

export function toInt(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.round(n));
}

function defaultPool() {
    return {
        id: 'pool_default',
        name: '默认组合',
        mode: 'fixed',
        random: { noConsecutive: false },
        entries: [],
    };
}

export function getDefaultState() {
    return {
        version: 6,
        enabled: true,
        activePoolId: 'pool_default',
        pools: [defaultPool()],
        apiPresets: [],
        apiLocks: {},
        theme: {
            bgMain: '#ffffff',
            bgSub: '#fbfdff',
            underline: '#1677ff',
            mode: 'light',
            preset: 'default',
            uiScale: 100,
            fontScale: 100,
        },
        failure: {
            retryCount: 3,
            retryDelaySeconds: 3,
            autoSwitchEnabled: true,
            alertEnabled: false,
            modelAlertEnabled: false,
        },
        shortcuts: {
            modeEnabled: true,
            powerEnabled: true,
            apiEnabled: false,
            floatingAction: 'none',
            floatingSkin: 'emperor-metal',
            floatingPosition: null,
        },
        ui: {
            updateNoticeSeenVersion: '',
            compactApiEntries: false,
            floorTraceEnabled: false,
        },
        runtime: {},
        logs: [],
    };
}

function context() {
    return window.SillyTavern?.getContext?.() || {};
}

function extensionSettings() {
    if (detachedSettings) return detachedSettings;
    const ctx = context();
    return ctx.extensionSettings || window.extension_settings || {};
}

function copyModelOptions(list) {
    return Array.isArray(list) ? list.map(x => String(x)).filter(Boolean) : [];
}

function isPlaceholderApiName(name) {
    return String(name || '').trim().toLowerCase() === 'new api';
}

function isMeaningfulApiEntry(entry) {
    if (!entry) return false;
    return [
        isPlaceholderApiName(entry.name) ? '' : entry.name,
        entry.apiUrl || entry.url,
        entry.key,
        entry.model,
    ].some(value => String(value || '').trim());
}

function normalizeProvider(provider) {
    const value = String(provider || 'open').trim().toLowerCase();
    if (value === 'openai' || value === 'deepseek') return 'open';
    if (value === 'gemini' || value === 'claude') return value;
    return 'open';
}

function normalizeBooleanMap(raw) {
    const result = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
    for (const [rawKey, rawValue] of Object.entries(raw)) {
        const key = String(rawKey || '').trim();
        if (!key || ['__proto__', 'prototype', 'constructor'].includes(key)) continue;
        if (typeof rawValue === 'boolean') result[key] = rawValue;
    }
    return result;
}

function normalizePresetBinding(raw) {
    const presetName = String(raw?.presetName || '').trim();
    if (!presetName) return null;
    return {
        presetName,
        promptStates: normalizeBooleanMap(raw?.promptStates),
        regexStates: normalizeBooleanMap(raw?.regexStates),
    };
}

function normalizeEntry(entry) {
    const e = entry || {};
    return {
        id: String(e.id || makeId('e')),
        presetId: e.presetId ? String(e.presetId) : '',
        enabled: e.enabled !== false,
        name: isPlaceholderApiName(e.name) ? '' : String(e.name || ''),
        apiUrl: String(e.apiUrl || e.url || ''),
        key: String(e.key || ''),
        provider: normalizeProvider(e.provider),
        model: String(e.model || ''),
        fixedRuns: Math.max(1, toInt(e.fixedRuns || 1)),
        weight: toInt(e.weight || 0),
        pityTurns: toInt(e.pityTurns || 0),
        cooldownTurns: toInt(e.cooldownTurns || 0),
        collapsed: !!e.collapsed,
        modelOptions: copyModelOptions(e.modelOptions),
        presetBinding: normalizePresetBinding(e.presetBinding),
    };
}

function normalizePreset(preset) {
    const p = normalizeEntry(preset);
    p.id = String(p.id || makeId('preset'));
    return p;
}

function normalizePool(pool) {
    const p = { ...defaultPool(), ...(pool || {}) };
    p.id = String(p.id || makeId('pool'));
    p.name = String(p.name || '默认组合');
    p.mode = p.mode === 'random' ? 'random' : 'fixed';
    p.random = { noConsecutive: false, ...(p.random || {}) };
    p.entries = Array.isArray(p.entries) ? p.entries.map(normalizeEntry) : [];
    return p;
}

function normalizeApiLocks(raw) {
    const locks = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return locks;
    for (const [rawChatId, rawRef] of Object.entries(raw)) {
        const chatId = String(rawChatId || '').trim();
        const poolId = String(rawRef?.poolId || '').trim();
        const entryId = String(rawRef?.entryId || '').trim();
        if (!chatId || !poolId || !entryId || ['__proto__', 'prototype', 'constructor'].includes(chatId)) continue;
        locks[chatId] = { poolId, entryId };
    }
    return locks;
}

function normalizeFloatingAction(action) {
    const value = String(action || 'none').trim().toLowerCase();
    return ['mode', 'power', 'api', 'panel'].includes(value) ? value : 'none';
}

function normalizeFloatingSkin(skin) {
    const value = String(skin || 'emperor-metal').trim().toLowerCase();
    return ['emperor-metal', 'emperor-primary', 'emperor-cat', 'gemini', 'gpt', 'claude', 'lavender', 'carnation', 'tulip', 'rose', 'jasmine', 'red-spider-lily', 'ash-rose', 'osmanthus', 'blue-plumbago'].includes(value)
        ? value
        : 'emperor-metal';
}

function normalizeFloatingPosition(position) {
    const left = Number(position?.left);
    const top = Number(position?.top);
    if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
    return { left: Math.round(left), top: Math.round(top) };
}

export function normalizeThemeSizes(theme = {}) {
    const percent = (value, min, max) => {
        const number = Number(value);
        return value == null || value === '' || !Number.isFinite(number)
            ? 100 : Math.min(max, Math.max(min, Math.round(number)));
    };
    return {
        uiScale: percent(theme.uiScale, 75, 125),
        fontScale: percent(theme.fontScale, 80, 140),
    };
}

function normalizeTheme(theme) {
    const defaults = getDefaultState().theme;
    const normalized = {
        ...defaults,
        ...(theme || {}),
        ...normalizeThemeSizes(theme || {}),
        mode: theme?.mode === 'dark' ? 'dark' : 'light',
        preset: String(theme?.preset || 'default'),
    };
    delete normalized.blur;
    delete normalized.brush;
    if (normalized.preset === 'default') {
        normalized.bgMain = defaults.bgMain;
        normalized.bgSub = defaults.bgSub;
        normalized.underline = defaults.underline;
    }
    return normalized;
}

function normalizeShortcuts(raw) {
    const { enabled, ...shortcuts } = raw || {};
    return {
        ...getDefaultState().shortcuts,
        ...shortcuts,
        modeEnabled: (shortcuts.modeEnabled ?? enabled) !== false,
        powerEnabled: (shortcuts.powerEnabled ?? enabled) !== false,
        apiEnabled: shortcuts.apiEnabled === true,
        floatingAction: normalizeFloatingAction(shortcuts.floatingAction),
        floatingSkin: normalizeFloatingSkin(shortcuts.floatingSkin),
        floatingPosition: normalizeFloatingPosition(shortcuts.floatingPosition),
    };
}

function findPoolEntry(source, poolId, entryId) {
    const pools = Array.isArray(source?.pools) ? source.pools : [];
    const activePool = pools.find(pool => pool.id === poolId) || pools[0];
    if (!activePool?.entries?.length) return { pool: activePool, entry: null };
    const entry = activePool.entries.find(item => item.id === entryId) || null;
    return { pool: activePool, entry };
}

function findPresetByEntry(source, entry) {
    if (!entry || !Array.isArray(source?.apiPresets)) return null;
    const presetId = String(entry.presetId || '').trim();
    if (presetId) {
        const matched = source.apiPresets.find(item => String(item.id || '').trim() === presetId);
        if (matched) return matched;
    }
    const name = String(entry.name || '').trim();
    if (!name) return null;
    return source.apiPresets.find(item => String(item.name || '').trim() === name) || null;
}

function normalizeState(raw) {
    const s = { ...getDefaultState(), ...(raw || {}) };
    s.version = 6;
    s.pools = Array.isArray(s.pools) && s.pools.length ? s.pools.map(normalizePool) : [defaultPool()];
    s.apiPresets = Array.isArray(s.apiPresets) ? s.apiPresets.map(normalizePreset) : [];
    s.apiLocks = normalizeApiLocks(s.apiLocks);
    if (!s.pools.find(p => p.id === s.activePoolId)) s.activePoolId = s.pools[0].id;
    const activePool = s.pools.find(p => p.id === s.activePoolId) || s.pools[0];
    s.enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : activePool?.enabled !== false;
    s.runtime = {};
    s.theme = normalizeTheme(s.theme);
    s.failure = {
        ...getDefaultState().failure,
        ...(s.failure || {}),
        retryCount: Math.max(1, toInt(s.failure?.retryCount || 3)),
        retryDelaySeconds: toInt(s.failure?.retryDelaySeconds ?? 3),
        alertEnabled: !!s.failure?.alertEnabled,
        modelAlertEnabled: !!s.failure?.modelAlertEnabled,
    };
    s.shortcuts = normalizeShortcuts(s.shortcuts);
    s.ui = {
        ...getDefaultState().ui,
        ...(s.ui || {}),
        updateNoticeSeenVersion: String(s.ui?.updateNoticeSeenVersion || ''),
        compactApiEntries: s.ui?.compactApiEntries === true,
        floorTraceEnabled: s.ui?.floorTraceEnabled === true,
    };
    s.logs = [];
    return s;
}

function findSettingsPoolEntry(poolId, entryId) {
    const targetState = extensionSettings()[MODULE_KEY];
    const hit = findPoolEntry(targetState, poolId, entryId);
    return { state: targetState, ...hit };
}

function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

function hasLegacyStateData(raw) {
    if (!raw || typeof raw !== 'object') return false;
    if (hasOwn(raw, 'logs')) return true;
    if (hasOwn(raw, 'runtime')) return true;
    if (hasOwn(raw?.theme, 'blur') || hasOwn(raw?.theme, 'brush')) return true;
    if (hasOwn(raw?.shortcuts, 'enabled')) return true;
    const hasLegacyProvider = entry => ['openai', 'deepseek'].includes(String(entry?.provider || '').trim().toLowerCase());
    const pools = Array.isArray(raw.pools) ? raw.pools : [];
    if (pools.some(pool =>
        hasOwn(pool, 'enabled') ||
        (Array.isArray(pool?.entries) && pool.entries.some(entry => hasOwn(entry, 'modelOptions') || hasLegacyProvider(entry)))
    )) return true;
    const presets = Array.isArray(raw.apiPresets) ? raw.apiPresets : [];
    if (presets.some(hasLegacyProvider)) return true;
    if (presets.some(preset => hasOwn(preset, 'modelOptions'))) return true;
    return false;
}

function buildPersistedEntry(entry) {
    const normalized = normalizeEntry(entry);
    return {
        id: normalized.id,
        presetId: normalized.presetId,
        enabled: normalized.enabled,
        name: normalized.name,
        apiUrl: normalized.apiUrl,
        key: normalized.key,
        provider: normalized.provider,
        model: normalized.model,
        fixedRuns: normalized.fixedRuns,
        weight: normalized.weight,
        pityTurns: normalized.pityTurns,
        cooldownTurns: normalized.cooldownTurns,
        collapsed: normalized.collapsed,
        presetBinding: normalized.presetBinding,
    };
}

function buildPersistedPreset(preset) {
    const normalized = normalizePreset(preset);
    return {
        id: normalized.id,
        enabled: normalized.enabled,
        name: normalized.name,
        apiUrl: normalized.apiUrl,
        key: normalized.key,
        provider: normalized.provider,
        model: normalized.model,
    };
}

function buildLivePresetFromEntry(entry, presetId) {
    const normalized = normalizeEntry(entry);
    return {
        id: String(presetId || makeId('preset')),
        presetId: '',
        enabled: normalized.enabled,
        name: normalized.name,
        apiUrl: normalized.apiUrl,
        key: normalized.key,
        provider: normalized.provider,
        model: normalized.model,
        modelOptions: copyModelOptions(entry?.modelOptions),
    };
}

function findPresetIndex(presets, entry) {
    const presetId = String(entry?.presetId || '').trim();
    const entryId = String(entry?.id || '').trim();
    const previousName = String(entry?._previousPresetName || '').trim();
    const name = String(entry?.name || '').trim();
    let index = presetId ? presets.findIndex(item => String(item?.id || '').trim() === presetId) : -1;
    if (index < 0 && entryId) index = presets.findIndex(item => String(item?.id || '').trim() === entryId);
    if (index < 0 && previousName) index = presets.findIndex(item => String(item?.name || '').trim() === previousName);
    if (index < 0 && name) index = presets.findIndex(item => String(item?.name || '').trim() === name);
    return index;
}

function syncApiPresetsInPlace(state) {
    if (!Array.isArray(state?.apiPresets)) state.apiPresets = [];
    state.apiPresets = state.apiPresets.filter(isMeaningfulApiEntry);
    for (const pool of state?.pools || []) {
        for (const entry of pool?.entries || []) {
            if (!isMeaningfulApiEntry(entry)) continue;
            const name = isPlaceholderApiName(entry?.name) ? '' : String(entry?.name || '').trim();
            const index = findPresetIndex(state.apiPresets, entry);
            const existing = index >= 0 ? state.apiPresets[index] : null;
            const preset = buildLivePresetFromEntry({ ...entry, name }, existing?.id || entry?.presetId || undefined);
            if (index >= 0) state.apiPresets[index] = preset;
            else state.apiPresets.push(preset);
            entry.presetId = preset.id;
            delete entry._previousPresetName;
        }
    }
}

function createPersistedState(source) {
    const base = source && typeof source === 'object' ? source : getDefaultState();
    syncApiPresetsInPlace(base);
    const pools = Array.isArray(base.pools) && base.pools.length ? base.pools : [defaultPool()];
    const activePoolId = pools.find(pool => pool.id === base.activePoolId)?.id || pools[0].id;
    return {
        version: 6,
        enabled: base.enabled !== false,
        activePoolId,
        pools: pools.map(pool => ({
            id: String(pool?.id || makeId('pool')),
            name: String(pool?.name || '默认组合'),
            mode: pool?.mode === 'random' ? 'random' : 'fixed',
            random: { noConsecutive: !!pool?.random?.noConsecutive },
            entries: Array.isArray(pool?.entries) ? pool.entries.map(buildPersistedEntry) : [],
        })),
        apiPresets: Array.isArray(base.apiPresets) ? base.apiPresets.map(buildPersistedPreset) : [],
        apiLocks: normalizeApiLocks(base.apiLocks),
        theme: normalizeTheme(base.theme),
        failure: {
            ...getDefaultState().failure,
            ...(base.failure || {}),
            retryCount: Math.max(1, toInt(base?.failure?.retryCount || 3)),
            retryDelaySeconds: toInt(base?.failure?.retryDelaySeconds ?? 3),
            autoSwitchEnabled: base?.failure?.autoSwitchEnabled !== false,
            alertEnabled: !!base?.failure?.alertEnabled,
            modelAlertEnabled: !!base?.failure?.modelAlertEnabled,
        },
        shortcuts: normalizeShortcuts(base.shortcuts),
        ui: {
            ...getDefaultState().ui,
            ...(base.ui || {}),
            updateNoticeSeenVersion: String(base?.ui?.updateNoticeSeenVersion || ''),
            compactApiEntries: base?.ui?.compactApiEntries === true,
            floorTraceEnabled: base?.ui?.floorTraceEnabled === true,
        },
    };
}

export function createExportSnapshot(state) {
    const snapshot = createPersistedState(state);
    delete snapshot.apiLocks;
    return snapshot;
}

function readLocalStorage(key) {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function removeLocalStorage(key) {
    try {
        localStorage.removeItem(key);
    } catch {
        // Storage may be unavailable in this host or browser profile.
    }
}

function readLegacyLocalState() {
    const text = readLocalStorage(OLD_STORAGE_KEY);
    if (!text) return null;
    try {
        const state = JSON.parse(text);
        const isEntryList = entries => Array.isArray(entries) && entries.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry));
        if (!Array.isArray(state?.pools) || !state.pools.length || !state.pools.every(pool => isEntryList(pool?.entries))) return null;
        if (state.apiPresets != null && !isEntryList(state.apiPresets)) return null;
        const theme = state.theme;
        if (!theme?.preset && ['bgMain', 'bgSub', 'underline'].some(key => typeof theme?.[key] === 'string')) {
            state.theme = { ...theme, preset: 'custom' };
        }
        return { text, snapshot: createPersistedState(normalizeState(state)) };
    } catch {
        return null;
    }
}

function sameSettings(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every(key => hasOwn(right, key) && sameSettings(left[key], right[key]));
}

export function loadState() {
    if (cachedState) return cachedState;
    const settings = extensionSettings();
    const rawState = settings[MODULE_KEY];
    const current = createPersistedState(normalizeState(rawState));
    const legacy = readLegacyLocalState();
    const migratedFromLocal = legacy && (
        !rawState || (!rawState.pools?.length && sameSettings(current, createPersistedState(getDefaultState())))
    );
    const cleaned = migratedFromLocal ? legacy.snapshot : current;
    if (migratedFromLocal || (legacy && sameSettings(legacy.snapshot, current))) {
        legacyMigration = { text: legacy.text, expected: migratedFromLocal ? null : legacy.snapshot };
    }
    settings[MODULE_KEY] = cleaned;
    cachedState = normalizeState(cleaned);
    if (hasLegacyStateData(rawState) || migratedFromLocal) {
        pendingState = cachedState;
        pendingPersist = true;
    }
    return cachedState;
}

function stopLegacyMigration() {
    const migration = legacyMigration;
    legacyMigration = null;
    migration?.unsubscribe?.();
}

async function confirmLegacyMigration(migration) {
    if (migration !== legacyMigration || !migration.expected || migration.verifying) return;
    const { getRequestHeaders } = context();
    if (typeof getRequestHeaders !== 'function') return;
    const expected = migration.expected;
    migration.verifying = true;
    try {
        // A debounced save is only a request to save. Read back the stored
        // snapshot before removing localStorage's only recoverable copy.
        const response = await fetch('/api/settings/get', { method: 'POST', headers: getRequestHeaders(), cache: 'no-store' });
        if (!response.ok) return;
        const { settings } = await response.json();
        const saved = typeof settings === 'string' ? JSON.parse(settings) : settings;
        if (migration !== legacyMigration || !sameSettings(saved?.extension_settings?.[MODULE_KEY], expected)) return;
        if (readLocalStorage(OLD_STORAGE_KEY) === migration.text) removeLocalStorage(OLD_STORAGE_KEY);
        stopLegacyMigration();
    } catch {
        // Keep the old copy if the host cannot confirm the saved settings.
    } finally {
        migration.verifying = false;
    }
}

function watchLegacyMigration() {
    const migration = legacyMigration;
    if (!migration || migration.unsubscribe) return;
    const { eventSource, event_types: eventTypes } = context();
    const event = eventTypes?.SETTINGS_UPDATED;
    if (event && typeof eventSource?.on === 'function' && typeof eventSource?.removeListener === 'function') {
        const onSaved = () => { void confirmLegacyMigration(migration); };
        eventSource.on(event, onSaved);
        migration.unsubscribe = () => eventSource.removeListener(event, onSaved);
    }
    if (migration.expected) void confirmLegacyMigration(migration);
}

function persistSettings() {
    if (detachedSettings) return;
    const ctx = context();
    if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    else if (typeof window.saveSettingsDebounced === 'function') window.saveSettingsDebounced();
}

function persistSnapshot(source) {
    const snapshot = createPersistedState(source);
    extensionSettings()[MODULE_KEY] = snapshot;
    if (legacyMigration) legacyMigration.expected = JSON.parse(JSON.stringify(snapshot));
    persistSettings();
}

function clearEnabledPersistDirty() {
    enabledPersistDirty = false;
}

function clearModePersistDirty() {
    modePersistDirty = false;
}

function markLightPersistDirty() {
    bindPersistHooks();
    lightPersistDirty = true;
    if (!persistenceEnabled) pendingPersist = true;
}

function clearLightPersistDirty() {
    lightPersistDirty = false;
}

function clearPersistTimer() {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
}

function flushScheduledPersist() {
    if (!pendingState) {
        pendingPersist = false;
        clearPersistTimer();
        return;
    }
    const source = pendingState;
    pendingState = null;
    pendingPersist = false;
    clearPersistTimer();
    if (!persistenceEnabled) {
        pendingState = source;
        pendingPersist = true;
        return;
    }
    persistSnapshot(source);
}

function flushEnabledPersist() {
    if (!enabledPersistDirty) return;
    clearEnabledPersistDirty();
    if (!persistenceEnabled) {
        pendingPersist = true;
        return;
    }
    persistSettings();
}

function flushModePersist() {
    if (!modePersistDirty) return;
    clearModePersistDirty();
    if (!persistenceEnabled) {
        pendingPersist = true;
        return;
    }
    persistSettings();
}

function flushLightPersist() {
    if (!lightPersistDirty) return;
    clearLightPersistDirty();
    if (!persistenceEnabled) {
        pendingPersist = true;
        return;
    }
    persistSettings();
}

function flushPendingPersistence() {
    flushEnabledPersist();
    flushModePersist();
    flushLightPersist();
    flushScheduledPersist();
}

function bindPersistHooks() {
    if (persistHooksBound) return;
    persistHooksBound = true;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushPendingPersistence();
    });
    window.addEventListener('pagehide', () => {
        flushPendingPersistence();
    });
}

function queuePersistDebounced(source, delay = DEFAULT_PERSIST_DELAY) {
    bindPersistHooks();
    pendingState = source;
    pendingPersist = true;
    if (!persistenceEnabled) return;
    const safeDelay = Math.max(0, Number(delay) || 0);
    clearPersistTimer();
    persistTimer = setTimeout(() => {
        flushScheduledPersist();
    }, safeDelay);
}

export function enableStatePersistence() {
    if (detachedSettings) return;
    persistenceEnabled = true;
    bindPersistHooks();
    watchLegacyMigration();
    if (!pendingPersist && !enabledPersistDirty && !modePersistDirty && !lightPersistDirty) return;
    flushPendingPersistence();
}

export function saveState(state, options = {}) {
    const source = state && typeof state === 'object' ? state : loadState();
    cachedState = source;
    if (options.persist === false) return;
    clearEnabledPersistDirty();
    clearModePersistDirty();
    clearLightPersistDirty();
    pendingState = null;
    pendingPersist = false;
    clearPersistTimer();
    if (!persistenceEnabled) {
        pendingState = source;
        pendingPersist = true;
        return;
    }
    persistSnapshot(source);
}

export function saveStateDebounced(state, delay = 400) {
    const source = state && typeof state === 'object' ? state : loadState();
    cachedState = source;
    clearEnabledPersistDirty();
    clearLightPersistDirty();
    queuePersistDebounced(source, delay);
}

export function patchEnabledState(state, enabled) {
    const source = state && typeof state === 'object' ? state : loadState();
    const normalized = enabled !== false;
    source.enabled = normalized;
    cachedState = source;
    const settings = extensionSettings();
    if (settings[MODULE_KEY] !== source) {
        settings[MODULE_KEY] = { ...(settings[MODULE_KEY] || {}), enabled: normalized };
    } else {
        settings[MODULE_KEY].enabled = normalized;
    }
    bindPersistHooks();
    enabledPersistDirty = true;
    if (!persistenceEnabled) pendingPersist = true;
    return source;
}

export function patchPoolMode(state, mode) {
    const source = state && typeof state === 'object' ? state : loadState();
    const normalized = mode === 'random' ? 'random' : 'fixed';
    const pool = getActivePool(source);
    if (!pool) return null;
    pool.mode = normalized;
    cachedState = source;
    const settings = extensionSettings();
    const targetState = settings[MODULE_KEY];
    if (targetState === source) {
        const targetPool = Array.isArray(targetState?.pools)
            ? targetState.pools.find(item => item.id === pool.id)
            : null;
        if (targetPool) targetPool.mode = normalized;
    } else if (targetState && Array.isArray(targetState.pools)) {
        const targetPool = targetState.pools.find(item => item.id === pool.id);
        if (targetPool) targetPool.mode = normalized;
    }
    bindPersistHooks();
    modePersistDirty = true;
    if (!persistenceEnabled) pendingPersist = true;
    return pool;
}

export function patchPoolNoConsecutive(state, enabled) {
    const source = state && typeof state === 'object' ? state : loadState();
    const normalized = !!enabled;
    const pool = getActivePool(source);
    if (!pool) return null;
    pool.random = { ...(pool.random || {}), noConsecutive: normalized };
    cachedState = source;
    const settings = extensionSettings();
    const targetState = settings[MODULE_KEY];
    const syncPool = targetPool => {
        if (!targetPool) return;
        targetPool.random = { ...(targetPool.random || {}), noConsecutive: normalized };
    };
    if (targetState === source) {
        const targetPool = Array.isArray(targetState?.pools)
            ? targetState.pools.find(item => item.id === pool.id)
            : null;
        syncPool(targetPool);
    } else if (targetState && Array.isArray(targetState.pools)) {
        syncPool(targetState.pools.find(item => item.id === pool.id));
    }
    markLightPersistDirty();
    return pool;
}

export function patchActivePoolId(state, poolId) {
    const source = state && typeof state === 'object' ? state : loadState();
    const normalized = String(poolId || '');
    const pool = Array.isArray(source.pools) ? source.pools.find(item => item.id === normalized) : null;
    if (!pool) return null;
    source.activePoolId = normalized;
    cachedState = source;
    const settings = extensionSettings();
    if (settings[MODULE_KEY] !== source) {
        settings[MODULE_KEY] = { ...(settings[MODULE_KEY] || {}), activePoolId: normalized };
    } else {
        settings[MODULE_KEY].activePoolId = normalized;
    }
    markLightPersistDirty();
    return pool;
}

export function patchUpdateNoticeSeenVersion(state, version) {
    const source = state && typeof state === 'object' ? state : loadState();
    const normalized = String(version || '');
    source.ui = { ...(source.ui || {}), updateNoticeSeenVersion: normalized };
    cachedState = source;
    const settings = extensionSettings();
    const targetState = settings[MODULE_KEY];
    const syncUi = target => {
        if (!target) return;
        target.ui = { ...(target.ui || {}), updateNoticeSeenVersion: normalized };
    };
    if (targetState === source) {
        syncUi(targetState);
    } else if (targetState && typeof targetState === 'object') {
        syncUi(targetState);
    } else {
        settings[MODULE_KEY] = { ...(settings[MODULE_KEY] || {}), ui: { updateNoticeSeenVersion: normalized } };
    }
    markLightPersistDirty();
    return source.ui;
}

export function patchEntryEnabledState(state, poolId, entryId, enabled) {
    const source = state && typeof state === 'object' ? state : loadState();
    const normalized = enabled !== false;
    const hit = findPoolEntry(source, poolId, entryId);
    if (!hit.entry) return null;
    hit.entry.enabled = normalized;
    const preset = findPresetByEntry(source, hit.entry);
    if (preset) preset.enabled = normalized;
    cachedState = source;
    const settingsHit = findSettingsPoolEntry(poolId, entryId);
    if (settingsHit.entry) settingsHit.entry.enabled = normalized;
    const settingsPreset = findPresetByEntry(settingsHit.state, hit.entry);
    if (settingsPreset) settingsPreset.enabled = normalized;
    markLightPersistDirty();
    return hit.entry;
}

export function patchEntryCollapsedState(state, poolId, entryId, collapsed) {
    const source = state && typeof state === 'object' ? state : loadState();
    const normalized = !!collapsed;
    const hit = findPoolEntry(source, poolId, entryId);
    if (!hit.entry) return null;
    hit.entry.collapsed = normalized;
    cachedState = source;
    const settingsHit = findSettingsPoolEntry(poolId, entryId);
    if (settingsHit.entry) settingsHit.entry.collapsed = normalized;
    markLightPersistDirty();
    return hit.entry;
}

export function getActivePool(state) {
    return state.pools.find(p => p.id === state.activePoolId) || state.pools[0];
}

function usageStatKey(apiName, apiUrl, model) {
    return `${String(apiName || '').trim()}||${String(apiUrl || '').trim()}||${String(model || '').trim()}`;
}

function updateUsageStats(log) {
    const event = String(log?.event || '');
    const isResult = (event === 'request' || event === 'request-error') && typeof log.success === 'boolean';
    if (event !== 'pick' && !isResult) return;
    const apiName = String(log?.apiName || '').trim() || '未命名';
    const apiUrl = String(log?.apiUrl || '').trim();
    const model = String(log?.model || '').trim() || '未填模型';
    const key = usageStatKey(apiName, apiUrl, model);
    const previous = usageStats.get(key);
    usageStats.set(key, {
        apiName,
        apiUrl,
        model,
        count: (previous?.count || 0) + (event === 'pick' ? 1 : 0),
        successCount: (previous?.successCount || 0) + (isResult && log.success ? 1 : 0),
        failureCount: (previous?.failureCount || 0) + (isResult && !log.success ? 1 : 0),
        lastTime: String(log?.time || new Date().toISOString()),
    });
}

export function getUsageStats() {
    return [...usageStats.values()].sort((a, b) => {
        if ((b.count || 0) !== (a.count || 0)) return (b.count || 0) - (a.count || 0);
        return String(b.lastTime || '').localeCompare(String(a.lastTime || ''));
    });
}

export function clearLogs(state) {
    clearDiagnostics();
    if (state && typeof state === 'object') state.logs = [];
    usageStats.clear();
    window.dispatchEvent?.(new CustomEvent(LOG_EVENT_NAME));
}

export function resetAllPluginData(state) {
    clearDiagnostics();
    const target = state && typeof state === 'object' ? state : loadState();
    const defaults = normalizeState(getDefaultState());
    for (const key of Object.keys(target)) delete target[key];
    Object.assign(target, defaults);
    for (const key of Object.keys(runtimeScopes)) delete runtimeScopes[key];
    usageStats.clear();
    clearOldStorage();
    cachedState = target;
    clearPendingPersistence();
    window.dispatchEvent?.(new CustomEvent(LOG_EVENT_NAME));
    return target;
}

function clearPendingPersistence() {
    pendingState = null;
    pendingPersist = false;
    enabledPersistDirty = false;
    modePersistDirty = false;
    lightPersistDirty = false;
    clearPersistTimer();
}

function clearOldStorage() {
    stopLegacyMigration();
    for (const key of LEGACY_STORAGE_KEYS) removeLocalStorage(key);
}

export function removePluginData() {
    if (detachedSettings) return;
    const settings = extensionSettings();
    detachedSettings = {};
    persistenceEnabled = false;
    clearPendingPersistence();
    clearOldStorage();
    delete settings[MODULE_KEY];
    cachedState ??= getDefaultState();
    cachedState.enabled = false;
    clearDiagnostics();
    for (const key of Object.keys(runtimeScopes)) delete runtimeScopes[key];
    usageStats.clear();
}

export function getRuntimeScope(state) {
    const chatId = context()?.chatId || 'global';
    const key = `chat:${chatId}`;
    if (!runtimeScopes[key]) {
        runtimeScopes[key] = {
            turn: 0,
            cooldowns: {},
            cooldownElapsed: {},
            failures: {},
            disabledByFailure: {},
            missStreaks: {},
            fixedCursor: 0,
            lastPick: null,
            pendingApiOverride: null,
            floorApiBinding: null,
        };
    }
    const scope = runtimeScopes[key];
    if (!scope.cooldowns) scope.cooldowns = {};
    if (!scope.cooldownElapsed) scope.cooldownElapsed = {};
    if (!scope.failures) scope.failures = {};
    if (!scope.disabledByFailure) scope.disabledByFailure = {};
    if (!scope.missStreaks) scope.missStreaks = {};
    if (typeof scope.fixedCursor !== 'number') scope.fixedCursor = 0;
    return scope;
}

function apiOverrideRef(poolId, entryId, messageId) {
    const ref = {
        poolId: String(poolId || ''),
        entryId: String(entryId || ''),
    };
    if (Number.isInteger(Number(messageId))) ref.messageId = Number(messageId);
    return ref;
}

function currentChatId() {
    return String(context()?.chatId ?? '').trim();
}

export function getApiOverrideState(state) {
    const runtime = getRuntimeScope(state);
    const chatId = currentChatId();
    return {
        lock: chatId ? state?.apiLocks?.[chatId] || null : null,
        pending: runtime.pendingApiOverride || null,
        floorBinding: runtime.floorApiBinding || null,
    };
}

export function setApiLock(state, poolId, entryId) {
    const chatId = currentChatId();
    if (!chatId) return null;
    if (!state.apiLocks || typeof state.apiLocks !== 'object') state.apiLocks = {};
    const lock = apiOverrideRef(poolId, entryId);
    state.apiLocks[chatId] = lock;
    const runtime = getRuntimeScope(state);
    runtime.pendingApiOverride = null;
    runtime.floorApiBinding = null;
    return lock;
}

export function clearApiLock(state) {
    const chatId = currentChatId();
    if (!chatId || !state?.apiLocks?.[chatId]) return false;
    delete state.apiLocks[chatId];
    return true;
}

export function setPendingApiOverride(state, poolId, entryId) {
    const runtime = getRuntimeScope(state);
    runtime.pendingApiOverride = apiOverrideRef(poolId, entryId);
    return runtime.pendingApiOverride;
}

export function bindApiOverrideToFloor(state, poolId, entryId, messageId, runtime = getRuntimeScope(state)) {
    runtime.pendingApiOverride = null;
    runtime.floorApiBinding = apiOverrideRef(poolId, entryId, messageId);
    return runtime.floorApiBinding;
}

export function clearPendingApiOverride(state) {
    const runtime = getRuntimeScope(state);
    runtime.pendingApiOverride = null;
}

export function clearFloorApiBinding(state) {
    const runtime = getRuntimeScope(state);
    runtime.floorApiBinding = null;
}

export function clearApiOverride(state) {
    const runtime = getRuntimeScope(state);
    runtime.pendingApiOverride = null;
    runtime.floorApiBinding = null;
    clearApiLock(state);
}

export function pushLog(state, entry) {
    if (!Array.isArray(state.logs)) state.logs = [];
    const log = { time: new Date().toISOString(), ...entry };
    state.logs.unshift(log);
    if (state.logs.length > MAX_STORED_LOGS) state.logs = state.logs.slice(0, MAX_STORED_LOGS);
    updateUsageStats(log);
    window.dispatchEvent?.(new CustomEvent(LOG_EVENT_NAME));
}

