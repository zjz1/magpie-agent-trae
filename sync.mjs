import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { TraeAPI, readSession, ORIGIN } from './trae-api.mjs';
import { decodeCredential, encodeCredential, localCredential, readNativeCredentialProfile,
  verifyCredentialProfileAgainstCatalog } from './trae-local-token.mjs';
import { LOCAL_TOKEN } from './bridge.mjs';

const CREDENTIAL_FORMAT = 2; // Both AK and empty SK use native envelopes.
const MANAGED_SUFFIX = ' · Magpie';
const MANAGED_NAME_LENGTH = 64;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function syncPaths(home = os.homedir()) {
  const directory = path.join(home, '.config/magpie-trae');
  return { control: path.join(directory, 'connection.json'), state: path.join(directory, 'managed-models.json'), credential: path.join(directory, 'local-credential.json'),
    lock: path.join(directory, 'model-sync.lock'), status: path.join(directory, 'sync-status.json') };
}

function read(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw new Error('sync_file_unreadable'); }
}
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}
function lock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const key = randomUUID();
  const attempt = () => {
    try { fs.writeFileSync(file, JSON.stringify({ pid: process.pid, key }), { flag: 'wx', mode: 0o600 }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const current = read(file);
      if (!Number.isInteger(current?.pid) || current.pid <= 0) throw new Error('sync_lock_invalid');
      try { process.kill(current.pid, 0); throw new Error('sync_busy'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; fs.unlinkSync(file); attempt(); }
    }
  };
  attempt();
  return () => { if (read(file)?.key === key) fs.unlinkSync(file); };
}

export function modelRequest(model, endpoint, ak) {
  if (typeof ak !== 'string' || !ak) throw new Error('trae_credential_required');
  const levels = [...new Set(model.efforts || [])].filter(v => typeof v === 'string' && v !== 'default');
  const params = { thinking_enable: levels.length ? 1 : 0 };
  if (model.context > 0) params.prompt_max_tokens = model.context;
  if (model.output > 0) params.max_tokens = model.output;
  if (levels.length) params.reasoning_param = { parameter: 'reasoning_effort', values: ['default', ...levels] };
  const baseName = String(model.name || model.id || '').slice(0, MANAGED_NAME_LENGTH - MANAGED_SUFFIX.length);
  return { ak, provider: 'custom_openai_compatible', model_name: model.id,
    is_custom: true, auth_type: 0, region: '', sk: '', base_url: endpoint, custom_model_type: '',
    config_detail: { multimodal: !!model.images, model_hyper_params: params, max_turn: 500 },
    display_name: `${baseName}${MANAGED_SUFFIX}` };
}

function configurationFingerprint(entry) {
  return JSON.stringify({ model: entry.model, name: entry.name, baseURL: entry.baseURL, status: entry.status, detail: entry.detail });
}
function credentialDigest(ak) {
  return createHash('sha256').update(String(ak || '')).digest('hex');
}
function serializeFingerprint(configuration, credential) {
  return JSON.stringify({ configuration, credential });
}
function fingerprint(entry) {
  return serializeFingerprint(configurationFingerprint(entry), credentialDigest(entry.ak));
}
function parseCombinedFingerprint(value) {
  if (typeof value !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!parsed || typeof parsed.configuration !== 'string' ||
      !/^[a-f0-9]{64}$/.test(parsed.credential || '')) return null;
  return { configuration: parsed.configuration, credential: parsed.credential };
}
function readManagedSnapshot(managed) {
  let configuration = typeof managed.lastConfig === 'string' ? managed.lastConfig : null;
  let credential = /^[a-f0-9]{64}$/.test(managed.lastCredential || '') ? managed.lastCredential : null;
  if (!configuration || !credential) {
    const combined = parseCombinedFingerprint(managed.last);
    if (combined) {
      configuration ||= combined.configuration;
      credential ||= combined.credential;
    } else if (!configuration && typeof managed.last === 'string' && managed.last) {
      configuration = managed.last;
    }
  }
  return { configuration, credential };
}
function hydrateManagedSnapshot(managed, entry) {
  const snapshot = readManagedSnapshot(managed);
  snapshot.configuration ||= configurationFingerprint(entry);
  snapshot.credential ||= credentialDigest(entry.ak);
  managed.lastConfig = snapshot.configuration;
  managed.lastCredential = snapshot.credential;
  managed.last = serializeFingerprint(snapshot.configuration, snapshot.credential);
}
function setManagedSnapshot(managed, entry) {
  managed.lastConfig = configurationFingerprint(entry);
  managed.lastCredential = credentialDigest(entry.ak);
  managed.last = serializeFingerprint(managed.lastConfig, managed.lastCredential);
}
function isPluginCredential(entry, { expectedAk, profile } = {}) {
  if (expectedAk && entry.ak === expectedAk) return true;
  if (!profile) return false;
  try { return decodeCredential(entry.ak, profile) === LOCAL_TOKEN; }
  catch { return false; }
}
function managedEntryEdited(managed, entry, context = {}) {
  const snapshot = readManagedSnapshot(managed);
  if (snapshot.configuration && snapshot.configuration !== configurationFingerprint(entry)) return true;
  if (!snapshot.credential) return false;
  if (credentialDigest(entry.ak) === snapshot.credential) return false;
  return !isPluginCredential(entry, context);
}
function matchesPendingBefore(entry, before, context = {}) {
  if (configurationFingerprint(entry) !== configurationFingerprint(before)) return false;
  if (entry.ak === before.ak) return true;
  return isPluginCredential(entry, context);
}
function matching(entry, request) {
  return entry.model === request.model_name && entry.provider === request.provider && entry.baseURL === request.base_url;
}
function desiredMatches(entry, request, status = true) {
  return matching(entry, request) && entry.ak === request.ak && entry.name === request.display_name && entry.status === status &&
    isDeepStrictEqual(JSON.parse(JSON.stringify(entry.detail)), JSON.parse(JSON.stringify(request.config_detail)));
}
function updateBody(entry, request, status = true) {
  return { action: 'update', id: Number(entry.id), ...(entry.ak !== request.ak ? { ak: request.ak } : {}), provider: request.provider,
    model_name: request.model_name, status, auth_type: request.auth_type || 0,
    region: request.region || '', sk: request.sk || '', base_url: request.base_url,
    custom_model_type: request.custom_model_type || '', config_detail: request.config_detail,
    display_name: request.display_name };
}
function originalRequest(entry) {
  return { ak: entry.ak, provider: entry.provider, model_name: entry.model, base_url: entry.baseURL,
    auth_type: entry.config.auth_type || 0, sk: entry.config.sk || '', region: entry.config.region || '',
    custom_model_type: entry.config.custom_model_type || '', config_detail: entry.detail, display_name: entry.name };
}

export function desiredRevision(control) {
  const models = Array.isArray(control?.models) ? control.models : [];
  const normalized = models.map(model => ({
    id: String(model?.id || ''), name: String(model?.name || model?.id || ''),
    context: Number(model?.context) || 0, output: Number(model?.output) || 0,
    images: !!model?.images, efforts: [...new Set(model?.efforts || [])].filter(effort => typeof effort === 'string').sort(),
  })).sort((left, right) => left.id.localeCompare(right.id));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function publicErrorCode(error, fallback = 'trae_sync_failed') {
  return /^[a-z_0-9]+$/.test(error?.message || '') ? error.message : fallback;
}

function isTransientWriteError(error) {
  const code = String(error?.code || '').toUpperCase();
  if (['ABORT_ERR', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
    'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(code)) return true;
  const message = String(error?.message || '');
  const status = /^trae_(?:api|response)_(\d{3})$/.exec(message);
  if (status) {
    const value = Number(status[1]);
    return value === 408 || value === 425 || value === 429 || (value >= 500 && value <= 599);
  }
  return /timeout|timed out|socket hang up|fetch failed/i.test(message);
}

function createWriteScheduler({ api, writeDelayMs = 250, retryBaseMs = 250, retryMaxMs = 2000,
  maxWriteAttempts = 3, sleepImpl = delay }) {
  for (const [name, value] of Object.entries({ writeDelayMs, retryBaseMs, retryMaxMs })) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${name}.`);
  }
  if (!Number.isInteger(maxWriteAttempts) || maxWriteAttempts < 1) throw new Error('Invalid maxWriteAttempts.');
  let writes = 0;
  const wait = async milliseconds => { if (milliseconds > 0) await sleepImpl(milliseconds); };
  return {
    async call(method, body, reconcile) {
      for (let attempt = 1; attempt <= maxWriteAttempts; attempt++) {
        await wait(writes > 0 ? writeDelayMs : 0);
        writes++;
        try { return await api.call(method, body); }
        catch (error) {
          if (!isTransientWriteError(error) || attempt === maxWriteAttempts) throw error;
          let retry = method !== 'add_custom_model';
          if (reconcile) {
            try {
              if (await reconcile()) return { code: 0, recovered: true };
              retry = true;
            } catch {
              // Adding is not idempotent. If the catalog cannot be read back,
              // keep the pending journal for the next reconciliation.
              if (method === 'add_custom_model') throw error;
            }
          }
          if (!retry) throw error;
          await wait(Math.min(retryMaxMs, retryBaseMs * (2 ** (attempt - 1))));
        }
      }
      throw new Error('trae_write_retry_exhausted');
    },
  };
}

// Only this plugin's endpoint and IDs are managed. The vendor remains the
// source of truth; nothing is injected into Trae's SQLite cache.
export async function syncModels({ paths = syncPaths(), app, apiFactory, credentialFactory, profileFactory, port = 3498,
  writeDelayMs = 250, retryBaseMs = 250, retryMaxMs = 2000, maxWriteAttempts = 3, refreshDelayMs = 200,
  sleepImpl = delay } = {}) {
  const unlock = lock(paths.lock);
  try {
    const control = read(paths.control, null);
    const connected = control?.version === 2 && typeof control.gatewayKey === 'string' && !!control.gatewayKey && Array.isArray(control.models);
    let state = read(paths.state, null);
    if (!connected && !state) return { state: 'disconnected', models: 0 };
    const injected = !!(apiFactory || credentialFactory);
    let profile = profileFactory ? profileFactory() : null;
    const getProfile = () => profile ||= readNativeCredentialProfile({ app });
    if (connected && !profile && app && !injected) profile = getProfile();
    apiFactory ||= () => new TraeAPI(readSession({ app }), {
      encodeEmptySecret: () => encodeCredential('', getProfile()),
    });
    credentialFactory ||= file => localCredential(file, { profile: getProfile() });
    const api = await apiFactory();
    const writeScheduler = createWriteScheduler({ api, writeDelayMs, retryBaseMs, retryMaxMs, maxWriteAttempts, sleepImpl });
    if (state && state.account !== api.session.account) throw new Error('trae_account_changed');
    const origin = api.session.origin || ORIGIN;
    const tenant = api.session.tenant || '';
    const unrecordedOrigin = state && state.origin == null;
    const unrecordedTenant = state && state.tenant == null;
    const originChanged = state && (state.origin || ORIGIN) !== origin;
    if (state) {
      if (![1, 2].includes(state.version)) throw new Error('sync_state_version_unknown');
      const scopeChanged = (!unrecordedOrigin && originChanged) || (!unrecordedTenant && state.tenant !== tenant);
      if (scopeChanged && (state.pending || Object.keys(state.entries).length)) {
        // Return to the recorded scope to withdraw its entries and verify them first.
        throw new Error('trae_journal_scope_changed');
      }
    }
    let remote = await api.list();
    if (connected && profile && !profile.verified) verifyCredentialProfileAgainstCatalog(profile, remote);
    state ||= { version: 2, account: api.session.account, entries: {}, pending: null };
    if (unrecordedOrigin && originChanged) {
      // Main-era journals assumed the default origin. Do not replay pending work across origins.
      state.pending = null;
      const remoteIDs = new Set(remote.map(e => e.id));
      for (const [model, managed] of Object.entries(state.entries)) {
        if (!remoteIDs.has(managed.id)) delete state.entries[model];
      }
    }
    state.origin = origin;
    state.tenant = tenant;
    if (!state.pending) {
      for (const managed of Object.values(state.entries)) {
        const entry = remote.find(e => e.id === managed.id);
        if (entry) hydrateManagedSnapshot(managed, entry);
      }
      state.version = 2;
    }
    if (!state.pending || unrecordedOrigin || unrecordedTenant) write(paths.state, state);
    if (unrecordedOrigin && originChanged) console.log('Trae model sync: migrated journal from an unrecorded scope');
    const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`;
    const ak = connected ? await credentialFactory(paths.credential) : undefined;
    const desired = connected ? control.models.map(m => modelRequest(m, endpoint, ak)) : [];
    const active = new Set(desired.map(r => r.model_name));
    const warnings = [];
    const save = () => write(paths.state, state);
    const refresh = async (verified = () => true) => {
      for (let attempt = 0; attempt < 6; attempt++) {
        remote = await api.list();
        if (verified(remote)) return;
        if (attempt < 5) await sleepImpl(refreshDelayMs);
      }
    };
    const modelRemoved = async id => !(await api.list()).some(e => e.id === id);
    const remove = async (model, entry) => {
      state.pending = { kind: 'delete', model, before: entry }; save();
      await writeScheduler.call('update_custom_model', { action: 'delete', id: Number(entry.id) }, () => modelRemoved(entry.id));
      await refresh(list => !list.some(e => e.id === entry.id));
      if (remote.some(e => e.id === entry.id)) throw new Error('trae_model_delete_unverified');
      delete state.entries[model]; state.pending = null; save();
    };

    // Recover a response lost after a successful create using its exact tuple.
    if (state.pending?.kind === 'add') {
      const pending = state.pending;
      const found = remote.filter(e => matching(e, pending.request) && e.name === pending.request.display_name);
      if (found.length > 1) throw new Error('ambiguous_managed_model');
      if (found.length) {
        const managed = { id: found[0].id, created: true, credentialFormat: pending.credentialFormat };
        setManagedSnapshot(managed, found[0]);
        state.entries[pending.model] = managed;
      }
      state.pending = null; save();
    }
    if (state.pending?.kind === 'update') {
      const pending = state.pending;
      const entry = remote.find(e => e.id === String(pending.body.id));
      if (!entry) throw new Error('trae_pending_model_missing');
      const expected = pending.body;
      const expectedAK = expected.ak ?? pending.before.ak;
      const target = { ...expected, ak: expectedAK };
      const applied = desiredMatches(entry, target, expected.status);
      if (!applied && !matchesPendingBefore(entry, pending.before, { expectedAk: target.ak, profile })) {
        throw new Error('trae_pending_model_edited');
      }
      // SK is not returned by the catalog. Replay a lost format-repair response
      // even when the visible metadata already matches; the write is idempotent.
      if (!applied || pending.credentialFormat === CREDENTIAL_FORMAT) {
        await writeScheduler.call('update_custom_model', expected, async () =>
          (await api.list()).some(e => e.id === entry.id && desiredMatches(e, target, expected.status)));
        await refresh(list => list.some(e => e.id === entry.id && desiredMatches(e, target, expected.status)));
      }
      const current = remote.find(e => e.id === entry.id);
      if (!current || !desiredMatches(current, target, expected.status)) throw new Error('trae_model_update_unverified');
      if (state.entries[pending.model]) {
        setManagedSnapshot(state.entries[pending.model], current);
        if (pending.credentialFormat) state.entries[pending.model].credentialFormat = pending.credentialFormat;
      }
      if (pending.release) delete state.entries[pending.model];
      state.pending = null; save();
    }
    if (state.pending?.kind === 'delete') {
      const pending = state.pending;
      const entry = remote.find(e => e.id === pending.before.id);
      if (entry) {
        if (!matchesPendingBefore(entry, pending.before, { profile })) throw new Error('trae_pending_model_edited');
        await remove(pending.model, entry);
      } else {
        delete state.entries[pending.model]; state.pending = null; save();
      }
    }

    for (const request of desired) {
      let managed = state.entries[request.model_name];
      let entry = managed && remote.find(e => e.id === managed.id);
      if (!managed) {
        const same = remote.filter(e => matching(e, request));
        if (same.length > 1) throw new Error('ambiguous_model_configuration');
        entry = same[0];
        if (entry) {
          // This includes the local entries made during development; all are
          // journaled before adopting so disconnect puts them back exactly.
          managed = { id: entry.id, created: false, before: entry };
          setManagedSnapshot(managed, entry);
          state.entries[request.model_name] = managed; save();
        } else {
          const duplicate = remote.find(e => e.name === request.display_name && isLoopbackURL(e.baseURL) &&
            !Object.values(state.entries).some(item => String(item.id) === String(e.id)));
          if (duplicate) {
            warnings.push({ model: request.model_name, code: 'duplicate_display_name' });
            continue;
          }
          state.pending = { kind: 'add', model: request.model_name, request, credentialFormat: CREDENTIAL_FORMAT }; save();
          await writeScheduler.call('add_custom_model', request, async () =>
            (await api.list()).some(e => matching(e, request) && e.name === request.display_name));
          await refresh(list => list.some(e => matching(e, request) && e.name === request.display_name));
          entry = remote.find(e => matching(e, request) && e.name === request.display_name);
          if (!entry) throw new Error('trae_model_create_unverified');
          managed = { id: entry.id, created: true, credentialFormat: CREDENTIAL_FORMAT };
          setManagedSnapshot(managed, entry);
          state.entries[request.model_name] = managed; state.pending = null; save();
        }
      }
      if (!entry) { warnings.push({ model: request.model_name, code: 'managed_model_removed_in_trae' }); continue; }
      if (managedEntryEdited(managed, entry, { request, profile })) {
        warnings.push({ model: request.model_name, code: 'model_edited_in_trae' }); continue;
      }
      if (!desiredMatches(entry, request) || managed.credentialFormat !== CREDENTIAL_FORMAT) {
        const body = updateBody(entry, request);
        state.pending = { kind: 'update', model: request.model_name, before: entry, body, credentialFormat: CREDENTIAL_FORMAT }; save();
        await writeScheduler.call('update_custom_model', body, async () =>
          (await api.list()).some(e => e.id === managed.id && desiredMatches(e, request)));
        await refresh(list => list.some(e => e.id === managed.id && desiredMatches(e, request)));
        entry = remote.find(e => e.id === managed.id);
        if (!entry || !desiredMatches(entry, request)) throw new Error('trae_model_update_unverified');
        setManagedSnapshot(managed, entry); managed.credentialFormat = CREDENTIAL_FORMAT; state.pending = null; save();
      }
    }

    // Release only journaled entries: delete our additions, restore adoptions.
    // The same rule applies to catalog removal and full disconnection.
    for (const [model, managed] of Object.entries(state.entries)) {
      if (active.has(model)) continue;
      const entry = remote.find(e => e.id === managed.id);
      if (!entry) { delete state.entries[model]; save(); continue; }
      if (managedEntryEdited(managed, entry, { profile })) {
        warnings.push({ model, code: 'model_edited_in_trae' }); continue;
      }
      if (managed.created) { await remove(model, entry); continue; }
      const request = originalRequest(managed.before), status = managed.before.status;
      if (!desiredMatches(entry, request, status)) {
        const body = updateBody(entry, request, status);
        state.pending = { kind: 'update', model, before: entry, body, release: true }; save();
        await writeScheduler.call('update_custom_model', body, async () =>
          (await api.list()).some(e => e.id === managed.id && desiredMatches(e, request, status)));
        await refresh(list => list.some(e => e.id === managed.id && desiredMatches(e, request, status)));
        const after = remote.find(e => e.id === managed.id);
        if (!after || !desiredMatches(after, request, status)) throw new Error('trae_model_restore_unverified');
      }
      delete state.entries[model]; state.pending = null; save();
    }
    // Keep the catalog revision available in bridge status without exposing credentials.
    const revision = createHash('sha256').update(JSON.stringify(remote.map(e => [e.id, fingerprint(e)]).sort())).digest('hex');
    const result = { state: connected ? 'synced' : 'disconnected', models: desired.length, warnings, revision,
      desiredRevision: desiredRevision(control), ...(profile?.trust ? { trust: profile.trust } : {}), updatedAt: new Date().toISOString() };
    write(paths.status, result);
    return result;
  } finally { unlock(); }
}

export function isLoopbackURL(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  } catch { return false; }
}

function isManagedDisplayName(name) {
  return typeof name === 'string' && name.endsWith(MANAGED_SUFFIX);
}

function healthURLFor(baseURL) {
  const url = new URL(baseURL);
  url.pathname = '/health';
  url.search = '';
  url.hash = '';
  return url;
}

async function localBridgeAnswers(baseURL, fetchImpl) {
  try {
    const response = await fetchImpl(healthURLFor(baseURL), { redirect: 'error', signal: AbortSignal.timeout(2000) });
    if (!response.ok) return false;
    const value = await response.json();
    return value?.name === 'magpie-trae';
  } catch { return false; }
}

function cleanupView(entry) {
  return { id: String(entry.id), model: String(entry.model || ''), name: String(entry.name || ''),
    baseURL: String(entry.baseURL || '') };
}

function journalReferences(state) {
  const ids = new Set(), models = new Set();
  for (const [model, managed] of Object.entries(state?.entries || {})) {
    if (managed?.id != null) ids.add(String(managed.id));
    models.add(String(model));
  }
  const pending = state?.pending;
  if (pending) {
    for (const id of [pending.before?.id, pending.body?.id]) if (id != null) ids.add(String(id));
    for (const model of [pending.model, pending.before?.model, pending.body?.model_name, pending.request?.model_name]) {
      if (model != null) models.add(String(model));
    }
  }
  return { ids, models };
}

async function waitForCatalog({ api, predicate, attempts = 6, delayMs = 200, sleepImpl = delay }) {
  let remote = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    remote = await api.list();
    if (predicate(remote)) return remote;
    if (attempt < attempts - 1) await sleepImpl(delayMs);
  }
  return remote;
}

export async function cleanupModels({ paths = syncPaths(), app, apiFactory, apply = false, fetchImpl = fetch,
  writeDelayMs = 250, retryBaseMs = 250, retryMaxMs = 2000, maxWriteAttempts = 3, refreshDelayMs = 200,
  sleepImpl = delay } = {}) {
  const control = read(paths.control, null);
  const state = read(paths.state, { version: 2, account: null, entries: {}, pending: null });
  if (!state || typeof state !== 'object' || !state.entries || typeof state.entries !== 'object') {
    throw new Error('sync_state_invalid');
  }
  const api = await (apiFactory ? apiFactory() : new TraeAPI(readSession({ app })));
  const remote = await api.list();
  const references = journalReferences(state);
  const selected = new Set((Array.isArray(control?.models) ? control.models : [])
    .map(model => String(model?.id || '')).filter(Boolean));
  const probes = new Map();
  const bridgeAnswers = baseURL => {
    const origin = new URL(baseURL).origin;
    if (!probes.has(origin)) probes.set(origin, localBridgeAnswers(baseURL, fetchImpl));
    return probes.get(origin);
  };
  const candidates = [], kept = [];
  for (const entry of remote) {
    if (!isManagedDisplayName(entry.name) || !isLoopbackURL(entry.baseURL)) continue;
    const view = cleanupView(entry);
    if (references.ids.has(String(entry.id)) || references.models.has(String(entry.model))) {
      kept.push({ ...view, reason: 'managed' }); continue;
    }
    if (selected.has(String(entry.model))) {
      kept.push({ ...view, reason: 'selected' }); continue;
    }
    if (await bridgeAnswers(entry.baseURL)) {
      kept.push({ ...view, reason: 'active_bridge' }); continue;
    }
    candidates.push(view);
  }
  const base = { inspected: remote.length, candidates, kept };
  if (!apply) return { state: 'preview', ...base, deleted: [], attempted: [], remaining: [] };
  if (!candidates.length) return { state: 'clean', ...base, deleted: [], attempted: [], remaining: [] };

  const writeScheduler = createWriteScheduler({ api, writeDelayMs, retryBaseMs, retryMaxMs, maxWriteAttempts, sleepImpl });
  const attempted = [], deleted = [];
  let failed = null;
  for (const candidate of candidates) {
    attempted.push(candidate);
    const id = Number(candidate.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      failed = { id: candidate.id, code: 'trae_cleanup_invalid_id' };
      break;
    }
    try {
      await writeScheduler.call('update_custom_model', { action: 'delete', id }, async () =>
        !(await api.list()).some(entry => String(entry.id) === String(candidate.id)));
      deleted.push(candidate);
    } catch (error) {
      failed = { id: candidate.id, code: publicErrorCode(error, 'trae_cleanup_failed') };
      break;
    }
  }

  let after;
  try {
    const attemptedIDs = new Set(attempted.map(candidate => String(candidate.id)));
    after = await waitForCatalog({ api, attempts: 6, delayMs: refreshDelayMs, sleepImpl,
      predicate: list => [...attemptedIDs].every(id => !list.some(entry => String(entry.id) === id)) });
  } catch {
    return { state: 'partial', code: 'trae_cleanup_readback_failed', ...base, deleted, attempted, remaining: attempted,
      ...(failed ? { failed } : {}) };
  }
  const remaining = attempted.filter(candidate => after.some(entry => String(entry.id) === String(candidate.id)));
  const verifiedDeleted = attempted.filter(candidate => !remaining.some(entry => entry.id === candidate.id));
  if (failed || remaining.length) {
    return { state: 'partial', code: failed?.code || 'trae_cleanup_unverified', ...base, deleted: verifiedDeleted,
      attempted, remaining, ...(failed ? { failed } : {}) };
  }
  return { state: 'cleaned', ...base, deleted: verifiedDeleted, attempted, remaining: [] };
}

export function startModelSync(options = {}) {
  let busy = null, stopped = false, last = '', previous = '', checked = 0;
  let watcher, debounce;
  const paths = options.paths || syncPaths();
  const native = options.nativeSync !== false;
  const readControl = () => {
    try { const content = fs.readFileSync(paths.control, 'utf8'); return { content, control: JSON.parse(content) }; }
    catch { return { content: '', control: null }; }
  };
  // The background sync reduces every error to a short code for the status
  // file. The real reason is logged here too, or a path-bearing failure such
  // as ENOENT would read as nothing but trae_sync_failed.
  const tick = () => {
    if (stopped) return;
    if (busy) return busy.then(() => stopped ? undefined : tick());
    const { content, control } = readControl();
    if (content === previous && Date.now() - checked < 60000) return;
    checked = Date.now();
    const work = native ? syncModels({ ...options, paths }) : Promise.resolve({
      state: 'manual', models: Array.isArray(control?.models) ? control.models.length : 0,
      desiredRevision: desiredRevision(control), version: options.client?.version || null,
      code: options.client?.version ? 'trae_version_unsupported' : 'trae_installation_unavailable',
      updatedAt: new Date().toISOString(),
    }).then(result => { write(paths.status, result); return result; });
    busy = work.then(() => { last = ''; previous = content; }).catch(e => {
      if (e.message === 'sync_busy') return;
      const code = /^[a-z_0-9]+$/.test(e.message) ? e.message : 'trae_sync_failed';
      if (code !== last) { console.error(`Trae model sync: ${code}${code === e.message ? '' : ` (${e.message})`}`); last = code; }
      try { write(paths.status, { state: 'pending', code, updatedAt: new Date().toISOString() }); } catch { /* Leave recoverable state alone. */ }
    }).finally(() => {
      busy = null;
    });
    return busy;
  };
  try {
    watcher = fs.watch(path.dirname(paths.control), { persistent: false }, (_event, filename) => {
      if (filename && filename.toString() !== path.basename(paths.control)) return;
      clearTimeout(debounce);
      debounce = setTimeout(tick, 50); debounce.unref?.();
    });
    watcher.on('error', () => { watcher?.close(); watcher = null; });
    watcher.unref?.();
  } catch { watcher = null; }
  const ready = tick() || Promise.resolve();
  const timer = setInterval(tick, options.interval ?? 5000); timer.unref?.();
  return { ready, tick, stop: async () => {
    stopped = true; clearInterval(timer); clearTimeout(debounce);
    watcher?.close(); await busy;
  } };
}
