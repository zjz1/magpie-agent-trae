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
import { manualReason, supportsManagedCatalog } from './installation.mjs';
import { catalogFields, confirmManagedChanges, MANAGED_SUFFIX, ownedModel, preservedFields,
  reconcileManagedCatalog, updateManaged } from './managed-catalog.mjs';

const CREDENTIAL_FORMAT = 2; // Both AK and empty SK use native envelopes.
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
  return { ak, provider: 'custom_openai_compatible', model_name: model.id,
    is_custom: true, auth_type: 0, region: '', sk: '', base_url: endpoint, custom_model_type: '',
    ...catalogFields(model) };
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
  if (entry.status === true) delete managed.catalogDisabled;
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

function confirmNativeChange(state, entries, endpoint) {
  const { kind, model, request, before, body, credentialFormat, release } = state.pending;
  const adding = kind === 'add';
  const expected = adding ? request : body;
  const records = Object.values(state.entries ?? {});
  const invalid = () => { throw new Error('trae_native_change_unconfirmed'); };
  if (state.version !== 2 || !state.entries || Array.isArray(state.entries) ||
      !['add', 'update'].includes(kind) || release || credentialFormat !== CREDENTIAL_FORMAT ||
      typeof model !== 'string' || !model.trim() || Object.hasOwn(Object.prototype, model) ||
      expected?.model_name !== model || expected.provider !== 'custom_openai_compatible' || expected.base_url !== endpoint ||
      !isManagedDisplayName(expected.display_name) || !expected.config_detail) invalid();
  const candidates = entries.filter(item => item.model === model || item.name === expected.display_name);
  const current = candidates[0];
  if (candidates.length !== 1 || !current.detail || !current.ak ||
      !desiredMatches(current, adding ? request : { ...body, ak: before?.ak })) invalid();
  const managed = state.entries[model];
  if (adding) {
    if (Object.hasOwn(state.entries, model) || records.some(item => item?.id === current.id) ||
        !Number.isSafeInteger(Number(current.id)) || Number(current.id) < 1 || String(Number(current.id)) !== current.id) invalid();
  } else if (managed?.credentialFormat !== CREDENTIAL_FORMAT || body.action !== 'update' || body.status !== true ||
      Object.hasOwn(body, 'ak') || String(body.id) !== managed.id || current.id !== managed.id ||
      !ownedModel(before, managed, model, endpoint, credentialDigest) || configurationFingerprint(before) !== managed.lastConfig ||
      preservedFields(before) !== preservedFields(current)) invalid();
  const snapshot = adding ? { id: current.id, created: true, credentialFormat } : { ...managed };
  setManagedSnapshot(snapshot, current);
  state.entries[model] = snapshot;
  state.pending = null;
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

function createWriteScheduler({ api, beforeWrite, writeDelayMs = 250, retryBaseMs = 250, retryMaxMs = 2000,
  maxWriteAttempts = 3, sleepImpl = delay }) {
  for (const [name, value] of Object.entries({ writeDelayMs, retryBaseMs, retryMaxMs })) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${name}.`);
  }
  if (!Number.isInteger(maxWriteAttempts) || maxWriteAttempts < 1) throw new Error('Invalid maxWriteAttempts.');
  let writes = 0;
  const wait = async milliseconds => { if (milliseconds > 0) await sleepImpl(milliseconds); };
  return {
    async call(method, body, reconcile, journal) {
      for (let attempt = 1; attempt <= maxWriteAttempts; attempt++) {
        await wait(writes > 0 ? writeDelayMs : 0);
        beforeWrite?.();
        if (attempt === 1) journal?.();
        writes++;
        try { return await api.call(method, body); }
        catch (error) {
          if (!isTransientWriteError(error) || attempt === maxWriteAttempts) throw error;
          let retry = method !== 'add_custom_model';
          if (reconcile) {
            try {
              if (await reconcile()) return { code: 0, recovered: true };
              retry = method !== 'add_custom_model' || error.message === 'trae_api_429';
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

const PROBE_NAME = /^Magpie probe [a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12} · Magpie$/;

export async function probeManagedModel({ paths = syncPaths(), detectClient, apiFactory, model, port = 3498,
  action = 'check', sleepImpl = delay }) {
  if (!['check', 'rename', 'restore', 'confirm-original'].includes(action) || typeof model !== 'string' || !model.trim() ||
    !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('trae_probe_invalid_arguments');
  const unlock = lock(paths.lock);
  try {
    const client = detectClient();
    if (!supportsManagedCatalog(client) || !client.app) {
      throw new Error('trae_probe_build_required');
    }
    const marker = paths.state + '.probe';
    const pending = read(marker, null);
    const state = read(paths.state, null);
    if (state?.version !== 2 || !state.entries || state.pending || !Object.hasOwn(state.entries, model) ||
      Object.values(state.entries).some(item => item?.catalogUpdate)) throw new Error('trae_probe_journal_required');
    const managed = state.entries[model];
    if (managed?.created !== true || !managed.lastConfig || !managed.lastCredential || managed.catalogDisabled) {
      throw new Error('trae_probe_journal_required');
    }
    if ((pending && (pending.model !== model || pending.id !== managed.id || action === 'rename' ||
      !['rename', 'restore'].includes(pending.action) || typeof pending.name !== 'string' || !PROBE_NAME.test(pending.name))) ||
      (!pending && ['restore', 'confirm-original'].includes(action))) throw new Error('trae_probe_state_conflict');
    const api = await apiFactory(client);
    if (!state.account || api.session.account !== state.account || state.origin !== (api.session.origin || ORIGIN) ||
      state.tenant !== (api.session.tenant || '')) throw new Error('trae_journal_scope_changed');
    const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`;
    const owns = item => ownedModel(item, managed, model, endpoint, credentialDigest) && item.status === true;
    const entries = await api.list({ strict: true });
    const found = entries.filter(item => item.id === managed.id);
    const entry = found[0];
    if (found.length !== 1 || !owns(entry)) throw new Error('trae_managed_identity_changed');
    if (!pending && entries.some(item => item.id !== managed.id && item.model === model)) {
      throw new Error('trae_managed_target_conflict');
    }
    const original = JSON.parse(managed.lastConfig);
    if (!original.name?.endsWith(MANAGED_SUFFIX)) throw new Error('trae_probe_journal_required');
    if (!pending && entries.some(item => item.id !== managed.id && item.name === original.name)) {
      throw new Error('duplicate_display_name');
    }
    const unchanged = configurationFingerprint(entry) === managed.lastConfig;
    const testName = pending?.name ?? 'Magpie probe ' + randomUUID() + MANAGED_SUFFIX;
    if (configurationFingerprint({ ...entry, name: original.name }) !== managed.lastConfig ||
      (!unchanged && (!pending || entry.name !== testName)) ||
      (pending && pending.preserved !== preservedFields(entry))) throw new Error('trae_probe_entry_changed');
    const others = list => createHash('sha256').update(JSON.stringify(list.filter(item => item.id !== managed.id)
      .map(item => [item.id, item.provider, fingerprint(item), preservedFields(item)]).sort())).digest('hex');
    const baseline = others(entries);
    if (action === 'check') return { state: unchanged ? 'original' : 'renamed', pending: !!pending,
      ...(!unchanged ? { probeName: testName } : {}),
      otherModelsUnchanged: pending ? pending.baseline === baseline : null };
    if (action === 'confirm-original' && !unchanged) throw new Error('trae_probe_entry_changed');
    if (pending && unchanged) {
      if (pending.action !== 'restore' && action !== 'confirm-original') throw new Error('trae_probe_restore_unconfirmed');
      fs.unlinkSync(marker);
      return { state: 'restored', otherModelsUnchanged: pending.baseline === baseline };
    }
    if (pending?.action === 'restore') throw new Error('trae_probe_restore_unconfirmed');
    const name = pending ? original.name : testName;
    if (entries.some(item => item.name === name)) throw new Error('duplicate_display_name');
    const beforeWrite = () => {
      if (!isDeepStrictEqual(client, detectClient()) || !isDeepStrictEqual(state, read(paths.state, null)) ||
        !isDeepStrictEqual(pending, read(marker, null))) throw new Error('trae_probe_state_conflict');
    };
    const writeScheduler = createWriteScheduler({ api, beforeWrite, maxWriteAttempts: 1 });
    const fields = { display_name: name, status: true, config_detail: JSON.parse(JSON.stringify(entry.detail)) };
    const { entries: after } = await updateManaged({ entry, fields, owns, api, writeScheduler,
      wait: () => sleepImpl(200), journal: () => write(marker, { model, id: managed.id, name: testName,
        preserved: preservedFields(entry), baseline: pending?.baseline ?? baseline, action }) });
    const otherModelsUnchanged = others(after) === (pending?.baseline ?? baseline);
    if (pending) fs.unlinkSync(marker);
    return pending ? { state: 'restored', otherModelsUnchanged } : { state: 'renamed', probeName: testName, otherModelsUnchanged };
  } finally { unlock(); }
}

