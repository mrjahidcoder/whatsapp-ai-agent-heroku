import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  generateWAMessage,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { ChatStore, isAllowedCdnUrl, isBotJid, isGroupJid, isIgnoredJid, jidToPhone, stripDevice } from './store.js';
import { usePgAuthState } from './pg.js';

const MAX_RAW_CACHE = 500;
const MAX_IDLE_QR_RETRIES = 3;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024; // 25 MB upload cap
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100 MB download cap
const MAX_BOT_DEBUG_BYTES = 250 * 1024;
const SAFE_INLINE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

function sniffMimeFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.length >= 6) {
    const g = buf.toString('ascii', 0, 6);
    if (g === 'GIF87a' || g === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12).toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand.startsWith('mp4') || brand === 'isom' || brand === 'iso2' || brand === 'm4v ' || brand === 'qt  ') {
      return 'video/mp4';
    }
    if (brand === 'm4a ') return 'audio/mp4';
  }
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '%PDF-') {
    return 'application/pdf';
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return 'video/webm';
  }
  if (buf.toString('ascii', 0, 4) === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2))) {
    return 'audio/mpeg';
  }
  if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) {
    return 'application/zip';
  }
  return null;
}

function redactForDebug(obj, depth = 0) {
  if (obj === null || obj === undefined) return obj;
  if (depth > 18) return '<deep>';
  if (Buffer.isBuffer(obj) || obj instanceof Uint8Array) return `<bytes:${obj.length}>`;
  if (typeof obj === 'string') {
    if (/^https?:\/\//i.test(obj) || obj.startsWith('/v/')) {
      const [base, qs] = obj.split('?');
      return qs ? `${base}?<qs:${qs.length}>` : base;
    }
    return obj.length > 220 ? `${obj.slice(0, 180)}...<len:${obj.length}>` : obj;
  }
  if (typeof obj !== 'object') return obj;
  if (typeof obj.toNumber === 'function') return obj.toNumber();
  if (Array.isArray(obj)) return obj.slice(0, 12).map((x) => redactForDebug(x, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
    if (/secret|media_?key|enc_?key|key$|sha256|token|signature|cert|hash|hmac/i.test(k)) {
      out[k] = `<redacted:${v.length ?? 'obj'}>`;
    } else if (k === 'jpegThumbnail' || /thumb/i.test(k)) {
      out[k] = `<thumb:${v.length ?? 0}>`;
    } else if ((k === 'data' || k === 'gzipData') && (Buffer.isBuffer(v) || v instanceof Uint8Array)) {
      try {
        const raw = k === 'gzipData' ? zlib.gunzipSync(v) : Buffer.from(v);
        out[k] = redactForDebug(JSON.parse(raw.toString('utf8')), depth + 1);
      } catch {
        out[k] = `<${k}:${v.length}>`;
      }
    } else {
      out[k] = redactForDebug(v, depth + 1);
    }
  }
  return out;
}

function defaultMimeForType(type) {
  const map = {
    image: 'image/jpeg',
    sticker: 'image/webp',
    video: 'video/mp4',
    ptt: 'audio/ogg; codecs=opus',
    audio: 'audio/mpeg',
    document: 'application/octet-stream',
  };
  return map[type] || 'application/octet-stream';
}

function extForMime(mime) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  const map = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'text/csv': 'csv',
    'application/json': 'json',
    'application/zip': 'zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  };
  return map[base] || 'bin';
}

export function normalizePhone(input) {
  if (typeof input !== 'string') return '';
  return input.replace(/\D/g, '');
}

export function isValidPhone(digits) {
  return /^\d{7,15}$/.test(digits);
}

export function normalizeTargetJid(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed.includes('@')) {
    const cleaned = stripDevice(trimmed);
    if (isIgnoredJid(cleaned)) return null;
    if (/^[A-Za-z0-9._-]+@(s\.whatsapp\.net|g\.us|lid|bot)$/.test(cleaned)) {
      return cleaned;
    }
    return null;
  }
  const digits = normalizePhone(trimmed);
  if (!isValidPhone(digits)) return null;
  return `${digits}@s.whatsapp.net`;
}

export class WhatsAppBridge {
  constructor({ authDir, dataDir, logLevel = 'warn', syncFullHistory = false, onIncomingMessage = null, db = null }) {
    this.authDir = authDir;
    this.dataDir = dataDir;
    this.db = db || null;
    this.pgHasCreds = false;
    this.syncFullHistory = Boolean(syncFullHistory);
    this.onIncomingMessage = typeof onIncomingMessage === 'function' ? onIncomingMessage : null;
    this.logger = pino({ level: logLevel });
    this.store = new ChatStore(dataDir, { db: this.db });

    this.sock = null;
    this.connectSeq = 0;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.idleQrRetries = 0;
    this.isShuttingDown = false;
    this.isConnecting = false;
    this.pairingInProgress = false;

    this.status = 'disconnected'; // disconnected | connecting | qr | pairing | connected | logged_out
    this.qrText = null;
    this.qrDataUrl = null;
    this.qrUpdatedAt = 0;
    this.pairingCode = null;
    this.pairingPhone = null;
    this.pairingUpdatedAt = 0;
    this.user = null;
    this.lastError = null;
    this.connectedAt = 0;
    this.syncProgress = null;

    this.rawMessages = new Map();
    this.rawMessagesById = new Map();
    this.botPersonas = new Map();
    this.mediaDir = path.join(dataDir, 'media');
    this.botDebugPath = path.join(dataDir, 'bot-debug.jsonl');
    this.mediaInFlight = new Map();
    this.mediaWaiters = new Map();
    this.historyWaiters = new Map();
    this.qrReadyWaiters = [];
  }

  notifyMediaWaiters(msgId) {
    if (!msgId) return;
    const set = this.mediaWaiters.get(msgId);
    if (!set) return;
    this.mediaWaiters.delete(msgId);
    for (const fn of set) {
      try { fn(true); } catch {}
    }
  }

