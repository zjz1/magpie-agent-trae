import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createBridge, startHost, LOCAL_TOKEN } from '../bridge.mjs';
import { agent, connect } from '../trae.agent.js';
import { monitorInstallation } from '../installation.mjs';
import { startModelSync } from '../sync.mjs';

async function fixture(t, respond, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-bridge-test-'));
  const file = path.join(root, 'connection.json');
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    seen.push({ headers: req.headers, body: JSON.parse(raw), url: req.url });
    if (respond) return respond(req, res, seen.at(-1));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'fixture-ok' } }] }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const baseURL = `http://127.0.0.1:${upstream.address().port}/v1`;
  const write = patch => fs.writeFileSync(file, JSON.stringify({ version: 2, baseURL, gatewayKey: 'fixture-private',
    models: [{ id: 'fixture/first', name: 'First', context: 128000 }, { id: 'fixture/second', name: 'Second' }, { id: 'group/fixture', name: 'Group' }], ...patch }));
  write();
  const bridge = createBridge({ file, port: 0, traeSessionSource: false, ...options });
  const address = await bridge.listen();
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await bridge.close(); upstream.closeAllConnections(); await new Promise(r => upstream.close(r));
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const send = (body = {}, init = {}) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST', ...init, headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'content-type': 'application/json', ...init.headers },
    body: JSON.stringify({ model: 'fixture/first', messages: [{ role: 'user', content: 'fixture' }], ...body }),
  });
  return { root, file, upstream, seen, base, write, send };
}

async function unusedPort() {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function hostFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-bridge-host-test-'));
  const file = path.join(root, 'connection.json');
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    seen.push({ headers: req.headers, body: JSON.parse(raw), url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'fixture-ok' } }] }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  fs.writeFileSync(file, JSON.stringify({ version: 2, baseURL: `http://127.0.0.1:${upstream.address().port}/v1`, gatewayKey: 'fixture-private',
    models: [{ id: 'fixture/first', name: 'First' }] }));
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.stop();
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, file, upstream, seen, track: host => { hosts.push(host); return host; } };
}

function trackedBridges() {
  const bridges = [], closes = new Map();
  const factory = options => {
    const bridge = createBridge(options);
    const close = bridge.close;
    bridge.close = () => { closes.set(bridge, (closes.get(bridge) || 0) + 1); return close(); };
    bridges.push(bridge);
    return bridge;
  };
  return { bridges, closes, createBridge: factory };
}

test('Agent is connect-only so model selection belongs to Trae', () => {
  assert.equal(agent.id, 'trae-local'); assert.equal(agent.model, undefined); assert.equal(agent.effort, undefined);
  const out = connect({ gateway: { v1: 'http://127.0.0.1:3425/v1', key: 'fixture-key' }, models: [] });
  assert.equal(out.gatewayKey, 'fixture-key'); assert.equal(out.version, 2); assert.equal(out.model, undefined);
  assert.throws(() => connect({ gateway: {}, model: {} }));
});

test('Agent and installed plugin use the same embedded official Trae icon', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const bytes = fs.readFileSync(new URL('../assets/trae.svg', import.meta.url));
  assert.equal(agent.icon, `data:image/svg+xml;base64,${bytes.toString('base64')}`);
  assert.equal(pkg.magpie.icon, agent.icon);
});

test('an unlisted Trae build keeps local forwarding and usage but skips catalog access', async context => {
  const local = await fixture(context, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
  }, { nativeSync: false, catalogMonitor: true });
  fs.writeFileSync(path.join(local.root, 'product.json'), JSON.stringify({ applicationName: 'trae-cn', appVersion: '3.4.99' }));
  const detectClient = monitorInstallation({ platform: 'win32', app: local.root });
  let catalogCalls = 0;
  const monitor = startModelSync({
    paths: { control: local.file, status: path.join(local.root, 'sync-status.json') },
    detectClient, bridgeListening: () => true, syncExistingModels: true,
    apiFactory: () => { catalogCalls++; throw new Error('unexpected_catalog_access'); },
  });
  try {
    await monitor.ready;
    const reply = await local.send();
    assert.equal(reply.status, 200);
    await reply.text();
    const health = await (await fetch(local.base + '/health')).json();
    assert.equal(health.sync.version, '3.4.99');
    assert.equal(health.sync.code, 'trae_version_unsupported');
    assert.equal(health.sync.state, 'manual');
    assert.equal(health.usage.withUsage, 1);
    assert.equal(health.received, 1);
    assert.equal(catalogCalls, 0);
  } finally { await monitor.stop(); }
});

