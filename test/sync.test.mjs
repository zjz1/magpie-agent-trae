import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { monitorInstallation } from '../installation.mjs';
import { cleanupModels, isLoopbackURL, probeManagedModel, syncModels, syncPaths, modelRequest, desiredRevision, startModelSync } from '../sync.mjs';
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

test('an in-place Trae upgrade switches to manual without writes and resumes on a supported version', async t => {
  const fixture = setup(t);
  const product = path.join(fixture.root, 'product.json');
  const install = (appVersion, applicationName = 'trae-cn') => {
    const update = product + '.update';
    fs.writeFileSync(update, JSON.stringify({ appVersion, applicationName }));
    fs.renameSync(update, product);
  };
  const status = () => JSON.parse(fs.readFileSync(fixture.paths.status, 'utf8'));
  const detectClient = monitorInstallation({ platform: 'win32', app: fixture.root });
  install('3.4.36');
  let opens = 0;
  const monitor = startModelSync({ paths: fixture.paths, detectClient, interval: 60000,
    apiFactory: () => { opens++; return fixture.api; }, credentialFactory: () => fixtureAK, ...FAST_SYNC });
  try {
    await monitor.ready;
    assert.equal(status().state, 'synced');
    const writes = fixture.api.writes.length;
    const before = fixture.state();
    install('3.4.38');
    await monitor.tick();
    assert.equal(status().state, 'manual');
    assert.equal(status().version, '3.4.38');
    assert.equal(status().code, 'trae_version_unsupported');
    assert.equal(status().catalogChanged, false);
    fixture.write([models[1]]);
    await monitor.tick();
    assert.equal(status().models, 1);
    assert.equal(status().catalogChanged, true);
    fs.writeFileSync(product, '{');
    await monitor.tick();
    assert.equal(status().code, 'trae_installation_unavailable');
    install('3.4.36', 'not-trae-cn');
    await monitor.tick();
    assert.equal(status().state, 'manual');
    assert.equal(opens, 1);
    assert.equal(fixture.api.writes.length, writes);
    assert.deepEqual(fixture.state(), before);
    install('3.4.36');
    await monitor.tick();
    assert.equal(status().state, 'synced');
    assert.deepEqual(fixture.api.entries.map(entry => entry.model), [models[1].id]);
  } finally { await monitor.stop(); }
});

test('a version guard failure between detection and sync is reported as manual, not a retry loop', async t => {
  const fixture = setup(t);
  let checks = 0;
  const monitor = startModelSync({ paths: fixture.paths, interval: 60000,
    detectClient: () => ({ mode: 'native', version: '3.4.36' }),
    profileFactory: () => { checks++; throw new Error('trae_credential_version_unsupported'); },
    apiFactory: () => assert.fail('unexpected API access') });
  try {
    await monitor.ready;
    await monitor.tick();
    const status = JSON.parse(fs.readFileSync(fixture.paths.status, 'utf8'));
    assert.equal(status.state, 'manual');
    assert.equal(status.code, 'trae_version_unsupported');
    assert.equal(status.catalogChanged, undefined);
    assert.equal(checks, 1);
  } finally { await monitor.stop(); }
});

function monitorManaged(fixture, overrides = {}) {
  return startModelSync({ paths: fixture.paths, interval: 60000, syncExistingModels: true,
    detectClient: () => ({ platform: 'win32', version: '3.4.38', mode: 'manual', catalogMode: 'managed' }),
    apiFactory: () => fixture.api, credentialFactory: () => assert.fail('unexpected credential generation'),
    bridgeListening: () => true, ...FAST_SYNC, ...overrides });
}

async function probeFixture(context) {
  const fixture = setup(context);
  await fixture.sync();
  fixture.api.writes = [];
  const client = { platform: 'win32', version: '3.4.38', app: fixture.root, catalogMode: 'managed' };
  const probe = (action, overrides) => probeManagedModel({ paths: fixture.paths, model: models[0].id, action,
    apiFactory: () => fixture.api, detectClient: () => client, sleepImpl: async () => {}, ...overrides });
  return { ...fixture, probe, marker: fixture.paths.state + '.probe' };
}

test('3.4.38 probe changes only one name, blocks concurrent sync, restores and leaves the journal intact', async context => {
  const { api, paths, probe, marker, sync } = await probeFixture(context);
  const initial = copy(api.entries);
  const journal = fs.readFileSync(paths.state, 'utf8');
  assert.equal((await probe('check')).state, 'original');
  assert.equal(api.writes.length, 0);
  const renamed = await probe('rename');
  assert.deepEqual(renamed, { state: 'renamed', probeName: api.entries[0].name, otherModelsUnchanged: true });
  assert.match(renamed.probeName, /^Magpie probe [a-f0-9-]{36} · Magpie$/);
  assert.deepEqual(await probe('check'), { ...renamed, pending: true });
  assert.equal(fs.readFileSync(marker, 'utf8').includes(fixtureAK), false);
  assert.notEqual(api.entries[0].name, initial[0].name);
  assert.deepEqual({ ...api.entries[0], name: initial[0].name }, initial[0]);
  assert.deepEqual(api.entries[1], initial[1]);
  await assert.rejects(sync(), /trae_probe_pending/);
  await assert.rejects(cleanupModels({ paths, apply: true, apiFactory: () => api }), /trae_probe_pending/);
  await assert.rejects(probe('rename'), /trae_probe_state_conflict/);
  await assert.rejects(probe('restore', { model: models[1].id }), /trae_probe_state_conflict/);
  await assert.rejects(probe('confirm-original'), /trae_probe_entry_changed/);
  assert.deepEqual(await probe('restore'), { state: 'restored', otherModelsUnchanged: true });
  assert.deepEqual(api.entries, initial);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.readFileSync(paths.state, 'utf8'), journal);
  assert.equal(api.writes.length, 2);
  for (const { body } of api.writes) {
    assert.equal(body.id, Number(initial[0].id));
    assert.equal('ak' in body || 'sk' in body, false);
  }
});

test('probe requires an eligible build, scope, ownership and no edits before writing', async context => {
  const { probe, api, marker } = await probeFixture(context);
  await assert.rejects(probe('rename', { detectClient: () => ({ mode: 'manual' }) }), /trae_probe_build_required/);
  await assert.rejects(probe('rename', { model: 'other' }), /trae_probe_journal_required/);
  await assert.rejects(probe('rename', { port: 3501 }), /trae_managed_identity_changed/);
  api.session.tenant = 'other';
  await assert.rejects(probe('rename'), /trae_journal_scope_changed/);
  delete api.session.tenant;
  api.entries[0].name = 'Edited · Magpie';
  await assert.rejects(probe('rename'), /trae_probe_entry_changed/);
  assert.equal(api.writes.length, 0);
  assert.equal(fs.existsSync(marker), false);
});

