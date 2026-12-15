import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const STATE_VERSION = 2;
const HASH = /^[a-f0-9]{24}$/;
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
export const MAX_SNAPSHOTS = 12;

function validSnapshot(snapshot) {
  return snapshot && typeof snapshot.first === 'string' && HASH.test(snapshot.first) &&
    Array.isArray(snapshot.recent) && snapshot.recent.length > 0 && snapshot.recent.length <= 32 &&
    snapshot.recent.every(value => typeof value === 'string' && HASH.test(value));
}

function normalizeRecord(record) {
  if (!record || typeof record.id !== 'string' || !SESSION_ID.test(record.id) || !Number.isFinite(record.seen)) return null;
  let snapshots = Array.isArray(record.snapshots) ? record.snapshots.filter(validSnapshot) : [];
  if (!snapshots.length && validSnapshot(record)) snapshots = [{ first: record.first, recent: record.recent }];
  if (!snapshots.length && !['body', 'trae', 'associated'].includes(record.source)) return null;
  snapshots = snapshots.slice(-MAX_SNAPSHOTS).map(snapshot => ({ first: snapshot.first, recent: [...new Set(snapshot.recent)] }));
  return {
    id: record.id, source: ['local', 'body', 'trae', 'associated'].includes(record.source) ? record.source : 'local',
    ...(SESSION_ID.test(record.parentId || '') ? { parentId: record.parentId } : {}),
    created: Number.isFinite(record.created) ? record.created : record.seen,
    seen: record.seen, calls: Number.isSafeInteger(record.calls) && record.calls >= 0 ? record.calls : 0,
    snapshots,
  };
}

function sameSnapshot(left, right) {
  return left.first === right.first && left.recent.length === right.recent.length &&
    left.recent.every((value, index) => value === right.recent[index]);
}

export class SessionStore {
  constructor({ file = null, salt, ttlMs = 0, maxRecords = 0, now = Date.now, writeDelayMs = 0 }) {
    this.file = file;
    this.salt = salt;
    this.ttlMs = ttlMs;
    this.maxRecords = maxRecords;
    this.now = now;
    this.writeDelayMs = writeDelayMs;
    this.records = [];
    this.byIds = new Map();
    this.identities = new Map();
    this.index = new Map();
    this.pending = null;
    this.dirty = false;
    this.serialized = null;
    this.closing = false;
    this.stats = { version: STATE_VERSION, sessionCount: 0, sizeBytes: 0, estimatedBytes: 0,
      readFailures: 0, writeFailures: 0, migrated: false, writes: 0, lastWriteAt: null };
    this.read();
  }

  read() {
    if (!this.file) return;
    try {
      if (!fs.lstatSync(this.file).isFile()) return;
      const raw = fs.readFileSync(this.file, 'utf8');
      const state = JSON.parse(raw);
      if (![1, STATE_VERSION].includes(state?.version) || state.salt !== this.salt || !Array.isArray(state.sessions)) return;
      this.records = state.sessions.map(normalizeRecord).filter(Boolean);
      const recordIds = new Set(this.records.map(record => record.id));
      if (state.version === 2 && state.identities && typeof state.identities === 'object' && !Array.isArray(state.identities)) {
        for (const [identity, id] of Object.entries(state.identities)) {
          if (SESSION_ID.test(identity) && recordIds.has(id)) this.identities.set(identity, id);
        }
      }
      this.stats.sizeBytes = Buffer.byteLength(raw);
      this.stats.estimatedBytes = this.stats.sizeBytes;
      this.stats.migrated = state.version === 1;
      this.serialized = JSON.stringify(this.data());
      this.reindex();
      this.prune();
    } catch (error) {
      if (error.code !== 'ENOENT') this.stats.readFailures++;
      this.records = [];
      this.identities.clear();
      this.index.clear();
    }
  }

  reindex() {
    this.index.clear();
    this.byIds.clear();
    for (const record of this.records) {
      this.indexRecord(record);
    }
    this.stats.sessionCount = this.records.length;
  }

  indexRecord(record) {
    this.byIds.set(record.id, record);
    for (const snapshot of record.snapshots) {
      for (const value of new Set([snapshot.first, ...snapshot.recent])) {
        if (!this.index.has(value)) this.index.set(value, new Set());
        this.index.get(value).add(record);
      }
    }
  }

  unindexRecord(record) {
    if (this.byIds.get(record.id) === record) this.byIds.delete(record.id);
    for (const snapshot of record.snapshots) {
      for (const value of new Set([snapshot.first, ...snapshot.recent])) {
        const records = this.index.get(value);
        if (!records) continue;
        records.delete(record);
        if (!records.size) this.index.delete(value);
      }
    }
  }