test('health identifies a single-model sync without exposing the selected ID', async context => {
  const local = await fixture(context, null, { nativeSync: false, catalogMonitor: true });
  fs.writeFileSync(path.join(local.root, 'sync-status.json'), JSON.stringify({ state: 'managed',
    scope: 'single', updated: 1, syncManagedModelId: 'fixture/private' }));
  const health = await (await fetch(local.base + '/health')).json();
  assert.equal(health.sync.scope, 'single');
  assert.equal(health.sync.updated, 1);
  assert.equal(health.sync.syncManagedModelId, undefined);
});

test('health exposes the current manual sync reason instead of stale state', async t => {
  const f = await fixture(t, null, { nativeSync: false, catalogMonitor: true });
  fs.writeFileSync(path.join(f.root, 'sync-status.json'), JSON.stringify({ state: 'manual',
    code: 'trae_version_unsupported', models: 3, version: '3.4.38', catalogChanged: true,
    desiredRevision: 'a'.repeat(64), updatedAt: new Date().toISOString() }));
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.sync.state, 'manual');
  assert.equal(health.sync.code, 'trae_version_unsupported');
  assert.equal(health.sync.models, 3);
  assert.equal(health.sync.version, '3.4.38');
  assert.equal(health.sync.catalogChanged, true);
  assert.equal(health.sync.desiredRevision, 'a'.repeat(64));
  const response = await f.send({ model: 'fixture/second' });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(f.seen.at(-1).body.model, 'fixture/second');
});

test('preserves the model chosen in Trae, messages, images, tools and reasoning', async t => {
  const f = await fixture(t);
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'fixture' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }];
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }];
  const r = await f.send({ messages, tools, reasoning_effort: 'high' });
  assert.equal(r.status, 200); await r.json();
  assert.deepEqual(f.seen[0].body, { model: 'fixture/first', messages, tools, reasoning_effort: 'high' });
  assert.equal(f.seen[0].headers.authorization, 'Bearer fixture-private');
  assert.equal(f.seen[0].url, '/v1/chat/completions');
});

test('does not forward Trae cloud headers, cookies, forwarding chains or caller key', async t => {
  const f = await fixture(t);
  const r = await f.send({}, { headers: { 'x-forwarded-for': 'fc00::1', 'x-real-ip': '1.2.3.4',
    'acl-token': 'fixture-cloud', cookie: 'fixture-cookie', 'x-magpie-conversation': 'session-1' } });
  await r.text();
  for (const name of ['x-forwarded-for', 'x-real-ip', 'acl-token', 'cookie']) assert.equal(f.seen[0].headers[name], undefined);
  assert.equal(f.seen[0].headers['x-magpie-session'], 'session-1');
  assert.equal(f.seen[0].headers['x-magpie-conversation'], undefined);
});

test('uses explicit session IDs, isolates identical openings and reports only the header name', async t => {
  const f = await fixture(t, undefined, { sessionAttribution: false });
  for (const [headers, expected, source] of [
    [{ 'x-magpie-session': 'one', 'x-conversation-id': 'different' }, 'one', 'x-magpie-session'],
    [{ 'x-session-id': 'two' }, 'two', 'x-session-id'],
    [{ 'x-conversation-id': 'one' }, 'one', 'x-conversation-id'],
    [{ 'x-session-id': 'x'.repeat(129), 'x-request-id': 'unique-request' }, undefined, null],
    [{ 'x-session-id': 'not a session' }, undefined, null],
    [{}, undefined, null],
  ]) {
    await (await f.send({}, { headers })).text();
    assert.equal(f.seen.at(-1).headers['x-magpie-session'], expected);
    const health = await (await fetch(f.base + '/health')).json();
    assert.equal(health.lastRequest.sessionHeader, source);
    assert.equal(health.lastRequest.sessionSource, source ? 'header' : 'none');
    assert.equal(health.lastRequest.session, undefined);
  }
});

