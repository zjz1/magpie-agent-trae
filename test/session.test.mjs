import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessionResolver } from '../session.mjs';

const salt = 'fixture-session-salt-0123456789';


function chat(...users) {
  return {
    messages: users.flatMap((text, index) => [
      { role: 'user', content: text },
      ...(index < users.length - 1 ? [{ role: 'assistant', content: `reply-${index}` }] : []),
    ]),
  };
}

test('keeps one generated session while the user history grows', () => {
  const resolver = createSessionResolver({ salt });
  const first = resolver.resolve({}, chat('alpha'));
  assert.match(first.id, /^trae-[a-f0-9]{24}$/);
  assert.equal(first.source, 'first-user');
  const second = resolver.resolve({}, chat('alpha', 'beta'));
  assert.equal(second.id, first.id);
  assert.equal(second.source, 'continuation');
  const third = resolver.resolve({}, chat('alpha', 'beta', 'gamma'));
  assert.equal(third.id, first.id);
});

test('isolates identical openings and separates different conversations', () => {
  const resolver = createSessionResolver({ salt });
  const first = resolver.resolve({}, chat('same opening'));
  const second = resolver.resolve({}, chat('same opening'));
  assert.notEqual(second.id, first.id);
  const third = resolver.resolve({}, chat('another opening'));
  assert.notEqual(third.id, first.id);
  assert.notEqual(third.id, second.id);
});

test('does not merge two live conversations that share an opening', () => {
  const resolver = createSessionResolver({ salt });
  const a1 = resolver.resolve({}, chat('same'));
  const b1 = resolver.resolve({}, chat('same'));
  const a2 = resolver.resolve({}, chat('same', 'a-second'));
  const b2 = resolver.resolve({}, chat('same', 'b-second'));
  assert.notEqual(a2.id, a1.id);
  assert.notEqual(b2.id, b1.id);
  assert.notEqual(a2.id, b2.id);
  const a3 = resolver.resolve({}, chat('same', 'a-second', 'a-third'));
  const b3 = resolver.resolve({}, chat('same', 'b-second', 'b-third'));
  assert.equal(a3.id, a2.id);
  assert.equal(b3.id, b2.id);
});

test('does not treat a repeated multi-message request as new history growth', () => {
  const resolver = createSessionResolver({ salt });
  const first = resolver.resolve({}, chat('alpha', 'beta'));
  const second = resolver.resolve({}, chat('alpha', 'beta'));
  assert.notEqual(second.id, first.id);
});

test('does not merge a new identical opening after the old session grew', () => {
  const resolver = createSessionResolver({ salt });
  const first = resolver.resolve({}, chat('same opening', 'second turn'));
  const independent = resolver.resolve({}, chat('same opening'));
  assert.notEqual(independent.id, first.id);
});

test('reuses a session after old turns disappear from the request', () => {
  const resolver = createSessionResolver({ salt });
  const first = resolver.resolve({}, chat('one', 'two', 'three', 'four'));
  const compacted = resolver.resolve({}, chat('three', 'four'));
  assert.equal(compacted.id, first.id);
  assert.equal(compacted.source, 'continuation');
});

test('persists only session hashes and restores the same ID after restart', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-session-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'session-state.json');
  const first = createSessionResolver({ file, salt });
  const created = first.resolve({}, chat('alpha', 'beta'));
  const second = createSessionResolver({ file, salt });
  const continued = second.resolve({}, chat('alpha', 'beta', 'gamma'));
  assert.equal(continued.id, created.id);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.includes(created.id));
  assert.ok(!raw.includes('alpha'));
  assert.ok(!raw.includes('gamma'));
});

test('uses explicit request-body conversation IDs before local attribution', () => {
  const resolver = createSessionResolver({ salt });
  const direct = resolver.resolve({}, { ...chat('alpha'), initial_user_message_id: '6b1256c2c98c08db4244b46d' });
  assert.equal(direct.id, 'trae-6b1256c2c98c08db4244b46d');
  assert.equal(direct.source, 'body');
  const nested = resolver.resolve({}, { ...chat('beta'), user_message_context: { initial_user_message_id: 'abc-123' } });
  assert.equal(nested.id, 'trae-abc-123');
  const camel = resolver.resolve({}, { ...chat('delta'), initialUserMessageId: 'camel-1' });
  assert.equal(camel.id, 'trae-camel-1');
  const invalid = resolver.resolve({}, { ...chat('gamma'), metadata: { conversation_id: 'not a session' } });
  assert.match(invalid.id, /^trae-[a-f0-9]{24}$/);
  assert.equal(invalid.source, 'first-user');
});

