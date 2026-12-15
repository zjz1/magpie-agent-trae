import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanupModels, isLoopbackURL, syncModels, syncPaths, modelRequest, desiredRevision, startModelSync } from '../sync.mjs';
import { TraeAPI, readSession } from '../trae-api.mjs';
import { encodeCredential, decodeCredential } from '../trae-local-token.mjs';
import { LOCAL_TOKEN } from '../bridge.mjs';

const copy = value => JSON.parse(JSON.stringify(value));
const fixtureAK = 'fixture-native-encoded-key';
const FAST_SYNC = { writeDelayMs: 0, retryBaseMs: 0, retryMaxMs: 0, refreshDelayMs: 0 };
const models = [{ id: 'fixture/one', name: 'One', context: 128000, output: 16000, images: true, efforts: ['low', 'high'] },
  { id: 'fixture/two', name: 'Two', context: 64000, output: 8000, images: false, efforts: [] }];

class MemoryAPI {
  session = { account: 'fixture-account' };
  entries = [];
  writes = [];
  nextID = 100;
  async list() { return copy(this.entries); }
  async call(method, body) {
    this.writes.push({ method, body: copy(body) });
    if (method === 'add_custom_model') {
      this.entries.push({ id: String(this.nextID++), model: body.model_name, provider: body.provider,
        ak: body.ak, name: body.display_name, baseURL: body.base_url, status: true,
        config: { auth_type: 0 }, detail: copy(body.config_detail) });
    } else if (method === 'update_custom_model') {
      const e = this.entries.find(e => e.id === String(body.id));
      if (!e) throw new Error('missing_fixture_model');
      if (body.action === 'delete') this.entries = this.entries.filter(entry => entry !== e);
      else Object.assign(e, { model: body.model_name, provider: body.provider, ...(Object.hasOwn(body, 'ak') ? { ak: body.ak } : {}),
        name: body.display_name, baseURL: body.base_url, status: body.status, detail: copy(body.config_detail) });
    } else throw new Error('unexpected_fixture_operation');
    if (this.failAfter === method) { this.failAfter = null; throw new Error('lost_response'); }
    return { code: 0 };
  }
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-sync-test-'));
  const paths = syncPaths(root);
  fs.mkdirSync(path.dirname(paths.control), { recursive: true });
  const write = (list = models) => fs.writeFileSync(paths.control, JSON.stringify({ version: 2, gatewayKey: 'fixture', models: list }));
  write();
  const api = new MemoryAPI();
  const sync = () => syncModels({ paths, apiFactory: () => api, credentialFactory: () => fixtureAK, ...FAST_SYNC });
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, paths, write, api, sync, state: () => JSON.parse(fs.readFileSync(paths.state, 'utf8')) };
}

test('one connection provisions all models in Trae, with capability metadata', async t => {
  const f = setup(t);
  const result = await f.sync();
  assert.equal(result.state, 'synced'); assert.equal(result.models, 2);
  assert.deepEqual(f.api.entries.map(e => e.model), ['fixture/one', 'fixture/two']);
  assert.equal(f.api.entries[0].detail.multimodal, true);
  assert.deepEqual(f.api.entries[0].detail.model_hyper_params.reasoning_param.values, ['default', 'low', 'high']);
  assert.equal(f.api.entries[1].detail.model_hyper_params.thinking_enable, 0);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 128000);
});

test('changing the Magpie provider catalog adds new models and removes obsolete ones', async t => {
  const f = setup(t);
  await f.sync();
  const replacement = { id: 'other/moved', name: 'Moved', context: 200000, output: 12000, images: false, efforts: ['high'] };
  f.write([models[0], replacement]);
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.deepEqual(f.api.entries.map(entry => entry.model).sort(), [models[0].id, replacement.id].sort());
  assert.equal(f.state().entries[models[1].id], undefined);
});

test('a candidate credential must decode an existing catalog entry before any write', async t => {
  const f = setup(t);
  const candidate = { id: 'candidate-v1', key: Buffer.alloc(32, 0x62), aad: Buffer.from('candidate-aad'),
    verified: false, trust: 'candidate' };
  f.api.entries.push({ id: '50', model: 'existing/model', provider: 'custom_openai_compatible',
    ak: encodeCredential('existing-account-key', candidate), name: 'Existing', baseURL: 'http://127.0.0.1/v1',
    status: true, detail: {} });
  const result = await syncModels({ paths: f.paths, apiFactory: () => f.api,
    credentialFactory: () => fixtureAK, profileFactory: () => candidate, ...FAST_SYNC });
  assert.equal(result.state, 'synced');
  assert.equal(candidate.verified, true);
  assert.equal(candidate.trust, 'cryptographically_verified');
});

