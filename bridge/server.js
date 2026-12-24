import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import express from 'express';
import { applyBaileysPatches } from './patch-baileys.mjs';
import { AIService } from './ai.js';
import { PostgresStorage } from './pg.js';
import { isGroupJid } from './store.js';

// Patch Baileys before loading wa.js (so @whiskeysockets/baileys imports the patched modules)
applyBaileysPatches();
const { WhatsAppBridge } = await import('./wa.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = (process.env.HOST || '127.0.0.1').trim();
const PORT = Number(process.env.PORT || 3001);
const APP_NAME = (process.env.APP_NAME || 'Personal WhatsApp').trim().slice(0, 60) || 'Personal WhatsApp';
const API_KEY = (process.env.API_KEY || '').trim();
const LOGIN_PASSWORD_HASH = (process.env.LOGIN_PASSWORD_HASH || '').trim();
const RAW_LOGIN_PASSWORD = typeof process.env.LOGIN_PASSWORD === 'string' ? process.env.LOGIN_PASSWORD : '';
if (Object.prototype.hasOwnProperty.call(process.env, 'LOGIN_PASSWORD')) {
  delete process.env.LOGIN_PASSWORD;
}
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const LOG_LEVEL = (process.env.LOG_LEVEL || 'warn').trim();
const SYNC_FULL_HISTORY = String(process.env.SYNC_FULL_HISTORY || 'false').toLowerCase() === 'true';
const TRUST_PROXY = ['1', 'true', 'yes'].includes(String(process.env.TRUST_PROXY || 'false').trim().toLowerCase());
const COOKIE_SECURE_MODE = String(process.env.COOKIE_SECURE || 'auto').trim().toLowerCase();

function resolveWritableDir(preferred, fallbackName, allowTmpFallback) {
  try {
    fs.mkdirSync(preferred, { recursive: true });
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch (err) {
    if (!allowTmpFallback) throw err;
    const fallback = path.join(os.tmpdir(), fallbackName);
    fs.mkdirSync(fallback, { recursive: true });
    console.warn(`[bridge] "${preferred}" is not writable (${err.code || err.message}); using "${fallback}" (state persisted in PostgreSQL).`);
    return fallback;
  }
}

const AUTH_DIR = resolveWritableDir(
  process.env.AUTH_DIR ? path.resolve(process.env.AUTH_DIR) : path.join(__dirname, 'auth_info'),
  'wa-bridge-auth',
  Boolean(DATABASE_URL)
);
const DATA_DIR = resolveWritableDir(
  process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data'),
  'wa-bridge-data',
  Boolean(DATABASE_URL)
);
const PUBLIC_DIR = path.join(__dirname, 'public');

const SESSION_COOKIE = 'WABRIDGE_SESS';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 100;
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_LOCKOUT_MS = 60 * 1000;

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('[bridge] FATAL: Invalid PORT in environment');
  process.exit(1);
}

const hasValidApiKey = API_KEY.length >= 16 && !API_KEY.startsWith('REPLACE_');
let hasValidLoginHash = /^\$2[aby]\$\d{2}\$.{53}$/.test(LOGIN_PASSWORD_HASH);
let normalizedLoginHash = hasValidLoginHash ? LOGIN_PASSWORD_HASH.replace(/^\$2y\$/, '$2a$') : '';
if (!hasValidLoginHash && RAW_LOGIN_PASSWORD.length >= 6 && RAW_LOGIN_PASSWORD.length <= 512) {
  // Convenience fallback for one-click Heroku Config Vars (hashed once in memory, never logged or saved).
  normalizedLoginHash = await bcrypt.hash(RAW_LOGIN_PASSWORD, 10);
  hasValidLoginHash = true;
} else if (!hasValidLoginHash && RAW_LOGIN_PASSWORD.length > 0 && (RAW_LOGIN_PASSWORD.length < 6 || RAW_LOGIN_PASSWORD.length > 512)) {
  console.error('[bridge] FATAL: LOGIN_PASSWORD must be between 6 and 512 characters long (8+ recommended).');
  process.exit(1);
}
if (!hasValidApiKey && !hasValidLoginHash) {
  console.error('[bridge] FATAL: Set LOGIN_PASSWORD_HASH (run npm run hash-password), LOGIN_PASSWORD, and/or API_KEY.');
  process.exit(1);
}

if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
  if (!hasValidLoginHash) {
    console.warn(`[bridge] WARNING: HOST is "${HOST}" without LOGIN_PASSWORD_HASH or LOGIN_PASSWORD configured.`);
  }
  console.log(`[bridge] Listening on non-loopback host "${HOST}". Ensure HTTPS (e.g. Heroku, Cloudflare Tunnel, or reverse proxy) in production.`);
}

