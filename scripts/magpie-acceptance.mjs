// Real Magpie executable + real Bun host, in disposable homes and local fixtures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { LOCAL_TOKEN } from '../bridge.mjs';
import { fetchTraeUsage } from '../usage.mjs';

const exec = promisify(execFile);
const repo = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const windows = process.platform === 'win32';
const plugin = path.resolve(process.env.MAGPIE_TEST_PACKAGE || repo);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-trae-acceptance-'));
const magpie = process.env.MAGPIE_BIN || (windows ? path.join(process.env.LOCALAPPDATA, 'Programs/Magpie/Magpie.exe') : 'magpie');
const bun = process.env.MAGPIE_BUN || (windows ? path.join(os.homedir(), '.cache/magpie/bun/1.4.4/magpie-bun.exe') : 'bun');
const freePort = async () => {
  const server = net.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
};
const gatewayPort = await freePort(), bridgePort = await freePort();
const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: path.join(root, 'AppData/Roaming'),
  LOCALAPPDATA: path.join(root, 'AppData/Local'), XDG_CONFIG_HOME: path.join(root, '.config'),
  XDG_CACHE_HOME: path.join(root, '.cache'), XDG_STATE_HOME: path.join(root, '.state'),
  MAGPIE_ADDR: `127.0.0.1:${gatewayPort}`, MAGPIE_NO_ACCOUNTS: '1', MAGPIE_BUN: bun };
if (!windows) {
  delete env.APPDATA;
  delete env.LOCALAPPDATA;
}
const run = async args => {
  try { return await exec(magpie, args, { cwd: root, env, windowsHide: true, timeout: 90000, maxBuffer: 2 << 20 }); }
  catch (e) { throw new Error(`magpie ${args.slice(0, 2).join(' ')}: ${e.stderr || e.message}`); }
};
const until = async (predicate, label) => {
  for (let i = 0; i < 150; i++) { if (await predicate()) return; await delay(200); }
  throw new Error(`Timed out: ${label}`);
};
const records = [], checks = [];
const pass = label => { checks.push(label); console.log(`PASS: ${label}`); };
const fixture = http.createServer(async (req, res) => {
  if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return; }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw); records.push({ model: body.model, stream: body.stream, streamOptions: body.stream_options ?? null });
  assert.equal(req.headers.authorization, 'Bearer fixture-only');
  res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' });
  const withUsage = !body.stream || body.stream_options?.include_usage === true;
  const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
  if (body.stream && body.messages?.some(message => message.role === 'user' && message.content === 'missing-tail-fixture')) {
    const chunk = { id: 'fixture-tail', created: 123, model: 'fixture/second', choices: [{ index: 0,
      delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'fixture', arguments: '{"ok":true}' } }] },
      finish_reason: null }], usage };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end();
    return;
  }
  const reply = { id: 'fixture', object: 'chat.completion', model: body.model, choices: [{ index: 0,
    message: { role: 'assistant', content: `accepted-${body.model}` }, finish_reason: 'stop' }], ...(withUsage ? { usage } : {}) };
  if (body.stream) {
    const chunk = JSON.stringify({ ...reply, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: `accepted-${body.model}` }, finish_reason: 'stop' }] });
    const counted = withUsage ? `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: body.model, choices: [], usage })}\n\n` : '';
    res.end(`data: ${chunk}\n\n${counted}data: [DONE]\n\n`);
  } else res.end(JSON.stringify(reply));
});
fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
let child;
let output = '';
const base = `http://127.0.0.1:${bridgePort}`;
const health = async () => { try { return await (await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).json(); } catch { return {}; } };
const send = (stream, model = 'fixture/first', sessionHeaders = {}, messages = [{ role: 'user', content: 'fixture' }]) => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: {
  authorization: `Bearer ${LOCAL_TOKEN}`, 'content-type': 'application/json', 'x-forwarded-for': 'fc00::1', ...sessionHeaders },
  body: JSON.stringify({ model, stream, messages }) });
