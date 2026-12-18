# Personal WhatsApp Dashboard (Heroku + Postgres)

[![Deploy to Heroku](https://www.herokucdn.com/deploy/button.svg)](https://dashboard.heroku.com/new?template=https://github.com/mrjahidcoder/whatsapp-ai-agent-heroku/tree/main)

> Make sure your Heroku account is connected to GitHub (**Account settings -> Applications -> GitHub**). If you fork this repo, replace `mrjahidcoder/whatsapp-ai-agent-heroku` in the button link above with your own username and repo name.

Self-hosted personal WhatsApp Linked Device web dashboard powered by Baileys (`@whiskeysockets/baileys`), Express, and Heroku PostgreSQL. Serves a standalone HTML/CSS/JS frontend directly from Node.js inside Docker.

## Features
- **Password login:** `LOGIN_PASSWORD` (hashed once in memory with bcrypt on startup, never logged or stored in plaintext) or pre-generated `LOGIN_PASSWORD_HASH`, `HttpOnly` / `SameSite=Lax` / `Secure` session cookies (stored as SHA-256 hashes in PostgreSQL), per-IP rate limiting (5 fails / 60s lockout), CSRF protection, and strict `script-src 'self'` CSP.
- **Heroku PostgreSQL persistence:** stores WhatsApp auth keys, chats/messages, contacts/LID mappings, AI settings, and browser login sessions in PostgreSQL (`DATABASE_URL`) so they survive Heroku's daily dyno restarts and deploys. Media files are cached temporarily in `/tmp` and streamed/re-downloaded from WhatsApp CDN on demand so your database stays small.
- **QR Code & 8-character Pairing Code** linking, reconnect, and session reset/unlink.
- **Chats & Media:** `All` / `Unread` / `Groups` / `AI` filters, search, reply-to-message, new chat by phone number, inline images/stickers/audio/click-to-play video/documents, lightbox, file upload up to 25 MB (button, drag-and-drop, `Ctrl+V` paste, send-as-document toggle), 100 MB streaming downloads with HTTP `Range`, on-demand phone media recovery, and `Load older messages`.
- **Meta AI support:** decodes streamed `msmsg` replies and WhatsApp Web `unifiedResponse` images/grids/attachments.
- **Per-chat Human / AI Auto-Reply:** uses your own **Google Gemini API (Google AI Studio)** key (`GEMINI_API_KEY`). Supports `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemma-4-26b-a4b-it`, and `gemma-4-31b-it` (plus custom model IDs), optional Thinking Level (`MINIMAL`/`LOW`/`MEDIUM`/`HIGH`), and optional Google Search grounding. Every chat defaults to `Human`; auto-reply only triggers on 1-on-1 chats explicitly switched to `AI` **and** when the master switch in **AI Settings** is enabled (groups, bots, and self-chat are never auto-replied).
- **Official Image Generator:** generate images via your own API key (**Google Gemini / Imagen** — automatically reuses your `GEMINI_API_KEY` — plus optional **OpenAI Images** or **Replicate Flux**), preview, download, or send directly to the active chat. Images are stored verbatim from the provider.

## One-Click Deploy to Heroku

1. Connect your Heroku account to GitHub (**Heroku Account settings -> Applications -> GitHub**).
2. Click **Deploy to Heroku** above (or open https://dashboard.heroku.com/new?template=https://github.com/mrjahidcoder/whatsapp-ai-agent-heroku/tree/main ).
3. Enter an **App name**, set a strong **`LOGIN_PASSWORD`** (6+ chars, 8+ recommended), optionally paste your **`GEMINI_API_KEY`**, and leave the remaining defaults. Heroku automatically attaches **`heroku-postgresql:essential-0`**, generates `API_KEY`, builds `bridge/Dockerfile` via `heroku.yml`, and injects `DATABASE_URL`.
4. Click **Deploy app**, then click **View** to open your `https://<app-name>.herokuapp.com` dashboard, sign in, and link your WhatsApp via QR code or pairing code.

## Important Heroku Notes
- **Always keep `web` dyno quantity = `1`.** Never scale to 2+ dynos — WhatsApp allows only one active WebSocket connection per Linked Device session.
- **24/7 uptime:** use a **Basic** (\$7/mo) or **Standard** dyno for always-on WhatsApp and AI auto-reply. **Eco** (\$5/mo) sleeps after 30 minutes of inactivity and wakes on the next visit.
- **Database limits:** `heroku-postgresql:essential-0` provides 1 GB storage and 20 connections. The app caps its pool at `DB_POOL_MAX=5` and keeps large media files out of PostgreSQL.
- **Optional hardening:** after deploying, you can generate a bcrypt hash with `heroku run "npm run hash-password" -a <app-name>`, save it as `LOGIN_PASSWORD_HASH` in Heroku **Settings -> Config Vars**, and delete `LOGIN_PASSWORD`.

## AI & Image Keys
- Open the **gear icon** (AI & Image Settings) inside the dashboard, or set `GEMINI_API_KEY` (and optionally `AI_MODEL`, `IMAGE_API_PROVIDER`, `IMAGE_API_KEY`) in Heroku **Settings -> Config Vars**.
- Keys are stored server-side only (in Heroku PostgreSQL) and are never sent back to the browser.
