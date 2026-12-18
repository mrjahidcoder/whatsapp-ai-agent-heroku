import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_GENERATED_FILES = 30;
const MAX_GENERATED_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_GENERATED_BYTES = 20 * 1024 * 1024;
const MAX_REPLIES_PER_MINUTE = 10;
const ALLOWED_ASPECTS = new Set(['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '4:5', '5:4']);
const ALLOWED_IMAGE_PROVIDERS = new Set(['gemini', 'openai', 'replicate']);
const ALLOWED_THINKING_LEVELS = new Set(['default', 'MINIMAL', 'LOW', 'MEDIUM', 'HIGH']);

export const DEFAULT_CHAT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-it',
];
export const DEFAULT_CHAT_MODEL = DEFAULT_CHAT_MODELS[0];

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

export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, polite personal assistant replying on behalf of the account owner on WhatsApp. ' +
  'Keep replies concise, natural, and in the same language as the sender (including Banglish/Bengali if used). ' +
  'Do not fabricate personal commitments, prices, or private information—if unsure, say the owner will reply shortly.';

const DEFAULT_IMAGE_MODELS = {
  gemini: 'gemini-2.5-flash-image',
  openai: 'gpt-image-1',
  replicate: 'black-forest-labs/flux-schnell',
};

function maskSecret(val) {
  if (!val || typeof val !== 'string') return '';
  const s = val.trim();
  if (s.length <= 4) return '••••';
  return `••••${s.slice(-4)}`;
}

function safeWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function extForImageMime(mime) {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  return 'png';
}

function isAllowedProviderImageUrl(rawUrl, allowedSuffixes) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return allowedSuffixes.some((suf) => host === suf || host.endsWith(`.${suf}`));
  } catch {
    return false;
  }
}

async function fetchProviderImage(rawUrl, allowedSuffixes) {
  if (!isAllowedProviderImageUrl(rawUrl, allowedSuffixes)) {
    const err = new Error('Provider returned an unexpected image host.');
    err.statusCode = 502;
    throw err;
  }
  const resp = await fetch(rawUrl, { redirect: 'manual' });
  if (resp.status >= 300 && resp.status < 400) {
    const err = new Error('Unexpected redirect from image provider.');
    err.statusCode = 502;
    throw err;
  }
  if (!resp.ok) {
    const err = new Error(`Failed to download generated image (HTTP ${resp.status}).`);
    err.statusCode = 502;
    throw err;
  }
  const cl = Number(resp.headers.get('content-length') || 0);
  if (cl > MAX_GENERATED_BYTES) {
    const err = new Error('Generated image exceeds 20 MB limit.');
    err.statusCode = 413;
    throw err;
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (!buf.length || buf.length > MAX_GENERATED_BYTES) {
    const err = new Error('Generated image is empty or exceeds 20 MB limit.');
    err.statusCode = 502;
    throw err;
  }
  const mime = sniffImageMime(buf);
  if (!mime) {
    const err = new Error('Provider did not return a valid PNG, JPEG, or WebP image.');
    err.statusCode = 502;
    throw err;
  }
  return { buffer: buf, mimetype: mime };
}

function parseDataUrlImage(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length || buf.length > MAX_GENERATED_BYTES) return null;
  const mime = sniffImageMime(buf) || m[1].toLowerCase();
  return { buffer: buf, mimetype: mime };
}

function openAiSizeForAspect(aspect, model) {
  const isDalle3 = /^dall-e-3/i.test(model);
  if (aspect === '3:4' || aspect === '2:3' || aspect === '4:5' || aspect === '9:16') {
    return isDalle3 ? '1024x1792' : '1024x1536';
  }
  if (aspect === '4:3' || aspect === '3:2' || aspect === '5:4' || aspect === '16:9') {
    return isDalle3 ? '1792x1024' : '1536x1024';
  }
  return '1024x1024';
}

export class AIService {
  constructor({ dataDir, env = process.env, db = null }) {
    this.dataDir = dataDir;
    this.settingsPath = path.join(dataDir, 'ai-settings.json');
    this.generatedDir = path.join(dataDir, 'generated');
    this.env = env;
    this.db = db || null;

    this.inFlightChats = new Set();
    this.repliedMsgIds = new Map(); // msgId -> timestamp
    this.recentReplyTimes = [];
    this.lastReplyByChat = new Map();

    this.settings = this.db ? this.envDefaults() : this.loadSettings();
  }

