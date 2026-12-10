import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';
import {
  decryptText,
  encryptText,
  hashPassword,
  loadOrCreateSecret,
  signSession,
  verifyPassword,
  verifySession
} from '../src/crypto.js';
import { MailTmError } from '../src/mailtm.js';
import { extractOtpCodes } from '../src/otp.js';
import { JsonStore } from '../src/store.js';

let tmpDir;
let server;
let baseUrl;
let store;
let secretKey;
let jwtExpirySimulated = false;

const mockMessages = [
  {
    id: 'msg-1',
    from: { name: 'Acme Auth', address: 'no-reply@acme.test' },
    to: [{ name: '', address: 'user@mail.tm' }],
    subject: 'Your verification code is 482910',
    intro: 'Use code 482910 to sign in.',
    text: 'Hello,\nYour verification code is 482910.\nExpires in 10 minutes.',
    html: '<p>Your verification code is <strong>482910</strong>.</p>',
    seen: false,
    hasAttachments: false,
    attachments: [],
    size: 256,
    createdAt: '2026-12-10T10:00:00.000Z'
  }
];

const mockMailTm = {
  async getDomains() {
    return [{ id: 'dom-1', domain: 'mail.tm', isPrivate: false }];
  },
  async login(address, password) {
    if (password !== 'secret-pass') {
      throw new MailTmError(401, 'Invalid credentials');
    }
    return {
      id: 'mtm-acc-1',
      token: jwtExpirySimulated ? 'refreshed-jwt-token' : 'initial-jwt-token'
    };
  },
  async createAccount(address, password) {
    return { id: 'mtm-acc-new', token: 'created-jwt-token' };
  },
  async getMe(token) {
    return {
      id: 'mtm-acc-1',
      address: 'owner@mail.tm',
      quota: 40000000,
      used: 1200,
      isDisabled: false,
      isDeleted: false
    };
  },
  async listMessages(token) {
    if (jwtExpirySimulated && token === 'initial-jwt-token') {
      throw new MailTmError(401, 'JWT expired');
    }
    return { total: mockMessages.length, messages: mockMessages };
  },
  async getMessage(token, id) {
    if (jwtExpirySimulated && token === 'initial-jwt-token') {
      throw new MailTmError(401, 'JWT expired');
    }
    const found = mockMessages.find((m) => m.id === id);
    if (!found) throw new MailTmError(404, 'Message not found');
    return found;
  },
  async deleteMessage() {}
};

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailtm-share-test-'));
  secretKey = loadOrCreateSecret(path.join(tmpDir, 'secret.key'), '');
  store = new JsonStore(path.join(tmpDir, 'store.json'));
  const app = createApp({
    store,
    secretKey,
    mailtm: mockMailTm
  });

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('crypto helpers encrypt/decrypt, hash/verify, and sign sessions', () => {
  const cipher = encryptText('super-secret-password', secretKey);
  assert.notEqual(cipher.includes('super-secret-password'), true);
  assert.equal(decryptText(cipher, secretKey), 'super-secret-password');

  const pwHash = hashPassword('admin1234');
  assert.equal(verifyPassword('admin1234', pwHash), true);
  assert.equal(verifyPassword('wrongpass', pwHash), false);

  const session = signSession({ role: 'admin', exp: Date.now() + 60000 }, secretKey);
  assert.equal(verifySession(session, secretKey).role, 'admin');
  assert.equal(verifySession(session + 'tamper', secretKey), null);
});

test('extractOtpCodes extracts verification codes', () => {
  const codes = extractOtpCodes(
    'Your verification code is 482910',
    'Enter OTP: 918273 to continue',
    '<p>Ignore 2026 year</p>'
  );
  assert.ok(codes.includes('482910'));
  assert.ok(codes.includes('918273'));
});

test('frontend pages and static assets are served with 200', async () => {
  for (const route of ['/', '/admin', '/s/sample_token', '/healthz', '/assets/styles.css', '/assets/admin.js', '/assets/share.js', '/assets/ui-common.js']) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200, `Expected 200 for ${route}`);
  }
});

