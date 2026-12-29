import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fetchTraeUsage, formatUsageSummary, summarizeUsage, usageCheckExitCode } from '../usage.mjs';

function fixture(t, baseURL = 'http://127.0.0.1:3425/v1') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-usage-test-'));
  const file = path.join(root, 'connection.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, baseURL, gatewayKey: 'fixture-key', models: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return file;
}

test('summarizes Trae usage rows and keeps zero-token calls visible', () => {
  const summary = summarizeUsage({ period: '30d', total: 3, rows: [
    { t: '2026-12-01T10:00:00+08:00', model: 'm/one', in: 10, out: 2, cache_read: 4, cost: 0.01, priced: true },
    { t: '2026-12-01T11:00:00+08:00', model: 'm/one', in: 0, out: 0, cost: 0, priced: false },
    { t: '2026-12-01T12:00:00+08:00', model: 'm/two', in: 5, out: 1, cost: 0.02, priced: true },
  ] });
  assert.equal(summary.total, 3); assert.equal(summary.input, 15); assert.equal(summary.output, 3);
  assert.equal(summary.cacheRead, 4); assert.equal(summary.zeroTokens, 1);
  assert.equal(summary.unpriced, 1); assert.equal(summary.models[0].model, 'm/one');
  assert.equal(summary.models[0].calls, 2); assert.equal(summary.first, '2026-12-01T10:00:00+08:00');
  assert.equal(summary.last, '2026-12-01T12:00:00+08:00');
  const text = formatUsageSummary(summary);
  assert.match(text, /Zero-token calls: 1 of 3/);
  assert.match(text, /Historical zero-token rows are not rewritten/);
});

test('probes total then fetches complete pages from the local usage endpoint', async t => {
  const file = fixture(t);
  const rows = [
    { t: '2026-12-01T10:00:00+08:00', model: 'fixture/model', in: 7, out: 3, cost: 0.001, priced: true },
    { t: '2026-12-01T11:00:00+08:00', model: 'fixture/model', in: 4, out: 2, cost: 0.001, priced: true },
    { t: '2026-12-01T12:00:00+08:00', model: 'fixture/model', in: 2, out: 1, cost: 0.001, priced: true },
  ];
  const calls = [];
  const summary = await fetchTraeUsage({ file, period: '7d', pageSize: 2, fetchImpl: async (url, init) => {
    const parsed = new URL(url);
    const limit = Number(parsed.searchParams.get('limit'));
    const offset = Number(parsed.searchParams.get('offset'));
    calls.push({ limit, offset, authorization: init.headers.authorization });
    return { ok: true, json: async () => ({ period: '7d', total: rows.length, rows: rows.slice(offset, offset + limit) }) };
  } });
  assert.deepEqual(calls.map(({ limit, offset }) => [limit, offset]), [[1, 0], [2, 0], [1, 2]]);
  assert.ok(calls.every(call => call.authorization === 'Bearer fixture-key'));
  assert.equal(summary.total, 3); assert.equal(summary.returned, 3); assert.equal(summary.complete, true);
  assert.equal(summary.sampled, false); assert.equal(summary.pages, 2);
  assert.equal(summary.input, 13); assert.equal(summary.output, 6);
  assert.equal(usageCheckExitCode(summary), 0);
});

test('refuses to send the gateway key to a remote usage endpoint', async t => {
  const file = fixture(t, 'https://example.com/v1');
  await assert.rejects(() => fetchTraeUsage({ file, fetchImpl: async () => { throw new Error('must not fetch'); } }),
    /only connect to a local Magpie gateway/);
});

test('reads more than 500 rows without exceeding the endpoint page limit', async t => {
  const file = fixture(t);
  const rows = Array.from({ length: 1200 }, (_, index) => ({
    rid: `request-${index}`, t: `2026-12-01T10:${String(index % 60).padStart(2, '0')}:00+08:00`,
    model: 'fixture/model', in: index === 1100 ? 0 : 2, out: index === 1100 ? 0 : 1, cost: 0.001, priced: true,
  }));
  const limits = [];
  const summary = await fetchTraeUsage({ file, period: '30d', fetchImpl: async url => {
    const parsed = new URL(url);
    const limit = Number(parsed.searchParams.get('limit'));
    const offset = Number(parsed.searchParams.get('offset'));
    limits.push(limit);
    return { ok: true, json: async () => ({ period: '30d', total: rows.length, rows: rows.slice(offset, offset + limit) }) };
  } });
  assert.ok(limits.every(limit => limit <= 500));
  assert.deepEqual(limits, [1, 500, 500, 200]);
  assert.equal(summary.returned, 1200); assert.equal(summary.complete, true);
  assert.equal(summary.zeroTokens, 1); assert.equal(usageCheckExitCode(summary), 2);
});

