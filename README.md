# Personal WhatsApp Dashboard (Node.js + HTML/CSS/JS)

[![Deploy to Heroku](https://www.herokucdn.com/deploy/button.svg)](https://dashboard.heroku.com/new?template=https://github.com/YOUR_USERNAME/YOUR_REPO)

> After pushing this folder to GitHub, replace `YOUR_USERNAME/YOUR_REPO` in the button link above with your actual GitHub username and repository name (works for both **public** and **private** repos when your Heroku account is linked to GitHub).

Self-hosted personal WhatsApp Linked Device dashboard powered by Baileys (`@whiskeysockets/baileys`) and Express. Serves a standalone HTML/CSS/JS frontend (`bridge/public/`) directly from Node.js — **no PHP required**.

> Legacy PHP proxy files (`index.php`, `start-php.bat`, `start-all.bat`) remain compatible via `X-API-Key` if needed.

## Features
- **Password login** (`LOGIN_PASSWORD_HASH` bcrypt hash or `LOGIN_PASSWORD` hashed in memory on startup), `HttpOnly` / `SameSite=Lax` session cookie (persisted as SHA-256 hashes when PostgreSQL is enabled), per-IP rate limiting (5 fails / 60s lockout), CSRF protection, and strict `script-src 'self'` CSP.
- **PostgreSQL persistence (Heroku-ready):** when `DATABASE_URL` is set, WhatsApp auth keys, chats/messages, contacts/LID mappings, AI settings, and browser login sessions are stored in PostgreSQL so they survive Heroku's daily dyno restarts and deploys. Media files are cached temporarily on local disk and streamed/re-downloaded from WhatsApp CDN on demand so your database stays small.
- **QR Code & 8-character Pairing Code** linking, reconnect, and session reset/unlink.
- **Chats & Media:** `All` / `Unread` / `Groups` / `AI` filters, search, reply-to-message, new chat by phone number, inline images/stickers/audio/click-to-play video/documents, lightbox, file upload up to 25 MB (button, drag-and-drop, `Ctrl+V` paste, send-as-document toggle), 100 MB streaming downloads with HTTP `Range`, on-demand phone media recovery, and `Load older messages`.
- **Meta AI support:** decodes streamed `msmsg` replies and WhatsApp Web `unifiedResponse` images/grids/attachments.
- **Per-chat Human / AI Auto-Reply:** uses your own OpenRouter API key. Every chat defaults to `Human`; auto-reply only triggers on 1-on-1 chats explicitly switched to `AI` **and** when the master switch in **AI Settings** is enabled (groups, bots, and self-chat are never auto-replied).
- **Official Image Generator:** generate images via your own API key (**Google Gemini / Imagen**, **OpenAI Images**, **OpenRouter**, or **Replicate Flux**), preview, download, or send directly to the active chat. Images are stored verbatim from the provider.

## One-Click Deploy to Heroku (Docker + Heroku Postgres)

1. Push this project to a GitHub repository (private recommended; `.gitignore` already excludes `bridge/.env`, `config.php`, `bridge/auth_info/`, and `bridge/data/`).
2. Update `YOUR_USERNAME/YOUR_REPO` in the **Deploy to Heroku** button URL at the top of this `README.md`, commit, and click the button (or open `https://dashboard.heroku.com/new?template=https://github.com/YOUR_USERNAME/YOUR_REPO` while signed into Heroku with GitHub connected).
3. Enter an **App name**, set a strong **`LOGIN_PASSWORD`** (8+ characters), and leave the remaining defaults (Heroku will automatically attach **`heroku-postgresql:essential-0`**, generate `API_KEY`, build `bridge/Dockerfile` via `heroku.yml`, and set `DATABASE_URL`).
4. Click **Deploy app**, then click **View** to open your `https://<app-name>.herokuapp.com` dashboard, sign in, and scan the QR code or request a pairing code.

### Important Heroku Notes
- **Always keep `web` dyno quantity = `1`.** Never scale to 2+ dynos — WhatsApp allows only one active WebSocket connection per Linked Device session.
- **24/7 uptime:** choose a **Basic** (\$7/mo) or **Standard** dyno for always-on WhatsApp + AI auto-reply. **Eco** (\$5/mo) sleeps after 30 minutes of inactivity (wakes up on the next visit).
- **Database safety:** `heroku-postgresql:essential-0` includes 1 GB storage and 20 connections (the app caps its pool at `DB_POOL_MAX=5` and keeps large media blobs out of Postgres).
- **Optional hardening:** after deploying, you can generate a bcrypt hash (`cd bridge && npm run hash-password`), set `LOGIN_PASSWORD_HASH` in Heroku **Settings -> Config Vars**, and delete `LOGIN_PASSWORD`.

## Quick Start (Local PC — Windows)
1. Copy `bridge/.env.example` to `bridge/.env` (if not already present) and set `LOGIN_PASSWORD_HASH`:
   ```powershell
   cd bridge
   npm run hash-password
   ```
   Wrap the `$2y$10$...` hash in single quotes inside `bridge/.env`.
2. Double-click **`start.bat`** (or run `cd bridge && npm start`). Leave `DATABASE_URL` unset to store everything on local disk.
3. Open **http://127.0.0.1:3001** in your browser and sign in.

## Remote Access (Free — Cloudflare Tunnel on your PC)
1. Set `TRUST_PROXY=true` in `bridge/.env` and restart `start.bat`.
2. Install `cloudflared` once: `winget install --id Cloudflare.cloudflared -e`.
3. Double-click **`start-tunnel.bat`** to get a free temporary HTTPS URL (`trycloudflare.com`).

## Generic Docker Hosting (VPS / Railway / Fly.io)
Build and run from the `bridge/` directory with a persistent volume mounted at `/data`:
```bash
cd bridge
docker build -t personal-whatsapp .
docker run -d --name personal-whatsapp \
  -p 3001:3001 \
  -v whatsapp_data:/data \
  -e LOGIN_PASSWORD_HASH='$2y$10$...' \
  -e API_KEY='your-64-char-hex-key' \
  personal-whatsapp
```
Put HTTPS in front (Caddy/Nginx/Cloudflare/Railway/Fly.io).

## AI & Image Keys
- Open the **gear icon** (AI & Image Settings) inside the dashboard, or set env vars (`OPENROUTER_API_KEY`, `IMAGE_API_PROVIDER`, `IMAGE_API_KEY`).
- Keys are stored server-side only (in PostgreSQL when `DATABASE_URL` is set, or `bridge/data/ai-settings.json` locally) and never sent back to the browser.