  envDefaults() {
    const provRaw = String(this.env.IMAGE_API_PROVIDER || 'gemini').trim().toLowerCase();
    const imageProvider = ALLOWED_IMAGE_PROVIDERS.has(provRaw) ? provRaw : 'gemini';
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
      imageProvider,
      imageApiKey: String(this.env.IMAGE_API_KEY || '').trim(),
      imageKeyCleared: false,
      imageModel: String(this.env.IMAGE_MODEL || DEFAULT_IMAGE_MODELS[imageProvider]).trim() || DEFAULT_IMAGE_MODELS[imageProvider],
    };
  }

  normalizeSavedSettings(saved) {
    const base = this.envDefaults();
    if (!saved || typeof saved !== 'object') return base;
    const prov = ALLOWED_IMAGE_PROVIDERS.has(saved.imageProvider) ? saved.imageProvider : base.imageProvider;
    const rawImgModel = typeof saved.imageModel === 'string' && saved.imageModel.trim() ? saved.imageModel.trim() : '';
    const imageModel = (prov === 'gemini' || prov === 'openai')
      ? sanitizeGeminiModel(rawImgModel, DEFAULT_IMAGE_MODELS[prov])
      : (rawImgModel || DEFAULT_IMAGE_MODELS[prov]);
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
      imageProvider: prov,
      imageApiKey: typeof saved.imageApiKey === 'string' && saved.imageApiKey.trim()
        ? saved.imageApiKey.trim()
        : (saved.imageKeyCleared ? '' : base.imageApiKey),
      imageKeyCleared: Boolean(saved.imageKeyCleared),
      imageModel,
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
    const usingSharedGeminiKey = !s.imageApiKey && s.imageProvider === 'gemini' && Boolean(s.geminiApiKey);
    const effectiveImageKey = s.imageApiKey || (s.imageProvider === 'gemini' ? s.geminiApiKey : '');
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
      imageProvider: s.imageProvider,
      hasImageKey: Boolean(effectiveImageKey),
      usingSharedGeminiKey,
      imageKeyHint: maskSecret(effectiveImageKey),
      imageModel: s.imageModel,
      defaultImageModels: DEFAULT_IMAGE_MODELS,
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

    if (typeof patch.imageProvider === 'string') {
      const p = patch.imageProvider.trim().toLowerCase();
      if (ALLOWED_IMAGE_PROVIDERS.has(p)) {
        const changed = p !== next.imageProvider;
        next.imageProvider = p;
        if (changed && !(typeof patch.imageModel === 'string' && patch.imageModel.trim())) {
          next.imageModel = DEFAULT_IMAGE_MODELS[p];
        }
      }
    }

    if (patch.clearImageKey === true) {
      next.imageApiKey = '';
      next.imageKeyCleared = true;
    } else if (typeof patch.imageApiKey === 'string' && patch.imageApiKey.trim()) {
      next.imageApiKey = patch.imageApiKey.trim().slice(0, 512);
      next.imageKeyCleared = false;
    }

    if (typeof patch.imageModel === 'string' && patch.imageModel.trim()) {
      const im = patch.imageModel.trim().slice(0, 120);
      if (/^[A-Za-z0-9._:/-]+$/.test(im)) next.imageModel = im;
    }

    this.settings = next;
    safeWriteJson(this.settingsPath, next);
    if (this.db) {
      return this.db.setKv('ai_settings', next).then(() => this.getPublicSettings());
    }
    return this.getPublicSettings();
  }

  canAutoReply(jid, msgId) {
    if (!this.settings.globalEnabled) return false;
    if (!this.settings.geminiApiKey) return false;
    if (!jid || !msgId) return false;
    if (this.inFlightChats.has(jid)) return false;

    const now = Date.now();
    // Prune dedupe map (> 10 min)
    for (const [id, ts] of this.repliedMsgIds) {
      if (now - ts > 10 * 60 * 1000) this.repliedMsgIds.delete(id);
    }
    if (this.repliedMsgIds.has(msgId)) return false;

    // Global rate limit
    this.recentReplyTimes = this.recentReplyTimes.filter((t) => now - t < 60 * 1000);
    if (this.recentReplyTimes.length >= MAX_REPLIES_PER_MINUTE) return false;

    // Per-chat cooldown
    const last = this.lastReplyByChat.get(jid) || 0;
    if (now - last < this.settings.cooldownSeconds * 1000) return false;

    return true;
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
    if (!contents.length) return null;

    const model = sanitizeGeminiModel(this.settings.aiModel, DEFAULT_CHAT_MODEL);
    const thinkingLevel = normalizeThinkingLevel(this.settings.thinkingLevel, 'default');
    const maxOutputTokens = thinkingLevel === 'HIGH' ? 4096 : (thinkingLevel === 'MEDIUM' ? 2048 : 1536);
    const timeoutMs = thinkingLevel === 'HIGH' ? 55000 : 35000;

    const buildBody = (inlineSystem) => {
      const bodyContents = inlineSystem
        ? contents.map((c, i) => (i === 0 && this.settings.systemPrompt
          ? { role: c.role, parts: [{ text: `Instructions:\n${this.settings.systemPrompt}\n\nMessage:\n${c.parts[0].text}` }] }
          : c))
        : contents;
      const generationConfig = { maxOutputTokens };
      if (thinkingLevel !== 'default') {
        generationConfig.thinkingConfig = { thinkingLevel };
      }
      const payload = { contents: bodyContents, generationConfig };
      if (!inlineSystem && this.settings.systemPrompt) {
        payload.systemInstruction = { parts: [{ text: this.settings.systemPrompt }] };
      }
      if (this.settings.googleSearch) {
        payload.tools = [{ googleSearch: {} }];
      }
      return payload;
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const callGemini = async (inlineSystem) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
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
      } finally {
        clearTimeout(timer);
      }
    };

    let { resp, data } = await callGemini(false);
    if (!resp.ok && resp.status === 400 && /developer instruction|system instruction/i.test(String(data?.error?.message || ''))) {
      ({ resp, data } = await callGemini(true));
    }
    if (!resp.ok) {
      const msg = data?.error?.message || `Gemini API returned HTTP ${resp.status}`;
      const err = new Error(msg);
      err.statusCode = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
      throw err;
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    // Exclude internal reasoning parts (thought: true) so only the final reply is sent to WhatsApp.
    const text = parts
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim();
    return text ? text.slice(0, 3500) : null;
  }

  async handleIncomingForAutoReply({ jid, record, getHistory, sendReply }) {
    if (!this.canAutoReply(jid, record?.id)) return;
    if (!record.text || !record.text.trim()) return;

    this.inFlightChats.add(jid);
    this.repliedMsgIds.set(record.id, Date.now());
    try {
      const history = getHistory(jid);
      const replyText = await this.generateChatReply(history);
      if (!replyText) return;
      await sendReply(jid, replyText, record.id);
      const now = Date.now();
      this.recentReplyTimes.push(now);
      this.lastReplyByChat.set(jid, now);
    } catch (err) {
      console.warn(`[ai] auto-reply failed for ${jid}:`, err?.message || err);
    } finally {
      this.inFlightChats.delete(jid);
    }
  }

  pruneGenerated() {
    if (!fs.existsSync(this.generatedDir)) return;
    try {
      const now = Date.now();
      const metas = fs.readdirSync(this.generatedDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
          const p = path.join(this.generatedDir, f);
          const stat = fs.statSync(p);
          return { id: f.slice(0, -5), mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (let i = 0; i < metas.length; i++) {
        if (i >= MAX_GENERATED_FILES || now - metas[i].mtimeMs > MAX_GENERATED_AGE_MS) {
          const id = metas[i].id;
          try { fs.unlinkSync(path.join(this.generatedDir, `${id}.json`)); } catch {}
          try { fs.unlinkSync(path.join(this.generatedDir, `${id}.bin`)); } catch {}
        }
      }
    } catch {
      // ignore prune error
    }
  }

  getGeneratedImage(id) {
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
      const err = new Error('Invalid generated image id.');
      err.statusCode = 400;
      throw err;
    }
    const binPath = path.join(this.generatedDir, `${id}.bin`);
    const metaPath = path.join(this.generatedDir, `${id}.json`);
    if (!fs.existsSync(binPath) || !fs.existsSync(metaPath)) {
      const err = new Error('Generated image expired or not found.');
      err.statusCode = 404;
      throw err;
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const stat = fs.statSync(binPath);
    return {
      id,
      filePath: binPath,
      size: stat.size,
      mimetype: meta.mimetype || 'image/png',
      fileName: meta.fileName || `generated-${id.slice(0, 8)}.png`,
      prompt: meta.prompt || '',
      provider: meta.provider || '',
      model: meta.model || '',
    };
  }

  async generateImage({ prompt, aspect = '1:1' }) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      const err = new Error('Prompt is required.');
      err.statusCode = 400;
      throw err;
    }
    if (cleanPrompt.length > 2000) {
      const err = new Error('Prompt is too long (max 2000 characters).');
      err.statusCode = 400;
      throw err;
    }
    const safeAspect = ALLOWED_ASPECTS.has(aspect) ? aspect : '1:1';
    const provider = this.settings.imageProvider;
    const model = this.settings.imageModel || DEFAULT_IMAGE_MODELS[provider];
    const apiKey = this.settings.imageApiKey || (provider === 'gemini' ? this.settings.geminiApiKey : '');
    if (!apiKey) {
      const err = new Error(`No API key configured for image provider "${provider}". Open AI Settings to add your key.`);
      err.statusCode = 400;
      throw err;
    }

    let result;
    if (provider === 'gemini') {
      result = await this.generateViaGemini({ apiKey, model, prompt: cleanPrompt, aspect: safeAspect });
    } else if (provider === 'openai') {
      result = await this.generateViaOpenAI({ apiKey, model, prompt: cleanPrompt, aspect: safeAspect });
    } else if (provider === 'replicate') {
      result = await this.generateViaReplicate({ apiKey, model, prompt: cleanPrompt, aspect: safeAspect });
    } else {
      const err = new Error('Unsupported image provider.');
      err.statusCode = 400;
      throw err;
    }

    const id = crypto.randomUUID();
    const ext = extForImageMime(result.mimetype);
    const fileName = `ai-${id.slice(0, 8)}.${ext}`;
    fs.mkdirSync(this.generatedDir, { recursive: true });
    fs.writeFileSync(path.join(this.generatedDir, `${id}.bin`), result.buffer);
    safeWriteJson(path.join(this.generatedDir, `${id}.json`), {
      id,
      mimetype: result.mimetype,
      fileName,
      size: result.buffer.length,
      prompt: cleanPrompt,
      aspect: safeAspect,
      provider,
      model,
      createdAt: Date.now(),
    });
    this.pruneGenerated();

    return {
      id,
      mimetype: result.mimetype,
      fileName,
      size: result.buffer.length,
      provider,
      model,
      previewUrl: `/api/ai/generated/${id}`,
    };
  }

  async generateViaGemini({ apiKey, model, prompt, aspect }) {
    const isImagen = /^imagen-/i.test(model);
    const url = isImagen
      ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:predict`
      : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const body = isImagen
      ? { instances: [{ prompt }], parameters: { sampleCount: 1, aspectRatio: aspect } }
      : {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: aspect } },
        };
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error(data?.error?.message || `Gemini returned HTTP ${resp.status}`);
      err.statusCode = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
      throw err;
    }
    if (isImagen) {
      const pred = data?.predictions?.[0];
      const b64 = pred?.bytesBase64Encoded;
      if (!b64) throw Object.assign(new Error('Gemini Imagen returned no image.'), { statusCode: 502 });
      const buffer = Buffer.from(b64, 'base64');
      const mimetype = sniffImageMime(buffer) || pred?.mimeType || 'image/png';
      return { buffer, mimetype };
    }
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const imgPart = parts.find((p) => p?.inlineData?.data);
    if (!imgPart) {
      const txt = parts.map((p) => p?.text || '').join(' ').trim();
      throw Object.assign(new Error(txt || 'Gemini returned no image for this prompt.'), { statusCode: 502 });
    }
    const buffer = Buffer.from(imgPart.inlineData.data, 'base64');
    const mimetype = sniffImageMime(buffer) || imgPart.inlineData.mimeType || 'image/png';
    return { buffer, mimetype };
  }

  async generateViaOpenAI({ apiKey, model, prompt, aspect }) {
    const isDalle = /^dall-e-/i.test(model);
    const payload = {
      model,
      prompt,
      size: openAiSizeForAspect(aspect, model),
      n: 1,
      ...(isDalle ? { response_format: 'b64_json' } : {}),
    };
    const resp = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error(data?.error?.message || `OpenAI returned HTTP ${resp.status}`);
      err.statusCode = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
      throw err;
    }
    const item = data?.data?.[0];
    if (item?.b64_json) {
      const buffer = Buffer.from(item.b64_json, 'base64');
      const mimetype = sniffImageMime(buffer) || 'image/png';
      return { buffer, mimetype };
    }
    if (item?.url) {
      return fetchProviderImage(item.url, ['blob.core.windows.net', 'oaidalleapiprodscus.blob.core.windows.net', 'openai.com']);
    }
    throw Object.assign(new Error('OpenAI returned no image.'), { statusCode: 502 });
  }

  async generateViaReplicate({ apiKey, model, prompt, aspect }) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(model)) {
      throw Object.assign(new Error('Replicate model must be in "owner/name" format (e.g. black-forest-labs/flux-schnell).'), { statusCode: 400 });
    }
    const resp = await fetch(`https://api.replicate.com/v1/models/${model}/predictions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Prefer: 'wait=60',
      },
      body: JSON.stringify({
        input: { prompt, aspect_ratio: aspect, output_format: 'png' },
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error(data?.detail || data?.error || `Replicate returned HTTP ${resp.status}`);
      err.statusCode = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
      throw err;
    }
    const out = Array.isArray(data?.output) ? data.output[0] : data?.output;
    if (typeof out !== 'string' || !out) {
      throw Object.assign(new Error(data?.error || 'Replicate returned no output image (try again if it timed out).'), { statusCode: 502 });
    }
    return fetchProviderImage(out, ['replicate.delivery']);
  }
}
