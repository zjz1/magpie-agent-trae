import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deriveCredentialMaterial, inspectCredentialLayout } from '../trae-codec-layout.mjs';

const key = 'a'.repeat(64), salt = 'fedcba9876543210abcd', aad = '0123456789';

function tmp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-codec-layout-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function aadInstructions(slot = 0x20) {
  return Buffer.concat([
    Buffer.from([0x66, 0xc7, 0x44, 0x24, slot + 14, 0, 0, 0xc7, 0x44, 0x24, slot + 10, 0, 0, 0, 0, 0x48, 0xb8]),
    Buffer.from(aad.slice(0, 8)),
    Buffer.from([0x48, 0x89, 0x44, 0x24, slot, 0x66, 0xc7, 0x44, 0x24, slot + 8]),
    Buffer.from(aad.slice(8)),
    Buffer.from([0x48, 0x8d, 0x54, 0x24, slot, 0x41, 0xb8, 1, 0, 0, 0]),
  ]);
}

test('derives a Windows harness-only layout across scanner boundaries', t => {
  const root = tmp(t);
  const harness = path.join(root, 'harness.dll');
  const chunk = 1024 * 1024;
  const bytes = Buffer.concat([Buffer.alloc(chunk - 9), aadInstructions(0x38),
    Buffer.alloc(chunk - aadInstructions().length - 84), Buffer.from(key + salt), Buffer.from('key too shortrandom too short')]);
  fs.writeFileSync(harness, bytes);
  const result = inspectCredentialLayout({ platform: 'win32', harness, legacy: path.join(root, 'ai_agent.dll') });
  assert.equal(result.material, key + aad + salt);
  assert.deepEqual(result.digests, { harness: createHash('sha256').update(bytes).digest('hex'), legacy: null });
  assert.deepEqual(deriveCredentialMaterial(result.material).aad, Buffer.from(aad));
});

test('rejects an ambiguous harness-only layout', t => {
  const root = tmp(t);
  const harness = path.join(root, 'harness.dll');
  fs.writeFileSync(harness, Buffer.concat([Buffer.from(key + salt + 'key too shortrandom too short'), aadInstructions(), aadInstructions()]));
  assert.throws(() => inspectCredentialLayout({ platform: 'win32', harness, legacy: path.join(root, 'ai_agent.dll') }),
    /trae_credential_profile_unknown/);
});

test('reads dual-dylib and harness-only macOS layouts', t => {
  const root = tmp(t), harness = path.join(root, 'libharness.dylib'), legacy = path.join(root, 'libai_agent.dylib');
  fs.writeFileSync(harness, `random too short${'x'.repeat(206)}${key}${aad}${salt}key too short`);
  fs.writeFileSync(legacy, `${key}${aad}${salt}ciphertext too short`);
  const dual = inspectCredentialLayout({ platform: 'darwin', harness, legacy });
  assert.equal(dual.material, key + aad + salt);
  fs.unlinkSync(legacy);
  const single = inspectCredentialLayout({ platform: 'darwin', harness, legacy });
  assert.equal(single.material, key + aad + salt);
  assert.equal(single.digests.legacy, null);
});
