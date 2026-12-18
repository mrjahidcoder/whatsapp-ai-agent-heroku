import pg from 'pg';

const { Pool } = pg;

export const CREDS_CATEGORY = '__creds__';
export const CREDS_KEY = 'creds';
const BATCH_CHUNK_SIZE = 200;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS wa_auth (
  category TEXT NOT NULL,
  key_id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (category, key_id)
);

CREATE TABLE IF NOT EXISTS wa_kv (
  key TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS wa_chats_messages (
  jid TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS wa_sessions (
  sid_hash TEXT PRIMARY KEY,
  csrf_token TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_seen BIGINT NOT NULL
);
`;

export function buildPgPoolConfig(databaseUrl, env = process.env) {
  if (!databaseUrl || typeof databaseUrl !== 'string') {
    throw new Error('DATABASE_URL must be a non-empty PostgreSQL connection URL.');
  }
  let parsed;
  try {
    parsed = new URL(databaseUrl.trim());
  } catch {
    throw new Error('DATABASE_URL is not a valid URL.');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL must use postgres:// or postgresql:// scheme.');
  }

  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 5432;
  const database = decodeURIComponent((parsed.pathname || '').replace(/^\/+/, ''));
  if (!host || !database) {
    throw new Error('DATABASE_URL must include both host and database name.');
  }

  const sslmode = (parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase());
  const dbSslEnv = String(env.DB_SSL ?? '').trim().toLowerCase();
  const rejectUnauthorized = ['1', 'true', 'yes'].includes(
    String(env.DB_SSL_REJECT_UNAUTHORIZED || 'false').trim().toLowerCase()
  );

  let ssl;
  if (
    dbSslEnv === 'false' ||
    dbSslEnv === '0' ||
    sslmode === 'disable' ||
    (isLocal && dbSslEnv !== 'true' && dbSslEnv !== '1' && !sslmode)
  ) {
    ssl = false;
  } else if (sslmode === 'verify-full' || sslmode === 'verify-ca') {
    ssl = { rejectUnauthorized: true };
  } else {
    // Heroku Postgres requires TLS and uses certificates that may require rejectUnauthorized=false
    // unless a custom CA bundle is explicitly provided.
    ssl = { rejectUnauthorized };
  }

  const maxRaw = Number(env.DB_POOL_MAX || 5);
  const max = Number.isInteger(maxRaw) && maxRaw >= 1 && maxRaw <= 50 ? maxRaw : 5;

  return {
    host,
    port: Number.isInteger(port) && port > 0 ? port : 5432,
    user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    database,
    ssl,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PostgresStorage {
  constructor({ databaseUrl, env = process.env, pool = null }) {
    this.pool = pool || new Pool(buildPgPoolConfig(databaseUrl, env));
    if (typeof this.pool.on === 'function') {
      this.pool.on('error', (err) => {
        console.error('[pg] idle client error:', err?.message || err);
      });
    }
    this.credsWriteChain = Promise.resolve();
    this.closed = false;
  }

  async initSchema({ retries = 3, retryDelayMs = 1500 } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= Math.max(1, retries); attempt++) {
      try {
        await this.pool.query(SCHEMA_SQL);
        return;
      } catch (err) {
        lastErr = err;
        console.warn(`[pg] initSchema attempt ${attempt}/${retries} failed: ${err?.message || err}`);
        if (attempt < retries) await sleep(retryDelayMs * attempt);
      }
    }
    throw lastErr;
  }

  async withTransaction(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  // --- Baileys Auth State ---

  async hasAuthCreds() {
    const res = await this.pool.query(
      'SELECT 1 FROM wa_auth WHERE category = $1 AND key_id = $2 LIMIT 1',
      [CREDS_CATEGORY, CREDS_KEY]
    );
    return res.rows.length > 0;
  }

  async getAuthEntry(category, keyId) {
    const res = await this.pool.query(
      'SELECT data_json FROM wa_auth WHERE category = $1 AND key_id = $2',
      [category, keyId]
    );
    return res.rows[0]?.data_json ?? null;
  }

  async setAuthEntry(category, keyId, dataJson) {
    await this.pool.query(
      `INSERT INTO wa_auth (category, key_id, data_json, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (category, key_id)
       DO UPDATE SET data_json = EXCLUDED.data_json, updated_at = EXCLUDED.updated_at`,
      [category, keyId, dataJson, Date.now()]
    );
  }

  async getAuthEntries(category, ids) {
    const map = new Map();
    if (!Array.isArray(ids) || !ids.length) return map;
    for (let i = 0; i < ids.length; i += BATCH_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + BATCH_CHUNK_SIZE);
      const res = await this.pool.query(
        'SELECT key_id, data_json FROM wa_auth WHERE category = $1 AND key_id = ANY($2::text[])',
        [category, chunk]
      );
      for (const row of res.rows) {
        map.set(row.key_id, row.data_json);
      }
    }
    return map;
  }

  async batchWriteAuth(writes, deletions) {
    if ((!writes || !writes.length) && (!deletions || !deletions.length)) return;
    const now = Date.now();
    await this.withTransaction(async (client) => {
      if (writes && writes.length) {
        for (let i = 0; i < writes.length; i += BATCH_CHUNK_SIZE) {
          const chunk = writes.slice(i, i + BATCH_CHUNK_SIZE);
          const cats = chunk.map((w) => w.category);
          const ids = chunk.map((w) => w.keyId);
          const payloads = chunk.map((w) => w.dataJson);
          const times = chunk.map(() => now);
          await client.query(
            `INSERT INTO wa_auth (category, key_id, data_json, updated_at)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[])
             ON CONFLICT (category, key_id)
             DO UPDATE SET data_json = EXCLUDED.data_json, updated_at = EXCLUDED.updated_at`,
            [cats, ids, payloads, times]
          );
        }
      }
      if (deletions && deletions.length) {
        for (let i = 0; i < deletions.length; i += BATCH_CHUNK_SIZE) {
          const chunk = deletions.slice(i, i + BATCH_CHUNK_SIZE);
          const cats = chunk.map((d) => d.category);
          const ids = chunk.map((d) => d.keyId);
          await client.query(
            `DELETE FROM wa_auth
             USING unnest($1::text[], $2::text[]) AS d(category, key_id)
             WHERE wa_auth.category = d.category AND wa_auth.key_id = d.key_id`,
            [cats, ids]
          );
        }
      }
    });
  }

  async listAuthByCategory(category) {
    const res = await this.pool.query(
      'SELECT key_id, data_json FROM wa_auth WHERE category = $1 ORDER BY key_id ASC',
      [category]
    );
    return res.rows;
  }

  async listAuthIdsByCategory(category) {
    const res = await this.pool.query(
      'SELECT key_id FROM wa_auth WHERE category = $1 ORDER BY key_id ASC',
      [category]
    );
    return res.rows.map((r) => r.key_id);
  }

  async clearAuthKeys() {
    await this.pool.query('DELETE FROM wa_auth WHERE category <> $1', [CREDS_CATEGORY]);
  }

  async clearAllAuth() {
    await this.pool.query('DELETE FROM wa_auth');
  }

  // --- Key-Value Store (store_meta, ai_settings) ---

  async getKv(key) {
    const res = await this.pool.query('SELECT data_json FROM wa_kv WHERE key = $1', [key]);
    const raw = res.rows[0]?.data_json;
    if (typeof raw !== 'string') return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async setKv(key, value) {
    await this.pool.query(
      `INSERT INTO wa_kv (key, data_json, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (key)
       DO UPDATE SET data_json = EXCLUDED.data_json, updated_at = EXCLUDED.updated_at`,
      [key, JSON.stringify(value), Date.now()]
    );
  }

  async deleteKv(key) {
    await this.pool.query('DELETE FROM wa_kv WHERE key = $1', [key]);
  }

  // --- Chat Messages & Store Flush ---

  async getAllChatMessages() {
    const res = await this.pool.query('SELECT jid, data_json FROM wa_chats_messages');
    return res.rows;
  }

  async flushStore({ metaJson = null, dirtyChatJsons = [], deletedChats = [] } = {}) {
    if (metaJson === null && !dirtyChatJsons.length && !deletedChats.length) return;
    const now = Date.now();
    await this.withTransaction(async (client) => {
      if (metaJson !== null) {
        await client.query(
          `INSERT INTO wa_kv (key, data_json, updated_at)
           VALUES ('store_meta', $1, $2)
           ON CONFLICT (key)
           DO UPDATE SET data_json = EXCLUDED.data_json, updated_at = EXCLUDED.updated_at`,
          [metaJson, now]
        );
      }
      for (const [jid, dataJson] of dirtyChatJsons) {
        await client.query(
          `INSERT INTO wa_chats_messages (jid, data_json, updated_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (jid)
           DO UPDATE SET data_json = EXCLUDED.data_json, updated_at = EXCLUDED.updated_at`,
          [jid, dataJson, now]
        );
      }
      if (deletedChats.length) {
        await client.query('DELETE FROM wa_chats_messages WHERE jid = ANY($1::text[])', [deletedChats]);
      }
    });
  }

  async clearStoreData() {
    // Preserve ai_settings, wa_auth, and wa_sessions when clearing WhatsApp messages.
    await this.withTransaction(async (client) => {
      await client.query("DELETE FROM wa_kv WHERE key = 'store_meta'");
      await client.query('DELETE FROM wa_chats_messages');
    });
  }

  // --- Browser Login Sessions ---

  async loadSessions(minLastSeen, limit = 100) {
    await this.pool.query('DELETE FROM wa_sessions WHERE last_seen < $1', [minLastSeen]);
    const res = await this.pool.query(
      'SELECT sid_hash, csrf_token, created_at, last_seen FROM wa_sessions ORDER BY last_seen DESC LIMIT $1',
      [limit]
    );
    return res.rows.map((r) => ({
      sidHash: r.sid_hash,
      csrfToken: r.csrf_token,
      createdAt: Number(r.created_at),
      lastSeen: Number(r.last_seen),
    }));
  }

  async upsertSession({ sidHash, csrfToken, createdAt, lastSeen }) {
    await this.pool.query(
      `INSERT INTO wa_sessions (sid_hash, csrf_token, created_at, last_seen)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (sid_hash)
       DO UPDATE SET csrf_token = EXCLUDED.csrf_token, last_seen = EXCLUDED.last_seen`,
      [sidHash, csrfToken, createdAt, lastSeen]
    );
  }

  async touchSession(sidHash, lastSeen) {
    await this.pool.query('UPDATE wa_sessions SET last_seen = $2 WHERE sid_hash = $1', [sidHash, lastSeen]);
  }

  async deleteSession(sidHash) {
    await this.pool.query('DELETE FROM wa_sessions WHERE sid_hash = $1', [sidHash]);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.credsWriteChain;
    } catch {
      // ignore pending write error during shutdown
    }
    await this.pool.end();
  }
}

function parseAuthJson(raw, label, BufferJSON) {
  try {
    return JSON.parse(raw, BufferJSON.reviver);
  } catch (err) {
    const out = new Error(`Corrupt auth record in PostgreSQL: ${label}`);
    out.cause = err;
    throw out;
  }
}

export async function usePgAuthState(db, { BufferJSON, initAuthCreds, proto, onCredsSaved } = {}) {
  const rawCreds = await db.getAuthEntry(CREDS_CATEGORY, CREDS_KEY);
  const creds = rawCreds !== null ? parseAuthJson(rawCreds, 'creds', BufferJSON) : initAuthCreds();

  const decodeValue = (type, id, raw) => {
    let value = parseAuthJson(raw, `${type}/${id}`, BufferJSON);
    if (type === 'app-state-sync-key' && value) {
      value = proto.Message.AppStateSyncKeyData.fromObject(value);
    }
    return value;
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!Array.isArray(ids) || !ids.length) return data;
          const uniqueIds = Array.from(new Set(ids));
          const rows = await db.getAuthEntries(type, uniqueIds);
          for (const id of uniqueIds) {
            if (!rows.has(id)) continue;
            const value = decodeValue(type, id, rows.get(id));
            if (value !== null && value !== undefined) {
              data[id] = value;
            }
          }
          return data;
        },
        set: async (data) => {
          const deduped = new Map();
          for (const category in data) {
            const bucket = data[category];
            if (!bucket || typeof bucket !== 'object') continue;
            for (const id in bucket) {
              deduped.set(`${category}\0${id}`, { category, keyId: id, value: bucket[id] });
            }
          }
          const writes = [];
          const deletions = [];
          for (const entry of deduped.values()) {
            if (entry.value) {
              writes.push({
                category: entry.category,
                keyId: entry.keyId,
                dataJson: JSON.stringify(entry.value, BufferJSON.replacer),
              });
            } else {
              deletions.push({ category: entry.category, keyId: entry.keyId });
            }
          }
          await db.batchWriteAuth(writes, deletions);
        },
        clear: async () => {
          await db.clearAuthKeys();
        },
        list: async function* (type) {
          const rows = await db.listAuthByCategory(type);
          for (const row of rows) {
            const value = decodeValue(type, row.key_id, row.data_json);
            if (value !== null && value !== undefined) {
              yield [row.key_id, value];
            }
          }
        },
        listIds: async function* (type) {
          const ids = await db.listAuthIdsByCategory(type);
          for (const id of ids) {
            yield id;
          }
        },
      },
    },
    saveCreds: async () => {
      const snapshot = JSON.stringify(creds, BufferJSON.replacer);
      const next = db.credsWriteChain
        .catch(() => {})
        .then(async () => {
          await db.setAuthEntry(CREDS_CATEGORY, CREDS_KEY, snapshot);
          if (typeof onCredsSaved === 'function') onCredsSaved();
        });
      db.credsWriteChain = next;
      return next;
    },
  };
}
