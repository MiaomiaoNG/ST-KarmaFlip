import { bindApiOverrideToFloor, clearFloorApiBinding, clearPendingApiOverride, getActivePool, getApiOverrideState, getRuntimeScope, loadState, pushLog, toInt } from './plugin_state_store.js';
import { disableMemberByFailure, markRequestFailure, markRequestSuccess, pickMember, snapshotPickState } from './router.js';
import { makeId } from './compat.js';
import { beginFloorTrace, acceptFloorTrace, receiveFloorTrace, resetTraceRequest, hideFloorTrace } from './floor_trace.js';
import { recordPluginError } from './runtime_diagnostics.js';
import { beginTauriRequest, clearTauriRequestObservations } from './tauri_request_observer.js';

let chatSettingsBound = false;
let fetchRetryBound = false;
let generationLifecycleBound = false;
let boundEventSource = null;
let rebindQueued = false;
const runtimeEventBindings = [];
let bindRetryTimer = null;
let originalFetch = null;
let retryFetchWrapper = null;
const preparedSelections = new Map();
let activePresetTransaction = null;
let nativePresetModulesPromise = null;
let activeStreamingSource = null;
let activeJsonSource = null;
let preparationSequence = 0;
const pendingRequests = new Map();
export function clearRuntimeHookState() {
    preparationSequence++;
    clearTauriRequestObservations();
    activeJsonSource?.finish();
    restoreStreamingSource();
    pendingRequests.clear();
    discardAllPreparedSelections('runtime-clear');
}

const TEXT_GENERATION_TYPES = new Set(['normal', 'swipe', 'continue', 'append', 'regenerate']);
const TRACE_FIELD = 'karmaflip_trace_id';
const FETCH_WRAPPER_MARK = Symbol.for('ST-KarmaFlip.fetch-wrapper');
const PENDING_TTL = 30000;
const PRESET_TRANSACTION_TTL = 120000;
const TT_STREAM_EVIDENCE_MS = 250;
const TT_SSE_PROBE_LIMIT = 128 * 1024;
// A negative match rules out the supported error fields. Escaped keys and
// ambiguous candidates still go through the original JSON validation.
const JSON_ERROR_CANDIDATE = /"(?:error|quota_error|success|ok|result)"\s*:|"message"\s*:\s*"|\\u/;
const PERF_WARN_MS = {
    chatSettings: 12,
    mvuScan: 8,
    pickMember: 6,
    traceRead: 4,
    responseCheck: 20,
};
const MVU_STRONG_PROMPT_PATTERNS = [
    /<additional_information\b/i,
    /<past_observe\b/i,
    /<must>\s*指令/i,
    /<macro\b/i,
];

function normalizeBaseUrl(apiUrl) {
    return String(apiUrl || '').trim().replace(/\/+$/, '');
}

function providerBaseUrl(apiUrl, provider) {
    const baseUrl = normalizeBaseUrl(apiUrl);
    if (String(provider || '').trim().toLowerCase() === 'gemini') {
        return baseUrl.replace(/\/v1(?:beta)?$/i, '');
    }
    return baseUrl;
}

function providerSource(provider) {
    const value = String(provider || 'open').trim().toLowerCase();
    if (value === 'gemini') return 'makersuite';
    if (value === 'claude') return 'claude';
    return 'openai';
}

function providerParsingSource(provider, batch = false) {
    const source = providerSource(provider);
    // TT snapshots its parser before fetch. TN batch uses its own stream format.
    return source === 'openai' && !batch && !isTauriTavernHost() ? 'custom' : source;
}

function nowMs() {
    if (typeof performance?.now === 'function') return performance.now();
    return Date.now();
}

function warnSlowPath(label, startedAt, threshold) {
    const elapsed = nowMs() - startedAt;
    if (elapsed < threshold) return;
    console.warn(`[KarmaFlip] slow path: ${label} ${elapsed.toFixed(1)}ms`);
}

function retryDebug(stage, detail = {}) {
    console.debug('[KarmaFlip] retry-debug:', stage, detail);
}

function context() {
    return window.SillyTavern?.getContext?.() || {};
}

function cloneData(value) {
    if (value == null) return value;
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall through for older/custom SillyTavern data objects.
        }
    }
    return JSON.parse(JSON.stringify(value));
}

function booleanRecord(raw) {
    const result = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
    for (const [key, value] of Object.entries(raw)) {
        if (String(key || '').trim() && typeof value === 'boolean') result[String(key)] = value;
    }
    return result;
}

function normalizedPresetBinding(member) {
    const presetName = String(member?.presetBinding?.presetName || '').trim();
    if (!presetName) return null;
    return {
        presetName,
        promptStates: booleanRecord(member.presetBinding?.promptStates),
        regexStates: booleanRecord(member.presetBinding?.regexStates),
    };
}

function presetBindingSignature(member) {
    const binding = normalizedPresetBinding(member);
    if (!binding) return '';
    const sorted = record => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
    return JSON.stringify({
        presetName: binding.presetName,
        promptStates: sorted(binding.promptStates),
        regexStates: sorted(binding.regexStates),
    });
}

function matchingBinding(a, b) {
    return presetBindingSignature(a) === presetBindingSignature(b);
}

function matchingRetryMember(candidate, initialMember) {
    if (!matchingBinding(candidate, initialMember)) return false;
    // TT snapshots the parser context before fetch. Retrying inside fetch cannot
    // update that snapshot, so keep its source/model for this generation only.
    return !isTauriTavernHost() || (
        providerSource(candidate.provider) === providerSource(initialMember.provider)
        && candidate.model === initialMember.model
    );
}

function snapshotProperties(target, keys) {
    const snapshot = new Map();
    if (!target || typeof target !== 'object') return snapshot;
    for (const key of keys) {
        if (!key || snapshot.has(key)) continue;
        snapshot.set(key, {
            existed: Object.prototype.hasOwnProperty.call(target, key),
            value: target[key],
        });
    }
    return snapshot;
}

function restoreProperties(target, snapshot) {
    if (!target || typeof target !== 'object' || !(snapshot instanceof Map)) return;
    for (const [key, item] of snapshot) {
        if (item?.existed) target[key] = item.value;
        else delete target[key];
        if (item?.existed ? !Object.is(target[key], item.value) : Object.prototype.hasOwnProperty.call(target, key)) {
            recordPluginError('restore-mismatch');
        }
    }
}

function findPromptOrder(settings) {
    const lists = Array.isArray(settings?.prompt_order) ? settings.prompt_order : [];
    return lists.find(item => String(item?.character_id) === '100001')?.order
        || lists.find(item => Array.isArray(item?.order))?.order
        || [];
}

function applyScriptStates(scripts, states, scope, snapshot) {
    if (!Array.isArray(scripts) || !Object.keys(states).some(key => key.startsWith(`${scope}:`))) return;
    for (const script of scripts) {
        const key = `${scope}:${String(script?.id || '')}`;
        if (!script || !Object.prototype.hasOwnProperty.call(states, key)) continue;
        const disabled = states[key] !== true;
        if (script.disabled === disabled) continue;
        if (!snapshot.has(script)) snapshot.set(script, snapshotProperties(script, ['disabled']));
        script.disabled = disabled;
    }
}

async function nativePresetModules() {
    if (!nativePresetModulesPromise) {
        nativePresetModulesPromise = Promise.all([
            import('/scripts/preset-manager.js'),
            import('/scripts/openai.js'),
        ]).then(([presetModule, openaiModule]) => ({
            manager: presetModule.getPresetManager?.('openai') || presetModule.getPresetManager?.(),
            oaiSettings: openaiModule.oai_settings,
            settingsToUpdate: openaiModule.settingsToUpdate,
        }));
    }
    return nativePresetModulesPromise;
}

// Native saveSettings serializes oai_settings directly, even during streaming.
// Expose the parser to live reads only. Any explicit write (even the same
// value) gives the setting back to the host without losing abort tracking.
function needsThoughtOverride(settings, pending) {
    return typeof pending.includeThoughts === 'boolean' && settings.show_thoughts === pending.previousThoughts &&
        settings.show_thoughts !== pending.includeThoughts;
}

function lendNativeSource(lease) {
    const { settings, source, pending } = lease;
    if (!Object.isExtensible(settings) || 'toJSON' in settings) return;
    const originals = {};
    const releases = [];
    const serialize = () => ({ ...settings, ...originals });
    lease.release = () => {
        for (const release of releases) release();
        if (settings.toJSON === serialize) delete settings.toJSON;
    };
    function lend(key, value) {
        const original = Object.getOwnPropertyDescriptor(settings, key);
        if (!original?.configurable || !original.writable || original.value === value) return;
        const read = () => value;
        function release(next) {
            delete originals[key];
            if (Object.getOwnPropertyDescriptor(settings, key)?.get === read) {
                Object.defineProperty(settings, key, { ...original, value: next });
            }
            if (!Object.keys(originals).length && settings.toJSON === serialize) delete settings.toJSON;
        }
        originals[key] = original.value;
        releases.push(() => release(original.value));
        Object.defineProperty(settings, key, { configurable: true, enumerable: original.enumerable, get: read, set: release });
    }
    lend('chat_completion_source', source);
    if (needsThoughtOverride(settings, pending)) lend('show_thoughts', pending.includeThoughts);
    if (releases.length) Object.defineProperty(settings, 'toJSON', { configurable: true, writable: true, value: serialize });
}

