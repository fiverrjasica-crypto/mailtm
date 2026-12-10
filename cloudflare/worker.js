/**
 * nexvora-mail — Cloudflare Email Routing + D1 mail backend.
 *
 * Two jobs:
 *
 * 1. HTTP API (`fetch`) that speaks the same protocol as api.mail.tm, so the
 *    Render front end can point MAILTM_API_URL at this Worker and keep working
 *    unchanged. Answers only under a secret path prefix (env.PATH_PREFIX).
 *
 *    GET    /<prefix>/domains
 *    POST   /<prefix>/accounts            { address, password }
 *    POST   /<prefix>/token               { address, password }
 *    GET    /<prefix>/me                  Bearer <token>
 *    GET    /<prefix>/messages?page=1     Bearer <token>
 *    GET    /<prefix>/messages/:id        Bearer <token>
 *    PATCH  /<prefix>/messages/:id        Bearer <token> { seen: true }
 *    DELETE /<prefix>/messages/:id        Bearer <token>
 *    GET    /<prefix>/__health
 *    GET    /<prefix>/__state             x-state-key: <STATE_KEY>
 *    PUT    /<prefix>/__state             x-state-key: <STATE_KEY>
 *
 * 2. Inbound mail (`email`): messages addressed to an account created through
 *    the API are parsed and stored in D1. Everything else is forwarded to
 *    env.FALLBACK_ADDRESS (the existing Gmail forwarding) so the domain keeps
 *    behaving exactly as before for normal mail.
 */

import PostalMime from 'postal-mime';

const PAGE_SIZE = 30;
const MAX_TEXT_CHARS = 200_000;
const MAX_HTML_CHARS = 300_000;
const MAX_INTRO_CHARS = 140;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
  });
}

function hydra(items, total) {
  return {
    'hydra:member': items,
    'hydra:totalItems': total,
    'hydra:memberCount': items.length
  };
}

function clampText(value, max) {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return toHex(new Uint8Array(digest));
}

async function hashPassword(password) {
  const salt = randomHex(16);
  const hash = await sha256Hex(`${salt}:${password}`);
  return `sha256$${salt}$${hash}`;
}

async function verifyPassword(password, stored) {
  const [algo, salt, hash] = String(stored || '').split('$');
  if (algo !== 'sha256' || !salt || !hash) return false;
  const candidate = await sha256Hex(`${salt}:${password}`);
  if (candidate.length !== hash.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i += 1) {
    diff |= candidate.charCodeAt(i) ^ hash.charCodeAt(i);
  }
  return diff === 0;
}

function normalizeAddress(value) {
  return String(value || '').trim().toLowerCase();
}

function domainOf(address) {
  const at = address.lastIndexOf('@');
  return at === -1 ? '' : address.slice(at + 1);
}

function localPartOf(address) {
  const at = address.lastIndexOf('@');
  return at === -1 ? address : address.slice(0, at);
}