// Only this plugin's endpoint and IDs are managed. The vendor remains the
// source of truth; nothing is injected into Trae's SQLite cache.
export async function syncModels({ paths = syncPaths(), app, apiFactory, credentialFactory, profileFactory, port = 3498,
  managedOnly = false, syncProviderChanges = false, managedModelId = '', client, beforeWrite,
  writeDelayMs = 250, retryBaseMs = 250, retryMaxMs = 2000, maxWriteAttempts = 3, refreshDelayMs = 200,
  sleepImpl = delay } = {}) {
  const unlock = lock(paths.lock);
  try {
    if (fs.existsSync(paths.state + '.probe')) throw new Error('trae_probe_pending');
    if (managedOnly && !supportsManagedCatalog(client)) throw new Error('trae_managed_build_required');
    const control = read(paths.control, null);
    const connected = control?.version === 2 && typeof control.gatewayKey === 'string' && !!control.gatewayKey && Array.isArray(control.models);
    if (!connected && control && ['gatewayKey', 'models', 'baseURL'].some(field => Object.hasOwn(control, field))) {
      throw new Error('trae_connection_incomplete');
    }
    if (connected) {
      const ids = control.models.map(model => model?.id);
      if (ids.some(id => typeof id !== 'string' || !id.trim() || Object.hasOwn(Object.prototype, id))) {
        throw new Error('trae_invalid_model_id');
      }
      if (new Set(ids).size !== ids.length) throw new Error('trae_duplicate_model_id');
    }
    let state = read(paths.state, null);
    const pendingManaged = Object.values(state?.entries ?? {}).some(entry => entry?.catalogUpdate);
    if (managedModelId !== '') {
      let reason = scopeError(managedModelId, managedOnly);
      if (!reason && connected && !control.models.some(model => model.id === managedModelId)) {
        reason = 'trae_scoped_model_missing';
      }
      if (!reason && (state?.pending || Object.entries(state?.entries ?? {}).some(([model, record]) => {
        const change = record?.catalogUpdate;
        return change && (model !== managedModelId || change.model_name !== undefined || change.status !== true);
      }))) reason = 'trae_scoped_journal_pending';
      if (reason) {
        const result = manualSyncStatus(client, control, null, reason);
        write(paths.status, result);
        return result;
      }
    }
    if (!managedOnly && pendingManaged && (!connected || client?.mode !== 'native' || !beforeWrite)) {
      throw new Error('trae_managed_update_unconfirmed');
    }
    const hasManaged = state?.pending?.kind === 'add' || Object.values(state?.entries ?? {}).some(entry => entry?.created === true);
    if (managedOnly && (!connected || !hasManaged)) {
      const result = { state: connected ? 'manual' : 'disconnected', version: client.version,
        code: connected ? 'trae_managed_catalog_required' : 'trae_disconnected',
        models: connected ? control.models.length : 0, updatedAt: new Date().toISOString() };
      write(paths.status, result);
      return result;
    }
    if (!connected && !state) return { state: 'disconnected', models: 0 };
    if (managedOnly && !beforeWrite) throw new Error('trae_managed_monitor_required');
    const injected = !!(apiFactory || credentialFactory);
    let profile = profileFactory ? profileFactory() : null;
    const getProfile = () => profile ||= readNativeCredentialProfile({ app });
    if (!managedOnly && connected && !profile && app && !injected) profile = getProfile();
    apiFactory ||= () => new TraeAPI(readSession({ app }), {
      encodeEmptySecret: () => encodeCredential('', getProfile()),
    });
    credentialFactory ||= file => localCredential(file, { profile: getProfile() });
    const api = await apiFactory();
    const writeScheduler = createWriteScheduler({ api, beforeWrite, writeDelayMs, retryBaseMs, retryMaxMs,
      maxWriteAttempts: managedOnly ? 1 : maxWriteAttempts, sleepImpl });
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
    const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`;
    if (managedOnly || pendingManaged) {
      if (!state.account || unrecordedOrigin || unrecordedTenant || state.origin !== origin || state.tenant !== tenant) {
        throw new Error('trae_journal_scope_changed');
      }
    }
    const listCatalog = () => api.list({ strict: true });
    let remote = await listCatalog();
    if (!managedOnly && connected && profile && !profile.verified) verifyCredentialProfileAgainstCatalog(profile, remote);
    if (pendingManaged || (managedOnly && state.pending)) {
      if (pendingManaged) {
        confirmManagedChanges({ state, entries: remote, endpoint, credentialDigest, setManagedSnapshot });
      } else {
        confirmNativeChange(state, remote, endpoint);
      }
      beforeWrite();
      write(paths.state, state);
    }
    if (managedOnly) {
      const summary = await reconcileManagedCatalog({ state, models: control.models, endpoint, api, entries: remote, writeScheduler,
        syncProviderChanges: syncProviderChanges === true,
        managedModelId,
        configurationFingerprint, credentialDigest, setManagedSnapshot, save: () => write(paths.state, state),
        wait: () => sleepImpl(refreshDelayMs) });
      beforeWrite?.();
      const result = { ...summary, version: client.version, models: control.models.length,
        ...(managedModelId ? { scope: 'single' } : { desiredRevision: desiredRevision(control) }),
        updatedAt: new Date().toISOString() };
      write(paths.status, result);
      return result;
    }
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
    const ak = connected ? await credentialFactory(paths.credential) : undefined;
    const desired = connected ? control.models.map(m => modelRequest(m, endpoint, ak)) : [];
    const active = new Set(desired.map(r => r.model_name));
    const warnings = [];
    const save = () => write(paths.state, state);
    const refresh = async (verified = () => true) => {
      for (let attempt = 0; attempt < 6; attempt++) {
        remote = await listCatalog();
        if (verified(remote)) return;
        if (attempt < 5) await sleepImpl(refreshDelayMs);
      }
    };
    const modelRemoved = async id => !(await listCatalog()).some(e => e.id === id);
    const remove = async (model, entry) => {
      state.pending = { kind: 'delete', model, before: entry }; save();
      await writeScheduler.call('update_custom_model', { action: 'delete', id: Number(entry.id) }, () => modelRemoved(entry.id));
      await refresh(list => !list.some(e => e.id === entry.id));
      if (remote.some(e => e.id === entry.id)) throw new Error('trae_model_delete_unverified');
      delete state.entries[model]; state.pending = null; save();
    };

    const createdEntry = (list, request) => {
      const found = list.filter(entry => matching(entry, request));
      if (found.length > 1) throw new Error('ambiguous_managed_model');
      if (found.length && !desiredMatches(found[0], request)) throw new Error('trae_model_create_conflict');
      return found[0];
    };

    if (state.pending?.kind === 'add') {
      const pending = state.pending;
      if (!createdEntry(remote, pending.request)) await refresh(list => createdEntry(list, pending.request));
      const found = createdEntry(remote, pending.request);
      if (!found) throw new Error('trae_model_create_unverified');
      const managed = { id: found.id, created: true, credentialFormat: pending.credentialFormat };
      setManagedSnapshot(managed, found);
      state.entries[pending.model] = managed;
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
          (await listCatalog()).some(e => e.id === entry.id && desiredMatches(e, target, expected.status)));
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
        if (active.has(pending.model)) {
          state.pending = null; save();
        } else await remove(pending.model, entry);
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
          try {
            await writeScheduler.call('add_custom_model', request, async () => createdEntry(await listCatalog(), request), () => {
              state.pending = { kind: 'add', model: request.model_name, request, credentialFormat: CREDENTIAL_FORMAT };
              save();
            });
          } catch (error) {
            if (/^trae_api_(400|401|403|404|422|429)$/.test(error.message)) {
              state.pending = null;
              save();
            }
            throw error;
          }
          await refresh(list => createdEntry(list, request));
          entry = createdEntry(remote, request);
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
          (await listCatalog()).some(e => e.id === managed.id && desiredMatches(e, request)));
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
          (await listCatalog()).some(e => e.id === managed.id && desiredMatches(e, request, status)));
        await refresh(list => list.some(e => e.id === managed.id && desiredMatches(e, request, status)));
        const after = remote.find(e => e.id === managed.id);
        if (!after || !desiredMatches(after, request, status)) throw new Error('trae_model_restore_unverified');
      }
      delete state.entries[model]; state.pending = null; save();
    }
    // Keep the catalog revision available in bridge status without exposing credentials.
    beforeWrite?.();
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
    if (managed?.catalogUpdate?.model_name) models.add(managed.catalogUpdate.model_name);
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
  if (apply && fs.existsSync(paths.state + '.probe')) throw new Error('trae_probe_pending');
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

function scopeError(model, managedOnly) {
  if (model === '') return null;
  if (typeof model !== 'string' || !/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/u.test(model) || model.startsWith('group/')) {
    return 'trae_managed_model_id_invalid';
  }
  return managedOnly ? null : 'trae_managed_model_scope_requires_opt_in';
}

function manualSyncStatus(client, control, previous, code) {
  const desired = desiredRevision(control);
  const baseline = ['synced', 'managed'].includes(previous?.state) && !previous.warnings?.length
    ? previous.desiredRevision : previous?.lastSyncedRevision;
  return {
    state: 'manual', models: Array.isArray(control?.models) ? control.models.length : 0,
    version: client?.version ?? null, desiredRevision: desired,
    code: code ?? manualReason(client),
    ...(/^[a-f0-9]{64}$/.test(baseline ?? '') ? { lastSyncedRevision: baseline, catalogChanged: baseline !== desired } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export function startModelSync(options = {}) {
  let busy = null, rerun = false, stopped = false, last = '', previous = '', checked = 0;
  let watcher, debounce;
  const paths = options.paths || syncPaths();
  let previousClient = null;
  const detect = options.detectClient ?? (() => options.client);
  const listening = options.bridgeListening ?? (() => true);
  const clientState = client => [client?.app, client?.version, client?.mode, client?.catalogMode, client?.trust, client?.catalogReason];
  const manual = (client, control, code) => {
    let prior;
    try { prior = read(paths.status, null); } catch { prior = null; }
    const result = manualSyncStatus(client, control, prior, code);
    write(paths.status, result);
    return result;
  };
  const readControl = () => {
    try { const content = fs.readFileSync(paths.control, 'utf8'); return { content, control: JSON.parse(content) }; }
    catch { return { content: '', control: null }; }
  };
  const reconcile = async () => {
    const { content, control } = readControl();
    const client = detect();
    const managedOnly = supportsManagedCatalog(client) &&
      options.syncExistingModels === true && typeof options.bridgeListening === 'function';
    const scopedSync = options.syncManagedModelId === undefined ? '' : options.syncManagedModelId;
    const scopeReason = scopeError(scopedSync, managedOnly);
    const native = options.nativeSync !== false && (managedOnly || client?.mode === 'native');
    const expected = clientState(client);
    const currentClient = [...expected, listening()];
    if (content === previous && isDeepStrictEqual(currentClient, previousClient) && Date.now() - checked < 60000) return;
    checked = Date.now();
    const beforeWrite = () => {
      if (stopped) throw new Error('trae_sync_stopped');
      if (control?.gatewayKey && !listening()) throw new Error('trae_bridge_not_listening');
      if (!isDeepStrictEqual(clientState(detect()), expected)) throw new Error('trae_installation_changed');
      if (readControl().content !== content) throw new Error('trae_catalog_changed');
    };
    try {
      if (scopeReason || !native) manual(client, control, scopeReason ?? undefined);
      else {
        beforeWrite();
        await syncModels({ ...options, paths, client, app: client?.app ?? options.app, managedOnly,
          managedModelId: scopedSync, beforeWrite });
      }
      last = '';
    } catch (error) {
      if (stopped || error.message === 'sync_busy') return;
      const code = publicErrorCode(error);
      if (['trae_credential_version_unsupported', 'trae_credential_build_unsupported',
        'trae_credential_layout_unsupported'].includes(code)) {
        manual(detect(), control, code === 'trae_credential_version_unsupported' ? 'trae_version_unsupported' : code);
      } else {
        if (code !== last) console.error('Trae model sync: ' + code);
        last = code;
        previousClient = null;
        write(paths.status, { state: 'pending', code, version: client?.version, updatedAt: new Date().toISOString() });
        if (code === 'trae_installation_changed' || code === 'trae_catalog_changed') return;
      }
    }
    previous = content;
    previousClient = currentClient;
  };
  const tick = () => {
    if (stopped) return;
    if (busy) { rerun = true; return busy; }
    busy = (async () => {
      do {
        rerun = false;
        try { await reconcile(); }
        catch (error) { console.error('Trae model sync: ' + publicErrorCode(error)); }
      } while (rerun && !stopped);
    })().finally(() => { busy = null; });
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
