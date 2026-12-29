import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { candidateBuild, verifiedBuild } from './trae-builds.mjs';

const managedBuilds = new Map([
  ['3.4.38', { build: '2.3.119685', hash: 'bc6d4f8eaf8f84d7ddd20d151ce56aa7c696657396108381184d79727d82ab97' }],
  ['3.4.42', { build: '2.3.122315', hash: '3d1937bcb707c77db3f6a0940f7da0fedd3eeedf24303905f9ea1b8ee6dbd33d' }],
  ['3.4.44', { build: '2.3.124243', hash: '57442c46d65989b58288a4fe191f3ef2586f48134e488fb9ee5456a328e81745' }],
  ['3.4.45', { build: '2.3.125734', hash: '44522faee372e548eb252646f0f84cc89d88bc8da316d0fe53c8cdb0ea0dfd96' }],
]);

export function supportsManagedCatalog(client) {
  return client?.platform === 'win32' && client.catalogMode === 'managed' && managedBuilds.has(client.version);
}

export function catalogSupport(client) {
  if (supportsManagedCatalog(client)) return 'existing_only_opt_in';
  return client?.mode === 'native' ? 'native' : 'manual';
}

export function manualReason(client) {
  if (supportsManagedCatalog(client)) return 'trae_existing_sync_opt_in';
  return client?.catalogReason ?? (client?.version ? 'trae_version_unsupported' : 'trae_installation_unavailable');
}

function moduleFile(app) {
  return path.join(app, 'modules/ai-agent/harness.dll');
}

