import { getRuntimeScope, toInt } from './plugin_state_store.js';

function validEntries(pool, runtime) {
    return (pool.entries || []).filter(e =>
        e &&
        e.enabled !== false &&
        !runtime?.disabledByFailure?.[e.id] &&
        e.apiUrl &&
        e.model
    );
}

function weightedPick(entries) {
    const weighted = entries
        .map(e => ({ entry: e, weight: toInt(e.weight) }))
        .filter(item => item.weight > 0);
    const total = weighted.reduce((sum, x) => sum + x.weight, 0);
    if (total <= 0) return null;
    let r = Math.random() * total;
    for (const item of weighted) {
        r -= item.weight;
        if (r < 0) return item.entry;
    }
    return weighted[weighted.length - 1]?.entry || null;
}

function reduceCooldowns(runtime) {
    for (const id of Object.keys(runtime.cooldowns || {})) {
        if (Object.prototype.hasOwnProperty.call(runtime.cooldownElapsed || {}, id)) {
            runtime.cooldownElapsed[id] = toInt(runtime.cooldownElapsed[id]) + 1;
        }
        runtime.cooldowns[id] = Math.max(0, toInt(runtime.cooldowns[id]) - 1);
    }
}

function clearCooldowns(runtime) {
    for (const id of Object.keys(runtime.cooldowns || {})) runtime.cooldowns[id] = 0;
    runtime.cooldownElapsed = {};
}

function remainingCooldown(runtime, id, cooldownTurns) {
    if (!id || !Object.prototype.hasOwnProperty.call(runtime.cooldownElapsed || {}, id)) {
        return toInt(runtime.cooldowns?.[id]);
    }
    return Math.max(0, toInt(cooldownTurns) - toInt(runtime.cooldownElapsed[id]));
}

function reconcileRuntimeCooldown(runtime, memberId, cooldownTurns) {
    const id = String(memberId || '').trim();
    const remaining = remainingCooldown(runtime, id, cooldownTurns);
    if (id && Object.prototype.hasOwnProperty.call(runtime.cooldownElapsed || {}, id)) {
        runtime.cooldowns[id] = remaining;
    }
    return remaining;
}

export function reconcileMemberCooldown(state, memberId, cooldownTurns) {
    return reconcileRuntimeCooldown(getRuntimeScope(state), memberId, cooldownTurns);
}

export function memberIdentity(entry) {
    const presetId = String(entry?.presetId || '').trim();
    if (presetId) return `preset:${presetId}`;
    const id = String(entry?.id || '').trim();
    if (id) return `entry:${id}`;
    return [
        String(entry?.name || '').trim(),
        String(entry?.apiUrl || '').trim(),
        String(entry?.key || '').trim(),
        String(entry?.model || '').trim(),
    ].join('|');
}

function sameMemberIdentity(a, b) {
    return !!a && !!b && memberIdentity(a) === memberIdentity(b);
}

function lastPickIdentity(lastPick) {
    const identity = String(lastPick?.identity || '').trim();
    if (identity) return identity;
    const memberId = String(lastPick?.memberId || '').trim();
    return memberId ? `entry:${memberId}` : '';
}

export function buildFixedSequence(entries, avoidConsecutive) {
    const expanded = [];
    for (const entry of entries) {
        const runs = Math.max(1, toInt(entry.fixedRuns || 1));
        for (let i = 0; i < runs; i += 1) expanded.push(entry);
    }
    if (!avoidConsecutive || expanded.length < 2) return expanded;

    const buckets = entries.map(entry => ({ entry, left: Math.max(1, toInt(entry.fixedRuns || 1)) }));
    const result = [];
    let remaining = buckets.reduce((sum, bucket) => sum + bucket.left, 0);
    while (remaining > 0) {
        let progressed = false;
        for (const bucket of buckets) {
            if (bucket.left <= 0) continue;
            const last = result[result.length - 1];
            if (sameMemberIdentity(last, bucket.entry) && buckets.some(item => item.left > 0 && !sameMemberIdentity(item.entry, bucket.entry))) {
                continue;
            }
            result.push(bucket.entry);
            bucket.left -= 1;
            remaining -= 1;
            progressed = true;
        }
        if (!progressed) break;
    }
    return result;
}

function fixedPick(pool, runtime) {
    const entries = validEntries(pool, runtime);
    const sequence = buildFixedSequence(entries, !!pool.random?.noConsecutive);
    if (!sequence.length) return null;
    const idx = runtime.fixedCursor % sequence.length;
    runtime.fixedCursor = (idx + 1) % sequence.length;
    return sequence[idx];
}