test('probe requires an unambiguous model before a rename but can restore by ID after a duplicate appears', async context => {
  const { probe, api } = await probeFixture(context);
  const duplicate = { ...api.entries[0], id: '999', name: 'Other' };
  api.entries.push(duplicate);
  await assert.rejects(probe('check'), /trae_managed_target_conflict/);
  await assert.rejects(probe('rename'), /trae_managed_target_conflict/);
  assert.equal(api.writes.length, 0);
  api.entries.pop();
  await probe('rename');
  api.entries.push(duplicate);
  assert.deepEqual(await probe('restore'), { state: 'restored', otherModelsUnchanged: false });
  assert.equal(duplicate.name, 'Other');
});

test('probe never returns arbitrary names from a damaged marker', async context => {
  const { probe, api, marker } = await probeFixture(context);
  await probe('rename');
  const pending = JSON.parse(fs.readFileSync(marker, 'utf8'));
  api.entries[0].name = 'Manual edit · Magpie';
  fs.writeFileSync(marker, JSON.stringify({ ...pending, name: api.entries[0].name }));
  await assert.rejects(probe('check'), /trae_probe_state_conflict/);
  await assert.rejects(probe('restore'), /trae_probe_state_conflict/);
  assert.equal(api.writes.length, 1);
});

test('probe refuses to start when a duplicate display name would prevent restoration', async context => {
  const { probe, api, marker } = await probeFixture(context);
  api.entries[1].name = api.entries[0].name;
  await assert.rejects(probe('check'), /duplicate_display_name/);
  await assert.rejects(probe('rename'), /duplicate_display_name/);
  assert.equal(api.writes.length, 0);
  assert.equal(fs.existsSync(marker), false);
});

test('probe retains the recovery marker if the original name becomes occupied mid-test', async context => {
  const { probe, api, marker } = await probeFixture(context);
  const originalName = api.entries[0].name;
  const otherName = api.entries[1].name;
  await probe('rename');
  api.entries[1].name = originalName;
  assert.deepEqual(await probe('check'), { state: 'renamed', probeName: api.entries[0].name,
    pending: true, otherModelsUnchanged: false });
  await assert.rejects(probe('restore'), /duplicate_display_name/);
  assert.equal(api.writes.length, 1);
  assert.equal(fs.existsSync(marker), true);
  api.entries[1].name = otherName;
  assert.deepEqual(await probe('restore'), { state: 'restored', otherModelsUnchanged: true });
  assert.equal(api.entries[0].name, originalName);
  assert.equal(fs.existsSync(marker), false);
});

test('probe recovers a lost rename and restore response by readback without replay', async context => {
  const { probe, api, marker } = await probeFixture(context);
  api.failAfter = 'update_custom_model';
  await assert.rejects(probe('rename'), /lost_response/);
  assert.equal((await probe('check')).state, 'renamed');
  api.entries[1].name = 'User change';
  assert.equal((await probe('check')).otherModelsUnchanged, false);
  api.failAfter = 'update_custom_model';
  await assert.rejects(probe('restore'), /lost_response/);
  assert.deepEqual(await probe('restore'), { state: 'restored', otherModelsUnchanged: false });
  assert.equal(api.writes.length, 2);
  assert.equal(fs.existsSync(marker), false);
});

test('probe never repeats an unconfirmed write or overwrites a concurrent edit', async context => {
  const { probe, api, marker } = await probeFixture(context);
  const original = api.call.bind(api);
  api.call = async () => ({ code: 0 });
  await assert.rejects(probe('rename'), /trae_model_update_unverified/);
  await assert.rejects(probe('restore'), /trae_probe_restore_unconfirmed/);
  assert.equal((await probe('confirm-original')).state, 'restored');
  api.call = original;
  await probe('rename');
  api.entries[0].detail.max_turn++;
  await assert.rejects(probe('restore'), /trae_probe_entry_changed/);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(api.writes.length, 1);
});

test('managed readback detects changed omitted fields even after a restart', async context => {
  const fixture = await probeFixture(context);
  const call = fixture.api.call.bind(fixture.api);
  fixture.api.call = async (...args) => {
    const result = await call(...args);
    fixture.api.entries[0].config.auth_type = 1;
    return result;
  };
  fixture.write([]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const monitor = monitorManaged(fixture);
    await monitor.ready;
    await monitor.stop();
    assert.equal(JSON.parse(fs.readFileSync(fixture.paths.status)).code, 'trae_managed_fields_changed');
  }
  assert.equal(fixture.api.writes.length, 1);
});

test('3.4.38 reuses managed entries without provisioning, replacing secrets or deleting rows', async t => {
  const fixture = setup(t);
  await fixture.sync();
  fixture.api.writes = [];
  const ids = fixture.api.entries.map(entry => entry.id);
  fixture.write([{ ...models[0], context: 90000, name: 'Changed' }, { id: 'fixture/new' }]);
  const monitor = monitorManaged(fixture);
  const status = () => JSON.parse(fs.readFileSync(fixture.paths.status, 'utf8'));
  try {
    await monitor.ready;
    assert.equal(status().state, 'managed');
    assert.equal(status().updated, 1);
    assert.equal(status().disabled, 1);
    assert.deepEqual(status().warnings, [{ model: 'fixture/new', code: 'trae_manual_model_required' }]);
    assert.equal(fixture.api.entries[0].name, 'Changed · Magpie');
    assert.equal(fixture.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 90000);
    assert.equal(fixture.api.entries[1].status, false);
    fixture.write();
    await monitor.tick();
    assert.equal(status().restored, 1);
    assert.equal(fixture.api.entries[1].status, true);
    assert.deepEqual(fixture.api.entries.map(entry => entry.id), ids);
    assert.equal(fixture.api.writes.length, 4);
    for (const { method, body } of fixture.api.writes) {
      assert.equal(method, 'update_custom_model');
      assert.equal(body.action, 'update');
      assert.equal(Object.hasOwn(body, 'ak') || Object.hasOwn(body, 'sk'), false);
    }
  } finally { await monitor.stop(); }
});

test('managed readback does not infer a missing status or silently overwrite conflicting group records', async () => {
  const config = { custom_model_id: '222', status: false };
  const group = custom => ({ config_info_list: [{ model_detail_list: [{ custom_config: custom }] }] });
  const groups = [group(config), group({ ...config })];
  const api = new TraeAPI({}, { request: async () => Response.json({ function_configs: groups }) });
  assert.equal((await api.list({ strict: true })).length, 1);
  config.status = true;
  await assert.rejects(api.list({ strict: true }), /trae_catalog_inconsistent/);
  delete config.status;
  await assert.rejects(api.list({ strict: true }), /trae_catalog_status_unknown/);
  assert.equal((await api.list())[0].status, false);
});

