import crypto from 'node:crypto';

export const SESSION_HEADERS = [
  'x-magpie-session',
  'x-magpie-conversation',
  'x-session-id',
  'session_id',
  'session-id',
  'x-conversation-id',
];

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_RECENT = 32;

function textContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n');
}

function hash(salt, value) {
  return crypto.createHmac('sha256', salt).update(value).digest('hex').slice(0, 24);
}

export function messageSignature(body, salt) {
  if (!Array.isArray(body?.messages)) return null;
  const texts = [];
  for (const message of body.messages) {
    if (message?.role !== 'user') continue;
    const text = textContent(message.content).replace(/\r\n/g, '\n').trim();
    if (text) texts.push(text);
  }
  if (!texts.length) return null;
  return { first: hash(salt, texts[0]), recent: texts.slice(-MAX_RECENT).map(text => hash(salt, text)) };
}

export function normalizeExternalId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!SESSION_ID.test(id)) return null;
  const normalized = id.startsWith('trae-') ? id : `trae-${id}`;
  return SESSION_ID.test(normalized) ? normalized : null;
}

function validSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value.trim()) ? value.trim() : null;
}

function values(body, paths) {
  return paths.map(path => path.split('.').reduce((value, key) => value?.[key], body));
}

export function explicitHeaderIdentity(headers) {
  for (const name of SESSION_HEADERS) {
    const id = validSessionId(headers?.[name]);
    if (id) return { id, header: name, source: 'header', trusted: true };
  }
  return null;
}

export function bodyIdentity(body) {
  const direct = values(body, [
    'sessionId', 'session_id', 'conversation_id', 'conversationId',
    'metadata.sessionId', 'metadata.session_id', 'metadata.conversation_id', 'metadata.conversationId',
    'user_message_context.session_id', 'user_message_context.conversation_id',
    'userMessageContext.sessionId', 'userMessageContext.conversationId',
  ]);
  for (const value of direct) {
    const id = normalizeExternalId(value);
    if (id) return { id, source: 'body', trusted: true };
  }
  return null;
}

export function requestCorrelation(body) {
  const first = (paths) => values(body, paths).find(value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value))?.trim() || null;
  return {
    messageId: first(['message_id', 'messageId', 'metadata.message_id', 'metadata.messageId']),
    userMessageId: first(['user_message_id', 'userMessageId', 'metadata.user_message_id', 'metadata.userMessageId',
      'user_message_context.initial_user_message_id', 'userMessageContext.initialUserMessageId']),
    initialUserMessageId: first([
      'initial_user_message_id', 'initialUserMessageId', 'metadata.initial_user_message_id',
      'metadata.initialUserMessageId', 'user_message_context.initial_user_message_id',
      'userMessageContext.initialUserMessageId',
    ]),
  };
}
