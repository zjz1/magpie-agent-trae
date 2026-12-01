import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchTraeUsage, formatUsageSummary, summarizeUsage } from '../usage.mjs';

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

test('fetches only the local Trae usage page with the connection key', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-usage-test-'));
  const file = path.join(root, 'connection.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, baseURL: 'http://127.0.0.1:3425/v1', gatewayKey: 'fixture-key', models: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let seen;
  const summary = await fetchTraeUsage({ file, period: '7d', limit: 50, fetchImpl: async (url, init) => {
    seen = { url: String(url), init };
    return { ok: true, json: async () => ({ period: '7d', total: 1, rows: [
      { t: '2026-12-01T10:00:00+08:00', model: 'fixture/model', in: 7, out: 3, cost: 0.001, priced: true },
    ] }) };
  } });
  assert.equal(seen.url, 'http://127.0.0.1:3425/v1/magpie/usage/requests?agent=trae-local&period=7d&limit=50');
  assert.equal(seen.init.headers.authorization, 'Bearer fixture-key');
  assert.equal(summary.input, 7); assert.equal(summary.output, 3); assert.equal(summary.total, 1);
});

test('refuses to send the gateway key to a remote usage endpoint', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-usage-remote-'));
  const file = path.join(root, 'connection.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, baseURL: 'https://example.com/v1', gatewayKey: 'fixture-key', models: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await assert.rejects(() => fetchTraeUsage({ file, fetchImpl: async () => { throw new Error('must not fetch'); } }),
    /only connect to a local Magpie gateway/);
});
