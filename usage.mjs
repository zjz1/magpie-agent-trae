import fs from 'node:fs';
import { connectionPath } from './bridge.mjs';

export const PERIODS = ['today', '7d', '30d', 'all'];
export const USAGE_PAGE_SIZE = 500;
export const DEFAULT_USAGE_MAX_ROWS = 5000;
export const MAX_USAGE_ROWS = 100000;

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

export function summarizeUsage(data, metadata = {}) {
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  const total = Number.isSafeInteger(data?.total) ? data.total : rows.length;
  const returned = Number.isSafeInteger(metadata.returned) ? metadata.returned : rows.length;
  const complete = typeof metadata.complete === 'boolean' ? metadata.complete : returned >= total;
  const sampled = typeof metadata.sampled === 'boolean' ? metadata.sampled : !complete && returned > 0;
  const out = { period: typeof data?.period === 'string' ? data.period : '', total, returned, complete, sampled,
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
  if (Number.isSafeInteger(metadata.maxRows)) out.maxRows = metadata.maxRows;
  if (Number.isSafeInteger(metadata.pages)) out.pages = metadata.pages;
  if (typeof metadata.reason === 'string' && metadata.reason) out.reason = metadata.reason;
  return out;
}

function validateUsageResponse(data) {
  if (!data || !Array.isArray(data.rows) || !Number.isSafeInteger(data.total) || data.total < 0) {
    throw new Error('Magpie usage returned an incomplete response.');
  }
  return data;
}

async function fetchUsagePage({ url, gatewayKey, period, limit, offset, fetchImpl }) {
  const pageURL = new URL(url);
  pageURL.search = '';
  pageURL.searchParams.set('agent', 'trae-local');
  pageURL.searchParams.set('period', period);
  pageURL.searchParams.set('limit', String(limit));
  pageURL.searchParams.set('offset', String(offset));
  const response = await fetchImpl(pageURL, { headers: { authorization: `Bearer ${gatewayKey}` },
    signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    const body = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
    throw new Error(`Magpie usage answered HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ''}`);
  }
  let data;
  try { data = await response.json(); }
  catch { throw new Error('Magpie usage returned invalid JSON.'); }
  return validateUsageResponse(data);
}

function usageRowKey(row) {
  if (!row || typeof row !== 'object') return null;
  if (typeof row.rid === 'string' && row.rid) return `rid:${row.rid}`;
  if (Number.isSafeInteger(row.rid)) return `rid:${row.rid}`;
  if (typeof row.id === 'string' && row.id) return `id:${row.id}`;
  if (Number.isSafeInteger(row.id)) return `id:${row.id}`;
  return null;
}

export async function fetchTraeUsage({ file = defaultUsageConnection(), period = '30d', limit,
  all = false, pageSize = USAGE_PAGE_SIZE, fetchImpl = fetch } = {}) {
  if (!PERIODS.includes(period)) throw new Error(`Unknown usage period "${period}". Use ${PERIODS.join(', ')}.`);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > USAGE_PAGE_SIZE) {
    throw new Error(`Usage page size must be between 1 and ${USAGE_PAGE_SIZE}.`);
  }
  const maxRows = limit ?? (all ? MAX_USAGE_ROWS : DEFAULT_USAGE_MAX_ROWS);
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_USAGE_ROWS) {
    throw new Error(`Usage row limit must be between 1 and ${MAX_USAGE_ROWS}.`);
  }
  const connection = readUsageConnection(file);
  const url = localGateway(connection.baseURL);
  const probe = await fetchUsagePage({ url, gatewayKey: connection.gatewayKey, period, limit: 1,
    offset: 0, fetchImpl });
  const total = probe.total;
  const responsePeriod = typeof probe.period === 'string' ? probe.period : period;
  if (total === 0) {
    return summarizeUsage({ period: responsePeriod, total, rows: [] },
      { complete: true, sampled: false, maxRows, pages: 0 });
  }

  const target = Math.min(total, maxRows);
  const rows = [];
  const seen = new Set();
  let offset = 0;
  let pages = 0;
  let totalChanged = false;
  let shortPage = false;
  while (rows.length < target) {
    const pageLimit = Math.min(pageSize, target - rows.length);
    const page = await fetchUsagePage({ url, gatewayKey: connection.gatewayKey, period, limit: pageLimit,
      offset, fetchImpl });
    pages++;
    if (page.total !== total) { totalChanged = true; break; }
    if (!page.rows.length) { shortPage = true; break; }
    let added = 0;
    for (const row of page.rows) {
      if (rows.length >= target) break;
      const key = usageRowKey(row);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      rows.push(row);
      added++;
    }
    offset += page.rows.length;
    if (page.rows.length < pageLimit && rows.length < target) { shortPage = true; break; }
    if (!added) { shortPage = true; break; }
  }

  const truncated = total > maxRows;
  const complete = !truncated && !totalChanged && !shortPage && rows.length === total;
  const reason = truncated ? 'limit' : totalChanged ? 'total_changed' : !complete ? 'incomplete_page' : undefined;
  return summarizeUsage({ period: responsePeriod, total, rows }, { complete, sampled: !complete && rows.length > 0,
    ...(reason ? { reason } : {}), maxRows, pages });
}

export function usageCheckExitCode(summary) {
  return summary?.complete === true && summary.total > 0 && summary.zeroTokens === 0 ? 0 : 2;
}

const number = new Intl.NumberFormat('en-US');
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 6 });

export function formatUsageSummary(summary) {
  const lines = [`Trae usage (${summary.period || '30d'}): ${number.format(summary.total)} calls`];
  if (!summary.complete) {
    const reason = summary.reason === 'limit' ? `; reached safety limit ${number.format(summary.maxRows || 0)}`
      : summary.reason === 'total_changed' ? '; usage changed while reading'
      : '; Magpie returned an incomplete page sequence';
    const next = summary.reason === 'limit' ? '; use --all to raise the default safety limit'
      : summary.reason === 'total_changed' ? '; retry when usage is idle' : '; retry the command';
    lines.push(`  sampled ${number.format(summary.returned)} of ${number.format(summary.total)} rows${reason}${next}`);
  }
  lines.push(`  Tokens: input ${number.format(summary.input)}, output ${number.format(summary.output)}, cache read ${number.format(summary.cacheRead)}, cache write ${number.format(summary.cacheWrite)}`);
  lines.push(`  Cost: ${money.format(summary.cost)}${summary.unpriced ? ` (${number.format(summary.unpriced)} unpriced)` : ''}`);
  if (summary.zeroTokens) lines.push(`  Zero-token calls: ${number.format(summary.zeroTokens)} of ${number.format(summary.returned)} returned`);
  if (summary.models.length) lines.push(`  Models: ${summary.models.slice(0, 5).map(m => `${m.model} (${number.format(m.calls)})`).join(', ')}`);
  if (summary.first && summary.last) lines.push(`  Range: ${summary.first} -> ${summary.last}`);
  if (summary.zeroTokens) lines.push('  Warning: new requests need magpie-agent-trae >= 0.5.0 and a Magpie restart.');
  if (!summary.complete) lines.push('  Warning: --check cannot certify a partial sample.');
  lines.push('  Historical zero-token rows are not rewritten.');
  return lines.join('\n');
}