test('managed mode uses the native catalog adapter and checks the returned model details', async t => {
  const fixture = setup(t);
  fixture.write([models[0]]);
  const model = models[0];
  const detail = { provider: 'custom_openai_compatible', model_name: model.id,
    prompt_max_tokens: model.context, max_tokens: model.output, max_turn: 500,
    custom_config: { custom_model_id: '201', base_url: 'http://127.0.0.1:3498/v1/chat/completions',
      ak: fixtureAK, status: true, thinking_enable: 1,
      reasoning_param: { parameter: 'reasoning_effort', values: ['default', 'low', 'high'] } } };
  const display = { display_name: 'One · Magpie', multimodal: true };
  const actions = [];
  const api = new TraeAPI(fixture.api.session, { request: async (url, options) => {
    const method = new URL(url).pathname.split('/').at(-1);
    actions.push(method);
    if (method === 'batch_get_detail_param') return Response.json({ function_configs: [
      { config_info_list: [{ display_config: display, model_detail_list: [detail] }] }] });
    assert.equal(method, 'update_custom_model');
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(), ['action', 'base_url', 'config_detail', 'display_name', 'id', 'model_name', 'provider', 'status']);
    assert.equal(body.id, 201);
    display.display_name = body.display_name;
    detail.prompt_max_tokens = body.config_detail.model_hyper_params.prompt_max_tokens;
    return Response.json({ code: 0 });
  } });
  const [existing] = await api.list();
  await fixture.sync();
  const state = fixture.state();
  const managed = state.entries[model.id];
  managed.id = existing.id;
  const { model: id, name, baseURL, status } = existing;
  managed.lastConfig = JSON.stringify({ model: id, name, baseURL, status, detail: existing.detail });
  fs.writeFileSync(fixture.paths.state, JSON.stringify(state));
  actions.length = 0;
  fixture.write([{ ...model, name: 'New name', context: 180000 }]);
  const monitor = monitorManaged(fixture, { apiFactory: () => api });
  await monitor.ready;
  await monitor.stop();
  assert.deepEqual(actions, ['batch_get_detail_param', 'update_custom_model', 'batch_get_detail_param']);
  assert.equal(display.display_name, 'New name · Magpie');
  assert.equal(detail.prompt_max_tokens, 180000);
  assert.equal(JSON.parse(fs.readFileSync(fixture.paths.status)).updated, 1);
});

test('3.4.42 reports its own version and follows in-place changes without provisioning', async context => {
  const fixture = setup(context);
  let version = '3.4.42';
  const detectClient = () => ({ platform: 'win32', version, mode: 'manual', catalogMode: 'managed' });
  const status = () => JSON.parse(fs.readFileSync(fixture.paths.status));
  const first = monitorManaged(fixture, { detectClient });
  await first.ready;
  await first.stop();
  assert.equal(status().version, '3.4.42');
  assert.equal(status().code, 'trae_managed_catalog_required');
  assert.equal(fixture.api.writes.length, 0);
  await fixture.sync();
  fixture.api.writes = [];
  fixture.write([{ ...models[0], name: 'Updated' }, models[1]]);
  const monitor = monitorManaged(fixture, { detectClient });
  try {
    await monitor.ready;
    assert.equal(status().version, '3.4.42');
    assert.equal(status().updated, 1);
    version = '3.4.38';
    await monitor.tick();
    assert.equal(status().version, '3.4.38');
    assert.equal(status().updated, 0);
    version = '3.4.43';
    fixture.write([]);
    await monitor.tick();
    assert.equal(status().state, 'manual');
    assert.equal(fixture.api.writes.length, 1);
  } finally { await monitor.stop(); }
});

async function runProviderChange(fixture, overrides = {}) {
  const monitor = monitorManaged(fixture, { syncProviderChanges: true,
    detectClient: () => ({ platform: 'win32', version: '3.4.44', mode: 'manual', catalogMode: 'managed' }),
    ...overrides });
  try { await monitor.ready; } finally { await monitor.stop(); }
  return JSON.parse(fs.readFileSync(fixture.paths.status, 'utf8'));
}

test('single-model sync updates only the selected ID and never moves another provider or claims full sync', async context => {
  const fixture = await probeFixture(context);
  const options = { syncManagedModelId: models[0].id };
  const untouched = copy(fixture.api.entries[1]);
  const journal = fixture.state().entries[models[1].id];
  fixture.write([{ ...models[0], name: 'Selected' }, { ...models[1], id: 'next/two' }]);
  const result = await runProviderChange(fixture, options);
  assert.equal(result.scope, 'single');
  assert.equal(result.desiredRevision, undefined);
  assert.equal(result.updated, 1);
  assert.equal(result.reassigned, 0);
  assert.equal(result.disabled, 0);
  assert.equal(fixture.api.entries[0].name, 'Selected · Magpie');
  assert.equal((await runProviderChange(fixture, options)).updated, 0);
  assert.deepEqual(fixture.api.entries[1], untouched);
  assert.deepEqual(fixture.state().entries[models[1].id], journal);
  assert.equal((await runProviderChange(fixture, { ...options, syncExistingModels: false })).catalogChanged, undefined);
  assert.equal(fixture.api.writes.length, 1);
});

test('single-model sync restores a plugin-disabled entry but respects a manual disable and duplicate IDs', async context => {
  const fixture = await probeFixture(context);
  const options = { syncManagedModelId: models[0].id };
  fixture.write([models[1]]);
  assert.equal((await runProviderChange(fixture)).disabled, 1);
  fixture.write(models);
  assert.equal((await runProviderChange(fixture, options)).restored, 1);
  assert.equal(fixture.state().entries[models[0].id].catalogDisabled, false);
  const entry = fixture.api.entries[0];
  entry.status = false;
  assert.equal((await runProviderChange(fixture, options)).warnings[0].code, 'model_edited_in_trae');
  entry.status = true;
  fixture.api.entries.push({ ...entry, id: '488', name: 'Duplicate' });
  fixture.write([{ ...models[0], name: 'Changed' }]);
  assert.equal((await runProviderChange(fixture, options)).warnings[0].code, 'trae_managed_target_conflict');
  assert.equal(fixture.api.writes.length, 2);
});