  candidates(signature) {
    const records = new Set();
    for (const value of new Set([signature.first, ...signature.recent])) {
      for (const record of this.index.get(value) || []) records.add(record);
    }
    return [...records];
  }

  byId(id) {
    const mapped = this.identities.get(id) || id;
    return this.byIds.get(mapped) || null;
  }

  add(record) {
    this.records.push(record);
    this.indexRecord(record);
    this.stats.sessionCount = this.records.length;
    this.changed();
    return record;
  }

  remember(record, signature) {
    this.unindexRecord(record);
    const snapshot = { first: signature.first, recent: signature.recent };
    if (!record.snapshots.some(item => sameSnapshot(item, snapshot))) {
      record.snapshots.push(snapshot);
      if (record.snapshots.length > MAX_SNAPSHOTS) record.snapshots.splice(1, 1);
    }
    record.seen = this.now();
    record.calls++;
    record.lastHashCount = signature.recent.length;
    this.indexRecord(record);
    this.changed();
  }

  rename(record, id) {
    if (!record || record.id === id) return;
    if (this.byIds.has(id) && this.byIds.get(id) !== record) throw new Error('session_id_collision');
    const previous = record.id;
    this.byIds.delete(previous);
    record.id = id;
    this.byIds.set(id, record);
    for (const [identity, target] of this.identities) if (target === previous) this.identities.set(identity, id);
    this.changed();
  }

  link(identity, record) {
    if (!record) return;
    if (identity && this.identities.get(identity) !== record.id) {
      this.identities.set(identity, record.id);
      this.changed();
    }
  }

  prune() {
    if (this.ttlMs <= 0 && this.maxRecords <= 0) return;
    const current = this.now();
    const before = this.records.length;
    if (this.ttlMs > 0) this.records = this.records.filter(record => current - record.seen <= this.ttlMs);
    if (this.maxRecords > 0 && this.records.length > this.maxRecords) {
      this.records = [...this.records].sort((left, right) => right.seen - left.seen).slice(0, this.maxRecords);
    }
    if (this.records.length === before) return;
    const retained = new Set(this.records.map(record => record.id));
    for (const [identity, id] of this.identities) if (!retained.has(id)) this.identities.delete(identity);
    this.reindex();
  }

  data() {
    return { version: STATE_VERSION, salt: this.salt, sessions: this.records.map(record => ({
      ...record, first: record.snapshots[0]?.first || '0'.repeat(24), recent: record.snapshots.at(-1)?.recent || [],
    })), identities: Object.fromEntries(this.identities) };
  }

  changed() {
    this.dirty = true;
    if (this.writeDelayMs <= 0) return this.flush();
    if (!this.pending) {
      this.pending = setTimeout(() => { this.pending = null; this.flush(); }, this.writeDelayMs);
      this.pending.unref?.();
    }
  }

  flush() {
    if (this.pending) { clearTimeout(this.pending); this.pending = null; }
    if (!this.dirty || !this.file) return;
    const serialized = JSON.stringify(this.data());
    if (serialized === this.serialized) { this.dirty = false; return; }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, this.file);
      } finally { fs.rmSync(temporary, { force: true }); }
      this.serialized = serialized;
      this.stats.sizeBytes = Buffer.byteLength(serialized);
      this.stats.estimatedBytes = this.stats.sizeBytes;
      this.stats.writes++;
      this.stats.lastWriteAt = new Date(this.now()).toISOString();
    } catch {
      this.stats.writeFailures++;
      this.dirty = true;
      if (!this.closing && !this.pending) {
        this.pending = setTimeout(() => { this.pending = null; this.flush(); }, Math.max(this.writeDelayMs, 1000));
        this.pending.unref?.();
      }
      return;
    }
    this.dirty = false;
  }

  diagnostics() {
    return { ...this.stats, estimatedBytes: Buffer.byteLength(JSON.stringify(this.data())) };
  }

  list() {
    return this.records.map(record => ({ id: record.id, source: record.source,
      ...(record.parentId ? { parentId: record.parentId } : {}),
      created: new Date(record.created).toISOString(), seen: new Date(record.seen).toISOString(),
      calls: record.calls, snapshots: record.snapshots.length }));
  }

  explain(id) {
    const record = this.byId(id);
    if (!record) return null;
    return { ...this.list().find(item => item.id === record.id),
      recentHashes: record.snapshots.at(-1)?.recent.length || 0,
      identities: [...this.identities].filter(([, target]) => target === record.id).length };
  }

  close() { this.closing = true; this.flush(); }
}
