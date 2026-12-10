import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_STORE = {
  adminUsername: null,
  adminPasswordHash: null,
  accounts: [],
  tokens: []
};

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
      const parsed = JSON.parse(raw);
      this.data = {
        adminUsername: parsed.adminUsername || null,
        adminPasswordHash: parsed.adminPasswordHash || null,
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
        tokens: Array.isArray(parsed.tokens) ? parsed.tokens : []
      };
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
