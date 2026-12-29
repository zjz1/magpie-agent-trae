import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';

export const MANAGED_SUFFIX = ' · Magpie';

export function catalogFields(model) {
  const levels = [...new Set(model.efforts || [])].filter(level => typeof level === 'string' && level !== 'default');
  const params = { thinking_enable: levels.length ? 1 : 0 };
  if (model.context > 0) params.prompt_max_tokens = model.context;
  if (model.output > 0) params.max_tokens = model.output;
  if (levels.length) params.reasoning_param = { parameter: 'reasoning_effort', values: ['default', ...levels] };
  const baseName = String(model.name || model.id || '').slice(0, 64 - MANAGED_SUFFIX.length);
  return { config_detail: { multimodal: !!model.images, model_hyper_params: params, max_turn: 500 },
    display_name: baseName + MANAGED_SUFFIX };
}

function matches(entry, fields) {
  return entry?.name === fields.display_name && (!fields.model_name || entry.model === fields.model_name) &&
    entry.status === fields.status &&
    !!entry.detail && isDeepStrictEqual(JSON.parse(JSON.stringify(entry.detail)), fields.config_detail);
}

function uniqueModels(ids) {
  const unique = new Map();
  for (const id of ids) {
    const split = id.indexOf('/');
    if (split <= 0 || id.startsWith('group/') || split === id.length - 1) continue;
    const suffix = id.slice(split + 1);
    unique.set(suffix, unique.has(suffix) ? null : id);
  }
  return unique;
}

function providerChanges(records, desired, entries) {
  const removed = Object.keys(records).filter(model => !desired.has(model));
  const disabled = new Set(entries.filter(entry => entry.status === false).map(entry => entry.id));
  const active = uniqueModels(removed.filter(model => {
    const record = records[model];
    return record?.catalogDisabled !== true || !disabled.has(record.id);
  }));
  const previous = uniqueModels(removed);
  const changes = new Map();
  const paired = new Map();
  for (const [suffix, target] of uniqueModels(desired.keys())) {
    const source = active.has(suffix) ? active.get(suffix) : previous.get(suffix);
    if (!source || !target) continue;
    if (Object.hasOwn(records, target)) paired.set(source, target);
    else changes.set(source, target);
  }
  return { changes, paired };
}

function conflicts(entries, id, target, name) {
  return entries.some(item => item.id !== id && (item.model === target || item.name === name));
}

export function ownedModel(entry, managed, model, endpoint, credentialDigest) {
  return managed?.created === true && !!managed.lastConfig && !!entry && entry.id === managed.id &&
    String(Number(entry.id)) === entry.id && Number.isSafeInteger(Number(entry.id)) && Number(entry.id) > 0 &&
    entry.model === model && entry.provider === 'custom_openai_compatible' && entry.baseURL === endpoint &&
    entry.name?.endsWith(MANAGED_SUFFIX) && !!entry.ak && credentialDigest(entry.ak) === managed.lastCredential &&
    !!entry.detail && typeof entry.status === 'boolean';
}

export function preservedFields(entry) {
  const values = ['auth_type', 'region', 'custom_model_type', 'sk'].map(key => entry.config?.[key]);
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export async function updateManaged({ entry, fields, api, writeScheduler, owns, journal, wait }) {
  const body = { action: 'update', id: Number(entry.id), model_name: entry.model, provider: entry.provider,
    base_url: entry.baseURL, ...fields };
  const preserved = preservedFields(entry);
  await writeScheduler.call('update_custom_model', body, undefined, journal);
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await wait();
    const entries = await api.list({ strict: true });
    const found = entries.filter(item => item.id === entry.id);
    const current = found[0];
    if (found.length !== 1 || !owns(current)) throw new Error('trae_managed_identity_changed');
    if (fields.model_name && conflicts(entries, entry.id, fields.model_name, fields.display_name)) {
      throw new Error('trae_managed_target_conflict');
    }
    if (preservedFields(current) !== preserved) throw new Error('trae_managed_fields_changed');
    if (matches(current, fields)) return { current, entries };
  }
  throw new Error('trae_model_update_unverified');
}

function commitChange(state, model, managed, current, setManagedSnapshot) {
  if (current.model !== model) {
    if (Object.hasOwn(state.entries, current.model) || Object.hasOwn(Object.prototype, current.model)) {
      throw new Error('trae_managed_target_conflict');
    }
    state.entries[current.model] = managed;
    delete state.entries[model];
  }
  setManagedSnapshot(managed, current);
  managed.catalogDisabled = !current.status;
  delete managed.catalogUpdate;
  delete managed.preserved;
}