// 1.19.1 extracts fields in the promise chain following response.json().
// Wait for the body first, then lend only the source until the next task.
function prepareJsonParsing(response, pending, member, signal) {
    if (pending.stream || isTauriTavernHost() || !Object.isExtensible(response)) return;
    const settings = context().chatCompletionSettings;
    let source = providerParsingSource(member.provider);
    if (!settings || typeof response.json !== 'function') return;
    // OpenRouter already reads both fields and also handles images and signatures.
    if (source === 'custom' && pending.connectionSource === 'openrouter') source = 'openrouter';
    if (source === pending.connectionSource && !needsThoughtOverride(settings, pending)) return;
    const read = response.json;
    const descriptor = Object.getOwnPropertyDescriptor(response, 'json');
    if (descriptor && !descriptor.configurable) return;
    async function readJson(...args) {
        if (response.json === readJson) {
            if (descriptor) Object.defineProperty(response, 'json', descriptor);
            else delete response.json;
        }
        const data = await read.apply(this, args);
        if (signal?.aborted || pending.sequence !== preparationSequence || activePresetTransaction ||
            activeStreamingSource || activeJsonSource || context().chatCompletionSettings !== settings ||
            settings.chat_completion_source !== pending.connectionSource) return data;
        const lease = { settings, source, pending, finish };
        function finish() {
            if (activeJsonSource !== lease) return;
            activeJsonSource = null;
            clearTimeout(lease.timer);
            signal?.removeEventListener('abort', finish);
            lease.release?.();
        }
        activeJsonSource = lease;
        try {
            lendNativeSource(lease);
            lease.timer = setTimeout(finish, 0);
            signal?.addEventListener('abort', finish, { once: true });
        } catch (error) {
            finish();
            recordPluginError('restore', error);
        }
        return data;
    }
    Object.defineProperty(response, 'json', { configurable: true, writable: true, value: readJson });
}

// The native stream parser reads oai_settings on every chunk, after READY.
// Keep only its source alive; presets, regexes, URL and Key still restore at READY.
function restoreStreamingSource(expectedId = null) {
    const lease = activeStreamingSource;
    if (!lease || (expectedId !== null && lease.id !== expectedId)) return;
    activeStreamingSource = null;
    lease.signal?.removeEventListener('abort', lease.onAbort);
    // Do not overwrite a connection change made while the stream was running.
    try {
        if (lease.native) lease.release?.();
        else if (lease.settings.chat_completion_source === lease.source && lease.source !== lease.previousSource) {
            lease.settings.chat_completion_source = lease.previousSource;
            if (lease.settings.chat_completion_source !== lease.previousSource) recordPluginError('restore-mismatch');
        }
    } catch (error) {
        recordPluginError('restore', error);
        throw error;
    }
}

function finishStreamingSource() {
    const lease = activeStreamingSource;
    if (!lease) return;
    // Unscoped lifecycle events from background generations must not end an
    // unrelated foreground stream. Its own AbortSignal remains authoritative.
    if (lease.processor && !lease.processor.isFinished && !lease.processor.isStopped && !lease.signal?.aborted) return;
    if (lease.processor?.isStopped || lease.signal?.aborted) logCancellation(lease.pending, lease.member);
    if (lease.processor?.isFinished || lease.processor?.isStopped) lease.observation?.dispose();
    restoreStreamingSource(lease.id);
}

async function retainStreamingSource(pending, member, signal, observation) {
    if (!pending.stream) return;
    const { oaiSettings } = await nativePresetModules();
    if (!oaiSettings || signal?.aborted || pending.sequence !== preparationSequence) return;
    const native = !pending.batch && !isTauriTavernHost();
    const processor = context().streamingProcessor;
    if ((pending.processor || native) && processor !== pending.processor) return;
    if (pending.processor?.isFinished || pending.processor?.isStopped) return;
    restoreStreamingSource();
    const source = providerParsingSource(member.provider, pending.batch);
    const lease = {
        id: pending.id,
        native,
        pending,
        member,
        settings: oaiSettings,
        previousSource: oaiSettings.chat_completion_source,
        source,
        processor: pending.processor,
        signal,
        observation,
        onAbort: () => {
            logCancellation(pending, member);
            restoreStreamingSource(pending.id);
        },
    };
    activeStreamingSource = lease;
    try {
        const changedDuringFetch = native && pending.connectionSource !== undefined && pending.connectionSource !== lease.previousSource;
        if (!changedDuringFetch && (source !== lease.previousSource || (native && needsThoughtOverride(oaiSettings, pending)))) {
            if (native) lendNativeSource(lease);
            else oaiSettings.chat_completion_source = source;
            if (oaiSettings.chat_completion_source !== source) recordPluginError('stream-mismatch');
        }
    } catch (error) {
        restoreStreamingSource(pending.id);
        recordPluginError('stream', error);
        throw error;
    }
    signal?.addEventListener('abort', lease.onAbort, { once: true });
}

function restorePresetTransaction(expectedToken = null) {
    const transaction = activePresetTransaction;
    if (expectedToken !== null && transaction?.token !== expectedToken) return false;
    activePresetTransaction = null;
    if (!transaction) return false;
    if (transaction.timeoutId) clearTimeout(transaction.timeoutId);
    try {
        restoreProperties(transaction.oaiSettings, transaction.settingsSnapshot);
        if (transaction.select) transaction.select.value = transaction.selectedValue;
        for (const [script, snapshot] of transaction.scriptSnapshots || []) restoreProperties(script, snapshot);
        if (transaction.regexSettingsSnapshot) restoreProperties(transaction.extensionSettings, transaction.regexSettingsSnapshot);
    } catch (error) {
        recordPluginError('restore', error);
        console.error('[KarmaFlip] 还原酒馆预设内存状态失败:', error);
    }
    return true;
}

function restorePreparedRuntime(prepared) {
    if (!prepared?.runtimeScope || !prepared.runtimeSnapshot) return;
    Object.assign(prepared.runtimeScope, prepared.runtimeSnapshot);
}

function newestPreparedSelection() {
    return [...preparedSelections.values()].sort((a, b) => b.token - a.token)[0] || null;
}

function discardPreparedSelection(token, reason = 'discarded') {
    const prepared = preparedSelections.get(token);
    if (!prepared) {
        restorePresetTransaction(token);
        return false;
    }
    preparedSelections.delete(token);
    if (reason.startsWith('generation-stopped')) logCancellation(prepared);
    const hasNewerSelection = [...preparedSelections.keys()].some(otherToken => otherToken > token);
    if (hasNewerSelection) {
        retryDebug('prepared-runtime-restore-skipped', { token, reason: 'newer-selection-exists', discardReason: reason });
    } else {
        restorePreparedRuntime(prepared);
    }
    restorePresetTransaction(token);
    retryDebug('prepared-selection-discarded', { token, reason, type: prepared.type, messageId: prepared.messageId });
    return true;
}

function discardAllPreparedSelections(reason) {
    const tokens = [...preparedSelections.keys()].sort((a, b) => b - a);
    for (const token of tokens) discardPreparedSelection(token, reason);
    restorePresetTransaction();
}

function cleanupPreparedSelections() {
    const now = Date.now();
    for (const prepared of [...preparedSelections.values()]) {
        if (prepared.expiresAt < now) discardPreparedSelection(prepared.token, 'expired');
    }
}

function memberConnectionSettings(member) {
    const source = providerSource(member?.provider);
    const modelField = source === 'makersuite' ? 'google_model' : (source === 'claude' ? 'claude_model' : 'openai_model');
    // The final URL/Key are patched into generateData at SETTINGS_READY. Keeping
    // them out of oai_settings avoids SillyTavern's reverse-proxy confirmation.
    return { chat_completion_source: source, reverse_proxy: '', proxy_password: '', [modelField]: String(member?.model || '') };
}

