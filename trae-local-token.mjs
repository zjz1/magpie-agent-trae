import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { LOCAL_TOKEN } from './bridge.mjs';
import { resolveTraeLayout } from './trae-paths.mjs';
import { candidateBuild, verifiedBuild } from './trae-builds.mjs';
import { deriveCredentialMaterial, inspectCredentialLayout } from './trae-codec-layout.mjs';

let cachedProfile;
export function readNativeCredentialProfile({ local = process.env.LOCALAPPDATA, platform, home, roaming, app: appOverride } = {}) {
  const layout = resolveTraeLayout({ platform, home, roaming, local, app: appOverride });
  const product = JSON.parse(fs.readFileSync(layout.product, 'utf8'));
  const version = product?.appVersion;
  const verified = verifiedBuild(layout.platform, version);
  const candidate = !verified && candidateBuild(layout.platform, version);
  const build = verified || candidate;
  if (!build || (product?.applicationName !== undefined && product.applicationName !== 'trae-cn')) throw new Error('trae_credential_version_unsupported');
  const identity = JSON.stringify([layout.harness, layout.legacy].map(file => { const stat = fs.statSync(file, { throwIfNoEntry: false }); return `${file}:${stat?.size}:${stat?.mtimeMs}`; }));
  if (cachedProfile?.identity === identity) return cachedProfile;
  const { material, digests } = inspectCredentialLayout(layout);
  if (digests.harness !== build.harness || digests.legacy !== build.legacy) throw new Error('trae_credential_build_unsupported');
  const { key, aad } = deriveCredentialMaterial(material);
  const profile = { identity, id: `trae-cn-${version}${layout.platform === 'darwin' ? '-darwin' : ''}:${digests.harness}`,
    key, aad, verified: !!verified, trust: verified ? 'verified' : 'candidate', version, platform: layout.platform, digests };
  if (decodeCredential(encodeCredential('', profile), profile) !== '') throw new Error('trae_credential_self_check_failed');
  cachedProfile = profile;
  return cachedProfile;
}

export function verifyCredentialProfileAgainstCatalog(profile, entries) {
  if (!profile || profile.verified) return { trust: profile?.trust || 'verified', matched: 0 };
  const candidates = (Array.isArray(entries) ? entries : [])
    .filter(entry => typeof entry?.ak === 'string' && entry.ak.length > 0);
  let matched = 0;
  for (const entry of candidates) {
    try { decodeCredential(entry.ak, profile); matched++; } catch { /* Another key or a different envelope. */ }
  }
  if (!matched) throw new Error(candidates.length ? 'trae_credential_key_unverified' : 'trae_credential_profile_unverified');
  profile.verified = true;
  profile.trust = 'cryptographically_verified';
  return { trust: profile.trust, matched };
}

export function encodeCredential(value, profile, nonce = randomBytes(12)) {
  if (typeof value !== 'string' || nonce.length !== 12) throw new Error('trae_credential_input_invalid');
  const cipher = createCipheriv('aes-256-gcm', profile.key, nonce);
  cipher.setAAD(profile.aad);
  return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function decodeCredential(value, profile) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error('trae_credential_invalid');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 28 || bytes.toString('base64') !== value) throw new Error('trae_credential_invalid');
  try {
    const decipher = createDecipheriv('aes-256-gcm', profile.key, bytes.subarray(0, 12));
    decipher.setAAD(profile.aad); decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
  } catch { throw new Error('trae_credential_invalid'); }
}

export function localCredential(file, { profile = readNativeCredentialProfile() } = {}) {
  let stored;
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('trae_credential_cache_unreadable'); }
  if (stored?.version === 1 && stored.profile === profile.id && decodeCredential(stored.ak, profile) === LOCAL_TOKEN) return stored.ak;
  const ak = encodeCredential(LOCAL_TOKEN, profile);
  if (decodeCredential(ak, profile) !== LOCAL_TOKEN) throw new Error('trae_credential_self_check_failed');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, profile: profile.id, ak }, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return ak;
}
