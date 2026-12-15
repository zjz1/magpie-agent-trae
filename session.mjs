import crypto from 'node:crypto';
import fs from 'node:fs';
import { createAttribution } from './session-attribution.mjs';
import { bodyIdentity, explicitHeaderIdentity, messageSignature, normalizeExternalId, requestCorrelation } from './session-identity.mjs';
import { SessionStore } from './session-store.mjs';

export { SESSION_HEADERS } from './session-identity.mjs';

export function createSessionResolver({ enabled = true, file = null, salt = null,
  ttlMs = 0, maxRecords = 0, now = Date.now, source = null, writeDelayMs = 0 } = {}) {
  let currentSalt = typeof salt === 'string' && salt.length >= 16 ? salt : null;
  if (!currentSalt && file) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if ([1, 2].includes(saved.version) && typeof saved.salt === 'string' && saved.salt.length >= 16) currentSalt = saved.salt;
    } catch { /* A damaged state file never blocks inference. */ }
  }
  if (!currentSalt) currentSalt = crypto.randomBytes(16).toString('hex');
  const store = new SessionStore({ file, salt: currentSalt, ttlMs, maxRecords, now, writeDelayMs });
  const attribution = createAttribution(store, now);
  let queue = Promise.resolve();

  const persistTrusted = (identity, signature) => {
    let record = store.byId(identity.id);
    if (!record) record = store.add({ id: identity.id, source: identity.source === 'trae' ? 'trae' : 'body',
      ...(identity.parentId ? { parentId: identity.parentId } : {}), created: now(), seen: now(), calls: 1,
      snapshots: signature ? [{ first: signature.first, recent: signature.recent }] : [] });
    else {
      if (identity.source === 'trae') record.source = 'trae';
      else if (record.source === 'local' && identity.source === 'body') record.source = 'body';
      if (identity.parentId) record.parentId = identity.parentId;
      if (signature) store.remember(record, signature);
      else {
        record.seen = now();
        record.calls++;
        store.changed();
      }
    }
    return { ...identity, id: record.id, header: null, lastHashCount: signature?.recent.length || 0,
      ...(record.parentId ? { parentId: record.parentId } : {}) };
  };

  const identify = (headers, body) => {
    const explicit = explicitHeaderIdentity(headers);
    if (explicit) return explicit;
    if (!enabled) return null;
    const correlation = requestCorrelation(body);
    const signature = messageSignature(body, currentSalt);
    const direct = bodyIdentity(body);
    if (direct) return persistTrusted(direct, signature);
    const associated = source?.associate(correlation) || null;
    if (associated) {
      const initial = normalizeExternalId(correlation.initialUserMessageId);
      const persisted = persistTrusted(associated, signature);
      if (initial && initial !== persisted.id) store.link(initial, store.byId(persisted.id));
      return persisted;
    }
    const initial = normalizeExternalId(correlation.initialUserMessageId);
    if (initial) {
      const known = store.byId(initial);
      if (known) return persistTrusted({ id: known.id, source: store.identities.has(initial) ? 'associated' : 'body',
        trusted: true }, signature);
    }
    const result = signature ? attribution.resolve(signature) : null;
    if (initial && result) {
      const record = store.byId(result.id);
      if (record && result.id !== initial) {
        store.rename(record, initial);
        result.id = initial;
      }
      result.source = 'body';
      result.trusted = true;
      return { ...result, lastHashCount: signature?.recent.length || 0 };
    }
    return result ? { ...result, lastHashCount: signature?.recent.length || 0 } : null;
  };

  const resolve = (headers, body) => identify(headers, body);
  const resolveAsync = (headers, body) => {
    const run = queue.then(() => identify(headers, body));
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  return { resolve, stateFile: file, diagnostics: () => store.diagnostics(), list: () => store.list(),
    resolveAsync, explain: id => store.explain(id), flush: () => store.close() };
}
