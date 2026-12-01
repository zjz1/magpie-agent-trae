import fs from 'node:fs';
import { connectionPath } from './bridge.mjs';

export const PERIODS = ['today', '7d', '30d', 'all'];

export function defaultUsageConnection() {
  return process.env.MAGPIE_TRAE_CONNECTION || connectionPath();
}

function token(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function localGateway(baseURL) {
  let url;
  try { url = new URL(baseURL); } catch { throw new Error('The Magpie connection has an invalid gateway URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Usage diagnostics only connect to a local Magpie gateway.');
  }
  if (url.pathname.replace(/\/$/, '') !== '/v1') throw new Error('The Magpie connection is not a /v1 gateway.');
  url.pathname = '/v1/magpie/usage/requests';
  url.search = '';
  url.hash = '';
  return url;
}

export function readUsageConnection(file = defaultUsageConnection()) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error(`Could not read the Magpie connection at ${file}. Enable Trae in Magpie first.`); }
  if (!value || value.version !== 2 || typeof value.baseURL !== 'string' ||
      typeof value.gatewayKey !== 'string' || !value.gatewayKey) {
    throw new Error('The Magpie connection is incomplete. Select a model on the Trae Agent row.');
  }
  return value;
}

export function summarizeUsage(data) {
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  const total = Number.isSafeInteger(data?.total) ? data.total : rows.length;
  const out = { period: typeof data?.period === 'string' ? data.period : '', total, returned: rows.length,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, zeroTokens: 0, priced: 0, unpriced: 0,
    first: null, last: null, models: [] };
  const models = new Map();
  for (const row of rows) {
    const input = token(row.in), output = token(row.out);
    out.input += input;
    out.output += output;
    out.cacheRead += token(row.cache_read);
    out.cacheWrite += token(row.cache_write);
    if (Number.isFinite(row.cost)) out.cost += row.cost;
    if (row.priced === true) out.priced++;
    if (row.priced === false) out.unpriced++;
    if (input === 0 && output === 0) out.zeroTokens++;
    const name = typeof row.model === 'string' && row.model ? row.model : 'unknown';
    const model = models.get(name) ?? { model: name, calls: 0, input: 0, output: 0 };
    model.calls++;
    model.input += input;
    model.output += output;
    models.set(name, model);
    const time = typeof row.t === 'string' ? row.t : null;
    if (time) {
      const stamp = Date.parse(time);
      if (out.first === null || (Number.isFinite(stamp) ? stamp : time) < (Number.isFinite(Date.parse(out.first)) ? Date.parse(out.first) : out.first)) out.first = time;
      if (out.last === null || (Number.isFinite(stamp) ? stamp : time) > (Number.isFinite(Date.parse(out.last)) ? Date.parse(out.last) : out.last)) out.last = time;
    }
  }
  out.models = [...models.values()].sort((a, b) => b.calls - a.calls || b.input - a.input);
  return out;
}

export async function fetchTraeUsage({ file = defaultUsageConnection(), period = '30d', limit = 1000, fetchImpl = fetch } = {}) {
  if (!PERIODS.includes(period)) throw new Error(`Unknown usage period "${period}". Use ${PERIODS.join(', ')}.`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new Error('Usage limit must be between 1 and 5000.');
  const connection = readUsageConnection(file);
  const url = localGateway(connection.baseURL);
  url.searchParams.set('agent', 'trae-local');
  url.searchParams.set('period', period);
  url.searchParams.set('limit', String(limit));
  const response = await fetchImpl(url, { headers: { authorization: `Bearer ${connection.gatewayKey}` },
    signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Magpie usage answered HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ''}`);
  }
  return summarizeUsage(await response.json());
}

const number = new Intl.NumberFormat('en-US');
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 6 });

export function formatUsageSummary(summary) {
  const lines = [`Trae usage (${summary.period || '30d'}): ${number.format(summary.total)} calls`];
  if (summary.returned !== summary.total) lines.push(`  sampled ${number.format(summary.returned)} of ${number.format(summary.total)} rows; use --json for the summary`);
  lines.push(`  Tokens: input ${number.format(summary.input)}, output ${number.format(summary.output)}, cache read ${number.format(summary.cacheRead)}, cache write ${number.format(summary.cacheWrite)}`);
  lines.push(`  Cost: ${money.format(summary.cost)}${summary.unpriced ? ` (${number.format(summary.unpriced)} unpriced)` : ''}`);
  if (summary.zeroTokens) lines.push(`  Zero-token calls: ${number.format(summary.zeroTokens)} of ${number.format(summary.returned)} sampled`);
  if (summary.models.length) lines.push(`  Models: ${summary.models.slice(0, 5).map(m => `${m.model} (${number.format(m.calls)})`).join(', ')}`);
  if (summary.first && summary.last) lines.push(`  Range: ${summary.first} -> ${summary.last}`);
  if (summary.zeroTokens) lines.push('  Warning: new requests need magpie-agent-trae >= 0.5.0 and a Magpie restart.');
  lines.push('  Historical zero-token rows are not rewritten.');
  return lines.join('\n');
}
