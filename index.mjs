import { startHost } from './bridge.mjs';
import { installation, monitorInstallation } from './installation.mjs';
import { startModelSync } from './sync.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const instance = Symbol.for('magpie.trae.local.bridge.v1');

export default async function TraeLocalBridge(_input, options = {}) {
  if (!globalThis[instance]) {
    const port = options.port ?? 3498;
    const catalogMonitor = !options.skipNativeSync;
    const client = options.skipNativeSync ? null : installation();
    const nativeSync = client?.mode === 'native';
    const detectClient = catalogMonitor ? monitorInstallation(client) : null;
    const host = startHost({ port, nativeSync, catalogMonitor, includeUsage: options.includeUsage !== false,
      sessionAttribution: options.sessionAttribution !== false,
      traeSessionSource: options.traeSessionSource !== false });
    const runtime = { host, sync: null };
    globalThis[instance] = runtime;
    await host.ready;
    runtime.sync = catalogMonitor ? startModelSync({
      port, app: client.app, nativeSync: !!detectClient, client, detectClient,
      bridgeListening: host.listening, syncExistingModels: options.syncExistingModels === true,
      syncProviderChanges: options.syncProviderChanges === true,
      syncManagedModelId: options.syncManagedModelId,
    }) : null;
    if (detectClient && (options.syncManagedModelId === undefined || options.syncManagedModelId === '')) process.once('exit', () => {
      const current = detectClient();
      if (current.mode !== 'native' || !current.app) return;
      const script = fileURLToPath(new URL('./restore.mjs', import.meta.url));
      const worker = spawn(process.execPath, [script, String(port), current.app],
        { windowsHide: true, detached: true, stdio: 'ignore', env: process.env });
      worker.unref();
    });
  }
  return {};
}
