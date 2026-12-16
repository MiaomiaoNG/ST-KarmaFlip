// node tests/native-reasoning.mjs [path to SillyTavern/public]
// Uses the installed host's parsers and a memory-only transport.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = process.argv[2] || path.resolve(root, '../../../../public');
const read = file => readFileSync(path.join(host, 'scripts', file), 'utf8');
const openai = read('openai.js');
function declaration(text, name) {
    const start = text.indexOf('export ' + name);
    const body = text.slice(start + 7);
    const end = body.search(/^\};?\r?$/m);
    assert.ok(start >= 0 && end > 0, name);
    return body.slice(0, end + 1);
}

const settings = { chat_completion_source: 'openai', show_thoughts: true };
const ctx = { chatCompletionSettings: settings };
const requests = [];
let replies = [];
let id = 0;
const env = vm.createContext({
    oai_settings: settings, main_api: 'openai', SillyTavern: { getContext: () => ctx },
    URL, Headers, performance, DOMException, setTimeout, clearTimeout, location: new URL('https://test.invalid/'),
    makeId: () => String(++id), getRuntimeScope: () => ({}), pushLog() {},
    markRequestSuccess() {}, markRequestFailure: () => 1, clearTauriRequestObservations() {},
    recordPluginError: name => assert.fail(name),
    fetch: async (url, init) => {
        requests.push({ url, body: JSON.parse(init.body), source: settings.chat_completion_source,
            headers: init.headers });
        assert.ok(replies.length, 'unexpected fetch');
        return replies.shift();
    },
});
env.window = env;
const runtime = readFileSync(path.join(root, 'src/runtime_hook.js'), 'utf8')
    .replace(/^import .*$/gm, '').replace(/^export /gm, '');
vm.runInContext([
    declaration(openai, 'const chat_completion_sources'),
    declaration(openai, 'function getStreamingReply'),
    declaration(read('reasoning.js'), 'function extractReasoningFromData'),
].join('\n'), env);
vm.runInContext(runtime + '\nnativePresetModules = async () => ({oaiSettings: oai_settings}); bindRetryFetch();', env);

const member = { id: 'api', provider: 'open', apiUrl: 'https://example.invalid/v1', key: 'test', model: 'test-model' };
const endpoint = '/api/backends/chat-completions/generate';
function send(stream = true, include) {
    ctx.streamingProcessor = stream ? { isFinished: false, isStopped: false } : null;
    const controller = new AbortController();
    const state = { failure: { retryCount: 1, retryDelaySeconds: 0 } };
    const picked = { member, detail: { mode: 'random' } };
    const body = { stream, messages: [], type: 'normal', include_reasoning: include };
    env.patchGenerateData(body, member);
    body.karmaflip_trace_id = env.startPendingRequest(state, {}, picked, member, 'normal', 1, true, true, stream, include);
    const result = env.fetch(endpoint, { signal: controller.signal, body: JSON.stringify(body) });
    return { result, controller, processor: ctx.streamingProcessor };
}
const sse = () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
function restored(source = 'openai') {
    assert.equal(settings.chat_completion_source, source);
    assert.equal(Object.hasOwn(settings, 'toJSON'), false);
    assert.equal(Object.getOwnPropertyDescriptor(settings, 'chat_completion_source').writable, true);
    assert.equal(vm.runInContext('activeStreamingSource', env), null);
    assert.equal(vm.runInContext('activeJsonSource', env), null);
}
for (const [provider, route, parser] of [['open', 'openai', 'custom'], ['gemini', 'makersuite', 'makersuite'], ['claude', 'claude', 'claude']]) {
    assert.equal(env.providerSource(provider), route);
    assert.equal(env.providerParsingSource(provider), parser);
    env.__TAURITAVERN__ = true;
    assert.equal(env.providerParsingSource(provider), route);
    delete env.__TAURITAVERN__;
    assert.equal(env.providerParsingSource(provider, true), route);
}
const response = sse();
replies = [new Response('failed', { status: 503 }), response];
const first = send();
assert.equal(await first.result, response);
assert.equal(response.bodyUsed, false);
assert.equal(requests.length, 2);
for (const [index, { url, body, source }] of requests.entries()) {
    assert.equal(url, endpoint);
    assert.equal(source, 'openai');
    assert.deepEqual(body, { stream: true, messages: [], type: 'normal', chat_completion_source: 'openai',
        reverse_proxy: member.apiUrl, proxy_password: member.key, model: member.model,
        ...(index === 0 ? { karmaflip_trace_id: '1' } : {}) });
}
const state = { reasoning: '' };
const chunk = delta => env.getStreamingReply({ choices: [{ delta }] }, state);
assert.equal(chunk({ reasoning_content: 'a' }), '');
env.finishStreamingSource(); // Unrelated background end.
assert.equal(chunk({ reasoning: 'b', content: 'answer' }), 'answer');
settings.show_thoughts = false;
assert.equal(chunk({ reasoning: 'hidden' }), '');
assert.equal(state.reasoning, 'ab');
assert.deepEqual(JSON.parse(JSON.stringify({ oai_settings: settings })).oai_settings,
    { chat_completion_source: 'openai', show_thoughts: false });
