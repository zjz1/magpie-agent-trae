#!/usr/bin/env node
import { createBridge, DEFAULT_PORT, LOCAL_TOKEN } from './bridge.mjs';
import { restoreLegacyClientRefresh } from './legacy-client-refresh.mjs';
import { installation } from './installation.mjs';
import { fetchTraeUsage, formatUsageSummary, usageCheckExitCode } from './usage.mjs';
import os from 'node:os';
import path from 'node:path';
import { createSessionResolver } from './session.mjs';
import { cleanupModels, syncModels } from './sync.mjs';

const command = process.argv[2] || 'status';
const port = Number(process.env.MAGPIE_TRAE_PORT || DEFAULT_PORT);
if (command === 'setup') {
  const client = installation();
  console.log(`平台 ${client.platform}，客户端版本 ${client.version ?? '未知'}，默认模式 ${client.mode}。`);
  console.log('在 Magpie 的 Agent 页面打开 Trae 接入，运行 models 查看可选模型 ID。');
  if (client.mode === 'native') console.log('添加或移除模型后，请重新打开模型菜单、切换项目或重启 Trae。自动同步的模型带有“· Magpie”后缀。');
  console.log(`手动接入时，在 Trae 添加 OpenAI Chat Completions 自定义模型，打开完整 URL，填写 http://127.0.0.1:${port}/v1/chat/completions、models 中的模型 ID 和以下本机桥接标记。\n${LOCAL_TOKEN}`);
} else if (command === 'restore-client') {
  const result = restoreLegacyClientRefresh();
  console.log(JSON.stringify(result, null, 2));
} else if (command === 'serve') {
  const bridge = createBridge({ port, nativeSync: false, includeUsage: process.env.MAGPIE_TRAE_INCLUDE_USAGE !== '0' });
  await bridge.listen();
  console.log(`Trae bridge listening on 127.0.0.1:${port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await bridge.close(); });
} else if (command === 'sync') {
  const client = installation();
  if (client.mode !== 'native') {
    console.log(JSON.stringify({ state: 'manual', models: 0,
      code: client.version ? 'trae_version_unsupported' : 'trae_installation_unavailable',
      version: client.version ?? null }, null, 2));
  } else {
    try {
      const result = await syncModels({ port, app: client.app });
      console.log(JSON.stringify(result, null, 2));
      if (result.state === 'pending') process.exitCode = 2;
    } catch (error) {
      const code = /^[a-z_0-9]+$/.test(error.message) ? error.message : 'trae_sync_failed';
      console.error(JSON.stringify({ state: 'pending', code }, null, 2));
      process.exitCode = 1;
    }
  }
} else if (command === 'cleanup') {
  const apply = process.argv.slice(3).includes('--apply');
  try {
    const client = installation();
    const result = await cleanupModels({ app: client.app, apply });
    console.log(JSON.stringify(result, null, 2));
    if (result.state === 'partial') process.exitCode = 2;
  } catch (error) {
    console.error(JSON.stringify({ state: 'failed', code: /^[a-z_0-9]+$/.test(error.message) ? error.message : 'trae_cleanup_failed' }, null, 2));
    process.exitCode = 1;
  }
} else if (command === 'sessions') {
  const args = process.argv.slice(3);
  const file = process.env.MAGPIE_TRAE_SESSION_FILE || path.join(os.homedir(), '.config/magpie-trae/session-state.json');
  const sessions = createSessionResolver({ file, enabled: args[0] === 'explain' });
  if (args[0] === 'list') console.log(JSON.stringify(sessions.list(), null, 2));
  else if (args[0] === 'explain' && args[1]) console.log(JSON.stringify(sessions.explain(args[1]), null, 2));
  else { console.error('Usage: magpie-trae sessions list|sessions explain <session-id>'); process.exitCode = 1; }
} else if (command === 'status' || command === 'models') {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    const status = await response.json();
    if (!response.ok || status.name !== 'magpie-trae') throw new Error();
    console.log(JSON.stringify(command === 'models' ? status.models : status, null, 2));
  } catch { console.error('Trae bridge is not answering. Keep Magpie running and enable this plugin.'); process.exitCode = 1; }
} else if (command === 'usage') {
  const args = process.argv.slice(3);
  const json = args.includes('--json');
  const check = args.includes('--check');
  const all = args.includes('--all');
  const period = args.find(value => !value.startsWith('--')) || '30d';
  try {
    const summary = await fetchTraeUsage({ period, all });
    console.log(json ? JSON.stringify(summary, null, 2) : formatUsageSummary(summary));
    if (check) process.exitCode = usageCheckExitCode(summary);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
} else { console.error('Usage: magpie-trae status|models|sync|cleanup [--apply]|usage [today|7d|30d|all] [--json] [--check] [--all]|sessions list|sessions explain <session-id>|setup|serve|restore-client'); process.exitCode = 1; }
