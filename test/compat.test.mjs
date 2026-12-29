import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import http from 'node:http';

test('compat compares installed and running versions without model names, prompts or account access', async context => {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push([request.method, request.url]);
    response.end(JSON.stringify({ name: 'magpie-trae', version: '0.5.4', connected: true,
      sync: { state: 'manual', code: 'trae_version_unsupported' }, models: [{ id: 'private-model' }],
      received: 4, lastInbound: { status: 401, route: '/private-route', time: '2026-12-24T05:54:00.000Z' },
      catalogReads: 1, lastCatalogAt: '2026-12-24T05:50:00.000Z', chatReceived: 3,
      requests: 3, rejected: 1, usage: { withUsage: 2 },
      lastRequest: { model: 'private-model', status: 200, time: '2026-12-24T05:53:39.405Z', durationMs: 15021 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => server.close());
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'compat'], { windowsHide: true,
    env: { ...process.env, TRAE_APP: path.join(path.dirname(cli), 'absent'), MAGPIE_TRAE_PORT: String(server.address().port) } });
  const result = JSON.parse(stdout);
  assert.deepEqual(requests, [['GET', '/health']]);
  assert.equal(stdout.includes('private-model'), false);
  assert.equal(stdout.includes('private-route'), false);
  assert.equal(result.traeVersion, null);
  assert.equal(result.catalogSupport, 'manual');
  assert.equal(result.catalogReason, 'trae_installation_unavailable');
  assert.equal(result.bridgeVersion, '0.5.4');
  assert.equal(result.runtimeSync, 'manual');
  assert.equal(result.requests, 3);
  assert.equal(result.withUsage, 2);
  assert.equal(result.lastHttpStatus, 200);
  assert.equal(result.received, 4);
  assert.equal(result.catalogReads, 1);
  assert.equal(result.lastCatalogAt, '2026-12-24T05:50:00.000Z');
  assert.equal(result.chatReceived, 3);
  assert.equal(result.lastInboundStatus, 401);
  assert.equal(result.lastInboundAt, '2026-12-24T05:54:00.000Z');
  assert.equal(result.lastRequestAt, '2026-12-24T05:53:39.405Z');
  assert.equal(result.lastDurationMs, 15021);
  assert.equal(result.rejected, 1);
});