test('invalid, absent and unsupported single-model settings never fall back to full catalog access', async context => {
  const fixture = await probeFixture(context);
  let opens = 0;
  const options = { apiFactory: () => { opens++; return fixture.api; }, syncManagedModelId: models[0].id };
  for (const invalid of [null, 1, false, [], ' ', '/one', 'fixture/', 'group/one', 'a//one', 'a/one ']) {
    const result = await runProviderChange(fixture, { ...options, syncManagedModelId: invalid });
    assert.equal(result.code, 'trae_managed_model_id_invalid');
  }
  assert.equal((await runProviderChange(fixture, { ...options, syncExistingModels: false })).code,
    'trae_managed_model_scope_requires_opt_in');
  assert.equal((await runProviderChange(fixture, { ...options, detectClient: () => ({ mode: 'native', version: '3.4.36' }) })).state, 'manual');
  fixture.write([{ ...models[0], id: 'next/one' }]);
  assert.equal((await runProviderChange(fixture, options)).code, 'trae_scoped_model_missing');
  assert.equal(opens, 0);
  assert.equal((await runProviderChange(fixture, { syncManagedModelId: 'next/one' })).warnings[0].code, 'trae_manual_model_required');
  assert.equal(fixture.api.writes.length, 0);
});

test('single-model sync confirms only its own interrupted update without replay', async context => {
  const fixture = await probeFixture(context);
  const options = { syncManagedModelId: models[0].id };
  fixture.write([{ ...models[0], name: 'Changed' }, models[1]]);
  fixture.api.failAfter = 'update_custom_model';
  assert.equal((await runProviderChange(fixture, options)).state, 'pending');
  const before = fixture.state();
  assert.ok(before.entries[models[0].id].catalogUpdate);
  assert.equal((await runProviderChange(fixture, { syncManagedModelId: models[1].id })).code, 'trae_scoped_journal_pending');
  assert.deepEqual(fixture.state(), before);
  assert.equal((await runProviderChange(fixture, options)).updated, 0);
  assert.equal(fixture.state().entries[models[0].id].catalogUpdate, undefined);
  assert.equal(fixture.api.writes.length, 1);
});

test('upgrade confirms an interrupted first native add by readback before managing the same ID', async context => {
  const fixture = setup(context);
  fixture.write([models[0]]);
  fixture.api.failAfter = 'add_custom_model';
  await assert.rejects(fixture.sync(), /lost_response/);
  const initial = copy(fixture.api.entries);
  const detectClient = () => ({ platform: 'win32', version: '3.4.45', mode: 'manual', catalogMode: 'managed' });
  const result = await runProviderChange(fixture, { detectClient });
  assert.equal(result.version, '3.4.45');
  assert.equal(result.state, 'managed');
  assert.equal(fixture.state().pending, null);
  assert.equal(fixture.state().entries[models[0].id].id, initial[0].id);
  assert.equal(fixture.api.writes.length, 1);
  fixture.write([{ ...models[0], name: 'After upgrade' }]);
  assert.equal((await runProviderChange(fixture)).updated, 1);
  assert.equal((await runProviderChange(fixture)).updated, 0);
  assert.deepEqual(fixture.api.entries, [{ ...initial[0], name: 'After upgrade · Magpie' }]);
  assert.equal(fixture.api.writes.length, 2);
});

test('upgrade never claims an absent, conflicting or out-of-scope first add', async context => {
  const fixture = setup(context);
  fixture.api.failAfter = 'add_custom_model';
  await assert.rejects(fixture.sync(), /lost_response/);
  const baseline = fixture.state();
  const [first] = fixture.api.entries;
  const noAccess = () => assert.fail('unexpected account access');
  assert.equal((await runProviderChange(fixture, { syncExistingModels: false, apiFactory: noAccess })).state, 'manual');
  fixture.api.session.account = 'changed';
  assert.equal((await runProviderChange(fixture)).code, 'trae_account_changed');
  fixture.api.session.account = baseline.account;
  for (const entries of [[], [{ ...first, name: 'User edit · Magpie' }], [first, { ...first, id: '981' }],
    [first, { ...first, model: 'unrelated', id: '982' }]]) {
    fixture.api.entries = entries;
    assert.equal((await runProviderChange(fixture)).state, 'pending');
    assert.deepEqual(fixture.state(), baseline);
  }
  assert.equal(fixture.api.writes.length, 1);
});

test('upgrade accepts an applied native rename but does not repeat an unconfirmed update', async context => {
  const fixture = setup(context);
  await fixture.sync();
  const initial = copy(fixture.api.entries);
  fixture.write([{ ...models[0], name: 'Renamed' }, models[1]]);
  fixture.api.failAfter = 'update_custom_model';
  await assert.rejects(fixture.sync(), /lost_response/);
  const applied = fixture.api.entries;
  fixture.api.writes = [];
  fixture.api.entries = initial;
  assert.equal((await runProviderChange(fixture)).code, 'trae_native_change_unconfirmed');
  assert.equal(fixture.state().pending.kind, 'update');
  fixture.api.entries = applied;
  assert.equal((await runProviderChange(fixture)).state, 'managed');
  assert.equal(fixture.state().pending, null);
  assert.equal(fixture.api.writes.length, 0);
});

test('upgrade cannot resolve a legacy format repair from matching visible fields', async context => {
  const fixture = setup(context);
  await fixture.sync();
  const state = fixture.state();
  delete state.entries[models[0].id].credentialFormat;
  fs.writeFileSync(fixture.paths.state, JSON.stringify(state));
  fixture.api.failAfter = 'update_custom_model';
  await assert.rejects(fixture.sync(), /lost_response/);
  const prior = fixture.state();
  fixture.api.writes = [];
  assert.equal((await runProviderChange(fixture)).state, 'pending');
  assert.deepEqual(fixture.state(), prior);
  assert.equal(fixture.api.writes.length, 0);
});