  notifyHistoryWaiters(jid) {
    if (!jid) return;
    const canonical = this.store.resolveJid(jid);
    const set = this.historyWaiters.get(canonical);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try { fn(); } catch {}
    }
  }

  ensureMetaAiChatIfPresent() {
    const hasAnyBot =
      Array.from(this.store.contacts.keys()).some((j) => isBotJid(j)) ||
      Array.from(this.store.chats.keys()).some((j) => isBotJid(j));
    if (!hasAnyBot && this.store.chats.has('13135550002@s.whatsapp.net')) {
      this.store.upsertContact('867051314767696@bot', { verifiedName: 'Meta AI' });
      this.store.ensureChat('867051314767696@bot');
    }
  }

  bump() {
    this.store.bumpRevision();
  }

  async init() {
    await this.store.hydrate();
    if (this.db) {
      this.pgHasCreds = await this.db.hasAuthCreds();
    }
  }

  hasSavedAuth() {
    if (this.db) return Boolean(this.pgHasCreds);
    return fs.existsSync(path.join(this.authDir, 'creds.json'));
  }

  cacheRawMessage(waMsg) {
    if (!waMsg?.key?.id || !waMsg?.message) return;
    const key = `${stripDevice(waMsg.key.remoteJid || '')}:${waMsg.key.id}`;
    this.rawMessages.set(key, waMsg);
    this.rawMessagesById.set(waMsg.key.id, waMsg);
    if (this.rawMessages.size > MAX_RAW_CACHE) {
      const oldestKey = this.rawMessages.keys().next().value;
      if (oldestKey !== undefined) this.rawMessages.delete(oldestKey);
    }
    if (this.rawMessagesById.size > MAX_RAW_CACHE) {
      const oldestId = this.rawMessagesById.keys().next().value;
      if (oldestId !== undefined) this.rawMessagesById.delete(oldestId);
    }
  }

  getCachedRawMessage(jid, id) {
    if (!id) return undefined;
    if (jid) {
      const exact = this.rawMessages.get(`${stripDevice(jid)}:${id}`);
      if (exact) return exact;
    }
    return this.rawMessagesById.get(id);
  }

  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  notifyQrWaiters(ok, err = null) {
    const waiters = this.qrReadyWaiters.splice(0, this.qrReadyWaiters.length);
    for (const w of waiters) {
      clearTimeout(w.timer);
      if (ok) w.resolve();
      else w.reject(err || new Error('Connection closed before pairing was ready.'));
    }
  }

  waitForSocketReady(timeoutMs = 15000) {
    if (this.sock && (this.status === 'qr' || this.status === 'pairing')) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.qrReadyWaiters.indexOf(waiter);
          if (idx !== -1) this.qrReadyWaiters.splice(idx, 1);
          reject(new Error('Timed out waiting for WhatsApp connection. Please click Reconnect and try again.'));
        }, timeoutMs),
      };
      this.qrReadyWaiters.push(waiter);
    });
  }

  async resolveWAVersion() {
    try {
      const result = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('version fetch timeout')), 6000)),
      ]);
      if (Array.isArray(result?.version) && result.version.length === 3) {
        return result.version;
      }
    } catch (err) {
      this.logger.warn({ err: err.message }, 'Using bundled WhatsApp Web version');
    }
    return undefined;
  }

  async connect({ resetErrors = true } = {}) {
    if (this.isShuttingDown) return;
    if (this.status === 'connected' && this.sock) return;

    this.clearReconnectTimer();
    const seq = ++this.connectSeq;
    this.isConnecting = true;

    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners();
        this.sock.end(new Error('Reconnecting'));
      } catch {
        // ignore old socket close errors
      }
      this.sock = null;
    }

    if (resetErrors) {
      this.lastError = null;
      this.idleQrRetries = 0;
    }

    this.status = 'connecting';
    this.qrText = null;
    this.qrDataUrl = null;
    if (!this.pairingInProgress) {
      this.pairingCode = null;
      this.pairingPhone = null;
    }
    this.bump();

    try {
      let state;
      let saveCreds;
      if (this.db) {
        ({ state, saveCreds } = await usePgAuthState(this.db, {
          BufferJSON,
          initAuthCreds,
          proto,
          onCredsSaved: () => {
            this.pgHasCreds = true;
          },
        }));
      } else {
        fs.mkdirSync(this.authDir, { recursive: true });
        ({ state, saveCreds } = await useMultiFileAuthState(this.authDir));
      }
      const version = await this.resolveWAVersion();

      if (seq !== this.connectSeq || this.isShuttingDown) return;

      const socketConfig = {
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.logger),
        },
        logger: this.logger,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: this.syncFullHistory,
        generateHighQualityLinkPreview: false,
        getMessage: async (key) => {
          const cached = this.getCachedRawMessage(key.remoteJid, key.id);
          return cached?.message;
        },
      };
      if (version) socketConfig.version = version;

      const sock = makeWASocket(socketConfig);
      this.sock = sock;
      this.isConnecting = false;

      sock.ev.on('creds.update', async () => {
        if (seq !== this.connectSeq) return;
        try {
          await saveCreds();
        } catch (err) {
          this.logger.error({ err: err.message }, 'Failed saving auth creds');
        }
      });

      sock.ev.on('connection.update', async (update) => {
        if (seq !== this.connectSeq) return;
        await this.handleConnectionUpdate(sock, update);
      });

      sock.ev.on('lid-mapping.update', (mapping) => {
        if (seq !== this.connectSeq) return;
        if (mapping?.lid && mapping?.pn) {
          this.store.registerLidMapping(mapping.lid, mapping.pn);
        }
      });

      sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, progress }) => {
        if (seq !== this.connectSeq) return;
        if (Array.isArray(lidPnMappings)) {
          for (const m of lidPnMappings) {
            if (m?.lid && m?.pn) this.store.registerLidMapping(m.lid, m.pn);
          }
        }
        if (Array.isArray(contacts)) {
          for (const c of contacts) {
            if (c?.id) this.store.upsertContact(c.id, c);
          }
        }
        if (Array.isArray(chats)) {
          for (const ch of chats) this.store.upsertChat(ch);
        }
        if (Array.isArray(messages)) {
          const touched = new Set();
          for (const msg of messages) {
            this.cacheRawMessage(msg);
            const saved = this.store.upsertWAMessage(msg, { isRealtime: false });
            if (saved?.jid) touched.add(saved.jid);
            if (saved?.id && (saved.media || saved.images?.length)) {
              this.notifyMediaWaiters(saved.id);
            }
          }
          for (const jid of touched) this.notifyHistoryWaiters(jid);
        }
        this.ensureMetaAiChatIfPresent();
        if (typeof progress === 'number') {
          this.syncProgress = progress;
          this.bump();
        }
      });

      sock.ev.on('contacts.upsert', (contacts) => {
        if (seq !== this.connectSeq) return;
        for (const c of contacts) {
          if (c?.id) this.store.upsertContact(c.id, c);
        }
      });

      sock.ev.on('contacts.update', (contacts) => {
        if (seq !== this.connectSeq) return;
        for (const c of contacts) {
          if (c?.id) this.store.upsertContact(c.id, c);
        }
      });

      sock.ev.on('chats.upsert', (chats) => {
        if (seq !== this.connectSeq) return;
        for (const ch of chats) this.store.upsertChat(ch);
      });

      sock.ev.on('chats.update', (updates) => {
        if (seq !== this.connectSeq) return;
        for (const u of updates) this.store.updateChat(u);
      });

      sock.ev.on('groups.upsert', (groups) => {
        if (seq !== this.connectSeq) return;
        for (const g of groups) {
          if (g?.id) this.store.upsertChat({ id: g.id, subject: g.subject, name: g.subject });
        }
      });

      sock.ev.on('groups.update', (updates) => {
        if (seq !== this.connectSeq) return;
        for (const g of updates) {
          if (g?.id) this.store.updateChat({ id: g.id, subject: g.subject, name: g.subject });
        }
      });

      sock.ev.on('messages.upsert', ({ messages, type }) => {
        if (seq !== this.connectSeq) return;
        const isRealtime = type === 'notify';
        for (const msg of messages) {
          this.cacheRawMessage(msg);
          const saved = this.store.upsertWAMessage(msg, { isRealtime });
          if (saved?.id && (saved.media || saved.images?.length)) {
            this.notifyMediaWaiters(saved.id);
          }
          if (
            saved &&
            !saved.fromMe &&
            !isGroupJid(saved.jid) &&
            !isBotJid(saved.jid) &&
            saved.jid !== '13135550002@s.whatsapp.net' &&
            this.onIncomingMessage
          ) {
            Promise.resolve(this.onIncomingMessage({ jid: saved.jid, record: saved, rawType: type })).catch((err) => {
              console.error('[ai] onIncomingMessage error:', err?.message || err);
            });
          }
          if (msg?.message && isBotJid(stripDevice(msg.key?.remoteJid || ''))) {
            const hasContainer = Boolean(saved?.text && saved.text.includes('container://'));
            const savedImages = saved?.images?.length || 0;
            const hasMeta = Boolean(msg.message.richResponseMessage || msg.message.messageContextInfo?.botMetadata);
            if (isRealtime && ((hasContainer && !savedImages) || (!saved && hasMeta))) {
              this.logBotDebug({
                event: 'upsert',
                id: msg.key?.id,
                fromMe: Boolean(msg.key?.fromMe),
                editTarget: msg.botEditTargetId || null,
                editType: msg.botEditType || null,
                savedType: saved?.type || null,
                savedImages,
                message: redactForDebug(msg.message),
              });
            }
            if (!saved) {
              const keys = Object.keys(msg.message).filter(
                (k) => k !== 'messageContextInfo' && k !== 'protocolMessage' && k !== 'senderKeyDistributionMessage'
              );
              if (keys.length) {
                console.warn(`[wa] Unparsed @bot message (${msg.key.id}) keys:`, keys.join(', '));
              }
            }
          }
        }
      });

      sock.ev.on('messages.update', (updates) => {
        if (seq !== this.connectSeq) return;
        for (const { key, update } of updates) {
          if (typeof update?.status === 'number') {
            this.store.updateMessageStatus(key, update.status);
          }
          if (update?.messageStubType === 1) {
            this.store.revokeMessage(key);
          }
          if (update?.message) {
            const saved = this.store.upsertWAMessage({
              key,
              message: update.message,
              messageTimestamp: update.messageTimestamp,
            }, { isRealtime: false });
            if (saved?.id && (saved.media || saved.images?.length)) {
              this.notifyMediaWaiters(saved.id);
            }
          }
        }
      });
    } catch (err) {
      if (seq !== this.connectSeq) return;
      this.isConnecting = false;
      this.status = 'disconnected';
      this.lastError = err?.message || 'Failed to initialize WhatsApp connection.';
      this.notifyQrWaiters(false, new Error(this.lastError));
      this.bump();
      this.scheduleReconnect(5000);
    }
  }

  async handleConnectionUpdate(sock, update) {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      this.qrText = qr;
      this.qrUpdatedAt = Date.now();
      this.lastError = null;
      try {
        this.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
      } catch (err) {
        this.logger.error({ err: err.message }, 'Failed rendering QR data URL');
      }
      if (!this.pairingCode) {
        this.status = 'qr';
      }
      this.notifyQrWaiters(true);
      this.bump();
    }

    if (connection === 'open') {
      this.reconnectAttempt = 0;
      this.idleQrRetries = 0;
      this.pairingInProgress = false;
      this.status = 'connected';
      this.qrText = null;
      this.qrDataUrl = null;
      this.pairingCode = null;
      this.pairingPhone = null;
      this.lastError = null;
      this.connectedAt = Date.now();

      const me = sock.user || {};
      const meJid = stripDevice(me.id || '');
      const meLid = stripDevice(me.lid || '');
      if (meJid && meLid) this.store.registerLidMapping(meLid, meJid);
      this.user = {
        id: meJid,
        lid: meLid || null,
        phone: jidToPhone(meJid),
        name: me.name || me.verifiedName || 'WhatsApp Account',
      };
      console.log(`[wa] Connected as ${this.user.name} (${this.user.phone || this.user.id})`);
      this.bump();

      // Hydrate group subjects so groups show names right away
      try {
        const groups = await sock.groupFetchAllParticipating();
        if (groups && typeof groups === 'object') {
          for (const g of Object.values(groups)) {
            if (g?.id) {
              this.store.upsertChat({
                id: g.id,
                subject: g.subject,
                name: g.subject,
              });
            }
          }
        }
      } catch (err) {
        this.logger.warn({ err: err.message }, 'Could not fetch participating groups');
      }

      // Ensure known @bot contacts (such as Meta AI) appear in the chat list / search
      for (const contactJid of this.store.contacts.keys()) {
        if (isBotJid(contactJid)) {
          this.store.ensureChat(contactJid);
        }
      }
      this.ensureMetaAiChatIfPresent();
      if (typeof sock.getBotListV2 === 'function') {
        try {
          const bots = await sock.getBotListV2();
          if (Array.isArray(bots)) {
            for (const bot of bots) {
              const bJid = stripDevice(bot?.jid || '');
              if (isBotJid(bJid)) {
                if (bot.personaId) this.botPersonas.set(bJid, String(bot.personaId));
                this.store.ensureChat(bJid);
              }
            }
          }
        } catch {
          // Optional lookup; ignore if account has no bot list
        }
      }
    }

    if (connection === 'close') {
      const statusCode =
        lastDisconnect?.error?.output?.statusCode ??
        lastDisconnect?.error?.data?.statusCode ??
        null;
      const reasonText = lastDisconnect?.error?.message || `Code ${statusCode ?? 'unknown'}`;
      const wasConnected = this.status === 'connected';
      const registered = Boolean(sock.authState?.creds?.registered);

      this.sock = null;
      this.qrText = null;
      this.qrDataUrl = null;
      this.user = null;

      if (this.isShuttingDown) {
        this.status = 'disconnected';
        this.bump();
        return;
      }

      if (statusCode === DisconnectReason.loggedOut) {
        console.log('[wa] Logged out from phone. Clearing session.');
        await this.removeAuthDir();
        this.status = 'logged_out';
        this.pairingCode = null;
        this.pairingPhone = null;
        this.pairingInProgress = false;
        this.lastError = 'Device was logged out from WhatsApp. Click "Reconnect" to link again.';
        this.notifyQrWaiters(false, new Error(this.lastError));
        this.bump();
        return;
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        this.status = 'disconnected';
        this.lastError = 'Session was replaced by another connection. Click "Reconnect" to resume here.';
        this.notifyQrWaiters(false, new Error(this.lastError));
        this.bump();
        return;
      }

      if (statusCode === DisconnectReason.badSession || statusCode === DisconnectReason.multideviceMismatch) {
        this.status = 'disconnected';
        this.lastError = `Session invalid (${reasonText}). Click "Logout / Reset Session" and link again.`;
        this.notifyQrWaiters(false, new Error(this.lastError));
        this.bump();
        return;
      }

      if (statusCode === DisconnectReason.restartRequired) {
        console.log('[wa] Restart required after pairing handshake — reconnecting...');
        this.status = 'connecting';
        this.lastError = null;
        this.bump();
        this.scheduleReconnect(600, { resetErrors: false });
        return;
      }

      // If no one scanned the QR / completed pairing, stop spinning after a few cycles
      if (!registered && !wasConnected) {
        this.idleQrRetries += 1;
        if (this.idleQrRetries >= MAX_IDLE_QR_RETRIES) {
          this.status = 'disconnected';
          this.pairingCode = null;
          this.pairingPhone = null;
          this.pairingInProgress = false;
          this.lastError = 'QR / pairing timed out. Click "Reconnect / New QR" when ready to scan.';
          this.notifyQrWaiters(false, new Error(this.lastError));
          this.bump();
          return;
        }
      }

      this.status = 'disconnected';
      this.lastError = `Disconnected (${reasonText}). Reconnecting...`;
      this.reconnectAttempt += 1;
      const delay = Math.min(30000, 1500 * Math.pow(2, Math.min(this.reconnectAttempt - 1, 4)));
      console.log(`[wa] Disconnected (${reasonText}). Retrying in ${delay}ms...`);
      this.bump();
      this.scheduleReconnect(delay, { resetErrors: false });
    }
  }

  scheduleReconnect(delayMs, opts = { resetErrors: false }) {
    if (this.isShuttingDown) return;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(opts).catch((err) => {
        console.error('[wa] Reconnect failed:', err.message);
      });
    }, delayMs);
  }

  async removeAuthDir() {
    if (this.db) {
      try {
        await this.db.clearAllAuth();
      } catch (err) {
        console.error('[wa] Failed to clear PostgreSQL auth state:', err.message);
      }
      this.pgHasCreds = false;
    }
    try {
      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      }
    } catch (err) {
      console.error('[wa] Failed to remove auth dir:', err.message);
    }
  }

  async requestPairingCode(rawPhone) {
    const digits = normalizePhone(rawPhone);
    if (!isValidPhone(digits)) {
      throw new Error('Enter a valid phone number with country code (digits only, e.g. 8801712345678).');
    }
    if (this.status === 'connected') {
      throw new Error('Already connected. Logout first to pair another device.');
    }

    // Pairing code requires a fresh, unregistered auth state
    this.pairingInProgress = true;
    this.pairingCode = null;
    this.pairingPhone = digits;
    this.lastError = null;
    this.idleQrRetries = 0;

    if (this.status === 'connecting' && this.sock) {
      await this.waitForSocketReady(15000);
    } else if (!this.sock || (this.status !== 'qr' && this.status !== 'pairing')) {
      if (this.hasSavedAuth() && !this.sock?.authState?.creds?.registered) {
        await this.removeAuthDir();
      }
      await this.connect({ resetErrors: true });
      await this.waitForSocketReady(15000);
    }

    if (!this.sock) {
      this.pairingInProgress = false;
      throw new Error('WhatsApp socket is not ready. Please try again.');
    }
    if (this.sock.authState?.creds?.registered) {
      this.pairingInProgress = false;
      throw new Error('A session is already saved. Click "Logout / Reset Session" first.');
    }

    try {
      const code = await this.sock.requestPairingCode(digits);
      const clean = String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (!clean) throw new Error('WhatsApp returned an empty pairing code.');
      const formatted = clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
      this.pairingCode = formatted;
      this.pairingPhone = digits;
      this.pairingUpdatedAt = Date.now();
      this.status = 'pairing';
      this.bump();
      return { code: formatted, rawCode: clean, phone: digits };
    } catch (err) {
      this.pairingInProgress = false;
      this.lastError = err?.message || 'Failed to request pairing code.';
      this.bump();
      throw new Error(this.lastError);
    }
  }

  async logout({ clearMessages = true, reconnect = true } = {}) {
    this.clearReconnectTimer();
    this.connectSeq += 1;
    this.pairingInProgress = false;
    this.pairingCode = null;
    this.pairingPhone = null;
    this.qrText = null;
    this.qrDataUrl = null;
    this.lastError = null;
    this.notifyQrWaiters(false, new Error('Logged out.'));

    const activeSock = this.sock;
    this.sock = null;

    if (activeSock) {
      try {
        activeSock.ev.removeAllListeners();
        if (this.status === 'connected') {
          await Promise.race([
            activeSock.logout(),
            new Promise((resolve) => setTimeout(resolve, 4000)),
          ]);
        }
      } catch {
        // Proceed with local cleanup even if remote logout fails
      }
      try {
        activeSock.end(new Error('Logout'));
      } catch {
        // ignore
      }
    }

    this.user = null;
    this.connectedAt = 0;
    this.syncProgress = null;
    this.status = 'disconnected';
    this.rawMessages.clear();
    this.rawMessagesById.clear();
    this.mediaInFlight.clear();
    await this.removeAuthDir();
    if (clearMessages) await this.store.clearAll();
    this.bump();

    if (reconnect && !this.isShuttingDown) {
      this.connect({ resetErrors: true }).catch(() => {});
    }
  }

  buildQuotedOptions(targetJid, quotedId) {
    if (!quotedId || typeof quotedId !== 'string') return undefined;
    const rawQuoted = this.getCachedRawMessage(targetJid, quotedId);
    if (rawQuoted) return { quoted: rawQuoted };
    const stored = this.store.loadMessages(targetJid).find((m) => m.id === quotedId);
    if (!stored) return undefined;
    return {
      quoted: {
        key: {
          remoteJid: targetJid,
          id: stored.id,
          fromMe: Boolean(stored.fromMe),
          participant: stored.participant || undefined,
        },
        message: { conversation: stored.text || '[Message]' },
      },
    };
  }

  async sendBotContent(targetJid, content, options) {
    const personaId =
      this.botPersonas.get(targetJid) ||
      (targetJid === '867051314767696@bot' ? '867051314767696$760019659443059' : undefined);
    const userJid = stripDevice(this.sock.user?.lid || this.sock.user?.id || '');
    const sent = await generateWAMessage(targetJid, content, {
      userJid,
      logger: this.logger,
      upload: this.sock.waUploadToServer,
      messageId: generateMessageIDV2(this.sock.user?.id),
      ...(options || {}),
    });
    if (sent?.message) {
      sent.message.messageContextInfo = {
        ...(sent.message.messageContextInfo || {}),
        messageSecret: sent.message.messageContextInfo?.messageSecret || crypto.randomBytes(32),
        ...(personaId ? { botMetadata: { personaId } } : {}),
      };
    }
    await this.sock.relayMessage(targetJid, sent.message, { messageId: sent.key.id });
    return sent;
  }

  async sendMessage({ to, text, quotedId = null }) {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('WhatsApp is not connected.');
    }
    const targetJid = normalizeTargetJid(to);
    if (!targetJid) {
      throw new Error('Invalid recipient. Provide a phone number with country code (e.g. 8801712345678) or a valid chat JID.');
    }
    const body = typeof text === 'string' ? text.trim() : '';
    if (!body) {
      throw new Error('Message cannot be empty.');
    }
    if (body.length > 4096) {
      throw new Error('Message is too long (max 4096 characters).');
    }

    const options = this.buildQuotedOptions(targetJid, quotedId);
    const sent = isBotJid(targetJid)
      ? await this.sendBotContent(targetJid, { text: body }, options)
      : await this.sock.sendMessage(targetJid, { text: body }, options);

    this.store.ensureChat(targetJid);
    let record = null;
    if (sent) {
      this.cacheRawMessage(sent);
      record = this.store.upsertWAMessage(sent, { isRealtime: false });
    }
    this.store.markChatRead(targetJid);
    const pub = record ? (({ media, images, ...rest }) => ({ ...rest, hasMedia: Boolean(media) }))(record) : null;
    return { jid: this.store.resolveJid(targetJid), message: pub };
  }

  async sendMedia({ to, buffer, fileName = 'file', mimetype = 'application/octet-stream', caption = '', quotedId = null, asDocument = false }) {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('WhatsApp is not connected.');
    }
    const targetJid = normalizeTargetJid(to);
    if (!targetJid) {
      throw new Error('Invalid recipient.');
    }
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new Error('Uploaded file is empty.');
    }
    if (buffer.length > MAX_MEDIA_BYTES) {
      const err = new Error('File exceeds 25 MB limit.');
      err.statusCode = 413;
      throw err;
    }
    const cap = typeof caption === 'string' ? caption.trim() : '';
    if (cap.length > 4096) {
      throw new Error('Caption is too long (max 4096 characters).');
    }

    const safeName = String(fileName || 'file').replace(/[\\/\0\r\n]+/g, '_').trim().slice(0, 200) || 'file';
    const baseMime = String(mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase() || 'application/octet-stream';

    const imageMimes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    const videoMimes = new Set(['video/mp4', 'video/3gpp', 'video/quicktime', 'video/webm']);
    const audioMimes = new Set(['audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/webm']);

    let content;
    if (!asDocument && imageMimes.has(baseMime)) {
      content = { image: buffer, mimetype: baseMime, ...(cap ? { caption: cap } : {}) };
    } else if (!asDocument && videoMimes.has(baseMime)) {
      content = { video: buffer, mimetype: baseMime, ...(cap ? { caption: cap } : {}) };
    } else if (!asDocument && audioMimes.has(baseMime)) {
      content = { audio: buffer, mimetype: baseMime, ptt: false };
    } else {
      content = { document: buffer, mimetype: baseMime, fileName: safeName, ...(cap ? { caption: cap } : {}) };
    }

    const options = this.buildQuotedOptions(targetJid, quotedId);
    const sent = isBotJid(targetJid)
      ? await this.sendBotContent(targetJid, content, options)
      : await this.sock.sendMessage(targetJid, content, options);

    const resolvedJid = this.store.resolveJid(targetJid);
    this.store.ensureChat(resolvedJid);
    let record = null;
    if (sent) {
      this.cacheRawMessage(sent);
      record = this.store.upsertWAMessage(sent, { isRealtime: false });
      if (sent.key?.id) {
        this.writeCachedMedia(`${resolvedJid}|${sent.key.id}|`, buffer, baseMime, safeName);
      }
    }
    this.store.markChatRead(resolvedJid);
    const pub = record ? (({ media, images, ...rest }) => ({ ...rest, hasMedia: Boolean(media) }))(record) : null;
    return { jid: resolvedJid, message: pub };
  }

  async openChat(rawTarget) {
    const targetJid = normalizeTargetJid(rawTarget);
    if (!targetJid) {
      throw new Error('Enter a valid phone number with country code (e.g. 8801712345678).');
    }
    const chat = this.store.ensureChat(targetJid);
    let exists = null;
    if (this.status === 'connected' && this.sock && targetJid.endsWith('@s.whatsapp.net')) {
      try {
        const res = await this.sock.onWhatsApp(targetJid.split('@')[0]);
        if (Array.isArray(res) && res[0]) {
          exists = Boolean(res[0].exists);
          if (res[0].lid && res[0].jid) {
            this.store.registerLidMapping(res[0].lid, res[0].jid);
          }
        }
      } catch {
        // Optional lookup; ignore failures
      }
    }
    return { jid: this.store.resolveJid(chat.jid), exists };
  }

  mediaCachePaths(cacheKey) {
    const hash = crypto.createHash('sha256').update(cacheKey).digest('hex');
    return {
      binPath: path.join(this.mediaDir, `${hash}.bin`),
      metaPath: path.join(this.mediaDir, `${hash}.json`),
    };
  }

  readCachedMedia(cacheKey) {
    const { binPath, metaPath } = this.mediaCachePaths(cacheKey);
    if (!fs.existsSync(binPath) || !fs.existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const stat = fs.statSync(binPath);
      if (!stat.size) return null;
      return {
        filePath: binPath,
        size: stat.size,
        mimetype: meta.mimetype || 'application/octet-stream',
        fileName: meta.fileName || null,
      };
    } catch {
      return null;
    }
  }

  writeCachedMedia(cacheKey, buffer, mimetype, fileName) {
    try {
      fs.mkdirSync(this.mediaDir, { recursive: true });
      const { binPath, metaPath } = this.mediaCachePaths(cacheKey);
      const tmpPath = `${binPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, binPath);
      fs.writeFileSync(metaPath, JSON.stringify({ mimetype, fileName }), 'utf8');
      return { filePath: binPath, size: buffer.length, mimetype, fileName };
    } catch (err) {
      console.warn('[media] cache write failed:', err.message);
      return null;
    }
  }

  async streamToTempCache(cacheKey, readable, maxBytes = MAX_DOWNLOAD_BYTES) {
    fs.mkdirSync(this.mediaDir, { recursive: true });
    const { binPath, metaPath } = this.mediaCachePaths(cacheKey);
    const tmpPath = `${binPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const ws = fs.createWriteStream(tmpPath);
    let size = 0;
    const headChunks = [];
    let headLen = 0;

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { readable.destroy(); } catch {}
        try { ws.destroy(); } catch {}
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
        reject(err);
      };

      readable.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > maxBytes) {
          const err = new Error(`Media file exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
          err.statusCode = 413;
          fail(err);
          return;
        }
        if (headLen < 64) {
          headChunks.push(buf);
          headLen += buf.length;
        }
        if (!ws.write(buf)) {
          readable.pause();
          ws.once('drain', () => {
            if (!settled) readable.resume();
          });
        }
      });
      readable.on('error', fail);
      readable.on('end', () => {
        if (!settled) ws.end();
      });
      ws.on('error', fail);
      ws.on('finish', () => {
        if (settled) return;
        settled = true;
        resolve({
          tmpPath,
          binPath,
          metaPath,
          size,
          head: Buffer.concat(headChunks).subarray(0, 64),
        });
      });
    });
  }

  commitTempCache(staged, mimetype, fileName) {
    fs.renameSync(staged.tmpPath, staged.binPath);
    fs.writeFileSync(staged.metaPath, JSON.stringify({ mimetype, fileName }), 'utf8');
    return { filePath: staged.binPath, size: staged.size, mimetype, fileName };
  }

  cleanupTempCache(staged) {
    if (!staged?.tmpPath) return;
    try { if (fs.existsSync(staged.tmpPath)) fs.unlinkSync(staged.tmpPath); } catch {}
  }

  async recoverMediaMetadata(rawJid, id, timeoutMs = 9000) {
    const canonicalJid = this.store.resolveJid(rawJid);
    if (!canonicalJid || !id) {
      const err = new Error('Missing jid or id.');
      err.statusCode = 400;
      throw err;
    }
    const record = this.store.getMessageRecord(canonicalJid, id);
    if (!record) {
      const err = new Error('Message not found.');
      err.statusCode = 404;
      throw err;
    }
    if (record.media && (record.media.url || record.media.directPath)) {
      return { recovered: true, alreadyAvailable: true };
    }
    if (!this.sock || this.status !== 'connected') {
      const err = new Error('WhatsApp is not connected.');
      err.statusCode = 503;
      throw err;
    }
    if (typeof this.sock.requestPlaceholderResend !== 'function') {
      return { recovered: false, reason: 'On-demand media sync is unavailable.' };
    }

    const waitPromise = new Promise((resolve) => {
      let set = this.mediaWaiters.get(id);
      if (!set) {
        set = new Set();
        this.mediaWaiters.set(id, set);
      }
      const timer = setTimeout(() => {
        set.delete(onReady);
        if (set.size === 0) this.mediaWaiters.delete(id);
        resolve(false);
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve(true);
      };
      set.add(onReady);
    });

    try {
      await this.sock.requestPlaceholderResend({
        remoteJid: canonicalJid,
        id: record.id,
        fromMe: Boolean(record.fromMe),
        ...(record.participant ? { participant: record.participant } : {}),
      });
    } catch (err) {
      console.warn(`[media] requestPlaceholderResend failed for ${canonicalJid}/${id}:`, err?.message || err);
    }

    const ok = await waitPromise;
    const refreshed = this.store.getMessageRecord(canonicalJid, id);
    const hasMedia = Boolean(refreshed?.media && (refreshed.media.url || refreshed.media.directPath));
    return { recovered: ok || hasMedia, alreadyAvailable: false };
  }

  async loadOlderMessages(rawJid, count = 50) {
    if (!this.sock || this.status !== 'connected') {
      const err = new Error('WhatsApp is not connected.');
      err.statusCode = 503;
      throw err;
    }
    const canonicalJid = this.store.resolveJid(rawJid);
    if (!canonicalJid) {
      const err = new Error('Missing jid.');
      err.statusCode = 400;
      throw err;
    }
    const list = this.store.loadMessages(canonicalJid);
    if (!list.length) {
      return { added: 0, total: 0, message: 'No synced messages in this chat yet to anchor older history.' };
    }
    const safeCount = Math.max(10, Math.min(100, Number(count) || 50));
    const oldest = list[0];
    const beforeCount = list.length;

    if (typeof this.sock.fetchMessageHistory !== 'function') {
      const err = new Error('History sync is not supported by this bridge.');
      err.statusCode = 501;
      throw err;
    }

    const waitPromise = new Promise((resolve) => {
      let set = this.historyWaiters.get(canonicalJid);
      if (!set) {
        set = new Set();
        this.historyWaiters.set(canonicalJid, set);
      }
      let settleTimer = null;
      const done = () => {
        clearTimeout(hardTimer);
        if (settleTimer) clearTimeout(settleTimer);
        set.delete(onChunk);
        if (set.size === 0) this.historyWaiters.delete(canonicalJid);
        resolve();
      };
      const hardTimer = setTimeout(done, 8000);
      const onChunk = () => {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(done, 500);
      };
      set.add(onChunk);
    });

    await this.sock.fetchMessageHistory(
      safeCount,
      {
        remoteJid: canonicalJid,
        fromMe: Boolean(oldest.fromMe),
        id: oldest.id,
        ...(oldest.participant ? { participant: oldest.participant } : {}),
      },
      oldest.timestamp * 1000
    );

    await waitPromise;
    const afterCount = this.store.loadMessages(canonicalJid).length;
    return { added: Math.max(0, afterCount - beforeCount), total: afterCount };
  }

  classifyCdnMime(headerCtRaw, expectedMime, headBuf, allowNonImage) {
    // Meta AI unifiedResponse images are served from mmg.whatsapp.net as `.enc`
    // with Content-Type: application/octet-stream even when the payload is
    // plaintext WebP/JPEG/PNG. Sniff magic bytes to classify safely.
    const headerCt = String(headerCtRaw || '').split(';')[0].trim().toLowerCase();
    const exp = String(expectedMime || '').split(';')[0].trim().toLowerCase();
    const sniffed = sniffMimeFromBuffer(headBuf);
    const isGenericHeader = !headerCt || headerCt === 'application/octet-stream' || headerCt === 'binary/octet-stream';

    if (!allowNonImage) {
      const verifiedImageMime =
        (sniffed && SAFE_INLINE_IMAGE_MIMES.has(sniffed) ? sniffed : null) ||
        (!isGenericHeader && SAFE_INLINE_IMAGE_MIMES.has(headerCt) ? headerCt : null);
      if (!verifiedImageMime) {
        const err = new Error('Remote URL did not return a readable image.');
        err.statusCode = 415;
        throw err;
      }
      return verifiedImageMime;
    }

    let mimetype = 'application/octet-stream';
    if (sniffed === 'application/zip' && exp && exp.startsWith('application/vnd.openxmlformats-')) {
      mimetype = exp;
    } else if (sniffed && isGenericHeader) {
      mimetype = sniffed;
    } else if (!isGenericHeader) {
      mimetype = headerCt;
    } else if (exp && exp !== 'application/octet-stream') {
      mimetype = exp;
    } else if (sniffed) {
      mimetype = sniffed;
    }
    if (mimetype === 'text/html' || mimetype === 'application/xhtml+xml' || mimetype === 'image/svg+xml') {
      mimetype = 'application/octet-stream';
    }
    return mimetype;
  }

  async fetchAllowedCdnUrl(rawUrl, { expectedMime = null, allowNonImage = false } = {}) {
    if (!isAllowedCdnUrl(rawUrl)) {
      const err = new Error('Media URL host is not allowed.');
      err.statusCode = 403;
      throw err;
    }
    const resp = await fetch(rawUrl, {
      redirect: 'manual',
      headers: { Accept: allowNonImage ? '*/*' : 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
    });
    if (resp.status >= 300 && resp.status < 400) {
      const err = new Error('Unexpected media redirect.');
      err.statusCode = 502;
      throw err;
    }
    if (!resp.ok) {
      const err = new Error(`CDN returned HTTP ${resp.status}.`);
      err.statusCode = 502;
      throw err;
    }
    const contentLength = Number(resp.headers.get('content-length') || 0);
    if (contentLength > MAX_DOWNLOAD_BYTES) {
      const err = new Error(`Media file exceeds ${Math.round(MAX_DOWNLOAD_BYTES / (1024 * 1024))} MB limit.`);
      err.statusCode = 413;
      throw err;
    }
    const ab = await resp.arrayBuffer();
    const buffer = Buffer.from(ab);
    if (!buffer.length || buffer.length > MAX_DOWNLOAD_BYTES) {
      const err = new Error(buffer.length ? `Media file exceeds ${Math.round(MAX_DOWNLOAD_BYTES / (1024 * 1024))} MB limit.` : 'Media file is empty.');
      err.statusCode = buffer.length ? 413 : 404;
      throw err;
    }
    const mimetype = this.classifyCdnMime(resp.headers.get('content-type'), expectedMime, buffer, allowNonImage);
    return { buffer, mimetype };
  }

  async downloadAllowedCdnToCache(rawUrl, cacheKey, { expectedMime = null, allowNonImage = false, preferredFileName = null } = {}) {
    if (!isAllowedCdnUrl(rawUrl)) {
      const err = new Error('Media URL host is not allowed.');
      err.statusCode = 403;
      throw err;
    }
    const resp = await fetch(rawUrl, {
      redirect: 'manual',
      headers: { Accept: allowNonImage ? '*/*' : 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
    });
    if (resp.status >= 300 && resp.status < 400) {
      const err = new Error('Unexpected media redirect.');
      err.statusCode = 502;
      throw err;
    }
    if (!resp.ok) {
      const err = new Error(`CDN returned HTTP ${resp.status}.`);
      err.statusCode = 502;
      throw err;
    }
    const contentLength = Number(resp.headers.get('content-length') || 0);
    if (contentLength > MAX_DOWNLOAD_BYTES) {
      const err = new Error(`Media file exceeds ${Math.round(MAX_DOWNLOAD_BYTES / (1024 * 1024))} MB limit.`);
      err.statusCode = 413;
      throw err;
    }
    let staged = null;
    try {
      if (resp.body && typeof Readable.fromWeb === 'function') {
        staged = await this.streamToTempCache(cacheKey, Readable.fromWeb(resp.body), MAX_DOWNLOAD_BYTES);
      } else {
        const buf = Buffer.from(await resp.arrayBuffer());
        staged = await this.streamToTempCache(cacheKey, Readable.from([buf]), MAX_DOWNLOAD_BYTES);
      }
      if (!staged.size) {
        const err = new Error('Media file is empty.');
        err.statusCode = 404;
        throw err;
      }
      const mimetype = this.classifyCdnMime(resp.headers.get('content-type'), expectedMime, staged.head, allowNonImage);
      const fileName = preferredFileName || `file.${extForMime(mimetype)}`;
      return this.commitTempCache(staged, mimetype, fileName);
    } catch (err) {
      this.cleanupTempCache(staged);
      throw err;
    }
  }

  logBotDebug(entry) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      if (fs.existsSync(this.botDebugPath) && fs.statSync(this.botDebugPath).size > MAX_BOT_DEBUG_BYTES) {
        fs.truncateSync(this.botDebugPath, 0);
      }
      fs.appendFileSync(this.botDebugPath, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`, 'utf8');
    } catch {
      // ignore debug log errors
    }
  }

  buildWaMessageFromDescriptor(m, keyMeta) {
    if (!m || !m.protoKey) return null;
    const url = m.url || (m.directPath ? `https://mmg.whatsapp.net${m.directPath}` : undefined);
    if (!url && !m.directPath) return null;
    const inner = {
      url,
      directPath: m.directPath || undefined,
      mediaKey: m.mediaKey ? Buffer.from(m.mediaKey, 'base64') : undefined,
      fileEncSha256: m.fileEncSha256 ? Buffer.from(m.fileEncSha256, 'base64') : undefined,
      fileSha256: m.fileSha256 ? Buffer.from(m.fileSha256, 'base64') : undefined,
      mimetype: m.mimetype || defaultMimeForType(keyMeta?.type || 'image'),
      fileLength: m.fileLength ?? undefined,
      fileName: m.fileName || undefined,
      ptt: m.ptt || undefined,
    };
    return {
      key: {
        remoteJid: keyMeta?.jid,
        id: keyMeta?.id,
        fromMe: Boolean(keyMeta?.fromMe),
        participant: keyMeta?.participant || undefined,
      },
      message: {
        [m.protoKey]: inner,
      },
    };
  }

  buildWaMessageFromRecord(record) {
    return this.buildWaMessageFromDescriptor(record?.media, record);
  }

  async getMedia({ jid, id, imgIndex = null }) {
    const canonicalJid = this.store.resolveJid(jid);
    if (!canonicalJid || !id) {
      const err = new Error('Missing jid or id.');
      err.statusCode = 400;
      throw err;
    }

    const idxPart = imgIndex !== null && imgIndex !== undefined ? String(imgIndex) : '';
    const cacheKey = `${canonicalJid}|${id}|${idxPart}`;
    const cached = this.readCachedMedia(cacheKey);
    if (cached) return cached;

    if (this.mediaInFlight.has(cacheKey)) {
      return this.mediaInFlight.get(cacheKey);
    }

    const job = (async () => {
      let record = this.store.getMessageRecord(canonicalJid, id);
      let rawMsg = this.getCachedRawMessage(canonicalJid, id);

      const makeReuploadCtx = (descriptor) => {
        if (!this.sock || typeof this.sock.updateMediaMessage !== 'function' || !descriptor?.mediaKey) {
          return undefined;
        }
        return {
          logger: this.logger,
          reuploadRequest: async (msg) => {
            const updated = await this.sock.updateMediaMessage(msg);
            const inner = updated?.message?.[descriptor.protoKey];
            if (inner && descriptor) {
              if (inner.directPath) descriptor.directPath = inner.directPath;
              if (inner.url) descriptor.url = inner.url;
              this.store.dirtyChats.add(canonicalJid);
              this.store.scheduleSave();
            }
            return updated;
          },
        };
      };

      // Meta AI richResponseMessage / unifiedResponse embedded image or attachment
      if (imgIndex !== null && imgIndex !== undefined) {
        const entry = Array.isArray(record?.images) ? record.images[imgIndex] : null;
        if (!entry || (!entry.media && !entry.url && !entry.previewUrl)) {
          const err = new Error('Image not found.');
          err.statusCode = 404;
          throw err;
        }
        const entryKind = entry.kind || (entry.media?.protoKey === 'documentMessage' ? 'document' : entry.media?.protoKey === 'videoMessage' ? 'video' : entry.media?.protoKey === 'audioMessage' ? 'audio' : 'image');
        if (entry.media) {
          let mime = entry.media.mimetype || entry.mimetype || (entryKind === 'image' ? 'image/webp' : 'application/octet-stream');
          let stream;
          try {
            const waObj = this.buildWaMessageFromDescriptor(entry.media, { ...record, type: entryKind });
            stream = await downloadMediaMessage(waObj, 'stream', {}, makeReuploadCtx(entry.media));
          } catch (hiErr) {
            if (entry.previewMedia) {
              mime = entry.previewMedia.mimetype || mime;
              const waPrev = this.buildWaMessageFromDescriptor(entry.previewMedia, { ...record, type: entryKind });
              stream = await downloadMediaMessage(waPrev, 'stream', {}, makeReuploadCtx(entry.previewMedia));
            } else {
              throw hiErr;
            }
          }
          let staged = null;
          try {
            staged = await this.streamToTempCache(cacheKey, stream, MAX_DOWNLOAD_BYTES);
            if (!staged.size) {
              const err = new Error('Downloaded media is empty.');
              err.statusCode = 404;
              throw err;
            }
            const sniffed = sniffMimeFromBuffer(staged.head);
            if (entryKind === 'image' && sniffed && SAFE_INLINE_IMAGE_MIMES.has(sniffed)) {
              mime = sniffed;
            }
            const fileName = entry.fileName || entry.media.fileName || `ai-${id}-${imgIndex}.${extForMime(mime)}`;
            return this.commitTempCache(staged, mime, fileName);
          } catch (err) {
            this.cleanupTempCache(staged);
            throw err;
          }
        }
        const allowNonImage = entryKind !== 'image';
        const fallbackExt = extForMime(entry.mimetype || (allowNonImage ? 'application/octet-stream' : 'image/webp'));
        const preferred = entry.fileName || `ai-${id}-${imgIndex}.${fallbackExt}`;
        try {
          return await this.downloadAllowedCdnToCache(entry.url || entry.previewUrl, cacheKey, {
            expectedMime: entry.mimetype,
            allowNonImage,
            preferredFileName: preferred,
          });
        } catch (firstErr) {
          if (entry.previewUrl && entry.previewUrl !== entry.url) {
            return await this.downloadAllowedCdnToCache(entry.previewUrl, cacheKey, {
              expectedMime: entry.mimetype,
              allowNonImage,
              preferredFileName: preferred,
            });
          }
          throw firstErr;
        }
      }

      // If an older message lacks media metadata, attempt on-demand recovery from the phone
      if (record && !record.media && !rawMsg?.message && ['document', 'image', 'video', 'audio', 'ptt', 'sticker'].includes(record.type)) {
        try {
          const recRes = await this.recoverMediaMetadata(canonicalJid, id, 8000);
          if (recRes.recovered) {
            record = this.store.getMessageRecord(canonicalJid, id);
            rawMsg = this.getCachedRawMessage(canonicalJid, id);
          }
        } catch {
          // fall through to 404 below
        }
      }

      const fileLength = record?.media?.fileLength ?? null;
      if (fileLength && fileLength > MAX_DOWNLOAD_BYTES) {
        const err = new Error(`Media file is larger than ${Math.round(MAX_DOWNLOAD_BYTES / (1024 * 1024))} MB.`);
        err.statusCode = 413;
        throw err;
      }

      const targetWaMsg = this.buildWaMessageFromRecord(record) || (rawMsg?.message ? rawMsg : null);
      if (!targetWaMsg) {
        if (record?.media?.url && !record.media.mediaKey && record.type === 'image') {
          return await this.downloadAllowedCdnToCache(record.media.url, cacheKey, {
            expectedMime: record.media.mimetype,
            allowNonImage: false,
            preferredFileName: record.fileName || `photo-${id}.${extForMime(record.media.mimetype || 'image/jpeg')}`,
          });
        }
        const err = new Error('Media metadata unavailable for this older message. Keep your phone online and try again, or re-link once to re-sync.');
        err.statusCode = 404;
        throw err;
      }

      let stream;
      try {
        stream = await downloadMediaMessage(targetWaMsg, 'stream', {}, makeReuploadCtx(record?.media));
      } catch (dlErr) {
        if (record?.media?.url && !record.media.mediaKey && record.type === 'image' && isAllowedCdnUrl(record.media.url)) {
          return await this.downloadAllowedCdnToCache(record.media.url, cacheKey, {
            expectedMime: record.media.mimetype,
            allowNonImage: false,
            preferredFileName: record.fileName || `photo-${id}.${extForMime(record.media.mimetype || 'image/jpeg')}`,
          });
        }
        console.warn(`[media] download failed for ${canonicalJid}/${id}:`, dlErr?.message || dlErr);
        const err = new Error(dlErr?.message || 'Could not download media from WhatsApp.');
        err.statusCode = Number(dlErr?.output?.statusCode) || 502;
        throw err;
      }

      let staged = null;
      try {
        staged = await this.streamToTempCache(cacheKey, stream, MAX_DOWNLOAD_BYTES);
        if (!staged.size) {
          const err = new Error('Downloaded media is empty.');
          err.statusCode = 404;
          throw err;
        }
        const mimetype = record?.media?.mimetype || defaultMimeForType(record?.type);
        const fileName = record?.fileName || record?.media?.fileName || `${record?.type || 'file'}-${id}.${extForMime(mimetype)}`;
        return this.commitTempCache(staged, mimetype, fileName);
      } catch (err) {
        this.cleanupTempCache(staged);
        throw err;
      }
    })();

    this.mediaInFlight.set(cacheKey, job);
    try {
      return await job;
    } finally {
      this.mediaInFlight.delete(cacheKey);
    }
  }

  getStatus() {
    return {
      status: this.status,
      connected: this.status === 'connected',
      hasSavedAuth: this.hasSavedAuth(),
      user: this.user,
      connectedAt: this.connectedAt || null,
      qr: this.status === 'qr' || this.qrDataUrl ? this.qrDataUrl : null,
      qrUpdatedAt: this.qrUpdatedAt || null,
      pairingCode: this.pairingCode,
      pairingPhone: this.pairingPhone,
      pairingUpdatedAt: this.pairingUpdatedAt || null,
      lastError: this.lastError,
      syncProgress: this.syncProgress,
      storage: this.db ? 'postgres' : 'file',
      chatCount: this.store.chats.size,
      revision: this.store.revision,
    };
  }

  async shutdown() {
    this.isShuttingDown = true;
    this.clearReconnectTimer();
    this.connectSeq += 1;
    this.notifyQrWaiters(false, new Error('Bridge shutting down.'));
    await this.store.flushAsync();
    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners();
        this.sock.end(new Error('Shutdown'));
      } catch {
        // ignore
      }
      this.sock = null;
    }
  }
}
