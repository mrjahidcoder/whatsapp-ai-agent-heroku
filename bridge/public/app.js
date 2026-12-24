(function () {
  'use strict';

  var CSRF = '';
  var APP_NAME = 'Personal WhatsApp';

  var state = {
    authenticated: false,
    connected: false,
    revision: 0,
    lastChatsRevision: -1,
    lastMsgsRevision: -1,
    lastMsgsJid: null,
    lastRenderedMsgSig: '',
    msgLimit: 200,
    chats: [],
    activeJid: null,
    activeChat: null,
    messages: [],
    search: '',
    filter: 'all',
    replyTo: null,
    pendingFile: null,
    pendingFileUrl: null,
    pollTimer: null,
    searchTimer: null,
    sending: false,
    lastQr: null,
    activeTab: 'qr',
    aiSettings: null,
    aiFormProvider: 'gemini',
    clearGeminiKey: false,
    clearAiStudioUrl: false,
    clearAiStudioKey: false,
    clearMetaAiUrl: false,
    clearMetaAiKey: false,
  };

  var AVATAR_COLORS = ['#00a884', '#2b8a9e', '#6c7ae0', '#9c6ade', '#d97757', '#c0567a', '#3d9970', '#4f86c6', '#b8863b'];
  var MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
  var SEND_ICON_SVG = '<svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>';

  var CHAT_MODEL_PRESETS = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemma-4-26b-a4b-it',
    'gemma-4-31b-it',
  ];

  var AISTUDIO_MODEL_PRESETS = [
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.1-flash-lite',
    'gemini-4-hydrogen',
    'gemma-4-26b-a4b-it',
    'gemma-4-31b-it',
  ];

  function $(id) { return document.getElementById(id); }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function b64Utf8(str) {
    var bytes = new TextEncoder().encode(String(str || ''));
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function linkify(text) {
    var parts = String(text == null ? '' : text).split(/(https?:\/\/[^\s]+)/g);
    var out = '';
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      if (part.indexOf('http://') === 0 || part.indexOf('https://') === 0) {
        var clean = part.replace(/[.,!?;:)\]]+$/, '');
        var trailing = part.slice(clean.length);
        try {
          var u = new URL(clean);
          if (u.protocol === 'http:' || u.protocol === 'https:') {
            out += '<a href="' + escapeHtml(u.href) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(clean) + '</a>' + escapeHtml(trailing);
            continue;
          }
        } catch (e) {
          // fall through
        }
      }
      out += escapeHtml(part);
    }
    return out;
  }

  function colorFor(seed) {
    var s = String(seed || '');
    var h = 0;
    for (var i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
  }

  function initialsFor(name) {
    var clean = String(name || '?').replace(/[^\p{L}\p{N}\s+]/gu, '').trim();
    if (!clean) return '?';
    if (clean[0] === '+' && clean.length >= 3) return clean.slice(-2);
    var words = clean.split(/\s+/);
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
    return clean.slice(0, 2).toUpperCase();
  }

  function formatTime(unixSec) {
    if (!unixSec) return '';
    return new Date(unixSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatChatTime(unixSec) {
    if (!unixSec) return '';
    var d = new Date(unixSec * 1000);
    var now = new Date();
    if (d.toDateString() === now.toDateString()) return formatTime(unixSec);
    var y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { day: '2-digit', month: 'short' });
  }

  function formatDateDivider(unixSec) {
    var d = new Date(unixSec * 1000);
    var now = new Date();
    if (d.toDateString() === now.toDateString()) return 'Today';
    var y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function renderTick(status) {
    if (status == null || status === 1) return '<span class="tick" title="Pending">&#128337;</span>';
    if (status === 0) return '<span class="tick" style="color:var(--danger);" title="Failed">!</span>';
    if (status === 2) return '<span class="tick" title="Sent">&#10003;</span>';
    if (status === 3) return '<span class="tick" title="Delivered">&#10003;&#10003;</span>';
    if (status >= 4) return '<span class="tick read" title="Read">&#10003;&#10003;</span>';
    return '';
  }

  var toastTimer = null;
  function showToast(msg, isError) {
    var el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (isError ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 3600);
  }

  function setBrandName(name) {
    APP_NAME = name || 'Personal WhatsApp';
    document.title = APP_NAME;
    $('login-title').textContent = APP_NAME;
    $('setup-brand-name').textContent = APP_NAME;
    $('empty-brand-name').textContent = APP_NAME;
  }

  function showOnlyView(id) {
    ['boot-view', 'login-view', 'setup-view', 'app-view'].forEach(function (v) {
      $(v).classList.toggle('hidden', v !== id);
    });
  }

  function enterLoginView(errorMsg) {
    clearTimeout(state.pollTimer);
    state.authenticated = false;
    state.connected = false;
    CSRF = '';
    document.querySelectorAll('.modal-backdrop, .lightbox-backdrop').forEach(function (m) {
      m.classList.add('hidden');
    });
    showOnlyView('login-view');
    var errEl = $('login-error');
    if (errorMsg) {
      errEl.textContent = errorMsg;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
    $('login-password').value = '';
    setTimeout(function () { $('login-password').focus(); }, 30);
  }

  function apiFetch(endpoint, opts) {
    opts = opts || {};
    var method = opts.method || 'GET';
    var qs = opts.query ? '?' + new URLSearchParams(opts.query).toString() : '';
    var fetchOpts = { method: method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (method !== 'GET' && method !== 'HEAD') {
      fetchOpts.headers['Content-Type'] = 'application/json';
      if (CSRF) fetchOpts.headers['X-CSRF-Token'] = CSRF;
      fetchOpts.body = JSON.stringify(opts.body || {});
    }
    return fetch('/api/' + endpoint + qs, fetchOpts).then(function (res) {
      return res.json().catch(function () {
        return { ok: false, error: 'Invalid server response (HTTP ' + res.status + ').' };
      }).then(function (data) {
        if (res.status === 401 && data && data.code === 'AUTH_REQUIRED') {
          enterLoginView('Session expired. Please sign in again.');
          return Promise.reject(new Error('Session expired'));
        }
        return data;
      });
    });
  }

  function mediaUrl(jid, id, opts) {
    opts = opts || {};
    var params = new URLSearchParams({ jid: jid, id: id });
    if (opts.img !== undefined && opts.img !== null) params.set('img', String(opts.img));
    if (opts.download) params.set('download', '1');
    if (opts.v) params.set('v', String(opts.v));
    return '/api/media?' + params.toString();
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function safeThumbStyle(b64) {
    if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return '';
    return ' style="background-image:url(data:image/jpeg;base64,' + b64 + ');"';
  }

  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }

  function openLightbox(url, caption) {
    $('lightbox-img').src = url;
    var dl = url + (url.indexOf('?') === -1 ? '?' : '&') + 'download=1';
    $('lightbox-download').href = dl;
    var capEl = $('lightbox-caption');
    if (caption) {
      capEl.textContent = caption;
      capEl.classList.remove('hidden');
    } else {
      capEl.textContent = '';
      capEl.classList.add('hidden');
    }
    $('lightbox-modal').classList.remove('hidden');
  }

  function closeLightbox() {
    $('lightbox-modal').classList.add('hidden');
    $('lightbox-img').removeAttribute('src');
  }

  // Setup view helpers
  function setStatusPill(text, tone) {
    $('setup-status-pill').className = 'status-pill' + (tone ? ' ' + tone : '');
    $('setup-status-text').textContent = text;
  }

  function switchTab(tab) {
    state.activeTab = tab;
    $('tab-qr').classList.toggle('active', tab === 'qr');
    $('tab-pair').classList.toggle('active', tab === 'pair');
    $('tab-qr').setAttribute('aria-selected', tab === 'qr' ? 'true' : 'false');
    $('tab-pair').setAttribute('aria-selected', tab === 'pair' ? 'true' : 'false');
    $('panel-qr').classList.toggle('hidden', tab !== 'qr');
    $('panel-pair').classList.toggle('hidden', tab !== 'pair');
  }

  function updateSetupView(data) {
    $('setup-offline').classList.add('hidden');
    var alertEl = $('setup-alert');
    var statusMap = {
      connecting: ['Connecting...', 'warn'],
      qr: ['Waiting for QR scan', 'warn'],
      pairing: ['Waiting for phone code', 'warn'],
      connected: ['Connected', 'ok'],
      logged_out: ['Logged out', 'err'],
      disconnected: ['Disconnected', 'err'],
    };
    var info = statusMap[data.status] || [data.status || 'Unknown', ''];
    setStatusPill(info[0], info[1]);

    if (data.lastError) {
      alertEl.textContent = data.lastError;
      alertEl.classList.remove('hidden');
    } else {
      alertEl.classList.add('hidden');
    }

    var qrBox = $('qr-box');
    if (data.qr) {
      if (state.lastQr !== data.qr) {
        state.lastQr = data.qr;
        qrBox.className = 'qr-box';
        qrBox.innerHTML = '';
        var img = document.createElement('img');
        img.src = data.qr;
        img.alt = 'WhatsApp QR code';
        qrBox.appendChild(img);
      }
    } else {
      state.lastQr = null;
      qrBox.className = 'qr-box empty';
      var msg = data.status === 'connecting'
        ? 'Connecting to WhatsApp and generating QR...'
        : 'Click "Reconnect / New QR" to generate a QR code.';
      qrBox.innerHTML = (data.status === 'connecting' ? '<div class="spinner"></div>' : '') +
        '<span>' + escapeHtml(msg) + '</span>';
    }

    if (data.pairingCode) {
      $('pair-code-value').textContent = data.pairingCode;
      $('pair-code-box').classList.remove('hidden');
    } else {
      $('pair-code-box').classList.add('hidden');
    }
  }

  function showConnectedView(data) {
    showOnlyView('app-view');
    var user = data.user || {};
    var name = user.name || 'WhatsApp';
    var phone = user.phone ? '+' + user.phone : 'Connected';
    $('me-name').textContent = name;
    $('me-phone').textContent = phone;
    $('me-avatar').textContent = initialsFor(name);
    $('me-avatar').style.background = colorFor(user.id || name);
  }

  function isChatEligibleForAi(chat) {
    return Boolean(chat && !chat.isBot && chat.jid !== '13135550002@s.whatsapp.net');
  }

  function isChatEffectiveAi(chat) {
    if (!isChatEligibleForAi(chat)) return false;
    var s = state.aiSettings;
    if (s && s.alwaysReplyAll) {
      if (chat.isGroup && s.groupReplyEnabled === false) return chat.aiMode === 'ai';
      return !chat.aiManualHuman;
    }
    return chat.aiMode === 'ai';
  }

  function updateChatModeToggle(chat) {
    var wrap = $('chat-mode-toggle');
    var eligible = isChatEligibleForAi(chat);
    wrap.classList.toggle('hidden', !eligible);
    if (!eligible) {
      updateAiStatusBanner(null);
      return;
    }
    var mode = isChatEffectiveAi(chat) ? 'ai' : 'human';
    wrap.querySelectorAll('.mode-btn').forEach(function (b) {
      var m = b.getAttribute('data-mode');
      b.classList.toggle('active', m === mode);
      b.classList.toggle('ai-on', m === 'ai' && mode === 'ai');
    });
    updateAiStatusBanner(chat);
  }

  function renderChats() {
    var listEl = $('chat-list');
    if (!state.chats.length) {
      var emptyMsg = state.search || state.filter !== 'all'
        ? 'No chats match your current filter.'
        : 'No chats cached yet. Recent synced chats and new messages will appear here automatically.';
      listEl.innerHTML = '<div class="sidebar-empty"><p>' + escapeHtml(emptyMsg) + '</p>' +
        '<button type="button" class="btn btn-secondary" id="sidebar-new-btn">Start New Chat</button></div>';
      var btn = $('sidebar-new-btn');
      if (btn) btn.addEventListener('click', function () { openModal('new-chat-modal'); });
      return;
    }

    var html = '';
    for (var i = 0; i < state.chats.length; i++) {
      var c = state.chats[i];
      var isActive = c.jid === state.activeJid;
      var unread = c.unreadCount > 0;
      var aiOn = isChatEffectiveAi(c) && (!c.isGroup || !state.aiSettings || state.aiSettings.groupReplyEnabled !== false);
      html += '<button type="button" class="chat-item' + (isActive ? ' active' : '') + '" data-jid="' + escapeHtml(c.jid) + '">' +
        '<div class="avatar" style="background:' + colorFor(c.jid) + ';">' + escapeHtml(initialsFor(c.name)) + '</div>' +
        '<div class="chat-meta">' +
          '<div class="chat-row-top">' +
            '<span class="chat-name-wrap"><span class="chat-name">' + escapeHtml(c.name) + '</span>' +
              (aiOn ? '<span class="ai-badge">AI</span>' : '') +
            '</span>' +
            '<span class="chat-time' + (unread ? ' unread' : '') + '">' + escapeHtml(formatChatTime(c.lastTimestamp)) + '</span>' +
          '</div>' +
          '<div class="chat-row-bottom">' +
            '<span class="chat-preview">' +
              (c.lastMessageFromMe ? renderTick(c.lastMessageStatus) : '') +
              '<span style="overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(c.lastMessagePreview || (c.isBot ? 'AI assistant' : (c.phone ? '+' + c.phone : 'No messages yet'))) + '</span>' +
            '</span>' +
            (unread ? '<span class="unread-badge">' + escapeHtml(c.unreadCount > 99 ? '99+' : c.unreadCount) + '</span>' : '') +
          '</div>' +
        '</div>' +
      '</button>';
    }
    listEl.innerHTML = html;
  }

  function loadChats(force) {
    if (!force && state.lastChatsRevision === state.revision) return Promise.resolve();
    return apiFetch('chats', {
      query: { search: state.search, filter: state.filter, limit: '250' },
    }).then(function (res) {
      if (!res.ok) return;
      state.chats = res.data.chats || [];
      state.lastChatsRevision = res.data.revision || state.revision;
      renderChats();
    }).catch(function () {});
  }

  function mediaLabel(m) {
    if (m.type === 'image') return 'Photo (older message)';
    if (m.type === 'video') return 'Video (older message)';
    if (m.type === 'ptt') return 'Voice message (older message)';
    if (m.type === 'audio') return 'Audio (older message)';
    if (m.type === 'sticker') return 'Sticker';
    if (m.type === 'location') return 'Location';
    if (m.type === 'contact') return 'Contact';
    if (m.type === 'poll') return 'Poll';
    if (m.type === 'document') return 'Document: ' + (m.fileName || 'file');
    return '';
  }

  function renderMediaHtml(m) {
    var out = '';
    if (m.richImages && m.richImages.length) {
      var imgItems = [];
      var otherItems = [];
      for (var r = 0; r < m.richImages.length; r++) {
        var item = m.richImages[r];
        if (!item.kind || item.kind === 'image') imgItems.push(item);
        else otherItems.push(item);
      }
      if (imgItems.length) {
        out += '<div class="bubble-rich-grid' + (imgItems.length === 1 ? ' single' : '') + '">';
        for (var riIdx = 0; riIdx < imgItems.length; riIdx++) {
          var ri = imgItems[riIdx];
          var rUrl = mediaUrl(m.jid, m.id, { img: ri.index });
          out += '<div class="bubble-img-wrap">' +
            '<img class="bubble-img" src="' + escapeHtml(rUrl) + '" loading="lazy" alt="AI image" data-media-src="' + escapeHtml(rUrl) + '" data-lightbox-url="' + escapeHtml(rUrl) + '" data-lightbox-caption="' + escapeHtml(ri.caption || '') + '">' +
            '</div>';
        }
        out += '</div>';
      }
      for (var oiIdx = 0; oiIdx < otherItems.length; oiIdx++) {
        var oi = otherItems[oiIdx];
        if (oi.kind === 'video') {
          var ovUrl = mediaUrl(m.jid, m.id, { img: oi.index });
          var ovSize = formatBytes(oi.fileSize);
          out += '<button type="button" class="bubble-video-btn" data-video-url="' + escapeHtml(ovUrl) + '">' +
            '<span class="pill">&#9654; Play video' + (ovSize ? ' (' + escapeHtml(ovSize) + ')' : '') + '</span></button>';
        } else if (oi.kind === 'audio') {
          out += '<audio class="bubble-audio" controls preload="none" src="' + escapeHtml(mediaUrl(m.jid, m.id, { img: oi.index })) + '"></audio>';
        } else {
          var odUrl = mediaUrl(m.jid, m.id, { img: oi.index, download: true });
          var odSize = formatBytes(oi.fileSize);
          var odName = oi.fileName || 'Document';
          out += '<a class="bubble-doc" href="' + escapeHtml(odUrl) + '" download="' + escapeHtml(odName) + '">' +
            '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#00a884" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><polyline points="9 15 12 18 15 15"/></svg>' +
            '<div style="min-width:0;"><div class="bubble-doc-name">' + escapeHtml(odName) + '</div>' +
            '<div class="bubble-doc-meta">' + escapeHtml(odSize ? odSize + ' · Download' : 'Download') + '</div></div></a>';
        }
      }
    }
    if (!m.hasMedia) {
      if (m.type === 'document' || m.type === 'image' || m.type === 'video' || m.type === 'audio' || m.type === 'ptt' || m.type === 'sticker') {
        var rLabel = m.type === 'document' ? (m.fileName || 'Document') : mediaLabel(m);
        out += '<button type="button" class="bubble-doc" data-recover-jid="' + escapeHtml(m.jid) + '" data-recover-id="' + escapeHtml(m.id) + '" data-recover-type="' + escapeHtml(m.type) + '" data-recover-name="' + escapeHtml(m.fileName || '') + '">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#8696a0" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>' +
          '<div style="min-width:0;"><div class="bubble-doc-name">' + escapeHtml(rLabel || 'Media') + '</div>' +
          '<div class="bubble-doc-meta">Click to fetch from phone</div></div></button>';
        return out;
      }
      var tag = mediaLabel(m);
      if (tag) out += '<div class="bubble-media-tag">' + escapeHtml(tag) + '</div>';
      return out;
    }
    var url = mediaUrl(m.jid, m.id);
    if (m.type === 'image') {
      var thumbAttr = safeThumbStyle(m.thumbnail);
      out += '<div class="bubble-img-wrap' + (thumbAttr ? ' has-thumb' : '') + '"' + thumbAttr + '>' +
        '<img class="bubble-img" src="' + escapeHtml(url) + '" loading="lazy" alt="Photo" data-media-src="' + escapeHtml(url) + '" data-lightbox-url="' + escapeHtml(url) + '" data-lightbox-caption="' + escapeHtml(m.text || '') + '">' +
        '</div>';
    } else if (m.type === 'sticker') {
      out += '<img class="bubble-sticker" src="' + escapeHtml(url) + '" loading="lazy" alt="Sticker" data-media-src="' + escapeHtml(url) + '" data-lightbox-url="' + escapeHtml(url) + '">';
    } else if (m.type === 'video') {
      var vThumb = safeThumbStyle(m.thumbnail);
      var vSize = formatBytes(m.fileSize);
      out += '<button type="button" class="bubble-video-btn" data-video-url="' + escapeHtml(url) + '"' + vThumb + '>' +
        '<span class="pill">&#9654; Play video' + (vSize ? ' (' + escapeHtml(vSize) + ')' : '') + '</span></button>';
    } else if (m.type === 'ptt' || m.type === 'audio') {
      out += '<audio class="bubble-audio" controls preload="none" src="' + escapeHtml(url) + '"></audio>';
    } else if (m.type === 'document') {
      var dSize = formatBytes(m.fileSize);
      if (m.fileSize && m.fileSize > 100 * 1024 * 1024) {
        out += '<div class="bubble-doc">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#8696a0" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>' +
          '<div style="min-width:0;"><div class="bubble-doc-name">' + escapeHtml(m.fileName || 'Document') + '</div>' +
          '<div class="bubble-doc-meta">' + escapeHtml(dSize + ' · Larger than 100 MB limit') + '</div></div></div>';
      } else {
        var dlUrl = mediaUrl(m.jid, m.id, { download: true });
        out += '<a class="bubble-doc" href="' + escapeHtml(dlUrl) + '" download="' + escapeHtml(m.fileName || 'file') + '">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#00a884" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><polyline points="9 15 12 18 15 15"/></svg>' +
          '<div style="min-width:0;"><div class="bubble-doc-name">' + escapeHtml(m.fileName || 'Document') + '</div>' +
          '<div class="bubble-doc-meta">' + escapeHtml(dSize ? dSize + ' · Download' : 'Download') + '</div></div></a>';
      }
    } else {
      var fallbackTag = mediaLabel(m);
      if (fallbackTag) out += '<div class="bubble-media-tag">' + escapeHtml(fallbackTag) + '</div>';
    }
    return out;
  }

  function buildMessagesSignature(chat, messages) {
    var parts = [chat ? chat.jid : '', chat && chat.isGroup ? '1' : '0'];
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      parts.push(
        (m.id || '') + ':' +
        (m.timestamp || 0) + ':' +
        (m.deleted ? '1' : '0') + ':' +
        (m.edited ? '1' : '0') + ':' +
        (m.status == null ? '' : m.status) + ':' +
        (m.hasMedia ? '1' : '0') + ':' +
        (m.richImages ? m.richImages.length : 0) + ':' +
        (m.text ? m.text.length : 0) + ':' +
        (m.text ? m.text.slice(0, 24) + m.text.slice(-24) : '')
      );
    }
    return parts.join('|');
  }

  function renderMessages(forceScroll) {
    var wrap = $('messages-wrap');
    var wasNearBottom = (wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight) < 90;

    var chat = state.activeChat;
    if (chat) {
      $('active-title').textContent = chat.name || chat.jid;
      $('active-sub').textContent = chat.isBot ? 'AI assistant' : (chat.isGroup ? 'Group chat' : (chat.phone ? '+' + chat.phone : chat.jid));
      $('active-avatar').textContent = initialsFor(chat.name || chat.jid);
      $('active-avatar').style.background = colorFor(chat.jid);
      updateChatModeToggle(chat);
    }

    var sig = buildMessagesSignature(chat, state.messages);
    if (!forceScroll && sig === state.lastRenderedMsgSig) {
      return;
    }
    state.lastRenderedMsgSig = sig;

    if (!state.messages.length) {
      wrap.innerHTML = '<div class="date-divider">No messages in this chat yet. Send one below.</div>';
      return;
    }

    var html = '<div class="load-older-wrap"><button type="button" class="load-older-btn" id="load-older-btn">Load older messages</button></div>';
    var lastDay = '';
    for (var i = 0; i < state.messages.length; i++) {
      var m = state.messages[i];
      var day = formatDateDivider(m.timestamp);
      if (day !== lastDay) {
        lastDay = day;
        html += '<div class="date-divider">' + escapeHtml(day) + '</div>';
      }
      var dir = m.fromMe ? 'out' : 'in';
      html += '<div class="msg-row ' + dir + '">';
      html += '<div class="bubble">';
      if (!m.fromMe && chat && chat.isGroup && m.senderName) {
        html += '<div class="bubble-sender" style="color:' + colorFor(m.participant || m.senderName) + ';">' + escapeHtml(m.senderName) + '</div>';
      }
      if (m.quoted && m.quoted.text) {
        html += '<div class="bubble-quoted">' +
          (m.quoted.sender ? '<div class="q-sender">' + escapeHtml(m.quoted.sender) + '</div>' : '') +
          '<div>' + escapeHtml(m.quoted.text) + '</div></div>';
      }
      if (m.deleted) {
        html += '<div class="bubble-deleted">This message was deleted</div>';
      } else {
        html += renderMediaHtml(m);
        if (m.text) {
          var displayText = m.text;
          var hasCompleteContainer = /!\[[^\]]*\]\(container:\/\/[^)]+\)/i.test(displayText);
          var hasPartialContainer = /!\[[^\]]*\]\(container:\/\/[^\s)]*$/i.test(displayText);
          if (hasCompleteContainer || hasPartialContainer) {
            displayText = displayText
              .replace(/!\[[^\]]*\]\(container:\/\/[^)]+\)\s*/gi, '')
              .replace(/!\[[^\]]*\]\(container:\/\/[^\s)]*$/gi, '')
              .trim();
            if (!(m.richImages && m.richImages.length) && !m.hasMedia) {
              html += '<div class="bubble-media-tag">' + (hasPartialContainer && !hasCompleteContainer ? 'Loading media...' : 'Meta AI image (older web message — regenerate to view here)') + '</div>';
            }
          }
          if (displayText) {
            html += '<div class="bubble-text">' + linkify(displayText) + '</div>';
          }
        }
      }
      html += '<div class="bubble-footer">' +
        (m.edited && !m.deleted ? '<span>edited</span>' : '') +
        '<span>' + escapeHtml(formatTime(m.timestamp)) + '</span>' +
        (m.fromMe ? renderTick(m.status) : '') +
        '</div>';
      html += '</div>';

      if (!m.deleted) {
        html += '<button type="button" class="reply-trigger" data-reply-id="' + escapeHtml(m.id) + '" title="Reply">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>' +
          '</button>';
      }
      html += '</div>';
    }

    wrap.innerHTML = html;
    if (forceScroll || wasNearBottom) {
      wrap.scrollTop = wrap.scrollHeight;
    }
  }

  function loadMessages(jid, force, forceScroll) {
    if (!jid) return Promise.resolve();
    if (!force && state.lastMsgsJid === jid && state.lastMsgsRevision === state.revision) {
      return Promise.resolve();
    }
    return apiFetch('messages', { query: { jid: jid, limit: String(state.msgLimit) } }).then(function (res) {
      if (!res.ok || state.activeJid !== jid) return;
      state.activeChat = res.data.chat;
      state.messages = res.data.messages || [];
      state.lastMsgsJid = jid;
      state.lastMsgsRevision = res.data.revision || state.revision;
      renderMessages(forceScroll);
    }).catch(function () {});
  }

  function selectChat(jid) {
    if (!jid) return;
    state.activeJid = jid;
    state.msgLimit = 200;
    state.replyTo = null;
    clearPendingFile();
    updateReplyBar();
    $('pane-empty').classList.add('hidden');
    $('pane-active').classList.remove('hidden');
    $('app-view').classList.add('chat-open');
    renderChats();
    loadMessages(jid, true, true);
    apiFetch('chats/read', { method: 'POST', body: { jid: jid } }).then(function () {
      for (var i = 0; i < state.chats.length; i++) {
        if (state.chats[i].jid === jid) state.chats[i].unreadCount = 0;
      }
      renderChats();
    }).catch(function () {});
    $('composer-input').focus();
    syncComposerSize();
  }

  function updateReplyBar() {
    var bar = $('reply-bar');
    if (!state.replyTo) {
      bar.classList.add('hidden');
      return;
    }
    $('reply-bar-sender').textContent = state.replyTo.sender || 'Message';
    $('reply-bar-body').textContent = state.replyTo.text || '[Message]';
    bar.classList.remove('hidden');
  }

  function schedulePoll(ms) {
    clearTimeout(state.pollTimer);
    if (!state.authenticated) return;
    state.pollTimer = setTimeout(pollStatus, ms);
  }

  function pollStatus() {
    if (!state.authenticated) return;
    if (document.hidden) {
      schedulePoll(5000);
      return;
    }
    apiFetch('status').then(function (res) {
      if (!res.ok) {
        showOnlyView('setup-view');
        $('setup-alert').textContent = res.error || 'Error communicating with server.';
        $('setup-alert').classList.remove('hidden');
        schedulePoll(3500);
        return;
      }
      var data = res.data;
      var prevRev = state.revision;
      var wasConnected = state.connected;
      state.connected = Boolean(data.connected);
      state.revision = data.revision || state.revision;

      if (state.connected) {
        showConnectedView(data);
        var force = !wasConnected;
        loadChats(force);
        if (state.activeJid) loadMessages(state.activeJid, force, force);
        if (force && !state.aiSettings) loadAiSettings();
        else if (state.revision !== prevRev && state.activeChat && isChatEffectiveAi(state.activeChat)) loadAiSettings();
        schedulePoll(state.activeChat && state.activeChat.isBot ? 1500 : 3000);
      } else {
        showOnlyView('setup-view');
        updateSetupView(data);
        schedulePoll(data.status === 'qr' || data.status === 'pairing' || data.status === 'connecting' ? 2000 : 4000);
      }
    }).catch(function () {
      if (!state.authenticated) return;
      state.connected = false;
      showOnlyView('setup-view');
      setStatusPill('Offline', 'err');
      $('setup-offline').classList.remove('hidden');
      schedulePoll(4000);
    });
  }

  // AI settings
  function loadAiSettings() {
    return apiFetch('ai/settings').then(function (res) {
      if (res.ok && res.data) {
        state.aiSettings = res.data;
        updateChatModeToggle(state.activeChat);
        renderChats();
      }
    }).catch(function () {});
  }

  function formatActivityTime(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) {
      return '';
    }
  }

  function renderAiActivity() {
    var box = $('ai-activity-list');
    var list = (state.aiSettings && Array.isArray(state.aiSettings.activity)) ? state.aiSettings.activity : [];
    if (!list.length) {
      box.innerHTML = '<div class="hint">No AI auto-reply activity yet.</div>';
      return;
    }
    var labels = {
      sent: 'SENT',
      skipped: 'SKIP',
      error: 'ERROR',
      test_ok: 'TEST OK',
      test_error: 'TEST ERR',
    };
    var html = '';
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var cls = labels[item.status] ? item.status : 'skipped';
      var who = item.chat ? ' ' + escapeHtml(item.chat) : '';
      var prov = item.provider === 'aistudio'
        ? 'AI Studio'
        : (item.provider === 'metaai' ? 'Meta AI' : 'Gemini');
      var mdl = item.model ? ' · ' + escapeHtml(item.model) : '';
      html += '<div class="ai-act-row">' +
        '<div class="ai-act-head">' +
          '<span class="ai-act-tag ' + cls + '">' + (labels[item.status] || 'INFO') + '</span>' +
          '<span class="ai-act-meta">' + escapeHtml(formatActivityTime(item.at)) + ' · ' + prov + who + mdl + '</span>' +
        '</div>' +
        '<div class="ai-act-detail">' + escapeHtml(item.detail || '') + '</div>' +
      '</div>';
    }
    box.innerHTML = html;
  }

  function updateAiStatusBanner(chatOverride) {
    var banner = $('ai-status-banner');
    var chat = chatOverride !== undefined ? chatOverride : state.activeChat;
    if (!isChatEffectiveAi(chat)) {
      banner.classList.add('hidden');
      banner.classList.remove('warn', 'error', 'ok');
      return;
    }
    var s = state.aiSettings;
    if (!s) {
      banner.classList.add('hidden');
      return;
    }
    var textEl = $('ai-banner-text');
    var btnEl = $('ai-banner-action');
    var resetBtn = $('ai-banner-reset');
    var isStudio = s.aiProvider === 'aistudio';
    var isMeta = s.aiProvider === 'metaai';
    var ctx = chat.aiContext || {};
    var prefix = (s.alwaysReplyAll ? 'Always AI · ' : '') + (chat.isGroup ? 'Group · ' : '');
    banner.classList.remove('hidden', 'warn', 'error', 'ok');
    resetBtn.classList.remove('hidden');

    if (chat.isGroup && s.groupReplyEnabled === false) {
      banner.classList.add('warn');
      textEl.textContent = 'AI mode is ON for this group, but Group AI Reply is OFF in AI Settings.';
      btnEl.textContent = 'Enable Groups';
      btnEl.setAttribute('data-action', 'enable-groups');
    } else if (isStudio && !s.aiStudioUrl) {
      banner.classList.add('warn');
      textEl.textContent = 'AI mode is ON, but AI Studio API Server URL is not configured.';
      btnEl.textContent = 'Configure';
      btnEl.setAttribute('data-action', 'settings');
    } else if (isMeta && !s.metaAiUrl) {
      banner.classList.add('warn');
      textEl.textContent = 'AI mode is ON, but Meta AI API Server URL is not configured.';
      btnEl.textContent = 'Configure';
      btnEl.setAttribute('data-action', 'settings');
    } else if (!isStudio && !isMeta && !s.hasGeminiKey) {
      banner.classList.add('warn');
      textEl.textContent = 'AI mode is ON, but no Gemini API key is saved — AI will not reply yet.';
      btnEl.textContent = 'Add API Key';
      btnEl.setAttribute('data-action', 'settings');
    } else if (!s.globalEnabled) {
      banner.classList.add('warn');
      textEl.textContent = (s.alwaysReplyAll ? 'Always Reply from AI is ON' : 'AI mode is ON') + ', but Master Switch is OFF — AI will not reply yet.';
      btnEl.textContent = 'Turn On Now';
      btnEl.setAttribute('data-action', 'enable');
    } else if (isStudio && ctx.aiStudioLastError) {
      banner.classList.add('error');
      textEl.textContent = 'AI Studio API error: ' + ctx.aiStudioLastError;
      btnEl.textContent = 'AI Settings';
      btnEl.setAttribute('data-action', 'settings');
    } else if (isMeta && ctx.metaAiLastError) {
      banner.classList.add('error');
      textEl.textContent = 'Meta AI API error: ' + ctx.metaAiLastError;
      btnEl.textContent = 'AI Settings';
      btnEl.setAttribute('data-action', 'settings');
    } else if (s.lastError && (!s.lastError.provider || s.lastError.provider === s.aiProvider)) {
      banner.classList.add('error');
      var errProv = isStudio ? 'AI Studio' : (isMeta ? 'Meta AI' : 'AI');
      var errMdl = s.lastError.model || (isStudio ? (s.aiStudioModel || 'active') : (isMeta ? (s.metaAiMode || 'instant') : s.aiModel));
      textEl.textContent = errProv + ' reply error (' + errMdl + '): ' + s.lastError.detail;
      btnEl.textContent = 'AI Settings';
      btnEl.setAttribute('data-action', 'settings');
    } else if (isStudio) {
      banner.classList.add('ok');
      var threadLabel = ctx.aiStudioConversationId
        ? 'Thread ' + ctx.aiStudioConversationId.slice(0, 10) + '… (' + (ctx.aiStudioTurns || 0) + 't)'
        : (ctx.aiStudioHasServerTurn ? 'Live thread (unsaved ID)' : 'New thread on next msg');
      var modelLabel = ctx.aiStudioModel || s.aiStudioModel || 'active model';
      textEl.textContent = prefix + 'AI Studio API (' + modelLabel + ') · ' + threadLabel;
      btnEl.textContent = 'Settings';
      btnEl.setAttribute('data-action', 'settings');
    } else if (isMeta) {
      banner.classList.add('ok');
      var metaThreadLabel = ctx.metaAiConversationId
        ? 'Thread ' + ctx.metaAiConversationId.slice(0, 10) + '… (' + (ctx.metaAiTurns || 0) + 't)'
        : (ctx.metaAiHasServerTurn ? 'Live thread (unsaved ID)' : 'New thread on next msg');
      var metaModeLabel = ctx.metaAiMode || s.metaAiMode || 'instant';
      textEl.textContent = prefix + 'Meta AI API (' + metaModeLabel + ') · ' + metaThreadLabel;
      btnEl.textContent = 'Settings';
      btnEl.setAttribute('data-action', 'settings');
    } else {
      banner.classList.add('ok');
      var sessionLabel = ctx.geminiSessionId ? ' · Session ' + ctx.geminiSessionId.slice(0, 8) : '';
      var ctxCount = s.contextMessages || 20;
      textEl.textContent = prefix + 'Gemini API (' + s.aiModel + ') · Context window: ' + ctxCount + (ctxCount === 1 ? ' msg' : ' msgs') + sessionLabel;
      btnEl.textContent = 'Settings';
      btnEl.setAttribute('data-action', 'settings');
    }
  }

  function switchAiProviderTab(provider) {
    var target = provider === 'aistudio' ? 'aistudio' : (provider === 'metaai' ? 'metaai' : 'gemini');
    state.aiFormProvider = target;
    var isGemini = target === 'gemini';
    var isStudio = target === 'aistudio';
    var isMeta = target === 'metaai';
    $('ai-tab-gemini').classList.toggle('active', isGemini);
    $('ai-tab-aistudio').classList.toggle('active', isStudio);
    $('ai-tab-metaai').classList.toggle('active', isMeta);
    $('ai-tab-gemini').setAttribute('aria-selected', isGemini ? 'true' : 'false');
    $('ai-tab-aistudio').setAttribute('aria-selected', isStudio ? 'true' : 'false');
    $('ai-tab-metaai').setAttribute('aria-selected', isMeta ? 'true' : 'false');
    $('ai-panel-gemini').classList.toggle('hidden', !isGemini);
    $('ai-panel-aistudio').classList.toggle('hidden', !isStudio);
    $('ai-panel-metaai').classList.toggle('hidden', !isMeta);
    $('ai-test-run-prompt-wrap').classList.toggle('hidden', isGemini);
    if (isStudio) {
      $('ai-test-label').textContent = 'Test AI Studio API Server';
      $('ai-test-btn').textContent = 'Test Server';
      $('ai-test-run-prompt-label').innerHTML = 'Also send a test prompt (starts a new AI Studio chat; unchecked checks <code>/health</code> + <code>/api/models</code> only)';
      $('ai-provider-hint').textContent = 'Connects to your deployed ai-studio-api backend using async jobs and persistent per-chat conversation_id.';
    } else if (isMeta) {
      $('ai-test-label').textContent = 'Test Meta AI API Server';
      $('ai-test-btn').textContent = 'Test Server';
      $('ai-test-run-prompt-label').innerHTML = 'Also send a test prompt (starts a new Meta AI chat; unchecked checks <code>/health</code>, cookies &amp; <code>/api/models</code> only)';
      $('ai-provider-hint').textContent = 'Connects to your deployed metaai-api backend using async jobs, Instant/Thinking modes, and per-contact Meta AI threads.';
    } else {
      $('ai-test-label').textContent = 'Test API Key & Model';
      $('ai-test-btn').textContent = 'Test API';
      $('ai-provider-hint').textContent = 'Uses your official Google AI Studio REST API key with full multi-turn chat history per contact.';
    }
  }

  function syncAiModelInputs(model) {
    var val = String(model || CHAT_MODEL_PRESETS[0]).trim() || CHAT_MODEL_PRESETS[0];
    var sel = $('ai-model-select');
    var custom = $('ai-model-custom');
    if (CHAT_MODEL_PRESETS.indexOf(val) !== -1) {
      sel.value = val;
      custom.value = '';
      custom.classList.add('hidden');
    } else {
      sel.value = '__custom__';
      custom.value = val;
      custom.classList.remove('hidden');
    }
  }

  function syncAiStudioModelInputs(model) {
    var val = String(model || '').trim();
    var sel = $('ai-studio-model-select');
    var custom = $('ai-studio-model-custom');
    if (!val) {
      sel.value = '';
      custom.value = '';
      custom.classList.add('hidden');
    } else if (AISTUDIO_MODEL_PRESETS.indexOf(val) !== -1) {
      sel.value = val;
      custom.value = '';
      custom.classList.add('hidden');
    } else {
      sel.value = '__custom__';
      custom.value = val;
      custom.classList.remove('hidden');
    }
  }

  function getSelectedAiModel() {
    var sel = $('ai-model-select').value;
    return sel === '__custom__' ? $('ai-model-custom').value.trim() : sel;
  }

  function getSelectedAiStudioModel() {
    var sel = $('ai-studio-model-select').value;
    return sel === '__custom__' ? $('ai-studio-model-custom').value.trim() : sel;
  }

  function formatSecretStatus(hasVal, hint, source) {
    if (!hasVal) return 'Not set';
    if (source === 'env') return 'From env (' + hint + ')';
    return 'Saved (' + hint + ')';
  }

  function populateAiSettingsForm() {
    var s = state.aiSettings || {};
    state.clearGeminiKey = false;
    state.clearAiStudioUrl = false;
    state.clearAiStudioKey = false;
    state.clearMetaAiUrl = false;
    state.clearMetaAiKey = false;
    $('ai-global-enabled').checked = Boolean(s.globalEnabled);
    $('ai-always-reply').checked = Boolean(s.alwaysReplyAll);
    $('ai-group-reply').checked = s.groupReplyEnabled !== false;
    $('ai-forward-voice').checked = s.forwardIncomingVoice !== false;
    $('ai-forward-media').checked = s.forwardIncomingMedia !== false;
    switchAiProviderTab(s.aiProvider || 'gemini');

    $('ai-gemini-key').value = '';
    $('ai-gemini-status').textContent = formatSecretStatus(s.hasGeminiKey, s.geminiKeyHint, s.geminiKeySource);
    syncAiModelInputs(s.aiModel || CHAT_MODEL_PRESETS[0]);
    $('ai-thinking-level').value = s.thinkingLevel || 'default';
    $('ai-google-search').checked = Boolean(s.googleSearch);

    $('ai-studio-url').value = s.aiStudioUrl || '';
    $('ai-studio-url-status').textContent = s.aiStudioUrl
      ? (s.aiStudioUrlSource === 'env' ? 'From env' : 'Saved')
      : 'Not set';
    $('ai-studio-key').value = '';
    $('ai-studio-key-status').textContent = formatSecretStatus(s.hasAiStudioKey, s.aiStudioKeyHint, s.aiStudioKeySource);
    syncAiStudioModelInputs(s.aiStudioModel || '');
    $('ai-studio-timeout').value = s.aiStudioTimeoutSeconds || 180;
    $('ai-studio-include-system').checked = s.aiStudioIncludeSystemOnFirstTurn !== false;
    $('ai-studio-seed-history').checked = s.aiStudioSeedHistoryOnFirstTurn !== false;

    $('ai-metaai-url').value = s.metaAiUrl || '';
    $('ai-metaai-url-status').textContent = s.metaAiUrl
      ? (s.metaAiUrlSource === 'env' ? 'From env' : 'Saved')
      : 'Not set';
    $('ai-metaai-key').value = '';
    $('ai-metaai-key-status').textContent = formatSecretStatus(s.hasMetaAiKey, s.metaAiKeyHint, s.metaAiKeySource);
    $('ai-metaai-mode').value = s.metaAiMode === 'thinking' ? 'thinking' : 'instant';
    $('ai-metaai-timeout').value = s.metaAiTimeoutSeconds || 150;
    $('ai-metaai-include-system').checked = s.metaAiIncludeSystemOnFirstTurn !== false;
    $('ai-metaai-seed-history').checked = s.metaAiSeedHistoryOnFirstTurn !== false;
    $('ai-metaai-cookies-input').value = '';
    var ckRes = $('ai-metaai-cookies-result');
    ckRes.classList.add('hidden');
    ckRes.classList.remove('alert-info', 'alert-error');
    ckRes.textContent = '';

    $('ai-test-run-prompt').checked = false;

    $('ai-system-prompt').value = s.systemPrompt || '';
    $('ai-context-msgs').value = s.contextMessages || 20;
    $('ai-cooldown').value = s.cooldownSeconds || 2;
    var resEl = $('ai-test-result');
    resEl.classList.add('hidden');
    resEl.classList.remove('alert-info', 'alert-error');
    resEl.textContent = '';
    renderAiActivity();
  }

  function openAiSettings() {
    loadAiSettings().then(function () {
      populateAiSettingsForm();
      openModal('ai-settings-modal');
    });
  }

  // Composer helpers
  var composerInput = $('composer-input');
  var sendBtn = $('send-btn');
  var attachBtn = $('attach-btn');
  var fileInput = $('file-input');

  function clearPendingFile() {
    if (state.pendingFileUrl) {
      URL.revokeObjectURL(state.pendingFileUrl);
      state.pendingFileUrl = null;
    }
    state.pendingFile = null;
    fileInput.value = '';
    $('attach-bar').classList.add('hidden');
    $('attach-thumb').classList.add('hidden');
    $('attach-thumb').removeAttribute('src');
    $('attach-icon').classList.remove('hidden');
    $('attach-as-doc').checked = false;
    $('attach-doc-wrap').classList.add('hidden');
    composerInput.placeholder = 'Type a message (Enter to send, Shift+Enter for new line)';
    syncComposerSize();
  }

  function setPendingFile(file) {
    if (!file) return;
    if (!state.activeJid) { showToast('Select a chat first before attaching a file.', true); return; }
    if (file.size <= 0) { showToast('Cannot send an empty file.', true); return; }
    if (file.size > MAX_UPLOAD_BYTES) { showToast('File is too large. Maximum allowed size is 25 MB.', true); return; }
    if (state.pendingFileUrl) {
      URL.revokeObjectURL(state.pendingFileUrl);
      state.pendingFileUrl = null;
    }
    state.pendingFile = file;
    $('attach-name').textContent = file.name || 'file';
    $('attach-size').textContent = formatBytes(file.size);

    var mime = String(file.type || '').toLowerCase();
    var isImg = mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp' || mime === 'image/gif';
    var isVid = mime === 'video/mp4' || mime === 'video/webm' || mime === 'video/quicktime' || mime === 'video/3gpp';
    if (isImg) {
      state.pendingFileUrl = URL.createObjectURL(file);
      $('attach-thumb').src = state.pendingFileUrl;
      $('attach-thumb').classList.remove('hidden');
      $('attach-icon').classList.add('hidden');
    } else {
      $('attach-thumb').classList.add('hidden');
      $('attach-icon').classList.remove('hidden');
    }
    $('attach-as-doc').checked = false;
    $('attach-doc-wrap').classList.toggle('hidden', !(isImg || isVid));
    $('attach-bar').classList.remove('hidden');
    composerInput.placeholder = 'Add a caption... (optional, Enter to send)';
    syncComposerSize();
    composerInput.focus();
  }

  function syncComposerSize() {
    composerInput.style.height = 'auto';
    composerInput.style.height = Math.min(140, Math.max(42, composerInput.scrollHeight)) + 'px';
    var hasPayload = composerInput.value.trim() !== '' || state.pendingFile !== null;
    sendBtn.disabled = state.sending || !hasPayload || !state.activeJid;
    attachBtn.disabled = state.sending || !state.activeJid;
    sendBtn.innerHTML = state.sending ? '<span class="spinner" style="width:18px;height:18px;border-width:2px;border-top-color:#041d17;"></span>' : SEND_ICON_SVG;
  }

  function sendMediaFile(jid, file, caption, quotedId, asDocument) {
    state.sending = true;
    syncComposerSize();
    var params = new URLSearchParams({ to: jid });
    if (quotedId) params.set('quotedId', quotedId);
    if (asDocument) params.set('asDocument', '1');
    return fetch('/api/messages/send-media?' + params.toString(), {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/octet-stream',
        'X-CSRF-Token': CSRF,
        'X-File-Name-B64': b64Utf8(file.name || 'file'),
        'X-Caption-B64': b64Utf8(caption || ''),
        'X-File-Mime': file.type || 'application/octet-stream',
      },
      body: file,
    }).then(function (res) {
      return res.json().catch(function () {
        return { ok: false, error: 'Upload failed (HTTP ' + res.status + ').' };
      }).then(function (data) {
        if (res.status === 401 && data && data.code === 'AUTH_REQUIRED') {
          enterLoginView('Session expired. Please sign in again.');
          return false;
        }
        if (!data.ok) { showToast(data.error || 'Failed to send file', true); return false; }
        state.replyTo = null;
        updateReplyBar();
        if (data.data && data.data.revision) state.revision = data.data.revision;
        return Promise.all([loadChats(true), loadMessages(jid, true, true)]).then(function () { return true; });
      });
    }).catch(function () {
      showToast('Network error while uploading file.', true);
      return false;
    }).finally(function () {
      state.sending = false;
      syncComposerSize();
    });
  }

  function sendTextMessage(jid, text, quotedId) {
    state.sending = true;
    syncComposerSize();
    return apiFetch('messages/send', {
      method: 'POST',
      body: { to: jid, text: text, quotedId: quotedId },
    }).then(function (res) {
      if (!res.ok) { showToast(res.error || 'Failed to send message', true); return false; }
      state.replyTo = null;
      updateReplyBar();
      if (res.data && res.data.revision) state.revision = res.data.revision;
      return Promise.all([loadChats(true), loadMessages(jid, true, true)]).then(function () { return true; });
    }).catch(function () {
      showToast('Network error while sending message.', true);
      return false;
    }).finally(function () {
      state.sending = false;
      syncComposerSize();
    });
  }

  // Wire Auth events
  $('toggle-pass-btn').addEventListener('click', function () {
    var input = $('login-password');
    var show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('toggle-pass-btn').textContent = show ? 'Hide' : 'Show';
    input.focus();
  });

  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var pw = $('login-password').value;
    if (!pw) return;
    var btn = $('login-submit-btn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    $('login-error').classList.add('hidden');
    fetch('/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ password: pw }),
    }).then(function (res) {
      return res.json().catch(function () { return { ok: false, error: 'Login failed.' }; });
    }).then(function (data) {
      if (!data.ok || !data.authenticated) {
        $('login-error').textContent = data.error || 'Incorrect password.';
        $('login-error').classList.remove('hidden');
        return;
      }
      CSRF = data.csrfToken || '';
      setBrandName(data.appName);
      state.authenticated = true;
      $('login-password').value = '';
      showOnlyView('boot-view');
      loadAiSettings();
      pollStatus();
    }).catch(function () {
      $('login-error').textContent = 'Could not reach server.';
      $('login-error').classList.remove('hidden');
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = 'Sign In';
    });
  });

  document.querySelectorAll('[data-action="lock-app"]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      fetch('/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-CSRF-Token': CSRF, Accept: 'application/json' },
      }).finally(function () {
        enterLoginView('');
      });
    });
  });

  // Wire Setup & Modal events
  $('tab-qr').addEventListener('click', function () { switchTab('qr'); });
  $('tab-pair').addEventListener('click', function () { switchTab('pair'); });

  document.querySelectorAll('[data-close-modal]').forEach(function (btn) {
    btn.addEventListener('click', function () { closeModal(btn.getAttribute('data-close-modal')); });
  });
  document.querySelectorAll('.modal-backdrop').forEach(function (bg) {
    bg.addEventListener('click', function (e) {
      if (e.target === bg) bg.classList.add('hidden');
    });
  });

  $('reconnect-btn').addEventListener('click', function () {
    var btn = $('reconnect-btn');
    btn.disabled = true;
    apiFetch('connect', { method: 'POST' }).then(function (res) {
      if (!res.ok) showToast(res.error || 'Reconnect failed', true);
      else showToast('Reconnecting to WhatsApp...');
      pollStatus();
    }).catch(function () {
      showToast('Network error while reconnecting.', true);
    }).finally(function () { btn.disabled = false; });
  });

  $('setup-reset-btn').addEventListener('click', function () { openModal('unlink-modal'); });
  $('unlink-wa-btn').addEventListener('click', function () { openModal('unlink-modal'); });

  $('confirm-unlink-btn').addEventListener('click', function () {
    var btn = $('confirm-unlink-btn');
    btn.disabled = true;
    apiFetch('logout', {
      method: 'POST',
      body: { clearMessages: $('clear-msgs-checkbox').checked, reconnect: true },
    }).then(function (res) {
      closeModal('unlink-modal');
      if (!res.ok) { showToast(res.error || 'Failed to unlink session', true); return; }
      state.activeJid = null;
      state.activeChat = null;
      state.messages = [];
      state.chats = [];
      state.lastQr = null;
      clearPendingFile();
      $('pane-active').classList.add('hidden');
      $('pane-empty').classList.remove('hidden');
      showToast('Session cleared. Ready to link again.');
      pollStatus();
    }).catch(function () {
      showToast('Network error while resetting session.', true);
    }).finally(function () { btn.disabled = false; });
  });

  $('pair-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var phone = $('pair-phone').value.replace(/\D+/g, '');
    if (phone.length < 7 || phone.length > 15) {
      showToast('Enter a valid phone number with country code (7-15 digits).', true);
      return;
    }
    var btn = $('pair-submit-btn');
    btn.disabled = true;
    btn.textContent = 'Requesting code...';
    apiFetch('pair-code', { method: 'POST', body: { phone: phone } }).then(function (res) {
      if (!res.ok) { showToast(res.error || 'Could not get pairing code', true); return; }
      $('pair-code-value').textContent = res.data.code;
      $('pair-code-box').classList.remove('hidden');
      showToast('Pairing code generated. Enter it on your phone.');
      pollStatus();
    }).catch(function () {
      showToast('Network error while requesting pairing code.', true);
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = 'Get Pairing Code';
    });
  });

  $('copy-pair-btn').addEventListener('click', function () {
    var code = $('pair-code-value').textContent.replace(/[^A-Za-z0-9]/g, '');
    if (!code) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(function () { showToast('Pairing code copied'); });
    } else {
      showToast('Code: ' + code);
    }
  });

  // Wire Sidebar & Chat events
  $('chat-search').addEventListener('input', function (e) {
    state.search = e.target.value;
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(function () { loadChats(true); }, 180);
  });

  document.querySelectorAll('.filter-pill').forEach(function (pill) {
    pill.addEventListener('click', function () {
      state.filter = pill.getAttribute('data-filter');
      document.querySelectorAll('.filter-pill').forEach(function (p) {
        p.classList.toggle('active', p === pill);
      });
      loadChats(true);
    });
  });

  $('chat-list').addEventListener('click', function (e) {
    var item = e.target.closest('.chat-item');
    if (item) selectChat(item.getAttribute('data-jid'));
  });

  $('chat-mode-toggle').addEventListener('click', function (e) {
    var btn = e.target.closest('.mode-btn');
    if (!btn || !state.activeJid) return;
    var mode = btn.getAttribute('data-mode');
    apiFetch('chats/mode', { method: 'POST', body: { jid: state.activeJid, mode: mode } }).then(function (res) {
      if (!res.ok) { showToast(res.error || 'Could not update mode.', true); return; }
      var isPaused = Boolean(res.data.aiManualHuman);
      if (state.activeChat) {
        state.activeChat.aiMode = res.data.mode;
        state.activeChat.aiManualHuman = isPaused;
      }
      for (var i = 0; i < state.chats.length; i++) {
        if (state.chats[i].jid === state.activeJid) {
          state.chats[i].aiMode = res.data.mode;
          state.chats[i].aiManualHuman = isPaused;
        }
      }
      updateChatModeToggle(state.activeChat);
      renderChats();
      if (res.data.mode === 'ai') {
        if (res.data.aiContext && state.activeChat) state.activeChat.aiContext = res.data.aiContext;
        updateAiStatusBanner(state.activeChat);
        if (state.activeChat && state.activeChat.isGroup && res.data.groupReplyEnabled === false) {
          showToast('AI mode saved — enable Group AI Reply in AI Settings to activate.');
        } else if (!res.data.hasActiveProviderConfig) {
          var missMsg = res.data.aiProvider === 'aistudio'
            ? 'AI mode saved — configure your AI Studio API Server URL in AI Settings.'
            : (res.data.aiProvider === 'metaai'
              ? 'AI mode saved — configure your Meta AI API Server URL in AI Settings.'
              : 'AI mode saved — add your Gemini API key in AI Settings.');
          showToast(missMsg, true);
        } else if (!res.data.globalEnabled) {
          showToast('AI mode saved — turn on Master Switch in AI Settings to activate.');
        } else {
          showToast('AI auto-reply ON for this chat.');
        }
      } else {
        showToast(res.data.alwaysReplyAll ? 'AI paused for this chat (Human mode override).' : 'Switched to Human mode.');
      }
    }).catch(function () {
      showToast('Failed to update chat mode.', true);
    });
  });

  $('messages-wrap').addEventListener('click', function (e) {
    var olderBtn = e.target.closest('#load-older-btn');
    if (olderBtn && state.activeJid) {
      var targetJid = state.activeJid;
      olderBtn.disabled = true;
      olderBtn.textContent = 'Loading older messages...';
      apiFetch('chats/history', { method: 'POST', body: { jid: targetJid, count: 50 } }).then(function (res) {
        if (!res.ok) {
          showToast(res.error || 'Could not load older messages.', true);
          olderBtn.disabled = false;
          olderBtn.textContent = 'Load older messages';
          return;
        }
        var added = (res.data && res.data.added) || 0;
        if (added > 0) {
          state.msgLimit = Math.min(1000, state.msgLimit + added);
          showToast('Loaded ' + added + ' older message' + (added === 1 ? '' : 's') + '.');
          loadMessages(targetJid, true, false);
        } else {
          showToast((res.data && res.data.message) || 'No older messages returned (keep phone online or reached start).');
          olderBtn.disabled = false;
          olderBtn.textContent = 'Load older messages';
        }
      }).catch(function () {
        showToast('Failed to request older messages.', true);
        olderBtn.disabled = false;
        olderBtn.textContent = 'Load older messages';
      });
      return;
    }

    var recBtn = e.target.closest('[data-recover-id]');
    if (recBtn) {
      var rJid = recBtn.getAttribute('data-recover-jid');
      var rId = recBtn.getAttribute('data-recover-id');
      var rType = recBtn.getAttribute('data-recover-type');
      var rName = recBtn.getAttribute('data-recover-name') || 'file';
      var metaEl = recBtn.querySelector('.bubble-doc-meta');
      recBtn.disabled = true;
      if (metaEl) metaEl.textContent = 'Fetching from phone...';
      apiFetch('media/recover', { method: 'POST', body: { jid: rJid, id: rId } }).then(function (res) {
        if (res.ok && res.data && res.data.recovered) {
          if (state.activeJid === rJid) loadMessages(rJid, true, false);
          if (rType === 'document') {
            var a = document.createElement('a');
            a.href = mediaUrl(rJid, rId, { download: true });
            a.download = rName;
            document.body.appendChild(a);
            a.click();
            a.remove();
          }
          showToast('Media fetched from phone.');
        } else {
          recBtn.disabled = false;
          if (metaEl) metaEl.textContent = 'Unavailable — keep phone online & retry';
          showToast((res.data && res.data.reason) || res.error || 'Could not fetch this file from phone.', true);
        }
      }).catch(function () {
        recBtn.disabled = false;
        if (metaEl) metaEl.textContent = 'Failed — click to retry';
        showToast('Could not reach server to fetch media.', true);
      });
      return;
    }

    var retryBtn = e.target.closest('[data-retry-img]');
    if (retryBtn) {
      var baseSrc = retryBtn.getAttribute('data-retry-img');
      var cap = retryBtn.getAttribute('data-retry-cap') || '';
      var wrap = retryBtn.closest('.bubble-img-wrap');
      if (wrap && baseSrc) {
        var fresh = baseSrc + (baseSrc.indexOf('?') === -1 ? '?' : '&') + 'v=' + Date.now();
        wrap.innerHTML = '';
        var newImg = document.createElement('img');
        newImg.className = 'bubble-img';
        newImg.src = fresh;
        newImg.alt = 'Photo';
        newImg.setAttribute('data-media-src', baseSrc);
        newImg.setAttribute('data-lightbox-url', fresh);
        newImg.setAttribute('data-lightbox-caption', cap);
        wrap.appendChild(newImg);
      }
      return;
    }

    var vidBtn = e.target.closest('.bubble-video-btn');
    if (vidBtn) {
      var vUrl = vidBtn.getAttribute('data-video-url');
      if (vUrl) {
        var video = document.createElement('video');
        video.className = 'bubble-video';
        video.controls = true;
        video.autoplay = true;
        video.src = vUrl;
        vidBtn.replaceWith(video);
      }
      return;
    }

    var lbImg = e.target.closest('img[data-lightbox-url]');
    if (lbImg) {
      openLightbox(lbImg.getAttribute('data-lightbox-url'), lbImg.getAttribute('data-lightbox-caption') || '');
      return;
    }

    var btn = e.target.closest('.reply-trigger');
    if (!btn) return;
    var id = btn.getAttribute('data-reply-id');
    for (var i = 0; i < state.messages.length; i++) {
      var m = state.messages[i];
      if (m.id === id) {
        state.replyTo = {
          id: m.id,
          sender: m.fromMe ? 'You' : (m.senderName || 'Sender'),
          text: m.text || mediaLabel(m) || '[Message]',
        };
        updateReplyBar();
        composerInput.focus();
        break;
      }
    }
  });

  $('messages-wrap').addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    var wrap = img.closest('.bubble-img-wrap');
    if (!wrap || wrap.querySelector('.bubble-img-error')) return;
    var src = img.getAttribute('data-media-src') || img.getAttribute('src') || '';
    var cap = img.getAttribute('data-lightbox-caption') || '';
    img.style.display = 'none';
    var box = document.createElement('div');
    box.className = 'bubble-img-error';
    var txt = document.createElement('span');
    txt.textContent = 'Could not load image';
    var rbtn = document.createElement('button');
    rbtn.type = 'button';
    rbtn.textContent = 'Retry';
    rbtn.setAttribute('data-retry-img', src);
    rbtn.setAttribute('data-retry-cap', cap);
    box.appendChild(txt);
    box.appendChild(rbtn);
    wrap.appendChild(box);
  }, true);

  $('cancel-reply-btn').addEventListener('click', function () { state.replyTo = null; updateReplyBar(); });
  $('lightbox-close-btn').addEventListener('click', closeLightbox);
  $('lightbox-modal').addEventListener('click', function (e) { if (e.target === $('lightbox-modal')) closeLightbox(); });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (!$('lightbox-modal').classList.contains('hidden')) { closeLightbox(); return; }
    document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach(function (m) { m.classList.add('hidden'); });
  });

  $('mobile-back-btn').addEventListener('click', function () { $('app-view').classList.remove('chat-open'); });
  $('refresh-chats-btn').addEventListener('click', function () { loadChats(true); });
  $('refresh-msgs-btn').addEventListener('click', function () { if (state.activeJid) loadMessages(state.activeJid, true, false); });

  $('new-chat-btn').addEventListener('click', function () { openModal('new-chat-modal'); $('new-chat-phone').focus(); });
  $('empty-new-chat-btn').addEventListener('click', function () { openModal('new-chat-modal'); $('new-chat-phone').focus(); });

  $('new-chat-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var phone = $('new-chat-phone').value.replace(/\D+/g, '');
    var msg = $('new-chat-msg').value.trim();
    if (phone.length < 7 || phone.length > 15) {
      showToast('Enter a valid phone number with country code (7-15 digits).', true);
      return;
    }
    var btn = $('new-chat-submit');
    btn.disabled = true;
    apiFetch('chats/open', { method: 'POST', body: { to: phone } }).then(function (res) {
      if (!res.ok) { showToast(res.error || 'Could not open chat', true); return; }
      var jid = res.data.jid;
      if (res.data.exists === false) showToast('Note: WhatsApp reports +' + phone + ' may not be registered.', true);
      closeModal('new-chat-modal');
      $('new-chat-phone').value = '';
      $('new-chat-msg').value = '';
      return loadChats(true).then(function () {
        selectChat(jid);
        if (msg) return sendTextMessage(jid, msg, null);
      });
    }).catch(function () {
      showToast('Network error while opening chat.', true);
    }).finally(function () { btn.disabled = false; });
  });

  // Wire AI Settings events
  $('ai-settings-btn').addEventListener('click', openAiSettings);
  $('ai-tab-gemini').addEventListener('click', function () { switchAiProviderTab('gemini'); });
  $('ai-tab-aistudio').addEventListener('click', function () { switchAiProviderTab('aistudio'); });
  $('ai-tab-metaai').addEventListener('click', function () { switchAiProviderTab('metaai'); });

  $('ai-banner-reset').addEventListener('click', function () {
    if (!state.activeJid) return;
    var btn = $('ai-banner-reset');
    btn.disabled = true;
    apiFetch('chats/ai-reset', { method: 'POST', body: { jid: state.activeJid, scope: 'all' } }).then(function (res) {
      if (!res.ok) { showToast(res.error || 'Could not reset AI context.', true); return; }
      if (state.activeChat) state.activeChat.aiContext = res.data.aiContext;
      if (res.data && res.data.revision) state.revision = res.data.revision;
      updateAiStatusBanner(state.activeChat);
      showToast('AI context reset. Next message starts a fresh thread.');
    }).catch(function () {
      showToast('Network error while resetting AI context.', true);
    }).finally(function () { btn.disabled = false; });
  });

  $('ai-banner-action').addEventListener('click', function () {
    var action = $('ai-banner-action').getAttribute('data-action');
    if (action === 'enable') {
      apiFetch('ai/settings', { method: 'POST', body: { globalEnabled: true } }).then(function (res) {
        if (!res.ok) { showToast(res.error || 'Could not enable AI auto-reply.', true); return; }
        state.aiSettings = res.data;
        updateChatModeToggle(state.activeChat);
        renderChats();
        showToast('AI auto-reply Master Switch enabled.');
      }).catch(function () {
        showToast('Network error while enabling AI auto-reply.', true);
      });
    } else if (action === 'enable-groups') {
      apiFetch('ai/settings', { method: 'POST', body: { groupReplyEnabled: true } }).then(function (res) {
        if (!res.ok) { showToast(res.error || 'Could not enable Group AI Reply.', true); return; }
        state.aiSettings = res.data;
        updateChatModeToggle(state.activeChat);
        renderChats();
        showToast('Group AI Reply enabled.');
      }).catch(function () {
        showToast('Network error while enabling Group AI Reply.', true);
      });
    } else {
      openAiSettings();
    }
  });

  $('ai-always-reply').addEventListener('change', function () {
    if ($('ai-always-reply').checked && !$('ai-global-enabled').checked) {
      $('ai-global-enabled').checked = true;
    }
  });

  $('ai-model-select').addEventListener('change', function (e) {
    var isCustom = e.target.value === '__custom__';
    $('ai-model-custom').classList.toggle('hidden', !isCustom);
    if (isCustom) $('ai-model-custom').focus();
  });

  $('ai-studio-model-select').addEventListener('change', function (e) {
    var isCustom = e.target.value === '__custom__';
    $('ai-studio-model-custom').classList.toggle('hidden', !isCustom);
    if (isCustom) $('ai-studio-model-custom').focus();
  });

  $('ai-gemini-clear-btn').addEventListener('click', function () {
    state.clearGeminiKey = true;
    $('ai-gemini-key').value = '';
    $('ai-gemini-status').textContent = 'Will be cleared on save';
  });

  $('ai-studio-url-clear-btn').addEventListener('click', function () {
    state.clearAiStudioUrl = true;
    $('ai-studio-url').value = '';
    $('ai-studio-url-status').textContent = 'Will be cleared on save';
  });

  $('ai-studio-url').addEventListener('input', function () {
    if ($('ai-studio-url').value.trim()) state.clearAiStudioUrl = false;
  });

  $('ai-studio-key-clear-btn').addEventListener('click', function () {
    state.clearAiStudioKey = true;
    $('ai-studio-key').value = '';
    $('ai-studio-key-status').textContent = 'Will be cleared on save';
  });

  $('ai-metaai-url-clear-btn').addEventListener('click', function () {
    state.clearMetaAiUrl = true;
    $('ai-metaai-url').value = '';
    $('ai-metaai-url-status').textContent = 'Will be cleared on save';
  });

  $('ai-metaai-url').addEventListener('input', function () {
    if ($('ai-metaai-url').value.trim()) state.clearMetaAiUrl = false;
  });

  $('ai-metaai-key-clear-btn').addEventListener('click', function () {
    state.clearMetaAiKey = true;
    $('ai-metaai-key').value = '';
    $('ai-metaai-key-status').textContent = 'Will be cleared on save';
  });

  $('ai-metaai-cookies-push-btn').addEventListener('click', function () {
    var btn = $('ai-metaai-cookies-push-btn');
    var resEl = $('ai-metaai-cookies-result');
    var rawCookies = $('ai-metaai-cookies-input').value.trim();
    if (!rawCookies) {
      showToast('Paste your Cookie-Editor JSON array or Cookie string first.', true);
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Pushing cookies...';
    resEl.classList.remove('hidden', 'alert-info', 'alert-error');
    resEl.textContent = 'Updating cookies on Meta AI server...';
    apiFetch('ai/metaai-cookies', {
      method: 'POST',
      body: {
        metaAiUrl: $('ai-metaai-url').value.trim(),
        metaAiApiKey: $('ai-metaai-key').value.trim(),
        cookiesRaw: rawCookies,
      },
    }).then(function (res) {
      if (res.settings) {
        state.aiSettings = res.settings;
        renderAiActivity();
      }
      if (!res.ok) {
        resEl.classList.add('alert-error');
        resEl.textContent = 'Failed: ' + (res.error || 'Unknown error');
        return;
      }
      resEl.classList.add('alert-info');
      var d = res.data || {};
      resEl.textContent = 'Updated ' + (d.cookie_count || 0) + ' cookies on Meta AI server (datr=' + (d.datr_hint || '?') + ', ecto=' + (d.ecto_1_sess_hint || '?') + ').';
      $('ai-metaai-cookies-input').value = '';
    }).catch(function () {
      resEl.classList.add('alert-error');
      resEl.textContent = 'Network error while updating Meta AI server cookies.';
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = 'Push Cookies to Meta AI Server';
    });
  });

  $('ai-test-btn').addEventListener('click', function () {
    var btn = $('ai-test-btn');
    var resEl = $('ai-test-result');
    var provider = state.aiFormProvider || 'gemini';
    var isStudio = provider === 'aistudio';
    var isMeta = provider === 'metaai';
    var body;

    if (isStudio) {
      var studioUrl = $('ai-studio-url').value.trim();
      var studioModel = getSelectedAiStudioModel();
      var runPrompt = $('ai-test-run-prompt').checked;
      btn.disabled = true;
      btn.textContent = runPrompt ? 'Running job...' : 'Testing...';
      resEl.classList.remove('hidden', 'alert-info', 'alert-error');
      resEl.textContent = runPrompt
        ? 'Checking /health, /api/models, and running async test prompt...'
        : 'Checking AI Studio server /health and /api/models...';
      body = {
        aiProvider: 'aistudio',
        aiStudioUrl: studioUrl,
        aiStudioApiKey: $('ai-studio-key').value.trim(),
        aiStudioModel: studioModel,
        runPromptTest: runPrompt,
        prompt: $('ai-test-prompt').value.trim() || 'Hi',
      };
    } else if (isMeta) {
      var metaUrl = $('ai-metaai-url').value.trim();
      var metaMode = $('ai-metaai-mode').value || 'instant';
      var runMetaPrompt = $('ai-test-run-prompt').checked;
      btn.disabled = true;
      btn.textContent = runMetaPrompt ? 'Running job...' : 'Testing...';
      resEl.classList.remove('hidden', 'alert-info', 'alert-error');
      resEl.textContent = runMetaPrompt
        ? 'Checking /health, /api/models, and running async Meta AI test prompt...'
        : 'Checking Meta AI server /health, cookies, and /api/models...';
      body = {
        aiProvider: 'metaai',
        metaAiUrl: metaUrl,
        metaAiApiKey: $('ai-metaai-key').value.trim(),
        metaAiMode: metaMode,
        runPromptTest: runMetaPrompt,
        prompt: $('ai-test-prompt').value.trim() || 'Hi',
      };
    } else {
      var model = getSelectedAiModel();
      if (!model) {
        showToast('Please select or enter a model ID first.', true);
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Testing...';
      resEl.classList.remove('hidden', 'alert-info', 'alert-error');
      resEl.textContent = 'Calling Gemini API (' + model + ')...';
      body = {
        aiProvider: 'gemini',
        geminiApiKey: $('ai-gemini-key').value.trim(),
        aiModel: model,
        thinkingLevel: $('ai-thinking-level').value,
        googleSearch: $('ai-google-search').checked,
        prompt: $('ai-test-prompt').value.trim() || 'Hi',
      };
    }

    apiFetch('ai/test', {
      method: 'POST',
      body: body,
    }).then(function (res) {
      if (res.settings) {
        state.aiSettings = res.settings;
        renderAiActivity();
        updateAiStatusBanner();
      }
      if (!res.ok) {
        resEl.classList.add('alert-error');
        resEl.textContent = 'Failed: ' + (res.error || 'Unknown error');
        return;
      }
      resEl.classList.add('alert-info');
      var extra = res.data.conversationId ? ' · thread=' + res.data.conversationId : '';
      resEl.textContent = 'Working (' + res.data.model + ', ' + res.data.latencyMs + ' ms' + extra + '): ' + res.data.reply;
    }).catch(function () {
      resEl.classList.add('alert-error');
      resEl.textContent = 'Network error while calling /api/ai/test.';
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = (isStudio || isMeta) ? 'Test Server' : 'Test API';
    });
  });

  $('ai-settings-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('ai-settings-save-btn');
    var provider = state.aiFormProvider || 'gemini';
    var chosenModel = getSelectedAiModel();
    if (provider === 'gemini' && !chosenModel) {
      showToast('Please select or enter a Gemini / Gemma model ID.', true);
      return;
    }
    var studioUrl = $('ai-studio-url').value.trim();
    if (provider === 'aistudio' && !studioUrl && !(state.aiSettings && state.aiSettings.aiStudioUrl && !state.clearAiStudioUrl)) {
      showToast('Enter your AI Studio API Server URL first.', true);
      return;
    }
    var metaUrl = $('ai-metaai-url').value.trim();
    if (provider === 'metaai' && !metaUrl && !(state.aiSettings && state.aiSettings.metaAiUrl && !state.clearMetaAiUrl)) {
      showToast('Enter your Meta AI API Server URL first.', true);
      return;
    }
    btn.disabled = true;
    var payload = {
      globalEnabled: $('ai-global-enabled').checked,
      alwaysReplyAll: $('ai-always-reply').checked,
      groupReplyEnabled: $('ai-group-reply').checked,
      forwardIncomingVoice: $('ai-forward-voice').checked,
      forwardIncomingMedia: $('ai-forward-media').checked,
      aiProvider: provider,
      thinkingLevel: $('ai-thinking-level').value,
      googleSearch: $('ai-google-search').checked,
      aiStudioModel: getSelectedAiStudioModel(),
      aiStudioIncludeSystemOnFirstTurn: $('ai-studio-include-system').checked,
      aiStudioSeedHistoryOnFirstTurn: $('ai-studio-seed-history').checked,
      aiStudioTimeoutSeconds: Number($('ai-studio-timeout').value || 180),
      metaAiMode: $('ai-metaai-mode').value || 'instant',
      metaAiIncludeSystemOnFirstTurn: $('ai-metaai-include-system').checked,
      metaAiSeedHistoryOnFirstTurn: $('ai-metaai-seed-history').checked,
      metaAiTimeoutSeconds: Number($('ai-metaai-timeout').value || 150),
      systemPrompt: $('ai-system-prompt').value,
      contextMessages: Number($('ai-context-msgs').value || 20),
      cooldownSeconds: Number($('ai-cooldown').value || 2),
      clearGeminiKey: state.clearGeminiKey,
      clearAiStudioUrl: state.clearAiStudioUrl,
      clearAiStudioKey: state.clearAiStudioKey,
      clearMetaAiUrl: state.clearMetaAiUrl,
      clearMetaAiKey: state.clearMetaAiKey,
    };
    if (chosenModel) payload.aiModel = chosenModel;
    var gKey = $('ai-gemini-key').value.trim();
    if (gKey) { payload.geminiApiKey = gKey; payload.clearGeminiKey = false; }
    if (studioUrl) { payload.aiStudioUrl = studioUrl; payload.clearAiStudioUrl = false; }
    var sKey = $('ai-studio-key').value.trim();
    if (sKey) { payload.aiStudioApiKey = sKey; payload.clearAiStudioKey = false; }
    if (metaUrl) { payload.metaAiUrl = metaUrl; payload.clearMetaAiUrl = false; }
    var mKey = $('ai-metaai-key').value.trim();
    if (mKey) { payload.metaAiApiKey = mKey; payload.clearMetaAiKey = false; }

    var prevAlways = Boolean(state.aiSettings && state.aiSettings.alwaysReplyAll);
    apiFetch('ai/settings', { method: 'POST', body: payload }).then(function (res) {
      if (!res.ok) { showToast(res.error || 'Could not save settings.', true); return; }
      state.aiSettings = res.data;
      if (!prevAlways && res.data.alwaysReplyAll) {
        if (state.activeChat) state.activeChat.aiManualHuman = false;
        for (var i = 0; i < state.chats.length; i++) state.chats[i].aiManualHuman = false;
      }
      updateChatModeToggle(state.activeChat);
      renderChats();
      loadChats(true);
      closeModal('ai-settings-modal');
      showToast('AI settings saved.');
    }).catch(function () {
      showToast('Network error while saving settings.', true);
    }).finally(function () { btn.disabled = false; });
  });

  // Wire Composer events
  attachBtn.addEventListener('click', function () { if (state.activeJid && !state.sending) fileInput.click(); });
  fileInput.addEventListener('change', function () { if (fileInput.files && fileInput.files[0]) setPendingFile(fileInput.files[0]); });
  $('cancel-attach-btn').addEventListener('click', clearPendingFile);

  composerInput.addEventListener('paste', function (e) {
    var items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === 'file') {
        var f = items[i].getAsFile();
        if (f) { e.preventDefault(); setPendingFile(f); return; }
      }
    }
  });

  var paneActive = $('pane-active');
  paneActive.addEventListener('dragover', function (e) {
    if (!state.activeJid || !e.dataTransfer || e.dataTransfer.types.indexOf('Files') === -1) return;
    e.preventDefault();
    paneActive.classList.add('drag-over');
  });
  paneActive.addEventListener('dragleave', function (e) { if (e.target === paneActive) paneActive.classList.remove('drag-over'); });
  paneActive.addEventListener('drop', function (e) {
    paneActive.classList.remove('drag-over');
    if (!state.activeJid || !e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files[0]) return;
    e.preventDefault();
    setPendingFile(e.dataTransfer.files[0]);
  });

  composerInput.addEventListener('input', syncComposerSize);
  composerInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!sendBtn.disabled) $('composer-form').dispatchEvent(new Event('submit', { cancelable: true }));
    }
  });

  $('composer-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!state.activeJid || state.sending) return;
    var text = composerInput.value.trim();
    var quotedId = state.replyTo ? state.replyTo.id : null;
    if (state.pendingFile) {
      sendMediaFile(state.activeJid, state.pendingFile, text, quotedId, $('attach-as-doc').checked).then(function (ok) {
        if (ok) { clearPendingFile(); composerInput.value = ''; syncComposerSize(); composerInput.focus(); }
      });
      return;
    }
    if (!text) return;
    sendTextMessage(state.activeJid, text, quotedId).then(function (ok) {
      if (ok) { composerInput.value = ''; syncComposerSize(); composerInput.focus(); }
    });
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && state.authenticated) pollStatus();
  });

  // Bootstrap auth check
  fetch('/auth/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then(function (res) { return res.json(); })
    .then(function (data) {
      setBrandName(data.appName);
      if (data.authenticated) {
        CSRF = data.csrfToken || '';
        state.authenticated = true;
        loadAiSettings();
        pollStatus();
      } else {
        enterLoginView(data.loginConfigured === false ? 'Dashboard password not configured. Set LOGIN_PASSWORD_HASH in bridge/.env.' : '');
      }
    })
    .catch(function () {
      enterLoginView('Could not reach server. Make sure Node.js is running.');
    });
})();
