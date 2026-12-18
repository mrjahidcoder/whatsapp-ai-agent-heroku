import fs from 'node:fs';
import path from 'node:path';

const MAX_REPLIES_PER_MINUTE = 10;
const MAX_ACTIVITY_ENTRIES = 15;
const ALLOWED_THINKING_LEVELS = new Set(['default', 'MINIMAL', 'LOW', 'MEDIUM', 'HIGH']);

export const DEFAULT_CHAT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-it',
];
export const DEFAULT_CHAT_MODEL = DEFAULT_CHAT_MODELS[0];

export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, polite personal assistant replying on behalf of the account owner on WhatsApp. ' +
  'Keep replies concise, natural, and in the same language as the sender (including Banglish/Bengali if used). ' +
  'Do not fabricate personal commitments, prices, or private information—if unsure, say the owner will reply shortly.';

function sanitizeGeminiModel(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/^models\//i, '').slice(0, 120);
  // Reject legacy provider-prefixed IDs such as "openai/gpt-4o-mini"
  if (!cleaned || !/^[A-Za-z0-9._-]+$/.test(cleaned)) return fallback;
  return cleaned;
}

function normalizeThinkingLevel(raw, fallback = 'default') {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim();
  if (!v || v.toLowerCase() === 'default') return 'default';
  const upper = v.toUpperCase();
  return ALLOWED_THINKING_LEVELS.has(upper) ? upper : fallback;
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
  if (/^\d{7,15}$/.test(base)) return `+${base}`;
  return base;
}

function safeWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export class AIService {
  constructor({ dataDir, env = process.env, db = null }) {
    this.dataDir = dataDir;
    this.settingsPath = path.join(dataDir, 'ai-settings.json');
    this.env = env;
    this.db = db || null;

    this.inFlightChats = new Set();
    this.repliedMsgIds = new Map(); // msgId -> timestamp
    this.recentReplyTimes = [];
    this.lastReplyByChat = new Map();
    this.activity = []; // newest first, never stores message text or API keys
    this.lastError = null;

    this.settings = this.db ? this.envDefaults() : this.loadSettings();
  }

  recordActivity({ status, jid = null, model = null, detail = '' }) {
    const entry = {
      at: Date.now(),
      status: String(status || 'info'),
      chat: jid ? formatJidShort(jid) : '',
      jid: jid || null,
      model: model || this.settings?.aiModel || DEFAULT_CHAT_MODEL,
      detail: String(detail || '').slice(0, 400),
    };
    this.activity.unshift(entry);
    if (this.activity.length > MAX_ACTIVITY_ENTRIES) {
      this.activity.length = MAX_ACTIVITY_ENTRIES;
    }
    if (entry.status === 'error') {
      this.lastError = entry;
      console.warn(`[ai] ERROR${entry.chat ? ` (${entry.chat})` : ''} [${entry.model}]: ${entry.detail}`);
    } else if (entry.status === 'sent') {
      this.lastError = null;
      console.log(`[ai] SENT${entry.chat ? ` (${entry.chat})` : ''} [${entry.model}]: ${entry.detail}`);
    } else if (entry.status === 'skipped') {
      console.log(`[ai] SKIP${entry.chat ? ` (${entry.chat})` : ''}: ${entry.detail}`);
    } else if (entry.status === 'test_ok') {
      console.log(`[ai] TEST_OK [${entry.model}]: ${entry.detail}`);
    } else if (entry.status === 'test_error') {
      console.warn(`[ai] TEST_ERROR [${entry.model}]: ${entry.detail}`);
    }
    return entry;
  }

  envDefaults() {
    return {
      globalEnabled: false,
      geminiApiKey: String(this.env.GEMINI_API_KEY || '').trim(),
      geminiKeyCleared: false,
      aiModel: sanitizeGeminiModel(this.env.AI_MODEL, DEFAULT_CHAT_MODEL),
      thinkingLevel: normalizeThinkingLevel(this.env.AI_THINKING_LEVEL, 'default'),
      googleSearch: ['1', 'true', 'yes'].includes(String(this.env.AI_GOOGLE_SEARCH || 'false').trim().toLowerCase()),
      systemPrompt: String(this.env.AI_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT).trim() || DEFAULT_SYSTEM_PROMPT,
      contextMessages: 14,
      cooldownSeconds: 2,
    };
  }

  normalizeSavedSettings(saved) {
    const base = this.envDefaults();
    if (!saved || typeof saved !== 'object') return base;
    return {
      globalEnabled: Boolean(saved.globalEnabled),
      geminiApiKey: typeof saved.geminiApiKey === 'string' && saved.geminiApiKey.trim()
        ? saved.geminiApiKey.trim()
        : (saved.geminiKeyCleared ? '' : base.geminiApiKey),
      geminiKeyCleared: Boolean(saved.geminiKeyCleared),
      aiModel: sanitizeGeminiModel(saved.aiModel, base.aiModel),
      thinkingLevel: normalizeThinkingLevel(saved.thinkingLevel, base.thinkingLevel),
      googleSearch: typeof saved.googleSearch === 'boolean' ? saved.googleSearch : base.googleSearch,
      systemPrompt: typeof saved.systemPrompt === 'string' && saved.systemPrompt.trim() ? saved.systemPrompt.trim() : base.systemPrompt,
      contextMessages: Math.max(4, Math.min(30, Number(saved.contextMessages) || base.contextMessages)),
      cooldownSeconds: Math.max(1, Math.min(60, Number(saved.cooldownSeconds) || base.cooldownSeconds)),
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
        safeWriteJson(this.settingsPath, this.settings);
      } catch {
        // ignore local mirror error
      }
    }
  }

  getPublicSettings() {
    const s = this.settings;
    return {
      globalEnabled: Boolean(s.globalEnabled),
      hasGeminiKey: Boolean(s.geminiApiKey),
      geminiKeyHint: maskSecret(s.geminiApiKey),
      aiModel: s.aiModel,
      aiModelPresets: DEFAULT_CHAT_MODELS,
      thinkingLevel: s.thinkingLevel,
      googleSearch: Boolean(s.googleSearch),
      systemPrompt: s.systemPrompt,
      contextMessages: s.contextMessages,
      cooldownSeconds: s.cooldownSeconds,
      lastError: this.lastError,
      activity: this.activity.slice(0, 10),
    };
  }

  updateSettings(patch = {}) {
    const next = { ...this.settings };
    if (typeof patch.globalEnabled === 'boolean') next.globalEnabled = patch.globalEnabled;

    if (patch.clearGeminiKey === true) {
      next.geminiApiKey = '';
      next.geminiKeyCleared = true;
    } else if (typeof patch.geminiApiKey === 'string' && patch.geminiApiKey.trim()) {
      next.geminiApiKey = patch.geminiApiKey.trim().slice(0, 512);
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
    if (typeof patch.systemPrompt === 'string') {
      const sp = patch.systemPrompt.trim().slice(0, 6000);
      next.systemPrompt = sp || DEFAULT_SYSTEM_PROMPT;
    }
    if (patch.contextMessages !== undefined) {
      next.contextMessages = Math.max(4, Math.min(30, Math.round(Number(patch.contextMessages) || 14)));
    }
    if (patch.cooldownSeconds !== undefined) {
      next.cooldownSeconds = Math.max(1, Math.min(60, Math.round(Number(patch.cooldownSeconds) || 2)));
    }

    this.settings = next;
    // Clear stale banner error when the user changes key/model/settings
    if (patch.geminiApiKey || patch.aiModel || patch.thinkingLevel || typeof patch.googleSearch === 'boolean') {
      this.lastError = null;
    }
    safeWriteJson(this.settingsPath, next);
    if (this.db) {
      return this.db.setKv('ai_settings', next).then(() => this.getPublicSettings());
    }
    return this.getPublicSettings();
  }

  checkAutoReplyEligibility(jid, msgId) {
    if (!this.settings.globalEnabled) return { ok: false, reason: 'Master Switch is OFF in AI Settings.' };
    if (!this.settings.geminiApiKey) return { ok: false, reason: 'No Gemini API key is configured in AI Settings.' };
    if (!jid || !msgId) return { ok: false, reason: 'Missing chat JID or message id.' };
    if (this.inFlightChats.has(jid)) return { ok: false, reason: 'Another reply is already in progress for this chat.' };

    const now = Date.now();
    for (const [id, ts] of this.repliedMsgIds) {
      if (now - ts > 10 * 60 * 1000) this.repliedMsgIds.delete(id);
    }
    if (this.repliedMsgIds.has(msgId)) return { ok: false, reason: 'Duplicate message already handled.' };

    this.recentReplyTimes = this.recentReplyTimes.filter((t) => now - t < 60 * 1000);
    if (this.recentReplyTimes.length >= MAX_REPLIES_PER_MINUTE) {
      return { ok: false, reason: `Rate limit reached (${MAX_REPLIES_PER_MINUTE} replies/min).` };
    }

    const last = this.lastReplyByChat.get(jid) || 0;
    if (now - last < this.settings.cooldownSeconds * 1000) {
      return { ok: false, reason: `Cooldown active (${this.settings.cooldownSeconds}s).` };
    }

    return { ok: true, reason: null };
  }

  canAutoReply(jid, msgId) {
    return this.checkAutoReplyEligibility(jid, msgId).ok;
  }

  async callGenerateContent({ apiKey, model, contents, systemPrompt, thinkingLevel, googleSearch, maxOutputTokens, timeoutMs }) {
    const cleanModel = sanitizeGeminiModel(model, DEFAULT_CHAT_MODEL);
    const level = normalizeThinkingLevel(thinkingLevel, 'default');
    const tokens = maxOutputTokens || (level === 'HIGH' ? 4096 : (level === 'MEDIUM' ? 2048 : 1536));
    const timeout = timeoutMs || (level === 'HIGH' ? 55000 : 35000);

    const buildBody = (inlineSystem) => {
      const bodyContents = inlineSystem
        ? contents.map((c, i) => (i === 0 && systemPrompt
          ? { role: c.role, parts: [{ text: `Instructions:\n${systemPrompt}\n\nMessage:\n${c.parts[0].text}` }] }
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
    // Exclude internal reasoning parts (thought: true) so only the final reply is sent.
    const text = parts
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim();
    const finishReason = candidate?.finishReason || data?.promptFeedback?.blockReason || null;
    return { text: text ? text.slice(0, 3500) : null, finishReason, model: cleanModel };
  }

  async generateChatReply(historyMessages) {
    const apiKey = this.settings.geminiApiKey;
    if (!apiKey) {
      const err = new Error('Google Gemini API key is not configured.');
      err.statusCode = 400;
      throw err;
    }

    const recent = (Array.isArray(historyMessages) ? historyMessages : [])
      .filter((m) => m && !m.deleted && typeof m.text === 'string' && m.text.trim())
      .slice(-this.settings.contextMessages)
      .map((m) => ({
        role: m.fromMe ? 'model' : 'user',
        text: m.text.trim().slice(0, 2000),
      }));

    // Gemini generateContent expects alternating user/model turns starting with user.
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
    if (!contents.length) return { text: null, finishReason: 'EMPTY_HISTORY', model: this.settings.aiModel };

    return this.callGenerateContent({
      apiKey,
      model: this.settings.aiModel,
      contents,
      systemPrompt: this.settings.systemPrompt,
      thinkingLevel: this.settings.thinkingLevel,
      googleSearch: this.settings.googleSearch,
    });
  }

  async testConnection({ apiKey = '', model = '', thinkingLevel, googleSearch, prompt = 'Hi' } = {}) {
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
        this.recordActivity({ status: 'test_error', model: cleanModel, detail: msg });
        const err = new Error(msg);
        err.statusCode = 502;
        throw err;
      }
      this.recordActivity({ status: 'test_ok', model: cleanModel, detail: `OK in ${latencyMs} ms (${res.text.length} chars).` });
      return { model: cleanModel, reply: res.text.slice(0, 300), latencyMs };
    } catch (err) {
      if (!this.activity[0] || this.activity[0].detail !== (err?.message || String(err))) {
        this.recordActivity({ status: 'test_error', model: cleanModel, detail: err?.message || String(err) });
      }
      throw err;
    }
  }

  async handleIncomingForAutoReply({ jid, record, getHistory, sendReply, onEvent = null }) {
    const check = this.checkAutoReplyEligibility(jid, record?.id);
    if (!check.ok) {
      // Avoid spamming logs on duplicate retries
      if (check.reason !== 'Duplicate message already handled.') {
        this.recordActivity({ status: 'skipped', jid, detail: check.reason });
        if (typeof onEvent === 'function') onEvent();
      }
      return;
    }
    if (!record.text || !record.text.trim()) {
      this.recordActivity({ status: 'skipped', jid, detail: 'Incoming message has no text.' });
      if (typeof onEvent === 'function') onEvent();
      return;
    }

    this.inFlightChats.add(jid);
    this.repliedMsgIds.set(record.id, Date.now());
    const started = Date.now();
    try {
      const history = getHistory(jid);
      const res = await this.generateChatReply(history);
      if (!res?.text) {
        this.recordActivity({
          status: 'error',
          jid,
          model: res?.model || this.settings.aiModel,
          detail: `Model returned empty reply (finishReason: ${res?.finishReason || 'unknown'}).`,
        });
        if (typeof onEvent === 'function') onEvent();
        return;
      }
      await sendReply(jid, res.text, record.id);
      const now = Date.now();
      this.recentReplyTimes.push(now);
      this.lastReplyByChat.set(jid, now);
      this.recordActivity({
        status: 'sent',
        jid,
        model: res.model,
        detail: `Replied (${res.text.length} chars) in ${now - started} ms.`,
      });
      if (typeof onEvent === 'function') onEvent();
    } catch (err) {
      this.recordActivity({
        status: 'error',
        jid,
        model: this.settings.aiModel,
        detail: err?.message || String(err),
      });
      if (typeof onEvent === 'function') onEvent();
    } finally {
      this.inFlightChats.delete(jid);
    }
  }
}
