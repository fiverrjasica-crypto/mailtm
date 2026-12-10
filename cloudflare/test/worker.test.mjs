/**
 * End-to-end test for the nexvora-mail worker without workerd.
 *
 * Runs the real worker module against an in-memory SQLite database exposed
 * through a tiny D1-compatible shim, so the email parser, the SQL statements
 * and the mail.tm-compatible HTTP API are all exercised for real.
 *
 * Run with:  node test/worker.test.mjs   (Node 22+, uses node:sqlite)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import worker from '../worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');

function createD1(sqlite) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              return sqlite.prepare(sql).get(...args) ?? null;
            },
            async all() {
              return { results: sqlite.prepare(sql).all(...args) };
            },
            async run() {
              const info = sqlite.prepare(sql).run(...args);
              return { meta: { changes: Number(info.changes) } };
            }
          };
        }
      };
    }
  };
}

function createEnv() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  return {
    sqlite,
    env: {
      DB: createD1(sqlite),
      MAIL_DOMAIN: 'nexvora.uk',
      FALLBACK_ADDRESS: 'fallback@example.com',
      PATH_PREFIX: 'testprefix',
      STATE_KEY: 'state-secret'
    }
  };
}

function mime({ from = 'Sender <sender@example.com>', to, subject, text, html, attachment }) {
  if (attachment) {
    const boundary = 'mix-boundary-123';
    return [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'Please see the attachment.',
      `--${boundary}`,
      'Content-Type: text/plain; name="notes.txt"',
      'Content-Disposition: attachment; filename="notes.txt"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('hello attachment').toString('base64'),
      `--${boundary}--`,
      ''
    ].join('\r\n');
  }

  if (html) {
    const boundary = 'alt-boundary-456';
    return [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="utf-8"',
      '',
      text,
      `--${boundary}`,
      'Content-Type: text/html; charset="utf-8"',
      '',
      html,
      `--${boundary}--`,
      ''
    ].join('\r\n');
  }

  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="utf-8"',
    '',
    text,
    ''
  ].join('\r\n');
}

function fakeMessage({ to, raw, from = 'sender@example.com' }) {
  const state = { forwarded: false, rejected: null };
  const bytes = new TextEncoder().encode(raw);
  return {
    state,
    to,
    from,
    get raw() {
      return new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        }
      });
    },
    async forward(address) {
      state.forwarded = address;
    },
    setReject(reason) {
      state.rejected = reason;
    }
  };
}

async function call(env, method, pathname, { body, token, headers = {} } = {}) {
  const h = new Headers(headers);
  if (token) h.set('authorization', `Bearer ${token}`);
  if (body !== undefined) h.set('content-type', 'application/json');
  const request = new Request(`https://worker.test${pathname}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const response = await worker.fetch(request, env);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: response.status, json, response };
}

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`  ok ${passed} - ${name}`);
}

const { env } = createEnv();
const P = '/testprefix';

// --- health + domains -------------------------------------------------------
{
  const health = await call(env, 'GET', `${P}/__health`);
  assert.equal(health.status, 200);
  assert.equal(health.json.domain, 'nexvora.uk');
  ok('health');

  const domains = await call(env, 'GET', `${P}/domains`);
  assert.equal(domains.status, 200);
  assert.equal(domains.json['hydra:member'][0].domain, 'nexvora.uk');
  assert.equal(domains.json['hydra:member'][0].isActive, true);
  ok('domains');

  const wrongPrefix = await call(env, 'GET', '/wrong/domains');
  assert.equal(wrongPrefix.status, 404);
  ok('secret prefix enforced');
}

// --- account creation + login ----------------------------------------------
let token;
{
  const created = await call(env, 'POST', `${P}/accounts`, {
    body: { address: 'Inbox@Nexvora.uk', password: 'pass1234' }
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.address, 'inbox@nexvora.uk');
  ok('create account (normalises address)');

  const dup = await call(env, 'POST', `${P}/accounts`, {
    body: { address: 'inbox@nexvora.uk', password: 'pass1234' }
  });
  assert.equal(dup.status, 422);
  ok('duplicate account rejected');

  const badDomain = await call(env, 'POST', `${P}/accounts`, {
    body: { address: 'inbox@example.com', password: 'pass1234' }
  });
  assert.equal(badDomain.status, 422);
  ok('foreign domain rejected');

  const badLogin = await call(env, 'POST', `${P}/token`, {
    body: { address: 'inbox@nexvora.uk', password: 'wrong' }
  });
  assert.equal(badLogin.status, 401);
  ok('wrong password rejected');

  const login = await call(env, 'POST', `${P}/token`, {
    body: { address: 'inbox@nexvora.uk', password: 'pass1234' }
  });
  assert.equal(login.status, 200);
  assert.ok(login.json.token);
  token = login.json.token;
  ok('login returns token');

  const me = await call(env, 'GET', `${P}/me`, { token });
  assert.equal(me.status, 200);
  assert.equal(me.json.address, 'inbox@nexvora.uk');
  assert.equal(me.json.isDisabled, false);
  ok('me');

  const anon = await call(env, 'GET', `${P}/messages`);
  assert.equal(anon.status, 401);
  ok('messages require auth');
}

// --- inbound mail -----------------------------------------------------------
{
  const message = fakeMessage({
    to: 'inbox@nexvora.uk',
    raw: mime({
      to: 'inbox@nexvora.uk',
      subject: 'Your verification code is 482913',
      text: 'Hello there, your code is 482913. It expires soon.',
      html: '<p>Hello there, your code is <b>482913</b>.</p>'
    })
  });
  await worker.email(message, env);
  assert.equal(message.state.forwarded, false);
  ok('app mail not forwarded');

  const list = await call(env, 'GET', `${P}/messages?page=1`, { token });
  assert.equal(list.status, 200);
  assert.equal(list.json['hydra:totalItems'], 1);
  const summary = list.json['hydra:member'][0];
  assert.equal(summary.subject, 'Your verification code is 482913');
  assert.equal(summary.from.address, 'sender@example.com');
  assert.equal(summary.from.name, 'Sender');
  assert.equal(summary.seen, false);
  assert.equal(summary.hasAttachments, false);
  assert.ok(summary.intro.startsWith('Hello there'));
  ok('inbound text/html message listed');

  const detail = await call(env, 'GET', `${P}/messages/${summary.id}`, { token });
  assert.equal(detail.status, 200);
  assert.match(detail.json.text, /482913/);
  assert.equal(detail.json.html.length, 1);
  assert.match(detail.json.html[0], /<b>482913<\/b>/);
  ok('message detail returns text and html');

  const seen = await call(env, 'PATCH', `${P}/messages/${summary.id}`, {
    token,
    body: { seen: true }
  });
  assert.equal(seen.status, 200);
  assert.equal(seen.json.seen, true);
  ok('mark seen');

  const removed = await call(env, 'DELETE', `${P}/messages/${summary.id}`, { token });
  assert.equal(removed.status, 204);
  const empty = await call(env, 'GET', `${P}/messages`, { token });
  assert.equal(empty.json['hydra:totalItems'], 0);
  ok('delete message');
}

// --- attachments, plus-addressing, fallback forwarding ----------------------
{
  const att = fakeMessage({
    to: 'inbox+signup@nexvora.uk',
    raw: mime({
      to: 'inbox+signup@nexvora.uk',
      subject: 'Order confirmation',
      attachment: true
    })
  });
  await worker.email(att, env);
  assert.equal(att.state.forwarded, false);

  const list = await call(env, 'GET', `${P}/messages`, { token });
  assert.equal(list.json['hydra:totalItems'], 1);
  const summary = list.json['hydra:member'][0];
  assert.equal(summary.subject, 'Order confirmation');
  assert.equal(summary.hasAttachments, true);
  ok('plus-addressing resolves to base account');

  const detail = await call(env, 'GET', `${P}/messages/${summary.id}`, { token });
  assert.equal(detail.json.attachments.length, 1);
  assert.equal(detail.json.attachments[0].filename, 'notes.txt');
  assert.equal(detail.json.attachments[0].contentType, 'text/plain');
  assert.ok(detail.json.attachments[0].size > 0);
  ok('attachment metadata stored (no content)');

  const stranger = fakeMessage({
    to: 'someone-else@nexvora.uk',
    raw: mime({
      to: 'someone-else@nexvora.uk',
      subject: 'Normal mail',
      text: 'This should go to Gmail.'
    })
  });
  await worker.email(stranger, env);
  assert.equal(stranger.state.forwarded, 'fallback@example.com');
  assert.equal(stranger.state.rejected, null);
  ok('unknown address forwarded to fallback');
}

// --- app state sync ---------------------------------------------------------
{
  const forbidden = await call(env, 'GET', `${P}/__state`, { headers: { 'x-state-key': 'nope' } });
  assert.equal(forbidden.status, 403);
  ok('state endpoint requires key');

  const missing = await call(env, 'GET', `${P}/__state`, {
    headers: { 'x-state-key': 'state-secret' }
  });
  assert.equal(missing.status, 404);
  ok('state empty initially');

  const state = { accounts: [{ id: 'a1', address: 'inbox@nexvora.uk' }], tokens: [] };
  const put = await call(env, 'PUT', `${P}/__state`, {
    headers: { 'x-state-key': 'state-secret' },
    body: state
  });
  assert.equal(put.status, 200);

  const got = await call(env, 'GET', `${P}/__state`, {
    headers: { 'x-state-key': 'state-secret' }
  });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json, state);
  ok('state round-trips');
}

console.log(`\n${passed} checks passed`);
