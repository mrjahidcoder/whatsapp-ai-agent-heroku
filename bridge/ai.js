import fs from 'node:fs';
import path from 'node:path';
import { isGroupJid, isValidConversationId } from './store.js';

const MAX_REPLIES_PER_MINUTE = 10;
const MAX_ACTIVITY_ENTRIES = 20;
const MAX_PENDING_PER_CHAT = 10;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_UPLOAD_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_GEMINI_INLINE_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_AI_ATTACHMENTS_PER_TURN = 5;
const MIN_CONTEXT_MESSAGES = 1;
const MAX_CONTEXT_MESSAGES = 1000;
const VOICE_MEDIA_TYPES = new Set(['ptt', 'audio']);
const GENERAL_MEDIA_TYPES = new Set(['image', 'video', 'sticker', 'document']);
const FORWARDABLE_MEDIA_TYPES = new Set([...VOICE_MEDIA_TYPES, ...GENERAL_MEDIA_TYPES]);
const ALLOWED_THINKING_LEVELS = new Set(['default', 'MINIMAL', 'LOW', 'MEDIUM', 'HIGH']);
const ALLOWED_PROVIDERS = new Set(['gemini', 'aistudio', 'metaai']);

export const DEFAULT_CHAT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-it',
];
export const DEFAULT_AISTUDIO_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.1-flash-lite',
  'gemini-4-hydrogen',
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-it',
];
export const DEFAULT_METAAI_MODES = ['instant', 'thinking'];
export const DEFAULT_CHAT_MODEL = DEFAULT_CHAT_MODELS[0];

export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, polite personal assistant replying on behalf of the account owner on WhatsApp. ' +
  'Keep replies concise, natural, and in the same language as the sender (including Banglish/Bengali if used). ' +
  'Do not fabricate personal commitments, prices, or private information—if unsure, say the owner will reply shortly.';

function sanitizeGeminiModel(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/^models\//i, '').slice(0, 120);
  if (!cleaned || !/^[A-Za-z0-9._-]+$/.test(cleaned)) return fallback;
  return cleaned;
}

function sanitizeAiStudioModel(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const q = u.searchParams.get('model') || '';
      if (q) return sanitizeGeminiModel(q, '');
    } catch {
      return '';
    }
  }
  return sanitizeGeminiModel(trimmed, '');
}

function normalizeModelCompare(raw) {
  return sanitizeAiStudioModel(raw).toLowerCase();
}

function modelsMatch(a, b) {
  const na = normalizeModelCompare(a);
  const nb = normalizeModelCompare(b);
  return Boolean(na && nb && na === nb);
}

export function normalizeServerUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  parsed.hash = '';
  parsed.search = '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

export function extractConversationId(candidateId, candidateUrl) {
  if (typeof candidateId === 'string' && isValidConversationId(candidateId)) {
    return candidateId.trim();
  }
  if (typeof candidateUrl === 'string' && candidateUrl.trim()) {
    const match = candidateUrl.match(/\/(?:prompts?|c)\/([A-Za-z0-9_-]+)/);
    if (match && match[1] && isValidConversationId(match[1])) {
      return match[1];
    }
  }
  return null;
}

function normalizeProvider(raw, fallback = 'gemini') {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'ai-studio' || v === 'ai_studio' || v === 'custom' || v === 'aistudio') return 'aistudio';
  if (v === 'metaai' || v === 'meta-ai' || v === 'meta_ai' || v === 'meta') return 'metaai';
  if (v === 'gemini') return 'gemini';
  return ALLOWED_PROVIDERS.has(v) ? v : fallback;
}

function normalizeMetaAiMode(raw, fallback = 'instant') {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  if (!v) return fallback;
  if (v.includes('think') || v.includes('reason') || v === 'deep') return 'thinking';
  if (v === 'instant' || v === 'fast' || v === 'default') return 'instant';
  return fallback;
}

function normalizeThinkingLevel(raw, fallback = 'default') {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim();
  if (!v || v.toLowerCase() === 'default') return 'default';
  const upper = v.toUpperCase();
  return ALLOWED_THINKING_LEVELS.has(upper) ? upper : fallback;
}

function normalizeContextMessages(raw, fallback = 20) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_CONTEXT_MESSAGES, Math.min(MAX_CONTEXT_MESSAGES, Math.round(n)));
}

function maskSecret(val) {
  if (!val || typeof val !== 'string') return '';
  const s = val.trim();
  if (s.length <= 4) return '••••';
  return `••••${s.slice(-4)}`;
}

function formatJidShort(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const base = jid.split('@')[0] || jid;
  if (isGroupJid(jid)) return `Group (${base.slice(-6)})`;
  if (/^\d{7,15}$/.test(base)) return `+${base}`;
  return base;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function formatMessageTextForContext(m, { includeGroupSender = false } = {}) {
  if (!m || m.deleted) return '';
  const text = typeof m.text === 'string' ? m.text.trim().slice(0, 2000) : '';
  let body = text;

  if (m.type && m.type !== 'text') {
    const labels = {
      image: '[Image]',
      video: '[Video]',
      ptt: '[Voice message]',
      audio: '[Audio]',
      sticker: '[Sticker]',
      location: '[Location]',
      contact: '[Contact]',
      poll: '[Poll]',
      document: m.fileName ? `[Document: ${m.fileName}]` : '[Document]',
    };
    const tag = labels[m.type];
    if (tag) {
      body = body ? `${tag} ${body}` : tag;
    } else if (m.type === 'system') {
      return '';
    }
  }

  if (!body) return '';
  if (m.quoted && typeof m.quoted.text === 'string' && m.quoted.text.trim()) {
    const qSender = m.quoted.sender ? `${m.quoted.sender}: ` : '';
    const qText = m.quoted.text.trim().replace(/\s+/g, ' ').slice(0, 200);
    body = `[Replying to ${qSender}"${qText}"]\n${body}`;
  }
  if (includeGroupSender && !m.fromMe && isGroupJid(m.jid) && m.senderName) {
    body = `${m.senderName}: ${body}`;
  }
  return body;
}

function sliceMessagesAfterReset(historyMessages, aiContext) {
  const list = (Array.isArray(historyMessages) ? historyMessages : []).filter((m) => m && !m.deleted);
  if (!aiContext) return list;

  const resetAfterMsgId = aiContext.resetAfterMsgId || null;
  const resetAtMs = Number(aiContext.resetAtMs) || 0;
  const resetAt = Number(aiContext.resetAt) || 0;

  if (resetAfterMsgId) {
    const idx = list.findIndex((m) => m.id === resetAfterMsgId);
    if (idx !== -1) {
      return list.slice(idx + 1);
    }
  }
  if (resetAtMs > 0) {
    return list.filter((m) => {
      if (m.insertedAtMs) return m.insertedAtMs > resetAtMs;
      return (m.timestamp || 0) > resetAt;
    });
  }
  if (resetAt > 0) {
    return list.filter((m) => (m.timestamp || 0) > resetAt);
  }
  return list;
}

export function buildConversationTurns(historyMessages, { aiContext = null, maxMessages = 20, currentRecord = null } = {}) {
  const scoped = sliceMessagesAfterReset(historyMessages, aiContext);
  const items = [];
  let sawCurrent = false;

  for (const m of scoped) {
    const text = formatMessageTextForContext(m, { includeGroupSender: isGroupJid(m.jid) });
    if (!text) continue;
    if (currentRecord && m.id === currentRecord.id) sawCurrent = true;
    items.push({
      id: m.id,
      role: m.fromMe ? 'model' : 'user',
      text,
    });
  }

  if (currentRecord && !sawCurrent) {
    const curText = formatMessageTextForContext(currentRecord, { includeGroupSender: isGroupJid(currentRecord.jid) });
    if (curText) {
      items.push({ id: currentRecord.id, role: 'user', text: curText });
    }
  }

  const limit = normalizeContextMessages(maxMessages, 20);
  return items.slice(-limit);
}

export function buildGeminiContents(historyMessages, opts = {}) {
  const recent = buildConversationTurns(historyMessages, opts);
  const contents = [];
  for (const item of recent) {
    if (!contents.length && item.role !== 'user') continue;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === item.role) {
      prev.parts[0].text += `\n${item.text}`;
    } else {
      contents.push({ role: item.role, parts: [{ text: item.text }] });
    }
  }
  return contents;
}

export function buildAiStudioFirstTurnPrompt({
  systemPrompt = '',
  includeSystem = true,
  historyMessages = [],
  seedHistory = true,
  aiContext = null,
  maxMessages = 20,
  currentRecord = null,
  excludeIds = null,
  extraUserText = '',
} = {}) {
  const sections = [];

  if (includeSystem && systemPrompt && systemPrompt.trim()) {
    sections.push(`[System Instructions]\n${systemPrompt.trim()}`);
  }

  const priorLimit = Math.max(0, normalizeContextMessages(maxMessages, 20) - 1);
  if (seedHistory && priorLimit > 0) {
    const excluded = new Set(Array.isArray(excludeIds) ? excludeIds.filter(Boolean) : []);
    if (currentRecord?.id) excluded.add(currentRecord.id);
    const prior = sliceMessagesAfterReset(historyMessages, aiContext)
      .filter((m) => !excluded.has(m.id))
      .map((m) => {
        const text = formatMessageTextForContext(m);
        if (!text) return '';
        const speaker = m.fromMe
          ? 'Assistant'
          : (isGroupJid(m.jid) && m.senderName ? m.senderName : 'User');
        return `${speaker}: ${text}`;
      })
      .filter(Boolean)
      .slice(-priorLimit);

    if (prior.length) {
      sections.push(`[Recent Conversation History]\n${prior.join('\n')}`);
    }
  }

  const userBody = (extraUserText || formatMessageTextForContext(currentRecord, { includeGroupSender: isGroupJid(currentRecord?.jid) }) || '').trim();
  if (!sections.length) return userBody;
  sections.push(`[Latest User Message]\n${userBody}`);
  return sections.join('\n\n');
}

function defaultPromptForAttachments(attachments = []) {
  const kinds = new Set(
    (attachments || []).map((a) => {
      const t = String(a?.mediaType || '').toLowerCase();
      const mime = String(a?.mimetype || '').split(';')[0].trim().toLowerCase();
      if (t === 'ptt' || t === 'audio' || mime.startsWith('audio/')) return 'audio';
      if (t === 'video' || mime.startsWith('video/')) return 'video';
      if (t === 'image' || t === 'sticker' || mime.startsWith('image/')) return 'image';
      return 'document';
    })
  );
  if (kinds.size === 1) {
    if (kinds.has('audio')) return 'The user sent a voice/audio message. Listen to it and reply naturally in the same language.';
    if (kinds.has('video')) return 'The user sent a video. Watch and listen to it and reply naturally.';
    if (kinds.has('image')) return 'The user sent an image. Look at it and reply naturally.';
    if (kinds.has('document')) return 'The user sent a document. Review it and reply naturally.';
  }
  return 'The user sent media attachments. Review them and reply naturally.';
}

function isGeminiInlineMimeSupported(rawMime) {
  const base = String(rawMime || '').split(';')[0].trim().toLowerCase();
  if (!base) return false;
  if (base.startsWith('image/') || base.startsWith('audio/') || base.startsWith('video/')) return true;
  return base === 'application/pdf' || base.startsWith('text/');
}

function extFromMime(mime) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  if (base === 'image/webp') return 'webp';
  if (base === 'image/jpeg') return 'jpg';
  if (base === 'image/gif') return 'gif';
  if (base === 'image/avif') return 'avif';
  return 'png';
}