test('end-to-end admin login, account add, token share, auto-refresh, maxViews, and revoke', async () => {
  // 1. Admin status initially unconfigured
  let res = await fetch(`${baseUrl}/api/admin/status`);
  let data = await res.json();
  assert.equal(data.configured, false);
  assert.equal(data.authenticated, false);

  // 2. Unauthenticated admin call rejected
  res = await fetch(`${baseUrl}/api/admin/accounts`);
  assert.equal(res.status, 401);

  // 3. Setup admin username + password
  res = await fetch(`${baseUrl}/api/admin/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'billal678', password: 'admin-password-1' })
  });
  assert.equal(res.status, 201);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie);
  const cookieHeader = setCookie.split(';')[0];

  // Verify wrong username is rejected on login
  res = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'wronguser', password: 'admin-password-1' })
  });
  assert.equal(res.status, 401);

  // Verify correct username + password succeeds
  res = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'billal678', password: 'admin-password-1' })
  });
  assert.equal(res.status, 200);

  // 4. Add mail.tm account via login
  res = await fetch(`${baseUrl}/api/admin/accounts/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader
    },
    body: JSON.stringify({ address: 'owner@mail.tm', password: 'secret-pass' })
  });
  assert.equal(res.status, 201);
  data = await res.json();
  const accountId = data.account.id;
  assert.equal(data.account.address, 'owner@mail.tm');
  assert.equal(data.account.hasPassword, true);

  // Verify stored password in store.json is encrypted
  const rawStore = fs.readFileSync(path.join(tmpDir, 'store.json'), 'utf8');
  assert.equal(rawStore.includes('secret-pass'), false);
  assert.equal(rawStore.includes('initial-jwt-token'), false);

  // 5. Generate share token with maxViews = 1
  res = await fetch(`${baseUrl}/api/admin/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader
    },
    body: JSON.stringify({
      accountId,
      label: 'One-Time Share',
      expiresInHours: 24,
      maxViews: 1
    })
  });
  assert.equal(res.status, 201);
  const tokenRes = await res.json();
  const shareToken = tokenRes.token.token;
  const tokenId = tokenRes.token.id;
  assert.ok(shareToken.startsWith('mtm_'));

  // 6. Simulate mail.tm JWT expiry -> should auto-refresh using stored password!
  jwtExpirySimulated = true;
  res = await fetch(`${baseUrl}/api/share/mailbox`, {
    headers: { 'X-Share-Token': shareToken }
  });
  assert.equal(res.status, 200);
  const mailboxData = await res.json();
  assert.equal(mailboxData.mailbox.address, 'owner@mail.tm');
  assert.equal(mailboxData.messages.length, 1);

  // 7. Read full message + OTP codes
  res = await fetch(`${baseUrl}/api/share/messages/msg-1`, {
    headers: { 'X-Share-Token': shareToken }
  });
  assert.equal(res.status, 200);
  const msgData = await res.json();
  assert.deepEqual(msgData.otpCodes, ['482910']);

  // 8. Second open hits maxViews = 1
  res = await fetch(`${baseUrl}/api/share/mailbox`, {
    headers: { 'X-Share-Token': shareToken }
  });
  assert.equal(res.status, 403);

  // 9. Create unlimited share token and test revoke/restore
  res = await fetch(`${baseUrl}/api/admin/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader
    },
    body: JSON.stringify({ accountId, label: 'Permanent Share' })
  });
  const token2 = (await res.json()).token;

  res = await fetch(`${baseUrl}/api/admin/tokens/${token2.id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader
    },
    body: JSON.stringify({ active: false })
  });
  assert.equal(res.status, 200);

  res = await fetch(`${baseUrl}/api/share/mailbox`, {
    headers: { 'X-Share-Token': token2.token }
  });
  assert.equal(res.status, 403);

  // 10. Delete account cascades tokens
  res = await fetch(`${baseUrl}/api/admin/accounts/${accountId}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader }
  });
  assert.equal(res.status, 200);
  assert.equal(store.read().accounts.length, 0);
  assert.equal(store.read().tokens.length, 0);
  assert.ok(tokenId);
});

test('env-managed adminUsername and adminPassword enforce both fields', async () => {
  const envStore = new JsonStore(path.join(tmpDir, 'env-store.json'));
  const envApp = createApp({
    store: envStore,
    secretKey,
    adminUsername: 'billal678',
    adminPassword: 'billal678',
    mailtm: mockMailTm
  });

  const envServer = await new Promise((resolve) => {
    const s = envApp.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = envServer.address().port;
    const url = `http://127.0.0.1:${port}`;

    let res = await fetch(`${url}/api/admin/status`);
    let status = await res.json();
    assert.equal(status.configured, true);
    assert.equal(status.envManaged, true);

    res = await fetch(`${url}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'other', password: 'billal678' })
    });
    assert.equal(res.status, 401);

    res = await fetch(`${url}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'billal678', password: 'billal678' })
    });
    assert.equal(res.status, 200);
  } finally {
    await new Promise((resolve) => envServer.close(resolve));
  }
});
