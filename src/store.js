import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_STORE = {
  adminUsername: null,
  adminPasswordHash: null,
  accounts: [],
  tokens: []
};

function normalizeStore(parsed) {
  return {
    adminUsername: parsed.adminUsername || null,
    adminPasswordHash: parsed.adminPasswordHash || null,
    accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
    tokens: Array.isArray(parsed.tokens) ? parsed.tokens : []
  };
}

export class JsonStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = structuredClone(DEFAULT_STORE);
    this.writeQueue = Promise.resolve();
    this._loadSync();
  }

  _loadSync() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      this._writeSync(this.data);
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      this.data = normalizeStore(JSON.parse(raw));
    } catch (err) {
      throw new Error(`Failed to load store at ${this.filePath}: ${err.message}`);
    }
  }

  _writeSync(snapshot) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  async mutate(fn) {
    const run = this.writeQueue.then(() => {
      const result = fn(this.data);
      this._writeSync(this.data);
      return result;
    });
    this.writeQueue = run.catch(() => {});
    return run;
  }

  read() {
    return this.data;
  }
}

/**
 * Store backed by the Cloudflare Worker (`/__state`). Render's free plan has
 * no persistent disk, so this keeps linked mailboxes, share tokens and the
 * admin password alive across restarts and redeploys.
 */
export class RemoteJsonStore {
  constructor({ url, key, timeoutMs = 15000 }) {
    if (!url || !key) {
      throw new Error('RemoteJsonStore requires both url and key');
    }
    this.url = url;
    this.key = key;
    this.timeoutMs = timeoutMs;
    this.data = structuredClone(DEFAULT_STORE);
    this.writeQueue = Promise.resolve();
  }

  async init({ attempts = 4 } = {}) {
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await this._load();
        return this;
      } catch (err) {
        lastError = err;
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
        }
      }
    }
    throw new Error(
      `Failed to load remote state from ${this.url}: ${lastError?.message || 'unknown error'}`
    );
  }

  async _load() {
    const res = await fetch(this.url, {
      headers: { 'x-state-key': this.key, accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (res.status === 404) {
      this.data = structuredClone(DEFAULT_STORE);
      await this._persist();
      return;
    }
    if (!res.ok) {
      throw new Error(`state fetch failed (HTTP ${res.status})`);
    }
    const parsed = await res.json();
    this.data = normalizeStore(parsed || {});
  }

  async _persist() {
    const res = await fetch(this.url, {
      method: 'PUT',
      headers: {
        'x-state-key': this.key,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify(this.data),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`state save failed (HTTP ${res.status})${text ? `: ${text.slice(0, 200)}` : ''}`);
    }
  }

  async mutate(fn) {
    const run = this.writeQueue.then(async () => {
      const result = fn(this.data);
      await this._persist();
      return result;
    });
    this.writeQueue = run.catch(() => {});
    return run;
  }

  read() {
    return this.data;
  }
}

export function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}