export class AIService {
  constructor({ dataDir, env = process.env, db = null }) {
    this.dataDir = dataDir;
    this.settingsPath = path.join(dataDir, 'ai-settings.json');
    this.env = env;
    this.db = db || null;

    this.inFlightChats = new Set();
    this.pendingByChat = new Map(); // jid -> Array<queuedPayload>
    this.repliedMsgIds = new Map(); // msgId -> timestamp
    this.recentReplyTimes = [];
    this.lastReplyByChat = new Map();
    this.activity = []; // newest first, never stores message text or API keys
    this.lastError = null;

    // Single-worker serialization for ai-studio-api & metaai-api (prevents concurrent tab collisions)
    this.aiStudioQueue = Promise.resolve();
    this.lastCustomActiveJid = null;
    this.metaAiQueue = Promise.resolve();
    this.lastMetaAiActiveJid = null;

    this.settings = this.db ? this.envDefaults() : this.loadSettings();
  }

  recordActivity({ status, jid = null, model = null, provider = null, detail = '' }) {
    const activeProvider = provider || this.settings?.aiProvider || 'gemini';
    const defaultModel = activeProvider === 'aistudio'
      ? (this.settings?.aiStudioModel || 'active')
      : (activeProvider === 'metaai'
        ? (this.settings?.metaAiMode || 'instant')
        : (this.settings?.aiModel || DEFAULT_CHAT_MODEL));
    const entry = {
      at: Date.now(),
      status: String(status || 'info'),
      provider: activeProvider,
      chat: jid ? formatJidShort(jid) : '',
      jid: jid || null,
      model: model || defaultModel,
      detail: String(detail || '').slice(0, 400),
    };
    this.activity.unshift(entry);
    if (this.activity.length > MAX_ACTIVITY_ENTRIES) {
      this.activity.length = MAX_ACTIVITY_ENTRIES;
    }
    if (entry.status === 'error') {
      this.lastError = entry;
      console.warn(`[ai:${entry.provider}] ERROR${entry.chat ? ` (${entry.chat})` : ''} [${entry.model}]: ${entry.detail}`);
    } else if (entry.status === 'sent') {
      this.lastError = null;
      console.log(`[ai:${entry.provider}] SENT${entry.chat ? ` (${entry.chat})` : ''} [${entry.model}]: ${entry.detail}`);
    } else if (entry.status === 'skipped') {
      console.log(`[ai:${entry.provider}] SKIP${entry.chat ? ` (${entry.chat})` : ''}: ${entry.detail}`);
    } else if (entry.status === 'test_ok') {
      console.log(`[ai:${entry.provider}] TEST_OK [${entry.model}]: ${entry.detail}`);
    } else if (entry.status === 'test_error') {
      console.warn(`[ai:${entry.provider}] TEST_ERROR [${entry.model}]: ${entry.detail}`);
    }
    return entry;
  }

  envDefaults() {
    const envStudioUrl = normalizeServerUrl(this.env.AISTUDIO_API_URL || '');
    const envStudioKey = String(this.env.AISTUDIO_API_KEY || '').trim();
    const envMetaUrl = normalizeServerUrl(this.env.METAAI_API_URL || '');
    const envMetaKey = String(this.env.METAAI_API_KEY || '').trim();
    const hasEnvGemini = Boolean(String(this.env.GEMINI_API_KEY || '').trim());
    const envProvider = this.env.AI_PROVIDER
      ? normalizeProvider(this.env.AI_PROVIDER, 'gemini')
      : (hasEnvGemini ? 'gemini' : (envStudioUrl ? 'aistudio' : (envMetaUrl ? 'metaai' : 'gemini')));
    const timeoutRaw = Number(this.env.AISTUDIO_TIMEOUT_SECONDS || 180);
    const aiStudioTimeoutSeconds = Number.isFinite(timeoutRaw)
      ? Math.max(30, Math.min(600, Math.round(timeoutRaw)))
      : 180;
    const metaTimeoutRaw = Number(this.env.METAAI_TIMEOUT_SECONDS || 150);
    const metaAiTimeoutSeconds = Number.isFinite(metaTimeoutRaw)
      ? Math.max(30, Math.min(600, Math.round(metaTimeoutRaw)))
      : 150;

    return {
      globalEnabled: false,
      alwaysReplyAll: ['1', 'true', 'yes'].includes(String(this.env.AI_ALWAYS_REPLY || 'false').trim().toLowerCase()),
      groupReplyEnabled: !['0', 'false', 'no'].includes(String(this.env.AI_GROUP_REPLY ?? 'true').trim().toLowerCase()),
      forwardIncomingVoice: !['0', 'false', 'no'].includes(String(this.env.AI_FORWARD_VOICE ?? 'true').trim().toLowerCase()),
      forwardIncomingMedia: !['0', 'false', 'no'].includes(String(this.env.AI_FORWARD_MEDIA ?? 'true').trim().toLowerCase()),
      aiProvider: envProvider,
      geminiApiKey: String(this.env.GEMINI_API_KEY || '').trim(),
      geminiKeyFromUi: false,
      geminiKeyCleared: false,
      aiModel: sanitizeGeminiModel(this.env.AI_MODEL, DEFAULT_CHAT_MODEL),
      thinkingLevel: normalizeThinkingLevel(this.env.AI_THINKING_LEVEL, 'default'),
      googleSearch: ['1', 'true', 'yes'].includes(String(this.env.AI_GOOGLE_SEARCH || 'false').trim().toLowerCase()),
      aiStudioUrl: envStudioUrl,
      aiStudioUrlFromUi: false,
      aiStudioUrlCleared: false,
      aiStudioApiKey: envStudioKey,
      aiStudioKeyFromUi: false,
      aiStudioKeyCleared: false,
      aiStudioModel: sanitizeAiStudioModel(this.env.AISTUDIO_MODEL || ''),
      aiStudioIncludeSystemOnFirstTurn: true,
      aiStudioSeedHistoryOnFirstTurn: true,
      aiStudioTimeoutSeconds,
      metaAiUrl: envMetaUrl,
      metaAiUrlFromUi: false,
      metaAiUrlCleared: false,
      metaAiApiKey: envMetaKey,
      metaAiKeyFromUi: false,
      metaAiKeyCleared: false,
      metaAiMode: normalizeMetaAiMode(this.env.METAAI_MODE || 'instant', 'instant'),
      metaAiIncludeSystemOnFirstTurn: true,
      metaAiSeedHistoryOnFirstTurn: true,
      metaAiTimeoutSeconds,
      systemPrompt: String(this.env.AI_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT).trim() || DEFAULT_SYSTEM_PROMPT,
      contextMessages: 20,
      cooldownSeconds: 2,
    };
  }

  normalizeSavedSettings(saved) {
    const base = this.envDefaults();
    if (!saved || typeof saved !== 'object') return base;

    const savedGeminiKey = typeof saved.geminiApiKey === 'string' ? saved.geminiApiKey.trim() : '';
    const geminiKeyCleared = Boolean(saved.geminiKeyCleared);
    // Auto-heal older saves where env GEMINI_API_KEY was accidentally copied into DB
    const geminiKeyFromUi = saved.geminiKeyFromUi !== undefined
      ? Boolean(saved.geminiKeyFromUi)
      : Boolean(savedGeminiKey && savedGeminiKey !== base.geminiApiKey);
    const geminiApiKey = geminiKeyCleared
      ? ''
      : (geminiKeyFromUi && savedGeminiKey ? savedGeminiKey : base.geminiApiKey);

    const savedStudioUrlRaw = typeof saved.aiStudioUrl === 'string' ? saved.aiStudioUrl.trim() : '';
    const savedStudioUrl = normalizeServerUrl(savedStudioUrlRaw);
    const aiStudioUrlCleared = Boolean(saved.aiStudioUrlCleared);
    const aiStudioUrlFromUi = saved.aiStudioUrlFromUi !== undefined
      ? Boolean(saved.aiStudioUrlFromUi)
      : Boolean(savedStudioUrl && savedStudioUrl !== base.aiStudioUrl);
    const aiStudioUrl = aiStudioUrlCleared
      ? ''
      : (aiStudioUrlFromUi && savedStudioUrl ? savedStudioUrl : base.aiStudioUrl);

    const savedStudioKey = typeof saved.aiStudioApiKey === 'string' ? saved.aiStudioApiKey.trim() : '';
    const aiStudioKeyCleared = Boolean(saved.aiStudioKeyCleared);
    const aiStudioKeyFromUi = saved.aiStudioKeyFromUi !== undefined
      ? Boolean(saved.aiStudioKeyFromUi)
      : Boolean(savedStudioKey && savedStudioKey !== base.aiStudioApiKey);
    const aiStudioApiKey = aiStudioKeyCleared
      ? ''
      : (aiStudioKeyFromUi && savedStudioKey ? savedStudioKey : base.aiStudioApiKey);

    const hasExplicitStudioModel = Object.prototype.hasOwnProperty.call(saved, 'aiStudioModel');
    const aiStudioModel = hasExplicitStudioModel
      ? sanitizeAiStudioModel(saved.aiStudioModel || '')
      : base.aiStudioModel;

    const timeoutNum = Number(saved.aiStudioTimeoutSeconds);
    const aiStudioTimeoutSeconds = Number.isFinite(timeoutNum) && timeoutNum > 0
      ? Math.max(30, Math.min(600, Math.round(timeoutNum)))
      : base.aiStudioTimeoutSeconds;

    const savedMetaUrlRaw = typeof saved.metaAiUrl === 'string' ? saved.metaAiUrl.trim() : '';
    const savedMetaUrl = normalizeServerUrl(savedMetaUrlRaw);
    const metaAiUrlCleared = Boolean(saved.metaAiUrlCleared);
    const metaAiUrlFromUi = saved.metaAiUrlFromUi !== undefined
      ? Boolean(saved.metaAiUrlFromUi)
      : Boolean(savedMetaUrl && savedMetaUrl !== base.metaAiUrl);
    const metaAiUrl = metaAiUrlCleared
      ? ''
      : (metaAiUrlFromUi && savedMetaUrl ? savedMetaUrl : base.metaAiUrl);

    const savedMetaKey = typeof saved.metaAiApiKey === 'string' ? saved.metaAiApiKey.trim() : '';
    const metaAiKeyCleared = Boolean(saved.metaAiKeyCleared);
    const metaAiKeyFromUi = saved.metaAiKeyFromUi !== undefined
      ? Boolean(saved.metaAiKeyFromUi)
      : Boolean(savedMetaKey && savedMetaKey !== base.metaAiApiKey);
    const metaAiApiKey = metaAiKeyCleared
      ? ''
      : (metaAiKeyFromUi && savedMetaKey ? savedMetaKey : base.metaAiApiKey);

    const metaTimeoutNum = Number(saved.metaAiTimeoutSeconds);
    const metaAiTimeoutSeconds = Number.isFinite(metaTimeoutNum) && metaTimeoutNum > 0
      ? Math.max(30, Math.min(600, Math.round(metaTimeoutNum)))
      : base.metaAiTimeoutSeconds;

    return {
      globalEnabled: Boolean(saved.globalEnabled),
      alwaysReplyAll: typeof saved.alwaysReplyAll === 'boolean' ? saved.alwaysReplyAll : base.alwaysReplyAll,
      groupReplyEnabled: typeof saved.groupReplyEnabled === 'boolean' ? saved.groupReplyEnabled : base.groupReplyEnabled,
      forwardIncomingVoice: typeof saved.forwardIncomingVoice === 'boolean' ? saved.forwardIncomingVoice : base.forwardIncomingVoice,
      forwardIncomingMedia: typeof saved.forwardIncomingMedia === 'boolean' ? saved.forwardIncomingMedia : base.forwardIncomingMedia,
      aiProvider: normalizeProvider(saved.aiProvider, base.aiProvider),
      geminiApiKey,
      geminiKeyFromUi: geminiKeyFromUi && Boolean(geminiApiKey),
      geminiKeyCleared,
      aiModel: sanitizeGeminiModel(saved.aiModel, base.aiModel),
      thinkingLevel: normalizeThinkingLevel(saved.thinkingLevel, base.thinkingLevel),
      googleSearch: typeof saved.googleSearch === 'boolean' ? saved.googleSearch : base.googleSearch,
      aiStudioUrl,
      aiStudioUrlFromUi: aiStudioUrlFromUi && Boolean(aiStudioUrl),
      aiStudioUrlCleared,
      aiStudioApiKey,
      aiStudioKeyFromUi: aiStudioKeyFromUi && Boolean(aiStudioApiKey),
      aiStudioKeyCleared,
      aiStudioModel,
      aiStudioIncludeSystemOnFirstTurn: typeof saved.aiStudioIncludeSystemOnFirstTurn === 'boolean'
        ? saved.aiStudioIncludeSystemOnFirstTurn
        : base.aiStudioIncludeSystemOnFirstTurn,
      aiStudioSeedHistoryOnFirstTurn: typeof saved.aiStudioSeedHistoryOnFirstTurn === 'boolean'
        ? saved.aiStudioSeedHistoryOnFirstTurn
        : base.aiStudioSeedHistoryOnFirstTurn,
      aiStudioTimeoutSeconds,
      metaAiUrl,
      metaAiUrlFromUi: metaAiUrlFromUi && Boolean(metaAiUrl),
      metaAiUrlCleared,
      metaAiApiKey,
      metaAiKeyFromUi: metaAiKeyFromUi && Boolean(metaAiApiKey),
      metaAiKeyCleared,
      metaAiMode: normalizeMetaAiMode(saved.metaAiMode, base.metaAiMode),
      metaAiIncludeSystemOnFirstTurn: typeof saved.metaAiIncludeSystemOnFirstTurn === 'boolean'
        ? saved.metaAiIncludeSystemOnFirstTurn
        : base.metaAiIncludeSystemOnFirstTurn,
      metaAiSeedHistoryOnFirstTurn: typeof saved.metaAiSeedHistoryOnFirstTurn === 'boolean'
        ? saved.metaAiSeedHistoryOnFirstTurn
        : base.metaAiSeedHistoryOnFirstTurn,
      metaAiTimeoutSeconds,
      systemPrompt: typeof saved.systemPrompt === 'string' && saved.systemPrompt.trim()
        ? saved.systemPrompt.trim()
        : base.systemPrompt,
      contextMessages: normalizeContextMessages(saved.contextMessages, base.contextMessages),
      cooldownSeconds: Math.max(1, Math.min(60, Number(saved.cooldownSeconds) || base.cooldownSeconds)),
    };
  }