test('an unverified candidate cannot write when no existing credential proves it', async t => {
  const f = setup(t);
  const candidate = { id: 'candidate-v1', key: Buffer.alloc(32, 0x62), aad: Buffer.from('candidate-aad'),
    verified: false, trust: 'candidate' };
  await assert.rejects(syncModels({ paths: f.paths, apiFactory: () => f.api,
    credentialFactory: () => fixtureAK, profileFactory: () => candidate, ...FAST_SYNC }), /trae_credential_profile_unverified/);
  assert.equal(f.api.writes.length, 0);
});

test('a candidate with the wrong key refuses existing credentials before any write', async t => {
  const f = setup(t);
  const other = { id: 'other', key: Buffer.alloc(32, 0x63), aad: Buffer.from('other-aad') };
  const candidate = { id: 'candidate-v1', key: Buffer.alloc(32, 0x62), aad: Buffer.from('candidate-aad'),
    verified: false, trust: 'candidate' };
  f.api.entries.push({ id: '50', model: 'existing/model', provider: 'custom_openai_compatible',
    ak: encodeCredential('existing-account-key', other), name: 'Existing', baseURL: 'http://127.0.0.1/v1',
    status: true, detail: {} });
  await assert.rejects(syncModels({ paths: f.paths, apiFactory: () => f.api,
    credentialFactory: () => fixtureAK, profileFactory: () => candidate, ...FAST_SYNC }), /trae_credential_key_unverified/);
  assert.equal(f.api.writes.length, 0);
});

test('manual sync monitoring replaces stale status and tracks catalog changes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-sync-monitor-'));
  const paths = syncPaths(root);
  fs.mkdirSync(path.dirname(paths.control), { recursive: true });
  const write = list => fs.writeFileSync(paths.control, JSON.stringify({ version: 2, gatewayKey: 'fixture', models: list }));
  write([models[0]]);
  const monitor = startModelSync({ paths, nativeSync: false, client: { version: '3.4.36' }, interval: 60000 });
  t.after(async () => { await monitor.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await monitor.ready;
  let status = JSON.parse(fs.readFileSync(paths.status, 'utf8'));
  assert.equal(status.state, 'manual');
  assert.equal(status.code, 'trae_version_unsupported');
  assert.equal(status.models, 1);
  assert.equal(status.desiredRevision, desiredRevision({ models: [models[0]] }));
  write([models[0], models[1]]);
  await monitor.tick();
  status = JSON.parse(fs.readFileSync(paths.status, 'utf8'));
  assert.equal(status.models, 2);
  assert.notEqual(status.desiredRevision, desiredRevision({ models: [models[0]] }));
});

test('native sync monitoring applies a changed connection without waiting for reconciliation interval', async t => {
  const f = setup(t);
  const monitor = startModelSync({ paths: f.paths, nativeSync: true, interval: 60000,
    apiFactory: () => f.api, credentialFactory: () => fixtureAK, ...FAST_SYNC });
  t.after(() => monitor.stop());
  await monitor.ready;
  assert.equal(f.api.entries.length, 2);
  f.write([models[1]]);
  await monitor.tick();
  assert.deepEqual(f.api.entries.map(entry => entry.model), [models[1].id]);
});

test('repeating sync does not create duplicates or rewrite unchanged models', async t => {
  const f = setup(t); await f.sync(); const writes = f.api.writes.length;
  await f.sync(); assert.equal(f.api.writes.length, writes); assert.equal(f.api.entries.length, 2);
});

test('catalog metadata changes update the existing Trae model ID', async t => {
  const f = setup(t); await f.sync(); const id = f.api.entries[0].id;
  f.write([{ ...models[0], context: 256000, images: false, efforts: ['high', 'max'] }, models[1]]);
  await f.sync(); assert.equal(f.api.entries[0].id, id);
  assert.equal(f.api.entries[0].detail.multimodal, false);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 256000);
  assert.deepEqual(f.api.entries[0].detail.model_hyper_params.reasoning_param.values, ['default', 'high', 'max']);
});

test('removing a model deletes its native entry; re-adding creates one fresh entry', async t => {
  const f = setup(t); await f.sync(); const id = f.api.entries[1].id;
  f.write([models[0]]); await f.sync(); assert.equal(f.api.entries.length, 1);
  assert.equal(f.state().entries[models[1].id], undefined);
  f.write(); await f.sync(); assert.equal(f.api.entries.length, 2);
  assert.notEqual(f.api.entries[1].id, id); assert.equal(f.api.entries[1].status, true);
});

