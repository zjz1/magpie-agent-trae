import fs from 'node:fs';
import { createHash } from 'node:crypto';

const SOURCE_MARKER = Buffer.from('apps\\icube_server_rs\\crates\\llm-client\\src\\crypto\\crypto.rs');
const HARNESS_MARKER = Buffer.from('key too shortrandom too short');
const DARWIN_HARNESS_MARKER = Buffer.from('random too short');
const DARWIN_HARNESS_ONLY_MARKER = Buffer.from('key too short');
const DARWIN_LEGACY_MARKER = Buffer.from('ciphertext too short');
const AAD_INITIALIZER = new RegExp(
  String.raw`\x66\xc7\x44\x24(?<zeroWord>.)\x00\x00\xc7\x44\x24(?<zeroDword>.)\x00\x00\x00\x00` +
  String.raw`\x48\xb8(?<first>[0-9]{8})\x48\x89\x44\x24(?<block>.)\x66\xc7\x44\x24(?<lastWord>.)(?<last>[0-9]{2})` +
  String.raw`\x48\x8d\x54\x24\k<block>\x41\xb8\x01\x00\x00\x00`, 'gs');

function unknown() { throw new Error('trae_credential_profile_unknown'); }

function readChunks(file, keep, visit) {
  const descriptor = fs.openSync(file, 'r');
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  let tail = Buffer.alloc(0), offset = 0;
  try {
    let count;
    while ((count = fs.readSync(descriptor, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count);
      hash.update(current);
      const window = Buffer.concat([tail, current]);
      visit(window, offset - tail.length, offset + count);
      offset += count;
      tail = Buffer.from(window.subarray(-keep));
    }
  } finally { fs.closeSync(descriptor); }
  return hash.digest('hex');
}

function beforeMarker(file, marker, length) {
  const hits = new Set();
  const digest = readChunks(file, marker.length + length + 64, window => {
    let at = -1;
    while ((at = window.indexOf(marker, at + 1)) >= 0) {
      if (at >= length) hits.add(window.subarray(at - length, at).toString('latin1'));
    }
  });
  if (hits.size !== 1) unknown();
  return { material: [...hits][0], digest };
}

function windowsHarnessOnly(file) {
  const hits = new Map(), aads = new Map();
  const digest = readChunks(file, HARNESS_MARKER.length + 256, (window, windowStart) => {
    let at = -1;
    while ((at = window.indexOf(HARNESS_MARKER, at + 1)) >= 0) {
      if (at >= 84) hits.set(windowStart + at - 84, window.subarray(at - 84, at).toString('latin1'));
    }
    for (const match of window.toString('latin1').matchAll(AAD_INITIALIZER)) {
      const { zeroWord, zeroDword, first, block, lastWord, last } = match.groups;
      const slot = block.charCodeAt(0);
      if (zeroWord.charCodeAt(0) !== slot + 14 || zeroDword.charCodeAt(0) !== slot + 10 ||
          lastWord.charCodeAt(0) !== slot + 8) continue;
      aads.set(windowStart + match.index, first + last);
    }
  });
  if (hits.size !== 1 || aads.size !== 1) unknown();
  const harness = [...hits.values()][0];
  if (!/^[0-9a-f]{84}$/.test(harness)) unknown();
  return { material: harness.slice(0, 64) + [...aads.values()][0] + harness.slice(64), digest };
}

function darwinHarness(file, expected = null) {
  const hits = new Map();
  const digest = readChunks(file, 4352, (window, windowStart) => {
    let at = -1;
    while ((at = window.indexOf(DARWIN_HARNESS_MARKER, at + 1)) >= 0) {
      const start = at + DARWIN_HARNESS_MARKER.length;
      const end = window.indexOf(DARWIN_HARNESS_ONLY_MARKER, start);
      if (end < 0 || end - start > 4096) continue;
      const region = window.toString('latin1', start, end);
      for (const match of region.matchAll(/[0-9a-f]{64}[0-9]{10}[0-9a-f]{20}/g)) {
        if (!expected || match[0] === expected) hits.set(windowStart + start + match.index, match[0]);
      }
    }
  });
  if (hits.size !== 1) unknown();
  return { material: [...hits.values()][0], digest };
}

export function deriveCredentialMaterial(material) {
  if (!/^[0-9a-f]{64}[0-9]{10}[0-9a-f]{20}$/.test(material)) unknown();
  const key = Buffer.from(material.slice(0, 64), 'hex'), salt = Buffer.from(material.slice(74), 'hex');
  for (let index = 0; index < 8; index++) key[index] ^= salt[index];
  salt.fill(0);
  return { key, aad: Buffer.from(material.slice(64, 74)) };
}

export function inspectCredentialLayout(layout) {
  const harnessStat = fs.statSync(layout.harness, { throwIfNoEntry: false });
  const legacyStat = fs.statSync(layout.legacy, { throwIfNoEntry: false });
  if (!harnessStat?.isFile() || (legacyStat && !legacyStat.isFile())) throw new Error('trae_credential_layout_unsupported');
  const darwin = layout.platform === 'darwin';
  let legacy = null, harness;
  if (legacyStat) {
    legacy = beforeMarker(layout.legacy, darwin ? DARWIN_LEGACY_MARKER : SOURCE_MARKER, 94);
    harness = darwin ? darwinHarness(layout.harness, legacy.material) : beforeMarker(layout.harness, HARNESS_MARKER, 84);
    if (legacy.material.slice(0, 64) !== harness.material.slice(0, 64) ||
        (harness.material.length === 84 && legacy.material.slice(74) !== harness.material.slice(64))) unknown();
  } else {
    harness = darwin ? darwinHarness(layout.harness) : windowsHarnessOnly(layout.harness);
  }
  return { material: legacy?.material || harness.material,
    digests: { harness: harness.digest, legacy: legacy?.digest || null } };
}
