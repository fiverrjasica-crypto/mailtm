import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { loadOrCreateSecret } from './crypto.js';
import { JsonStore, RemoteJsonStore, loadEnvFile } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

loadEnvFile(path.join(ROOT_DIR, '.env'));

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(ROOT_DIR, process.env.DATA_DIR)
  : path.join(ROOT_DIR, 'data');

const secretKey = loadOrCreateSecret(
  path.join(DATA_DIR, 'secret.key'),
  process.env.APP_SECRET || ''
);
const store = process.env.STATE_URL && process.env.STATE_KEY
  ? await new RemoteJsonStore({
      url: process.env.STATE_URL,
      key: process.env.STATE_KEY
    }).init()
  : new JsonStore(path.join(DATA_DIR, 'store.json'));

if (store instanceof RemoteJsonStore) {
  console.log(`State: remote (${process.env.STATE_URL})`);
} else {
  console.log(`State: local (${path.join(DATA_DIR, 'store.json')})`);
}

const app = createApp({
  store,
  secretKey,
  adminUsername: process.env.ADMIN_USERNAME || '',
  adminPassword: process.env.ADMIN_PASSWORD || ''
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`mailtm-share running at http://0.0.0.0:${PORT}`);
  console.log(`Admin dashboard: http://localhost:${PORT}/admin`);
});