test('explicit headers win and invalid headers fall back to attribution', () => {
  const resolver = createSessionResolver({ salt });
  const explicit = resolver.resolve({ 'x-session-id': 'session-1' }, chat('alpha'));
  assert.deepEqual(explicit, { id: 'session-1', header: 'x-session-id', source: 'header', trusted: true });
  const fallback = resolver.resolve({ 'x-session-id': 'not a session' }, chat('beta'));
  assert.match(fallback.id, /^trae-[a-f0-9]{24}$/);
  assert.equal(fallback.header, null);
  assert.equal(fallback.source, 'first-user');
});

test('can disable generated attribution without disabling explicit headers', () => {
  const resolver = createSessionResolver({ enabled: false, salt });
  assert.equal(resolver.resolve({}, chat('alpha')), null);
  const explicit = resolver.resolve({ 'x-magpie-session': 'session-2' }, chat('alpha'));
  assert.equal(explicit.id, 'session-2');
});

test('does not invent a session without user text', () => {
  const resolver = createSessionResolver({ salt });
  assert.equal(resolver.resolve({}, { messages: [{ role: 'system', content: 'fixture' }] }), null);
});

test('keeps sessions across long idle gaps by default', () => {
  let current = 1000;
  const resolver = createSessionResolver({ salt, now: () => current });
  const first = resolver.resolve({}, chat('alpha', 'beta'));
  current += 365 * 24 * 60 * 60 * 1000;
  const second = resolver.resolve({}, chat('alpha', 'beta', 'gamma'));
  assert.equal(second.id, first.id);
});

test('keeps more than 512 sessions by default', () => {
  const resolver = createSessionResolver({ salt });
  let first;
  for (let index = 0; index < 600; index++) {
    const resolved = resolver.resolve({}, chat(`session-${index}`, `reply-${index}`));
    if (index === 0) first = resolved;
  }
  const continued = resolver.resolve({}, chat('session-0', 'reply-0', 'again'));
  assert.equal(continued.id, first.id);
  assert.equal(continued.source, 'continuation');
});

test('loads a session state larger than the old 2 MiB limit', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-session-size-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'session-state.json');
  const first = createSessionResolver({ file, salt }).resolve({}, chat('anchor', 'two'));
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const recent = Array(32).fill('b'.repeat(24));
  for (let index = 0; index < 2300; index++) {
    state.sessions.push({
      id: `trae-${index.toString(16).padStart(24, '0')}`,
      first: 'a'.repeat(24),
      recent,
      seen: 1,
      calls: 1,
    });
  }
  fs.writeFileSync(file, JSON.stringify(state));
  assert.ok(fs.statSync(file).size > 2 * 1024 * 1024);
  const continued = createSessionResolver({ file, salt }).resolve({}, chat('anchor', 'two', 'three'));
  assert.equal(continued.id, first.id);
  assert.equal(continued.source, 'continuation');
});

test('can expire idle local sessions when a TTL is configured', () => {
  let current = 1000;
  const resolver = createSessionResolver({ salt, ttlMs: 100, now: () => current });
  const first = resolver.resolve({}, chat('alpha', 'beta'));
  current = 1200;
  const second = resolver.resolve({}, chat('alpha', 'beta', 'gamma'));
  assert.notEqual(second.id, first.id);
});

test('keeps a compacted conversation after its opening is replaced', () => {
  const resolver = createSessionResolver({ salt });
  const first = resolver.resolve({}, chat('original opening', 'one', 'two', 'three'));
  resolver.resolve({}, chat('original opening', 'one', 'two', 'three', 'four'));
  const compacted = resolver.resolve({}, chat('summary opening', 'one', 'two', 'three', 'four', 'five'));
  assert.equal(compacted.id, first.id);
  assert.equal(compacted.source, 'continuation');
});

test('attributes a single-message continuation only when it is unambiguous', () => {
  const resolver = createSessionResolver({ salt });
  const first = resolver.resolve({}, chat('opening', 'shared message', 'old detail'));
  assert.equal(resolver.resolve({}, chat('opening', 'shared message', 'old detail', 'new detail')).id, first.id);
  const single = resolver.resolve({}, chat('shared message'));
  assert.equal(single.id, first.id);
  assert.equal(single.source, 'continuation');
});