test('metadata and status updates preserve the key by omitting ak, as the native editor does', async t => {
  const f = setup(t); await f.sync(); const ak = f.api.entries[0].ak;
  f.write([{ ...models[0], context: 256000 }]); await f.sync();
  const updates = f.api.writes.filter(w => w.method === 'update_custom_model');
  assert.equal(updates.length, 2);
  assert.ok(updates.every(w => !Object.hasOwn(w.body, 'ak')));
  assert.equal(f.api.entries[0].ak, ak);
  assert.equal(updates[1].body.action, 'delete');
  assert.equal(f.api.entries.length, 1);
});

test('an unavailable verified credential profile prevents cloud writes', async t => {
  const f = setup(t);
  await assert.rejects(syncModels({ paths: f.paths, apiFactory: () => f.api,
    credentialFactory: () => { throw new Error('trae_credential_build_unsupported'); }, ...FAST_SYNC }), /trae_credential_build_unsupported/);
  assert.equal(f.api.writes.length, 0);
});

test('disconnect deletes created entries and leaves unrelated providers intact', async t => {
  const f = setup(t);
  f.api.entries.push({ id: '9', model: 'mine', provider: 'mine', name: 'Mine', baseURL: 'https://example.com', status: true });
  await f.sync(); fs.writeFileSync(f.paths.control, '{}'); await f.sync();
  assert.deepEqual(f.api.entries.map(e => e.id), ['9']); assert.equal(f.api.entries[0].status, true);
  assert.deepEqual(f.state().entries, {});
});

test('adopted local entries have their original capability settings restored', async t => {
  const f = setup(t);
  const original = { id: '9', model: models[0].id, provider: 'custom_openai_compatible', name: 'Personal name',
    ak: 'original-local-marker', baseURL: 'http://127.0.0.1:3498/v1/chat/completions', status: false,
    config: { auth_type: 0 }, detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 12 } };
  f.api.entries.push(copy(original)); await f.sync();
  assert.equal(f.api.entries[0].name, 'One · Magpie');
  fs.writeFileSync(f.paths.control, '{}'); await f.sync();
  assert.equal(f.api.entries[0].name, original.name);
  assert.equal(f.api.entries[0].ak, original.ak);
  assert.deepEqual(f.api.entries[0].detail, original.detail);
  assert.equal(f.api.entries[0].status, false);
});

test('manual edits in Trae are reported and preserved', async t => {
  const f = setup(t); await f.sync(); f.api.entries[0].name = 'User edit';
  const result = await f.sync(); assert.equal(f.api.entries[0].name, 'User edit');
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
});

test('disconnect preserves manually edited entries while removing untouched additions', async t => {
  const f = setup(t); await f.sync(); f.api.entries[0].name = 'User edit';
  fs.writeFileSync(f.paths.control, '{}'); const result = await f.sync();
  assert.deepEqual(f.api.entries.map(e => e.name), ['User edit']);
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
});

test('catalog removal restores an adopted original even when only name and key differ', async t => {
  const f = setup(t); await f.sync();
  const original = copy(f.api.entries[0]); original.name = 'Personal'; original.ak = 'personal-key';
  f.api.entries = [copy(original)]; fs.unlinkSync(f.paths.state); f.write([models[0]]);
  await f.sync(); f.write([]); await f.sync();
  assert.deepEqual(f.api.entries, [original]); assert.deepEqual(f.state().entries, {});
});

test('lost restoration response releases the adoption only after exact readback', async t => {
  const f = setup(t); await f.sync();
  const original = copy(f.api.entries[0]); original.name = 'Personal'; original.ak = 'personal-key';
  f.api.entries = [copy(original)]; fs.unlinkSync(f.paths.state); f.write([models[0]]);
  await f.sync(); fs.writeFileSync(f.paths.control, '{}');
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  assert.equal(f.state().pending.release, true);
  await f.sync(); assert.deepEqual(f.api.entries, [original]); assert.deepEqual(f.state().entries, {});
});

test('lost delete response is verified and recovered without deleting unrelated models', async t => {
  const f = setup(t); await f.sync(); f.write([models[0]]);
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  assert.equal(f.state().pending.kind, 'delete'); const writes = f.api.writes.length;
  await f.sync(); assert.equal(f.api.writes.length, writes);
  assert.deepEqual(f.api.entries.map(e => e.model), [models[0].id]); assert.equal(f.state().pending, null);
});

test('failed delete remains recoverable and refuses to delete a subsequently edited entry', async t => {
  const f = setup(t); await f.sync(); f.write([models[0]]);
  const call = f.api.call.bind(f.api); f.api.call = async () => { throw new Error('offline'); };
  await assert.rejects(f.sync(), /offline/); f.api.call = call;
  f.api.entries[1].name = 'User edit';
  await assert.rejects(f.sync(), /trae_pending_model_edited/);
  assert.equal(f.api.entries[1].name, 'User edit');
});