const control = path.join(root, '.config/magpie-trae/connection.json');
try {
  const data = windows ? path.join(env.APPDATA, 'Trae CN') : path.join(root, 'Library/Application Support/Trae CN');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(path.join(root, '.config/magpie'), { recursive: true });
  fs.mkdirSync(path.dirname(control), { recursive: true });
  const original = '{\n  "userNote": "retain fixture setting"\n}\n';
  fs.writeFileSync(control, original);
  fs.writeFileSync(path.join(root, '.config/magpie/providers.json'), JSON.stringify({ providers: [{
    id: 'fixture', name: 'Fixture', key: 'fixture-only', chat: `http://127.0.0.1:${fixture.address().port}/v1`, models: ['first', 'second'],
  }] }));
  env.TRAE_APP = path.join(root, 'fixture-trae');
  fs.mkdirSync(env.TRAE_APP);
  fs.writeFileSync(path.join(env.TRAE_APP, 'product.json'), JSON.stringify({ applicationName: 'trae-cn', appVersion: '3.4.99' }));
  await run(['plugin', 'add', plugin]);
  await run(['plugin', 'options', plugin, JSON.stringify({ port: bridgePort, syncManagedModelId: 'fixture/first',
    syncExistingModels: false })]);
  const listed = await run(['ls']); assert.match(listed.stdout, /Trae/);
  pass('Magpie discovers the official Agent descriptor');
  const libraryRoot = path.join(root, '.config/magpie/library');
  const rule = path.join(root, '.trae-cn/user_rules/magpie.md');
  const mcp = path.join(data, 'User/mcp.json');
  const skill = path.join(root, '.trae-cn/skills/acceptance-skill/SKILL.md');
  for (const file of [rule, mcp, path.join(libraryRoot, 'skills/acceptance-skill/SKILL.md')]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(rule, '# Existing user rule\n');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { existing: { command: 'existing-user-server' } }, userNote: 'keep' }));
  fs.writeFileSync(path.join(libraryRoot, 'skills/acceptance-skill/SKILL.md'), '---\nname: acceptance-skill\ndescription: Isolated acceptance fixture.\n---\nMAGPIE_SKILL_E2E\n');
  fs.writeFileSync(path.join(root, '.config/magpie/library.json'), JSON.stringify({
    instructions: { agents: [] }, mcp: [], skills: [{ name: 'acceptance-skill', agents: ['trae-local'] }], copySkills: true,
  }));
  const sharedRule = path.join(root, 'shared-rule.md'); fs.writeFileSync(sharedRule, 'MAGPIE_RULE_E2E');
  await run(['library', 'instructions', 'set', sharedRule]);
  await run(['library', 'instructions', 'agents', 'trae-local']);
  if (windows) await run(['library', 'mcp', 'add', 'acceptance-server', 'http://127.0.0.1:9/mcp', 'agents=trae-local']);
  await run(['library', 'sync']);
  assert.match(fs.readFileSync(rule, 'utf8'), /MAGPIE_RULE_E2E/);
  assert.match(fs.readFileSync(rule, 'utf8'), /Existing user rule/);
  assert.match(fs.readFileSync(skill, 'utf8'), /MAGPIE_SKILL_E2E/);
  const servers = JSON.parse(fs.readFileSync(mcp));
  if (windows) assert.equal(servers.mcpServers['acceptance-server'].url, 'http://127.0.0.1:9/mcp');
  assert.equal(servers.mcpServers.existing.command, 'existing-user-server');
  pass(windows ? 'Library synchronizes rules, MCP and skills' : 'Library synchronizes rules and skills');
  await run(['library', 'instructions', 'agents', 'none']);
  if (windows) await run(['library', 'mcp', 'agents', 'acceptance-server', 'none']);
  await run(['library', 'skill', 'agents', 'acceptance-skill', 'none']);
  assert.doesNotMatch(fs.readFileSync(rule, 'utf8'), /MAGPIE_RULE_E2E/);
  assert.match(fs.readFileSync(rule, 'utf8'), /Existing user rule/);
  assert.equal(fs.existsSync(skill), false);
  const withdrawn = JSON.parse(fs.readFileSync(mcp));
  assert.equal(withdrawn.mcpServers['acceptance-server'], undefined);
  assert.equal(withdrawn.mcpServers.existing.command, 'existing-user-server');
  assert.equal(withdrawn.userNote, 'keep');
  pass('Library withdrawal removes only its own rules, MCP and skills');
  await run(['trae-local', 'provider', 'magpie']);
  const connected = JSON.parse(fs.readFileSync(control));
  assert.equal(connected.model, undefined); assert.equal(connected.models.length, 2);
  pass('Magpie writes the complete model catalog without selecting a model');
  child = spawn(magpie, ['serve'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  await until(async () => (await health()).models?.length === 2, 'resident Bun bridge');
  await until(async () => (await health()).sync?.code === 'trae_managed_model_scope_requires_opt_in', 'single-model option');
  assert.equal((await health()).sync.state, 'manual');
  pass('Magpie passes the model scope to Bun without enabling catalog writes');
  const verifyDiscovery = async (route, expected) => {
    const response = await fetch(base + route, { redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + LOCAL_TOKEN } });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.deepEqual(data.map(model => [model.id, model.display_name]), expected.map(model => [model.id, model.name || model.id]));
  };
  await verifyDiscovery('/v1/models', connected.models);
  const discovered = await health();
  assert.equal(discovered.catalogReads, 1);
  assert.equal(discovered.chatReceived, 0);
  assert.equal(discovered.usage.requests, 0);
  pass('Authenticated model discovery returns native labels without inference or usage');
  let response = await send(false); assert.equal(response.status, 200); assert.match(await response.text(), /accepted-first/);
  pass('Resident Bun host forwards a request through real Magpie to the local provider');
  for (const headers of [{ 'x-magpie-session': 'chat-a' }, { 'x-magpie-conversation': 'chat-b' }, { 'x-session-id': 'chat-a' }]) {
    const reply = await send(false, 'fixture/first', headers);
    assert.equal(reply.status, 200);
    await reply.text();
  }
  const ledger = path.join(root, '.config/magpie/usage.jsonl');
  await until(() => {
    if (!fs.existsSync(ledger)) return false;
    const rows = fs.readFileSync(ledger, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
    const calls = rows.filter(row => row.agent === 'trae-local');
    return calls.filter(row => row.session === 'chat-a').length === 2 &&
      calls.filter(row => row.session === 'chat-b').length === 1;
  }, 'distinct and repeated Trae sessions in real Magpie usage');
  pass('Real Magpie records explicit Trae sessions under trae-local');
  const generatedFirst = [{ role: 'user', content: 'generated-alpha' }];
  const generatedSecond = [...generatedFirst, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'generated-beta' }];
  response = await send(false, 'fixture/first', {}, generatedFirst);
  assert.equal(response.status, 200); assert.match(await response.text(), /accepted-first/);
  response = await send(false, 'fixture/first', {}, generatedSecond);
  assert.equal(response.status, 200); assert.match(await response.text(), /accepted-first/);
  let generatedSession;
  await until(() => {
    if (!fs.existsSync(ledger)) return false;
    const rows = fs.readFileSync(ledger, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
    const counts = new Map();
    for (const row of rows) {
      if (row.agent !== 'trae-local' || !row.session?.startsWith('trae-')) continue;
      counts.set(row.session, (counts.get(row.session) || 0) + 1);
    }
    generatedSession = [...counts].find(([, count]) => count >= 2)?.[0];
    return !!generatedSession;
  }, 'generated Trae session in real Magpie usage');
  await until(async () => {
    const connection = JSON.parse(fs.readFileSync(control, 'utf8'));
    const usage = await (await fetch(`http://127.0.0.1:${gatewayPort}/v1/magpie/usage?period=all`, {
      headers: { authorization: `Bearer ${connection.gatewayKey}` },
    })).json();
    return usage.sessions?.some(session => session.id === generatedSession &&
      session.agent === 'trae-local' && session.calls >= 2);
  }, 'generated Trae session in the Magpie session aggregate');
  pass('Real Magpie groups an automatically attributed Trae session');
  const unchanged = fs.readFileSync(control, 'utf8');
  response = await send(true, 'fixture/second', { 'x-magpie-session': 'stream-usage' });
  assert.equal(response.status, 200); assert.match(await response.text(), /accepted-second/);
  assert.equal(records.at(-1).streamOptions?.include_usage, true);
  await until(() => {
    if (!fs.existsSync(ledger)) return false;
    const rows = fs.readFileSync(ledger, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
    const row = rows.find(item => item.session === 'stream-usage');
    return !!row && row.in > 0 && row.out > 0;
  }, 'stream usage in real Magpie');
  pass('Real Magpie records token usage for a streamed Trae request');
  response = await send(true, 'fixture/second', { 'x-magpie-session': 'stream-tail-repair' },
    [{ role: 'user', content: 'missing-tail-fixture' }]);
  assert.equal(response.status, 200);
  const repairedStream = await response.text();
  const repairedEvents = repairedStream.split('\n\n').map(event => event.replace(/^data:\s*/, '').trim()).filter(Boolean);
  assert.equal(repairedEvents.at(-1), '[DONE]');
  const repairedFinish = JSON.parse(repairedEvents.at(-2));
  assert.equal(repairedFinish.choices[0].finish_reason, 'tool_calls');
  await until(async () => {
    const streams = (await health()).streamRepair;
    return streams?.repairedFinish >= 1 && streams?.repairedDone >= 1;
  }, 'real Magpie missing SSE terminal frame');
  pass('Real Magpie completes a missing SSE terminal frame before Trae');
  for (let start = 0; start < 501; start += 20) {
    const replies = await Promise.all(Array.from({ length: Math.min(20, 501 - start) }, () =>
      send(false, 'fixture/first', { 'x-magpie-session': 'usage-pagination' })));
    for (const reply of replies) {
      assert.equal(reply.status, 200);
      await reply.text();
    }
  }
  await until(() => {
    if (!fs.existsSync(ledger)) return false;
    return fs.readFileSync(ledger, 'utf8').split('\n').filter(line =>
      line.includes('"usage-pagination"')).length >= 501;
  }, '501 isolated Trae usage rows');
  const paged = await fetchTraeUsage({ file: control, period: 'all' });
  assert.ok(paged.total >= 506);
  assert.equal(paged.returned, paged.total);
  assert.equal(paged.complete, true);
  assert.ok(paged.pages >= 2);
  assert.equal(paged.zeroTokens, 0);
  pass('Real Magpie returns more than 500 Trae usage rows through complete pagination');
  assert.equal(fs.readFileSync(control, 'utf8'), unchanged);
  pass('Client-side model selection and streaming work without changing Magpie configuration');
  await run(['provider', 'models', 'fixture', 'first', 'third']);
  await until(async () => {
    const ids = (await health()).models?.map(m => m.id) || [];
    return ids.includes('fixture/third') && !ids.includes('fixture/second');
  }, 'catalog replacement while connected');
  const changed = JSON.parse(fs.readFileSync(control));
  assert.deepEqual(changed.models.map(m => m.id).sort(), ['fixture/first', 'fixture/third']);
  await verifyDiscovery('/models', changed.models);
  pass('Trae discovery sees the replacement catalog without a bridge restart');
  response = await send(false, 'fixture/second'); assert.equal(response.status, 404); await response.text();
  response = await send(false, 'fixture/third'); assert.equal(response.status, 200); assert.match(await response.text(), /accepted-third/);
  pass('Real Magpie model addition and removal update the connected Agent and resident bridge without restart');
  await run(['trae-local', 'default']);
  response = await send(false); assert.equal(response.status, 503);
  assert.deepEqual(JSON.parse(fs.readFileSync(control)), JSON.parse(original));
  pass('Disconnect restores the original fields and refuses new inference');
  await run(['trae-local', 'provider', 'magpie']);
  await until(async () => (await health()).connected === true, 'reconnect');
  response = await send(false); assert.equal(response.status, 200); await response.text();
  await run(['plugin', 'off', plugin]);
  await fetch(`http://127.0.0.1:${gatewayPort}/v1/models`).catch(() => {});
  await until(async () => {
    const s = await health(); return !s.connected;
  }, 'disable');
  assert.deepEqual(JSON.parse(fs.readFileSync(control)), JSON.parse(original));
  pass('Disabling the plugin takes its connection out and preserves unrelated configuration');
  const report = { time: new Date().toISOString(), magpie: (await run(['version'])).stdout.trim(), checks,
    fixtureRequests: records, controlRestored: true, isolatedHome: true };
  fs.mkdirSync(path.join(repo, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'artifacts', path.basename(process.env.MAGPIE_TEST_REPORT || 'magpie-acceptance.json')), JSON.stringify(report, null, 2));
} catch (e) {
  console.error(output.slice(-4500)); throw e;
} finally {
  if (child && child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
  fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve));
  const target = path.resolve(root), parent = path.resolve(os.tmpdir()) + path.sep;
  if (!target.startsWith(parent) || !path.basename(target).startsWith('magpie-trae-acceptance-')) throw new Error('Unexpected cleanup target');
  // Magpie's Windows helper can release files shortly after its parent exits.
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