async function beginPresetTransaction(member, token) {
    const binding = normalizedPresetBinding(member);
    const { manager, oaiSettings, settingsToUpdate } = await nativePresetModules();
    if (!oaiSettings) throw new Error('当前酒馆未提供聊天补全设置');
    if (token !== null && token !== undefined && !preparedSelections.has(token)) {
        return { active: false, presetApplied: false, reason: 'stale' };
    }
    const activeOwner = activePresetTransaction?.token;
    if (activeOwner !== null && activeOwner !== undefined && activeOwner !== token) {
        restorePresetTransaction(activeOwner);
        const superseded = preparedSelections.get(activeOwner);
        if (superseded) superseded.presetResult = { active: false, presetApplied: false, reason: 'superseded' };
        retryDebug('preset-transaction-superseded', { previousToken: activeOwner, nextToken: token });
    }
    const preset = binding && manager
        ? (binding.presetName === String(manager.getSelectedPresetName?.() || '').trim()
            ? oaiSettings
            : manager.getCompletionPresetByName?.(binding.presetName))
        : null;
    const select = preset ? document.getElementById('settings_preset_openai') : null;
    const connectionSettings = memberConnectionSettings(member);
    const changedSettingKeys = new Set(Object.keys(connectionSettings));
    if (preset) {
        for (const mapping of Object.values(settingsToUpdate || {})) {
            const settingsKey = mapping?.[1];
            if (settingsKey) changedSettingKeys.add(settingsKey);
        }
        changedSettingKeys.add('preset_settings_openai');
    }
    const transaction = {
        token,
        oaiSettings,
        settingsSnapshot: snapshotProperties(oaiSettings, changedSettingKeys),
        select,
        selectedValue: select?.value,
        timeoutId: null,
    };
    activePresetTransaction = transaction;

    try {
        if (preset) {
            for (const [presetKey, mapping] of Object.entries(settingsToUpdate || {})) {
                const settingsKey = mapping?.[1];
                if (!settingsKey) continue;
                if (presetKey === 'extensions') {
                    oaiSettings[settingsKey] = cloneData(preset.extensions) || {};
                } else if (preset[presetKey] !== undefined) {
                    oaiSettings[settingsKey] = cloneData(preset[presetKey]);
                }
            }
            oaiSettings.preset_settings_openai = binding.presetName;
            if (select) {
                const value = manager.findPreset?.(binding.presetName);
                if (value != null) select.value = String(value);
            }

            const promptOrder = findPromptOrder(oaiSettings);
            for (const item of promptOrder) {
                const identifier = String(item?.identifier || '');
                if (Object.prototype.hasOwnProperty.call(binding.promptStates, identifier)) {
                    item.enabled = binding.promptStates[identifier];
                }
            }

            applyPresetRegexBinding(transaction, binding);
        }

        Object.assign(oaiSettings, connectionSettings);
        const presetAvailable = !binding || !!preset;
        if (!presetAvailable) {
            console.warn(`[KarmaFlip] 绑定预设不存在，已保留当前预设并仅应用 API 类型与模型：${binding.presetName}`);
            showRuntimeToast(`绑定的酒馆预设“${binding.presetName}”产生变动，本次请求使用酒馆当前预设`, 'warning', 4200);
        }
        transaction.timeoutId = setTimeout(() => restorePresetTransaction(token), PRESET_TRANSACTION_TTL);
        return {
            active: true,
            presetApplied: presetAvailable,
            reason: presetAvailable ? 'applied' : 'missing-preset',
        };
    } catch (error) {
        recordPluginError('preset', error);
        restorePresetTransaction(token);
        throw error;
    }
}

function applyPresetRegexBinding(transaction, { presetName, regexStates }) {
    const states = Object.entries(regexStates);
    if (!states.length) return;
    const ctx = context();
    const extensionSettings = ctx.extensionSettings || window.extension_settings || {};
    const character = ctx.characters?.[ctx.characterId];
    const needsScoped = character?.avatar && states.some(([key, enabled]) => key.startsWith('scoped:') && enabled);
    const needsPreset = states.some(([key, enabled]) => key.startsWith('preset:') && enabled);
    transaction.extensionSettings = extensionSettings;
    transaction.regexSettingsSnapshot = snapshotProperties(extensionSettings, [
        needsScoped && 'character_allowed_regex',
        needsPreset && 'preset_allowed_regex',
    ]);
    transaction.scriptSnapshots = new Map();
    applyScriptStates(extensionSettings.regex, regexStates, 'global', transaction.scriptSnapshots);
    applyScriptStates(character?.data?.extensions?.regex_scripts, regexStates, 'scoped', transaction.scriptSnapshots);
    applyScriptStates(transaction.oaiSettings.extensions?.regex_scripts, regexStates, 'preset', transaction.scriptSnapshots);

    if (needsScoped) {
        const current = extensionSettings.character_allowed_regex;
        const allowed = Array.isArray(current) ? current : [];
        if (!allowed.includes(character.avatar)) extensionSettings.character_allowed_regex = [...allowed, character.avatar];
    }
    if (needsPreset) {
        const current = extensionSettings.preset_allowed_regex;
        const allowed = Array.isArray(current?.openai) ? current.openai : [];
        if (!allowed.includes(presetName)) extensionSettings.preset_allowed_regex = { ...current, openai: [...allowed, presetName] };
    }
}

function generationType(generateData) {
    return String(generateData?.type || 'normal');
}

function targetMessageId(type) {
    const chat = context()?.chat;
    const length = Array.isArray(chat) ? chat.length : 0;
    // Mirrors SillyTavern's getNextMessageId(): a Swipe replaces the last floor;
    // other chat generation types create the floor at the current chat length.
    return type === 'swipe' ? Math.max(0, length - 1) : length;
}

function compatiblePreparedMessageId(preparedMessageId, currentMessageId) {
    const prepared = Number(preparedMessageId);
    const current = Number(currentMessageId);
    if (!Number.isInteger(prepared) || !Number.isInteger(current)) return false;
    // SillyTavern inserts/removes one chat item between the pre-generation event
    // and SETTINGS_READY for normal sends, regenerate and continue operations.
    return Math.abs(current - prepared) <= 1;
}

function isBackgroundRequest(generateData) {
    if (!generateData || typeof generateData !== 'object') return true;
    return generateData.quiet === true ||
        generateData.skip_save === true ||
        generateData.dryRun === true ||
        generateData.dry_run === true ||
        generateData.isVirtualPhoneApiCall === true;
}

function canUseEntry(entry, mode) {
    return entry &&
        entry.enabled !== false &&
        entry.apiUrl &&
        entry.model &&
        (mode !== 'random' || toInt(entry.weight) > 0);
}

function validRuntimeEntries(pool) {
    return (pool.entries || []).filter(entry => canUseEntry(entry, pool.mode));
}

function findApiOverride(state, pool, messageId) {
    const override = getApiOverrideState(state);
    let ref = override.lock;
    let source = 'lock';
    let targetPool = pool;

    if (ref) {
        targetPool = (state.pools || []).find(item => item?.id === ref.poolId) || null;
        const lockedMember = (targetPool?.entries || []).find(entry => entry?.id === ref.entryId) || null;
        if (!targetPool || !lockedMember) {
            showRuntimeToast('当前聊天锁定的 API 已不存在，请在指定 API 窗口中取消锁定', 'error', 4200);
            return { invalid: true, source };
        }
        if (!String(lockedMember.apiUrl || '').trim() || !String(lockedMember.model || '').trim()) {
            showRuntimeToast('当前聊天锁定的 API 无URL或未选择模型，本次请求无法由插件接管', 'error', 4200);
            return { invalid: true, member: lockedMember, source };
        }
        return {
            member: lockedMember,
            pool: targetPool,
            source,
            picked: {
                member: lockedMember,
                detail: { mode: 'locked', cooldownBlocked: [], forced: true },
            },
        };
    }

    ref = override.pending;
    source = 'pending';

    if (ref && ref.poolId !== pool.id) {
        clearPendingApiOverride(state);
        ref = null;
    }
    if (!ref) {
        const binding = override.floorBinding;
        if (binding && (binding.poolId !== pool.id || Number(binding.messageId) !== Number(messageId))) {
            clearFloorApiBinding(state);
        } else if (binding) {
            ref = binding;
            source = 'floor';
        }
    }
    if (!ref) return null;

    const member = (pool.entries || []).find(entry => entry?.id === ref.entryId) || null;
    if (!member) {
        if (source === 'pending') clearPendingApiOverride(state);
        else clearFloorApiBinding(state);
        showRuntimeToast('指定的 API 已不存在，本次恢复自动选择', 'warning', 3600);
        return null;
    }
    if (!String(member.apiUrl || '').trim() || !String(member.model || '').trim()) {
        showRuntimeToast('指定 API 无URL或未选择模型，本次请求无法由插件接管', 'error', 4200);
        return { invalid: true, member, source };
    }
    return {
        member,
        pool: targetPool,
        source,
        picked: {
            member,
            detail: { mode: 'specified', cooldownBlocked: [], forced: true },
        },
    };
}

function isTextGeneration(generateData) {
    return TEXT_GENERATION_TYPES.has(generationType(generateData));
}

function contentToText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(contentToText).filter(Boolean).join('\n');
    if (content && typeof content === 'object') {
        return contentToText(content.text || content.content || content.value || '');
    }
    return '';
}

