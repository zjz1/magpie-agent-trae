import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTraeSessionSource, parseSessionMetadata } from '../trae-sessions.mjs';

const metadata = {
  sessionId: '6ab38ef600040674df10fe70',
  message_id: '6b1f8277e34500d2c8d55b9c',
  reply_to_message_id: '6b1f8277e34500d2c8d55b9b',
  user_message_context: { initial_user_message_id: '6b1f8277e34500d2c8d55b9b' },
};

test('extracts only identifiers from Trae metadata', () => {
  const record = parseSessionMetadata(`2026-12-14 [info] ${JSON.stringify(metadata)}`);
  assert.equal(record.id, 'trae-6ab38ef600040674df10fe70');
  assert.equal(record.initialUserMessageId, '6b1f8277e34500d2c8d55b9b');
  assert.equal(parseSessionMetadata('{"sessionId":"not-an-id"}'), null);
});

test('requires a correlation ID and never assumes the active window', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-source-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const renderer = path.join(root, '20261214T083344', 'window1');
  fs.mkdirSync(renderer, { recursive: true });
  fs.writeFileSync(path.join(renderer, 'renderer.log'), `prefix ${JSON.stringify(metadata)}\n`);
  const source = createTraeSessionSource({ directory: root });
  assert.equal(source.associate(), null);
  assert.equal(source.associate({ initialUserMessageId: '6b1f8277e34500d2c8d55b9b' }).id,
    'trae-6ab38ef600040674df10fe70');
  assert.equal(source.diagnostics().filesRead, 1);
});

test('diagnoses fixture logs directly', () => {
  const record = parseSessionMetadata(`prefix ${JSON.stringify(metadata)}`);
  assert.ok(record);
  assert.equal(record.initialUserMessageId, metadata.user_message_context.initial_user_message_id);
});

test('rejects ambiguous correlations and survives log truncation', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-source-ambiguous-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const renderer = path.join(root, '20261214T083344', 'window1');
  fs.mkdirSync(renderer, { recursive: true });
  const file = path.join(renderer, 'renderer.log');
  fs.writeFileSync(file, `prefix ${JSON.stringify(metadata)}\n`);
  const source = createTraeSessionSource({ directory: root });
  assert.ok(source.associate({ messageId: metadata.message_id }));
  fs.writeFileSync(file, JSON.stringify({ ...metadata, sessionId: '6b1f8277e34500d2c8d55b9c' }));
  assert.equal(source.associate({ messageId: metadata.message_id }), null);
  assert.ok(source.diagnostics().ambiguous >= 1);
});