settings.show_thoughts = true;
first.processor.isFinished = true;
env.finishStreamingSource();
restored();
const baseline = { reasoning: '' };
env.getStreamingReply({ choices: [{ delta: { reasoning_content: 'a' } }] }, baseline);
assert.equal(baseline.reasoning, '');
settings.chat_completion_source = 'custom';
replies = [sse()];
const custom = send();
await custom.result;
assert.equal(Object.hasOwn(settings, 'toJSON'), false);
assert.equal(Object.getOwnPropertyDescriptor(settings, 'chat_completion_source').value, 'custom');
assert.equal(requests.at(-1).body.chat_completion_source, 'openai');
assert.equal(chunk({ reasoning_content: 'c' }), '');
assert.equal(state.reasoning, 'abc');
custom.controller.abort();
restored('custom');
settings.chat_completion_source = 'openai';

for (const action of ['abort', 'error', 'custom', 'claude']) {
    replies = [sse()];
    const turn = send();
    await turn.result;
    assert.equal(settings.chat_completion_source, 'custom');
    if (action === 'error') {
        turn.processor.isStopped = true;
        env.finishStreamingSource();
    } else {
        if (action !== 'abort') settings.chat_completion_source = action;
        turn.controller.abort();
    }
    restored(['custom', 'claude'].includes(action) ? action : 'openai');
    settings.chat_completion_source = 'openai';
}
let resolve;
replies = [new Promise(done => { resolve = done; }), sse()];
const old = send();
const current = send();
await current.result;
resolve(sse());
await old.result;
old.controller.abort();
assert.equal(settings.chat_completion_source, 'custom');
current.controller.abort();
restored();