function randomCandidates(pool, runtime, active, readCooldown) {
    const blocked = [];
    const lastIdentity = lastPickIdentity(runtime.lastPick);
    let candidates = active.filter(e => {
        const identity = memberIdentity(e);
        const streakBlocked = pool.random?.noConsecutive && lastIdentity === identity && active.length > 1;
        if (streakBlocked) blocked.push({ entry: e, reason: 'noConsecutive' });
        return !streakBlocked;
    });
    if (!candidates.length) candidates = active;

    const ready = candidates.filter(e => {
        const onCooldown = readCooldown(e) > 0;
        if (onCooldown) blocked.push({ entry: e, reason: 'cooldown' });
        return !onCooldown;
    });
    const resetCooldowns = candidates.length > 0 && !ready.length;
    const usable = resetCooldowns ? candidates : ready;
    let pityWinner = null;
    let longestStreak = 0;
    for (const entry of usable) {
        const misses = toInt(runtime.missStreaks?.[entry.id]);
        if (pityRemainingRounds(entry, runtime) === 0 && misses > longestStreak) {
            pityWinner = entry;
            longestStreak = misses;
        }
    }
    return { usable, blocked, pityWinner, resetCooldowns };
}

export function pityRemainingRounds(entry, runtime) {
    const threshold = toInt(entry.pityTurns);
    return threshold > 0 ? Math.max(0, threshold - toInt(runtime.missStreaks?.[entry.id])) : null;
}

export function previewRandomCandidates(pool, runtime, entries) {
    return randomCandidates(pool, runtime, entries, entry =>
        remainingCooldown(runtime, String(entry.id || '').trim(), entry.cooldownTurns));
}

function randomPick(pool, runtime) {
    const active = validEntries(pool, runtime).filter(e => toInt(e.weight) > 0);
    const result = randomCandidates(pool, runtime, active, entry =>
        reconcileRuntimeCooldown(runtime, entry.id, entry.cooldownTurns));
    if (result.resetCooldowns) clearCooldowns(runtime);
    return { member: result.pityWinner || weightedPick(result.usable), blocked: result.blocked };
}

function updateMissStreaks(pool, runtime, member) {
    for (const entry of validEntries(pool, runtime)) {
        runtime.missStreaks[entry.id] = entry.id === member.id ? 0 : toInt(runtime.missStreaks[entry.id]) + 1;
    }
}

export function snapshotPickState(runtime, mode) {
    const snapshot = { turn: runtime.turn, lastPick: runtime.lastPick };
    if (mode === 'random') {
        snapshot.cooldowns = { ...runtime.cooldowns };
        snapshot.cooldownElapsed = { ...runtime.cooldownElapsed };
    } else {
        snapshot.fixedCursor = runtime.fixedCursor;
    }
    return snapshot;
}

export function pickMember(state, pool) {
    const runtime = getRuntimeScope(state);
    runtime.turn += 1;
    let member = null;
    let detail = { mode: pool.mode || 'fixed', cooldownBlocked: [] };

    if (pool.mode === 'random') {
        const result = randomPick(pool, runtime);
        member = result.member;
        detail.cooldownBlocked = result.blocked;
    } else {
        member = fixedPick(pool, runtime);
    }

    if (member) {
        runtime.lastPick = {
            memberId: member.id,
            identity: memberIdentity(member),
            requestKey: `pick|${runtime.turn}`,
        };
    }
    return { member, detail };
}

export function markRequestSuccess(state, pool, member, requestKey, options = {}) {
    const runtime = options.runtime || getRuntimeScope(state);
    reduceCooldowns(runtime);
    const cooldown = pool.mode === 'random' || options.forced === true ? toInt(member.cooldownTurns) : 0;
    runtime.cooldowns[member.id] = cooldown;
    if (cooldown > 0) runtime.cooldownElapsed[member.id] = 0;
    else delete runtime.cooldownElapsed[member.id];
    runtime.failures[member.id] = 0;
    runtime.lastPick = { memberId: member.id, identity: memberIdentity(member), requestKey };
    updateMissStreaks(pool, runtime, member);
    runtime.missStreaks[member.id] = 0;
}

export function markRequestFailure(state, member, options = {}) {
    const runtime = options.runtime || getRuntimeScope(state);
    runtime.cooldowns[member.id] = 0;
    delete runtime.cooldownElapsed[member.id];
    runtime.failures[member.id] = toInt(runtime.failures[member.id]) + 1;
    return runtime.failures[member.id];
}

export function disableMemberByFailure(state, member) {
    const runtime = getRuntimeScope(state);
    runtime.disabledByFailure[member.id] = true;
}