test('marks a safety-limit sample as incomplete and fails --check', async t => {
  const file = fixture(t);
  const rows = Array.from({ length: 6 }, (_, index) => ({
    rid: `request-${index}`, model: 'fixture/model', in: 1, out: 1, cost: 0, priced: false,
  }));
  const summary = await fetchTraeUsage({ file, period: '30d', limit: 4, fetchImpl: async url => {
    const parsed = new URL(url);
    const limit = Number(parsed.searchParams.get('limit'));
    const offset = Number(parsed.searchParams.get('offset'));
    return { ok: true, json: async () => ({ period: '30d', total: rows.length, rows: rows.slice(offset, offset + limit) }) };
  } });
  assert.equal(summary.total, 6); assert.equal(summary.returned, 4); assert.equal(summary.complete, false);
  assert.equal(summary.sampled, true); assert.equal(summary.reason, 'limit'); assert.equal(summary.maxRows, 4);
  assert.equal(usageCheckExitCode(summary), 2);
  assert.match(formatUsageSummary(summary), /use --all to raise the default safety limit/);
  assert.match(formatUsageSummary(summary), /--check cannot certify a partial sample/);
});

test('handles empty usage and HTTP errors explicitly', async t => {
  const file = fixture(t);
  let calls = 0;
  const empty = await fetchTraeUsage({ file, period: '7d', fetchImpl: async () => {
    calls++;
    return { ok: true, json: async () => ({ period: '7d', total: 0, rows: [] }) };
  } });
  assert.equal(calls, 1); assert.equal(empty.complete, true); assert.equal(empty.sampled, false);
  assert.equal(empty.returned, 0); assert.equal(usageCheckExitCode(empty), 2);
  await assert.rejects(() => fetchTraeUsage({ file, period: '7d', fetchImpl: async () =>
    ({ ok: false, status: 429, text: async () => 'slow down' }) }), /HTTP 429: slow down/);
  await assert.rejects(() => fetchTraeUsage({ file, period: '7d', fetchImpl: async () =>
    ({ ok: true, json: async () => ({ period: '7d', rows: [] }) }) }), /incomplete response/);
});

test('manual sync on Trae 3.4.38 reports the live bridge catalog, not a fabricated zero', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-manual-sync-'));
  fs.writeFileSync(path.join(root, 'product.json'), JSON.stringify({ appVersion: '3.4.38', applicationName: 'trae-cn' }));
  const server = http.createServer((request, response) => {
    assert.equal(request.url, '/health');
    response.end(JSON.stringify({ name: 'magpie-trae', connected: true, models: [{ id: 'group/dev' }], extra: 'hidden' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const port = server.address().port;
  const result = await runCLI(['sync'], { TRAE_APP: root, MAGPIE_TRAE_PORT: String(port) });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { state: 'manual', models: 1, modelIds: ['group/dev'],
    bridgeConnected: true, endpoint: 'http://127.0.0.1:' + port + '/v1/chat/completions',
    code: 'trae_version_unsupported', version: '3.4.38' });
  const offline = await runCLI(['sync'], { TRAE_APP: root, MAGPIE_TRAE_PORT: '0' });
  assert.equal(JSON.parse(offline.stdout).models, null);
});

function runCLI(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['cli.mjs', ...args], { cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      env: { ...process.env, ...env }, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
}

test('CLI --check fails on the default safety sample and passes with --all', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-usage-cli-'));
  const total = 5001;
  const rows = Array.from({ length: total }, (_, index) => ({
    rid: `cli-${index}`, model: 'fixture/model', in: 1, out: 1, cost: 0, priced: true,
  }));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers.authorization !== 'Bearer fixture-key') { res.writeHead(401).end(); return; }
    const limit = Number(url.searchParams.get('limit'));
    const offset = Number(url.searchParams.get('offset'));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ period: url.searchParams.get('period'), total, rows: rows.slice(offset, offset + limit) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'connection.json');
  const port = server.address().port;
  fs.writeFileSync(file, JSON.stringify({ version: 2, baseURL: `http://127.0.0.1:${port}/v1`,
    gatewayKey: 'fixture-key', models: [] }));
  const sample = await runCLI(['usage', '30d', '--json', '--check'], { MAGPIE_TRAE_CONNECTION: file });
  assert.equal(sample.code, 2, sample.stderr);
  const sampled = JSON.parse(sample.stdout);
  assert.equal(sampled.total, total); assert.equal(sampled.returned, 5000); assert.equal(sampled.complete, false);
  const complete = await runCLI(['usage', '30d', '--json', '--check', '--all'], { MAGPIE_TRAE_CONNECTION: file });
  assert.equal(complete.code, 0, complete.stderr);
  const full = JSON.parse(complete.stdout);
  assert.equal(full.returned, total); assert.equal(full.complete, true); assert.equal(full.zeroTokens, 0);
});