  toPersistableSettings(settings = this.settings) {
    // Only persist secrets/URLs when explicitly entered via UI so env Config Var rotations stay live.
    return {
      globalEnabled: Boolean(settings.globalEnabled),
      alwaysReplyAll: Boolean(settings.alwaysReplyAll),
      groupReplyEnabled: Boolean(settings.groupReplyEnabled),
      forwardIncomingVoice: Boolean(settings.forwardIncomingVoice),
      forwardIncomingMedia: Boolean(settings.forwardIncomingMedia),
      aiProvider: normalizeProvider(settings.aiProvider, 'gemini'),
      geminiApiKey: settings.geminiKeyFromUi ? settings.geminiApiKey : '',
      geminiKeyFromUi: Boolean(settings.geminiKeyFromUi && settings.geminiApiKey),
      geminiKeyCleared: Boolean(settings.geminiKeyCleared),
      aiModel: settings.aiModel,
      thinkingLevel: settings.thinkingLevel,
      googleSearch: Boolean(settings.googleSearch),
      aiStudioUrl: settings.aiStudioUrlFromUi ? settings.aiStudioUrl : '',
      aiStudioUrlFromUi: Boolean(settings.aiStudioUrlFromUi && settings.aiStudioUrl),
      aiStudioUrlCleared: Boolean(settings.aiStudioUrlCleared),
      aiStudioApiKey: settings.aiStudioKeyFromUi ? settings.aiStudioApiKey : '',
      aiStudioKeyFromUi: Boolean(settings.aiStudioKeyFromUi && settings.aiStudioApiKey),
      aiStudioKeyCleared: Boolean(settings.aiStudioKeyCleared),
      aiStudioModel: settings.aiStudioModel || '',
      aiStudioIncludeSystemOnFirstTurn: Boolean(settings.aiStudioIncludeSystemOnFirstTurn),
      aiStudioSeedHistoryOnFirstTurn: Boolean(settings.aiStudioSeedHistoryOnFirstTurn),
      aiStudioTimeoutSeconds: settings.aiStudioTimeoutSeconds,
      metaAiUrl: settings.metaAiUrlFromUi ? settings.metaAiUrl : '',
      metaAiUrlFromUi: Boolean(settings.metaAiUrlFromUi && settings.metaAiUrl),
      metaAiUrlCleared: Boolean(settings.metaAiUrlCleared),
      metaAiApiKey: settings.metaAiKeyFromUi ? settings.metaAiApiKey : '',
      metaAiKeyFromUi: Boolean(settings.metaAiKeyFromUi && settings.metaAiApiKey),
      metaAiKeyCleared: Boolean(settings.metaAiKeyCleared),
      metaAiMode: normalizeMetaAiMode(settings.metaAiMode, 'instant'),
      metaAiIncludeSystemOnFirstTurn: Boolean(settings.metaAiIncludeSystemOnFirstTurn),
      metaAiSeedHistoryOnFirstTurn: Boolean(settings.metaAiSeedHistoryOnFirstTurn),
      metaAiTimeoutSeconds: settings.metaAiTimeoutSeconds,
      systemPrompt: settings.systemPrompt,
      contextMessages: settings.contextMessages,
      cooldownSeconds: settings.cooldownSeconds,
    };
  }

  loadSettings() {
    if (!fs.existsSync(this.settingsPath)) return this.envDefaults();
    try {
      const saved = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
      return this.normalizeSavedSettings(saved);
    } catch {
      return this.envDefaults();
    }
  }

  async hydrate() {
    if (!this.db) return;
    const saved = await this.db.getKv('ai_settings');
    this.settings = this.normalizeSavedSettings(saved);
    if (saved && typeof saved === 'object') {
      try {
        safeWriteJson(this.settingsPath, this.toPersistableSettings(this.settings));
      } catch {
        // ignore local mirror error
      }
    }
  }

  hasActiveProviderConfig(settings = this.settings) {
    if (settings.aiProvider === 'aistudio') {
      return Boolean(normalizeServerUrl(settings.aiStudioUrl));
    }
    if (settings.aiProvider === 'metaai') {
      return Boolean(normalizeServerUrl(settings.metaAiUrl));
    }
    return Boolean(settings.geminiApiKey);
  }

  getPublicSettings() {
    const s = this.settings;
    return {
      globalEnabled: Boolean(s.globalEnabled),
      alwaysReplyAll: Boolean(s.alwaysReplyAll),
      groupReplyEnabled: Boolean(s.groupReplyEnabled),
      forwardIncomingVoice: Boolean(s.forwardIncomingVoice),
      forwardIncomingMedia: Boolean(s.forwardIncomingMedia),
      aiProvider: s.aiProvider,
      hasGeminiKey: Boolean(s.geminiApiKey),
      geminiKeyHint: maskSecret(s.geminiApiKey),
      geminiKeySource: s.geminiKeyCleared ? 'cleared' : (s.geminiKeyFromUi ? 'ui' : (s.geminiApiKey ? 'env' : 'none')),
      aiModel: s.aiModel,
      aiModelPresets: DEFAULT_CHAT_MODELS,
      thinkingLevel: s.thinkingLevel,
      googleSearch: Boolean(s.googleSearch),
      aiStudioUrl: s.aiStudioUrl || '',
      aiStudioUrlSource: s.aiStudioUrlCleared ? 'cleared' : (s.aiStudioUrlFromUi ? 'ui' : (s.aiStudioUrl ? 'env' : 'none')),
      hasAiStudioKey: Boolean(s.aiStudioApiKey),
      aiStudioKeyHint: maskSecret(s.aiStudioApiKey),
      aiStudioKeySource: s.aiStudioKeyCleared ? 'cleared' : (s.aiStudioKeyFromUi ? 'ui' : (s.aiStudioApiKey ? 'env' : 'none')),
      aiStudioModel: s.aiStudioModel || '',
      aiStudioModelPresets: DEFAULT_AISTUDIO_MODELS,
      aiStudioIncludeSystemOnFirstTurn: Boolean(s.aiStudioIncludeSystemOnFirstTurn),
      aiStudioSeedHistoryOnFirstTurn: Boolean(s.aiStudioSeedHistoryOnFirstTurn),
      aiStudioTimeoutSeconds: s.aiStudioTimeoutSeconds,
      metaAiUrl: s.metaAiUrl || '',
      metaAiUrlSource: s.metaAiUrlCleared ? 'cleared' : (s.metaAiUrlFromUi ? 'ui' : (s.metaAiUrl ? 'env' : 'none')),
      hasMetaAiKey: Boolean(s.metaAiApiKey),
      metaAiKeyHint: maskSecret(s.metaAiApiKey),
      metaAiKeySource: s.metaAiKeyCleared ? 'cleared' : (s.metaAiKeyFromUi ? 'ui' : (s.metaAiApiKey ? 'env' : 'none')),
      metaAiMode: s.metaAiMode || 'instant',
      metaAiModePresets: DEFAULT_METAAI_MODES,
      metaAiIncludeSystemOnFirstTurn: Boolean(s.metaAiIncludeSystemOnFirstTurn),
      metaAiSeedHistoryOnFirstTurn: Boolean(s.metaAiSeedHistoryOnFirstTurn),
      metaAiTimeoutSeconds: s.metaAiTimeoutSeconds,
      hasActiveProviderConfig: this.hasActiveProviderConfig(s),
      systemPrompt: s.systemPrompt,
      contextMessages: s.contextMessages,
      cooldownSeconds: s.cooldownSeconds,
      lastError: this.lastError,
      activity: this.activity.slice(0, 12),
    };
  }

  isRecordMediaForwardEnabled(type) {
    if (VOICE_MEDIA_TYPES.has(type)) return Boolean(this.settings.forwardIncomingVoice);
    if (GENERAL_MEDIA_TYPES.has(type)) return Boolean(this.settings.forwardIncomingMedia);
    return false;
  }