test('a no-op delete response never clears the journal or reports successful removal', async t => {
  const f = setup(t); await f.sync(); f.write([models[0]]);
  f.api.call = async () => ({ code: 0 });
  await assert.rejects(f.sync(), /trae_model_delete_unverified/);
  assert.equal(f.state().pending.kind, 'delete'); assert.equal(f.api.entries.length, 2);
});

test('catalog revision is stable without changes and changes after catalog removal', async t => {
  const f = setup(t); const first = await f.sync(), repeated = await f.sync();
  assert.match(first.revision, /^[a-f0-9]{64}$/); assert.equal(first.revision, repeated.revision);
  f.write([models[0]]); const removed = await f.sync(); assert.notEqual(removed.revision, first.revision);
});

test('a credential edit in Trae is preserved and reported before any update', async t => {
  const f = setup(t); await f.sync(); const writes = f.api.writes.length;
  f.api.entries[0].ak = 'user-changed-local-key';
  const result = await f.sync();
  assert.equal(f.api.writes.length, writes);
  assert.equal(f.api.entries[0].ak, 'user-changed-local-key');
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
});

test('version 1 journal upgrades the local marker without duplicating native IDs', async t => {
  const f = setup(t); await f.sync();
  const state = f.state(); state.version = 1;
  for (const entry of f.api.entries) {
    entry.ak = 'old-development-marker';
    delete state.entries[entry.model].lastConfig;
    delete state.entries[entry.model].lastCredential;
    state.entries[entry.model].last = JSON.stringify({ model: entry.model, name: entry.name,
      baseURL: entry.baseURL, status: entry.status, detail: entry.detail });
  }
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  const ids = f.api.entries.map(e => e.id);
  const result = await f.sync();
  assert.deepEqual(result.warnings, []); assert.equal(f.state().version, 2);
  assert.deepEqual(f.api.entries.map(e => e.id), ids);
  assert.equal(f.api.entries[0].ak, modelRequest(models[0], '', fixtureAK).ak);
});

test('eventually consistent native catalog is read back before confirming an update', async t => {
  const f = setup(t); await f.sync();
  const stale = copy(f.api.entries), originalList = f.api.list.bind(f.api);
  let staleReads = 0;
  const call = f.api.call.bind(f.api);
  f.api.call = async (...args) => { const result = await call(...args); staleReads = 1; return result; };
  f.api.list = async () => staleReads-- > 0 ? copy(stale) : originalList();
  f.write([{ ...models[0], context: 256000 }, models[1]]);
  const result = await f.sync();
  assert.deepEqual(result.warnings, []); assert.equal(f.state().pending, null);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 256000);
});

test('account changes never apply another account journal', async t => {
  const f = setup(t); await f.sync(); const count = f.api.writes.length;
  f.api.session.account = 'different-account';
  await assert.rejects(f.sync(), /trae_account_changed/); assert.equal(f.api.writes.length, count);
});

test('lost create response is recovered without duplicate creation', async t => {
  const f = setup(t); f.api.failAfter = 'add_custom_model';
  await assert.rejects(f.sync(), /lost_response/); assert.equal(f.state().pending.kind, 'add');
  await f.sync(); assert.equal(f.api.entries.length, 2); assert.equal(f.state().pending, null);
});

test('lost update response is recovered rather than mistaken for a manual edit', async t => {
  const f = setup(t); await f.sync(); f.write([{ ...models[0], context: 256000 }, models[1]]);
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  const result = await f.sync(); assert.deepEqual(result.warnings, []);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 256000);
});

test('corrupt control or state is unknown and causes no cloud mutation', async t => {
  const f = setup(t); fs.writeFileSync(f.paths.control, '{bad');
  await assert.rejects(f.sync(), /sync_file_unreadable/); assert.equal(f.api.writes.length, 0);
  f.write(); fs.writeFileSync(f.paths.state, '{bad');
  await assert.rejects(f.sync(), /sync_file_unreadable/); assert.equal(f.api.writes.length, 0);
});

test('failed authoritative catalog read leaves cloud configuration unchanged', async t => {
  const f = setup(t); f.api.list = async () => { throw new Error('unreadable_catalog'); };
  await assert.rejects(f.sync(), /unreadable_catalog/); assert.equal(f.api.writes.length, 0);
});