test('attributes generated Trae sessions across a growing conversation', async t => {
  const f = await fixture(t);
  const first = [{ role: 'user', content: 'generated-alpha' }];
  const second = [...first, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'generated-beta' }];
  await (await f.send({ messages: first })).text();
  const id = f.seen[0].headers['x-magpie-session'];
  assert.match(id, /^trae-[a-f0-9]{24}$/);
  let health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.lastRequest.sessionHeader, null);
  assert.equal(health.lastRequest.sessionSource, 'first-user');
  assert.equal(health.lastRequest.userMessages, 1);
  await (await f.send({ messages: second })).text();
  assert.equal(f.seen[1].headers['x-magpie-session'], id);
  health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.lastRequest.sessionSource, 'continuation');
  assert.equal(health.lastRequest.userMessages, 2);
  await (await f.send({ messages: [{ role: 'user', content: 'generated-gamma' }] })).text();
  assert.notEqual(f.seen[2].headers['x-magpie-session'], id);
});

test('uses explicit conversation IDs from the request body', async t => {
  const f = await fixture(t);
  await (await f.send({ initial_user_message_id: '6b1256c2c98c08db4244b46d' })).text();
  assert.equal(f.seen[0].headers['x-magpie-session'], 'trae-6b1256c2c98c08db4244b46d');
  let health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.lastRequest.sessionHeader, null);
  assert.equal(health.lastRequest.sessionSource, 'body');
  await (await f.send({ metadata: { conversation_id: 'chat-42' } })).text();
  assert.equal(f.seen[1].headers['x-magpie-session'], 'trae-chat-42');
});

test('adds stream usage and reports token counts without changing the stream', async t => {
  const chunks = ['data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"calc","arguments":"{\\"n\\":"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"2}"}}]}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":2}}}\n\ndata: [DONE]\n\n'];
  const f = await fixture(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of chunks) { res.write(chunk); await delay(5); } res.end();
  });
  const response = await f.send({ stream: true, stream_options: { continuous_usage_stats: true } });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), chunks.join(''));
  assert.deepEqual(f.seen[0].body.stream_options, { continuous_usage_stats: true, include_usage: true });
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.usage.requests, 1); assert.equal(health.usage.withUsage, 1);
  assert.equal(health.usage.zeroUsage, 0); assert.equal(health.usage.promptTokens, 4);
  assert.equal(health.usage.completionTokens, 3); assert.equal(health.usage.cacheReadTokens, 2);
  assert.equal(health.lastRequest.usageRequested, true); assert.equal(health.lastRequest.usage.promptTokens, 4);
});

test('completes a tool-call stream that ends without finish_reason or [DONE]', async t => {
  const prefix = [
    'data: {"id":"chatcmpl-tail","created":123,"model":"fixture/first","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-tail","created":123,"model":"fixture/first","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"calc","arguments":"{\\"n\\":"}}]},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-tail","created":123,"model":"fixture/first","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"2}"}}]},"finish_reason":null}]}\n\n',
  ].join('');
  const f = await fixture(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of [prefix.slice(0, 80), prefix.slice(80, 190), prefix.slice(190)]) res.write(chunk);
    res.end();
  });
  const response = await f.send({ stream: true });
  const text = await response.text();
  assert.ok(text.startsWith(prefix));
  const appended = text.slice(prefix.length).trimEnd().split('\n\n');
  assert.equal(appended.length, 2);
  const finish = JSON.parse(appended[0].replace(/^data:\s*/, ''));
  assert.equal(finish.id, 'chatcmpl-tail');
  assert.equal(finish.model, 'fixture/first');
  assert.equal(finish.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(finish.choices[0].delta, {});
  assert.equal(appended[1], 'data: [DONE]');
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.streamRepair.inspected, 1);
  assert.equal(health.streamRepair.repaired, 1);
  assert.equal(health.streamRepair.repairedFinish, 1);
  assert.equal(health.streamRepair.repairedDone, 1);
  assert.equal(health.lastRequest.streamRepair.state, 'repaired_finish');
  assert.equal(health.lastRequest.streamRepair.toolArgumentsComplete, true);
});

