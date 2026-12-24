import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const MAX_MESSAGES_PER_CHAT = 1000;
const MAX_CACHED_CHATS = 100;
const SAVE_DEBOUNCE_MS = 300;

export function isValidConversationId(raw) {
  if (typeof raw !== 'string') return false;
  const val = raw.trim();
  if (!val || val.toLowerCase() === 'new_chat') return false;
  return /^[A-Za-z0-9_-]{8,}$/.test(val);
}

export function createEmptyAiContext() {
  return {
    geminiSessionId: null,
    resetAt: 0,
    resetAtMs: 0,
    resetAfterMsgId: null,
    aiStudio: {
      conversationId: null,
      hasServerTurn: false,
      model: null,
      turns: 0,
      updatedAt: 0,
      lastError: null,
    },
    metaAi: {
      conversationId: null,
      hasServerTurn: false,
      mode: null,
      turns: 0,
      updatedAt: 0,
      lastError: null,
    },
  };
}

export function normalizeAiContext(raw) {
  const base = createEmptyAiContext();
  if (!raw || typeof raw !== 'object') return base;
  const studio = raw.aiStudio && typeof raw.aiStudio === 'object' ? raw.aiStudio : {};
  const cid = isValidConversationId(studio.conversationId) ? studio.conversationId.trim() : null;
  const meta = raw.metaAi && typeof raw.metaAi === 'object' ? raw.metaAi : {};
  const metaCid = isValidConversationId(meta.conversationId) ? meta.conversationId.trim() : null;
  const metaMode = typeof meta.mode === 'string' && meta.mode.trim() ? meta.mode.trim().slice(0, 40) : null;
  return {
    geminiSessionId: typeof raw.geminiSessionId === 'string' && raw.geminiSessionId.trim()
      ? raw.geminiSessionId.trim().slice(0, 80)
      : null,
    resetAt: Number.isFinite(Number(raw.resetAt)) && Number(raw.resetAt) > 0 ? Math.floor(Number(raw.resetAt)) : 0,
    resetAtMs: Number.isFinite(Number(raw.resetAtMs)) && Number(raw.resetAtMs) > 0 ? Math.floor(Number(raw.resetAtMs)) : 0,
    resetAfterMsgId: typeof raw.resetAfterMsgId === 'string' && raw.resetAfterMsgId.trim()
      ? raw.resetAfterMsgId.trim().slice(0, 128)
      : null,
    aiStudio: {
      conversationId: cid,
      hasServerTurn: Boolean(studio.hasServerTurn || cid),
      model: typeof studio.model === 'string' && studio.model.trim() ? studio.model.trim().slice(0, 120) : null,
      turns: Number.isFinite(Number(studio.turns)) && Number(studio.turns) > 0 ? Math.floor(Number(studio.turns)) : 0,
      updatedAt: Number.isFinite(Number(studio.updatedAt)) && Number(studio.updatedAt) > 0 ? Math.floor(Number(studio.updatedAt)) : 0,
      lastError: typeof studio.lastError === 'string' && studio.lastError.trim() ? studio.lastError.trim().slice(0, 300) : null,
    },
    metaAi: {
      conversationId: metaCid,
      hasServerTurn: Boolean(meta.hasServerTurn || metaCid),
      mode: metaMode,
      turns: Number.isFinite(Number(meta.turns)) && Number(meta.turns) > 0 ? Math.floor(Number(meta.turns)) : 0,
      updatedAt: Number.isFinite(Number(meta.updatedAt)) && Number(meta.updatedAt) > 0 ? Math.floor(Number(meta.updatedAt)) : 0,
      lastError: typeof meta.lastError === 'string' && meta.lastError.trim() ? meta.lastError.trim().slice(0, 300) : null,
    },
  };
}

function formatPublicAiContext(raw) {
  const ctx = normalizeAiContext(raw);
  return {
    geminiSessionId: ctx.geminiSessionId,
    resetAt: ctx.resetAt,
    aiStudioConversationId: ctx.aiStudio.conversationId,
    aiStudioHasServerTurn: ctx.aiStudio.hasServerTurn,
    aiStudioModel: ctx.aiStudio.model,
    aiStudioTurns: ctx.aiStudio.turns,
    aiStudioUpdatedAt: ctx.aiStudio.updatedAt,
    aiStudioLastError: ctx.aiStudio.lastError,
    metaAiConversationId: ctx.metaAi.conversationId,
    metaAiHasServerTurn: ctx.metaAi.hasServerTurn,
    metaAiMode: ctx.metaAi.mode,
    metaAiTurns: ctx.metaAi.turns,
    metaAiUpdatedAt: ctx.metaAi.updatedAt,
    metaAiLastError: ctx.metaAi.lastError,
  };
}

function compareMessagesChronologically(a, b) {
  const tsDiff = (a.timestamp || 0) - (b.timestamp || 0);
  if (tsDiff !== 0) return tsDiff;
  if (a.insertedAtMs && b.insertedAtMs && a.insertedAtMs !== b.insertedAtMs) {
    return a.insertedAtMs - b.insertedAtMs;
  }
  return 0;
}

function nextInsertedAtMs(list, timestamp) {
  const now = Date.now();
  if (!Array.isArray(list) || !list.length) return now;
  const last = list[list.length - 1];
  if (last && last.timestamp === timestamp && last.insertedAtMs && last.insertedAtMs >= now) {
    return last.insertedAtMs + 1;
  }
  return now;
}

export function stripDevice(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const trimmed = jid.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx === -1) return trimmed;
  const userPart = trimmed.slice(0, atIdx).split(':')[0];
  let domain = trimmed.slice(atIdx + 1).toLowerCase();
  if (domain === 'c.us') domain = 's.whatsapp.net';
  return `${userPart}@${domain}`;
}

export function isIgnoredJid(jid) {
  if (!jid) return true;
  return (
    jid === 'status@broadcast' ||
    jid.endsWith('@broadcast') ||
    jid.endsWith('@newsletter') ||
    jid === '0@s.whatsapp.net'
  );
}

export function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

export function isLidJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@lid');
}

export function isPnJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@s.whatsapp.net');
}

export function isBotJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@bot');
}

export function isAllowedCdnUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return (
      host.endsWith('.whatsapp.net') ||
      host.endsWith('.fbcdn.net') ||
      host.endsWith('.fbsbx.com') ||
      host.endsWith('.whatsapp.com')
    );
  } catch {
    return false;
  }
}

export function jidToPhone(jid) {
  if (!isPnJid(jid)) return null;
  const digits = jid.split('@')[0].replace(/\D/g, '');
  return digits || null;
}

export function toTimestampSeconds(ts) {
  if (ts == null) return Math.floor(Date.now() / 1000);
  if (typeof ts === 'object') {
    if (typeof ts.toNumber === 'function') {
      const n = ts.toNumber();
      return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    }
    if (typeof ts.low === 'number') {
      return ts.low > 1e12 ? Math.floor(ts.low / 1000) : Math.floor(ts.low);
    }
  }
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return Math.floor(Date.now() / 1000);
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

function unwrapMessage(msg) {
  let current = msg;
  for (let i = 0; i < 6 && current && typeof current === 'object'; i++) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else if (current.editedMessage?.message) {
      current = current.editedMessage.message;
    } else if (current.groupMentionedMessage?.message) {
      current = current.groupMentionedMessage.message;
    } else if (current.associatedChildMessage?.message) {
      current = current.associatedChildMessage.message;
    } else if (current.botInvokeMessage?.message) {
      current = current.botInvokeMessage.message;
    } else if (current.botForwardedMessage?.message) {
      current = current.botForwardedMessage.message;
    } else if (current.botTaskMessage?.message) {
      current = current.botTaskMessage.message;
    } else if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
    } else if (current.spoilerMessage?.message) {
      current = current.spoilerMessage.message;
    } else {
      break;
    }
  }
  return current;
}

function toBase64(val) {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return val.length ? Buffer.from(val).toString('base64') : null;
  }
  if (Array.isArray(val) && val.length) {
    return Buffer.from(val).toString('base64');
  }
  return null;
}