function accountJson(row) {
  return {
    id: row.id,
    address: row.address,
    quota: 41943040,
    used: Number(row.used || 0),
    isDisabled: Boolean(row.is_disabled),
    isDeleted: Boolean(row.is_deleted),
    createdAt: row.created_at,
    updatedAt: row.created_at
  };
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function messageSummary(row, attachments) {
  const atts = attachments || parseJsonArray(row.attachments_json);
  return {
    id: row.id,
    msgid: row.id,
    from: { address: row.from_address, name: row.from_name },
    to: parseJsonArray(row.to_json),
    subject: row.subject,
    intro: row.intro,
    seen: Boolean(row.seen),
    hasAttachments: atts.length > 0,
    size: Number(row.size || 0),
    createdAt: row.created_at
  };
}

function messageDetail(row) {
  const attachments = parseJsonArray(row.attachments_json);
  return {
    ...messageSummary(row, attachments),
    cc: parseJsonArray(row.cc_json),
    text: row.text_body,
    html: row.html_body ? [row.html_body] : [],
    attachments
  };
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function bearerAccount(request, env) {
  const header = request.headers.get('authorization') || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  return (
    (await env.DB.prepare(
      `SELECT a.* FROM api_tokens t JOIN accounts a ON a.id = t.account_id
       WHERE t.token = ? AND a.is_deleted = 0`
    )
      .bind(token)
      .first()) || null
  );
}

function requireStateKey(request, env) {
  const supplied = request.headers.get('x-state-key') || '';
  const expected = String(env.STATE_KEY || '');
  if (!expected || supplied.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

async function handleFetch(request, env) {
  const url = new URL(request.url);
  const prefix = String(env.PATH_PREFIX || '').trim().replace(/^\/+|\/+$/g, '');
  if (!prefix) {
    return json({ detail: 'Worker is not configured (missing PATH_PREFIX).' }, 500);
  }

  const base = `/${prefix}`;
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
    return new Response('Not found', { status: 404 });
  }

  const rest = url.pathname.slice(base.length) || '/';
  const { method } = request;

  if (rest === '/__health' || rest === '/') {
    return json({ ok: true, service: 'nexvora-mail', domain: env.MAIL_DOMAIN });
  }

  if (rest === '/__state') {
    if (!requireStateKey(request, env)) {
      return json({ detail: 'Forbidden' }, 403);
    }
    if (method === 'GET') {
      const row = await env.DB.prepare('SELECT json, updated_at FROM app_state WHERE id = ?')
        .bind('main')
        .first();
      if (!row) return json({ detail: 'No state stored yet' }, 404);
      return new Response(row.json, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-state-updated-at': row.updated_at
        }
      });
    }
    if (method === 'PUT') {
      const body = await request.text();
      if (!body || body.length > 4_000_000) {
        return json({ detail: 'State body missing or too large' }, 400);
      }
      try {
        JSON.parse(body);
      } catch {
        return json({ detail: 'State body must be valid JSON' }, 400);
      }
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO app_state (id, json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`
      )
        .bind('main', body, now)
        .run();
      return json({ ok: true, updatedAt: now });
    }
    return json({ detail: 'Method not allowed' }, 405);
  }

  if (rest === '/domains' && method === 'GET') {
    return json(
      hydra(
        [
          {
            id: `domain-${env.MAIL_DOMAIN}`,
            domain: env.MAIL_DOMAIN,
            isActive: true,
            isPrivate: false,
            createdAt: '2026-01-01T00:00:00+00:00',
            updatedAt: '2026-01-01T00:00:00+00:00'
          }
        ],
        1
      )
    );
  }

  if (rest === '/accounts' && method === 'POST') {
    const body = (await readJsonBody(request)) || {};
    const address = normalizeAddress(body.address);
    const password = String(body.password || '');
    const domain = String(env.MAIL_DOMAIN || '').toLowerCase();

    if (!address || !domain || domainOf(address) !== domain) {
      return json({ detail: `Address must end with @${domain || 'the configured domain'}.` }, 422);
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(localPartOf(address))) {
      return json({ detail: 'Invalid address local part.' }, 422);
    }
    if (password.length < 4) {
      return json({ detail: 'Password must be at least 4 characters.' }, 422);
    }

    const existing = await env.DB.prepare('SELECT id FROM accounts WHERE address = ?')
      .bind(address)
      .first();
    if (existing) {
      return json({ detail: 'An account with this address already exists.' }, 422);
    }

    const row = {
      id: crypto.randomUUID(),
      address,
      password: await hashPassword(password),
      createdAt: new Date().toISOString()
    };

    await env.DB.prepare(
      `INSERT INTO accounts (id, address, password_hash, created_at) VALUES (?, ?, ?, ?)`
    )
      .bind(row.id, row.address, row.password, row.createdAt)
      .run();

    return json(
      {
        id: row.id,
        address: row.address,
        quota: 41943040,
        used: 0,
        isDisabled: false,
        isDeleted: false,
        createdAt: row.createdAt,
        updatedAt: row.createdAt
      },
      201
    );
  }

  if (rest === '/token' && method === 'POST') {
    const body = (await readJsonBody(request)) || {};
    const address = normalizeAddress(body.address);
    const password = String(body.password || '');
    const account = await env.DB.prepare(
      'SELECT * FROM accounts WHERE address = ? AND is_deleted = 0'
    )
      .bind(address)
      .first();

    if (!account || account.is_disabled || !(await verifyPassword(password, account.password_hash))) {
      return json({ detail: 'Invalid credentials.' }, 401);
    }

    const token = randomHex(32);
    await env.DB.prepare('INSERT INTO api_tokens (token, account_id, created_at) VALUES (?, ?, ?)')
      .bind(token, account.id, new Date().toISOString())
      .run();

    return json({ id: account.id, token });
  }

  if (rest === '/me' && method === 'GET') {
    const account = await bearerAccount(request, env);
    if (!account) return json({ detail: 'Unauthorized' }, 401);
    const used = await env.DB.prepare(
      'SELECT COALESCE(SUM(size), 0) AS used FROM messages WHERE account_id = ?'
    )
      .bind(account.id)
      .first();
    return json(accountJson({ ...account, used: used?.used || 0 }));
  }

  if (rest === '/messages' && method === 'GET') {
    const account = await bearerAccount(request, env);
    if (!account) return json({ detail: 'Unauthorized' }, 401);

    const page = Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1));
    const totalRow = await env.DB.prepare('SELECT COUNT(*) AS total FROM messages WHERE account_id = ?')
      .bind(account.id)
      .first();
    const total = Number(totalRow?.total || 0);
    const rows = await env.DB.prepare(
      `SELECT * FROM messages WHERE account_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
    )
      .bind(account.id, PAGE_SIZE, (page - 1) * PAGE_SIZE)
      .all();

    return json(hydra((rows.results || []).map((row) => messageSummary(row)), total));
  }

  const messageMatch = /^\/messages\/([^/]+)$/.exec(rest);
  if (messageMatch) {
    const account = await bearerAccount(request, env);
    if (!account) return json({ detail: 'Unauthorized' }, 401);
    const messageId = decodeURIComponent(messageMatch[1]);

    if (method === 'GET') {
      const row = await env.DB.prepare('SELECT * FROM messages WHERE id = ? AND account_id = ?')
        .bind(messageId, account.id)
        .first();
      if (!row) return json({ detail: 'Message not found.' }, 404);
      return json(messageDetail(row));
    }

    if (method === 'PATCH') {
      const body = (await readJsonBody(request)) || {};
      if (typeof body.seen === 'boolean') {
        await env.DB.prepare('UPDATE messages SET seen = ? WHERE id = ? AND account_id = ?')
          .bind(body.seen ? 1 : 0, messageId, account.id)
          .run();
      }
      const row = await env.DB.prepare('SELECT * FROM messages WHERE id = ? AND account_id = ?')
        .bind(messageId, account.id)
        .first();
      if (!row) return json({ detail: 'Message not found.' }, 404);
      return json(messageDetail(row));
    }

    if (method === 'DELETE') {
      const result = await env.DB.prepare('DELETE FROM messages WHERE id = ? AND account_id = ?')
        .bind(messageId, account.id)
        .run();
      if (!result.meta || result.meta.changes === 0) {
        return json({ detail: 'Message not found.' }, 404);
      }
      return new Response(null, { status: 204 });
    }
  }

  return json({ detail: 'Not found' }, 404);
}

function addressObject(entry) {
  if (!entry) return { address: '', name: '' };
  return { address: normalizeAddress(entry.address), name: String(entry.name || '') };
}

function textToIntro(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_INTRO_CHARS);
}

function htmlToIntro(html) {
  return textToIntro(
    String(html || '')
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

async function findAccountForRecipient(env, recipient) {
  const exact = await env.DB.prepare('SELECT * FROM accounts WHERE address = ? AND is_deleted = 0')
    .bind(recipient)
    .first();
  if (exact) return exact;

  const local = localPartOf(recipient);
  const plus = local.indexOf('+');
  if (plus <= 0) return null;
  const base = `${local.slice(0, plus)}@${domainOf(recipient)}`;
  return (
    (await env.DB.prepare('SELECT * FROM accounts WHERE address = ? AND is_deleted = 0')
      .bind(base)
      .first()) || null
  );
}

async function handleEmail(message, env) {
  const recipient = normalizeAddress(message.to);

  const account = recipient ? await findAccountForRecipient(env, recipient) : null;

  if (!account) {
    if (env.FALLBACK_ADDRESS) {
      try {
        await message.forward(env.FALLBACK_ADDRESS);
        return;
      } catch (err) {
        console.error('forward failed', err);
      }
    }
    message.setReject('No such mailbox');
    return;
  }

  const raw = await new Response(message.raw).arrayBuffer();
  const size = raw.byteLength;

  let parsed = null;
  try {
    parsed = await PostalMime.parse(raw);
  } catch (err) {
    console.error('mime parse failed', err);
  }

  const subject = clampText(parsed?.subject || '(No Subject)', 900);
  const text = clampText(parsed?.text || '', MAX_TEXT_CHARS);
  const html = clampText(typeof parsed?.html === 'string' ? parsed.html : '', MAX_HTML_CHARS);
  const intro = textToIntro(text) || htmlToIntro(html);

  const from = addressObject(parsed?.from || { address: message.from });
  const to = Array.isArray(parsed?.to)
    ? parsed.to.map(addressObject).filter((a) => a.address)
    : [{ address: recipient, name: '' }];
  const cc = Array.isArray(parsed?.cc) ? parsed.cc.map(addressObject).filter((a) => a.address) : [];

  const attachments = (Array.isArray(parsed?.attachments) ? parsed.attachments : []).map((att) => ({
    id: crypto.randomUUID(),
    filename: String(att.filename || 'attachment'),
    contentType: String(att.mimeType || 'application/octet-stream'),
    size: att.content
      ? att.content.byteLength ?? (typeof att.content === 'string' ? att.content.length : 0)
      : 0
  }));

  const date = parsed?.date ? new Date(parsed.date) : null;
  const createdAt = date && !Number.isNaN(date.getTime()) ? date.toISOString() : new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO messages (
       id, account_id, from_name, from_address, to_json, cc_json, subject, intro,
       text_body, html_body, attachments_json, seen, size, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  )
    .bind(
      crypto.randomUUID(),
      account.id,
      from.name,
      from.address,
      JSON.stringify(to.length ? to : [{ address: recipient, name: '' }]),
      JSON.stringify(cc),
      subject,
      intro,
      text,
      html,
      JSON.stringify(attachments),
      size,
      createdAt
    )
    .run();
}

export default {
  async fetch(request, env) {
    try {
      return await handleFetch(request, env);
    } catch (err) {
      console.error('fetch failed', err);
      return json({ detail: `Internal error: ${err.message || err}` }, 500);
    }
  },

  async email(message, env) {
    try {
      await handleEmail(message, env);
    } catch (err) {
      console.error('email failed', err);
      try {
        if (env.FALLBACK_ADDRESS) {
          await message.forward(env.FALLBACK_ADDRESS);
          return;
        }
      } catch (forwardErr) {
        console.error('fallback forward failed', forwardErr);
      }
      message.setReject('Temporary failure, try again later');
    }
  }
};