test('does not use time proximity to merge a new independent opening', () => {
  const resolver = createSessionResolver({ salt });
  const first = resolver.resolve({}, chat('first opening', 'one', 'two'));
  const independent = resolver.resolve({}, chat('independent side chat'));
  assert.notEqual(independent.id, first.id);
});

test('serializes concurrent resolutions and flushes queued persistence', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-session-serial-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'session-state.json');
  const resolver = createSessionResolver({ file, salt, writeDelayMs: 15 });
  const first = await resolver.resolveAsync({}, chat('alpha', 'beta'));
  const [left, right] = await Promise.all([
    resolver.resolveAsync({}, chat('alpha', 'beta', 'gamma')),
    resolver.resolveAsync({}, chat('alpha', 'beta', 'gamma', 'delta')),
  ]);
  assert.equal(left.id, first.id);
  assert.equal(right.id, first.id);
  assert.equal(resolver.diagnostics().writes, 0);
  resolver.flush();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.sessions.length, 1);
  assert.ok(saved.sessions[0].snapshots.length >= 2);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('alpha'));
});

test('migrates v1 to v2 while keeping the original ID', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-session-migrate-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'session-state.json');
  const created = createSessionResolver({ file, salt }).resolve({}, chat('alpha', 'beta'));
  const v1 = JSON.parse(fs.readFileSync(file, 'utf8'));
  v1.version = 1;
  delete v1.identities;
  v1.sessions = v1.sessions.map(({ id, first, recent, seen, calls }) => ({ id, first, recent, seen, calls }));
  fs.writeFileSync(file, JSON.stringify(v1));
  const resolver = createSessionResolver({ file, salt });
  assert.equal(resolver.diagnostics().migrated, true);
  const continued = resolver.resolve({}, chat('alpha', 'beta', 'gamma'));
  assert.equal(continued.id, created.id);
  resolver.flush();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
});

test('keeps trusted Trae IDs stable and exposes a safe session listing', () => {
  const source = { associate: () => ({ id: 'trae-6ab38ef600040674df10fe70', source: 'trae', trusted: true,
    parentId: 'trae-6b1f8277e34500d2c8d55b9c' }) };
  const resolver = createSessionResolver({ salt, source });
  const body = { ...chat('private fixture'), message_id: '6b1f8277e34500d2c8d55b9c' };
  const first = resolver.resolve({}, body);
  const second = resolver.resolve({}, body);
  assert.equal(first.id, 'trae-6ab38ef600040674df10fe70');
  assert.equal(first.source, 'trae');
  assert.equal(first.parentSession, undefined);
  assert.equal(second.id, first.id);
  assert.equal(resolver.list()[0].parentId, 'trae-6b1f8277e34500d2c8d55b9c');
  assert.equal(JSON.stringify(resolver.diagnostics()).includes('private fixture'), false);
});

test('uses a verified real ID consistently instead of renaming existing sessions', () => {
  const source = { associate: () => ({ id: 'trae-6ab38ef600040674df10fe70', source: 'trae', trusted: true }) };
  const resolver = createSessionResolver({ salt, source });
  const associated = resolver.resolve({}, chat('private local history', 'more', 'next'));
  assert.equal(associated.id, 'trae-6ab38ef600040674df10fe70');
  assert.equal(associated.source, 'trae');
});

test('keeps a fingerprint fallback after a trusted real ID was observed', () => {
  let calls = 0;
  const source = { associate: () => calls++ === 0
    ? { id: 'trae-6ab38ef600040674df10fe70', source: 'trae', trusted: true }
    : null };
  const resolver = createSessionResolver({ salt, source });
  const first = resolver.resolve({}, { ...chat('trusted opening', 'second'), message_id: '6b1f8277e34500d2c8d55b9c' });
  const fallback = resolver.resolve({}, chat('trusted opening', 'second', 'third'));
  assert.equal(fallback.id, first.id);
  assert.equal(fallback.source, 'continuation');
});

test('keeps the initial user message ID stable when new turns arrive', () => {
  const resolver = createSessionResolver({ salt });
  const initial = '6b1256c2c98c08db4244b46d';
  const first = resolver.resolve({}, { ...chat('first'), initial_user_message_id: initial });
  const second = resolver.resolve({}, { ...chat('summary', 'shared', 'next'), initial_user_message_id: initial });
  assert.equal(first.id, `trae-${initial}`);
  assert.equal(second.id, first.id);
});