function isMvuAnalysisRequest(generateData) {
    const startedAt = nowMs();
    const messages = Array.isArray(generateData?.messages) ? generateData.messages : [];
    if (!messages.length) return false;
    const sampled = messages.length <= 4
        ? messages
        : [messages[0], messages[1], messages[messages.length - 2], messages[messages.length - 1]];
    const matchedFeatures = new Array(MVU_STRONG_PROMPT_PATTERNS.length).fill(false);
    let matchedCount = 0;
    let matched = false;
    for (const message of sampled) {
        const text = contentToText(message?.content);
        for (let index = 0; index < MVU_STRONG_PROMPT_PATTERNS.length; index += 1) {
            if (matchedFeatures[index] || !MVU_STRONG_PROMPT_PATTERNS[index].test(text)) continue;
            matchedFeatures[index] = true;
            matchedCount += 1;
            if (matchedCount >= 2) {
                matched = true;
                break;
            }
        }
        if (matched) break;
    }
    warnSlowPath('mvu-scan', startedAt, PERF_WARN_MS.mvuScan);
    return matched;
}

function patchGenerateData(generateData, member) {
    const source = providerSource(member.provider);
    generateData.chat_completion_source = source;
    generateData.reverse_proxy = providerBaseUrl(member.apiUrl, member.provider);
    generateData.proxy_password = member.key;
    generateData.model = member.model;
    if (source === 'makersuite') generateData.google_model = member.model;
    if (source === 'claude') generateData.claude_model = member.model;
    const expected = { chat_completion_source: source, reverse_proxy: providerBaseUrl(member.apiUrl, member.provider), proxy_password: member.key, model: member.model };
    if (source === 'makersuite') expected.google_model = member.model;
    if (source === 'claude') expected.claude_model = member.model;
    for (const [field, value] of Object.entries(expected)) {
        if (generateData[field] !== value) recordPluginError('route-mismatch', null, field);
    }
}

function patchBodyForMember(body, member) {
    const payload = JSON.parse(String(body));
    delete payload[TRACE_FIELD];
    patchGenerateData(payload, member);
    return JSON.stringify(payload);
}

function sameMember(a, b) {
    return String(a?.id || '') === String(b?.id || '');
}

function retryLimit(state) {
    const count = Number(state.failure?.retryCount);
    return Number.isFinite(count) ? Math.max(1, Math.round(count)) : 3;
}

function retryDelayMs(state) {
    const seconds = Number(state.failure?.retryDelaySeconds);
    if (!Number.isFinite(seconds)) return 3000;
    return Math.max(0, Math.round(seconds)) * 1000;
}

function checkRequestSignal(signal) {
    if (signal?.aborted) throw new DOMException('用户已取消请求', 'AbortError');
}