test('the native monitor recovers an already applied managed provider change only after exact readback', async context => {
  const fixture = setup(context);
  await fixture.sync();
  const old = copy(fixture.api.entries);
  const target = { ...models[0], id: 'next/one' };
  fixture.write([target, models[1]]);
  fixture.api.writes = [];
  fixture.api.failAfter = 'update_custom_model';
  assert.equal((await runProviderChange(fixture)).state, 'pending');
  const applied = fixture.api.entries;
  const restart = async () => {
    const monitor = startModelSync({ paths: fixture.paths, apiFactory: () => fixture.api,
      credentialFactory: () => fixtureAK, bridgeListening: () => true, ...FAST_SYNC,
      detectClient: () => ({ platform: 'win32', version: '3.4.36', mode: 'native' }) });
    try { await monitor.ready; } finally { await monitor.stop(); }
    return JSON.parse(fs.readFileSync(fixture.paths.status, 'utf8'));
  };
  const journal = fixture.state();
  fixture.api.entries = old;
  assert.equal((await restart()).code, 'trae_managed_update_unconfirmed');
  assert.deepEqual(fixture.state(), journal);
  assert.equal(fixture.api.writes.length, 1);
  fixture.api.entries = copy(applied);
  fixture.api.entries[0].config.region = 'changed';
  assert.equal((await restart()).code, 'trae_managed_fields_changed');
  assert.deepEqual(fixture.state(), journal);
  assert.equal(fixture.api.writes.length, 1);
  fixture.api.entries = applied;
  fixture.api.session.tenant = 'other';
  assert.equal((await restart()).code, 'trae_journal_scope_changed');
  delete fixture.api.session.tenant;
  assert.deepEqual(fixture.state(), journal);
  assert.equal((await restart()).state, 'synced');
  assert.equal(fixture.api.writes.length, 1);
  assert.equal(fixture.state().entries[target.id].id, old[0].id);
  assert.equal(fixture.state().entries[models[0].id], undefined);
});

test('a cancelled removal does not delete and recreate a reselected native model on restart', async context => {
  const fixture = setup(context);
  await fixture.sync();
  const original = copy(fixture.api.entries);
  fixture.write([models[0]]);
  const call = fixture.api.call.bind(fixture.api);
  fixture.api.call = async () => { throw new Error('offline'); };
  await assert.rejects(fixture.sync(), /offline/);
  fixture.api.call = call;
  fixture.api.writes = [];
  fixture.write();
  await fixture.sync();
  assert.deepEqual(fixture.api.entries, original);
  assert.equal(fixture.api.writes.length, 0);
  assert.equal(fixture.state().pending, null);
});

test('3.4.44 provider switch preserves native ID, updates capabilities and can switch back', async context => {
  const fixture = setup(context);
  await fixture.sync();
  const original = copy(fixture.api.entries);
  fixture.api.writes = [];
  const target = { ...models[0], id: 'next/one', name: 'One New', context: 88000 };
  fixture.write([models[1], target]);
  const status = await runProviderChange(fixture);
  assert.equal(status.version, '3.4.44');
  assert.equal(status.reassigned, 1);
  assert.deepEqual(status.warnings, []);
  assert.equal(fixture.api.entries[0].id, original[0].id);
  assert.equal(fixture.api.entries[0].model, target.id);
  assert.equal(fixture.api.entries[0].detail.model_hyper_params.prompt_max_tokens, target.context);
  assert.equal(fixture.state().entries[target.id].id, original[0].id);
  assert.equal(fixture.state().entries[models[0].id], undefined);
  assert.equal((await runProviderChange(fixture)).reassigned, 0);
  fixture.write();
  assert.equal((await runProviderChange(fixture)).reassigned, 1);
  assert.deepEqual(fixture.api.entries, original);
  assert.equal(fixture.api.writes.length, 2);
  for (const { method, body } of fixture.api.writes) {
    assert.equal(method, 'update_custom_model');
    assert.equal(body.action, 'update');
    assert.ok(!Object.hasOwn(body, 'ak') && !Object.hasOwn(body, 'sk'));
  }
});

async function pairedProviders(context) {
  const fixture = setup(context);
  const source = { ...models[0], id: 'north/team/one' };
  const target = { ...models[0], id: 'south/team/one', name: 'South' };
  fixture.write([source, target]);
  await fixture.sync();
  fixture.write([source]);
  assert.equal((await runProviderChange(fixture)).disabled, 1);
  fixture.api.writes = [];
  fixture.write([target]);
  return { fixture, source, target };
}

test('switching between recorded providers restores the destination before retiring the source without changing IDs', async context => {
  const { fixture, source, target } = await pairedProviders(context);
  const initial = copy(fixture.api.entries);
  const result = await runProviderChange(fixture);
  assert.equal(result.restored, 1);
  assert.equal(result.disabled, 1);
  assert.equal(result.reassigned, 0);
  assert.deepEqual(result.warnings, []);
  fixture.write([source]);
  await runProviderChange(fixture);
  assert.deepEqual(fixture.api.entries, initial);
  assert.deepEqual(fixture.api.writes.map(({ body }) => [body.model_name, body.status]), [
    [target.id, true], [source.id, false], [source.id, true], [target.id, false],
  ]);
});

test('3.4.45 switches the active provider after a restart without reusing an older disabled record', async context => {
  const { fixture, source, target } = await pairedProviders(context);
  const detectClient = () => ({ platform: 'win32', version: '3.4.45', mode: 'manual', catalogMode: 'managed' });
  const restart = () => runProviderChange(fixture, { detectClient });
  await restart();
  const [retired, active] = copy(fixture.api.entries);
  const third = { ...target, id: 'west/team/one', name: 'West' };
  fixture.api.writes = [];
  fixture.write([third]);
  const result = await restart();
  assert.equal(result.reassigned, 1);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(fixture.api.entries[0], retired);
  assert.equal(fixture.state().entries[third.id].id, active.id);
  assert.equal(fixture.api.entries[1].status, true);
  assert.equal((await restart()).reassigned, 0);
  assert.equal(fixture.api.writes.length, 1);
  fixture.write([source]);
  assert.equal((await restart()).restored, 1);
  assert.deepEqual(fixture.api.entries.map(entry => entry.status), [true, false]);
});

test('returning to full sync clears the retired flag before the next provider change', async context => {
  const { fixture, source, target } = await pairedProviders(context);
  fixture.write([source, target]);
  await fixture.sync();
  assert.equal(fixture.api.entries[1].status, true);
  assert.notEqual(fixture.state().entries[target.id].catalogDisabled, true);
  fixture.write([{ ...source, id: 'west/team/one' }]);
  const result = await runProviderChange(fixture);
  assert.equal(result.reassigned, 0);
  assert.equal(result.warnings[0].code, 'trae_manual_model_required');
});

test('a retired provider does not hide a missing recorded destination during a third switch', async context => {
  const fixture = setup(context);
  const providers = ['east', 'west', 'north'].map(name => ({ ...models[0], id: name + '/one', name }));
  fixture.write(providers);
  await fixture.sync();
  fixture.write([providers[0]]);
  await runProviderChange(fixture);
  fixture.api.entries.pop();
  fixture.api.writes = [];
  fixture.write([providers[2]]);
  const result = await runProviderChange(fixture);
  assert.ok(result.warnings.some(warning => warning.code === 'trae_replacement_not_ready'));
  assert.equal(fixture.api.entries[0].status, true);
  assert.equal(fixture.api.writes.length, 0);
});

