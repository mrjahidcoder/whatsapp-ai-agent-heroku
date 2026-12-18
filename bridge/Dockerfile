FROM node:22-slim

WORKDIR /app

# Install production dependencies and apply Baileys patches via postinstall
COPY package.json package-lock.json* patch-baileys.mjs ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY server.js wa.js store.js ai.js pg.js hash-password.mjs ./
COPY public ./public

# Persistent volume for Docker/VPS (on Heroku, app.json uses /tmp + PostgreSQL via DATABASE_URL)
RUN mkdir -p /data/auth_info /data/store && chown -R node:node /app /data && chmod -R g+rwX /data

USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    TRUST_PROXY=true \
    COOKIE_SECURE=auto \
    AUTH_DIR=/data/auth_info \
    DATA_DIR=/data/store \
    LOG_LEVEL=warn

EXPOSE 3001
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