function wait(ms, signal) {
    checkRequestSignal(signal);
    if (!ms) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            reject(new DOMException('用户已取消请求', 'AbortError'));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function memberLabel(member) {
    return `${member?.name || '未命名'} | ${member?.model || '未填模型'}`;
}

function failureMessage(member, count) {
    return `[${member.name || '未命名'}] [${member.model || '未填模型'}]已失败${count}次，是否继续发起请求？`;
}

function secondFailureMessage(member) {
    return `[${member.name || '未命名'}] [${member.model || '未填模型'}]再次请求失败，已暂停，是否使用下一个API？`;
}

function onlyActiveFailureMessage() {
    return '当前组合唯一启动API请求失败，无法自动更换，请检查';
}

function isUserAbortError(error, init) {
    if (init?.signal?.aborted) return true;
    if (error?.name === 'AbortError') return true;
    const message = String(error?.message || error || '').toLowerCase();
    return /\b(abort|aborted|cancelled|canceled)\b/.test(message);
}

function toast(type, message) {
    if (window.toastr?.[type]) window.toastr[type](message);
    else console[type === 'error' ? 'error' : 'log'](`[KarmaFlip] ${message}`);
}

function isModelAlertEnabled(state) {
    const latest = loadState();
    return !!(latest.failure?.modelAlertEnabled || state.failure?.modelAlertEnabled);
}

function showModelAlert(state, member) {
    if (!isModelAlertEnabled(state)) return;
    const message = `翻牌！本轮抽到的是[${member?.model || '未填模型'}]`;
    const shower = window.STKarmaFlip?.showToast;
    if (typeof shower === 'function') shower(message, 'info', 2600);
    else toast('info', message);
}

function showRuntimeToast(message, type = 'info', timeout = 2800) {
    const shower = window.STKarmaFlip?.showToast;
    if (typeof shower === 'function') shower(message, type, timeout);
    else toast(type, message);
}

function reportRuntimeError(stage, error) {
    recordPluginError('ready', error);
    console.error(`[KarmaFlip] ${stage}，已放弃本次插件接管:`, error);
    showRuntimeToast('KarmaFlip 插件运行出错，本次请求将使用酒馆默认 API', 'error', 4200);
}

async function askFailureDecision(message, actions, fallback, signal) {
    checkRequestSignal(signal);
    const opener = window.STKarmaFlip?.openFailureDecision;
    if (typeof opener !== 'function') {
        toast('warning', message);
        return fallback;
    }
    const decision = await opener(message, actions, signal);
    checkRequestSignal(signal);
    return decision;
}

async function responseText(response) {
    try {
        return await response.clone().text();
    } catch {
        return '';
    }
}

function cancelResponseBody(body) {
    if (body) void body.cancel().catch(() => {});
}

function isTauriTavernHost() {
    return !!globalThis.__TAURITAVERN__;
}

function responseWithBody(response, body) {
    return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

async function waitForTauriEvidence(evidence, signal) {
    let timer;
    let onAbort;
    const deadline = new Promise(resolve => {
        timer = setTimeout(resolve, TT_STREAM_EVIDENCE_MS);
        onAbort = () => resolve();
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
    });
    try {
        return await Promise.race([evidence, deadline]);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

function firstSseData(buffer) {
    let remaining = String(buffer || '');
    while (remaining) {
        const separator = remaining.match(/\r?\n\r?\n/);
        if (!separator || separator.index === undefined) return { complete: false, data: '' };
        const block = remaining.slice(0, separator.index);
        remaining = remaining.slice(separator.index + separator[0].length);
        const data = block
            .split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).replace(/^ /, ''))
            .join('\n');
        if (data) return { complete: true, data };
    }
    return { complete: false, data: '' };
}

function tauriErrorText(payload) {
    if (!payload || typeof payload !== 'object') return '';
    const id = String(payload.id || '');
    if (!id.startsWith('tauritavern-error-')) return '';
    const candidates = [
        payload?.choices?.[0]?.delta?.content,
        payload?.choices?.[0]?.message?.content,
        payload?.delta?.text,
        payload?.candidates?.[0]?.content?.parts?.map?.(part => part?.text).filter(Boolean).join(''),
        payload?.message?.content,
    ];
    const text = candidates.find(value => typeof value === 'string' && value.trim()) || '';
    return text || 'TauriTavern 上游请求失败';
}

async function probeTauriTavernSse(response, signal) {
    if (!isTauriTavernHost() || !response?.body?.tee) {
        return { failed: false, detail: '', reason: 'sse-pass', response };
    }
    const [probeBody, consumerBody] = response.body.tee();
    const forwardedResponse = responseWithBody(response, consumerBody);
    const reader = probeBody.getReader();
    const inspectFirstFrame = async () => {
        const decoder = new TextDecoder();
        let text = '';
        while (text.length <= TT_SSE_PROBE_LIMIT) {
            const { done, value } = await reader.read();
            if (done) return '';
            text += decoder.decode(value, { stream: true });
            const first = firstSseData(text);
            if (first.complete) return tauriErrorText(parseJson(first.data));
        }
        return '';
    };
    let detail;
    try {
        detail = await waitForTauriEvidence(inspectFirstFrame(), signal);
    } catch {
        // The consumer branch receives the original stream error unchanged.
    } finally {
        void reader.cancel().catch(() => {});
        if (signal?.aborted) cancelResponseBody(consumerBody);
    }
    return detail
        ? { failed: true, detail, reason: 'tauritavern-sse-error', response: forwardedResponse }
        : { failed: false, detail: '', reason: 'sse-pass', response: forwardedResponse };
}

function parseJson(text) {
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function businessErrorMessage(payload) {
    if (!payload || typeof payload !== 'object') return '';
    const error = payload.error || payload.response?.error;
    if (error) {
        if (typeof error === 'string') return error;
        if (typeof error?.message === 'string') return error.message;
        try {
            return JSON.stringify(error);
        } catch {
            return String(error);
        }
    }
    if (payload.quota_error === true) return 'quota_error';
    if (payload.success === false || payload.ok === false || payload.result === false) {
        return payload.message || payload.reason || '业务状态返回失败';
    }
    if (typeof payload.message === 'string' && /unauthorized|invalid|error|failed|forbidden|quota/i.test(payload.message)) {
        return payload.message;
    }
    return '';
}

async function responseBusinessFailure(response, signal, completion) {
    const startedAt = nowMs();
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (!response.ok) {
        const result = { failed: true, detail: await responseText(response), reason: 'http' };
        warnSlowPath('response-check', startedAt, PERF_WARN_MS.responseCheck);
        return result;
    }
    if (contentType.includes('text/event-stream')) {
        const result = await probeTauriTavernSse(response, signal);
        warnSlowPath('response-check', startedAt, PERF_WARN_MS.responseCheck);
        return result;
    }
    if (!contentType.includes('application/json')) return { failed: false, detail: '', reason: 'non-json' };
    const isTauri = isTauriTavernHost();
    const hasCompletion = completion && typeof completion === 'object';
    const text = hasCompletion ? '' : await responseText(response);
    const needsParsing = JSON_ERROR_CANDIDATE.test(text) || (isTauri && text.includes('tauritavern-error-'));
    const payload = hasCompletion ? completion : (needsParsing ? parseJson(text) : null);
    const message = businessErrorMessage(payload) || (isTauri ? tauriErrorText(payload) : '');
    const result = message
        ? { failed: true, detail: text || await responseText(response) || message, reason: 'business-json' }
        : { failed: false, detail: '', reason: 'json-ok' };
    warnSlowPath('response-check', startedAt, PERF_WARN_MS.responseCheck);
    return result;
}

function queueLog(state, entry) {
    const time = new Date().toISOString();
    setTimeout(() => {
        pushLog(state, { time, ...entry });
    }, 0);
}

function logCancellation(pending, member = pending.activeMember || pending.initialMember || pending.member) {
    if (pending.cancelLogged || pending.completedSuccessfully || !pending.state || !member) return;
    pending.cancelLogged = true;
    queueLog(pending.state, {
        event: 'cancel', trigger: pending.type, mode: pending.picked?.detail?.mode,
        apiName: member.name, apiUrl: member.apiUrl, model: member.model,
        messageId: pending.messageId,
    });
}

function chooseRequest(state, pool, blockedIds = new Set(), bindingMember = null) {
    const originalEntries = pool.entries;
    pool.entries = originalEntries.filter(e => !blockedIds.has(e.id) && (!bindingMember || matchingRetryMember(e, bindingMember)));
    try {
        return pickMember(state, pool);
    } finally {
        pool.entries = originalEntries;
    }
}

function makeRetryInit(init, member) {
    return {
        ...init,
        body: patchBodyForMember(init.body, member),
    };
}

function makeTraceId() {
    return makeId('kf');
}

function startPendingRequest(state, pool, picked, member, type, messageId, forced = false, locked = false, stream = false, includeThoughts, effort) {
    const id = makeTraceId();
    pendingRequests.set(id, {
        includeThoughts, effort,
        trace: state.ui?.floorTraceEnabled ? beginFloorTrace(context(), type) : null,
        id,
        state,
        pool,
        picked,
        member,
        initialMember: { ...member },
        type,
        messageId,
        forced,
        locked,
        stream,
        sequence: preparationSequence,
        processor: stream ? context().streamingProcessor : null,
        expiresAt: Date.now() + PENDING_TTL,
    });
    return id;
}

function consumePendingRequest(id) {
    const pending = pendingRequests.get(id);
    pendingRequests.delete(id);
    if (!pending || pending.expiresAt < Date.now()) return null;
    return pending;
}

function cleanupPendingRequests() {
    const now = Date.now();
    for (const [id, pending] of pendingRequests.entries()) {
        if (!pending || pending.expiresAt < now) pendingRequests.delete(id);
    }
}

function readTraceRequest(init) {
    const startedAt = nowMs();
    const body = init?.body;
    if (typeof body !== 'string' || !body.includes(TRACE_FIELD)) return null;

    const keyIndex = body.indexOf(`"${TRACE_FIELD}"`);
    if (keyIndex === -1) return null;
    const colonIndex = body.indexOf(':', keyIndex + TRACE_FIELD.length + 2);
    if (colonIndex === -1) return null;
    const valueQuoteStart = body.indexOf('"', colonIndex + 1);
    if (valueQuoteStart === -1) return null;
    const valueQuoteEnd = body.indexOf('"', valueQuoteStart + 1);
    if (valueQuoteEnd === -1) return null;

    const traceId = body.slice(valueQuoteStart + 1, valueQuoteEnd);
    if (!traceId) return null;
    warnSlowPath('trace-read', startedAt, PERF_WARN_MS.traceRead);
    return {
        traceId,
        init,
    };
}

async function fetchWithMember(input, init, pending, picked, member, retryIndex, retry = null) {
    checkRequestSignal(init?.signal);
    const usesInitialBody = retryIndex === 0 && sameMember(member, pending.member);
    // Keep the attempt aligned with its serialized body even if the UI edits the entry.
    member = usesInitialBody && pending.initialMember ? pending.initialMember : { ...member };
    pending.activeMember = member;
    pending.activeRetry = retry;
    let requestInit;
    let tauriRequest = null;
    try {
        requestInit = usesInitialBody ? init : makeRetryInit(init, member);
        if (window.STKarmaFlip?.reasoningDiagnostics === true && !isTauriTavernHost() && typeof pending.includeThoughts === 'boolean') {
            console.debug('[KarmaFlip] 思维链请求', { route: providerSource(member.provider), stream: pending.stream, retryIndex,
                include: pending.includeThoughts, effort: pending.effort, parser: providerParsingSource(member.provider) });
        }
        if (isTauriTavernHost()) {
            tauriRequest = beginTauriRequest(requestInit);
            if (tauriRequest) requestInit = tauriRequest.init;
        }
    } catch (error) {
        recordPluginError('retry-build', error);
        throw error;
    }
    retryDebug('attempt', {
        traceId: pending.id,
        retryIndex,
        mode: picked.detail.mode,
        apiName: member?.name || '',
        model: member?.model || '',
    });
    const observation = tauriRequest?.observation;
    const runtime = getRuntimeScope(pending.state);
    let response;
    let businessFailure;
    try {
        if (retry) {
            queueLog(pending.state, {
                event: 'retry', trigger: pending.type, mode: picked.detail.mode,
                apiName: member.name, apiUrl: member.apiUrl, model: member.model,
                messageId: pending.messageId, retry,
            });
        }
        response = await originalFetch(input, requestInit);
        if (response.ok && observation?.bound) {
            // Keep early retries within the response handoff window. TT still
            // owns the stream, and later structured outcomes remain observable.
            if (pending.stream) await waitForTauriEvidence(observation.firstEvent, requestInit.signal);
            if (observation.status === 'cancelled') throw new DOMException('用户已取消请求', 'AbortError');
            businessFailure = observation.status === 'failure'
                ? { failed: true, detail: observation.detail, reason: 'tauritavern-structured-error' }
                : (pending.stream ? { failed: false, reason: 'tauritavern-structured-stream' } : await responseBusinessFailure(response, requestInit.signal, observation.completion));
        } else {
            observation?.dispose();
            // A proxy can label a live stream as JSON. Never drain it before native playback.
            businessFailure = response.ok && pending.stream && !isTauriTavernHost()
                ? { failed: false, reason: 'stream-pass' }
                : await responseBusinessFailure(response, requestInit.signal);
        }
    } catch (error) {
        observation?.dispose();
        throw error;
    }
    checkRequestSignal(init?.signal);
    const checkedResponse = businessFailure.response || response;
    retryDebug('response-check', {
        traceId: pending.id,
        retryIndex,
        status: checkedResponse.status,
        ok: checkedResponse.ok,
        reason: businessFailure.reason,
        failed: businessFailure.failed,
    });
    let outcomeRecorded = false;
    const recordSuccess = () => {
        if (outcomeRecorded) return;
        outcomeRecorded = true;
        if (observation?.bound && pending.stream) pending.completedSuccessfully = true;
        markRequestSuccess(pending.state, pending.pool, member, `${pending.type}|${Date.now()}|${retryIndex}`, { forced: pending.forced, runtime });
        if (pending.forced && !pending.locked) {
            bindApiOverrideToFloor(pending.state, pending.pool.id, member.id, pending.messageId, runtime);
        }
        queueLog(pending.state, { event: 'request', trigger: pending.type, mode: picked.detail.mode, apiName: member.name, apiUrl: member.apiUrl, model: member.model, messageId: pending.messageId, retry, success: true, status: checkedResponse.status, statusText: checkedResponse.statusText });
    };
    const recordFailure = detail => {
        if (outcomeRecorded) return 0;
        outcomeRecorded = true;
        const count = markRequestFailure(pending.state, member, { runtime });
        queueLog(pending.state, { event: 'request', trigger: pending.type, mode: picked.detail.mode, apiName: member.name, apiUrl: member.apiUrl, model: member.model, messageId: pending.messageId, retry, success: false, status: checkedResponse.status, statusText: checkedResponse.statusText, responseBody: detail });
        return count;
    };
    if (!businessFailure.failed) {
        try {
            await retainStreamingSource(pending, member, requestInit?.signal, observation?.bound ? observation : null);
            checkRequestSignal(init?.signal);
            prepareJsonParsing(checkedResponse, pending, member, requestInit?.signal);
        } catch (error) {
            observation?.dispose();
            throw error;
        }
        if (observation?.bound && pending.stream) {
            if (observation.status === 'failure') {
                const count = recordFailure(observation.detail);
                return { ok: false, response: checkedResponse, count };
            }
            if (observation.status === 'cancelled') throw new DOMException('用户已取消请求', 'AbortError');
            observation.onOutcome(outcome => {
                if (outcome.status === 'success') recordSuccess();
                else if (outcome.status === 'failure') recordFailure(outcome.detail);
                else if (outcome.status === 'cancelled') logCancellation(pending, member);
            });
        } else {
            recordSuccess();
            observation?.dispose();
        }
        if (pending.trace) acceptFloorTrace(pending.trace, member.model);
        return { ok: true, response: checkedResponse };
    }
    const count = recordFailure(businessFailure.detail);
    observation?.dispose();
    return { ok: false, response: checkedResponse, count };
}

function readBatchRequest(init) {
    if (typeof init?.body !== 'string') return null;
    const payload = parseJson(init.body);
    if (!payload || !Array.isArray(payload.candidates) || !payload.candidates.length) return null;
    return payload;
}

function batchGenerationType(payload) {
    const type = payload?.candidates
        ?.map(candidate => String(candidate?.type || ''))
        .find(value => TEXT_GENERATION_TYPES.has(value));
    return type || newestPreparedSelection()?.type || 'normal';
}

async function handleTavernNextBatchRequest(input, init, onStatus) {
    const payload = readBatchRequest(init);
    if (!payload) return originalFetch(input, init);
    if (loadState().enabled === false) {
        discardAllPreparedSelections('disabled-before-batch');
        return originalFetch(input, init);
    }
    const type = batchGenerationType(payload);
    const messageId = targetMessageId(type);
    const prepared = matchingPreparedSelection(type, messageId);
    if (!prepared) {
        if (loadState().enabled !== false && preparedSelections.size > 0) recordPluginError('batch-unsupported');
        return originalFetch(input, init);
    }

    const member = { ...prepared.member };
    const picked = prepared.picked;
    const state = prepared.state;
    const batchPending = {
        trace: state.ui?.floorTraceEnabled ? beginFloorTrace(context(), type) : null,
        id: `batch-${prepared.token}`, state, member, picked, type: `${type}-batch`, messageId,
        stream: true, batch: true, sequence: prepared.token, processor: context().streamingProcessor || null,
    };
    const onAbort = () => logCancellation(batchPending);
    init?.signal?.addEventListener('abort', onAbort, { once: true });
    let response;
    try {
        checkRequestSignal(init?.signal);
        for (const candidate of payload.candidates) patchGenerateData(candidate, member);
        payload.chat_completion_source = providerSource(member.provider);
        const requestInit = { ...init, body: JSON.stringify(payload) };
        queueLog(state, { event: 'pick', trigger: `${type}-batch`, mode: picked.detail.mode, apiName: member.name, apiUrl: member.apiUrl, model: member.model, messageId, success: true });
        showModelAlert(state, member);
        const pickLabel = prepared.override?.source === 'lock' ? '锁定' : (prepared.override ? '指定' : '命中');
        if (typeof onStatus === 'function') onStatus(`${pickLabel}: ${memberLabel(member)} | ${type}-batch | #${messageId}`);
        response = await originalFetch(input, requestInit);
        checkRequestSignal(init?.signal);
    } catch (error) {
        if (isUserAbortError(error, init)) logCancellation(batchPending);
        else recordPluginError('ready', error);
        throw error;
    } finally {
        init?.signal?.removeEventListener('abort', onAbort);
        restorePresetTransaction(prepared.token);
    }

    if (response?.ok) {
        if (batchPending.trace) acceptFloorTrace(batchPending.trace, member.model);
        markRequestSuccess(state, prepared.pool, member, `${type}-batch|${Date.now()}`, { forced: !!prepared.override });
        if (prepared.override && prepared.override.source !== 'lock') {
            bindApiOverrideToFloor(state, prepared.pool.id, member.id, messageId);
        }
        queueLog(state, { event: 'request', trigger: `${type}-batch`, mode: picked.detail.mode, apiName: member.name, apiUrl: member.apiUrl, model: member.model, messageId, success: true, status: response.status, statusText: response.statusText });
        await retainStreamingSource(batchPending, member, init?.signal);
    } else if (response) {
        const count = markRequestFailure(state, member);
        queueLog(state, { event: 'request', trigger: `${type}-batch`, mode: picked.detail.mode, apiName: member.name, apiUrl: member.apiUrl, model: member.model, messageId, success: false, status: response.status, statusText: response.statusText, detail: `第 ${count} 次失败` });
    }
    return response;
}

async function runForcedRetryPlan(input, init, pending) {
    const state = pending.state;
    const member = pending.member;
    const maxFailures = retryLimit(state);
    const delayMs = retryDelayMs(state);
    let lastResponse = null;
    let lastError = null;

    retryDebug('forced-plan-start', {
        traceId: pending.id,
        maxFailures,
        delayMs,
        apiName: member?.name || '',
        model: member?.model || '',
        messageId: pending.messageId,
    });

    for (let retryAttempt = 0; retryAttempt <= maxFailures; retryAttempt += 1) {
        if (retryAttempt > 0) await wait(delayMs, init?.signal);
        cancelResponseBody(lastResponse?.body);
        lastResponse = null;
        try {
            const retry = retryAttempt > 0 ? { kind: 'auto', number: retryAttempt, limit: maxFailures } : null;
            const result = await fetchWithMember(input, init, pending, pending.picked, member, retryAttempt, retry);
            if (result.ok) return result.response;
            lastResponse = result.response;
            lastError = null;
        } catch (error) {
            if (isUserAbortError(error, init)) throw error;
            const count = markRequestFailure(state, member);
            const attempted = pending.activeMember;
            lastError = error;
            retryDebug('forced-network-error', {
                traceId: pending.id,
                retryAttempt,
                apiName: member?.name || '',
                model: member?.model || '',
                count,
                error: String(error?.message || error),
            });
            queueLog(state, { event: 'request-error', trigger: pending.type, mode: 'specified', apiName: attempted.name, apiUrl: attempted.apiUrl, model: attempted.model, messageId: pending.messageId, retry: pending.activeRetry, success: false, error: String(error?.message || error), detail: `第 ${count} 次失败` });
        }
    }

    const forcedLabel = pending.locked ? '锁定 API' : '指定 API';
    const retainedLabel = pending.locked ? '锁定' : '指定';
    await askFailureDecision(
        `${forcedLabel} [${memberLabel(member)}] 已达到 ${maxFailures} 次重试上限，未切换其他 API；当前${retainedLabel}仍保留。`,
        [{ value: 'close', label: '关闭' }],
        'close',
        init?.signal,
    );
    if (lastError) throw lastError;
    if (lastResponse) return lastResponse;
    throw new Error('指定 API 请求失败');
}

async function runRetryPlan(input, init, pending, onStatus) {
    if (pending.forced) return runForcedRetryPlan(input, init, pending);
    const state = pending.state;
    const pool = pending.pool;
    const maxFailures = retryLimit(state);
    const delayMs = retryDelayMs(state);
    const autoSwitchEnabled = state.failure?.autoSwitchEnabled !== false;
    const alertEnabled = !!state.failure?.alertEnabled;
    const availableEntries = validRuntimeEntries(pool).filter(entry => matchingRetryMember(entry, pending.member));
    const onlyOneAvailable = availableEntries.length === 1;
    const maxSwitches = Math.max(1, availableEntries.length);
    const blockedIds = new Set();
    let lastResponse = null;
    let lastError = null;
    let currentPicked = pending.picked;
    let currentMember = pending.member;
    let manualRetries = 0;
    retryDebug('plan-start', {
        traceId: pending.id,
        mode: pool.mode,
        maxFailures,
        delayMs,
        autoSwitchEnabled,
        alertEnabled,
        availableCount: availableEntries.length,
        initialApiName: currentMember?.name || '',
        initialModel: currentMember?.model || '',
    });

    for (let switchAttempt = 0; switchAttempt < maxSwitches; switchAttempt += 1) {
        if (switchAttempt > 0) {
            currentPicked = chooseRequest(state, pool, blockedIds, pending.member);
            currentMember = currentPicked?.member;
            if (!currentMember) break;
            retryDebug('switch-member', {
                traceId: pending.id,
                switchAttempt,
                blockedIds: [...blockedIds],
                apiName: currentMember?.name || '',
                model: currentMember?.model || '',
            });
            queueLog(state, { event: 'pick', trigger: pending.type, mode: currentPicked.detail.mode, apiName: currentMember.name, apiUrl: currentMember.apiUrl, model: currentMember.model, messageId: pending.messageId, success: true });
            showModelAlert(state, currentMember);
            if (typeof onStatus === 'function') onStatus(`命中: ${memberLabel(currentMember)} | ${pending.type}`);
        }

        for (let retryAttempt = 0; retryAttempt <= maxFailures; retryAttempt += 1) {
            if (retryAttempt > 0) await wait(delayMs, init?.signal);
            cancelResponseBody(lastResponse?.body);
            lastResponse = null;
            try {
                const retry = retryAttempt > 0 ? { kind: 'auto', number: retryAttempt, limit: maxFailures } : null;
                const result = await fetchWithMember(input, init, pending, currentPicked, currentMember, retryAttempt, retry);
                if (result.ok) return result.response;
                lastResponse = result.response;
                lastError = null;
            } catch (error) {
                if (isUserAbortError(error, init)) throw error;
                const count = markRequestFailure(state, currentMember);
                const attempted = pending.activeMember;
                lastError = error;
                retryDebug('network-error', {
                    traceId: pending.id,
                    retryAttempt,
                    apiName: currentMember?.name || '',
                    model: currentMember?.model || '',
                    count,
                    error: String(error?.message || error),
                });
                queueLog(state, { event: 'request-error', trigger: pending.type, mode: currentPicked.detail.mode, apiName: attempted.name, apiUrl: attempted.apiUrl, model: attempted.model, messageId: pending.messageId, retry: pending.activeRetry, success: false, error: String(error?.message || error), detail: `第 ${count} 次失败` });
            }
        }

        if (onlyOneAvailable) {
            retryDebug('only-one-stop', { traceId: pending.id, apiName: currentMember?.name || '', model: currentMember?.model || '' });
            showRuntimeToast(isTauriTavernHost()
                ? '本轮 API 请求失败，没有接口类型、模型和预设绑定均相同的可用备用条目，已停止本轮重试。下一轮仍按组合正常选择。'
                : onlyActiveFailureMessage(), 'error', 4200);
            break;
        }

        if (autoSwitchEnabled && !alertEnabled) {
            blockedIds.add(currentMember.id);
            retryDebug('auto-switch-after-failures', { traceId: pending.id, blockedIds: [...blockedIds] });
            await wait(delayMs, init?.signal);
            continue;
        }

        if (!autoSwitchEnabled && !alertEnabled) break;

        const decision = await askFailureDecision(
            failureMessage(currentMember, maxFailures + 1),
            [
                { value: 'confirm', label: '确认' },
                { value: 'switch', label: '切换API' },
                { value: 'cancel', label: '取消' },
            ],
            'switch',
            init?.signal,
        );
        if (decision === 'cancel') break;
        if (decision === 'switch') {
            blockedIds.add(currentMember.id);
            retryDebug('user-switch-after-failures', { traceId: pending.id, blockedIds: [...blockedIds] });
            await wait(delayMs, init?.signal);
            continue;
        }
        if (decision === 'confirm') {
            await wait(delayMs, init?.signal);
            cancelResponseBody(lastResponse?.body);
            lastResponse = null;
            try {
                const retry = { kind: 'manual', number: ++manualRetries };
                const result = await fetchWithMember(input, init, pending, currentPicked, currentMember, maxFailures + 1, retry);
                if (result.ok) return result.response;
                lastResponse = result.response;
                lastError = null;
            } catch (error) {
                if (isUserAbortError(error, init)) throw error;
                lastError = error;
                const attempted = pending.activeMember;
                queueLog(state, { event: 'request-error', trigger: pending.type, mode: currentPicked.detail.mode, apiName: attempted.name, apiUrl: attempted.apiUrl, model: attempted.model, messageId: pending.messageId, retry: pending.activeRetry, success: false, error: String(error?.message || error) });
            }
            const nextDecision = await askFailureDecision(
                secondFailureMessage(currentMember),
                [
                    { value: 'use-next', label: '使用下一个API' },
                    { value: 'disable-cancel', label: '取消并停用该API' },
                    { value: 'cancel-keep', label: '取消，不停用该API' },
                ],
                'use-next',
                init?.signal,
            );
            if (nextDecision === 'use-next') {
                if (pool.mode === 'random') disableMemberByFailure(state, currentMember);
                blockedIds.add(currentMember.id);
                retryDebug('user-use-next-after-extra-fail', { traceId: pending.id, blockedIds: [...blockedIds] });
                await wait(delayMs, init?.signal);
                continue;
            }
            if (nextDecision === 'disable-cancel') disableMemberByFailure(state, currentMember);
            break;
        }
    }

    if (lastError) throw lastError;
    if (lastResponse) return lastResponse;
    return originalFetch(input, init);
}

function bindRetryFetch(onStatus) {
    if (fetchRetryBound) return;
    const upstreamFetch = window.fetch;
    if (typeof upstreamFetch !== 'function') return;
    if (upstreamFetch[FETCH_WRAPPER_MARK] === true) {
        retryFetchWrapper = upstreamFetch;
        fetchRetryBound = true;
        return;
    }
    originalFetch = upstreamFetch.bind(window);
    retryFetchWrapper = async function karmaFlipRetryFetch(input, init) {
        let path = '';
        try {
            const url = new URL(typeof input === 'string' ? input : input?.url || String(input), window.location.href);
            if (url.origin === window.location.origin) path = url.pathname;
        } catch { /* Leave non-URL inputs to the original fetch. */ }
        if (path === '/api/backends/chat-completions/generate-batch-stream') {
            return handleTavernNextBatchRequest(input, init, onStatus);
        }
        if (path !== '/api/backends/chat-completions/generate' || !init?.body || typeof init.body !== 'string') {
            return originalFetch(input, init);
        }
        const traced = readTraceRequest(init);
        if (!traced) {
            retryDebug('skip-no-trace', { url: typeof input === 'string' ? input : input?.url });
            return originalFetch(input, init);
        }
        cleanupPendingRequests();
        const pending = consumePendingRequest(traced.traceId);
        if (!pending) {
            retryDebug('skip-missing-pending', { traceId: traced.traceId });
            return originalFetch(input, traced.init);
        }
        retryDebug('trace-matched', { traceId: traced.traceId, type: pending.type });
        const signal = traced.init?.signal;
        if (!isTauriTavernHost()) {
            const settings = context().chatCompletionSettings;
            pending.connectionSource = settings?.chat_completion_source;
            pending.previousThoughts = settings?.show_thoughts;
        }
        const onAbort = () => {
            logCancellation(pending);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            checkRequestSignal(signal);
            const response = await runRetryPlan(input, traced.init, pending, onStatus);
            checkRequestSignal(signal);
            return response;
        } catch (error) {
            restoreStreamingSource(pending.id);
            if (isUserAbortError(error, traced.init)) logCancellation(pending);
            throw error;
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
    };
    Object.defineProperty(retryFetchWrapper, FETCH_WRAPPER_MARK, { value: true });
    try {
        window.fetch = retryFetchWrapper;
        if (window.fetch !== retryFetchWrapper) throw new Error('window.fetch assignment was ignored');
    } catch (error) {
        retryFetchWrapper = null;
        originalFetch = null;
        console.warn('[KarmaFlip] 无法安装请求接管，已保持酒馆原生 fetch:', error);
        return;
    }
    fetchRetryBound = true;
}

async function prepareGenerationSelection(type, options, dryRun) {
    if (dryRun || !TEXT_GENERATION_TYPES.has(String(type || ''))) return;
    if (options?.quietImage === true || String(options?.quiet_prompt || '').trim()) return;

    resetTraceRequest();
    activeJsonSource?.finish();
    restoreStreamingSource();

    cleanupPreparedSelections();

    const state = loadState();
    if (state.enabled === false) return;
    const pool = getActivePool(state);
    const messageId = targetMessageId(String(type));
    const override = findApiOverride(state, pool, messageId);
    if (override?.invalid) return;
    if (!override && (!Array.isArray(pool?.entries) || !validRuntimeEntries(pool).length)) return;

    const runtimeScope = getRuntimeScope(state);
    const runtimeSnapshot = override ? null : snapshotPickState(runtimeScope, pool.mode);
    const picked = override?.picked || pickMember(state, pool);
    if (!picked?.member) {
        if (runtimeSnapshot) Object.assign(runtimeScope, runtimeSnapshot);
        return;
    }
    const token = ++preparationSequence;
    const prepared = {
        token,
        state,
        runtimeScope,
        runtimeSnapshot,
        pool: override?.pool || pool,
        picked,
        member: picked.member,
        initialMember: { ...picked.member },
        override,
        type: String(type),
        messageId,
        expiresAt: Date.now() + PENDING_TTL,
    };
    preparedSelections.set(token, prepared);
    try {
        prepared.presetResult = await beginPresetTransaction(picked.member, token);
    } catch (error) {
        discardPreparedSelection(token, 'preset-application-error');
        throw error;
    }
}

function matchingPreparedSelection(type, messageId) {
    cleanupPreparedSelections();
    const prepared = [...preparedSelections.values()]
        .sort((a, b) => b.token - a.token)
        .find(item => item.type === String(type) && compatiblePreparedMessageId(item.messageId, messageId));
    if (!prepared) {
        const newest = newestPreparedSelection();
        retryDebug('prepared-selection-unmatched', {
            currentType: String(type),
            currentMessageId: messageId,
            available: preparedSelections.size,
            newestType: newest?.type,
            newestMessageId: newest?.messageId,
            newestMessageIdDelta: newest ? Number(messageId) - Number(newest.messageId) : null,
        });
        return null;
    }
    preparedSelections.delete(prepared.token);
    retryDebug('prepared-selection-claimed', { token: prepared.token, type: prepared.type, messageId: prepared.messageId });
    return prepared;
}

function removeRuntimeEventBindings() {
    for (const binding of runtimeEventBindings.splice(0)) {
        binding.eventSource?.removeListener?.(binding.eventName, binding.handler);
    }
    chatSettingsBound = false;
    generationLifecycleBound = false;
    boundEventSource = null;
}

function addRuntimeEventBinding(eventSource, eventName, handler, makeLast = false) {
    if (!eventName) return;
    if (makeLast && typeof eventSource.makeLast === 'function') eventSource.makeLast(eventName, handler);
    else eventSource.on(eventName, handler);
    runtimeEventBindings.push({ eventSource, eventName, handler });
}

function queueRuntimeRebind(onStatus, reason) {
    if (rebindQueued) return;
    rebindQueued = true;
    Promise.resolve().then(() => {
        rebindQueued = false;
        bindChatCompletionSettings(onStatus, true, reason);
    });
}

function bindGenerationLifecycle(eventSource, eventTypes) {
    if (generationLifecycleBound && boundEventSource === eventSource) return;
    const prepareEvent = eventTypes.GENERATION_AFTER_COMMANDS || eventTypes.GENERATION_STARTED;
    if (!prepareEvent) return;
    const prepare = async (type, options, dryRun) => {
        try {
            await prepareGenerationSelection(type, options, dryRun);
        } catch (error) {
            recordPluginError('prepare', error);
            console.error('[KarmaFlip] 发送前应用绑定预设失败:', error);
            showRuntimeToast('绑定预设应用失败，本次继续使用酒馆当前预设', 'error', 4200);
        }
    };
    addRuntimeEventBinding(eventSource, prepareEvent, prepare, true);
    if (eventTypes.GENERATION_STOPPED) {
        addRuntimeEventBinding(eventSource, eventTypes.GENERATION_STOPPED, (...args) => {
            cleanupPreparedSelections();
            const stoppedType = args
                .map(value => typeof value === 'string' ? value : value?.type)
                .find(value => TEXT_GENERATION_TYPES.has(String(value || '')));
            if (!stoppedType) {
                if (preparedSelections.size === 1) {
                    const solePrepared = newestPreparedSelection();
                    discardPreparedSelection(solePrepared.token, 'generation-stopped-sole-selection');
                    return;
                }
                retryDebug('generation-stopped-unscoped', { pendingSelections: preparedSelections.size });
                return;
            }
            const messageId = targetMessageId(stoppedType);
            const prepared = [...preparedSelections.values()]
                .sort((a, b) => b.token - a.token)
                .find(item => item.type === stoppedType && compatiblePreparedMessageId(item.messageId, messageId));
            if (prepared) discardPreparedSelection(prepared.token, 'generation-stopped');
        });
    }
    generationLifecycleBound = true;
}

function bindChatCompletionSettings(onStatus, force = false, reason = 'startup') {
    if (bindRetryTimer) {
        clearTimeout(bindRetryTimer);
        bindRetryTimer = null;
    }

    const ctx = context();
    const eventSource = ctx.eventSource;
    const eventTypes = ctx.event_types || {};
    const eventName = eventTypes.CHAT_COMPLETION_SETTINGS_READY;
    if (!eventSource?.on || !eventName) {
        if (!bindRetryTimer) bindRetryTimer = setTimeout(() => bindChatCompletionSettings(onStatus), 1000);
        return;
    }
    if (!force && chatSettingsBound && boundEventSource === eventSource) return;
    if (runtimeEventBindings.length) removeRuntimeEventBindings();

    boundEventSource = eventSource;
    bindGenerationLifecycle(eventSource, eventTypes);
    addRuntimeEventBinding(eventSource, eventTypes.MESSAGE_RECEIVED, (id, type) => {
        const current = context();
        receiveFloorTrace(current, id, type);
        if (window.STKarmaFlip?.reasoningDiagnostics === true && TEXT_GENERATION_TYPES.has(type)) {
            console.debug('[KarmaFlip] 酒馆消息思维链长度', { id,
                handler: current.streamingProcessor?.reasoningHandler?.reasoning?.length,
                message: current.chat?.[id]?.extra?.reasoning?.length ?? 0 });
        }
    });
    addRuntimeEventBinding(eventSource, eventTypes.CHAT_CHANGED, resetTraceRequest);
    for (const name of [eventTypes.MESSAGE_SWIPED, eventTypes.MESSAGE_DELETED, eventTypes.MESSAGE_UPDATED]) {
        addRuntimeEventBinding(eventSource, name, hideFloorTrace);
    }
    addRuntimeEventBinding(eventSource, eventTypes.GENERATION_ENDED, finishStreamingSource);
    addRuntimeEventBinding(eventSource, eventTypes.GENERATION_STOPPED, finishStreamingSource);

    addRuntimeEventBinding(eventSource, eventName, async (generateData) => {
        const startedAt = nowMs();
        let prepared = null;
        try {
            const state = loadState();
            if (state.enabled === false) return;
            if (!isTextGeneration(generateData) || isBackgroundRequest(generateData)) return;

            const pool = getActivePool(state);
            const type = generationType(generateData);
            const messageId = targetMessageId(type);
            if (isMvuAnalysisRequest(generateData)) {
                retryDebug('skip-mvu-before-prepared-claim', { type, messageId });
                return;
            }
            prepared = matchingPreparedSelection(type, messageId);
            const override = prepared?.override ?? findApiOverride(state, pool, messageId);
            if (override?.invalid) return;
            if (!prepared && !override && (!Array.isArray(pool?.entries) || !validRuntimeEntries(pool).length)) return;

            const pickStartedAt = nowMs();
            const picked = prepared?.picked || override?.picked || pickMember(state, pool);
            warnSlowPath('pick-member', pickStartedAt, PERF_WARN_MS.pickMember);
            if (!picked?.member) return;

            const member = picked.member;
            const requestPool = prepared?.pool || override?.pool || pool;
            const binding = normalizedPresetBinding(member);
            const presetMissedTiming = !prepared || ['stale', 'superseded'].includes(prepared?.presetResult?.reason);
            if (binding && presetMissedTiming) {
                console.warn('[KarmaFlip] 本轮未在提示词构建前取得预选，绑定预设不会在 READY 阶段补切。', {
                    type,
                    messageId,
                    apiName: member?.name || '',
                    presetName: binding.presetName,
                    reason: prepared?.presetResult?.reason || 'missing-preselection',
                });
                showRuntimeToast('绑定预设未能及时应用，本轮已使用酒馆当前预设；API 配置仍正常生效。', 'warning', 4200);
            }
            patchGenerateData(generateData, member);
            generateData[TRACE_FIELD] = startPendingRequest(state, requestPool, picked, member, type, messageId, !!override,
                override?.source === 'lock', generateData.stream === true, generateData.include_reasoning, generateData.reasoning_effort);
            queueLog(state, { event: 'pick', trigger: type, mode: picked.detail.mode, apiName: member.name, apiUrl: member.apiUrl, model: member.model, messageId, success: true });
            showModelAlert(state, member);
            const pickLabel = override?.source === 'lock' ? '锁定' : (override ? '指定' : '命中');
            if (typeof onStatus === 'function') onStatus(`${pickLabel}: ${memberLabel(member)} | ${type} | #${messageId}`);
        } catch (error) {
            reportRuntimeError('CHAT_COMPLETION_SETTINGS_READY 处理失败', error);
        } finally {
            if (prepared?.token !== undefined) restorePresetTransaction(prepared.token);
            warnSlowPath('chat-settings', startedAt, PERF_WARN_MS.chatSettings);
        }
    });

    const rebindEvents = [
        eventTypes.ONLINE_STATUS_CHANGED,
        eventTypes.CONNECTION_PROFILE_LOADED,
        eventTypes.CHATCOMPLETION_SOURCE_CHANGED,
        eventTypes.MAIN_API_CHANGED,
    ].filter(Boolean);
    for (const rebindEvent of new Set(rebindEvents)) {
        addRuntimeEventBinding(eventSource, rebindEvent, () => queueRuntimeRebind(onStatus, rebindEvent));
    }
    chatSettingsBound = true;
    console.debug('[KarmaFlip] runtime hooks bound:', reason);
}
export function installRuntimeHook(onStatus) {
    bindChatCompletionSettings(onStatus);
    bindRetryFetch(onStatus);
}