function matchesManagedBuild(app, expectedHash) {
  if (fs.existsSync(path.join(app, 'modules/ai-agent/ai_agent.dll'))) return false;
  const descriptor = fs.openSync(moduleFile(app), 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(1024 * 1024);
    let length;
    while ((length = fs.readSync(descriptor, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, length));
    return hash.digest('hex') === expectedHash;
  } finally { fs.closeSync(descriptor); }
}


function regOutput(args) {
  try {
    return execFileSync('reg.exe', args, {
      encoding: 'utf8', windowsHide: true, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch { return ''; }
}

// Read only installation metadata. The sync process verifies the DLL hashes.
function* registryCandidates(query) {
  for (const hive of ['HKCU', 'HKLM']) {
    const key = `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Trae CN.exe`;
    const exe = query(['query', key, '/ve']).match(/REG_SZ\s+"?([^"\r\n]+?\.exe)"?\s*$/im)?.[1];
    if (exe && path.isAbsolute(exe)) yield path.join(path.dirname(exe), 'resources/app');
  }

  for (const hive of ['HKCU', 'HKLM']) {
    for (const base of [
      'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    ]) {
      // Search results only contain matching values. Read the matched key
      // separately for paths that need not contain the product name.
      const output = query(['query', `${hive}\\${base}`, '/s', '/f', 'TRAE CN', '/d']);
      for (const block of output.split(/\r?\n(?=HKEY_)/)) {
        const key = block.match(/^HKEY_[^\r\n]+/m)?.[0];
        if (!key || !/^[ \t]+DisplayName[ \t]+REG_\w+[ \t]+TRAE CN(?:[ \t]+\([^\r\n]+\))?[ \t]*$/im.test(block)) continue;
        const values = query(['query', key]);
        for (const [, value] of values.matchAll(/^[ \t]+(?:InstallLocation|Inno Setup: App Path)[ \t]+REG_\w+[ \t]+([^\r\n]+)$/gim)) {
          const root = value.trim().replace(/^"|"$/g, '');
          if (path.isAbsolute(root)) yield /resources[\\/]app$/i.test(root) ? root : path.join(root, 'resources/app');
        }
      }
    }
  }
}

export function installation({ platform = process.platform, env = process.env, home = os.homedir(),
  queryRegistry = regOutput } = {}) {
  const manual = { mode: 'manual', platform };
  const standard = platform === 'win32' && env.LOCALAPPDATA
    ? path.resolve(env.LOCALAPPDATA, 'Programs/Trae CN/resources/app') : undefined;
  const macCandidates = [
    path.join(home, 'Applications/Trae CN.app/Contents/Resources/app'),
    '/Applications/Trae CN.app/Contents/Resources/app',
  ];
  const candidates = platform === 'darwin'
    ? macCandidates
    : [standard, env.ProgramFiles && path.join(env.ProgramFiles, 'Trae CN/resources/app')];
  function inspect(app) {
    if (!app || !path.isAbsolute(app)) return;
    try {
      const { appVersion, applicationName, tronBuildVersion } = JSON.parse(fs.readFileSync(path.join(app, 'product.json'), 'utf8'));
      if (typeof appVersion !== 'string' || !appVersion) return;
      const managed = managedBuilds.get(appVersion);
      if (platform === 'win32' && applicationName === 'trae-cn' && managed) {
        const result = { platform, mode: 'manual', app: path.resolve(app), version: appVersion };
        if (!tronBuildVersion) return result;
        if (tronBuildVersion !== managed.build) return { ...result, catalogReason: 'trae_build_mismatch' };
        try {
          return matchesManagedBuild(app, managed.hash) ? { ...result, catalogMode: 'managed' }
            : { ...result, catalogReason: 'trae_module_mismatch' };
        } catch { return { ...result, catalogReason: 'trae_module_unavailable' }; }
      }
      const verified = verifiedBuild(platform, appVersion);
      const candidate = !verified && candidateBuild(platform, appVersion);
      const supported = (verified || candidate) && (applicationName === undefined || applicationName === 'trae-cn') &&
        (platform === 'win32' ||
        macCandidates.some(candidate => path.relative(candidate, app) === ''));
      return { platform, mode: supported ? 'native' : 'manual', app: path.resolve(app), version: appVersion,
        ...(supported && candidate ? { trust: 'candidate' } : {}) };
    } catch { /* An installation may have been moved or removed. */ }
  }
  const override = env.TRAE_APP || (platform === 'darwin' && env.TRAE_CN_APP_ROOT);
  if (override) return inspect(override) ?? manual;
  for (const candidate of candidates) {
    const found = inspect(candidate);
    if (found) return found;
  }
  if (platform === 'win32') {
    for (const candidate of registryCandidates(queryRegistry)) {
      const found = inspect(candidate);
      if (found) return found;
    }
    let fallback;
    for (const directory of (env.Path || env.PATH || '').split(';')) {
      const bin = directory.trim().replace(/^"|"$/g, '');
      if (!path.isAbsolute(bin) || path.basename(bin).toLowerCase() !== 'bin' ||
        !fs.existsSync(path.join(bin, 'trae-cn.cmd')) || !fs.existsSync(path.join(bin, '../Trae CN.exe'))) continue;
      const found = inspect(path.join(bin, '../resources/app'));
      if (supportsManagedCatalog(found)) return found;
      if (found) fallback ??= { ...manual, version: found.version,
        catalogReason: found.catalogReason ?? 'trae_path_unverified' };
    }
    if (fallback) return fallback;
  }
  return manual;
}

export function monitorInstallation(client, { discover = installation, now = Date.now } = {}) {
  if (!client.app) {
    let retryAt = now() + 60000;
    let monitor;
    return () => {
      if (monitor) return monitor();
      if (now() < retryAt) return client;
      retryAt = now() + 60000;
      client = discover();
      if (client.app) monitor = monitorInstallation(client);
      return client;
    };
  }
  const { platform, app } = client;
  const product = path.join(app, 'product.json');
  let stamp, cached;
  return () => {
    try {
      const files = platform === 'win32' ? [product, moduleFile(app), path.join(app, 'modules/ai-agent/ai_agent.dll')] : [product];
      const current = files.map(file => {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return stat ? [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') : 'absent';
      }).join('|');
      if (current === stamp && cached?.version) return cached;
      cached = installation({ platform, env: { TRAE_APP: app } });
      stamp = current;
      return cached;
    } catch {
      stamp = undefined;
      return { mode: 'manual', platform };
    }
  };
}
