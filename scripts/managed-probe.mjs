import { installation } from '../installation.mjs';
import { probeManagedModel } from '../sync.mjs';
import { readSession, TraeAPI } from '../trae-api.mjs';

const [action, model, approval, ...extra] = process.argv.slice(2);
try {
  const client = installation();
  if (!action) {
    console.log(JSON.stringify({ state: 'preview', version: client.version, eligibleBuild: client.catalogMode === 'managed' }));
  } else {
    if (!model || extra.length || approval !== '--isolated-test-account') throw new Error('trae_probe_invalid_arguments');
    const result = await probeManagedModel({ action, model, detectClient: installation,
      port: Number(process.env.MAGPIE_TRAE_PORT || 3498),
      apiFactory: current => new TraeAPI(readSession({ app: current.app })) });
    console.log(JSON.stringify(result));
    if (result.otherModelsUnchanged === false) process.exitCode = 2;
  }
} catch (error) {
  const code = /^trae_[a-z0-9_]+$|^(sync_busy|duplicate_display_name)$/.test(error.message) ? error.message : 'trae_probe_failed';
  console.error(JSON.stringify({ state: 'unverified', code }));
  process.exitCode = 1;
}
