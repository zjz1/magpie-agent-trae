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
  assert.deepEqual(explicit, { id: 'session-1', header: 'x-session-id', source: 'header' });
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
