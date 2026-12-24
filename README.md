# Personal WhatsApp Dashboard (Heroku + Postgres)

[![Deploy to Heroku](https://www.herokucdn.com/deploy/button.svg)](https://dashboard.heroku.com/new?template=https://github.com/mrjahidcoder/whatsapp-crm-ai-heroku/tree/main)


Self-hosted personal WhatsApp Linked Device web dashboard powered by Baileys (`@whiskeysockets/baileys`), Express, and Heroku PostgreSQL. Serves a standalone HTML/CSS/JS frontend directly from Node.js inside Docker.

## Features
- **Password login:** `LOGIN_PASSWORD` (hashed once in memory with bcrypt on startup, never logged or stored in plaintext) or pre-generated `LOGIN_PASSWORD_HASH`, `HttpOnly` / `SameSite=Lax` / `Secure` session cookies (stored as SHA-256 hashes in PostgreSQL), per-IP rate limiting (5 fails / 60s lockout), CSRF protection, and strict `script-src 'self'` CSP.
- **Heroku PostgreSQL persistence:** stores WhatsApp auth keys, chats/messages, contacts/LID mappings, AI settings, and browser login sessions in PostgreSQL (`DATABASE_URL`) so they survive Heroku's daily dyno restarts and deploys. Media files are cached temporarily in `/tmp` and streamed/re-downloaded from WhatsApp CDN on demand so your database stays small.
- **QR Code & 8-character Pairing Code** linking, reconnect, and session reset/unlink.
- **Chats & Media:** `All` / `Unread` / `Groups` / `AI` filters, search, reply-to-message, new chat by phone number, inline images/stickers/audio/click-to-play video/documents, lightbox, file upload up to 25 MB (button, drag-and-drop, `Ctrl+V` paste, send-as-document toggle), 100 MB streaming downloads with HTTP `Range`, on-demand phone media recovery, and `Load older messages`.
- **Meta AI support:** decodes streamed `msmsg` replies and WhatsApp Web `unifiedResponse` images/grids/attachments.
- **Per-chat Human / AI Auto-Reply (3 Providers):** switch between:
  1. **Official Google Gemini API** (`GEMINI_API_KEY`) — supports `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemma-4-26b-a4b-it`, and `gemma-4-31b-it` (plus custom model IDs), optional Thinking Level (`MINIMAL`/`LOW`/`MEDIUM`/`HIGH`), optional Google Search grounding, and persistent multi-turn chat context per contact (including quoted-reply & media tags, 1–1000 message window, same-second turn ordering, and queued follow-ups).
  2. **Custom `ai-studio-api` Server** (`AISTUDIO_API_URL` + `AISTUDIO_API_KEY`) — integrates with your deployed `ai-studio-api` backend using async jobs (`POST /api/chat/start` + `GET /api/chat/jobs/{job_id}?exclude_base64=true`), persists each contact's `conversation_id` in PostgreSQL, tracks `hasServerTurn` (never repeats `new_chat: true` while `conversation_id` is `null`), serializes calls for the single Chrome worker, isolates unsaved threads across contacts, omits `model` on unchanged follow-ups, switches models in-place, forwards generated images to WhatsApp, and seeds system prompt + recent history on Turn 1.
  3. **Custom `metaai-api` Server** (`METAAI_API_URL` + `METAAI_API_KEY`) — integrates with your deployed Heroku-ready `metaai-api` backend using async jobs (`POST /api/chat/start`, `POST /api/chat/start-media` + `GET /api/chat/jobs/{job_id}?exclude_base64=true`), supports `Instant` and `Thinking` modes (`METAAI_MODE`), uploads incoming WhatsApp **images, videos, voice notes/audio, stickers, and documents** directly to Meta AI, persists each contact's Meta AI `conversation_id` in PostgreSQL independently from Gemini/AI Studio, serializes calls for the single Chromium worker, forwards generated images to WhatsApp, seeds system prompt + recent history on Turn 1, and lets you push updated Cookie-Editor JSON cookies to your remote Meta AI server directly from the dashboard.
  - Includes a built-in **Test API / Test Server** button, per-chat **Reset Context** button, **Always Reply from AI** global switch (auto-replies to all existing & new chats without enabling each chat one by one, while still allowing per-chat `Human` pause), **Enable AI Reply in Group Chats** support (works for both per-group `AI` mode and `Always Reply from AI`, with sender-labeled group history), separate **Send WhatsApp Voice & Audio to AI** and **Send WhatsApp Media (Image, Video, Sticker, Document) to AI** toggles (supported across Gemini, AI Studio, and Meta AI), and a **Recent AI Activity** log. Bots and self-chat are never auto-replied.

## One-Click Deploy to Heroku

1. Connect your Heroku account to GitHub (**Heroku Account settings -> Applications -> GitHub**).
2. Click **Deploy to Heroku**
3. Enter an **App name**, set a strong **`LOGIN_PASSWORD`** (6+ chars, 8+ recommended), optionally paste your **`GEMINI_API_KEY`**, and leave the remaining defaults. Heroku automatically attaches **`heroku-postgresql:essential-0`**, generates `API_KEY`, builds `bridge/Dockerfile` via `heroku.yml`, and injects `DATABASE_URL`.
4. Click **Deploy app**, then click **View** to open your `https://<app-name>.herokuapp.com` dashboard, sign in, and link your WhatsApp via QR code or pairing code.

## Important Heroku Notes
- **Always keep `web` dyno quantity = `1`.** Never scale to 2+ dynos — WhatsApp allows only one active WebSocket connection per Linked Device session.
- **24/7 uptime:** use a **Basic** (\$7/mo) or **Standard** dyno for always-on WhatsApp and AI auto-reply. **Eco** (\$5/mo) sleeps after 30 minutes of inactivity and wakes on the next visit.
- **Database limits:** `heroku-postgresql:essential-0` provides 1 GB storage and 20 connections. The app caps its pool at `DB_POOL_MAX=5` and keeps large media files out of PostgreSQL.
- **Optional hardening:** after deploying, you can generate a bcrypt hash with `heroku run "npm run hash-password" -a <app-name>`, save it as `LOGIN_PASSWORD_HASH` in Heroku **Settings -> Config Vars**, and delete `LOGIN_PASSWORD`.

## AI Provider Configuration
- Open the **gear icon** (**AI Settings**) inside the dashboard to switch between **Google Gemini API**, **AI Studio API**, and **Meta AI API**, or set Config Vars in Heroku **Settings -> Config Vars**:
  - **Google Gemini API:** `GEMINI_API_KEY`, `AI_MODEL`, `AI_THINKING_LEVEL`, `AI_GOOGLE_SEARCH`
  - **Custom `ai-studio-api` Server:** `AI_PROVIDER=aistudio`, `AISTUDIO_API_URL=https://your-aistudio-app.herokuapp.com`, `AISTUDIO_API_KEY=<client-key>`, optional `AISTUDIO_MODEL`, optional `AISTUDIO_TIMEOUT_SECONDS` (default `180`)
  - **Custom `metaai-api` Server:** `AI_PROVIDER=metaai`, `METAAI_API_URL=https://your-metaai-app.herokuapp.com`, `METAAI_API_KEY=<client-key>`, optional `METAAI_MODE` (`instant` or `thinking`), optional `METAAI_TIMEOUT_SECONDS` (default `150`)
- Use **Test API** (for Gemini) or **Test Server** (for AI Studio / Meta AI — checks `/health`, cookies status, and `/api/models` without disturbing active chats; optional checkbox runs a full test prompt).
- Turn on **Enable AI Auto-Reply (Master Switch)**, and either switch any 1-on-1 or group chat to **AI** or turn on **Always Reply from AI** to automatically reply to all chats (including new ones). Use **Reset Context** in the AI banner above the composer whenever you want a fresh conversation thread for that contact or group.
- Keys are stored server-side only (in Heroku PostgreSQL when set in the UI; env Config Vars are never copied over in DB so Config Var rotations stay live) and are never sent back to the browser.