  updateSettings(patch = {}) {
    const base = this.envDefaults();
    const next = { ...this.settings };
    if (typeof patch.globalEnabled === 'boolean') next.globalEnabled = patch.globalEnabled;
    if (typeof patch.alwaysReplyAll === 'boolean') next.alwaysReplyAll = patch.alwaysReplyAll;
    if (typeof patch.groupReplyEnabled === 'boolean') next.groupReplyEnabled = patch.groupReplyEnabled;
    if (typeof patch.forwardIncomingVoice === 'boolean') next.forwardIncomingVoice = patch.forwardIncomingVoice;
    if (typeof patch.forwardIncomingMedia === 'boolean') next.forwardIncomingMedia = patch.forwardIncomingMedia;
    if (typeof patch.aiProvider === 'string') {
      next.aiProvider = normalizeProvider(patch.aiProvider, next.aiProvider);
    }

    // Gemini settings
    if (patch.clearGeminiKey === true) {
      next.geminiApiKey = '';
      next.geminiKeyFromUi = false;
      next.geminiKeyCleared = true;
    } else if (typeof patch.geminiApiKey === 'string' && patch.geminiApiKey.trim()) {
      next.geminiApiKey = patch.geminiApiKey.trim().slice(0, 512);
      next.geminiKeyFromUi = true;
      next.geminiKeyCleared = false;
    }

    if (typeof patch.aiModel === 'string' && patch.aiModel.trim()) {
      const m = sanitizeGeminiModel(patch.aiModel, '');
      if (m) next.aiModel = m;
    }
    if (typeof patch.thinkingLevel === 'string') {
      next.thinkingLevel = normalizeThinkingLevel(patch.thinkingLevel, next.thinkingLevel);
    }
    if (typeof patch.googleSearch === 'boolean') {
      next.googleSearch = patch.googleSearch;
    }

    // Custom AI Studio API server settings
    if (patch.clearAiStudioUrl === true) {
      next.aiStudioUrl = '';
      next.aiStudioUrlFromUi = false;
      next.aiStudioUrlCleared = true;
    } else if (typeof patch.aiStudioUrl === 'string') {
      const rawUrl = patch.aiStudioUrl.trim();
      if (!rawUrl) {
        if (next.aiStudioUrlFromUi) {
          next.aiStudioUrl = base.aiStudioUrl;
          next.aiStudioUrlFromUi = false;
          next.aiStudioUrlCleared = false;
        }
      } else {
        const normalizedUrl = normalizeServerUrl(rawUrl);
        if (!normalizedUrl) {
          throw new Error('AI Studio Server URL must be a valid http:// or https:// URL without embedded credentials.');
        }
        next.aiStudioUrl = normalizedUrl;
        next.aiStudioUrlFromUi = true;
        next.aiStudioUrlCleared = false;
      }
    }

    if (patch.clearAiStudioKey === true) {
      next.aiStudioApiKey = '';
      next.aiStudioKeyFromUi = false;
      next.aiStudioKeyCleared = true;
    } else if (typeof patch.aiStudioApiKey === 'string' && patch.aiStudioApiKey.trim()) {
      next.aiStudioApiKey = patch.aiStudioApiKey.trim().slice(0, 512);
      next.aiStudioKeyFromUi = true;
      next.aiStudioKeyCleared = false;
    }

    if (typeof patch.aiStudioModel === 'string') {
      const trimmed = patch.aiStudioModel.trim();
      if (!trimmed) {
        next.aiStudioModel = '';
      } else {
        const m = sanitizeAiStudioModel(trimmed);
        if (!m) {
          throw new Error('Invalid AI Studio model ID.');
        }
        next.aiStudioModel = m;
      }
    }
    if (typeof patch.aiStudioIncludeSystemOnFirstTurn === 'boolean') {
      next.aiStudioIncludeSystemOnFirstTurn = patch.aiStudioIncludeSystemOnFirstTurn;
    }
    if (typeof patch.aiStudioSeedHistoryOnFirstTurn === 'boolean') {
      next.aiStudioSeedHistoryOnFirstTurn = patch.aiStudioSeedHistoryOnFirstTurn;
    }
    if (patch.aiStudioTimeoutSeconds !== undefined) {
      const t = Number(patch.aiStudioTimeoutSeconds);
      next.aiStudioTimeoutSeconds = Number.isFinite(t)
        ? Math.max(30, Math.min(600, Math.round(t)))
        : next.aiStudioTimeoutSeconds;
    }

    // Meta AI API server settings
    if (patch.clearMetaAiUrl === true) {
      next.metaAiUrl = '';
      next.metaAiUrlFromUi = false;
      next.metaAiUrlCleared = true;
    } else if (typeof patch.metaAiUrl === 'string') {
      const rawUrl = patch.metaAiUrl.trim();
      if (!rawUrl) {
        if (next.metaAiUrlFromUi) {
          next.metaAiUrl = base.metaAiUrl;
          next.metaAiUrlFromUi = false;
          next.metaAiUrlCleared = false;
        }
      } else {
        const normalizedUrl = normalizeServerUrl(rawUrl);
        if (!normalizedUrl) {
          throw new Error('Meta AI Server URL must be a valid http:// or https:// URL without embedded credentials.');
        }
        next.metaAiUrl = normalizedUrl;
        next.metaAiUrlFromUi = true;
        next.metaAiUrlCleared = false;
      }
    }

    if (patch.clearMetaAiKey === true) {
      next.metaAiApiKey = '';
      next.metaAiKeyFromUi = false;
      next.metaAiKeyCleared = true;
    } else if (typeof patch.metaAiApiKey === 'string' && patch.metaAiApiKey.trim()) {
      next.metaAiApiKey = patch.metaAiApiKey.trim().slice(0, 512);
      next.metaAiKeyFromUi = true;
      next.metaAiKeyCleared = false;
    }

    if (typeof patch.metaAiMode === 'string') {
      next.metaAiMode = normalizeMetaAiMode(patch.metaAiMode, next.metaAiMode);
    }
    if (typeof patch.metaAiIncludeSystemOnFirstTurn === 'boolean') {
      next.metaAiIncludeSystemOnFirstTurn = patch.metaAiIncludeSystemOnFirstTurn;
    }
    if (typeof patch.metaAiSeedHistoryOnFirstTurn === 'boolean') {
      next.metaAiSeedHistoryOnFirstTurn = patch.metaAiSeedHistoryOnFirstTurn;
    }
    if (patch.metaAiTimeoutSeconds !== undefined) {
      const t = Number(patch.metaAiTimeoutSeconds);
      next.metaAiTimeoutSeconds = Number.isFinite(t)
        ? Math.max(30, Math.min(600, Math.round(t)))
        : next.metaAiTimeoutSeconds;
    }

    // Shared settings
    if (typeof patch.systemPrompt === 'string') {
      const sp = patch.systemPrompt.trim();
      next.systemPrompt = sp || DEFAULT_SYSTEM_PROMPT;
    }
    if (patch.contextMessages !== undefined) {
      next.contextMessages = normalizeContextMessages(patch.contextMessages, 20);
    }
    if (patch.cooldownSeconds !== undefined) {
      next.cooldownSeconds = Math.max(1, Math.min(60, Math.round(Number(patch.cooldownSeconds) || 2)));
    }

    this.settings = next;
    if (
      patch.aiProvider ||
      patch.geminiApiKey ||
      patch.aiModel ||
      patch.thinkingLevel ||
      typeof patch.googleSearch === 'boolean' ||
      patch.aiStudioUrl !== undefined ||
      patch.aiStudioApiKey ||
      patch.aiStudioModel !== undefined ||
      patch.metaAiUrl !== undefined ||
      patch.metaAiApiKey ||
      patch.metaAiMode !== undefined
    ) {
      this.lastError = null;
    }

    const persisted = this.toPersistableSettings(next);
    safeWriteJson(this.settingsPath, persisted);
    if (this.db) {
      return this.db.setKv('ai_settings', persisted).then(() => this.getPublicSettings());
    }
    return this.getPublicSettings();
  }

  checkAutoReplyEligibility(jid, msgId, { ignoreInFlight = false, ignoreCooldown = false } = {}) {
    if (!this.settings.globalEnabled) return { ok: false, reason: 'Master Switch is OFF in AI Settings.' };
    if (this.settings.aiProvider === 'aistudio') {
      if (!normalizeServerUrl(this.settings.aiStudioUrl)) {
        return { ok: false, reason: 'AI Studio API Server URL is not configured in AI Settings.' };
      }
    } else if (this.settings.aiProvider === 'metaai') {
      if (!normalizeServerUrl(this.settings.metaAiUrl)) {
        return { ok: false, reason: 'Meta AI API Server URL is not configured in AI Settings.' };
      }
    } else if (!this.settings.geminiApiKey) {
      return { ok: false, reason: 'No Gemini API key is configured in AI Settings.' };
    }
    if (!jid || !msgId) return { ok: false, reason: 'Missing chat JID or message id.' };
    if (!ignoreInFlight && this.inFlightChats.has(jid)) {
      return { ok: false, reason: 'Another reply is already in progress for this chat.' };
    }

    const now = Date.now();
    for (const [id, ts] of this.repliedMsgIds) {
      if (now - ts > 60 * 60 * 1000) this.repliedMsgIds.delete(id);
    }
    if (this.repliedMsgIds.has(msgId)) return { ok: false, reason: 'Duplicate message already handled.' };

    this.recentReplyTimes = this.recentReplyTimes.filter((t) => now - t < 60 * 1000);
    if (this.recentReplyTimes.length >= MAX_REPLIES_PER_MINUTE) {
      return { ok: false, reason: `Rate limit reached (${MAX_REPLIES_PER_MINUTE} replies/min).` };
    }

    if (!ignoreCooldown) {
      const last = this.lastReplyByChat.get(jid) || 0;
      const waitMs = this.settings.cooldownSeconds * 1000 - (now - last);
      if (waitMs > 0) {
        return { ok: false, reason: `Cooldown active (${this.settings.cooldownSeconds}s).`, waitMs };
      }
    }

    return { ok: true, reason: null, waitMs: 0 };
  }

  canAutoReply(jid, msgId) {
    return this.checkAutoReplyEligibility(jid, msgId).ok;
  }

