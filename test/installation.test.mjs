import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catalogSupport, installation, manualReason, monitorInstallation } from '../installation.mjs';
import { resolveTraeLayout } from '../trae-paths.mjs';

test('selects native integration for verified Windows versions at any absolute path', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-layout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'Programs/Trae CN/resources/app');
  fs.mkdirSync(app, { recursive: true });
  const setVersion = (directory, appVersion) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'product.json'), JSON.stringify({ appVersion }));
  };
  const win = { platform: 'win32', env: { LOCALAPPDATA: root }, queryRegistry: () => '' };
  for (const version of ['3.4.18', '3.4.20', '3.4.24', '3.4.25', '3.4.28', '3.4.33', '3.4.36']) {
    setVersion(app, version);
    assert.deepEqual(installation(win), { platform: 'win32', app, version, mode: 'native' });
  }
  setVersion(app, '3.4.22');
  assert.equal(installation(win).mode, 'manual');
  setVersion(app, '3.4.20');
  const alternate = { ...win, env: {}, queryRegistry: args => {
    assert.equal(args[2], '/ve');
    return `    (Default)    REG_SZ    ${path.resolve(app, '../..', 'Trae CN.exe')}`;
  } };
  assert.deepEqual(installation(alternate), { platform: 'win32', app, version: '3.4.20', mode: 'native' });
  assert.equal(installation({ ...alternate, env: { TRAE_APP: path.join(root, 'missing') } }).app, undefined);
  assert.deepEqual(installation({ ...alternate, env: { TRAE_APP: app } }),
    { platform: 'win32', app, version: '3.4.20', mode: 'native' });
  assert.deepEqual(installation({ ...alternate, platform: 'linux', env: { TRAE_APP: app } }),
    { platform: 'linux', app, version: '3.4.20', mode: 'manual' });
});

test('3.4.38 version or build labels alone cannot enable managed writes', t => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-3438-build-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const modules = path.join(app, 'modules/ai-agent');
  fs.mkdirSync(modules, { recursive: true });
  const product = { appVersion: '3.4.38', applicationName: 'trae-cn', tronBuildVersion: '2.3.119685' };
  fs.writeFileSync(path.join(app, 'product.json'), JSON.stringify(product));
  const inspect = () => installation({ platform: 'win32', env: { TRAE_APP: app } });
  assert.equal(manualReason(inspect()), 'trae_module_unavailable');
  fs.writeFileSync(path.join(modules, 'harness.dll'), 'different build');
  assert.deepEqual(inspect(), { platform: 'win32', app, version: '3.4.38', mode: 'manual', catalogReason: 'trae_module_mismatch' });
  fs.writeFileSync(path.join(modules, 'ai_agent.dll'), 'unexpected legacy module');
  assert.equal(inspect().catalogMode, undefined);
  fs.writeFileSync(path.join(app, 'product.json'), JSON.stringify({ ...product, tronBuildVersion: '2.3.0' }));
  assert.equal(manualReason(inspect()), 'trae_build_mismatch');
  assert.equal(catalogSupport(inspect()), 'manual');
});

test('a late installation is discovered once, then tracked for in-place upgrades', context => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-late-install-'));
  context.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const product = path.join(app, 'product.json');
  let elapsed = 0, attempts = 0;
  const detect = monitorInstallation({ platform: 'win32', mode: 'manual' }, {
    now: () => elapsed,
    discover: () => {
      attempts++;
      return installation({ platform: 'win32', env: { TRAE_APP: app } });
    },
  });
  elapsed = 59999;
  assert.equal(manualReason(detect()), 'trae_installation_unavailable');
  assert.equal(attempts, 0);
  elapsed = 60000;
  assert.equal(detect().mode, 'manual');
  fs.writeFileSync(product, JSON.stringify({ applicationName: 'trae-cn', appVersion: '3.4.36' }));
  elapsed = 120000;
  assert.equal(catalogSupport(detect()), 'native');
  assert.equal(detect().app, app);
  fs.writeFileSync(product, JSON.stringify({ applicationName: 'trae-cn', appVersion: '3.4.999' }));
  assert.equal(manualReason(detect()), 'trae_version_unsupported');
  assert.equal(attempts, 2);
});