test('native API sends the verified endpoint, headers and structured request body', async () => {
  let sent;
  const profile = { key: Buffer.alloc(32, 0x61), aad: Buffer.from('fixture') };
  const api = new TraeAPI({ account: 'fixture', headers: { Authorization: 'fixture-only' } }, { request: async (url, options) => {
    sent = { url, options }; return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }, encodeEmptySecret: () => encodeCredential('', profile) });
  const body = modelRequest(models[0], 'http://127.0.0.1:3498/v1/chat/completions', fixtureAK);
  await api.call('add_custom_model', body);
  assert.equal(sent.url, 'https://trae-api-cn.mchost.guru/api/ide/v1/add_custom_model');
  const encoded = JSON.parse(sent.options.body);
  assert.equal(decodeCredential(encoded.sk, profile), '');
  assert.deepEqual({ ...encoded, sk: '' }, body); assert.equal(body.sk, '');
  assert.equal(sent.options.redirect, 'error');
  const update = { action: 'update', id: 100, sk: '' };
  await api.call('update_custom_model', update);
  assert.equal(decodeCredential(JSON.parse(sent.options.body).sk, profile), '');
  assert.equal(Object.hasOwn(JSON.parse(sent.options.body), 'ak'), false);
  await api.call('update_custom_model', { action: 'delete', id: 100 });
  assert.equal(Object.hasOwn(JSON.parse(sent.options.body), 'sk'), false);
  await assert.rejects(api.call('delete_everything', {}), /unsupported_trae_operation/);
});

test('old entries receive one SK-format repair, with unchanged IDs and manual edits preserved', async t => {
  const f = setup(t); await f.sync(); const state = f.state();
  for (const entry of Object.values(state.entries)) delete entry.credentialFormat;
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  f.api.entries[1].name = 'User edit';
  const before = copy(f.api.entries), writes = f.api.writes.length;
  const result = await f.sync();
  assert.deepEqual(f.api.entries, before);
  assert.equal(f.api.writes.length, writes + 1);
  assert.equal(f.state().entries[models[0].id].credentialFormat, 2);
  assert.equal(f.state().entries[models[1].id].credentialFormat, undefined);
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
  await f.sync(); assert.equal(f.api.writes.length, writes + 1);
});

test('a lost SK-format repair response is replayed because the catalog omits SK', async t => {
  const f = setup(t); await f.sync(); const state = f.state();
  delete state.entries[models[0].id].credentialFormat;
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  const writes = f.api.writes.length;
  await f.sync(); assert.equal(f.api.writes.length, writes + 1);
  assert.equal(f.state().pending, null);
  assert.equal(f.state().entries[models[0].id].credentialFormat, 2);
  await f.sync(); assert.equal(f.api.writes.length, writes + 1);
});

test('native API rejects unknown catalog shape and per-function errors', async () => {
  for (const payload of [{}, { function_configs: [{ error_code: 2001 }] }]) {
    const api = new TraeAPI({ account: 'fixture', headers: {} }, { request: async () => new Response(JSON.stringify(payload)) });
    await assert.rejects(api.list(), /trae_catalog/);
  }
});

test('session reads use the real client shape and reject expired or ambiguous identities', t => {
  const f = setup(t); const roaming = path.join(f.root, 'roaming'), local = path.join(f.root, 'local');
  const storage = path.join(roaming, 'Trae CN/User/globalStorage/storage.json');
  const product = path.join(local, 'Programs/Trae CN/resources/app/product.json');
  fs.mkdirSync(path.dirname(storage), { recursive: true }); fs.mkdirSync(path.dirname(product), { recursive: true });
  fs.writeFileSync(product, '{"appVersion":"fixture-version"}');
  const jwt = exp => `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.fixture`;
  const save = (exp, extra = {}) => fs.writeFileSync(storage, JSON.stringify({
    'iCubeAuthInfo://icube.cloudide': JSON.stringify({ token: jwt(exp), userId: 'fixture-user' }),
    'iCubeAuthInfo://icube-dc:12345678': 'fixture', ...extra }));
  save(Math.floor(Date.now() / 1000) + 600);
  const session = readSession({ roaming, local });
  assert.equal(session.headers['x-app-version'], 'fixture-version'); assert.equal(session.headers['x-device-id'], '12345678');
  save(1); assert.throws(() => readSession({ roaming, local }), /trae_sign_in_expired/);
  save(Math.floor(Date.now() / 1000) + 600, { 'iCubeAuthInfo://icube-dc:87654321': 'fixture' });
  assert.throws(() => readSession({ roaming, local }), /trae_device_unavailable/);
});