function toFileLength(val) {
  if (val == null) return null;
  if (typeof val === 'object') {
    if (typeof val.toNumber === 'function') {
      const n = val.toNumber();
      return Number.isFinite(n) && n >= 0 ? n : null;
    }
    if (typeof val.low === 'number') {
      return val.low >= 0 ? val.low : null;
    }
  }
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function extractMediaDescriptor(mediaObj, protoKey) {
  if (!mediaObj || typeof mediaObj !== 'object') return null;
  const url = typeof mediaObj.url === 'string' && mediaObj.url ? mediaObj.url : null;
  const directPath = typeof mediaObj.directPath === 'string' && mediaObj.directPath ? mediaObj.directPath : null;
  if (!url && !directPath) return null;
  return {
    protoKey,
    url,
    directPath,
    mediaKey: toBase64(mediaObj.mediaKey),
    fileEncSha256: toBase64(mediaObj.fileEncSha256),
    fileSha256: toBase64(mediaObj.fileSha256),
    mimetype: typeof mediaObj.mimetype === 'string' ? mediaObj.mimetype : null,
    fileLength: toFileLength(mediaObj.fileLength),
    fileName: typeof mediaObj.fileName === 'string' ? mediaObj.fileName : null,
    width: typeof mediaObj.width === 'number' && mediaObj.width > 0 ? mediaObj.width : null,
    height: typeof mediaObj.height === 'number' && mediaObj.height > 0 ? mediaObj.height : null,
    seconds: typeof mediaObj.seconds === 'number' && mediaObj.seconds >= 0 ? mediaObj.seconds : null,
    ptt: Boolean(mediaObj.ptt),
    isAnimated: Boolean(mediaObj.isAnimated),
  };
}

function extractThumbnail(mediaObj) {
  if (!mediaObj || typeof mediaObj !== 'object') return null;
  const b64 = toBase64(mediaObj.jpegThumbnail);
  return b64 && b64.length <= 65536 ? b64 : null;
}

function toPositiveInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function normalizeBaseMime(val) {
  if (typeof val !== 'string') return null;
  const base = val.split(';')[0].trim().toLowerCase();
  return base || null;
}

function kindFromMime(mime, { fileName = null, hasDimensions = false, hintImage = false } = {}) {
  const m = normalizeBaseMime(mime);
  if (m === 'image/svg+xml' || m === 'text/html' || m === 'application/xhtml+xml') return 'document';
  if (m && m.startsWith('image/')) return 'image';
  if (m && m.startsWith('video/')) return 'video';
  if (m && m.startsWith('audio/')) return 'audio';
  if (m && m !== 'application/octet-stream') return 'document';
  if (hasDimensions || hintImage) return 'image';
  if (typeof fileName === 'string' && /\.(jpe?g|png|webp|gif|avif)$/i.test(fileName)) return 'image';
  if (typeof fileName === 'string' && /\.[a-z0-9]{1,8}$/i.test(fileName)) return 'document';
  return 'image';
}

function protoKeyFromKind(kind) {
  if (kind === 'document') return 'documentMessage';
  if (kind === 'video') return 'videoMessage';
  if (kind === 'audio') return 'audioMessage';
  return 'imageMessage';
}

function extractBotMediaMetadata(bm, hint = {}) {
  if (!bm || typeof bm !== 'object') return null;
  const directPath =
    (typeof bm.directPath === 'string' && bm.directPath) ||
    (typeof bm.direct_path === 'string' && bm.direct_path) ||
    null;
  const rawUrl = typeof bm.url === 'string' && bm.url ? bm.url : null;
  const url = rawUrl || (directPath ? `https://mmg.whatsapp.net${directPath}` : null);
  const mediaKey = toBase64(bm.mediaKey || bm.media_key);
  if (!directPath && !url) return null;
  const rawMime = normalizeBaseMime(bm.mimetype || bm.mime_type || hint.mimetype);
  const fileName =
    (typeof bm.fileName === 'string' && bm.fileName) ||
    (typeof bm.file_name === 'string' && bm.file_name) ||
    (typeof bm.filename === 'string' && bm.filename) ||
    hint.fileName ||
    null;
  const width = toPositiveInt(bm.width ?? hint.width);
  const height = toPositiveInt(bm.height ?? hint.height);
  const kind = kindFromMime(rawMime, { fileName, hasDimensions: Boolean(width || height), hintImage: Boolean(hint.hintImage) });
  return {
    protoKey: protoKeyFromKind(kind),
    url,
    directPath,
    mediaKey,
    fileEncSha256: toBase64(bm.fileEncSha256 || bm.file_enc_sha256),
    fileSha256: toBase64(bm.fileSha256 || bm.file_sha256),
    mimetype: rawMime || (kind === 'image' ? 'image/webp' : 'application/octet-stream'),
    fileLength: toFileLength(bm.fileLength ?? bm.file_length ?? bm.fileSize ?? bm.file_size),
    fileName,
    width,
    height,
    seconds: toPositiveInt(bm.seconds ?? bm.duration),
    ptt: false,
    isAnimated: false,
  };
}

function pushUniqueBotImage(images, seen, entry) {
  if (!entry) return;
  const key =
    entry.media?.directPath ||
    entry.media?.url ||
    entry.url ||
    entry.previewUrl ||
    null;
  if (!key || seen.has(key)) return;
  seen.add(key);
  images.push(entry);
}

function collectMediaFromJson(node, images, seen, depth = 0, ctx = {}) {
  if (!node || typeof node !== 'object' || depth > 25) return;
  if (Array.isArray(node)) {
    for (const item of node) collectMediaFromJson(item, images, seen, depth + 1, ctx);
    return;
  }

  const typeName = typeof node.__typename === 'string' ? node.__typename : (ctx.typeName || '');
  const statusVal = typeof node.status === 'string'
    ? node.status
    : (typeof node.status?.status === 'string' ? node.status.status : null);
  if (statusVal && /^(FAILED|ERROR|CANCELLED)$/i.test(statusVal)) return;

  const caption =
    (typeof node.caption === 'string' && node.caption.trim()) ||
    (typeof node.imageText === 'string' && node.imageText.trim()) ||
    (typeof node.image_text === 'string' && node.image_text.trim()) ||
    ctx.caption ||
    null;
  const rawFileName =
    (typeof node.fileName === 'string' && node.fileName.trim()) ||
    (typeof node.file_name === 'string' && node.file_name.trim()) ||
    (typeof node.filename === 'string' && node.filename.trim()) ||
    (typeof node.document_name === 'string' && node.document_name.trim()) ||
    null;
  const hintImage = /imagine|image|photo|picture|gallery|reel/i.test(typeName) || /imagine|image|photo/i.test(ctx.parentKey || '');
  const rawMime = normalizeBaseMime(node.mimetype || node.mime_type);
  const width = toPositiveInt(node.width);
  const height = toPositiveInt(node.height);
  const fileLength = toFileLength(node.fileLength ?? node.file_length ?? node.fileSize ?? node.file_size);

  // Encrypted bot media object (camelCase or snake_case)
  const dp = node.directPath || node.direct_path || null;
  const mk = node.mediaKey || node.media_key || null;
  const rawUrl = typeof node.url === 'string' ? node.url.trim() : '';
  if ((typeof dp === 'string' && dp.startsWith('/')) && mk) {
    const media = extractBotMediaMetadata({
      directPath: dp,
      url: rawUrl || undefined,
      mediaKey: mk,
      fileEncSha256: node.fileEncSha256 || node.file_enc_sha256,
      fileSha256: node.fileSha256 || node.file_sha256,
      mimetype: rawMime,
      fileName: rawFileName,
      fileLength,
      width,
      height,
    }, { hintImage });
    if (media) {
      pushUniqueBotImage(images, seen, {
        kind: kindFromMime(media.mimetype, { fileName: media.fileName, hasDimensions: Boolean(width || height), hintImage }),
        media,
        mimetype: media.mimetype,
        fileName: media.fileName,
        fileLength: media.fileLength,
        width,
        height,
        caption,
      });
    }
  } else if (rawUrl && isAllowedCdnUrl(rawUrl) && mk) {
    const media = extractBotMediaMetadata({
      url: rawUrl,
      mediaKey: mk,
      fileEncSha256: node.fileEncSha256 || node.file_enc_sha256,
      fileSha256: node.fileSha256 || node.file_sha256,
      mimetype: rawMime,
      fileName: rawFileName,
      fileLength,
      width,
      height,
    }, { hintImage });
    if (media) {
      pushUniqueBotImage(images, seen, {
        kind: kindFromMime(media.mimetype, { fileName: media.fileName, hasDimensions: Boolean(width || height), hintImage }),
        media,
        mimetype: media.mimetype,
        fileName: media.fileName,
        fileLength: media.fileLength,
        width,
        height,
        caption,
      });
    }
  }

  // Plain HTTPS image URL fields (e.g. inline search/imagine fields)
  const hi = node.imageHighResUrl || node.image_high_res_url || node.highResUrl || node.high_res_url || node.image_url || node.imageUrl;
  const lo = node.imagePreviewUrl || node.image_preview_url || node.previewUrl || node.preview_url || node.thumbnail_url || node.thumbnailUrl;
  const safeHi = typeof hi === 'string' && isAllowedCdnUrl(hi) ? hi : null;
  const safeLo = typeof lo === 'string' && isAllowedCdnUrl(lo) ? lo : null;
  if (safeHi) {
    pushUniqueBotImage(images, seen, {
      kind: 'image',
      url: safeHi,
      previewUrl: safeLo || safeHi,
      mimetype: rawMime,
      width,
      height,
      caption,
    });
  } else if (safeLo && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(safeLo)) {
    pushUniqueBotImage(images, seen, { kind: 'image', url: safeLo, previewUrl: safeLo, mimetype: rawMime, width, height, caption: null });
  }

  // WhatsApp unifiedResponse media object (e.g. GenAIImaginePrimitive.media: { url: "https://mmg.whatsapp.net/...", mime_type: "image/webp" })
  // or document/file primitives hosted on WhatsApp/Meta CDNs without a separate mediaKey.
  if (!mk) {
    const candUrl =
      (rawUrl && isAllowedCdnUrl(rawUrl) ? rawUrl : null) ||
      (typeof node.download_url === 'string' && isAllowedCdnUrl(node.download_url) ? node.download_url : null) ||
      (typeof node.downloadUrl === 'string' && isAllowedCdnUrl(node.downloadUrl) ? node.downloadUrl : null) ||
      (typeof node.file_url === 'string' && isAllowedCdnUrl(node.file_url) ? node.file_url : null) ||
      (typeof node.fileUrl === 'string' && isAllowedCdnUrl(node.fileUrl) ? node.fileUrl : null) ||
      (typeof dp === 'string' && dp.startsWith('/v/') ? `https://mmg.whatsapp.net${dp}` : null);
    const looksLikeMediaObj =
      Boolean(rawMime) ||
      Boolean(rawFileName) ||
      ctx.parentKey === 'media' ||
      ctx.parentKey === 'attachment' ||
      ctx.parentKey === 'file' ||
      ctx.parentKey === 'document' ||
      /media|imagine|image|file|document|attachment/i.test(typeName) ||
      (candUrl ? /\/v\/t62\./i.test(candUrl) : false);
    if (candUrl && looksLikeMediaObj) {
      const kind = kindFromMime(rawMime, {
        fileName: rawFileName,
        hasDimensions: Boolean(width || height),
        hintImage,
      });
      pushUniqueBotImage(images, seen, {
        kind,
        url: candUrl,
        previewUrl: safeLo || candUrl,
        mimetype: rawMime,
        fileName: rawFileName,
        fileLength,
        width,
        height,
        caption,
      });
    }
  }

  // If an object holds nested highResMedia/previewMedia pair (camelCase or snake_case)
  const hiPair = node.highResMedia || node.high_res_media || null;
  const loPair = node.previewMedia || node.preview_media || null;
  if (hiPair || loPair) {
    const hiM = extractBotMediaMetadata(hiPair || loPair, { hintImage: true });
    const loM = loPair ? extractBotMediaMetadata(loPair, { hintImage: true }) : null;
    if (hiM && hiM.mediaKey) {
      pushUniqueBotImage(images, seen, { kind: kindFromMime(hiM.mimetype, { hintImage: true }), media: hiM, previewMedia: loM, caption });
    } else if (hiM && hiM.url && isAllowedCdnUrl(hiM.url)) {
      pushUniqueBotImage(images, seen, {
        kind: kindFromMime(hiM.mimetype, { hintImage: true }),
        url: hiM.url,
        previewUrl: loM?.url && isAllowedCdnUrl(loM.url) ? loM.url : hiM.url,
        mimetype: hiM.mimetype,
        width: hiM.width,
        height: hiM.height,
        caption,
      });
    }
  }

  const nextCtx = {
    typeName,
    caption: typeof node.caption === 'string' && node.caption.trim() ? node.caption.trim() : ctx.caption,
  };
  for (const [k, v] of Object.entries(node)) {
    if (k === 'highResMedia' || k === 'previewMedia' || k === 'high_res_media' || k === 'preview_media') continue;
    if (v && typeof v === 'object') {
      collectMediaFromJson(v, images, seen, depth + 1, { ...nextCtx, parentKey: k });
    }
  }
}

function extractBotMetadataImages(...candidates) {
  const images = [];
  const seen = new Set();
  for (const obj of candidates) {
    if (!obj || typeof obj !== 'object') continue;
    const bm = obj.messageContextInfo?.botMetadata || obj.contextInfo?.botMetadata || obj.botMetadata;
    if (!bm || typeof bm !== 'object') continue;
    const list = bm.unifiedResponseMutation?.mediaDetailsMetadataList;
    if (Array.isArray(list)) {
      for (const item of list) {
        const hi = extractBotMediaMetadata(item?.highResMedia || item?.previewMedia);
        const lo = item?.previewMedia ? extractBotMediaMetadata(item.previewMedia) : null;
        if (hi) {
          pushUniqueBotImage(images, seen, { id: item?.id || null, media: hi, previewMedia: lo, caption: null });
        }
      }
    }
    if (bm.resolvedToolCallMetadata?.resolutionDataSerialized) {
      try {
        const parsed = JSON.parse(bm.resolvedToolCallMetadata.resolutionDataSerialized);
        collectMediaFromJson(parsed, images, seen);
      } catch {
        // ignore non-JSON tool resolution data
      }
    }
  }
  return images;
}

function decodeUnifiedResponsePayload(ur) {
  if (!ur || typeof ur !== 'object') return null;
  let buf = null;
  if (ur.gzipData && (Buffer.isBuffer(ur.gzipData) || ur.gzipData instanceof Uint8Array) && ur.gzipData.length) {
    try {
      buf = zlib.gunzipSync(ur.gzipData);
    } catch {
      buf = null;
    }
  }
  if (!buf && ur.data && (Buffer.isBuffer(ur.data) || ur.data instanceof Uint8Array) && ur.data.length) {
    buf = Buffer.from(ur.data);
  }
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

function stripContainerImageMarkdown(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/!\[[^\]]*\]\(container:\/\/[^)]+\)\s*/gi, '')
    .replace(/!\[[^\]]*\]\(container:\/\/[^\s)]*$/gi, '')
    .trim();
}