replies = [sse()];
const changed = send();
settings.chat_completion_source = 'claude';
await changed.result;
assert.equal(settings.chat_completion_source, 'claude');
changed.controller.abort();
restored('claude');
const json = { choices: [{ message: { reasoning_content: 'native' } }] };
const tick = () => new Promise(done => setTimeout(done, 5));
const formats = [
    ['open', 'custom', json],
    ['open', 'custom', { choices: [{ message: { reasoning: 'native' } }] }],
    ['gemini', 'makersuite', { responseContent: { parts: [{ thought: true, text: 'native' }] } }],
    ['claude', 'claude', { content: [{ type: 'thinking', thinking: 'native' }] }],
];
for (const [provider, parser, payload] of formats) {
    member.provider = provider;
    for (const source of ['custom', 'openai', 'makersuite', 'claude']) {
        settings.chat_completion_source = source;
        const reply = Response.json(payload);
        replies = [new Response('failed', { status: 503 }), reply];
        const turn = send(false);
        assert.equal(await turn.result, reply);
        restored(source);
        assert.equal(requests.at(-1).body.chat_completion_source, env.providerSource(provider));
        const data = await reply.json();
        await Promise.resolve();
        assert.deepEqual(data, payload);
        assert.equal(settings.chat_completion_source, parser);
        assert.equal(env.extractReasoningFromData(data), 'native');
        assert.equal(JSON.parse(JSON.stringify(settings)).chat_completion_source, source);
        assert.equal(Object.hasOwn(reply, 'json'), false);
        await tick();
        restored(source);
    }
}
member.provider = 'open';
for (const action of ['abort', 'changed', 'write', 'invalid', 'clear']) {
    settings.chat_completion_source = 'openai';
    replies = [action === 'invalid' ? new Response('{') : Response.json(json)];
    const turn = send(false);
    const reply = await turn.result;
    if (action === 'changed') settings.chat_completion_source = 'claude';
    if (action === 'invalid') await assert.rejects(reply.json());
    else await reply.json();
    if (action === 'abort') turn.controller.abort();
    if (action === 'clear') env.clearRuntimeHookState();
    if (action === 'write') settings.chat_completion_source = 'claude';
    if (action === 'abort' || action === 'clear') restored();
    await tick();
    restored(['changed', 'write'].includes(action) ? 'claude' : 'openai');
}
settings.chat_completion_source = 'openai';
replies = [Response.json(json)];
const stale = await send(false).result;
env.clearRuntimeHookState();
await stale.json();
restored();
for (const [provider, parser, payload] of formats) {
    member.provider = provider;
    member.model = provider === 'gemini' ? 'gemini-4-neon' : provider === 'claude' ? 'proxy/claude-sonnet-4-5' : 'test-model';
    const frame = provider === 'gemini' ? { candidates: [{ content: payload.responseContent }] }
        : provider === 'claude' ? { delta: { thinking: 'native' } } : { choices: [{ delta: payload.choices[0].message }] };
    for (const source of ['custom', 'openai', 'makersuite', 'claude']) {
        for (const stream of [true, false]) for (const include of [true, false]) {
            settings.chat_completion_source = source;
            settings.show_thoughts = !include;
            const response = stream ? sse() : Response.json(payload);
            replies = [new Response('failed', { status: 503 }), response];
            const turn = send(stream, include);
            assert.equal(await turn.result, response);
            assert.equal(response.bodyUsed, false);
            for (const request of requests.slice(-2)) {
                assert.equal(request.body.model, member.model);
                assert.equal(request.headers, undefined, 'no extra headers on initial request or retry');
            }
            const state = { reasoning: '' };
            if (stream) env.getStreamingReply(frame, state);
            else state.reasoning = env.extractReasoningFromData(await response.json());
            assert.equal(settings.chat_completion_source, parser);
            assert.equal(state.reasoning, include ? 'native' : '');
            assert.equal(JSON.parse(JSON.stringify(settings)).show_thoughts, !include);
            turn.controller.abort();
            assert.equal(settings.show_thoughts, !include);
            restored(source);
        }
    }
}
for (const retry of [false, true]) {
    let writer;
    const live = new Response(new ReadableStream({ start(controller) { writer = controller; } }),
        { headers: { 'content-type': 'application/json' } });
    let clones = 0;
    live.clone = () => { clones++; throw new Error('unexpected stream clone'); };
    replies = retry ? [new Response('failed', { status: 503 }), live] : [live];
    const turn = send();
    try {
        assert.equal(await turn.result, live);
        assert.equal(clones, 0);
        assert.equal(live.body.locked || live.bodyUsed, false);
        writer.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        writer.close();
        assert.equal(await live.text(), 'data: [DONE]\n\n');
    } finally {
        turn.controller.abort();
    }
}
replies = [Response.json({ error: { message: 'retry' } }), Response.json({ ok: true })];
const jsonTurn = send(false);
assert.deepEqual(await (await jsonTurn.result).json(), { ok: true });
jsonTurn.controller.abort();
console.log('PASS native routing, retry, reasoning, isolation, save, end, abort, error, mislabeled streams and non-streaming');