test('the exit worker withdraws a model using the custom Windows installation', { skip: process.platform !== 'win32' }, t => {
  const { root, paths } = setup(t);
  const local = path.join(root, 'local');
  const roaming = path.join(root, 'roaming');
  const app = path.join(root, 'Editor/resources/app');
  const storage = path.join(roaming, 'Trae CN/User/globalStorage/storage.json');
  fs.mkdirSync(path.dirname(storage), { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'product.json'), '{"appVersion":"3.4.25"}');
  const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
  fs.writeFileSync(storage, JSON.stringify({
    'iCubeAuthInfo://icube.cloudide': JSON.stringify({ token: `e30.${claims}.fixture`, userId: 'fixture-user' }),
    'iCubeAuthInfo://icube-dc:12345678': 'fixture',
  }));
  const { account } = readSession({ local, roaming, app });
  fs.unlinkSync(paths.control);
  fs.writeFileSync(paths.state, JSON.stringify({
    version: 2, account, entries: { 'fixture/one': { id: '100', created: true } }, pending: null,
  }));

  const preload = `
    let modelPresent = true;
    globalThis.fetch = async (url, request) => {
      if (url.endsWith('/batch_get_detail_param')) {
        const models = modelPresent ? [{ model_name: 'fixture/one', custom_config: { custom_model_id: 100 } }] : [];
        return Response.json({ function_configs: [{ config_info_list: [{ model_detail_list: models }] }] });
      }
      const body = JSON.parse(request.body);
      if (!url.endsWith('/update_custom_model') || body.action !== 'delete' || body.id !== 100) {
        throw new Error('Unexpected model operation');
      }
      modelPresent = false;
      return Response.json({ code: 0 });
    };
  `;
  const restore = fileURLToPath(new URL('../restore.mjs', import.meta.url));
  execFileSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, restore, '3498', app], {
    env: { ...process.env, USERPROFILE: root, APPDATA: roaming, LOCALAPPDATA: local },
    windowsHide: true, timeout: 5000,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.state, 'utf8')).entries, {});
  assert.equal(JSON.parse(fs.readFileSync(paths.status, 'utf8')).state, 'disconnected');
});

test('an enterprise journal without a recorded tenant adopts it without rewriting models', async t => {
  const f = setup(t);
  const scope = { origin: 'https://enterprise.trae.cn', tenant: 'fixture-tenant' };
  Object.assign(f.api.session, scope);
  await f.sync();
  const state = f.state(), writes = f.api.writes.length;
  delete state.tenant;
  fs.writeFileSync(f.paths.state, JSON.stringify(state));

  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(f.state(), { ...state, ...scope });
  assert.equal(f.api.writes.length, writes);
  await f.sync();
  assert.deepEqual(f.state(), { ...state, ...scope });
  assert.equal(f.api.writes.length, writes);
});

test('an unrecorded origin adopts the enterprise scope and drops only stale native IDs', async t => {
  const f = setup(t);
  await f.sync();
  const state = f.state(), writes = f.api.writes.length;
  const stale = f.api.entries.pop();
  delete state.origin;
  delete state.tenant;
  state.pending = { kind: 'update', model: stale.model, before: stale, body: { id: Number(stale.id) } };
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  const scope = { origin: 'https://enterprise.trae.cn', tenant: 'fixture-tenant' };
  Object.assign(f.api.session, scope);

  const result = await f.sync(), migrated = f.state();
  assert.equal(result.state, 'synced');
  assert.deepEqual(result.warnings, []);
  assert.equal(migrated.origin, scope.origin);
  assert.equal(migrated.tenant, scope.tenant);
  assert.equal(migrated.pending, null);
  assert.deepEqual(migrated.entries[models[0].id], state.entries[models[0].id]);
  assert.notEqual(migrated.entries[stale.model].id, stale.id);
  assert.deepEqual(f.api.writes.slice(writes).map(write => write.method), ['add_custom_model']);
});

test('an unrecorded tenant is persisted after list even when replay of pending work fails', async t => {
  const f = setup(t);
  const scope = { origin: 'https://enterprise.trae.cn', tenant: 'fixture-tenant' };
  Object.assign(f.api.session, scope);
  await f.sync();
  f.write([{ ...models[0], context: 256000 }, models[1]]);
  f.api.failAfter = 'update_custom_model';
  await assert.rejects(f.sync(), /lost_response/);
  const state = f.state();
  state.tenant = null;
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  f.api.call = async () => { throw new Error('offline'); };

  await assert.rejects(f.sync(), /offline/);
  assert.deepEqual(f.state(), { ...state, ...scope });
});