function extractRichResponse(rich) {
  if (!rich || typeof rich !== 'object') return { text: '', images: [] };
  const parts = [];
  const images = [];
  const seen = new Set();
  if (Array.isArray(rich.submessages)) {
    for (const sub of rich.submessages) {
      if (!sub || typeof sub !== 'object') continue;
      if (typeof sub.messageText === 'string' && sub.messageText.trim()) {
        parts.push(sub.messageText.trim());
      }
      if (sub.codeMetadata && Array.isArray(sub.codeMetadata.codeBlocks)) {
        const lang = sub.codeMetadata.codeLanguage || '';
        const code = sub.codeMetadata.codeBlocks.map((b) => b?.codeContent || '').join('');
        if (code.trim()) {
          parts.push(`\`\`\`${lang}\n${code}\n\`\`\``);
        }
      }
      if (sub.tableMetadata && Array.isArray(sub.tableMetadata.rows)) {
        const lines = [];
        if (sub.tableMetadata.title) lines.push(sub.tableMetadata.title);
        for (const row of sub.tableMetadata.rows) {
          if (Array.isArray(row?.items)) lines.push(row.items.join(' | '));
        }
        if (lines.length) parts.push(lines.join('\n'));
      }
      if (sub.latexMetadata?.text) {
        parts.push(String(sub.latexMetadata.text));
      } else if (Array.isArray(sub.latexMetadata?.expressions)) {
        const exprs = sub.latexMetadata.expressions
          .map((e) => e?.latexExpression || e?.fallbackText || '')
          .filter(Boolean);
        if (exprs.length) parts.push(exprs.join('\n'));
      }
      if (sub.imageMetadata?.imageUrl) {
        const u = sub.imageMetadata.imageUrl;
        const url = u.imageHighResUrl || u.imagePreviewUrl || null;
        if (url) {
          pushUniqueBotImage(images, seen, {
            url,
            previewUrl: u.imagePreviewUrl || url,
            caption: typeof sub.imageMetadata.imageText === 'string' ? sub.imageMetadata.imageText : null,
          });
        }
      } else if (sub.imageMetadata) {
        parts.push('[Image]');
      }
      if (sub.gridImageMetadata) {
        const urls = Array.isArray(sub.gridImageMetadata.imageUrls) ? sub.gridImageMetadata.imageUrls : [];
        let added = 0;
        for (const u of urls) {
          const url = u?.imageHighResUrl || u?.imagePreviewUrl || null;
          if (url) {
            pushUniqueBotImage(images, seen, { url, previewUrl: u.imagePreviewUrl || url, caption: null });
            added += 1;
          }
        }
        if (!added && sub.gridImageMetadata.gridImageUrl) {
          const u = sub.gridImageMetadata.gridImageUrl;
          const url = u.imageHighResUrl || u.imagePreviewUrl || null;
          if (url) {
            pushUniqueBotImage(images, seen, { url, previewUrl: u.imagePreviewUrl || url, caption: null });
            added += 1;
          }
        }
        if (!added) parts.push('[Image]');
      }
    }
  }
  const urJson = decodeUnifiedResponsePayload(rich.unifiedResponse);
  if (urJson) {
    collectMediaFromJson(urJson, images, seen);
  }
  const origUrJson = decodeUnifiedResponsePayload(rich.originalRecipientMetadata);
  if (origUrJson) {
    collectMediaFromJson(origUrJson, images, seen);
  }
  let text = parts.join('\n\n').trim();
  if (images.length) {
    text = stripContainerImageMarkdown(text);
  }
  return { text, images };
}

function extractRichResponseText(rich) {
  return extractRichResponse(rich).text;
}

function summarizeQuoted(quotedRaw) {
  const unwrapped = unwrapMessage(quotedRaw);
  if (!unwrapped) return '';
  if (typeof unwrapped.conversation === 'string') return unwrapped.conversation;
  if (unwrapped.extendedTextMessage?.text) return unwrapped.extendedTextMessage.text;
  if (unwrapped.richResponseMessage) {
    return extractRichResponseText(unwrapped.richResponseMessage) || '[AI Response]';
  }
  if (unwrapped.imageMessage) return unwrapped.imageMessage.caption ? `[Image] ${unwrapped.imageMessage.caption}` : '[Image]';
  if (unwrapped.videoMessage) return unwrapped.videoMessage.caption ? `[Video] ${unwrapped.videoMessage.caption}` : '[Video]';
  if (unwrapped.ptvMessage) return '[Video note]';
  if (unwrapped.audioMessage) return unwrapped.audioMessage.ptt ? '[Voice message]' : '[Audio]';
  if (unwrapped.documentMessage) return `[Document: ${unwrapped.documentMessage.fileName || 'file'}]`;
  if (unwrapped.stickerMessage) return '[Sticker]';
  if (unwrapped.locationMessage || unwrapped.liveLocationMessage) return '[Location]';
  if (unwrapped.contactMessage || unwrapped.contactsArrayMessage) return '[Contact]';
  return '[Message]';
}

