import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ID = /^[a-f0-9]{24}$/i;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

function value(object, keys) {
  for (const key of keys) {
    if (typeof object?.[key] === 'string' && ID.test(object[key])) return object[key].toLowerCase();
  }
  return null;
}

export function parseSessionMetadata(line) {
  if (!line.includes('user_message_context') || !line.includes('sessionId')) return null;
  const start = line.indexOf('{');
  if (start < 0) return null;
  let object;
  try { object = JSON.parse(line.slice(start)); } catch { return null; }
  const sessionId = value(object, ['sessionId', 'session_id']);
  const initialUserMessageId = value(object.user_message_context || object.userMessageContext, ['initial_user_message_id', 'initialUserMessageId']);
  if (!sessionId) return null;
  const messageId = value(object, ['message_id', 'messageId']);
  const userMessageId = value(object, ['reply_to_message_id', 'replyToMessageId', 'userMessageId']);
  const parentId = value(object, ['parent_session_id', 'parentSessionId']);
  return { id: `trae-${sessionId}`, sessionId, messageId, userMessageId, initialUserMessageId, parentId };
}

export function createTraeSessionSource({ directory = null, home = os.homedir(), maxScanBytes = MAX_SCAN_BYTES } = {}) {
  const root = directory || path.join(home, process.platform === 'darwin' ? 'Library/Application Support/Trae CN/logs' : 'AppData/Roaming/Trae CN/logs');
  const positions = new Map();
  const identities = new Map();
  const ambiguousKeys = new Set();
  const byMessage = new Map(), byUser = new Map(), byInitial = new Map();
  let status = { available: false, filesRead: 0, bytesRead: 0, sessions: 0, ambiguous: 0, failures: 0 };

  function add(map, key, record) {
    if (!key) return;
    if (map.has(key) && map.get(key)?.id !== record.id) {
      if (map.get(key) !== null && !ambiguousKeys.has(key)) { ambiguousKeys.add(key); status.ambiguous++; }
      map.set(key, null);
    }
    else map.set(key, record);
  }

  function read(file) {
    let descriptor;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) return;
      const identity = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (positions.has(file) && identities.get(file) !== identity) positions.delete(file);
      identities.set(file, identity);
      descriptor = fs.openSync(file, 'r');
      const previous = positions.get(file) || 0;
      const offset = previous > stat.size ? 0 : previous;
      const start = offset === 0 ? Math.max(0, stat.size - maxScanBytes) : offset;
      const length = stat.size - start;
      if (length <= 0) return;
      const buffer = Buffer.alloc(length);
      fs.readSync(descriptor, buffer, 0, length, start);
      const text = buffer.toString('utf8').replace(/^[^\r\n]*[\r\n]+/, start > 0 ? '' : '$&');
      positions.set(file, stat.size);
      status.filesRead++;
      status.bytesRead += length;
      status.available = true;
      for (const line of text.split(/\r?\n/)) {
        const record = parseSessionMetadata(line);
        if (!record) continue;
        add(byMessage, record.messageId, record);
        add(byUser, record.userMessageId, record);
        add(byInitial, record.initialUserMessageId, record);
      }
      status.sessions = new Set([...byMessage.values(), ...byUser.values(), ...byInitial.values()].filter(Boolean).map(record => record.id)).size;
    } catch { status.failures++; }
    finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  }

  function refresh() {
    try {
      const sessions = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{8}T\d{6}$/.test(entry.name))
        .map(entry => entry.name).sort().slice(-2);
      for (const session of sessions) {
        const base = path.join(root, session);
        for (const window of fs.readdirSync(base, { withFileTypes: true })) {
            if (window.isDirectory() && /^window\d+$/.test(window.name)) read(path.join(base, window.name, 'renderer.log'));
        }
      }
    } catch { status.failures++; }
  }

  function associate(correlation = {}) {
    const keys = [correlation.messageId, correlation.userMessageId, correlation.initialUserMessageId].filter(Boolean);
    if (!keys.length) return null;
    refresh();
    const matches = [byMessage.get(correlation.messageId), byUser.get(correlation.userMessageId),
      byInitial.get(correlation.initialUserMessageId)].filter(Boolean);
    if (!matches.length || matches.some(record => record.id !== matches[0].id)) return null;
    const record = matches[0];
    return { id: record.id, source: 'trae', trusted: true,
      ...(record.parentId ? { parentId: `trae-${record.parentId}` } : {}) };
  }

  return { associate, diagnostics: () => ({ ...status, root: directory ? root : undefined }) };
}