  enqueueAiStudioTask(fn) {
    const run = this.aiStudioQueue.catch(() => {}).then(fn);
    this.aiStudioQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  enqueueMetaAiTask(fn) {
    const run = this.metaAiQueue.catch(() => {}).then(fn);
    this.metaAiQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async callGenerateContent({ apiKey, model, contents, systemPrompt, thinkingLevel, googleSearch, maxOutputTokens, timeoutMs }) {
    const cleanModel = sanitizeGeminiModel(model, DEFAULT_CHAT_MODEL);
    const level = normalizeThinkingLevel(thinkingLevel, 'default');
    const tokens = maxOutputTokens || (level === 'HIGH' ? 4096 : (level === 'MEDIUM' ? 2048 : 1536));
    const timeout = timeoutMs || (level === 'HIGH' ? 55000 : 35000);

    const buildBody = (inlineSystem) => {
      const bodyContents = inlineSystem
        ? contents.map((c, i) => (i === 0 && systemPrompt
          ? {
              role: c.role,
              parts: [
                { text: `Instructions:\n${systemPrompt}\n\nMessage:\n${c.parts?.[0]?.text || ''}` },
                ...(Array.isArray(c.parts) ? c.parts.slice(1) : []),
              ],
            }
          : c))
        : contents;
      const generationConfig = { maxOutputTokens: tokens };
      if (level !== 'default') {
        generationConfig.thinkingConfig = { thinkingLevel: level };
      }
      const payload = { contents: bodyContents, generationConfig };
      if (!inlineSystem && systemPrompt) {
        payload.systemInstruction = { parts: [{ text: systemPrompt }] };
      }
      if (googleSearch) {
        payload.tools = [{ googleSearch: {} }];
      }
      return payload;
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
    const sendOnce = async (inlineSystem) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const resp = await fetch(url, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(buildBody(inlineSystem)),
        });
        const data = await resp.json().catch(() => ({}));
        return { resp, data };
      } catch (err) {
        if (err?.name === 'AbortError') {
          const tErr = new Error(`Gemini API timed out after ${Math.round(timeout / 1000)}s.`);
          tErr.statusCode = 504;
          throw tErr;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    };

    let { resp, data } = await sendOnce(false);
    if (!resp.ok && resp.status === 400 && /developer instruction|system instruction/i.test(String(data?.error?.message || ''))) {
      ({ resp, data } = await sendOnce(true));
    }
    if (!resp.ok) {
      const rawMsg = data?.error?.message || `Gemini API returned HTTP ${resp.status}`;
      const err = new Error(`HTTP ${resp.status}: ${rawMsg}`);
      err.statusCode = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
      throw err;
    }

    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const text = parts
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim();
    const finishReason = candidate?.finishReason || data?.promptFeedback?.blockReason || null;
    return { text: text ? text.slice(0, 3500) : null, finishReason, model: cleanModel };
  }

  async generateChatReply(historyMessages, { aiContext = null, currentRecord = null, attachments = [] } = {}) {
    const apiKey = this.settings.geminiApiKey;
    if (!apiKey) {
      const err = new Error('Google Gemini API key is not configured.');
      err.statusCode = 400;
      throw err;
    }

    const contents = buildGeminiContents(historyMessages, {
      aiContext,
      maxMessages: this.settings.contextMessages,
      currentRecord,
    });

    const inlineParts = [];
    for (const att of (attachments || []).slice(0, MAX_AI_ATTACHMENTS_PER_TURN)) {
      if (!att?.buffer || !att.buffer.length || att.buffer.length > MAX_GEMINI_INLINE_MEDIA_BYTES) continue;
      const cleanMime = String(att.mimetype || '').split(';')[0].trim().toLowerCase();
      if (!isGeminiInlineMimeSupported(cleanMime)) continue;
      inlineParts.push({
        inlineData: {
          mimeType: cleanMime,
          data: att.buffer.toString('base64'),
        },
      });
    }

    if (inlineParts.length) {
      const fallbackText = defaultPromptForAttachments(attachments);
      if (!contents.length || contents[contents.length - 1].role !== 'user') {
        contents.push({ role: 'user', parts: [{ text: fallbackText }, ...inlineParts] });
      } else {
        const lastParts = contents[contents.length - 1].parts;
        if (lastParts[0] && typeof lastParts[0].text === 'string' && !(currentRecord?.text && currentRecord.text.trim())) {
          lastParts[0].text = `${lastParts[0].text}\n${fallbackText}`;
        }
        lastParts.push(...inlineParts);
      }
    }

    if (!contents.length) return { text: null, finishReason: 'EMPTY_HISTORY', model: this.settings.aiModel };

    return this.callGenerateContent({
      apiKey,
      model: this.settings.aiModel,
      contents,
      systemPrompt: this.settings.systemPrompt,
      thinkingLevel: this.settings.thinkingLevel,
      googleSearch: this.settings.googleSearch,
      timeoutMs: inlineParts.length ? 65000 : undefined,
    });
  }

  async aiStudioFetchMultipart(url, { apiKey = '', formData, timeoutMs = 60000 } = {}) {
    const headers = { Accept: 'application/json' };
    if (apiKey) headers['X-API-Key'] = apiKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: formData,
        signal: controller.signal,
      });
      const data = await resp.json().catch(() => ({}));
      return { resp, data };
    } catch (err) {
      if (err?.name === 'AbortError') {
        const tErr = new Error(`Media upload request timed out after ${Math.round(timeoutMs / 1000)}s.`);
        tErr.statusCode = 504;
        throw tErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async aiStudioFetchJson(url, { method = 'GET', apiKey = '', body = null, timeoutMs = 15000 } = {}) {
    const headers = { Accept: 'application/json' };
    if (apiKey) headers['X-API-Key'] = apiKey;
    const opts = { method, headers };
    if (body !== null && method !== 'GET' && method !== 'HEAD') {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    opts.signal = controller.signal;

    try {
      const resp = await fetch(url, opts);
      const data = await resp.json().catch(() => ({}));
      return { resp, data };
    } catch (err) {
      if (err?.name === 'AbortError') {
        const tErr = new Error(`AI Studio API request timed out after ${Math.round(timeoutMs / 1000)}s.`);
        tErr.statusCode = 504;
        throw tErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async downloadAiStudioImages(baseUrl, apiKey, jobId, imagesMeta, filePrefix = 'ai-studio') {
    if (!Array.isArray(imagesMeta) || !imagesMeta.length) return [];
    const baseOrigin = new URL(baseUrl).origin;
    const logTag = filePrefix === 'meta-ai' ? 'metaai' : 'aistudio';
    const defaultMime = filePrefix === 'meta-ai' ? 'image/jpeg' : 'image/webp';
    const out = [];
    for (let i = 0; i < Math.min(4, imagesMeta.length); i++) {
      const meta = imagesMeta[i];
      if (!meta || meta.evicted) continue;
      const fallbackPath = `/api/chat/jobs/${encodeURIComponent(jobId)}/image/${i}`;
      let imgUrl;
      try {
        imgUrl = meta.url ? new URL(meta.url, `${baseUrl}/`).href : `${baseUrl}${fallbackPath}`;
        if (new URL(imgUrl).origin !== baseOrigin) {
          imgUrl = `${baseUrl}${fallbackPath}`;
        }
      } catch {
        imgUrl = `${baseUrl}${fallbackPath}`;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25000);
      try {
        const headers = apiKey ? { 'X-API-Key': apiKey } : {};
        const resp = await fetch(imgUrl, { signal: controller.signal, headers });
        if (!resp.ok) continue;
        const lenHeader = Number(resp.headers.get('content-length') || 0);
        if (lenHeader > MAX_IMAGE_BYTES) continue;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (!buf.length || buf.length > MAX_IMAGE_BYTES) continue;
        const mimetype = String(resp.headers.get('content-type') || meta.mime_type || defaultMime).split(';')[0].trim().toLowerCase();
        out.push({
          buffer: buf,
          mimetype: mimetype.startsWith('image/') ? mimetype : 'image/jpeg',
          fileName: `${filePrefix}-${jobId.slice(0, 8)}-${i}.${extFromMime(mimetype)}`,
        });
      } catch (err) {
        console.warn(`[ai:${logTag}] Failed fetching generated image ${i} for job ${jobId}:`, err?.message || err);
      } finally {
        clearTimeout(timer);
      }
    }
    return out;
  }

  async runAiStudioJob({
    baseUrl,
    apiKey = '',
    prompt,
    newChat = false,
    chatUrl = null,
    model = '',
    timeoutSec = 180,
    includeImages = true,
    imageFormat = 'webp',
    filePrefix = 'ai-studio',
    serviceName = 'AI Studio',
    attachments = [],
    mediaEndpoint = '/api/chat/start-media',
    fallbackMediaEndpoint = '/api/chat/upload/start',
  }) {
    const cleanBase = normalizeServerUrl(baseUrl);
    if (!cleanBase) {
      const err = new Error(`${serviceName} Server URL must be a valid http:// or https:// URL.`);
      err.statusCode = 400;
      throw err;
    }

    const cleanModel = sanitizeAiStudioModel(model);
    const validAttachments = (Array.isArray(attachments) ? attachments : [])
      .filter((a) => a && Buffer.isBuffer(a.buffer) && a.buffer.length > 0 && a.buffer.length <= MAX_UPLOAD_MEDIA_BYTES)
      .slice(0, MAX_AI_ATTACHMENTS_PER_TURN);

    const buildMediaForm = () => {
      const form = new FormData();
      form.append('prompt', String(prompt || ''));
      form.append('new_chat', newChat ? 'true' : 'false');
      form.append('include_images', includeImages ? 'true' : 'false');
      form.append('image_format', imageFormat || 'webp');
      if (!newChat && chatUrl) form.append('chat_url', String(chatUrl));
      if (cleanModel) form.append('model', cleanModel);
      for (let i = 0; i < validAttachments.length; i++) {
        const att = validAttachments[i];
        const cleanMime = String(att.mimetype || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
        const safeName = String(att.fileName || `attachment-${i}.bin`).trim() || `attachment-${i}.bin`;
        form.append('files', new Blob([att.buffer], { type: cleanMime }), safeName);
      }
      return form;
    };

    let startRes;
    let usedEndpoint = '/api/chat/start';
    if (validAttachments.length > 0) {
      usedEndpoint = mediaEndpoint || '/api/chat/start-media';
      startRes = await this.aiStudioFetchMultipart(`${cleanBase}${usedEndpoint}`, {
        apiKey,
        formData: buildMediaForm(),
        timeoutMs: 60000,
      });
      if (
        !startRes.resp.ok &&
        (startRes.resp.status === 404 || startRes.resp.status === 405) &&
        fallbackMediaEndpoint &&
        fallbackMediaEndpoint !== usedEndpoint
      ) {
        usedEndpoint = fallbackMediaEndpoint;
        startRes = await this.aiStudioFetchMultipart(`${cleanBase}${usedEndpoint}`, {
          apiKey,
          formData: buildMediaForm(),
          timeoutMs: 60000,
        });
      }
    } else {
      const payload = {
        prompt,
        new_chat: Boolean(newChat),
        include_images: Boolean(includeImages),
        image_format: imageFormat || 'webp',
      };
      if (!newChat && chatUrl) payload.chat_url = chatUrl;
      if (cleanModel) payload.model = cleanModel;

      startRes = await this.aiStudioFetchJson(`${cleanBase}/api/chat/start`, {
        method: 'POST',
        apiKey,
        body: payload,
        timeoutMs: 20000,
      });
    }
    if (!startRes.resp.ok) {
      const detail = startRes.data?.detail || startRes.data?.error || `HTTP ${startRes.resp.status}`;
      const err = new Error(`${serviceName} ${usedEndpoint} failed (HTTP ${startRes.resp.status}): ${detail}`);
      err.statusCode = startRes.resp.status >= 400 && startRes.resp.status < 600 ? startRes.resp.status : 502;
      throw err;
    }
    const jobId = startRes.data?.job_id;
    if (!jobId || typeof jobId !== 'string') {
      const err = new Error(`${serviceName} API did not return a job_id.`);
      err.statusCode = 502;
      throw err;
    }

    const deadline = Date.now() + Math.max(30, Math.min(600, Number(timeoutSec) || 180)) * 1000;
    const pollUrl = `${cleanBase}/api/chat/jobs/${encodeURIComponent(jobId)}?exclude_base64=true`;
    let polls = 0;
    let consecutiveErrors = 0;

    while (Date.now() < deadline) {
      const delayMs = polls < 5 ? 1000 : (polls < 15 ? 1500 : 2000);
      await sleep(delayMs);
      polls += 1;

      let pollRes;
      try {
        pollRes = await this.aiStudioFetchJson(pollUrl, {
          method: 'GET',
          apiKey,
          timeoutMs: 20000,
        });
        consecutiveErrors = 0;
      } catch (err) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) throw err;
        continue;
      }

      if (!pollRes.resp.ok) {
        const detail = pollRes.data?.detail || pollRes.data?.error || `HTTP ${pollRes.resp.status}`;
        if (pollRes.resp.status >= 500 && consecutiveErrors < 2) {
          consecutiveErrors += 1;
          continue;
        }
        const err = new Error(`${serviceName} job poll failed (HTTP ${pollRes.resp.status}): ${detail}`);
        err.statusCode = pollRes.resp.status >= 400 && pollRes.resp.status < 600 ? pollRes.resp.status : 502;
        throw err;
      }

      const job = pollRes.data || {};
      if (job.status === 'done') {
        const result = job.result || {};
        const conversationId = extractConversationId(result.conversation_id, result.url);
        const rawText = typeof result.text === 'string' ? result.text.trim() : '';
        const images = includeImages && Array.isArray(result.images) && result.images.length
          ? await this.downloadAiStudioImages(cleanBase, apiKey, jobId, result.images, filePrefix)
          : [];
        return {
          text: rawText ? rawText.slice(0, 3500) : null,
          images,
          conversationId,
          url: result.url || null,
          model: result.model || cleanModel || 'active',
          jobId,
          imageCount: Number(result.image_count || images.length || 0),
          newChat: Boolean(newChat),
        };
      }
      if (job.status === 'error') {
        const err = new Error(job.error || `${serviceName} API reported a generation error.`);
        err.statusCode = Number(job.error_code) || 502;
        throw err;
      }
    }

    // Best-effort cancel on timeout so the remote single Chrome worker does not stay stuck
    await this.aiStudioFetchJson(`${cleanBase}/api/chat/cancel`, {
      method: 'POST',
      apiKey,
      timeoutMs: 5000,
    }).catch(() => {});

    const tErr = new Error(`${serviceName} API job timed out after ${Math.round(timeoutSec)}s.`);
    tErr.statusCode = 504;
    throw tErr;
  }

  clearChatContextRuntime(jid) {
    if (!jid) return;
    this.pendingByChat.delete(jid);
    if (this.lastCustomActiveJid === jid) {
      this.lastCustomActiveJid = null;
    }
    if (this.lastMetaAiActiveJid === jid) {
      this.lastMetaAiActiveJid = null;
    }
  }

  async generateAiStudioReply({
    jid,
    historyMessages,
    currentRecord,
    excludeIds = null,
    extraUserText = '',
    attachments = [],
    aiContext = null,
    getChatContext = null,
    updateChatContext = null,
  }) {
    const baseUrl = normalizeServerUrl(this.settings.aiStudioUrl);
    if (!baseUrl) {
      const err = new Error('AI Studio API Server URL is not configured.');
      err.statusCode = 400;
      throw err;
    }
    const apiKey = this.settings.aiStudioApiKey || '';
    const configuredModel = sanitizeAiStudioModel(this.settings.aiStudioModel || '');

    return this.enqueueAiStudioTask(async () => {
      const liveContext = typeof getChatContext === 'function' ? getChatContext(jid) : aiContext;
      const startResetAtMs = Number(liveContext?.resetAtMs) || 0;
      const studioState = liveContext?.aiStudio || {};
      const savedCid = extractConversationId(studioState.conversationId, null);
      const hasServerTurn = Boolean(studioState.hasServerTurn || savedCid);
      const prevModel = studioState.model || null;

      let newChat = false;
      let chatUrl = null;
      let sendModel = '';
      let recoveredFromUnsavedSwitch = false;

      if (!hasServerTurn && !savedCid) {
        // Turn 1 of a brand-new conversation for this contact
        newChat = true;
        sendModel = configuredModel;
      } else if (savedCid) {
        // Saved conversation_id: continue cleanly and switch model in-place only if changed
        newChat = false;
        chatUrl = savedCid;
        if (configuredModel && !modelsMatch(configuredModel, prevModel)) {
          sendModel = configuredModel;
        }
      } else if (this.lastCustomActiveJid === jid) {
        // Golden Rule #2: Turn 1 returned conversation_id: null, browser is still on this chat
        newChat = false;
        chatUrl = null;
        if (configuredModel && !modelsMatch(configuredModel, prevModel)) {
          sendModel = configuredModel;
        }
      } else {
        // Single Chrome tab moved to another contact before AI Studio saved an ID;
        // start a fresh seeded thread rather than leaking another contact's context.
        newChat = true;
        sendModel = configuredModel;
        recoveredFromUnsavedSwitch = true;
      }

      const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
      const baseUserText = (extraUserText || formatMessageTextForContext(currentRecord, { includeGroupSender: isGroupJid(jid) }) || '').trim();
      const effectiveExtraUserText = hasAttachments && !(currentRecord?.text && currentRecord.text.trim()) && !extraUserText
        ? (baseUserText ? `${baseUserText}\n${defaultPromptForAttachments(attachments)}` : defaultPromptForAttachments(attachments))
        : extraUserText;

      const prompt = newChat
        ? buildAiStudioFirstTurnPrompt({
            systemPrompt: this.settings.systemPrompt,
            includeSystem: this.settings.aiStudioIncludeSystemOnFirstTurn,
            historyMessages,
            seedHistory: this.settings.aiStudioSeedHistoryOnFirstTurn,
            aiContext: liveContext,
            maxMessages: this.settings.contextMessages,
            currentRecord,
            excludeIds,
            extraUserText: effectiveExtraUserText,
          })
        : (effectiveExtraUserText || baseUserText || (hasAttachments ? defaultPromptForAttachments(attachments) : '')).trim();

      if (!prompt && !hasAttachments) {
        return { text: null, images: [], conversationId: savedCid, model: prevModel || configuredModel || 'active', newChat };
      }

      try {
        const res = await this.runAiStudioJob({
          baseUrl,
          apiKey,
          prompt,
          newChat,
          chatUrl,
          model: sendModel,
          timeoutSec: this.settings.aiStudioTimeoutSeconds,
          includeImages: true,
          attachments,
          mediaEndpoint: '/api/chat/upload/start',
          fallbackMediaEndpoint: '/api/chat/start-media',
        });

        const nextCid = res.conversationId || (newChat ? null : savedCid) || null;
        const postContext = typeof getChatContext === 'function' ? getChatContext(jid) : liveContext;
        const wasResetMidFlight = (Number(postContext?.resetAtMs) || 0) !== startResetAtMs;
        if (!wasResetMidFlight) {
          this.lastCustomActiveJid = jid;
          if (typeof updateChatContext === 'function') {
            updateChatContext(jid, {
              clearConversation: false,
              conversationId: nextCid,
              hasServerTurn: true,
              model: res.model || sendModel || prevModel || configuredModel || null,
              incrementTurns: true,
              lastError: null,
            });
          }
        }
        return {
          ...res,
          conversationId: wasResetMidFlight ? null : nextCid,
          recoveredFromUnsavedSwitch,
        };
      } catch (err) {
        const postContext = typeof getChatContext === 'function' ? getChatContext(jid) : liveContext;
        const wasResetMidFlight = (Number(postContext?.resetAtMs) || 0) !== startResetAtMs;
        // Keep saved conversationId intact on errors (e.g., in-place model switch failure)
        if (!wasResetMidFlight && typeof updateChatContext === 'function') {
          updateChatContext(jid, { lastError: err?.message || String(err) });
        }
        throw err;
      }
    });
  }

  async generateMetaAiReply({
    jid,
    historyMessages,
    currentRecord,
    excludeIds = null,
    extraUserText = '',
    attachments = [],
    aiContext = null,
    getChatContext = null,
    updateMetaAiContext = null,
  }) {
    const baseUrl = normalizeServerUrl(this.settings.metaAiUrl);
    if (!baseUrl) {
      const err = new Error('Meta AI API Server URL is not configured.');
      err.statusCode = 400;
      throw err;
    }
    const apiKey = this.settings.metaAiApiKey || '';
    const configuredMode = normalizeMetaAiMode(this.settings.metaAiMode || 'instant', 'instant');

    return this.enqueueMetaAiTask(async () => {
      const liveContext = typeof getChatContext === 'function' ? getChatContext(jid) : aiContext;
      const startResetAtMs = Number(liveContext?.resetAtMs) || 0;
      const metaState = liveContext?.metaAi || {};
      const savedCid = extractConversationId(metaState.conversationId, null);
      const hasServerTurn = Boolean(metaState.hasServerTurn || savedCid);
      const prevMode = metaState.mode || null;

      let newChat = false;
      let chatUrl = null;
      let sendMode = '';
      let recoveredFromUnsavedSwitch = false;

      if (!hasServerTurn && !savedCid) {
        newChat = true;
        sendMode = configuredMode;
      } else if (savedCid) {
        newChat = false;
        chatUrl = savedCid;
        if (!prevMode || configuredMode !== prevMode) {
          sendMode = configuredMode;
        }
      } else if (this.lastMetaAiActiveJid === jid) {
        newChat = false;
        chatUrl = null;
        if (!prevMode || configuredMode !== prevMode) {
          sendMode = configuredMode;
        }
      } else {
        newChat = true;
        sendMode = configuredMode;
        recoveredFromUnsavedSwitch = true;
      }

      const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
      const baseUserText = (extraUserText || formatMessageTextForContext(currentRecord, { includeGroupSender: isGroupJid(jid) }) || '').trim();
      const effectiveExtraUserText = hasAttachments && !(currentRecord?.text && currentRecord.text.trim()) && !extraUserText
        ? (baseUserText ? `${baseUserText}\n${defaultPromptForAttachments(attachments)}` : defaultPromptForAttachments(attachments))
        : extraUserText;

      const prompt = newChat
        ? buildAiStudioFirstTurnPrompt({
            systemPrompt: this.settings.systemPrompt,
            includeSystem: this.settings.metaAiIncludeSystemOnFirstTurn,
            historyMessages,
            seedHistory: this.settings.metaAiSeedHistoryOnFirstTurn,
            aiContext: liveContext,
            maxMessages: this.settings.contextMessages,
            currentRecord,
            excludeIds,
            extraUserText: effectiveExtraUserText,
          })
        : (effectiveExtraUserText || baseUserText || (hasAttachments ? defaultPromptForAttachments(attachments) : '')).trim();

      if (!prompt && !hasAttachments) {
        return { text: null, images: [], conversationId: savedCid, model: prevMode || configuredMode, newChat };
      }

      try {
        const res = await this.runAiStudioJob({
          baseUrl,
          apiKey,
          prompt,
          newChat,
          chatUrl,
          model: sendMode,
          timeoutSec: this.settings.metaAiTimeoutSeconds,
          includeImages: true,
          imageFormat: 'jpeg',
          filePrefix: 'meta-ai',
          serviceName: 'Meta AI',
          attachments,
        });

        const nextCid = res.conversationId || (newChat ? null : savedCid) || null;
        const postContext = typeof getChatContext === 'function' ? getChatContext(jid) : liveContext;
        const wasResetMidFlight = (Number(postContext?.resetAtMs) || 0) !== startResetAtMs;
        const activeMode = normalizeMetaAiMode(res.model || sendMode || prevMode || configuredMode, configuredMode);
        if (!wasResetMidFlight) {
          this.lastMetaAiActiveJid = jid;
          if (typeof updateMetaAiContext === 'function') {
            updateMetaAiContext(jid, {
              clearConversation: false,
              conversationId: nextCid,
              hasServerTurn: true,
              mode: activeMode,
              incrementTurns: true,
              lastError: null,
            });
          }
        }
        return {
          ...res,
          model: activeMode,
          conversationId: wasResetMidFlight ? null : nextCid,
          recoveredFromUnsavedSwitch,
        };
      } catch (err) {
        const postContext = typeof getChatContext === 'function' ? getChatContext(jid) : liveContext;
        const wasResetMidFlight = (Number(postContext?.resetAtMs) || 0) !== startResetAtMs;
        if (!wasResetMidFlight && typeof updateMetaAiContext === 'function') {
          updateMetaAiContext(jid, { lastError: err?.message || String(err) });
        }
        throw err;
      }
    });
  }

  async updateMetaAiRemoteCookies({ metaAiUrl = '', metaAiApiKey = '', cookiesRaw = '' } = {}) {
    const effectiveUrl = normalizeServerUrl(
      typeof metaAiUrl === 'string' && metaAiUrl.trim() ? metaAiUrl : this.settings.metaAiUrl
    );
    if (!effectiveUrl) {
      const err = new Error('Enter or save your Meta AI API Server URL first.');
      err.statusCode = 400;
      throw err;
    }
    const effectiveKey = typeof metaAiApiKey === 'string' && metaAiApiKey.trim()
      ? metaAiApiKey.trim().slice(0, 512)
      : this.settings.metaAiApiKey;

    const raw = typeof cookiesRaw === 'string' ? cookiesRaw.trim() : '';
    if (!raw) {
      const err = new Error('Paste your Cookie-Editor JSON array or Cookie header string first.');
      err.statusCode = 400;
      throw err;
    }

    let bodyPayload;
    if (raw.startsWith('[') || raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          bodyPayload = parsed;
        } else if (parsed && typeof parsed === 'object') {
          bodyPayload = { cookies: parsed, replace: true };
        } else {
          throw new Error('Invalid JSON structure.');
        }
      } catch (parseErr) {
        const err = new Error(`Invalid cookies JSON: ${parseErr.message}`);
        err.statusCode = 400;
        throw err;
      }
    } else {
      bodyPayload = { cookie_string: raw, replace: true };
    }

    const res = await this.aiStudioFetchJson(`${effectiveUrl}/cookies`, {
      method: 'POST',
      apiKey: effectiveKey,
      body: bodyPayload,
      timeoutMs: 25000,
    });
    if (!res.resp.ok) {
      const detail = res.data?.detail || res.data?.error || `HTTP ${res.resp.status}`;
      const err = new Error(`Meta AI /cookies update failed (HTTP ${res.resp.status}): ${detail}`);
      err.statusCode = res.resp.status >= 400 && res.resp.status < 600 ? res.resp.status : 502;
      throw err;
    }
    this.recordActivity({
      status: 'test_ok',
      provider: 'metaai',
      model: this.settings.metaAiMode || 'instant',
      detail: `Updated Meta AI cookies (${res.data?.cookie_count || 0} cookies, datr=${res.data?.datr_hint || '?'}).`,
    });
    return res.data;
  }

  async testConnection({
    provider,
    apiKey = '',
    model = '',
    thinkingLevel,
    googleSearch,
    aiStudioUrl = '',
    aiStudioApiKey = '',
    aiStudioModel = '',
    metaAiUrl = '',
    metaAiApiKey = '',
    metaAiMode = '',
    runPromptTest = false,
    prompt = 'Hi',
  } = {}) {
    const targetProvider = normalizeProvider(provider || this.settings.aiProvider, 'gemini');

    if (targetProvider === 'metaai') {
      const effectiveUrl = normalizeServerUrl(
        typeof metaAiUrl === 'string' && metaAiUrl.trim() ? metaAiUrl : this.settings.metaAiUrl
      );
      if (!effectiveUrl) {
        const err = new Error('Enter a valid Meta AI API Server URL first (e.g. https://your-metaai-app.herokuapp.com).');
        err.statusCode = 400;
        throw err;
      }
      const effectiveKey = typeof metaAiApiKey === 'string' && metaAiApiKey.trim()
        ? metaAiApiKey.trim().slice(0, 512)
        : this.settings.metaAiApiKey;
      const effectiveMode = normalizeMetaAiMode(metaAiMode || this.settings.metaAiMode || 'instant', 'instant');

      const started = Date.now();
      try {
        const health = await this.aiStudioFetchJson(`${effectiveUrl}/health`, {
          method: 'GET',
          timeoutMs: 12000,
        });
        if (!health.resp.ok || !health.data?.ok) {
          const err = new Error(`Meta AI server /health check failed (HTTP ${health.resp.status}).`);
          err.statusCode = 502;
          throw err;
        }

        const modelsRes = await this.aiStudioFetchJson(`${effectiveUrl}/api/models`, {
          method: 'GET',
          apiKey: effectiveKey,
          timeoutMs: 12000,
        });
        if (modelsRes.resp.status === 401) {
          const err = new Error('API key rejected by Meta AI server (HTTP 401). Check X-API-Key.');
          err.statusCode = 401;
          throw err;
        }
        if (!modelsRes.resp.ok) {
          const err = new Error(`Meta AI server /api/models check failed (HTTP ${modelsRes.resp.status}).`);
          err.statusCode = 502;
          throw err;
        }

        const cookiesConfigured = Boolean(health.data.cookies_configured);
        let promptReply = null;
        let conversationId = null;
        let activeMode = effectiveMode;
        if (runPromptTest) {
          if (!cookiesConfigured) {
            const err = new Error('Meta AI server is reachable, but Meta AI cookies are not configured yet. Push your Cookie-Editor JSON below first.');
            err.statusCode = 401;
            throw err;
          }
          const cleanPrompt = String(prompt || 'Hi').trim().slice(0, 500) || 'Hi';
          const jobRes = await this.enqueueMetaAiTask(async () => {
            const out = await this.runAiStudioJob({
              baseUrl: effectiveUrl,
              apiKey: effectiveKey,
              prompt: cleanPrompt,
              newChat: true,
              model: effectiveMode,
              timeoutSec: Math.min(120, this.settings.metaAiTimeoutSeconds),
              includeImages: false,
              serviceName: 'Meta AI',
            });
            this.lastMetaAiActiveJid = '__test__';
            return out;
          });
          promptReply = jobRes.text ? jobRes.text.slice(0, 300) : '[Empty text reply]';
          conversationId = jobRes.conversationId;
          activeMode = normalizeMetaAiMode(jobRes.model || effectiveMode, effectiveMode);
        }

        const latencyMs = Date.now() - started;
        const mediaCap = health.data.media_upload_supported
          ? (health.data.ffmpeg_available ? 'img/video/audio' : 'img/mp4')
          : 'text-only';
        const statusSummary = `cookies=${cookiesConfigured ? (health.data.cookies_source || 'ok') : 'MISSING'}, browser_ready=${Boolean(health.data.browser_ready)}, media=${mediaCap}, worker_busy=${Boolean(health.data.worker_busy)}, storage=${health.data.session_backend || 'unknown'}`;
        const detail = runPromptTest
          ? `OK (${latencyMs} ms, thread=${conversationId || 'unsaved'}): ${statusSummary}`
          : `Connected in ${latencyMs} ms (${statusSummary}).`;
        this.recordActivity({ status: 'test_ok', provider: 'metaai', model: activeMode, detail });
        return {
          provider: 'metaai',
          model: activeMode,
          reply: promptReply || (cookiesConfigured
            ? `Meta AI server reachable & authenticated (${statusSummary}).`
            : `Server reachable, but Meta AI cookies are MISSING (${statusSummary}). Paste Cookie-Editor JSON below.`),
          conversationId,
          health: {
            cookiesConfigured,
            cookiesSource: health.data.cookies_source || 'none',
            browserReady: Boolean(health.data.browser_ready),
            workerBusy: Boolean(health.data.worker_busy),
            sessionBackend: health.data.session_backend || 'unknown',
          },
          availableModels: Array.isArray(modelsRes.data?.examples) ? modelsRes.data.examples : DEFAULT_METAAI_MODES,
          latencyMs,
          promptTested: Boolean(runPromptTest),
        };
      } catch (err) {
        this.recordActivity({
          status: 'test_error',
          provider: 'metaai',
          model: effectiveMode,
          detail: err?.message || String(err),
        });
        throw err;
      }
    }

    if (targetProvider === 'aistudio') {
      const effectiveUrl = normalizeServerUrl(
        typeof aiStudioUrl === 'string' && aiStudioUrl.trim() ? aiStudioUrl : this.settings.aiStudioUrl
      );
      if (!effectiveUrl) {
        const err = new Error('Enter a valid AI Studio API Server URL first (e.g. https://your-app.herokuapp.com).');
        err.statusCode = 400;
        throw err;
      }
      const effectiveKey = typeof aiStudioApiKey === 'string' && aiStudioApiKey.trim()
        ? aiStudioApiKey.trim().slice(0, 512)
        : this.settings.aiStudioApiKey;
      const effectiveModel = typeof aiStudioModel === 'string' && aiStudioModel.trim()
        ? sanitizeAiStudioModel(aiStudioModel)
        : this.settings.aiStudioModel;

      const started = Date.now();
      try {
        const health = await this.aiStudioFetchJson(`${effectiveUrl}/health`, {
          method: 'GET',
          timeoutMs: 12000,
        });
        if (!health.resp.ok || !health.data?.ok) {
          const msg = `Server /health check failed (HTTP ${health.resp.status}).`;
          const err = new Error(msg);
          err.statusCode = 502;
          throw err;
        }

        const modelsRes = await this.aiStudioFetchJson(`${effectiveUrl}/api/models`, {
          method: 'GET',
          apiKey: effectiveKey,
          timeoutMs: 12000,
        });
        if (modelsRes.resp.status === 401) {
          const err = new Error('API key rejected by AI Studio server (HTTP 401). Check X-API-Key.');
          err.statusCode = 401;
          throw err;
        }
        if (!modelsRes.resp.ok) {
          const err = new Error(`Server /api/models check failed (HTTP ${modelsRes.resp.status}).`);
          err.statusCode = 502;
          throw err;
        }

        let promptReply = null;
        let conversationId = null;
        let activeModel = effectiveModel || 'active';
        if (runPromptTest) {
          const cleanPrompt = String(prompt || 'Hi').trim().slice(0, 500) || 'Hi';
          const jobRes = await this.enqueueAiStudioTask(async () => {
            const out = await this.runAiStudioJob({
              baseUrl: effectiveUrl,
              apiKey: effectiveKey,
              prompt: cleanPrompt,
              newChat: true,
              model: effectiveModel,
              timeoutSec: Math.min(120, this.settings.aiStudioTimeoutSeconds),
              includeImages: false,
            });
            this.lastCustomActiveJid = '__test__';
            return out;
          });
          promptReply = jobRes.text ? jobRes.text.slice(0, 300) : '[Empty text reply]';
          conversationId = jobRes.conversationId;
          activeModel = jobRes.model || activeModel;
        }

        const latencyMs = Date.now() - started;
        const statusSummary = `cdp_ready=${Boolean(health.data.cdp_ready)}, worker_busy=${Boolean(health.data.worker_busy)}, session=${health.data.session_backend || 'unknown'}`;
        const detail = runPromptTest
          ? `OK (${latencyMs} ms, thread=${conversationId || 'unsaved'}): ${statusSummary}`
          : `Connected in ${latencyMs} ms (${statusSummary}).`;
        this.recordActivity({ status: 'test_ok', provider: 'aistudio', model: activeModel, detail });
        return {
          provider: 'aistudio',
          model: activeModel,
          reply: promptReply || `Server reachable & authenticated (${statusSummary}).`,
          conversationId,
          health: {
            cdpReady: Boolean(health.data.cdp_ready),
            browserAttached: Boolean(health.data.browser_attached),
            workerBusy: Boolean(health.data.worker_busy),
            sessionBackend: health.data.session_backend || 'unknown',
          },
          availableModels: Array.isArray(modelsRes.data?.examples) ? modelsRes.data.examples : DEFAULT_AISTUDIO_MODELS,
          latencyMs,
          promptTested: Boolean(runPromptTest),
        };
      } catch (err) {
        this.recordActivity({
          status: 'test_error',
          provider: 'aistudio',
          model: effectiveModel || 'active',
          detail: err?.message || String(err),
        });
        throw err;
      }
    }

    // Official Google Gemini API test
    const effectiveKey = typeof apiKey === 'string' && apiKey.trim()
      ? apiKey.trim().slice(0, 512)
      : this.settings.geminiApiKey;
    if (!effectiveKey) {
      const err = new Error('Paste a Gemini API key first (or save one).');
      err.statusCode = 400;
      throw err;
    }
    const cleanModel = sanitizeGeminiModel(model, '') || this.settings.aiModel;
    const cleanPrompt = String(prompt || 'Hi').trim().slice(0, 500) || 'Hi';
    const level = thinkingLevel !== undefined
      ? normalizeThinkingLevel(thinkingLevel, 'default')
      : this.settings.thinkingLevel;
    const search = typeof googleSearch === 'boolean' ? googleSearch : this.settings.googleSearch;

    const started = Date.now();
    try {
      const res = await this.callGenerateContent({
        apiKey: effectiveKey,
        model: cleanModel,
        contents: [{ role: 'user', parts: [{ text: cleanPrompt }] }],
        systemPrompt: '',
        thinkingLevel: level,
        googleSearch: search,
        maxOutputTokens: level === 'HIGH' ? 2048 : 512,
        timeoutMs: 30000,
      });
      const latencyMs = Date.now() - started;
      if (!res.text) {
        const msg = `Model returned empty text (finishReason: ${res.finishReason || 'unknown'}).`;
        this.recordActivity({ status: 'test_error', provider: 'gemini', model: cleanModel, detail: msg });
        const err = new Error(msg);
        err.statusCode = 502;
        throw err;
      }
      this.recordActivity({ status: 'test_ok', provider: 'gemini', model: cleanModel, detail: `OK in ${latencyMs} ms (${res.text.length} chars).` });
      return { provider: 'gemini', model: cleanModel, reply: res.text.slice(0, 300), latencyMs, promptTested: true };
    } catch (err) {
      if (!this.activity[0] || this.activity[0].detail !== (err?.message || String(err))) {
        this.recordActivity({ status: 'test_error', provider: 'gemini', model: cleanModel, detail: err?.message || String(err) });
      }
      throw err;
    }
  }

  async handleIncomingForAutoReply(payload) {
    const {
      jid,
      record,
      getHistory,
      getMedia = null,
      sendReply,
      sendMedia = null,
      getChatContext = null,
      updateChatContext = null,
      updateMetaAiContext = null,
      ensureGeminiSessionId = null,
      isChatEnabled = null,
      onEvent = null,
    } = payload || {};

    if (!jid || !record?.id) return;
    const hasText = Boolean(record.text && record.text.trim());
    const hasMedia = Boolean(
      this.isRecordMediaForwardEnabled(record.type) &&
      typeof getMedia === 'function' &&
      FORWARDABLE_MEDIA_TYPES.has(record.type) &&
      record.media
    );
    if (!hasText && !hasMedia) {
      this.recordActivity({ status: 'skipped', jid, detail: 'Incoming message has no text or enabled voice/media.' });
      if (typeof onEvent === 'function') onEvent();
      return;
    }

    // If a turn is already running for this chat, queue the new message instead of dropping context.
    if (this.inFlightChats.has(jid)) {
      if (this.repliedMsgIds.has(record.id)) return;
      const queue = this.pendingByChat.get(jid) || [];
      if (!queue.some((item) => item.record?.id === record.id) && queue.length < MAX_PENDING_PER_CHAT) {
        queue.push(payload);
        this.pendingByChat.set(jid, queue);
        this.recordActivity({ status: 'skipped', jid, detail: `Queued follow-up message (${queue.length} pending).` });
        if (typeof onEvent === 'function') onEvent();
      }
      return;
    }

    const check = this.checkAutoReplyEligibility(jid, record.id, { ignoreCooldown: true });
    if (!check.ok) {
      if (check.reason !== 'Duplicate message already handled.') {
        this.recordActivity({ status: 'skipped', jid, detail: check.reason });
        if (typeof onEvent === 'function') onEvent();
      }
      return;
    }

    this.inFlightChats.add(jid);
    try {
      let currentBatch = [payload];
      while (currentBatch.length) {
        const lastItem = currentBatch[currentBatch.length - 1];
        const latestRecord = lastItem.record;
        for (const item of currentBatch) {
          this.repliedMsgIds.set(item.record.id, Date.now());
        }

        // Respect per-chat cooldown by waiting cleanly instead of dropping follow-ups
        const lastReplyAt = this.lastReplyByChat.get(jid) || 0;
        const waitMs = this.settings.cooldownSeconds * 1000 - (Date.now() - lastReplyAt);
        if (waitMs > 0 && waitMs <= 60000) {
          await sleep(waitMs);
        }

        // Re-check toggles after waiting in case the owner turned AI off mid-flight
        if (!this.settings.globalEnabled || (typeof isChatEnabled === 'function' && !isChatEnabled(jid))) {
          this.recordActivity({ status: 'skipped', jid, detail: 'AI mode turned off before sending reply.' });
          if (typeof onEvent === 'function') onEvent();
          break;
        }

        this.recentReplyTimes = this.recentReplyTimes.filter((t) => Date.now() - t < 60 * 1000);
        if (this.recentReplyTimes.length >= MAX_REPLIES_PER_MINUTE) {
          this.recordActivity({ status: 'skipped', jid, detail: `Rate limit reached (${MAX_REPLIES_PER_MINUTE} replies/min).` });
          if (typeof onEvent === 'function') onEvent();
          break;
        }

        const provider = this.settings.aiProvider;
        const started = Date.now();
        const history = getHistory(jid);
        const aiContext = typeof getChatContext === 'function' ? getChatContext(jid) : null;
        const combinedUserText = currentBatch.length > 1
          ? currentBatch.map((item) => formatMessageTextForContext(item.record, { includeGroupSender: isGroupJid(jid) })).filter(Boolean).join('\n')
          : '';

        const batchAttachments = [];
        if (typeof getMedia === 'function') {
          for (const item of currentBatch) {
            if (batchAttachments.length >= MAX_AI_ATTACHMENTS_PER_TURN) break;
            const rec = item.record;
            if (!rec?.id || !this.isRecordMediaForwardEnabled(rec.type) || !rec.media) continue;
            try {
              const dl = await getMedia(jid, rec.id);
              if (dl && Buffer.isBuffer(dl.buffer) && dl.buffer.length > 0 && dl.buffer.length <= MAX_UPLOAD_MEDIA_BYTES) {
                batchAttachments.push({
                  buffer: dl.buffer,
                  mimetype: dl.mimetype || rec.media.mimetype || 'application/octet-stream',
                  fileName: dl.fileName || rec.fileName || `${rec.type}-${rec.id}.bin`,
                  mediaType: rec.type,
                });
              }
            } catch (mediaErr) {
              this.recordActivity({
                status: 'skipped',
                provider,
                jid,
                detail: `Could not download incoming ${rec.type}: ${mediaErr?.message || mediaErr}`,
              });
              if (typeof onEvent === 'function') onEvent();
            }
          }
        }

        const batchHasText = currentBatch.some((item) => Boolean(item.record?.text && item.record.text.trim()));
        if (!batchHasText && !batchAttachments.length) {
          this.recordActivity({
            status: 'skipped',
            provider,
            jid,
            detail: 'No readable text, voice, or media attachment available to send to AI.',
          });
          if (typeof onEvent === 'function') onEvent();
        } else if (provider === 'aistudio') {
          const res = await this.generateAiStudioReply({
            jid,
            historyMessages: history,
            currentRecord: latestRecord,
            excludeIds: currentBatch.map((item) => item.record.id),
            extraUserText: combinedUserText,
            attachments: batchAttachments,
            aiContext,
            getChatContext,
            updateChatContext,
          });
          if (!res?.text && !(res?.images && res.images.length)) {
            this.recordActivity({
              status: 'error',
              provider: 'aistudio',
              jid,
              model: res?.model || this.settings.aiStudioModel || 'active',
              detail: 'AI Studio API returned an empty reply.',
            });
            if (typeof onEvent === 'function') onEvent();
          } else {
            const hasImages = Boolean(res.images?.length && typeof sendMedia === 'function');
            if (hasImages) {
              // Send generated image as a native WhatsApp photo with Meta AI's reply as the caption (if <= 1024 chars)
              const attachCaptionToFirst = Boolean(res.text && res.text.length <= 1024);
              if (res.text && !attachCaptionToFirst) {
                await sendReply(jid, res.text, latestRecord.id);
              }
              for (let i = 0; i < res.images.length; i++) {
                const img = res.images[i];
                const caption = (i === 0 && attachCaptionToFirst) ? res.text : '';
                const quoted = (i === 0 && (attachCaptionToFirst || !res.text)) ? latestRecord.id : null;
                await sendMedia(jid, img.buffer, img.fileName, img.mimetype, caption, quoted);
              }
            } else if (res.text) {
              await sendReply(jid, res.text, latestRecord.id);
            }
            const now = Date.now();
            this.recentReplyTimes.push(now);
            this.lastReplyByChat.set(jid, now);
            const threadTag = res.conversationId ? `thread=${res.conversationId.slice(0, 10)}…` : 'thread=live';
            const recoveryTag = res.recoveredFromUnsavedSwitch ? ' [fresh seeded]' : '';
            const imgTag = res.images?.length ? `, ${res.images.length} img` : '';
            const upTag = batchAttachments.length ? `, +${batchAttachments.length} media` : '';
            this.recordActivity({
              status: 'sent',
              provider: 'aistudio',
              jid,
              model: res.model,
              detail: `Replied (${(res.text || '').length} chars${imgTag}${upTag}, ${threadTag}${recoveryTag}) in ${now - started} ms.`,
            });
            if (typeof onEvent === 'function') onEvent();
          }
        } else if (provider === 'metaai') {
          const res = await this.generateMetaAiReply({
            jid,
            historyMessages: history,
            currentRecord: latestRecord,
            excludeIds: currentBatch.map((item) => item.record.id),
            extraUserText: combinedUserText,
            attachments: batchAttachments,
            aiContext,
            getChatContext,
            updateMetaAiContext,
          });
          if (!res?.text && !(res?.images && res.images.length)) {
            this.recordActivity({
              status: 'error',
              provider: 'metaai',
              jid,
              model: res?.model || this.settings.metaAiMode || 'instant',
              detail: 'Meta AI API returned an empty reply.',
            });
            if (typeof onEvent === 'function') onEvent();
          } else {
            const hasImages = Boolean(res.images?.length && typeof sendMedia === 'function');
            if (hasImages) {
              // Send generated image as a native WhatsApp photo with Meta AI's reply as the caption (if <= 1024 chars)
              const attachCaptionToFirst = Boolean(res.text && res.text.length <= 1024);
              if (res.text && !attachCaptionToFirst) {
                await sendReply(jid, res.text, latestRecord.id);
              }
              for (let i = 0; i < res.images.length; i++) {
                const img = res.images[i];
                const caption = (i === 0 && attachCaptionToFirst) ? res.text : '';
                const quoted = (i === 0 && (attachCaptionToFirst || !res.text)) ? latestRecord.id : null;
                await sendMedia(jid, img.buffer, img.fileName, img.mimetype, caption, quoted);
              }
            } else if (res.text) {
              await sendReply(jid, res.text, latestRecord.id);
            }
            const now = Date.now();
            this.recentReplyTimes.push(now);
            this.lastReplyByChat.set(jid, now);
            const threadTag = res.conversationId ? `thread=${res.conversationId.slice(0, 10)}…` : 'thread=live';
            const recoveryTag = res.recoveredFromUnsavedSwitch ? ' [fresh seeded]' : '';
            const imgTag = res.images?.length ? `, ${res.images.length} img` : '';
            const upTag = batchAttachments.length ? `, +${batchAttachments.length} media` : '';
            this.recordActivity({
              status: 'sent',
              provider: 'metaai',
              jid,
              model: res.model,
              detail: `Replied (${(res.text || '').length} chars${imgTag}${upTag}, ${threadTag}${recoveryTag}) in ${now - started} ms.`,
            });
            if (typeof onEvent === 'function') onEvent();
          }
        } else {
          if (typeof ensureGeminiSessionId === 'function') ensureGeminiSessionId(jid);
          const res = await this.generateChatReply(history, {
            aiContext,
            currentRecord: latestRecord,
            attachments: batchAttachments,
          });
          if (!res?.text) {
            this.recordActivity({
              status: 'error',
              provider: 'gemini',
              jid,
              model: res?.model || this.settings.aiModel,
              detail: `Model returned empty reply (finishReason: ${res?.finishReason || 'unknown'}).`,
            });
            if (typeof onEvent === 'function') onEvent();
          } else {
            await sendReply(jid, res.text, latestRecord.id);
            const now = Date.now();
            this.recentReplyTimes.push(now);
            this.lastReplyByChat.set(jid, now);
            const batchedNote = currentBatch.length > 1 ? `, ${currentBatch.length} msgs` : '';
            const upTag = batchAttachments.length ? `, +${batchAttachments.length} media` : '';
            this.recordActivity({
              status: 'sent',
              provider: 'gemini',
              jid,
              model: res.model,
              detail: `Replied (${res.text.length} chars${batchedNote}${upTag}) in ${now - started} ms.`,
            });
            if (typeof onEvent === 'function') onEvent();
          }
        }

        // Drain any follow-up messages that arrived while we were generating
        const queued = this.pendingByChat.get(jid);
        if (queued && queued.length) {
          this.pendingByChat.delete(jid);
          currentBatch = queued;
        } else {
          currentBatch = [];
        }
      }
    } catch (err) {
      this.pendingByChat.delete(jid);
      this.recordActivity({
        status: 'error',
        provider: this.settings.aiProvider,
        jid,
        model: this.settings.aiProvider === 'aistudio'
          ? (this.settings.aiStudioModel || 'active')
          : (this.settings.aiProvider === 'metaai'
            ? (this.settings.metaAiMode || 'instant')
            : this.settings.aiModel),
        detail: err?.message || String(err),
      });
      if (typeof onEvent === 'function') onEvent();
    } finally {
      this.inFlightChats.delete(jid);
    }
  }
}