test('an edited, missing or conflicting destination does not disable the recorded source', async context => {
  const { fixture, source, target } = await pairedProviders(context);
  const [first, second] = copy(fixture.api.entries);
  for (const entries of [[first, { ...second, name: 'Edited · Magpie' }], [first],
    [first, second, { ...second, id: '999', name: 'Different' }]]) {
    fixture.api.entries = copy(entries);
    const result = await runProviderChange(fixture);
    assert.ok(result.warnings.some(warning => warning.model === source.id && warning.code === 'trae_replacement_not_ready'));
    assert.equal(fixture.api.writes.length, 0);
    assert.deepEqual(fixture.api.entries, entries);
  }
  fixture.write([{ ...target, name: source.name }]);
  fixture.api.entries = [first, second];
  const conflict = await runProviderChange(fixture);
  assert.equal(conflict.disabled, 0);
  assert.equal(fixture.api.writes.length, 0);
});

test('a lost restore response leaves the old provider enabled until readback, without replay', async context => {
  const { fixture, source, target } = await pairedProviders(context);
  fixture.api.failAfter = 'update_custom_model';
  assert.equal((await runProviderChange(fixture)).state, 'pending');
  assert.equal(fixture.api.entries[0].status, true);
  assert.equal(fixture.api.writes.length, 1);
  assert.equal((await runProviderChange(fixture)).disabled, 1);
  assert.deepEqual(fixture.api.writes.map(({ body }) => [body.model_name, body.status]), [
    [target.id, true], [source.id, false],
  ]);
});

test('a provider switch checks the entire model suffix before deferring a removal', async context => {
  const { fixture, target } = await pairedProviders(context);
  fixture.api.entries[1].name = 'Manual edit · Magpie';
  fixture.write([{ ...target, id: 'south/other/one' }]);
  const result = await runProviderChange(fixture);
  assert.equal(result.disabled, 1);
  assert.equal(result.reassigned, 0);
  assert.equal(result.warnings.some(warning => warning.code === 'trae_replacement_not_ready'), false);
});

test('a provider switch checks the latest readback for new destination conflicts', async context => {
  const { fixture, target } = await pairedProviders(context);
  fixture.write([{ ...target, name: 'New name' }]);
  const call = fixture.api.call.bind(fixture.api);
  fixture.api.call = async (...args) => {
    const result = await call(...args);
    fixture.api.entries.push({ ...fixture.api.entries[1], id: '777', name: 'Another entry' });
    return result;
  };
  const result = await runProviderChange(fixture);
  assert.equal(result.disabled, 0);
  assert.equal(fixture.api.entries[0].status, true);
  assert.equal(fixture.api.writes.length, 1);
});

test('switching providers requires both options and unambiguous model IDs, excluding routing groups', async context => {
  const fixture = setup(context);
  await fixture.sync();
  fixture.api.writes = [];
  const target = { ...models[0], id: 'next/one' };
  fixture.write([target, models[1]]);
  assert.equal((await runProviderChange(fixture, { syncExistingModels: false })).state, 'manual');
  assert.equal(fixture.api.writes.length, 0);
  assert.equal((await runProviderChange(fixture, { syncProviderChanges: false })).disabled, 1);
  for (const list of [[target, { ...target, id: 'third/one' }], [{ ...target, id: 'group/one' }],
    [{ ...target, id: 'next/path/one' }], [target, models[0]]]) {
    fixture.write([...list, models[1]]);
    assert.equal((await runProviderChange(fixture)).reassigned, 0);
    assert.equal(fixture.api.entries[0].model, models[0].id);
  }
});

test('a provider switch skips edited entries and conflicting targets', async context => {
  const fixture = setup(context);
  await fixture.sync();
  fixture.api.writes = [];
  const target = { ...models[0], id: 'next/one' };
  fixture.write([target, models[1]]);
  fixture.api.entries.push({ ...fixture.api.entries[0], id: '999', model: target.id, name: 'Other' });
  const status = await runProviderChange(fixture);
  assert.equal(status.warnings[0].code, 'trae_managed_target_conflict');
  fixture.api.entries.pop();
  fixture.api.entries[0].name = 'Edited · Magpie';
  assert.equal((await runProviderChange(fixture)).warnings[0].code, 'model_edited_in_trae');
  assert.equal(fixture.api.writes.length, 0);
});

test('provider switch with lost response rekeys only after readback, without a second write', async context => {
  const fixture = setup(context);
  await fixture.sync();
  fixture.api.writes = [];
  fixture.api.failAfter = 'update_custom_model';
  fixture.write([{ ...models[0], id: 'next/one' }, models[1]]);
  assert.equal((await runProviderChange(fixture)).state, 'pending');
  assert.equal(fixture.state().entries[models[0].id].catalogUpdate.model_name, 'next/one');
  await assert.rejects(fixture.sync(), /trae_managed_update_unconfirmed/);
  const result = await runProviderChange(fixture, { syncProviderChanges: false });
  assert.equal(result.state, 'managed');
  assert.equal(fixture.api.writes.length, 1);
  assert.equal(fixture.state().entries['next/one'].catalogUpdate, undefined);
  assert.equal(fixture.state().entries[models[0].id], undefined);
});

test('provider switch never accepts unchanged ID as a successful write', async context => {
  const fixture = setup(context);
  await fixture.sync();
  fixture.write([{ ...models[0], id: 'next/one' }, models[1]]);
  let attempts = 0;
  fixture.api.call = async () => { attempts++; return { code: 0 }; };
  assert.equal((await runProviderChange(fixture)).code, 'trae_model_update_unverified');
  assert.equal((await runProviderChange(fixture)).code, 'trae_managed_update_unconfirmed');
  assert.equal(attempts, 1);
  assert.equal(fixture.state().entries['next/one'], undefined);
});

test('a provider switch waits for delayed readback and does not bypass ownership on restart', async context => {
  const fixture = setup(context);
  await fixture.sync();
  const old = copy(fixture.api.entries);
  fixture.api.writes = [];
  fixture.write([{ ...models[0], id: 'next/one' }, models[1]]);
  let reads = 0;
  fixture.api.list = async () => ++reads <= 3 ? old : copy(fixture.api.entries);
  assert.equal((await runProviderChange(fixture)).reassigned, 1);
  assert.equal(reads, 4);
  fixture.write();
  fixture.api.failAfter = 'update_custom_model';
  assert.equal((await runProviderChange(fixture)).state, 'pending');
  fixture.api.entries[0].name = 'User edit · Magpie';
  assert.equal((await runProviderChange(fixture)).code, 'trae_managed_update_unconfirmed');
  assert.ok(fixture.state().entries['next/one'].catalogUpdate);
  assert.equal(fixture.api.writes.length, 2);
});