const apiKeyBuf = hasValidApiKey ? Buffer.from(API_KEY, 'utf8') : null;

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function shouldUseSecureCookie(req) {
  if (COOKIE_SECURE_MODE === 'true' || COOKIE_SECURE_MODE === '1') return true;
  if (COOKIE_SECURE_MODE === 'false' || COOKIE_SECURE_MODE === '0') return false;
  return Boolean(req.secure);
}

function setSessionCookie(req, res, sid, maxAgeSec) {
  const parts = [
    `${SESSION_COOKIE}=${sid}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (shouldUseSecureCookie(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

const db = DATABASE_URL ? new PostgresStorage({ databaseUrl: DATABASE_URL, env: process.env }) : null;

const sessions = new Map(); // sha256(sid) -> { csrfToken, createdAt, lastSeen, lastPersisted }
const loginAttempts = new Map(); // ip -> { times: number[], lockedUntil: number }

function hashSessionId(sid) {
  return crypto.createHash('sha256').update(sid).digest('hex');
}

async function hydrateSessions() {
  if (!db) return;
  const minLastSeen = Date.now() - SESSION_TTL_MS;
  const rows = await db.loadSessions(minLastSeen, MAX_SESSIONS);
  for (const r of rows) {
    if (r.sidHash && r.csrfToken) {
      sessions.set(r.sidHash, {
        csrfToken: r.csrfToken,
        createdAt: r.createdAt || r.lastSeen,
        lastSeen: r.lastSeen,
        lastPersisted: r.lastSeen,
      });
    }
  }
}

function pruneSessions() {
  const now = Date.now();
  const removed = [];
  for (const [sidHash, s] of sessions) {
    if (now - s.lastSeen > SESSION_TTL_MS) {
      sessions.delete(sidHash);
      removed.push(sidHash);
    }
  }
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) {
      sessions.delete(oldest);
      removed.push(oldest);
    } else {
      break;
    }
  }
  if (db && removed.length) {
    for (const sidHash of removed) {
      db.deleteSession(sidHash).catch((err) => console.warn('[pg] session prune error:', err?.message || err));
    }
  }
}

function getSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies[SESSION_COOKIE];
  if (!sid || !/^[0-9a-f]{64}$/.test(sid)) return null;
  const sidHash = hashSessionId(sid);
  const sess = sessions.get(sidHash);
  if (!sess) return null;
  const now = Date.now();
  if (now - sess.lastSeen > SESSION_TTL_MS) {
    sessions.delete(sidHash);
    if (db) db.deleteSession(sidHash).catch(() => {});
    return null;
  }
  sess.lastSeen = now;
  if (db && now - (sess.lastPersisted || 0) >= SESSION_TOUCH_INTERVAL_MS) {
    sess.lastPersisted = now;
    db.touchSession(sidHash, now).catch((err) => console.warn('[pg] session touch error:', err?.message || err));
  }
  return { sidHash, ...sess };
}

function createSession() {
  pruneSessions();
  const sid = crypto.randomBytes(32).toString('hex');
  const sidHash = hashSessionId(sid);
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  sessions.set(sidHash, { csrfToken, createdAt: now, lastSeen: now, lastPersisted: now });
  if (db) {
    db.upsertSession({ sidHash, csrfToken, createdAt: now, lastSeen: now }).catch((err) => {
      console.warn('[pg] session save error:', err?.message || err);
    });
  }
  return { sid, csrfToken };
}

function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function checkLoginLockout(ip) {
  const rec = loginAttempts.get(ip);
  if (!rec) return 0;
  const rem = rec.lockedUntil - Date.now();
  return rem > 0 ? Math.ceil(rem / 1000) : 0;
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip) || { times: [], lockedUntil: 0 };
  rec.times = rec.times.filter((t) => now - t < LOGIN_WINDOW_MS);
  rec.times.push(now);
  if (rec.times.length >= LOGIN_MAX_ATTEMPTS) {
    rec.lockedUntil = now + LOGIN_LOCKOUT_MS;
    rec.times = [];
  }
  loginAttempts.set(ip, rec);
  if (loginAttempts.size > 500) {
    for (const [k, v] of loginAttempts) {
      if (v.lockedUntil < now && v.times.every((t) => now - t >= LOGIN_WINDOW_MS)) {
        loginAttempts.delete(k);
      }
    }
  }
  return rec.lockedUntil > now ? Math.ceil((rec.lockedUntil - now) / 1000) : 0;
}

function clearFailedLogins(ip) {
  loginAttempts.delete(ip);
}

function isApiKeyValid(req) {
  if (!apiKeyBuf) return false;
  const provided = req.get('X-API-Key') || '';
  if (!provided) return false;
  const providedBuf = Buffer.from(provided, 'utf8');
  return providedBuf.length === apiKeyBuf.length && crypto.timingSafeEqual(providedBuf, apiKeyBuf);
}

function requireAuth(req, res, next) {
  if (isApiKeyValid(req)) {
    req.authMode = 'apikey';
    return next();
  }
  const sess = getSession(req);
  if (!sess) {
    return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' });
  }
  req.authMode = 'session';
  req.session = sess;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const token = req.get('X-CSRF-Token') || '';
    if (!timingSafeEqualStr(token, sess.csrfToken)) {
      return res.status(403).json({ ok: false, error: 'Invalid or expired CSRF token.' });
    }
  }
  return next();
}

const aiService = new AIService({ dataDir: DATA_DIR, env: process.env, db });

function isChatAiAutoReplyActive(targetJid) {
  const s = aiService.settings;
  if (isGroupJid(targetJid) && !s.groupReplyEnabled) return false;
  if (s.alwaysReplyAll) return !bridge.store.isChatAiPaused(targetJid);
  return bridge.store.getChatAiMode(targetJid) === 'ai';
}

const bridge = new WhatsAppBridge({
  authDir: AUTH_DIR,
  dataDir: DATA_DIR,
  db,
  logLevel: LOG_LEVEL,
  syncFullHistory: SYNC_FULL_HISTORY,
  onIncomingMessage: async ({ jid, record, rawType }) => {
    if (!jid || !record) return;
    const isSelf = bridge.user?.id === jid || (bridge.user?.lid && bridge.user.lid === jid);
    const isGroup = isGroupJid(jid);
    const senderIsSelf = Boolean(
      isGroup &&
      record.participant &&
      (record.participant === bridge.user?.id || (bridge.user?.lid && record.participant === bridge.user.lid))
    );
    if (senderIsSelf) return;

    const perChatMode = bridge.store.getChatAiMode(jid);
    const aiActive = isChatAiAutoReplyActive(jid);
    if (isSelf) {
      if (perChatMode === 'ai') {
        aiService.recordActivity({ status: 'skipped', jid, detail: 'Self-chat is never auto-replied.' });
        bridge.store.bumpRevision();
      }
      return;
    }
    if (!aiActive) {
      if (isGroup && !aiService.settings.groupReplyEnabled && aiService.settings.globalEnabled && !aiService.settings.alwaysReplyAll && perChatMode === 'ai') {
        aiService.recordActivity({ status: 'skipped', jid, detail: 'Group AI reply is disabled in AI Settings.' });
        bridge.store.bumpRevision();
      }
      return;
    }
    if (rawType && rawType !== 'notify') {
      aiService.recordActivity({ status: 'skipped', jid, detail: `Ignored non-realtime event (${rawType}).` });
      bridge.store.bumpRevision();
      return;
    }
    const hasText = Boolean(record.text && record.text.trim());
    const isMediaForwardAllowed = Boolean(
      aiService.isRecordMediaForwardEnabled(record.type) &&
      record.media
    );
    if (!hasText && !isMediaForwardAllowed) {
      const reason = ['ptt', 'audio'].includes(record.type)
        ? 'Incoming WhatsApp voice/audio forwarding is OFF in AI Settings.'
        : (['image', 'video', 'sticker', 'document'].includes(record.type)
          ? `Incoming WhatsApp media (${record.type}) forwarding is OFF in AI Settings.`
          : `Ignored non-text message (${record.type}).`);
      aiService.recordActivity({ status: 'skipped', jid, detail: reason });
      bridge.store.bumpRevision();
      return;
    }
    if (record.edited) {
      return;
    }
    await aiService.handleIncomingForAutoReply({
      jid,
      record,
      getHistory: (targetJid) => bridge.store.loadMessages(targetJid),
      getMedia: async (targetJid, msgId) => {
        const media = await bridge.getMedia({ jid: targetJid, id: msgId });
        if (!media) return null;
        const maxBytes = 25 * 1024 * 1024;
        if (media.size && media.size > maxBytes) {
          const err = new Error('Incoming media exceeds 25 MB AI upload limit.');
          err.statusCode = 413;
          throw err;
        }
        const buffer = media.buffer
          ? media.buffer
          : (media.filePath ? await fs.promises.readFile(media.filePath) : null);
        if (!buffer || !buffer.length || buffer.length > maxBytes) return null;
        return {
          buffer,
          mimetype: media.mimetype || 'application/octet-stream',
          fileName: media.fileName || `media-${msgId}.bin`,
        };
      },
      getChatContext: (targetJid) => bridge.store.getChatAiContext(targetJid),
      updateChatContext: (targetJid, patch) => bridge.store.updateChatAiStudioState(targetJid, patch),
      updateMetaAiContext: (targetJid, patch) => bridge.store.updateChatMetaAiState(targetJid, patch),
      ensureGeminiSessionId: (targetJid) => bridge.store.ensureChatGeminiSessionId(targetJid),
      isChatEnabled: (targetJid) => isChatAiAutoReplyActive(targetJid),
      sendReply: async (targetJid, text, quotedId) => {
        await bridge.sendMessage({ to: targetJid, text, quotedId });
      },
      sendMedia: async (targetJid, buffer, fileName, mimetype, caption, quotedId) => {
        await bridge.sendMedia({ to: targetJid, buffer, fileName, mimetype, caption, quotedId });
      },
      onEvent: () => bridge.store.bumpRevision(),
    });
  },
});

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) {
  app.set('trust proxy', 1);
}
const defaultJsonParser = express.json({ limit: '64kb' });
const aiSettingsJsonParser = express.json({ limit: '50mb' });
app.use((req, res, next) => {
  if (req.path === '/api/ai/settings' || req.path === '/api/ai/settings/') return next();
  return defaultJsonParser(req, res, next);
});

app.use((_req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'"
  );
  next();
});

// Minimal unauthenticated liveness endpoint
app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

// Browser authentication endpoints
app.get('/auth/me', (req, res) => {
  const sess = getSession(req);
  if (sess) {
    return res.json({
      ok: true,
      authenticated: true,
      csrfToken: sess.csrfToken,
      appName: APP_NAME,
      loginConfigured: hasValidLoginHash,
    });
  }
  return res.json({
    ok: true,
    authenticated: false,
    csrfToken: null,
    appName: APP_NAME,
    loginConfigured: hasValidLoginHash,
  });
});

app.post('/auth/login', async (req, res) => {
  if (!hasValidLoginHash) {
    return res.status(503).json({
      ok: false,
      error: 'Dashboard password is not configured. Set LOGIN_PASSWORD_HASH (or LOGIN_PASSWORD) in your environment.',
    });
  }
  const ip = clientIp(req);
  const lockedSec = checkLoginLockout(ip);
  if (lockedSec > 0) {
    return res.status(429).json({
      ok: false,
      error: `Too many failed attempts. Try again in ${lockedSec} seconds.`,
    });
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password || password.length > 512) {
    return res.status(400).json({ ok: false, error: 'Password is required.' });
  }
  let valid = false;
  try {
    valid = await bcrypt.compare(password, normalizedLoginHash);
  } catch {
    valid = false;
  }
  if (!valid) {
    const newLock = recordFailedLogin(ip);
    if (newLock > 0) {
      return res.status(429).json({ ok: false, error: `Too many failed attempts. Locked for ${newLock} seconds.` });
    }
    return res.status(401).json({ ok: false, error: 'Incorrect password.' });
  }
  clearFailedLogins(ip);
  const { sid, csrfToken } = createSession();
  setSessionCookie(req, res, sid, Math.floor(SESSION_TTL_MS / 1000));
  return res.json({
    ok: true,
    authenticated: true,
    csrfToken,
    appName: APP_NAME,
  });
});

app.post('/auth/logout', (req, res) => {
  const sess = getSession(req);
  if (sess) {
    const token = req.get('X-CSRF-Token') || '';
    if (!timingSafeEqualStr(token, sess.csrfToken)) {
      return res.status(403).json({ ok: false, error: 'Invalid or expired CSRF token.' });
    }
    sessions.delete(sess.sidHash);
    if (db) {
      db.deleteSession(sess.sidHash).catch((err) => console.warn('[pg] session delete error:', err?.message || err));
    }
  }
  setSessionCookie(req, res, '', 0);
  return res.json({ ok: true });
});

// Serve standalone HTML/CSS/JS frontend from public/
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR, {
    dotfiles: 'deny',
    index: 'index.html',
    etag: false,
    maxAge: 0,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-cache');
    },
  }));
}

function buildContentDisposition(rawFileName, baseMime, forceDownload) {
  const rawName = String(rawFileName || 'file.bin').replace(/[\r\n\0\\/]+/g, '_').slice(0, 180) || 'file.bin';
  const safeName = rawName.replace(/[^\x20-\x7e]+/g, '_').replace(/["\\;]+/g, '_').trim().slice(0, 120) || 'file.bin';
  const encodedName = encodeURIComponent(rawName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const inlineAllowed = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif',
    'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/webm',
    'video/mp4', 'video/webm',
  ]);
  const disposition = forceDownload || !inlineAllowed.has(baseMime) ? 'attachment' : 'inline';
  return `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodedName}`;
}

function guessMimeFromName(fileName, provided) {
  const clean = String(provided || '').split(';')[0].trim().toLowerCase();
  if (clean && clean !== 'application/octet-stream' && /^[a-z0-9.+\/-]+$/.test(clean)) {
    return clean;
  }
  const ext = path.extname(String(fileName || '')).slice(1).toLowerCase();
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', '3gp': 'video/3gpp',
    mp3: 'audio/mpeg', ogg: 'audio/ogg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac',
    pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return map[ext] || 'application/octet-stream';
}

// All API endpoints require session cookie (+ CSRF on writes) OR X-API-Key
const api = express.Router();
api.use(requireAuth);

api.get('/status', (_req, res) => {
  res.json({ ok: true, data: bridge.getStatus() });
});

api.post('/connect', async (_req, res) => {
  try {
    await bridge.connect({ resetErrors: true });
    res.json({ ok: true, data: bridge.getStatus() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Failed to connect' });
  }
});

api.post('/pair-code', async (req, res) => {
  try {
    const phone = String(req.body?.phone || '');
    const result = await bridge.requestPairingCode(phone);
    res.json({ ok: true, data: result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Failed to request pairing code' });
  }
});

api.post('/logout', async (req, res) => {
  try {
    const clearMessages = req.body?.clearMessages !== false;
    const reconnect = req.body?.reconnect !== false;
    await bridge.logout({ clearMessages, reconnect });
    res.json({ ok: true, data: bridge.getStatus() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Failed to logout' });
  }
});

api.get('/chats', (req, res) => {
  const search = typeof req.query.search === 'string' ? req.query.search : '';
  const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
  const limit = Number(req.query.limit || 200);
  const chats = bridge.store.getChats({ search, filter, limit: Number.isFinite(limit) ? limit : 200 });
  res.json({ ok: true, data: { chats, revision: bridge.store.revision } });
});

api.get('/messages', (req, res) => {
  const jid = typeof req.query.jid === 'string' ? req.query.jid.trim() : '';
  if (!jid) {
    return res.status(400).json({ ok: false, error: 'Missing jid parameter' });
  }
  const limit = Number(req.query.limit || 100);
  const data = bridge.store.getMessages(jid, { limit: Number.isFinite(limit) ? limit : 100 });
  return res.json({ ok: true, data: { ...data, revision: bridge.store.revision } });
});

api.get('/media', async (req, res) => {
  const jid = typeof req.query.jid === 'string' ? req.query.jid.trim() : '';
  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  const imgRaw = typeof req.query.img === 'string' && req.query.img.trim() !== '' ? req.query.img.trim() : null;
  let imgIndex = null;
  if (imgRaw !== null) {
    if (!/^\d+$/.test(imgRaw)) {
      return res.status(400).json({ ok: false, error: 'Invalid img index' });
    }
    imgIndex = Number(imgRaw);
  }
  if (!jid || !id) {
    return res.status(400).json({ ok: false, error: 'Missing jid or id parameter' });
  }
  try {
    const media = await bridge.getMedia({ jid, id, imgIndex });
    const forceDownload = req.query.download === '1' || req.query.download === 'true';
    const baseMime = String(media.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const headers = {
      'Content-Type': media.mimetype || 'application/octet-stream',
      'Content-Disposition': buildContentDisposition(media.fileName, baseMime, forceDownload),
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    };
    if (media.filePath) {
      return res.sendFile(path.resolve(media.filePath), { headers, dotfiles: 'deny' }, (err) => {
        if (err && !res.headersSent) {
          res.status(err.statusCode || 500).json({ ok: false, error: 'Could not stream media' });
        }
      });
    }
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.setHeader('Content-Length', String(media.buffer.length));
    return res.status(200).send(media.buffer);
  } catch (err) {
    const code = Number(err?.statusCode) || 500;
    return res.status(code).json({ ok: false, error: err?.message || 'Could not load media' });
  }
});

api.post('/media/recover', async (req, res) => {
  const jid = String(req.body?.jid || '').trim();
  const id = String(req.body?.id || '').trim();
  if (!jid || !id) {
    return res.status(400).json({ ok: false, error: 'Missing jid or id' });
  }
  try {
    const result = await bridge.recoverMediaMetadata(jid, id);
    return res.json({ ok: true, data: { ...result, revision: bridge.store.revision } });
  } catch (err) {
    const code = Number(err?.statusCode) || 500;
    return res.status(code).json({ ok: false, error: err?.message || 'Could not fetch media from phone' });
  }
});

api.post('/chats/history', async (req, res) => {
  const jid = String(req.body?.jid || '').trim();
  const count = Number(req.body?.count || 50);
  if (!jid) {
    return res.status(400).json({ ok: false, error: 'Missing jid' });
  }
  try {
    const result = await bridge.loadOlderMessages(jid, count);
    return res.json({ ok: true, data: { ...result, revision: bridge.store.revision } });
  } catch (err) {
    const code = Number(err?.statusCode) || 500;
    return res.status(code).json({ ok: false, error: err?.message || 'Could not load older messages' });
  }
});

api.post('/chats/open', async (req, res) => {
  try {
    const target = String(req.body?.to || req.body?.phone || '');
    const result = await bridge.openChat(target);
    res.json({ ok: true, data: result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Could not open chat' });
  }
});

api.post('/chats/read', (req, res) => {
  const jid = String(req.body?.jid || '').trim();
  if (!jid) {
    return res.status(400).json({ ok: false, error: 'Missing jid' });
  }
  bridge.store.markChatRead(jid);
  return res.json({ ok: true, data: { revision: bridge.store.revision } });
});

api.post('/chats/mode', (req, res) => {
  const jid = String(req.body?.jid || '').trim();
  const mode = String(req.body?.mode || '').trim().toLowerCase();
  if (!jid || (mode !== 'human' && mode !== 'ai')) {
    return res.status(400).json({ ok: false, error: 'Provide jid and mode ("human" or "ai").' });
  }
  try {
    const pub = aiService.getPublicSettings();
    const saved = bridge.store.setChatAiMode(jid, mode, { alwaysReplyAll: pub.alwaysReplyAll });
    const resolvedJid = bridge.store.resolveJid(jid);
    if (saved === 'ai' && pub.aiProvider === 'gemini') {
      bridge.store.ensureChatGeminiSessionId(resolvedJid);
    }
    return res.json({
      ok: true,
      data: {
        jid: resolvedJid,
        mode: saved,
        aiManualHuman: bridge.store.isChatAiPaused(resolvedJid),
        aiProvider: pub.aiProvider,
        globalEnabled: pub.globalEnabled,
        alwaysReplyAll: pub.alwaysReplyAll,
        groupReplyEnabled: pub.groupReplyEnabled,
        hasGeminiKey: pub.hasGeminiKey,
        hasActiveProviderConfig: pub.hasActiveProviderConfig,
        aiContext: bridge.store.getMessages(resolvedJid, { limit: 1 }).chat.aiContext,
        revision: bridge.store.revision,
      },
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not update chat mode.' });
  }
});

api.post('/chats/ai-reset', (req, res) => {
  const jid = String(req.body?.jid || '').trim();
  const scopeRaw = String(req.body?.scope || 'all').trim().toLowerCase();
  const scope = ['all', 'gemini', 'aistudio', 'metaai'].includes(scopeRaw) ? scopeRaw : 'all';
  if (!jid) {
    return res.status(400).json({ ok: false, error: 'Missing jid.' });
  }
  try {
    const resolvedJid = bridge.store.resolveJid(jid);
    aiService.clearChatContextRuntime(resolvedJid);
    const aiContext = bridge.store.resetChatAiContext(resolvedJid, { scope });
    aiService.recordActivity({
      status: 'skipped',
      jid: resolvedJid,
      detail: `AI context reset (${scope}). Next message starts a fresh thread.`,
    });
    bridge.store.bumpRevision();
    return res.json({
      ok: true,
      data: {
        jid: resolvedJid,
        scope,
        aiContext,
        revision: bridge.store.revision,
      },
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message || 'Could not reset AI context.' });
  }
});

api.post('/messages/send', async (req, res) => {
  try {
    const to = String(req.body?.to || req.body?.jid || req.body?.phone || '');
    const text = String(req.body?.text || '');
    const quotedId = req.body?.quotedId ? String(req.body.quotedId) : null;
    const result = await bridge.sendMessage({ to, text, quotedId });
    res.json({ ok: true, data: { ...result, revision: bridge.store.revision } });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Failed to send message' });
  }
});

function decodeB64Header(val, fallback = '') {
  if (!val || typeof val !== 'string') return fallback;
  try {
    return Buffer.from(val.trim(), 'base64').toString('utf8');
  } catch {
    return fallback;
  }
}

api.post(
  '/messages/send-media',
  express.raw({ type: '*/*', limit: '25mb' }),
  async (req, res) => {
    try {
      const to = typeof req.query.to === 'string' ? req.query.to.trim() : '';
      const quotedId = typeof req.query.quotedId === 'string' && req.query.quotedId.trim()
        ? req.query.quotedId.trim()
        : null;
      const asDocument = req.query.asDocument === '1' || req.query.asDocument === 'true';
      const fileName = decodeB64Header(req.get('X-File-Name-B64'), 'file');
      const caption = decodeB64Header(req.get('X-Caption-B64'), '');
      const mimetype = guessMimeFromName(fileName, req.get('X-File-Mime'));
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

      const result = await bridge.sendMedia({
        to,
        buffer,
        fileName,
        mimetype,
        caption,
        quotedId,
        asDocument,
      });
      return res.json({ ok: true, data: { ...result, revision: bridge.store.revision } });
    } catch (err) {
      const code = Number(err?.statusCode) || 400;
      return res.status(code).json({ ok: false, error: err?.message || 'Failed to send file' });
    }
  }
);

// AI settings & test routes (Google Gemini API)
api.get('/ai/settings', (_req, res) => {
  res.json({ ok: true, data: aiService.getPublicSettings() });
});

api.post('/ai/settings', aiSettingsJsonParser, async (req, res) => {
  try {
    const prevAlwaysReplyAll = Boolean(aiService.settings.alwaysReplyAll);
    const prevGroupReplyEnabled = Boolean(aiService.settings.groupReplyEnabled);
    const updated = await aiService.updateSettings(req.body || {});
    if (!prevAlwaysReplyAll && updated.alwaysReplyAll) {
      bridge.store.clearAllAiManualHuman();
    }
    if (prevAlwaysReplyAll !== updated.alwaysReplyAll || prevGroupReplyEnabled !== updated.groupReplyEnabled) {
      bridge.store.bumpRevision();
    }
    res.json({ ok: true, data: updated });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Could not save AI settings.' });
  }
});

api.post('/ai/test', async (req, res) => {
  try {
    const result = await aiService.testConnection({
      provider: typeof req.body?.aiProvider === 'string' ? req.body.aiProvider : undefined,
      apiKey: typeof req.body?.geminiApiKey === 'string' ? req.body.geminiApiKey : '',
      model: typeof req.body?.aiModel === 'string' ? req.body.aiModel : '',
      thinkingLevel: typeof req.body?.thinkingLevel === 'string' ? req.body.thinkingLevel : undefined,
      googleSearch: typeof req.body?.googleSearch === 'boolean' ? req.body.googleSearch : undefined,
      aiStudioUrl: typeof req.body?.aiStudioUrl === 'string' ? req.body.aiStudioUrl : '',
      aiStudioApiKey: typeof req.body?.aiStudioApiKey === 'string' ? req.body.aiStudioApiKey : '',
      aiStudioModel: typeof req.body?.aiStudioModel === 'string' ? req.body.aiStudioModel : '',
      metaAiUrl: typeof req.body?.metaAiUrl === 'string' ? req.body.metaAiUrl : '',
      metaAiApiKey: typeof req.body?.metaAiApiKey === 'string' ? req.body.metaAiApiKey : '',
      metaAiMode: typeof req.body?.metaAiMode === 'string' ? req.body.metaAiMode : '',
      runPromptTest: req.body?.runPromptTest === true,
      prompt: typeof req.body?.prompt === 'string' ? req.body.prompt : 'Hi',
    });
    res.json({ ok: true, data: result, settings: aiService.getPublicSettings() });
  } catch (err) {
    const code = Number(err?.statusCode) || 502;
    res.status(code).json({
      ok: false,
      error: err?.message || 'AI test failed.',
      settings: aiService.getPublicSettings(),
    });
  }
});

api.post('/ai/metaai-cookies', async (req, res) => {
  try {
    const data = await aiService.updateMetaAiRemoteCookies({
      metaAiUrl: typeof req.body?.metaAiUrl === 'string' ? req.body.metaAiUrl : '',
      metaAiApiKey: typeof req.body?.metaAiApiKey === 'string' ? req.body.metaAiApiKey : '',
      cookiesRaw: typeof req.body?.cookiesRaw === 'string' ? req.body.cookiesRaw : '',
    });
    res.json({ ok: true, data, settings: aiService.getPublicSettings() });
  } catch (err) {
    const code = Number(err?.statusCode) || 400;
    res.status(code).json({
      ok: false,
      error: err?.message || 'Failed updating Meta AI server cookies.',
      settings: aiService.getPublicSettings(),
    });
  }
});

app.use('/api', api);

app.use((err, req, res, _next) => {
  if (err?.type === 'entity.too.large') {
    const reqUrl = String(req?.originalUrl || req?.path || '');
    const isMediaUpload = reqUrl.startsWith('/api/messages/send-media');
    const isAiSettings = reqUrl.startsWith('/api/ai/settings');
    return res.status(413).json({
      ok: false,
      error: isMediaUpload
        ? 'File exceeds 25 MB limit'
        : (isAiSettings ? 'AI settings payload exceeds 50 MB limit.' : 'Request body is too large (max 64 KB).'),
    });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'Invalid JSON body' });
  }
  return res.status(500).json({ ok: false, error: 'Internal bridge error' });
});

if (db) {
  await db.initSchema();
  console.log('[bridge] Storage: PostgreSQL (DATABASE_URL configured)');
} else {
  console.log(`[bridge] Storage: local filesystem (${DATA_DIR})`);
}
await aiService.hydrate();
await bridge.init();
await hydrateSessions();

const server = app.listen(PORT, HOST, () => {
  const displayHost = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  console.log(`[bridge] Listening on http://${HOST}:${PORT} (open http://${displayHost}:${PORT})`);
  bridge.connect({ resetErrors: true }).catch((err) => {
    console.error('[bridge] Initial connect error:', err.message);
  });
});

let exiting = false;
async function handleExit(signal) {
  if (exiting) return;
  exiting = true;
  console.log(`[bridge] Received ${signal}, shutting down...`);
  const forceTimer = setTimeout(() => process.exit(0), 10000);
  forceTimer.unref();
  try {
    server.close();
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  } catch {
    // ignore
  }
  try {
    await bridge.shutdown();
  } catch (err) {
    console.error('[bridge] shutdown error:', err?.message || err);
  }
  try {
    if (db) await db.close();
  } catch (err) {
    console.error('[pg] close error:', err?.message || err);
  }
  clearTimeout(forceTimer);
  process.exit(0);
}

process.on('SIGINT', () => { handleExit('SIGINT'); });
process.on('SIGTERM', () => { handleExit('SIGTERM'); });