test('Windows PATH fallback never enables native mode from an unverified CLI directory', context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-cli-layout-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const app = path.join(root, 'resources/app');
  fs.mkdirSync(bin);
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(bin, 'trae-cn.cmd'), 'not executed');
  fs.writeFileSync(path.join(root, 'Trae CN.exe'), 'not executed');
  const env = { Path: bin };
  const builds = { '3.4.36': '2.3.119685', '3.4.38': '2.3.119685', '3.4.42': '2.3.122315',
    '3.4.44': '2.3.124243', '3.4.45': '2.3.125734' };
  for (const [appVersion, tronBuildVersion] of Object.entries(builds)) {
    fs.writeFileSync(path.join(app, 'product.json'), JSON.stringify({ appVersion,
      applicationName: 'trae-cn', tronBuildVersion }));
    const client = installation({ platform: 'win32', env, queryRegistry: () => '' });
    assert.equal(client.mode, 'manual');
    assert.equal(client.app, undefined);
    assert.equal(client.version, appVersion);
    assert.equal(client.catalogReason, appVersion === '3.4.36' ? 'trae_path_unverified' : 'trae_module_unavailable');
  }
});

test('finds a verified Windows install registered outside the standard path', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-custom-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const location = path.join(root, 'Apps', 'Editor');
  const custom = path.join(location, 'resources/app');
  fs.mkdirSync(custom, { recursive: true });
  fs.writeFileSync(path.join(custom, 'product.json'), JSON.stringify({ appVersion: '3.4.25' }));
  const branch = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
  const key = `HKEY_CURRENT_USER\\${branch}\\test-installer`;
  const win = { platform: 'win32', env: { LOCALAPPDATA: path.join(root, 'empty') } };
  const discover = valueName => installation({ ...win, queryRegistry(args) {
    if (args[2] === '/ve') return '';
    if (args[2] === '/s') {
      assert.deepEqual(args, ['query', `HKCU\\${branch}`, '/s', '/f', 'TRAE CN', '/d']);
      return `\r\n${key}\r\n    DisplayName    REG_SZ    TRAE CN (User)\r\n\r\nEnd of search: 1 match(es) found.\r\n`;
    }
    assert.deepEqual(args, ['query', key]);
    return `\r\n${key}\r\n    ${valueName}    REG_SZ    ${location}${path.sep}\r\n`;
  } });
  assert.deepEqual(discover('InstallLocation'), { platform: 'win32', app: custom, version: '3.4.25', mode: 'native' });
  assert.deepEqual(discover('Inno Setup: App Path'), { platform: 'win32', app: custom, version: '3.4.25', mode: 'native' });
  fs.writeFileSync(path.join(custom, 'product.json'), JSON.stringify({ appVersion: '3.4.26' }));
  assert.deepEqual(discover('InstallLocation'), { platform: 'win32', app: custom, version: '3.4.26', mode: 'manual' });
});

test('macOS selects native integration for a verified 3.4.20 install and manual for other versions', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-mac-layout-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const mac = { platform: 'darwin', env: {}, home };
  const app = path.join(home, 'Applications/Trae CN.app/Contents/Resources/app');
  const setVersion = (directory, appVersion) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'product.json'), JSON.stringify({ appVersion }));
  };
  setVersion(app, '3.4.20');
  const native = { platform: 'darwin', app, version: '3.4.20', mode: 'native' };
  assert.deepEqual(installation(mac), native);
  assert.deepEqual(installation({ ...mac, env: { TRAE_APP: app } }), native);
  for (const version of ['3.4.28', '3.4.32']) {
    setVersion(app, version);
    assert.deepEqual(installation(mac), { ...native, version });
  }

  for (const name of ['TRAE_APP', 'TRAE_CN_APP_ROOT']) {
    const value = process.env[name];
    delete process.env[name];
    t.after(() => { if (value !== undefined) process.env[name] = value; });
  }
  const layout = resolveTraeLayout({ platform: 'darwin', home });
  assert.equal(layout.app, app);
  assert.equal(layout.deviceType, 'mac');
  assert.equal(layout.sessionFile, path.join(home, 'Library/Application Support/Trae CN/User/globalStorage/storage.json'));
  assert.equal(layout.harness, path.join(app, 'modules/ai-agent/libharness.dylib'));
  assert.equal(layout.legacy, path.join(app, 'modules/ai-agent/libai_agent.dylib'));

  setVersion(app, '3.4.24');
  assert.deepEqual(installation(mac), { ...native, version: '3.4.24', mode: 'manual' });
  setVersion(app, '3.4.25');
  assert.deepEqual(installation(mac), { ...native, version: '3.4.25', mode: 'manual' });
  const moved = path.join(home, 'Moved/Trae CN.app/Contents/Resources/app');
  setVersion(moved, '3.4.20');
  assert.deepEqual(installation({ ...mac, env: { TRAE_APP: moved } }), { ...native, app: moved, mode: 'manual' });
});