test('scope changes preserve the journal until the original scope finishes withdrawal', async t => {
  const f = setup(t);
  await f.sync();
  const saved = fs.readFileSync(f.paths.state, 'utf8');
  const writes = f.api.writes.length;
  for (const scope of [{ origin: 'https://other.trae.cn' }, { tenant: 'other' }]) {
    Object.assign(f.api.session, scope);
    await assert.rejects(f.sync, /trae_journal_scope_changed/);
    assert.equal(fs.readFileSync(f.paths.state, 'utf8'), saved);
    assert.equal(f.api.writes.length, writes);
    delete f.api.session.origin;
    delete f.api.session.tenant;
  }
  fs.unlinkSync(f.paths.control);
  await f.sync();
  assert.deepEqual(f.state().entries, {});
  f.api.session.tenant = 'next';
  f.write();
  await f.sync();
  assert.equal(f.state().tenant, 'next');
});

test('a recorded tenant change is rejected even when the journal has only pending work', async t => {
  const f = setup(t);
  Object.assign(f.api.session, { origin: 'https://enterprise.trae.cn', tenant: 'fixture-tenant' });
  f.api.failAfter = 'add_custom_model';
  await assert.rejects(f.sync(), /lost_response/);
  const state = f.state(), writes = f.api.writes.length;
  assert.deepEqual(state.entries, {});
  assert.equal(state.pending.kind, 'add');
  f.api.session.tenant = 'other';

  await assert.rejects(f.sync(), /trae_journal_scope_changed/);
  assert.deepEqual(f.state(), state);
  assert.equal(f.api.writes.length, writes);
});

test('v2 journal migration accepts a plugin credential re-encoding without a manual-edit warning', async t => {
  const f = setup(t);
  const profile = { key: Buffer.alloc(32, 0x61), aad: Buffer.from('fixture-aad'), verified: true, trust: 'verified' };
  const first = encodeCredential(LOCAL_TOKEN, profile);
  const second = encodeCredential(LOCAL_TOKEN, profile);
  assert.notEqual(first, second);
  await syncModels({ paths: f.paths, apiFactory: () => f.api, credentialFactory: () => first,
    profileFactory: () => profile, ...FAST_SYNC });
  const state = f.state();
  for (const managed of Object.values(state.entries)) {
    delete managed.lastConfig;
    delete managed.lastCredential;
  }
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  const result = await syncModels({ paths: f.paths, apiFactory: () => f.api, credentialFactory: () => second,
    profileFactory: () => profile, ...FAST_SYNC });
  assert.deepEqual(result.warnings, []);
  assert.ok(f.api.entries.every(entry => entry.ak === second));
  assert.ok(Object.values(f.state().entries).every(entry => /^[a-f0-9]{64}$/.test(entry.lastCredential)));
});

test('a user credential encrypted with the native profile is preserved and reported', async t => {
  const f = setup(t);
  const profile = { key: Buffer.alloc(32, 0x62), aad: Buffer.from('fixture-user-aad'), verified: true, trust: 'verified' };
  const pluginAK = encodeCredential(LOCAL_TOKEN, profile);
  await syncModels({ paths: f.paths, apiFactory: () => f.api, credentialFactory: () => pluginAK,
    profileFactory: () => profile, ...FAST_SYNC });
  f.api.entries[0].ak = encodeCredential('user-owned-key', profile);
  const before = copy(f.api.entries), writes = f.api.writes.length;
  const result = await syncModels({ paths: f.paths, apiFactory: () => f.api, credentialFactory: () => pluginAK,
    profileFactory: () => profile, ...FAST_SYNC });
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
  assert.deepEqual(f.api.entries, before);
  assert.equal(f.api.writes.length, writes);
});

test('a same-name loopback entry prevents creating a second model with the same display name', async t => {
  const f = setup(t);
  f.api.entries.push({ id: '500', model: 'other/model', provider: 'custom_openai_compatible',
    ak: fixtureAK, name: `${models[0].name} · Magpie`, baseURL: 'http://127.0.0.1:4999/v1/chat/completions',
    status: true, config: { auth_type: 0 }, detail: {} });
  const result = await f.sync();
  assert.deepEqual(result.warnings, [{ model: models[0].id, code: 'duplicate_display_name' }]);
  assert.equal(f.api.entries.filter(entry => entry.name === `${models[0].name} · Magpie`).length, 1);
  assert.equal(f.api.entries.some(entry => entry.model === models[0].id), false);
});