test('adds only [DONE] when a finish_reason ended the stream without a terminator', async t => {
  const chunk = 'data: {"id":"chatcmpl-done","created":123,"model":"fixture/first","choices":[{"index":0,"delta":{"content":"fixture"},"finish_reason":"stop"}]}\n\n';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk);
    res.end();
  });
  const text = await (await f.send({ stream: true })).text();
  assert.equal(text, `${chunk}data: [DONE]\n\n`);
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.lastRequest.streamRepair.state, 'repaired_done');
  assert.equal(health.lastRequest.streamRepair.addedFinish, false);
  assert.equal(health.lastRequest.streamRepair.addedDone, true);
});

test('inserts a missing finish_reason before an existing [DONE]', async t => {
  const prefix = 'data: {"id":"chatcmpl-before-done","created":123,"model":"fixture/first","choices":[{"index":0,"delta":{"content":"fixture"},"finish_reason":null}]}\n\n' +
    'data: {"id":"chatcmpl-before-done","created":123,"model":"fixture/first","choices":[{"index":0,"delta":{},"finish_reason":null}]}\n\n';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(prefix);
    res.end('data: [DONE]\n\n');
  });
  const text = await (await f.send({ stream: true })).text();
  const at = text.indexOf('data: [DONE]');
  assert.ok(at > prefix.length);
  const inserted = text.slice(prefix.length, at).trim().replace(/^data:\s*/, '');
  const finish = JSON.parse(inserted);
  assert.equal(finish.choices[0].finish_reason, 'stop');
  assert.equal(text.slice(at), 'data: [DONE]\n\n');
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.streamRepair.repaired, 1);
  assert.equal(health.streamRepair.repairedFinish, 1);
  assert.equal(health.streamRepair.repairedDone, 0);
  assert.equal(health.lastRequest.streamRepair.state, 'repaired_finish_before_done');
});

test('does not turn an ordinary text EOF into a successful stop', async t => {
  const chunk = 'data: {"choices":[{"index":0,"delta":{"content":"fixture"},"finish_reason":null}]}\n\n';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk);
    res.end();
  });
  assert.equal(await (await f.send({ stream: true })).text(), chunk);
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.streamRepair.repaired, 0);
  assert.equal(health.lastRequest.streamRepair.state, 'missing_finish');
});

test('does not mark incomplete tool arguments as finished', async t => {
  const chunk = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"calc","arguments":"{\\"n\\":"}}]},"finish_reason":null}]}\n\n';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk);
    res.end();
  });
  assert.equal(await (await f.send({ stream: true })).text(), chunk);
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.streamRepair.inspected, 1);
  assert.equal(health.streamRepair.repaired, 0);
  assert.equal(health.streamRepair.incomplete, 1);
  assert.equal(health.lastRequest.streamRepair.state, 'incomplete_tool_arguments');
  assert.equal(health.lastRequest.streamRepair.toolArgumentsComplete, false);
});

test('does not conceal an upstream error event with a synthetic finish', async t => {
  const chunk = 'data: {"error":{"message":"fixture upstream failure","type":"api_error"}}\n\n';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk);
    res.end();
  });
  assert.equal(await (await f.send({ stream: true })).text(), chunk);
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.streamRepair.repaired, 0);
  assert.equal(health.lastRequest.streamRepair.state, 'upstream_error');
});

test('does not inject stream usage when the plugin option disables it', async t => {
  const f = await fixture(t, undefined, { includeUsage: false });
  await (await f.send({ stream: true })).text();
  assert.equal(f.seen[0].body.stream_options, undefined);
});

test('Trae switches models and routing groups without modifying Magpie configuration', async t => {
  const f = await fixture(t); await (await f.send()).text();
  const original = fs.readFileSync(f.file, 'utf8');
  await (await f.send({ model: 'fixture/second' })).text();
  await (await f.send({ model: 'group/fixture' })).text();
  assert.deepEqual(f.seen.map(r => r.body.model), ['fixture/first', 'fixture/second', 'group/fixture']);
  assert.equal(fs.readFileSync(f.file, 'utf8'), original);
});