export function confirmManagedChanges({ state, entries, endpoint, credentialDigest, setManagedSnapshot }) {
  if (state.version !== 2 || !state.entries || state.pending) throw new Error('trae_managed_journal_unavailable');
  for (const [model, managed] of Object.entries(state.entries)) {
    const fields = managed?.catalogUpdate;
    if (!fields) continue;
    const current = entries.find(item => item.id === managed.id);
    const target = fields.model_name ?? model;
    if (target !== model && conflicts(entries, managed.id, target, fields.display_name)) {
      throw new Error('trae_managed_target_conflict');
    }
    if (!ownedModel(current, managed, target, endpoint, credentialDigest)) {
      if (target !== model && ownedModel(current, managed, model, endpoint, credentialDigest)) {
        throw new Error('trae_managed_update_unconfirmed');
      }
      throw new Error('trae_managed_identity_changed');
    }
    if (managed.preserved !== preservedFields(current)) throw new Error('trae_managed_fields_changed');
    if (!matches(current, fields)) throw new Error('trae_managed_update_unconfirmed');
    commitChange(state, model, managed, current, setManagedSnapshot);
  }
}

export async function reconcileManagedCatalog({ state, models, endpoint, api, entries, writeScheduler,
  configurationFingerprint, credentialDigest, setManagedSnapshot, save, wait, syncProviderChanges = false,
  managedModelId = '' }) {
  if (state.version !== 2 || !state.entries || state.pending) throw new Error('trae_managed_journal_unavailable');
  const desired = new Map(models.map(model => [model.id, model]));
  const warnings = [];
  let updated = 0, disabled = 0, restored = 0, reassigned = 0;
  const skip = (model, code) => warnings.push({ model, code });
  const { changes, paired } = syncProviderChanges && !managedModelId ? providerChanges(state.entries, desired, entries)
    : { changes: new Map(), paired: new Map() };
  const replacements = new Set(changes.values());
  const destinations = new Set(paired.values());
  const destinationReady = model => {
    const managed = state.entries[model];
    const entry = entries.find(item => item.id === managed?.id);
    return ownedModel(entry, managed, model, endpoint, credentialDigest) &&
      configurationFingerprint(entry) === managed.lastConfig &&
      matches(entry, { ...catalogFields(desired.get(model)), status: true }) &&
      !conflicts(entries, entry.id, model, entry.name);
  };
  const candidates = managedModelId ? [managedModelId] : new Set([...desired.keys(), ...Object.keys(state.entries)]);
  for (const model of candidates) {
    if (managedModelId && !desired.has(model)) {
      skip(model, 'trae_scoped_model_missing');
      continue;
    }
    if (replacements.has(model)) continue;
    const managed = Object.hasOwn(state.entries, model) && state.entries[model];
    const replacement = changes.get(model);
    const target = desired.get(replacement ?? model);
    if (managed?.created !== true || !managed.lastConfig || !managed.lastCredential) {
      if (target || managed) skip(replacement ?? model, 'trae_manual_model_required');
      continue;
    }
    const original = item => ownedModel(item, managed, model, endpoint, credentialDigest);
    const owns = item => original(item) || (!!replacement && ownedModel(item, managed, replacement, endpoint, credentialDigest));
    const entry = entries.find(item => item.id === managed.id);
    if (!original(entry)) {
      skip(model, entry ? 'trae_managed_identity_changed' : 'managed_model_removed_in_trae');
      continue;
    }
    if (configurationFingerprint(entry) !== managed.lastConfig || (!entry.status && managed.catalogDisabled !== true)) {
      skip(model, 'model_edited_in_trae');
      continue;
    }
    if ((managedModelId || destinations.has(model)) && entries.some(item => item.id !== entry.id && item.model === model)) {
      skip(model, 'trae_managed_target_conflict');
      continue;
    }
    if (entry.status && paired.has(model) && !destinationReady(paired.get(model))) {
      skip(model, 'trae_replacement_not_ready');
      continue;
    }
    const fields = target ? { ...catalogFields(target), status: true }
      : { display_name: entry.name, config_detail: JSON.parse(JSON.stringify(entry.detail)), status: false };
    if (replacement) {
      if (conflicts(entries, entry.id, replacement, fields.display_name) ||
          entries.some(item => item.id !== entry.id && item.model === model) ||
          models.some(item => item !== target && catalogFields(item).display_name === fields.display_name)) {
        skip(replacement, 'trae_managed_target_conflict');
        continue;
      }
      fields.model_name = replacement;
    }
    if (matches(entry, fields)) continue;
    if (target && entries.some(item => item.id !== entry.id && item.name === fields.display_name)) {
      skip(model, 'duplicate_display_name');
      continue;
    }
    const result = await updateManaged({ entry, fields, api, writeScheduler, owns, wait,
      journal: () => { managed.catalogUpdate = fields; managed.preserved = preservedFields(entry); save(); } });
    entries = result.entries;
    const current = result.current;
    if (replacement) reassigned++;
    else if (!target) disabled++;
    else if (!entry.status) restored++;
    else updated++;
    commitChange(state, model, managed, current, setManagedSnapshot);
    save();
  }
  return { state: 'managed', updated, disabled, restored, reassigned, warnings };
}