test('managed provider change skips an ambiguous source and can reuse its own disabled entry', async context => {
  const fixture = setup(context);
  fixture.write([...models, { ...models[0], id: 'second/one', name: 'Second' }]);
  await fixture.sync();
  fixture.api.writes = [];
  fixture.write([{ ...models[0], id: 'next/one' }]);
  const status = await runProviderChange(fixture);
  assert.equal(status.reassigned, 0);
  assert.equal(status.warnings[0].code, 'trae_manual_model_required');
  assert.ok(fixture.api.entries.every(item => !item.status));
  fixture.write([{ ...models[1], id: 'next/two' }]);
  assert.equal((await runProviderChange(fixture)).reassigned, 1);
  assert.equal(fixture.api.entries[1].model, 'next/two');
  assert.equal(fixture.api.entries[1].status, true);
});

test('3.4.42 probe remains single-entry and refuses other platforms', async context => {
  const { probe, api, root } = await probeFixture(context);
  const client = { platform: 'win32', version: '3.4.42', app: root, catalogMode: 'managed' };
  const options = { detectClient: () => client };
  await assert.rejects(probe('rename', { detectClient: () => ({ ...client, platform: 'darwin' }) }), /trae_probe_build_required/);
  assert.equal((await probe('rename', options)).state, 'renamed');
  assert.equal((await probe('restore', options)).state, 'restored');
  assert.equal(api.writes.length, 2);
});

test('managed mode requires opt-in, a known journal and matching scope', async t => {
  const fixture = setup(t);
  const run = async options => {
    const monitor = monitorManaged(fixture, options);
    await monitor.ready;
    await monitor.stop();
    return JSON.parse(fs.readFileSync(fixture.paths.status, 'utf8'));
  };
  const noAPI = () => assert.fail('unexpected remote access');
  assert.equal((await run({ apiFactory: noAPI })).code, 'trae_managed_catalog_required');
  await fixture.sync();
  fixture.api.writes = [];
  fixture.write([]);
  assert.equal((await run({ apiFactory: noAPI, syncExistingModels: false })).state, 'manual');
  assert.equal((await run({ apiFactory: noAPI, detectClient: () => ({ mode: 'manual', version: '3.4.38' }) })).state, 'manual');
  fixture.api.session.tenant = 'other';
  assert.equal((await run()).code, 'trae_journal_scope_changed');
  assert.equal(fixture.api.writes.length, 0);
});

test('managed display name changes keep both IDs and respect a Trae-only rename', async context => {
  const fixture = setup(context);
  await fixture.sync();
  const original = copy(fixture.api.entries);
  const reconcile = async name => {
    fixture.write([{ ...models[0], name }, models[1]]);
    const monitor = monitorManaged(fixture);
    await monitor.ready;
    await monitor.stop();
  };
  fixture.api.writes = [];
  await reconcile('Renamed in Magpie');
  assert.equal(fixture.api.writes.length, 1);
  assert.equal(fixture.api.writes[0].method, 'update_custom_model');
  assert.equal(fixture.api.writes[0].body.model_name, models[0].id);
  assert.deepEqual(fixture.api.entries, [{ ...original[0], name: 'Renamed in Magpie · Magpie' }, original[1]]);
  await reconcile(models[0].name);
  assert.deepEqual(fixture.api.entries, original);
  assert.equal(fixture.api.writes.length, 2);
  for (const localName of ['My name · Magpie', 'My name']) {
    fixture.api.entries[0].name = localName;
    await reconcile('Another Magpie name');
    assert.equal(fixture.api.writes.length, 2);
    assert.deepEqual(fixture.api.entries, [{ ...original[0], name: localName }, original[1]]);
  }
});

test('managed mode preserves user edits, adopted models and unowned entries', async t => {
  const fixture = setup(t);
  await fixture.sync();
  const state = fixture.state();
  state.entries[models[1].id].created = false;
  fs.writeFileSync(fixture.paths.state, JSON.stringify(state));
  fixture.api.entries[0].name = 'Edited · Magpie';
  fixture.api.entries.push({ ...fixture.api.entries[0], id: '444', model: 'manual' });
  const original = copy(fixture.api.entries);
  fixture.api.writes = [];
  fixture.write([]);
  const monitor = monitorManaged(fixture);
  await monitor.ready;
  await monitor.stop();
  const status = JSON.parse(fs.readFileSync(fixture.paths.status, 'utf8'));
  assert.equal(status.warnings.length, 2);
  assert.equal(fixture.api.writes.length, 0);
  assert.deepEqual(fixture.api.entries, original);
});

test('managed mode recovers a lost update response without a second write', async t => {
  const fixture = setup(t);
  await fixture.sync();
  fixture.api.writes = [];
  fixture.write([models[0]]);
  fixture.api.failAfter = 'update_custom_model';
  const first = monitorManaged(fixture);
  await first.ready;
  await first.stop();
  assert.equal(fixture.state().entries[models[1].id].catalogUpdate.status, false);
  const second = monitorManaged(fixture);
  await second.ready;
  await second.stop();
  assert.equal(fixture.api.writes.length, 1);
  assert.equal(fixture.state().entries[models[1].id].catalogDisabled, true);
  assert.equal(fixture.state().entries[models[1].id].catalogUpdate, undefined);
});

test('managed updates require a matching readback and do not replay an uncertain write', async t => {
  const fixture = setup(t);
  await fixture.sync();
  fixture.write([]);
  let attempts = 0;
  fixture.api.call = async () => { attempts++; return { code: 0 }; };
  const run = async () => {
    const monitor = monitorManaged(fixture);
    await monitor.ready;
    await monitor.stop();
    return JSON.parse(fs.readFileSync(fixture.paths.status));
  };
  assert.equal((await run()).code, 'trae_model_update_unverified');
  assert.equal(attempts, 1);
  assert.equal((await run()).code, 'trae_managed_update_unconfirmed');
  assert.equal(attempts, 1);
});

test('a managed update stops between writes on listener loss and can continue on recovery', async t => {
  const fixture = setup(t);
  await fixture.sync();
  fixture.api.writes = [];
  fixture.write([]);
  let listening = true;
  const monitor = monitorManaged(fixture, { bridgeListening: () => listening,
    writeDelayMs: 1, sleepImpl: async () => { listening = false; } });
  try {
    await monitor.ready;
    assert.equal(fixture.api.writes.length, 1);
    assert.equal(fixture.state().entries[models[1].id].catalogUpdate, undefined);
    await monitor.tick();
    listening = true;
    await monitor.tick();
    assert.equal(fixture.api.writes.length, 2);
    assert.ok(fixture.api.entries.every(entry => !entry.status));
  } finally { await monitor.stop(); }
});