test('catalog updates immediately expose additions and refuse removed models', async t => {
  const f = await fixture(t);
  f.write({ models: [{ id: 'fixture/new', name: 'New' }] });
  assert.equal((await f.send()).status, 404);
  assert.equal((await f.send({ model: 'fixture/new' })).status, 200);
});

test('disconnect, missing control and corrupt control stop requests without fallback', async t => {
  const f = await fixture(t);
  for (const value of ['{}', '{broken', null]) {
    if (value === null) fs.unlinkSync(f.file); else fs.writeFileSync(f.file, value);
    assert.equal((await f.send()).status, 503);
  }
  assert.equal(f.seen.length, 0);
  f.write(); assert.equal((await f.send()).status, 200);
});

test('refuses a remote or recursive gateway before transmitting its credential', async t => {
  const f = await fixture(t);
  for (const baseURL of ['https://example.com/v1', `${f.base}/v1`, 'http://127.0.0.1:3425/other', 'http://user:pass@127.0.0.1:3425/v1']) {
    f.write({ baseURL }); assert.equal((await f.send()).status, 503);
  }
  assert.equal(f.seen.length, 0);
});

test('browser origins, wrong local token and rebound hosts cannot invoke models', async t => {
  const f = await fixture(t);
  assert.equal((await f.send({}, { headers: { origin: 'https://example.com' } })).status, 403);
  assert.equal((await f.send({}, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  // fetch normalizes Host; use the actual HTTP transport to exercise rebinding.
  const rebound = await new Promise((resolve, reject) => {
    const request = http.request(`${f.base}/v1/chat/completions`, { method: 'POST',
      headers: { host: 'example.com:1234', authorization: `Bearer ${LOCAL_TOKEN}` } }, res => { res.resume(); resolve(res.statusCode); });
    request.on('error', reject); request.end('{}');
  });
  assert.equal(rebound, 403);
  assert.equal(f.seen.length, 0);
});

test('Trae model discovery reflects live catalog changes without recording chat usage', async context => {
  const local = await fixture(context);
  const headers = { authorization: 'Bearer ' + LOCAL_TOKEN };
  const list = async route => {
    const response = await fetch(local.base + route, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { data } = await response.json();
    return data.map(model => [model.id, model.display_name]);
  };
  local.write({ models: [] });
  assert.deepEqual(await list('/v1/models'), []);
  local.write({ models: [{ id: 'group/demo', name: 'Demo' }, { id: 'vendor/new', name: ' ' }] });
  assert.deepEqual(await list('/models'), [['group/demo', 'Demo'], ['vendor/new', 'vendor/new']]);
  local.write({ models: [{ id: 'group/demo', name: '新名称' }] });
  assert.deepEqual(await list('/v1/models'), [['group/demo', '新名称']]);
  assert.equal((await fetch(local.base + '/models')).status, 401);
  assert.equal((await fetch(local.base + '/models', { method: 'POST', headers })).status, 405);
  const health = await (await fetch(local.base + '/health')).json();
  assert.equal(health.catalogReads, 3);
  assert.ok(Number.isFinite(Date.parse(health.lastCatalogAt)));
  assert.equal(health.chatReceived, 0);
  assert.equal(health.usage.requests, 0);
  assert.equal(local.seen.length, 0);
  await (await local.send({ model: 'group/demo' })).text();
  assert.equal((await (await fetch(local.base + '/health')).json()).chatReceived, 1);
});

test('health and complete catalog expose model metadata without gateway credentials', async t => {
  const f = await fixture(t);
  await (await f.send()).text();
  const health = await (await fetch(`${f.base}/health`)).json();
  assert.equal(health.connected, true); assert.equal(health.models.length, 3); assert.equal(health.requests, 1);
  assert.equal(health.usage.requests, 1); assert.equal(health.usage.zeroUsage, 1);
  assert.ok(!JSON.stringify(health).includes('fixture-private'));
  const catalog = await (await fetch(`${f.base}/v1/models`, { headers: { authorization: `Bearer ${LOCAL_TOKEN}` } })).json();
  assert.equal(catalog.data[0].id, 'fixture/first'); assert.equal(catalog.data[0].context_length, 128000);
  assert.equal(catalog.data.length, 3);
});

test('preserves upstream error status and content', async t => {
  const f = await fixture(t, (_req, res) => { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' }); res.end('{"error":{"message":"fixture quota"}}'); });
  const r = await f.send(); assert.equal(r.status, 429); assert.equal(r.headers.get('retry-after'), '3');
  assert.equal((await r.json()).error.message, 'fixture quota');
});

test('invalid JSON, unexpected model and oversized body never reach Magpie', async t => {
  const f = await fixture(t, undefined, { maxBodyBytes: 300 });
  assert.equal((await f.send({ model: 'other' })).status, 404);
  assert.equal((await f.send({ messages: 'bad' })).status, 400);
  assert.equal((await f.send({ extra: 'x'.repeat(400) })).status, 413);
  const r = await fetch(`${f.base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${LOCAL_TOKEN}` }, body: '{bad' });
  assert.equal(r.status, 400); assert.equal(f.seen.length, 0);
});

test('unknown endpoints and unsupported methods are refused', async t => {
  const f = await fixture(t);
  const headers = { authorization: `Bearer ${LOCAL_TOKEN}` };
  assert.equal((await fetch(`${f.base}/v1/unknown`, { headers })).status, 404);
  assert.equal((await fetch(`${f.base}/v1/chat/completions`, { headers })).status, 405);
});

test('invalid credential bytes fail before creating an upstream request', async t => {
  const f = await fixture(t);
  f.write({ gatewayKey: 'bad\u0000key' });
  assert.equal((await f.send()).status, 503);
  assert.equal(f.seen.length, 0);
});

test('unavailable gateway returns a bounded error', async t => {
  const f = await fixture(t);
  await new Promise(r => f.upstream.close(r));
  const r = await f.send(); assert.equal(r.status, 502); assert.match((await r.json()).error.message, /Magpie/);
});

test('client cancellation closes its upstream stream', async t => {
  let closed; const cancelled = new Promise(resolve => { closed = resolve; });
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: {"fixture":1}\n\n'); res.on('close', closed);
  });
  const control = new AbortController();
  const r = await f.send({ stream: true }, { signal: control.signal });
  await r.body.getReader().read(); control.abort();
  await Promise.race([cancelled, delay(1000).then(() => { throw new Error('Upstream stream was not cancelled'); })]);
});

test('a resident host retries when a short-lived CLI host holds the port', async t => {
  const f = await fixture(t);
  const blocker = http.createServer(); blocker.listen(0, '127.0.0.1'); await once(blocker, 'listening');
  const port = blocker.address().port;
  const host = startHost({ file: f.file, port, retryMs: 20 }); await host.ready;
  t.after(() => host.stop());
  await new Promise(r => blocker.close(r));
  let status;
  for (let i = 0; i < 30; i++) {
    try { status = await (await fetch(`http://127.0.0.1:${port}/health`)).json(); break; } catch { await delay(20); }
  }
  assert.equal(status?.name, 'magpie-trae');
});

test('a listening host recovers after an unexpected close without duplicate instances', async t => {
  const f = await hostFixture(t);
  const port = await unusedPort();
  const tracked = trackedBridges();
  const host = f.track(startHost({ file: f.file, port, retryMs: 20, nativeSync: false, traeSessionSource: false, createBridge: tracked.createBridge }));
  await host.ready;
  assert.equal(host.listening(), true);
  assert.equal(tracked.bridges.length, 1);
  const first = tracked.bridges[0];
  assert.equal(first.server.listening, true);
  await new Promise(resolve => first.server.close(resolve));
  assert.equal(host.listening(), false);
  for (let i = 0; i < 50 && !host.listening(); i++) await delay(10);
  assert.equal(host.listening(), true);
  await delay(80);
  assert.equal(tracked.bridges.length, 2);
  assert.equal(tracked.closes.get(first), 1);
  assert.equal(first.server.listening, false);
  const second = tracked.bridges[1];
  assert.notEqual(second, first);
  assert.equal(second.server.listening, true);
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${LOCAL_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fixture/first', messages: [{ role: 'user', content: 'fixture' }] }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(f.seen.at(-1).body.model, 'fixture/first');
});

test('listening stays false through contention and stop prevents revival', async t => {
  const f = await hostFixture(t);
  const blocker = http.createServer();
  blocker.listen(0, '127.0.0.1'); await once(blocker, 'listening');
  const port = blocker.address().port;
  const tracked = trackedBridges();
  const host = f.track(startHost({ file: f.file, port, retryMs: 40, nativeSync: false, traeSessionSource: false, createBridge: tracked.createBridge }));
  await host.ready;
  assert.equal(host.listening(), false);
  assert.equal(tracked.closes.get(tracked.bridges[0]), 1);
  await new Promise(resolve => blocker.close(resolve));
  for (let i = 0; i < 100 && !host.listening(); i++) await delay(10);
  assert.equal(host.listening(), true);
  assert.ok(tracked.bridges.length >= 2);
  assert.equal(tracked.bridges.filter(instance => instance.server.listening).length, 1);
  for (const instance of tracked.bridges.slice(0, -1)) assert.equal(tracked.closes.get(instance), 1);
  const live = tracked.bridges.at(-1);
  assert.equal(live.server.listening, true);
  const count = tracked.bridges.length;
  await Promise.all([host.stop(), host.stop()]);
  await host.stop();
  assert.equal(host.listening(), false);
  assert.equal(live.server.listening, false);
  assert.equal(tracked.closes.get(live), 1);
  await delay(120);
  assert.equal(host.listening(), false);
  assert.equal(tracked.bridges.length, count);
});

test('stop concurrent with startup is idempotent and does not revive', async t => {
  const f = await hostFixture(t);
  const port = await unusedPort();
  const tracked = trackedBridges();
  const host = f.track(startHost({ file: f.file, port, retryMs: 10, nativeSync: false, traeSessionSource: false, createBridge: tracked.createBridge }));
  const ready = host.ready;
  const stopping = Promise.all([host.stop(), host.stop()]);
  assert.equal(host.listening(), false);
  await Promise.all([ready, stopping]);
  await host.stop();
  assert.equal(host.listening(), false);
  assert.equal(tracked.bridges.length, 1);
  assert.equal(tracked.bridges[0].server.listening, false);
  assert.equal(tracked.closes.get(tracked.bridges[0]), 1);
  await delay(60);
  assert.equal(host.listening(), false);
  assert.equal(tracked.bridges.length, 1);
  const probe = http.createServer();
  probe.listen(port, '127.0.0.1'); await once(probe, 'listening');
  await new Promise(resolve => probe.close(resolve));
});

test('stop during an unexpected-close retry delay prevents revival', async t => {
  const f = await hostFixture(t);
  const port = await unusedPort();
  const tracked = trackedBridges();
  const host = f.track(startHost({ file: f.file, port, retryMs: 50, nativeSync: false, traeSessionSource: false, createBridge: tracked.createBridge }));
  await host.ready;
  const first = tracked.bridges[0];
  await new Promise(resolve => first.server.close(resolve));
  assert.equal(host.listening(), false);
  await Promise.all([host.stop(), host.stop()]);
  assert.equal(host.listening(), false);
  assert.equal(tracked.closes.get(first), 1);
  await delay(100);
  assert.equal(host.listening(), false);
  assert.equal(tracked.bridges.length, 1);
  assert.equal(first.server.listening, false);
});

test('stop while the port is blocked cancels pending retries', async t => {
  const f = await hostFixture(t);
  const blocker = http.createServer();
  blocker.listen(0, '127.0.0.1'); await once(blocker, 'listening');
  const port = blocker.address().port;
  const tracked = trackedBridges();
  const host = f.track(startHost({ file: f.file, port, retryMs: 30, nativeSync: false, traeSessionSource: false, createBridge: tracked.createBridge }));
  await host.ready;
  assert.equal(host.listening(), false);
  const count = tracked.bridges.length;
  await Promise.all([host.stop(), host.stop()]);
  await new Promise(resolve => blocker.close(resolve));
  await delay(90);
  assert.equal(host.listening(), false);
  assert.equal(tracked.bridges.length, count);
  const probe = http.createServer();
  probe.listen(port, '127.0.0.1'); await once(probe, 'listening');
  await new Promise(resolve => probe.close(resolve));
});
