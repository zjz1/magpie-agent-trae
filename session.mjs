import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SESSION_HEADERS = [
  'x-magpie-session',
  'x-magpie-conversation',
  'x-session-id',
  'session_id',
  'session-id',
  'x-conversation-id',
];

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const HASH = /^[a-f0-9]{24}$/;
const STATE_VERSION = 1;
const MAX_RECENT = 32;
const DEFAULT_TTL_MS = 0;
const DEFAULT_MAX_RECORDS = 0;

function hash(salt, value) {
  return crypto.createHmac('sha256', salt).update(value).digest('hex').slice(0, 24);
}

function textContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

function normalizeText(value) {
  return value.replace(/\r\n/g, '\n').trim();
}

function messageSignature(body, salt) {
  if (!Array.isArray(body?.messages)) return null;
  const texts = [];
  for (const message of body.messages) {
    if (message?.role !== 'user') continue;
    const text = normalizeText(textContent(message.content));
    if (text) texts.push(text);
  }
  if (!texts.length) return null;
  const recent = texts.slice(-MAX_RECENT).map(text => hash(salt, text));
  return { first: hash(salt, texts[0]), recent };
}

function headerSession(headers) {
  for (const name of SESSION_HEADERS) {
    const value = headers?.[name];
    if (typeof value !== 'string') continue;
    const id = value.trim();
    if (SESSION_ID.test(id)) return { id, header: name, source: 'header' };
  }
  return null;
}

function normalizeExternalId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!SESSION_ID.test(id)) return null;
  const normalized = id.startsWith('trae-') ? id : `trae-${id}`;
  return SESSION_ID.test(normalized) ? normalized : null;
}

function bodySession(body) {
  const candidates = [
    body?.initial_user_message_id,
    body?.initialUserMessageId,
    body?.conversation_id,
    body?.conversationId,
    body?.metadata?.initial_user_message_id,
    body?.metadata?.initialUserMessageId,
    body?.metadata?.conversation_id,
    body?.metadata?.conversationId,
    body?.user_message_context?.initial_user_message_id,
    body?.user_message_context?.conversation_id,
    body?.userMessageContext?.initialUserMessageId,
    body?.userMessageContext?.conversationId,
  ];
  for (const value of candidates) {
    const id = normalizeExternalId(value);
    if (id) return id;
  }
  return null;
}

function prefixLength(left, right) {
  let count = 0;
  while (count < left.length && count < right.length && left[count] === right[count]) count++;
  return count;
}

function overlapCount(incoming, recent) {
  let index = 0;
  let count = 0;
  for (const value of incoming) {
    while (index < recent.length && recent[index] !== value) index++;
    if (index >= recent.length) break;
    count++;
    index++;
  }
  return count;
}

function validRecord(record) {
  return record && typeof record.id === 'string' && SESSION_ID.test(record.id) &&
    typeof record.first === 'string' && HASH.test(record.first) &&
    Array.isArray(record.recent) && record.recent.length > 0 &&
    record.recent.every(value => typeof value === 'string' && HASH.test(value)) &&
    Number.isFinite(record.seen);
}

function readState(file) {
  if (!file) return null;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const state = JSON.parse(raw);
    if (state?.version !== STATE_VERSION || typeof state.salt !== 'string' || !Array.isArray(state.sessions)) return null;
    return { salt: state.salt, sessions: state.sessions.filter(validRecord) };
  } catch { return null; }
}

function writeState(file, state) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ version: STATE_VERSION, salt: state.salt, sessions: state.sessions }), { mode: 0o600 });
    try { fs.renameSync(temp, file); }
    catch {
      fs.copyFileSync(temp, file);
      fs.rmSync(temp, { force: true });
    }
  } catch { /* Session persistence must never block inference. */ }
}

function newId(records) {
  for (;;) {
    const id = `trae-${crypto.randomBytes(12).toString('hex')}`;
    if (!records.some(record => record.id === id)) return id;
  }
}

export function createSessionResolver({ enabled = true, file = null, salt = null,
  ttlMs = DEFAULT_TTL_MS, maxRecords = DEFAULT_MAX_RECORDS, now = Date.now } = {}) {
  const stored = readState(file);
  let currentSalt = typeof salt === 'string' && salt.length >= 16 ? salt : stored?.salt;
  if (!currentSalt) currentSalt = crypto.randomBytes(16).toString('hex');
  let records = stored && stored.salt === currentSalt ? stored.sessions : [];

  const prune = () => {
    const current = now();
    if (ttlMs > 0) {
      records = records.filter(record => current - record.seen <= ttlMs);
    }
    if (maxRecords > 0 && records.length > maxRecords) {
      records = records
        .sort((left, right) => right.seen - left.seen)
        .slice(0, maxRecords);
    }
  };

  const match = signature => {
    prune();
    const current = now();
    const candidates = records.filter(record => ttlMs <= 0 || current - record.seen <= ttlMs);
    if (signature.recent.length === 1) return null;
    let best = null;
    let bestScore = 0;
    let ties = 0;
    for (const record of candidates) {
      let score = 0;
      if (record.first === signature.first) {
        score = 100 + prefixLength(signature.recent, record.recent);
      } else {
        const prefix = prefixLength(signature.recent, record.recent);
        if (prefix >= 2) score = 50 + prefix;
        else {
          const overlap = overlapCount(signature.recent, record.recent);
          if (overlap >= 2) score = 20 + overlap;
        }
      }
      if (score > bestScore) {
        best = record;
        bestScore = score;
        ties = 1;
      } else if (score === bestScore && score > 0) {
        ties++;
      }
    }
    return ties > 1 ? null : best;
  };

  const resolve = (headers, body) => {
    const explicitHeader = headerSession(headers);
    if (explicitHeader) return explicitHeader;
    if (!enabled) return null;
    const explicitBody = bodySession(body);
    if (explicitBody) return { id: explicitBody, header: null, source: 'body' };
    const signature = messageSignature(body, currentSalt);
    if (!signature) return null;
    const existing = match(signature);
    if (existing) {
      existing.recent = signature.recent;
      existing.seen = now();
      existing.calls = (existing.calls || 0) + 1;
      prune();
      writeState(file, { salt: currentSalt, sessions: records });
      return { id: existing.id, header: null, source: 'continuation' };
    }
    const record = { id: newId(records), first: signature.first, recent: signature.recent, seen: now(), calls: 1 };
    records.push(record);
    prune();
    writeState(file, { salt: currentSalt, sessions: records });
    return { id: record.id, header: null, source: 'first-user' };
  };

  return { resolve, stateFile: file };
}