test('the monitor blocks writes while unbound and reconciles immediately on rebind', async t => {
  const fixture = setup(t);
  let listening = false;
  const monitor = startModelSync({ paths: fixture.paths, interval: 60000, bridgeListening: () => listening,
    detectClient: () => ({ mode: 'native', version: '3.4.36' }),
    apiFactory: () => fixture.api, credentialFactory: () => fixtureAK, ...FAST_SYNC });
  try {
    await monitor.ready;
    assert.equal(JSON.parse(fs.readFileSync(fixture.paths.status)).code, 'trae_bridge_not_listening');
    assert.equal(fixture.api.writes.length, 0);
    listening = true;
    await Promise.all([monitor.tick(), monitor.tick(), monitor.tick()]);
    assert.equal(fixture.api.writes.length, 2);
    listening = false;
    fs.writeFileSync(fixture.paths.control, '{}');
    await monitor.tick();
    assert.equal(fixture.api.entries.length, 0);
  } finally { await monitor.stop(); }
});

test('a mid-batch upgrade prevents further writes until the supported build returns', async t => {
  const fixture = setup(t);
  let supported = true;
  const detectClient = () => supported ? { mode: 'native', version: '3.4.36' } : { mode: 'manual', version: '3.4.38' };
  const monitor = startModelSync({ paths: fixture.paths, detectClient, interval: 60000,
    apiFactory: () => fixture.api, credentialFactory: () => fixtureAK, ...FAST_SYNC,
    writeDelayMs: 1, sleepImpl: async () => { supported = false; } });
  try {
    await monitor.ready;
    assert.equal(fixture.api.writes.length, 1);
    await monitor.tick();
    assert.equal(JSON.parse(fs.readFileSync(fixture.paths.status)).state, 'manual');
    supported = true;
    await monitor.tick();
    assert.equal(fixture.api.entries.length, 2);
    assert.equal(fixture.api.writes.length, 2);
  } finally { await monitor.stop(); }
});

test('native sync monitoring applies a changed connection without waiting for reconciliation interval', async t => {
  const f = setup(t);
  const monitor = startModelSync({ paths: f.paths, nativeSync: true, interval: 60000,
    detectClient: () => ({ mode: 'native', version: '3.4.36' }),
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

test('partial connection files and invalid selections never withdraw the current catalog', async context => {
  const fixture = setup(context);
  await fixture.sync();
  const prior = fixture.state();
  fixture.api.writes.length = 0;
  fs.writeFileSync(fixture.paths.control, JSON.stringify({ version: 2, models: [] }));
  await assert.rejects(fixture.sync(), /trae_connection_incomplete/);
  fixture.write([models[0], models[0]]);
  await assert.rejects(fixture.sync(), /trae_duplicate_model_id/);
  fixture.write([{ id: ' ' }]);
  await assert.rejects(fixture.sync(), /trae_invalid_model_id/);
  assert.deepEqual(fixture.state(), prior);
  assert.equal(fixture.api.writes.length, 0);
});

test('strict reads reject native IDs that cannot round-trip through numeric writes', async () => {
  for (const id of ['0', '001', '9007199254740993', 'bad']) {
    const detail = { custom_config: { custom_model_id: id, status: true } };
    const api = new TraeAPI({}, { request: async () => Response.json({ function_configs: [
      { config_info_list: [{ model_detail_list: [detail] }] },
    ] }) });
    await assert.rejects(api.list({ strict: true }), /trae_catalog_id_invalid/);
  }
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
        const models = modelPresent ? [{ model_name: 'fixture/one', custom_config: { custom_model_id: 100, status: true } }] : [];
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

test('native reconciliation rejects missing status and conflicting catalog groups before writing', async context => {
  const fixture = setup(context);
  const group = status => ({ config_info_list: [{ model_detail_list: [
    { model_name: 'fixture/one', custom_config: { custom_model_id: 100, status } },
  ] }] });
  for (const groups of [[group(undefined)], [group(true), group(false)]]) {
    const calls = [];
    const api = new TraeAPI(fixture.api.session, { request: async url => {
      calls.push(new URL(url).pathname.split('/').at(-1));
      return Response.json({ function_configs: groups });
    } });
    await assert.rejects(syncModels({ paths: fixture.paths, apiFactory: () => api, credentialFactory: () => fixtureAK,
      ...FAST_SYNC }), /trae_catalog_(status_unknown|inconsistent)/);
    assert.deepEqual(calls, ['batch_get_detail_param']);
  }
});

test('a missing detector cannot grant catalog write permission', async context => {
  const fixture = setup(context);
  let opens = 0;
  const monitor = startModelSync({ paths: fixture.paths, nativeSync: true, interval: 60000,
    apiFactory: () => { opens++; return fixture.api; }, credentialFactory: () => fixtureAK, ...FAST_SYNC });
  try {
    await monitor.ready;
    assert.equal(opens, 0);
    assert.equal(JSON.parse(fs.readFileSync(fixture.paths.status)).code, 'trae_installation_unavailable');
  } finally { await monitor.stop(); }
});

test('delayed create visibility cannot cause a second add across retries or restarts', async context => {
  const fixture = setup(context);
  fixture.write([models[0]]);
  const add = fixture.api.call.bind(fixture.api);
  const list = fixture.api.list.bind(fixture.api);
  let visible = false;
  fixture.api.call = async (method, body) => {
    await add(method, body);
    throw new Error('trae_api_503');
  };
  fixture.api.list = () => visible ? list() : [];
  await assert.rejects(fixture.sync(), /trae_api_503/);
  await assert.rejects(fixture.sync(), /trae_model_create_unverified/);
  assert.equal(fixture.state().pending.kind, 'add');
  assert.equal(fixture.api.writes.length, 1);
  visible = true;
  await fixture.sync();
  assert.equal(fixture.state().pending, null);
  assert.equal(fixture.api.writes.length, 1);
});

test('a conflicting create readback never claims ownership of another entry', async context => {
  const fixture = setup(context);
  fixture.api.failAfter = 'add_custom_model';
  await assert.rejects(fixture.sync(), /lost_response/);
  fixture.api.entries[0].status = false;
  await assert.rejects(fixture.sync(), /trae_model_create_conflict/);
  assert.deepEqual(fixture.state().entries, {});
  assert.equal(fixture.api.writes.length, 1);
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