export function extractMessagePayload(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'object') return null;
  const unwrapped = unwrapMessage(rawMessage);
  if (!unwrapped || typeof unwrapped !== 'object') return null;

  // Skip internal/non-display protocol updates (revoke/edit handled separately)
  if (unwrapped.protocolMessage) {
    const pType = unwrapped.protocolMessage.type;
    if (pType === 0 || pType === 'REVOKE') {
      return { kind: 'revoke', targetId: unwrapped.protocolMessage.key?.id || null };
    }
    if ((pType === 14 || pType === 'MESSAGE_EDIT') && unwrapped.protocolMessage.editedMessage) {
      const inner = extractMessagePayload(unwrapped.protocolMessage.editedMessage);
      const outerBotImgs = extractBotMetadataImages(rawMessage, unwrapped, unwrapped.protocolMessage);
      const mergedImgs = [...(inner?.images || []), ...outerBotImgs];
      return {
        kind: 'edit',
        targetId: unwrapped.protocolMessage.key?.id || null,
        type: inner?.type || 'text',
        text: mergedImgs.length ? stripContainerImageMarkdown(inner?.text || '') : (inner?.text || ''),
        caption: inner?.caption || null,
        fileName: inner?.fileName || null,
        media: inner?.media || null,
        thumbnail: inner?.thumbnail || null,
        images: mergedImgs.length ? mergedImgs : null,
      };
    }
    return null;
  }

  if (
    unwrapped.senderKeyDistributionMessage &&
    Object.keys(unwrapped).filter((k) => k !== 'messageContextInfo').length === 1
  ) {
    return null;
  }
  if (unwrapped.reactionMessage || unwrapped.encReactionMessage || unwrapped.pollUpdateMessage) {
    return null;
  }
  if (unwrapped.messageContextInfo && Object.keys(unwrapped).length === 1) {
    return null;
  }

  const contextInfo =
    unwrapped.extendedTextMessage?.contextInfo ||
    unwrapped.richResponseMessage?.contextInfo ||
    unwrapped.imageMessage?.contextInfo ||
    unwrapped.videoMessage?.contextInfo ||
    unwrapped.ptvMessage?.contextInfo ||
    unwrapped.audioMessage?.contextInfo ||
    unwrapped.documentMessage?.contextInfo ||
    unwrapped.stickerMessage?.contextInfo ||
    null;

  let quoted = null;
  if (contextInfo?.quotedMessage) {
    const qText = summarizeQuoted(contextInfo.quotedMessage);
    if (qText) {
      quoted = {
        id: contextInfo.stanzaId || null,
        participant: contextInfo.participant ? stripDevice(contextInfo.participant) : null,
        text: qText.slice(0, 200),
      };
    }
  }

  const botMetaImages = extractBotMetadataImages(rawMessage, unwrapped, unwrapped.extendedTextMessage, unwrapped.richResponseMessage);
  const attachBotImages = (base) => {
    if (!botMetaImages.length) return base;
    const seen = new Set();
    const merged = [];
    for (const im of (base.images || [])) pushUniqueBotImage(merged, seen, im);
    for (const im of botMetaImages) pushUniqueBotImage(merged, seen, im);
    return {
      ...base,
      text: merged.length ? stripContainerImageMarkdown(base.text || '') : base.text,
      images: merged.length ? merged : null,
    };
  };

  if (typeof unwrapped.conversation === 'string') {
    return attachBotImages({ kind: 'message', type: 'text', text: unwrapped.conversation, caption: null, fileName: null, quoted });
  }
  if (unwrapped.extendedTextMessage) {
    return attachBotImages({ kind: 'message', type: 'text', text: unwrapped.extendedTextMessage.text || '', caption: null, fileName: null, quoted });
  }
  if (unwrapped.richResponseMessage) {
    const rich = extractRichResponse(unwrapped.richResponseMessage);
    if (!rich.text && !rich.images.length && !botMetaImages.length) return null;
    return attachBotImages({
      kind: 'message',
      type: 'text',
      text: rich.text,
      caption: null,
      fileName: null,
      quoted,
      images: rich.images.length ? rich.images : null,
    });
  }
  if (unwrapped.imageMessage) {
    const desc = extractMediaDescriptor(unwrapped.imageMessage, 'imageMessage');
    const caption = unwrapped.imageMessage.caption || '';
    if (!desc && !caption && unwrapped.imageMessage.imageSourceType) {
      // Ignore empty "Creating your image..." placeholder until final edit arrives
      return null;
    }
    return {
      kind: 'message',
      type: 'image',
      text: caption,
      caption: caption || null,
      fileName: null,
      quoted,
      media: desc,
      thumbnail: extractThumbnail(unwrapped.imageMessage),
    };
  }
  if (unwrapped.videoMessage) {
    const caption = unwrapped.videoMessage.caption || '';
    return {
      kind: 'message',
      type: 'video',
      text: caption,
      caption: caption || null,
      fileName: null,
      quoted,
      media: extractMediaDescriptor(unwrapped.videoMessage, 'videoMessage'),
      thumbnail: extractThumbnail(unwrapped.videoMessage),
    };
  }
  if (unwrapped.ptvMessage) {
    const caption = unwrapped.ptvMessage.caption || '';
    return {
      kind: 'message',
      type: 'video',
      text: caption,
      caption: caption || null,
      fileName: null,
      quoted,
      media: extractMediaDescriptor(unwrapped.ptvMessage, 'ptvMessage'),
      thumbnail: extractThumbnail(unwrapped.ptvMessage),
    };
  }
  if (unwrapped.audioMessage) {
    return {
      kind: 'message',
      type: unwrapped.audioMessage.ptt ? 'ptt' : 'audio',
      text: '',
      caption: null,
      fileName: null,
      quoted,
      media: extractMediaDescriptor(unwrapped.audioMessage, 'audioMessage'),
      thumbnail: null,
    };
  }
  if (unwrapped.documentMessage) {
    const fileName = unwrapped.documentMessage.fileName || 'Document';
    const caption = unwrapped.documentMessage.caption || '';
    return {
      kind: 'message',
      type: 'document',
      text: caption,
      caption: caption || null,
      fileName,
      quoted,
      media: extractMediaDescriptor(unwrapped.documentMessage, 'documentMessage'),
      thumbnail: extractThumbnail(unwrapped.documentMessage),
    };
  }
  if (unwrapped.stickerMessage) {
    return {
      kind: 'message',
      type: 'sticker',
      text: '',
      caption: null,
      fileName: null,
      quoted,
      media: extractMediaDescriptor(unwrapped.stickerMessage, 'stickerMessage'),
      thumbnail: null,
    };
  }
  if (unwrapped.locationMessage || unwrapped.liveLocationMessage) {
    const loc = unwrapped.locationMessage || unwrapped.liveLocationMessage;
    const label = loc.name || loc.address || `${loc.degreesLatitude ?? ''}, ${loc.degreesLongitude ?? ''}`;
    return { kind: 'message', type: 'location', text: label.trim(), caption: null, fileName: null, quoted };
  }
  if (unwrapped.contactMessage) {
    return { kind: 'message', type: 'contact', text: unwrapped.contactMessage.displayName || 'Contact', caption: null, fileName: null, quoted };
  }
  if (unwrapped.contactsArrayMessage) {
    const count = unwrapped.contactsArrayMessage.contacts?.length || 1;
    return { kind: 'message', type: 'contact', text: `${count} contacts`, caption: null, fileName: null, quoted };
  }
  const poll = unwrapped.pollCreationMessage || unwrapped.pollCreationMessageV2 || unwrapped.pollCreationMessageV3;
  if (poll) {
    return { kind: 'message', type: 'poll', text: poll.name || 'Poll', caption: null, fileName: null, quoted };
  }
  if (unwrapped.call) {
    return { kind: 'message', type: 'system', text: 'Call', caption: null, fileName: null, quoted: null };
  }
  return null;
}

export function formatPreview(record) {
  if (!record) return '';
  if (record.deleted) return 'This message was deleted';
  const body = stripContainerImageMarkdown((record.text || '').replace(/\s+/g, ' ').trim());
  const labels = {
    image: 'Photo',
    video: 'Video',
    ptt: 'Voice message',
    audio: 'Audio',
    sticker: 'Sticker',
    location: 'Location',
    contact: 'Contact',
    poll: 'Poll',
    document: record.fileName ? `File: ${record.fileName}` : 'Document',
    system: body || 'System notice',
  };
  if (record.type === 'text') {
    if (body) return body.slice(0, 120);
    if (record.images?.length) {
      const first = record.images[0];
      if (first?.kind === 'document' || first?.media?.protoKey === 'documentMessage') {
        const name = first.fileName || first.media?.fileName;
        return (name ? `[File: ${name}]` : '[Document]').slice(0, 120);
      }
      if (first?.kind === 'video') return '[Video]';
      return '[Photo]';
    }
    if (/!\[[^\]]*\]\(container:\/\//i.test(record.text || '')) return '[Photo]';
    return '';
  }
  if (record.type === 'system') return labels.system.slice(0, 120);
  const tag = labels[record.type] || 'Message';
  return (body ? `[${tag}] ${body}` : `[${tag}]`).slice(0, 120);
}

function safeWriteText(filePath, text) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, text, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    fs.writeFileSync(filePath, text, 'utf8');
  }
}

function safeWriteJson(filePath, data) {
  const json = JSON.stringify(data);
  safeWriteText(filePath, json);
  return json;
}

export class ChatStore {
  constructor(dataDir, { db = null } = {}) {
    this.dataDir = dataDir;
    this.messagesDir = path.join(dataDir, 'messages');
    this.metaPath = path.join(dataDir, 'meta.json');
    this.db = db || null;

    this.chats = new Map();
    this.contacts = new Map();
    this.lidToPn = new Map();
    this.pnToLid = new Map();
    this.messagesCache = new Map();

    this.dirtyMeta = false;
    this.dirtyChats = new Set();
    this.deletedChats = new Set();
    this.saveTimer = null;
    this.dbWriteChain = Promise.resolve();
    this.clearSeq = 0;
    this.revision = 1;

    this.ensureDirs();
    if (!this.db) {
      this.loadMeta();
    }
  }

  ensureDirs() {
    fs.mkdirSync(this.messagesDir, { recursive: true });
  }

  bumpRevision() {
    this.revision += 1;
  }

  messageFilePath(jid) {
    const hex = Buffer.from(jid, 'utf8').toString('hex');
    return path.join(this.messagesDir, `${hex}.json`);
  }