test('cleanup previews dead unmanaged loopback entries and only deletes with apply', async t => {
  const f = setup(t);
  f.write([]);
  fs.writeFileSync(f.paths.state, JSON.stringify({ version: 2, account: 'fixture-account',
    entries: { 'journaled/model': { id: '13', created: true } }, pending: null }));
  const entry = (id, model, name, port) => ({ id, model, provider: 'custom_openai_compatible', ak: fixtureAK,
    name, baseURL: `http://127.0.0.1:${port}/v1/chat/completions`, status: true, config: {}, detail: {} });
  f.api.entries = [
    entry('10', 'old/model', 'Old · Magpie', 3999),
    entry('11', 'active/model', 'Active · Magpie', 3498),
    entry('12', 'selected/model', 'Selected · Magpie', 3998),
    entry('13', 'journaled/model', 'Journaled · Magpie', 3997),
  ];
  fs.writeFileSync(f.paths.control, JSON.stringify({ version: 2, gatewayKey: 'fixture',
    models: [{ id: 'selected/model', name: 'Selected', context: 1000, output: 100, images: false, efforts: [] }] }));
  const fetchImpl = async url => {
    if (new URL(String(url)).port === '3498') return { ok: true, json: async () => ({ name: 'magpie-trae' }) };
    throw new Error('offline');
  };
  assert.equal(isLoopbackURL('http://127.0.0.1:3498/v1/chat/completions'), true);
  assert.equal(isLoopbackURL('https://example.com/v1/chat/completions'), false);
  const preview = await cleanupModels({ paths: f.paths, apiFactory: () => f.api, fetchImpl, ...FAST_SYNC });
  assert.equal(preview.state, 'preview');
  assert.deepEqual(preview.candidates.map(item => item.id), ['10']);
  assert.deepEqual(preview.kept.map(item => item.reason).sort(), ['active_bridge', 'managed', 'selected']);
  assert.equal(f.api.writes.length, 0);

  const applied = await cleanupModels({ paths: f.paths, apiFactory: () => f.api, fetchImpl, apply: true, ...FAST_SYNC });
  assert.equal(applied.state, 'cleaned');
  assert.deepEqual(applied.deleted.map(item => item.id), ['10']);
  assert.deepEqual(applied.remaining, []);
  assert.deepEqual(f.api.entries.map(item => item.id).sort(), ['11', '12', '13']);
});

test('model writes are throttled by default between batch operations', async t => {
  const f = setup(t), sleeps = [];
  await syncModels({ paths: f.paths, apiFactory: () => f.api, credentialFactory: () => fixtureAK,
    writeDelayMs: 75, retryBaseMs: 0, retryMaxMs: 0, refreshDelayMs: 0,
    sleepImpl: async milliseconds => { sleeps.push(milliseconds); } });
  assert.deepEqual(sleeps, [75]);
  assert.equal(f.api.entries.length, 2);
});

test('transient 429 writes back off and retry, while deterministic errors do not', async t => {
  const f = setup(t);
  const original = f.api.call.bind(f.api);
  let attempts = 0, failed = false;
  f.api.call = async (method, body) => {
    if (method === 'add_custom_model') {
      attempts++;
      if (!failed) { failed = true; throw new Error('trae_api_429'); }
    }
    return original(method, body);
  };
  const sleeps = [];
  const result = await syncModels({ paths: f.paths, apiFactory: () => f.api, credentialFactory: () => fixtureAK,
    writeDelayMs: 0, retryBaseMs: 10, retryMaxMs: 10, refreshDelayMs: 0,
    sleepImpl: async milliseconds => { sleeps.push(milliseconds); } });
  assert.equal(result.state, 'synced');
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [10]);
  assert.equal(f.api.entries.length, 2);

  const blocked = setup(t);
  let deterministicAttempts = 0;
  blocked.api.call = async method => {
    if (method === 'add_custom_model') deterministicAttempts++;
    throw new Error('trae_api_403');
  };
  await assert.rejects(syncModels({ paths: blocked.paths, apiFactory: () => blocked.api,
    credentialFactory: () => fixtureAK, ...FAST_SYNC }), /trae_api_403/);
  assert.equal(deterministicAttempts, 1);
});

test('an add with uncertain readback stays pending instead of retrying into a duplicate', async t => {
  const f = setup(t);
  const originalCall = f.api.call.bind(f.api), originalList = f.api.list.bind(f.api);
  let mutated = false, listFailed = false;
  f.api.call = async (method, body) => {
    if (method === 'add_custom_model' && !mutated) {
      mutated = true;
      await originalCall(method, body);
      throw new Error('trae_api_503');
    }
    return originalCall(method, body);
  };
  f.api.list = async () => {
    if (mutated && !listFailed) { listFailed = true; throw new Error('offline'); }
    return originalList();
  };
  await assert.rejects(f.sync(), /trae_api_503/);
  assert.equal(f.api.entries.length, 1);
  assert.equal(f.state().pending.kind, 'add');
  await f.sync();
  assert.equal(f.api.entries.length, 2);
  assert.equal(f.state().pending, null);
});
