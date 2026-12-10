// Local mail.tm API proxy for the Render deployment.
//
// mail.tm rejects requests from datacenter IPs (Render) with HTTP 403. This proxy
// runs on a residential connection and is exposed through Cloudflare Tunnel, so
// Render can reach mail.tm with MAILTM_API_URL=https://<tunnel>/<prefix>.
//
// Only the handful of routes the app uses are forwarded. The random prefix acts
// as a shared secret; anything else returns 404. No tokens or payloads are logged.
//
//   node scripts/mailtm-proxy.mjs
//
// Env:
//   PROXY_PORT    local port (default 8787)
//   PROXY_PREFIX  URL prefix; generated once and stored in .proxy-prefix
//   MAILTM_UPSTREAM  upstream API (default https://api.mail.tm)

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const UPSTREAM = (process.env.MAILTM_UPSTREAM || 'https://api.mail.tm').replace(/\/+$/, '');
const PORT = Number(process.env.PROXY_PORT || 8787);
const HOST = process.env.PROXY_HOST || '127.0.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function loadPrefix() {
  const envPrefix = (process.env.PROXY_PREFIX || '').trim().replace(/^\/+|\/+$/g, '');
  if (envPrefix) return envPrefix;

  const file = path.join(ROOT, '.proxy-prefix');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim().replace(/^\/+|\/+$/g, '');
    if (saved) return saved;
  } catch {}

  const generated = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(file, `${generated}\n`, { mode: 0o600 });
  return generated;
}

const PREFIX = loadPrefix();

const ALLOWED = [
  /^\/domains\/?$/,
  /^\/token\/?$/,
  /^\/accounts$/,
  /^\/accounts\/[^/]+\/?$/,
  /^\/me\/?$/,
  /^\/messages\/?$/,
  /^\/messages\/[^/]+\/?$/
];

function isAllowed(pathname) {
  return ALLOWED.some((re) => re.test(pathname));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(chunks.length ? Buffer.concat(chunks) : undefined));
    req.on('error', reject);
  });
}

function send(res, status, payload, contentType = 'application/json; charset=utf-8') {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let prefixPart = '';
  try {
    const incoming = new URL(req.url, 'http://localhost');
    const escaped = PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = incoming.pathname.match(new RegExp(`^/${escaped}(?=/|$)`));
    if (!match) {
      return send(res, 404, { message: 'not found' });
    }

    prefixPart = match[0];
    const upstreamPath = incoming.pathname.slice(prefixPart.length) || '/';

    if (upstreamPath === '/__health' && req.method === 'GET') {
      return send(res, 200, { ok: true, upstream: UPSTREAM });
    }
    if (!isAllowed(upstreamPath)) {
      return send(res, 404, { message: 'not found' });
    }

    const headers = {
      accept: req.headers.accept || 'application/ld+json, application/json',
      'user-agent': 'mailtm-share/1.0'
    };
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];

    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
    const target = `${UPSTREAM}${upstreamPath}${incoming.search}`;

    const upstreamRes = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000)
    });

    const responseContentType = upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8';
    const responseBody = upstreamRes.status === 204 || upstreamRes.status === 304
      ? null
      : Buffer.from(await upstreamRes.arrayBuffer());

    res.writeHead(upstreamRes.status, {
      'content-type': responseContentType,
      'cache-control': 'no-store'
    });
    res.end(responseBody ?? undefined);

    console.log(
      `${new Date().toISOString()} ${req.method} ${upstreamPath}${incoming.search} -> ${upstreamRes.status} (${Date.now() - started}ms)`
    );
  } catch (err) {
    const status = err.status || 502;
    console.error(`${new Date().toISOString()} ${req.method} ${req.url} -> ${status} ${err.message}`);
    if (!res.headersSent) send(res, status, { message: status === 413 ? 'request body too large' : 'upstream request failed' });
  }
});

server.timeout = 30000;
server.listen(PORT, HOST, () => {
  console.log(`mail.tm proxy listening on http://${HOST}:${PORT}/${PREFIX}`);
  console.log(`MAILTM_API_URL for Render: <tunnel-url>/${PREFIX}`);
});