  applyMetaObject(raw) {
    if (!raw || typeof raw !== 'object') return;
    if (raw.lidToPn && typeof raw.lidToPn === 'object') {
      for (const [lid, pn] of Object.entries(raw.lidToPn)) {
        this.lidToPn.set(stripDevice(lid), stripDevice(pn));
        this.pnToLid.set(stripDevice(pn), stripDevice(lid));
      }
    }
    if (raw.contacts && typeof raw.contacts === 'object') {
      for (const [jid, c] of Object.entries(raw.contacts)) {
        if (c && typeof c === 'object') this.contacts.set(stripDevice(jid), c);
      }
    }
    if (raw.chats && typeof raw.chats === 'object') {
      for (const [jid, ch] of Object.entries(raw.chats)) {
        if (ch && typeof ch === 'object') {
          const norm = stripDevice(jid);
          if (!isIgnoredJid(norm)) {
            this.chats.set(norm, { ...ch, jid: norm, aiContext: normalizeAiContext(ch.aiContext) });
          }
        }
      }
    }
  }

  loadMeta() {
    if (!fs.existsSync(this.metaPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.metaPath, 'utf8'));
      this.applyMetaObject(raw);
    } catch {
      // Corrupt metadata is ignored so the bridge can recover cleanly
    }
  }

  async hydrate() {
    if (!this.db) return;
    this.chats.clear();
    this.contacts.clear();
    this.lidToPn.clear();
    this.pnToLid.clear();
    this.messagesCache.clear();
    this.dirtyMeta = false;
    this.dirtyChats.clear();
    this.deletedChats.clear();

    try {
      if (fs.existsSync(this.metaPath)) fs.unlinkSync(this.metaPath);
      if (fs.existsSync(this.messagesDir)) fs.rmSync(this.messagesDir, { recursive: true, force: true });
    } catch {
      // ignore local ephemeral cleanup errors
    }
    this.ensureDirs();

    const meta = await this.db.getKv('store_meta');
    if (meta && typeof meta === 'object') {
      this.applyMetaObject(meta);
      try {
        safeWriteJson(this.metaPath, meta);
      } catch {
        // ignore local mirror error
      }
    }

    const rows = await this.db.getAllChatMessages();
    for (const row of rows) {
      if (row && typeof row.jid === 'string' && typeof row.data_json === 'string') {
        try {
          safeWriteText(this.messageFilePath(row.jid), row.data_json);
        } catch {
          // ignore local mirror error
        }
      }
    }
    this.bumpRevision();
  }

  evictMessagesCache(keepJid = null) {
    if (this.messagesCache.size <= MAX_CACHED_CHATS) return;
    for (const key of this.messagesCache.keys()) {
      if (this.messagesCache.size <= MAX_CACHED_CHATS) break;
      if (key === keepJid || this.dirtyChats.has(key)) continue;
      this.messagesCache.delete(key);
    }
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DEBOUNCE_MS);
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref();
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    let metaJson = null;
    const dirtyChatJsons = [];
    const deletedChats = Array.from(this.deletedChats);
    const flushSeq = this.clearSeq;
    try {
      this.ensureDirs();
      if (this.dirtyMeta) {
        metaJson = safeWriteJson(this.metaPath, {
          chats: Object.fromEntries(this.chats),
          contacts: Object.fromEntries(this.contacts),
          lidToPn: Object.fromEntries(this.lidToPn),
        });
        this.dirtyMeta = false;
      }
      for (const jid of Array.from(this.dirtyChats)) {
        const list = this.messagesCache.get(jid);
        if (list) {
          const json = safeWriteJson(this.messageFilePath(jid), list);
          if (this.db) dirtyChatJsons.push([jid, json]);
        }
        this.dirtyChats.delete(jid);
      }
      this.deletedChats.clear();
    } catch (err) {
      console.error('[store] flush error:', err.message);
    }

    if (this.db && (metaJson !== null || dirtyChatJsons.length || deletedChats.length)) {
      const db = this.db;
      this.dbWriteChain = this.dbWriteChain
        .catch(() => {})
        .then(async () => {
          try {
            await db.flushStore({ metaJson, dirtyChatJsons, deletedChats });
          } catch (err) {
            console.error('[store] postgres flush error:', err?.message || err);
            if (this.clearSeq === flushSeq) {
              if (metaJson !== null) this.dirtyMeta = true;
              for (const [jid] of dirtyChatJsons) {
                if (this.messagesCache.has(jid)) this.dirtyChats.add(jid);
              }
              for (const jid of deletedChats) this.deletedChats.add(jid);
            }
          }
        });
    }
    this.evictMessagesCache();
  }

  async flushAsync() {
    this.flush();
    if (this.db) {
      await this.dbWriteChain.catch(() => {});
    }
  }

  clearAll() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.clearSeq += 1;
    this.chats.clear();
    this.contacts.clear();
    this.lidToPn.clear();
    this.pnToLid.clear();
    this.messagesCache.clear();
    this.dirtyMeta = false;
    this.dirtyChats.clear();
    this.deletedChats.clear();
    try {
      // Remove only WhatsApp chat/media files so AI settings (ai-settings.json) survive logout/re-pair.
      for (const rel of ['meta.json', 'messages', 'media', 'bot-debug.jsonl']) {
        const target = path.join(this.dataDir, rel);
        if (fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    } catch (err) {
      console.error('[store] clearAll error:', err.message);
    }
    this.ensureDirs();
    this.bumpRevision();

    if (this.db) {
      const db = this.db;
      const p = this.dbWriteChain
        .catch(() => {})
        .then(async () => {
          try {
            await db.clearStoreData();
          } catch (err) {
            console.error('[store] postgres clearAll error:', err?.message || err);
          }
        });
      this.dbWriteChain = p;
      return p;
    }
    return undefined;
  }

  registerLidMapping(rawLid, rawPn) {
    const lid = stripDevice(rawLid);
    const pn = stripDevice(rawPn);
    if (!isLidJid(lid) || !isPnJid(pn)) return;
    const prev = this.lidToPn.get(lid);
    if (prev === pn && !this.chats.has(lid)) return;

    this.lidToPn.set(lid, pn);
    this.pnToLid.set(pn, lid);
    this.dirtyMeta = true;

    // Merge contact info from lid -> pn
    const lidContact = this.contacts.get(lid);
    if (lidContact) {
      this.upsertContact(pn, lidContact);
    }

    // Merge any existing @lid chat into the @s.whatsapp.net chat
    if (this.chats.has(lid)) {
      this.mergeChats(lid, pn);
    }
    this.scheduleSave();
  }

  mergeChats(sourceJid, targetJid) {
    if (sourceJid === targetJid) return;
    const srcChat = this.chats.get(sourceJid);
    const dstChat = this.chats.get(targetJid) || this.createEmptyChat(targetJid);
    const srcMsgs = this.loadMessages(sourceJid, { resolve: false });
    const dstMsgs = this.loadMessages(targetJid, { resolve: false });

    const byId = new Map();
    for (const m of dstMsgs) byId.set(m.id, m);
    for (const m of srcMsgs) {
      if (!byId.has(m.id)) {
        byId.set(m.id, { ...m, jid: targetJid });
      }
    }
    const merged = Array.from(byId.values())
      .sort(compareMessagesChronologically)
      .slice(-MAX_MESSAGES_PER_CHAT);

    this.messagesCache.set(targetJid, merged);
    this.messagesCache.delete(sourceJid);
    this.dirtyChats.add(targetJid);
    this.dirtyChats.delete(sourceJid);
    this.deletedChats.delete(targetJid);
    this.deletedChats.add(sourceJid);

    try {
      const srcFile = this.messageFilePath(sourceJid);
      if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
    } catch {
      // ignore
    }

    if (srcChat) {
      if (!dstChat.name && srcChat.name) dstChat.name = srcChat.name;
      if (!dstChat.altJid && isLidJid(sourceJid)) dstChat.altJid = sourceJid;
      if (srcChat.aiMode === 'ai' || dstChat.aiMode === 'ai') {
        dstChat.aiMode = 'ai';
        dstChat.aiManualHuman = false;
      } else if (srcChat.aiManualHuman || dstChat.aiManualHuman) {
        dstChat.aiManualHuman = true;
      }
      const srcCtx = normalizeAiContext(srcChat.aiContext);
      const dstCtx = normalizeAiContext(dstChat.aiContext);
      const pickSrcStudio =
        (srcCtx.aiStudio.conversationId && !dstCtx.aiStudio.conversationId) ||
        (srcCtx.aiStudio.conversationId && dstCtx.aiStudio.conversationId && srcCtx.aiStudio.updatedAt > dstCtx.aiStudio.updatedAt) ||
        (!srcCtx.aiStudio.conversationId && !dstCtx.aiStudio.conversationId && srcCtx.aiStudio.hasServerTurn && !dstCtx.aiStudio.hasServerTurn);
      const pickSrcMeta =
        (srcCtx.metaAi.conversationId && !dstCtx.metaAi.conversationId) ||
        (srcCtx.metaAi.conversationId && dstCtx.metaAi.conversationId && srcCtx.metaAi.updatedAt > dstCtx.metaAi.updatedAt) ||
        (!srcCtx.metaAi.conversationId && !dstCtx.metaAi.conversationId && srcCtx.metaAi.hasServerTurn && !dstCtx.metaAi.hasServerTurn);
      const pickSrcReset = srcCtx.resetAtMs > dstCtx.resetAtMs || (srcCtx.resetAtMs === dstCtx.resetAtMs && srcCtx.resetAt > dstCtx.resetAt);
      dstChat.aiContext = {
        geminiSessionId: dstCtx.geminiSessionId || srcCtx.geminiSessionId || null,
        resetAt: pickSrcReset ? srcCtx.resetAt : dstCtx.resetAt,
        resetAtMs: pickSrcReset ? srcCtx.resetAtMs : dstCtx.resetAtMs,
        resetAfterMsgId: pickSrcReset ? srcCtx.resetAfterMsgId : dstCtx.resetAfterMsgId,
        aiStudio: pickSrcStudio ? { ...srcCtx.aiStudio } : { ...dstCtx.aiStudio },
        metaAi: pickSrcMeta ? { ...srcCtx.metaAi } : { ...dstCtx.metaAi },
      };
      dstChat.unreadCount = Math.max(dstChat.unreadCount || 0, srcChat.unreadCount || 0);
      if ((srcChat.lastTimestamp || 0) >= (dstChat.lastTimestamp || 0)) {
        dstChat.lastTimestamp = srcChat.lastTimestamp;
        dstChat.lastMessagePreview = srcChat.lastMessagePreview || dstChat.lastMessagePreview;
        dstChat.lastMessageFromMe = srcChat.lastMessageFromMe;
        dstChat.lastMessageStatus = srcChat.lastMessageStatus;
      }
    }

    this.chats.set(targetJid, dstChat);
    this.chats.delete(sourceJid);
    this.dirtyMeta = true;
    this.bumpRevision();
  }

  resolveJid(rawJid, rawAltJid = null) {
    const jid = stripDevice(rawJid);
    const alt = stripDevice(rawAltJid);
    if (alt) {
      if (isLidJid(jid) && isPnJid(alt)) this.registerLidMapping(jid, alt);
      else if (isPnJid(jid) && isLidJid(alt)) this.registerLidMapping(alt, jid);
    }
    if (isLidJid(jid) && this.lidToPn.has(jid)) {
      return this.lidToPn.get(jid);
    }
    return jid;
  }

  createEmptyChat(jid) {
    return {
      jid,
      altJid: isPnJid(jid) ? (this.pnToLid.get(jid) || null) : null,
      name: null,
      subject: null,
      isGroup: isGroupJid(jid),
      phone: jidToPhone(jid),
      unreadCount: 0,
      lastTimestamp: 0,
      lastMessagePreview: '',
      lastMessageFromMe: false,
      lastMessageStatus: null,
      aiMode: 'human',
      aiManualHuman: false,
      aiContext: createEmptyAiContext(),
    };
  }

  upsertContact(rawJid, data = {}) {
    const jid = this.resolveJid(rawJid);
    if (!jid || isIgnoredJid(jid)) return;

    if (data.lid && data.phoneNumber) {
      this.registerLidMapping(data.lid, data.phoneNumber);
    } else if (data.lid && isPnJid(jid)) {
      this.registerLidMapping(data.lid, jid);
    } else if (data.phoneNumber && isLidJid(rawJid)) {
      this.registerLidMapping(rawJid, data.phoneNumber);
    }

    const canonical = this.resolveJid(rawJid);
    const existing = this.contacts.get(canonical) || { name: null, notify: null, verifiedName: null };
    const next = {
      name: data.name || existing.name || null,
      notify: data.notify || existing.notify || null,
      verifiedName: data.verifiedName || existing.verifiedName || null,
    };

    if (
      next.name !== existing.name ||
      next.notify !== existing.notify ||
      next.verifiedName !== existing.verifiedName
    ) {
      this.contacts.set(canonical, next);
      const chat = this.chats.get(canonical);
      if (chat && !chat.isGroup) {
        const best = next.name || next.verifiedName || next.notify;
        if (best) chat.name = best;
      }
      this.dirtyMeta = true;
      this.bumpRevision();
      this.scheduleSave();
    }
  }

  getDisplayName(jid, fallbackPushName = null) {
    const canonical = this.resolveJid(jid);
    const chat = this.chats.get(canonical);
    if (chat?.isGroup) {
      return chat.subject || chat.name || 'Unnamed Group';
    }
    const contact = this.contacts.get(canonical);
    const best = contact?.name || contact?.verifiedName || chat?.name || contact?.notify || fallbackPushName;
    if (best) return best;
    if (canonical === '867051314767696@bot') return 'Meta AI';
    if (canonical === '13135550002@s.whatsapp.net') return 'Meta AI (History)';
    const phone = jidToPhone(canonical);
    if (phone) return `+${phone}`;
    return canonical.split('@')[0] || canonical;
  }

  upsertChat(rawChat) {
    if (!rawChat?.id) return null;
    if (rawChat.lidJid && rawChat.pnJid) {
      this.registerLidMapping(rawChat.lidJid, rawChat.pnJid);
    }
    const jid = this.resolveJid(rawChat.id, rawChat.pnJid || rawChat.lidJid || null);
    if (isIgnoredJid(jid)) return null;

    const existing = this.chats.get(jid) || this.createEmptyChat(jid);
    if (rawChat.name) {
      if (existing.isGroup) existing.subject = rawChat.name;
      existing.name = rawChat.name;
    }
    if (rawChat.subject && existing.isGroup) {
      existing.subject = rawChat.subject;
    }
    if (rawChat.conversationTimestamp != null) {
      const ts = toTimestampSeconds(rawChat.conversationTimestamp);
      if (ts > existing.lastTimestamp) existing.lastTimestamp = ts;
    }
    if (typeof rawChat.unreadCount === 'number' && rawChat.unreadCount >= 0) {
      existing.unreadCount = rawChat.unreadCount;
    }
    if (!existing.phone) existing.phone = jidToPhone(jid);

    this.chats.set(jid, existing);
    this.dirtyMeta = true;
    this.bumpRevision();
    this.scheduleSave();
    return existing;
  }

  updateChat(partial) {
    if (!partial?.id) return;
    const jid = this.resolveJid(partial.id);
    if (!this.chats.has(jid)) {
      if (partial.conversationTimestamp != null) this.upsertChat(partial);
      return;
    }
    const chat = this.chats.get(jid);
    if (partial.name) {
      chat.name = partial.name;
      if (chat.isGroup) chat.subject = partial.name;
    }
    if (partial.subject && chat.isGroup) chat.subject = partial.subject;
    if (partial.conversationTimestamp != null) {
      const ts = toTimestampSeconds(partial.conversationTimestamp);
      if (ts > chat.lastTimestamp) chat.lastTimestamp = ts;
    }
    if (typeof partial.unreadCount === 'number') {
      chat.unreadCount = Math.max(0, partial.unreadCount);
    }
    this.dirtyMeta = true;
    this.bumpRevision();
    this.scheduleSave();
  }

  ensureChat(rawJid) {
    const jid = this.resolveJid(rawJid);
    if (isIgnoredJid(jid)) return null;
    if (!this.chats.has(jid)) {
      const chat = this.createEmptyChat(jid);
      this.chats.set(jid, chat);
      this.dirtyMeta = true;
      this.bumpRevision();
      this.scheduleSave();
    }
    return this.chats.get(jid);
  }

  loadMessages(jid, { resolve = true } = {}) {
    const canonical = resolve ? this.resolveJid(jid) : stripDevice(jid);
    if (this.messagesCache.has(canonical)) {
      return this.messagesCache.get(canonical);
    }
    const file = this.messageFilePath(canonical);
    if (!fs.existsSync(file)) {
      const empty = [];
      this.messagesCache.set(canonical, empty);
      this.evictMessagesCache(canonical);
      return empty;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : [];
      this.messagesCache.set(canonical, list);
      this.evictMessagesCache(canonical);
      return list;
    } catch {
      const empty = [];
      this.messagesCache.set(canonical, empty);
      this.evictMessagesCache(canonical);
      return empty;
    }
  }

  upsertWAMessage(waMsg, { isRealtime = false } = {}) {
    if (!waMsg?.key?.id || !waMsg?.key?.remoteJid) return null;
    const jid = this.resolveJid(waMsg.key.remoteJid, waMsg.key.remoteJidAlt || null);
    if (isIgnoredJid(jid)) return null;

    const payload = extractMessagePayload(waMsg.message);
    if (!payload) return null;

    const list = this.loadMessages(jid);
    const chat = this.chats.get(jid) || this.createEmptyChat(jid);

    if (payload.kind === 'revoke' && payload.targetId) {
      const target = list.find((m) => m.id === payload.targetId);
      if (target) {
        target.deleted = true;
        target.text = '';
        target.caption = null;
        this.dirtyChats.add(jid);
        this.refreshChatSummary(chat, list);
        this.chats.set(jid, chat);
        this.dirtyMeta = true;
        this.bumpRevision();
        this.scheduleSave();
      }
      return null;
    }

    if (payload.kind === 'edit' && payload.targetId) {
      const botChat = isBotJid(jid);
      const target = list.find((m) => m.id === payload.targetId);
      if (target) {
        if (payload.text || payload.images?.length || payload.media || !botChat) {
          if (payload.text) {
            target.text = payload.text;
          } else if (!botChat || (payload.images?.length && /!\[[^\]]*\]\(container:\/\//i.test(target.text || ''))) {
            target.text = '';
          }
          if (payload.caption !== null && payload.caption !== undefined) {
            target.caption = payload.caption;
          } else if (!botChat) {
            target.caption = payload.caption;
          }
          if (payload.media && payload.type && payload.type !== 'text') {
            target.type = payload.type;
          } else if (payload.type && target.type === 'system') {
            target.type = payload.type;
          }
          if (payload.fileName) target.fileName = payload.fileName;
          if (payload.images?.length) target.images = payload.images;
          if (payload.media) target.media = payload.media;
          if (payload.thumbnail) target.thumbnail = payload.thumbnail;
          target.edited = !botChat;
        }
        this.dirtyChats.add(jid);
        this.refreshChatSummary(chat, list);
        this.chats.set(jid, chat);
        this.dirtyMeta = true;
        this.bumpRevision();
        this.scheduleSave();
        return target;
      }
      if (!payload.text && !payload.images?.length && !payload.media) return null;
      const fromMeEdit = Boolean(waMsg.key.fromMe);
      const participantEdit = waMsg.key.participant
        ? this.resolveJid(waMsg.key.participant, waMsg.key.participantAlt || null)
        : null;
      const editTimestamp = toTimestampSeconds(waMsg.messageTimestamp);
      const inserted = {
        id: payload.targetId,
        jid,
        fromMe: fromMeEdit,
        participant: participantEdit,
        senderName: fromMeEdit
          ? 'You'
          : this.getDisplayName(chat.isGroup && participantEdit ? participantEdit : jid, waMsg.pushName),
        timestamp: editTimestamp,
        insertedAtMs: nextInsertedAtMs(list, editTimestamp),
        type: payload.type || 'text',
        text: payload.text,
        caption: payload.caption,
        fileName: payload.fileName || null,
        status: typeof waMsg.status === 'number' ? waMsg.status : (fromMeEdit ? 2 : null),
        quoted: null,
        edited: !botChat,
        deleted: false,
        media: payload.media || null,
        thumbnail: payload.thumbnail || null,
        images: payload.images || null,
      };
      list.push(inserted);
      if (list.length > 1 && list[list.length - 2].timestamp > inserted.timestamp) {
        list.sort(compareMessagesChronologically);
      }
      if (list.length > MAX_MESSAGES_PER_CHAT) {
        list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);
      }
      if (isRealtime && !fromMeEdit) {
        chat.unreadCount = (chat.unreadCount || 0) + 1;
      }
      this.refreshChatSummary(chat, list);
      this.chats.set(jid, chat);
      this.dirtyChats.add(jid);
      this.dirtyMeta = true;
      this.bumpRevision();
      this.scheduleSave();
      return inserted;
    }

    const fromMe = Boolean(waMsg.key.fromMe);
    const participant = waMsg.key.participant
      ? this.resolveJid(waMsg.key.participant, waMsg.key.participantAlt || null)
      : null;

    if (!fromMe && waMsg.pushName) {
      const senderJid = chat.isGroup && participant ? participant : jid;
      if (!isGroupJid(senderJid)) {
        this.upsertContact(senderJid, { notify: waMsg.pushName });
      }
    }

    const timestamp = toTimestampSeconds(waMsg.messageTimestamp);
    const senderName = fromMe
      ? 'You'
      : this.getDisplayName(chat.isGroup && participant ? participant : jid, waMsg.pushName);

    let quoted = null;
    if (payload.quoted) {
      quoted = {
        id: payload.quoted.id,
        sender: payload.quoted.participant ? this.getDisplayName(payload.quoted.participant) : null,
        text: payload.quoted.text,
      };
    }

    const botChat = isBotJid(jid);
    const recordId = waMsg.botEditTargetId || waMsg.key.id;
    const record = {
      id: recordId,
      jid,
      fromMe,
      participant,
      senderName,
      timestamp,
      insertedAtMs: nextInsertedAtMs(list, timestamp),
      type: payload.type,
      text: payload.text,
      caption: payload.caption,
      fileName: payload.fileName,
      status: typeof waMsg.status === 'number' ? waMsg.status : (fromMe ? 2 : null),
      quoted,
      edited: !botChat && Boolean(waMsg.message?.editedMessage),
      deleted: false,
      media: payload.media || null,
      thumbnail: payload.thumbnail || null,
      images: payload.images || null,
    };

    const existingIdx = list.findIndex((m) => m.id === record.id);
    let isNew = false;
    if (existingIdx !== -1) {
      const prev = list[existingIdx];
      list[existingIdx] = {
        ...prev,
        ...record,
        type: record.media ? record.type : (prev.media && record.type === 'text' ? prev.type : record.type),
        text: record.text || prev.text,
        caption: record.caption ?? prev.caption,
        fileName: record.fileName || prev.fileName || null,
        quoted: record.quoted || prev.quoted,
        media: record.media || prev.media || null,
        thumbnail: record.thumbnail || prev.thumbnail || null,
        images: record.images?.length ? record.images : (prev.images || null),
        timestamp: prev.timestamp && waMsg.botEditTargetId ? prev.timestamp : record.timestamp,
        insertedAtMs: prev.insertedAtMs || record.insertedAtMs,
        status: Math.max(prev.status || 0, record.status || 0) || null,
      };
    } else {
      isNew = true;
      list.push(record);
      if (list.length > 1 && list[list.length - 2].timestamp > record.timestamp) {
        list.sort(compareMessagesChronologically);
      }
      if (list.length > MAX_MESSAGES_PER_CHAT) {
        list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);
      }
    }

    if (isNew && isRealtime && !fromMe) {
      chat.unreadCount = (chat.unreadCount || 0) + 1;
    }

    this.refreshChatSummary(chat, list);
    this.chats.set(jid, chat);
    this.dirtyChats.add(jid);
    this.dirtyMeta = true;
    this.bumpRevision();
    this.scheduleSave();
    return record;
  }

  refreshChatSummary(chat, list) {
    if (!list || list.length === 0) return;
    const last = list[list.length - 1];
    if (last.timestamp >= (chat.lastTimestamp || 0) || !chat.lastMessagePreview) {
      chat.lastTimestamp = Math.max(chat.lastTimestamp || 0, last.timestamp);
      chat.lastMessagePreview = formatPreview(last);
      chat.lastMessageFromMe = last.fromMe;
      chat.lastMessageStatus = last.fromMe ? last.status : null;
    }
  }

  updateMessageStatus(rawKey, status) {
    if (!rawKey?.id || !rawKey?.remoteJid || typeof status !== 'number') return;
    const jid = this.resolveJid(rawKey.remoteJid, rawKey.remoteJidAlt || null);
    const list = this.loadMessages(jid);
    const target = list.find((m) => m.id === rawKey.id);
    if (!target) return;
    if ((target.status || 0) >= status) return;
    target.status = status;
    this.dirtyChats.add(jid);
    const chat = this.chats.get(jid);
    if (chat && list[list.length - 1]?.id === target.id) {
      chat.lastMessageStatus = status;
      this.dirtyMeta = true;
    }
    this.bumpRevision();
    this.scheduleSave();
  }

  revokeMessage(rawKey) {
    if (!rawKey?.id || !rawKey?.remoteJid) return;
    const jid = this.resolveJid(rawKey.remoteJid, rawKey.remoteJidAlt || null);
    const list = this.loadMessages(jid);
    const target = list.find((m) => m.id === rawKey.id);
    if (!target || target.deleted) return;
    target.deleted = true;
    target.text = '';
    target.caption = null;
    this.dirtyChats.add(jid);
    const chat = this.chats.get(jid);
    if (chat) {
      this.refreshChatSummary(chat, list);
      this.dirtyMeta = true;
    }
    this.bumpRevision();
    this.scheduleSave();
  }

  setChatAiMode(rawJid, mode, { alwaysReplyAll = false } = {}) {
    const jid = this.resolveJid(rawJid);
    if (!jid || isIgnoredJid(jid) || isBotJid(jid) || jid === '13135550002@s.whatsapp.net') {
      throw new Error('AI auto-reply cannot be enabled on system or bot chats.');
    }
    const nextMode = mode === 'ai' ? 'ai' : 'human';
    const nextManualHuman = nextMode === 'human' && Boolean(alwaysReplyAll);
    const chat = this.chats.get(jid) || this.createEmptyChat(jid);
    if (chat.aiMode !== nextMode || Boolean(chat.aiManualHuman) !== nextManualHuman) {
      chat.aiMode = nextMode;
      chat.aiManualHuman = nextManualHuman;
      this.chats.set(jid, chat);
      this.dirtyMeta = true;
      this.bumpRevision();
      this.scheduleSave();
    }
    return nextMode;
  }

  isChatAiPaused(rawJid) {
    const jid = this.resolveJid(rawJid);
    const direct = this.chats.get(jid);
    if (direct && direct.aiManualHuman === true) return true;
    if (isLidJid(jid)) {
      for (const ch of this.chats.values()) {
        if (ch.altJid === jid && ch.aiManualHuman === true) return true;
      }
    }
    return false;
  }

  clearAllAiManualHuman() {
    let changed = false;
    for (const chat of this.chats.values()) {
      if (chat.aiManualHuman) {
        chat.aiManualHuman = false;
        changed = true;
      }
    }
    if (changed) {
      this.dirtyMeta = true;
      this.bumpRevision();
      this.scheduleSave();
    }
    return changed;
  }

  getChatAiMode(rawJid) {
    const jid = this.resolveJid(rawJid);
    const direct = this.chats.get(jid);
    if (direct && direct.aiMode === 'ai') return 'ai';
    if (isLidJid(jid)) {
      for (const ch of this.chats.values()) {
        if (ch.altJid === jid && ch.aiMode === 'ai') return 'ai';
      }
    }
    return 'human';
  }

  getChatAiContext(rawJid) {
    const jid = this.resolveJid(rawJid);
    const chat = this.chats.get(jid);
    const ctx = normalizeAiContext(chat?.aiContext);
    return {
      ...ctx,
      aiStudio: { ...ctx.aiStudio },
      metaAi: { ...ctx.metaAi },
    };
  }

  ensureChatGeminiSessionId(rawJid) {
    const jid = this.resolveJid(rawJid);
    if (!jid || isIgnoredJid(jid)) return null;
    const chat = this.chats.get(jid) || this.createEmptyChat(jid);
    const ctx = normalizeAiContext(chat.aiContext);
    if (!ctx.geminiSessionId) {
      ctx.geminiSessionId = crypto.randomUUID();
      chat.aiContext = ctx;
      this.chats.set(jid, chat);
      this.dirtyMeta = true;
      this.bumpRevision();
      this.scheduleSave();
    }
    return ctx.geminiSessionId;
  }

  updateChatAiStudioState(rawJid, patch = {}) {
    const jid = this.resolveJid(rawJid);
    if (!jid || isIgnoredJid(jid)) return null;
    const chat = this.chats.get(jid) || this.createEmptyChat(jid);
    const ctx = normalizeAiContext(chat.aiContext);
    const nextStudio = { ...ctx.aiStudio };

    if (patch.clearConversation === true) {
      nextStudio.conversationId = null;
      nextStudio.hasServerTurn = false;
      nextStudio.model = null;
      nextStudio.turns = 0;
      nextStudio.lastError = null;
    }
    if (patch.conversationId !== undefined) {
      nextStudio.conversationId = isValidConversationId(patch.conversationId)
        ? patch.conversationId.trim()
        : null;
      if (nextStudio.conversationId) nextStudio.hasServerTurn = true;
    }
    if (typeof patch.hasServerTurn === 'boolean') {
      nextStudio.hasServerTurn = patch.hasServerTurn || Boolean(nextStudio.conversationId);
    }
    if (patch.model !== undefined) {
      nextStudio.model = typeof patch.model === 'string' && patch.model.trim()
        ? patch.model.trim().slice(0, 120)
        : null;
    }
    if (typeof patch.turns === 'number' && Number.isFinite(patch.turns) && patch.turns >= 0) {
      nextStudio.turns = Math.floor(patch.turns);
    }
    if (patch.incrementTurns === true) {
      nextStudio.turns = (nextStudio.turns || 0) + 1;
    }
    if (patch.lastError !== undefined) {
      nextStudio.lastError = typeof patch.lastError === 'string' && patch.lastError.trim()
        ? patch.lastError.trim().slice(0, 300)
        : null;
    }
    nextStudio.updatedAt = Date.now();

    ctx.aiStudio = nextStudio;
    chat.aiContext = ctx;
    this.chats.set(jid, chat);
    this.dirtyMeta = true;
    this.bumpRevision();
    this.scheduleSave();
    return { ...nextStudio };
  }

  updateChatMetaAiState(rawJid, patch = {}) {
    const jid = this.resolveJid(rawJid);
    if (!jid || isIgnoredJid(jid)) return null;
    const chat = this.chats.get(jid) || this.createEmptyChat(jid);
    const ctx = normalizeAiContext(chat.aiContext);
    const nextMeta = { ...ctx.metaAi };

    if (patch.clearConversation === true) {
      nextMeta.conversationId = null;
      nextMeta.hasServerTurn = false;
      nextMeta.mode = null;
      nextMeta.turns = 0;
      nextMeta.lastError = null;
    }
    if (patch.conversationId !== undefined) {
      nextMeta.conversationId = isValidConversationId(patch.conversationId)
        ? patch.conversationId.trim()
        : null;
      if (nextMeta.conversationId) nextMeta.hasServerTurn = true;
    }
    if (typeof patch.hasServerTurn === 'boolean') {
      nextMeta.hasServerTurn = patch.hasServerTurn || Boolean(nextMeta.conversationId);
    }
    if (patch.mode !== undefined) {
      nextMeta.mode = typeof patch.mode === 'string' && patch.mode.trim()
        ? patch.mode.trim().slice(0, 40)
        : null;
    }
    if (typeof patch.turns === 'number' && Number.isFinite(patch.turns) && patch.turns >= 0) {
      nextMeta.turns = Math.floor(patch.turns);
    }
    if (patch.incrementTurns === true) {
      nextMeta.turns = (nextMeta.turns || 0) + 1;
    }
    if (patch.lastError !== undefined) {
      nextMeta.lastError = typeof patch.lastError === 'string' && patch.lastError.trim()
        ? patch.lastError.trim().slice(0, 300)
        : null;
    }
    nextMeta.updatedAt = Date.now();

    ctx.metaAi = nextMeta;
    chat.aiContext = ctx;
    this.chats.set(jid, chat);
    this.dirtyMeta = true;
    this.bumpRevision();
    this.scheduleSave();
    return { ...nextMeta };
  }

  resetChatAiContext(rawJid, { scope = 'all' } = {}) {
    const jid = this.resolveJid(rawJid);
    if (!jid || isIgnoredJid(jid) || isBotJid(jid) || jid === '13135550002@s.whatsapp.net') {
      throw new Error('AI context cannot be reset on system or bot chats.');
    }
    const chat = this.chats.get(jid) || this.createEmptyChat(jid);
    const ctx = normalizeAiContext(chat.aiContext);
    const list = this.loadMessages(jid);
    const nowMs = Date.now();
    const lastMsgId = list.length ? list[list.length - 1].id : null;

    if (scope === 'all' || scope === 'gemini') {
      ctx.geminiSessionId = crypto.randomUUID();
      ctx.resetAt = Math.floor(nowMs / 1000);
      ctx.resetAtMs = nowMs;
      ctx.resetAfterMsgId = lastMsgId;
    }
    if (scope === 'all' || scope === 'aistudio') {
      ctx.aiStudio = {
        conversationId: null,
        hasServerTurn: false,
        model: null,
        turns: 0,
        updatedAt: nowMs,
        lastError: null,
      };
      if (scope === 'aistudio') {
        ctx.resetAt = Math.floor(nowMs / 1000);
        ctx.resetAtMs = nowMs;
        ctx.resetAfterMsgId = lastMsgId;
      }
    }
    if (scope === 'all' || scope === 'metaai') {
      ctx.metaAi = {
        conversationId: null,
        hasServerTurn: false,
        mode: null,
        turns: 0,
        updatedAt: nowMs,
        lastError: null,
      };
      if (scope === 'metaai') {
        ctx.resetAt = Math.floor(nowMs / 1000);
        ctx.resetAtMs = nowMs;
        ctx.resetAfterMsgId = lastMsgId;
      }
    }

    chat.aiContext = ctx;
    this.chats.set(jid, chat);
    this.dirtyMeta = true;
    this.bumpRevision();
    this.scheduleSave();
    return formatPublicAiContext(ctx);
  }

  markChatRead(rawJid) {
    const jid = this.resolveJid(rawJid);
    const chat = this.chats.get(jid);
    if (!chat || chat.unreadCount === 0) return false;
    chat.unreadCount = 0;
    this.dirtyMeta = true;
    this.bumpRevision();
    this.scheduleSave();
    return true;
  }

  getChats({ search = '', filter = 'all', limit = 200 } = {}) {
    const q = search.trim().toLowerCase();
    const out = [];
    for (const chat of this.chats.values()) {
      if (isIgnoredJid(chat.jid)) continue;
      if (filter === 'unread' && !(chat.unreadCount > 0)) continue;
      if (filter === 'groups' && !chat.isGroup) continue;
      if (filter === 'bots' && !isBotJid(chat.jid)) continue;

      const displayName = this.getDisplayName(chat.jid);
      if (q) {
        const hay = `${displayName} ${chat.phone || ''} ${chat.jid} ${chat.lastMessagePreview || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }

      out.push({
        jid: chat.jid,
        name: displayName,
        phone: chat.phone,
        isGroup: Boolean(chat.isGroup),
        isBot: isBotJid(chat.jid),
        unreadCount: chat.unreadCount || 0,
        lastTimestamp: chat.lastTimestamp || 0,
        lastMessagePreview: chat.lastMessagePreview || '',
        lastMessageFromMe: Boolean(chat.lastMessageFromMe),
        lastMessageStatus: chat.lastMessageStatus ?? null,
        aiMode: chat.aiMode === 'ai' ? 'ai' : 'human',
        aiManualHuman: Boolean(chat.aiManualHuman),
        aiContext: formatPublicAiContext(chat.aiContext),
      });
    }

    out.sort((a, b) => (b.lastTimestamp - a.lastTimestamp) || a.name.localeCompare(b.name));
    return out.slice(0, Math.max(1, Math.min(500, limit)));
  }

  getMessageRecord(rawJid, id) {
    if (!rawJid || !id) return null;
    const jid = this.resolveJid(rawJid);
    const list = this.loadMessages(jid);
    return list.find((m) => m.id === id) || null;
  }

  getMessages(rawJid, { limit = 100 } = {}) {
    const jid = this.resolveJid(rawJid);
    const list = this.loadMessages(jid);
    const safeLimit = Math.max(1, Math.min(MAX_MESSAGES_PER_CHAT, limit));
    const slice = list.slice(-safeLimit).map((m) => {
      const { media, images, ...rest } = m;
      return {
        ...rest,
        senderName: m.fromMe
          ? 'You'
          : this.getDisplayName(m.participant || m.jid, m.senderName),
        hasMedia: Boolean(media && (media.url || media.directPath)),
        mimetype: media?.mimetype || null,
        fileSize: media?.fileLength ?? null,
        width: media?.width ?? null,
        height: media?.height ?? null,
        seconds: media?.seconds ?? null,
        richImages: Array.isArray(images) && images.length
          ? images.map((im, index) => ({
              index,
              kind: im?.kind || (im?.media?.protoKey === 'documentMessage' ? 'document' : im?.media?.protoKey === 'videoMessage' ? 'video' : im?.media?.protoKey === 'audioMessage' ? 'audio' : 'image'),
              caption: im?.caption || null,
              fileName: im?.fileName || im?.media?.fileName || null,
              mimetype: im?.mimetype || im?.media?.mimetype || null,
              fileSize: im?.fileLength ?? im?.media?.fileLength ?? null,
              width: im?.width ?? im?.media?.width ?? null,
              height: im?.height ?? im?.media?.height ?? null,
            }))
          : null,
      };
    });
    const chat = this.chats.get(jid);
    return {
      jid,
      chat: chat
        ? {
            jid,
            name: this.getDisplayName(jid),
            phone: chat.phone,
            isGroup: Boolean(chat.isGroup),
            isBot: isBotJid(jid),
            unreadCount: chat.unreadCount || 0,
            aiMode: chat.aiMode === 'ai' ? 'ai' : 'human',
            aiManualHuman: Boolean(chat.aiManualHuman),
            aiContext: formatPublicAiContext(chat.aiContext),
          }
        : {
            jid,
            name: this.getDisplayName(jid),
            phone: jidToPhone(jid),
            isGroup: isGroupJid(jid),
            isBot: isBotJid(jid),
            unreadCount: 0,
            aiMode: 'human',
            aiManualHuman: false,
            aiContext: formatPublicAiContext(null),
          },
      messages: slice,
      total: list.length,
    };
  }
}
