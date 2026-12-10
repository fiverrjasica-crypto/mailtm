import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  decryptText,
  encryptText,
  generateShareToken,
  hashPassword,
  maskToken,
  sha256,
  signSession,
  verifyPassword,
  verifySession
} from './crypto.js';
import * as defaultMailTm from './mailtm.js';
import { extractOtpCodes } from './otp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const SESSION_COOKIE = 'mtm_admin_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LIST_CACHE_TTL_MS = 3000;

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function isSecureRequest(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function setSessionCookie(req, res, sessionValue) {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(sessionValue)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isSecureRequest(req)) {
    attrs.push('Secure');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req, res) {
  const attrs = [
    `${SESSION_COOKIE}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0'
  ];
  if (isSecureRequest(req)) {
    attrs.push('Secure');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function sanitizeAccount(account, tokens) {
  const tokenCount = tokens.filter((t) => t.accountId === account.id && t.active).length;
  return {
    id: account.id,
    mailtmId: account.mailtmId,
    address: account.address,
    hasPassword: Boolean(account.passwordEnc),
    createdAt: account.createdAt,
    lastSyncedAt: account.lastSyncedAt,
    activeTokenCount: tokenCount
  };
}

function sanitizeTokenRecord(record, account, secretKey) {
  let fullToken = null;
  try {
    fullToken = decryptText(record.tokenEnc, secretKey);
  } catch {
    fullToken = null;
  }
  const now = Date.now();
  const isExpired = Boolean(record.expiresAt && now > Date.parse(record.expiresAt));
  const isLimitReached =
    record.maxViews !== null &&
    record.maxViews !== undefined &&
    record.viewCount >= record.maxViews;

  return {
    id: record.id,
    accountId: record.accountId,
    address: account ? account.address : '(deleted account)',
    label: record.label || '',
    tokenPreview: record.tokenPreview,
    token: fullToken,
    sharePath: fullToken ? `/s/${fullToken}` : null,
    active: Boolean(record.active),
    isExpired,
    isLimitReached,
    expiresAt: record.expiresAt || null,
    maxViews: record.maxViews ?? null,
    viewCount: record.viewCount || 0,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt || null
  };
}

export function createApp({
  store,
  secretKey,
  adminUsername = process.env.ADMIN_USERNAME || '',
  adminPassword = process.env.ADMIN_PASSWORD || '',
  mailtm = defaultMailTm
}) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  const envUsername = adminUsername.trim();
  const envUsernameDigest = envUsername
    ? crypto.createHash('sha256').update(envUsername, 'utf8').digest()
    : null;
  const envPassword = adminPassword.trim();
  const envPasswordDigest = envPassword
    ? crypto.createHash('sha256').update(envPassword, 'utf8').digest()
    : null;

  const listCache = new Map();
  const refreshInFlight = new Map();
  const loginAttempts = new Map();

  function checkRateLimit(ip) {
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const entry = loginAttempts.get(ip);
    if (!entry || now - entry.firstAt > windowMs) {
      return { blocked: false };
    }
    if (entry.count >= 10) {
      return { blocked: true, retryAfterSec: Math.ceil((windowMs - (now - entry.firstAt)) / 1000) };
    }
    return { blocked: false };
  }

  function recordFailedLogin(ip) {
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const entry = loginAttempts.get(ip);
    if (!entry || now - entry.firstAt > windowMs) {
      loginAttempts.set(ip, { count: 1, firstAt: now });
    } else {
      entry.count += 1;
    }
  }

  function clearFailedLogin(ip) {
    loginAttempts.delete(ip);
  }

  function isAdminConfigured() {
    return Boolean(envPasswordDigest || store.read().adminPasswordHash);
  }

  function isAuthenticatedAdmin(req) {
    if (!isAdminConfigured()) return false;
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[SESSION_COOKIE];
    const payload = verifySession(raw, secretKey);
    return Boolean(payload && payload.role === 'admin');
  }

  function requireAdmin(req, res, next) {
    if (!isAdminConfigured()) {
      return res.status(401).json({ error: 'Admin password is not configured yet', setupRequired: true });
    }
    if (!isAuthenticatedAdmin(req)) {
      return res.status(401).json({ error: 'Admin authentication required' });
    }
    next();
  }

  async function refreshAccountJwt(accountId) {
    if (refreshInFlight.has(accountId)) {
      return refreshInFlight.get(accountId);
    }

    const promise = (async () => {
      const account = store.read().accounts.find((a) => a.id === accountId);
      if (!account) {
        throw Object.assign(new Error('Account not found'), { status: 404 });
      }
      if (!account.passwordEnc) {
        throw Object.assign(
          new Error('Mail.tm session expired and no password is stored to refresh it'),
          { status: 401 }
        );
      }
      const password = decryptText(account.passwordEnc, secretKey);
      const { token } = await mailtm.login(account.address, password);
      const newJwtEnc = encryptText(token, secretKey);
      await store.mutate((data) => {
        const target = data.accounts.find((a) => a.id === accountId);
        if (target) {
          target.jwtEnc = newJwtEnc;
          target.lastSyncedAt = new Date().toISOString();
        }
      });
      return token;
    })().finally(() => {
      refreshInFlight.delete(accountId);
    });

    refreshInFlight.set(accountId, promise);
    return promise;
  }

  async function withAccountMailTm(accountId, fn) {
    const account = store.read().accounts.find((a) => a.id === accountId);
    if (!account) {
      throw Object.assign(new Error('Mailbox account not found'), { status: 404 });
    }
    const jwt = decryptText(account.jwtEnc, secretKey);
    try {
      return await fn(jwt, account);
    } catch (err) {
      if (err?.status === 401 && account.passwordEnc) {
        const newJwt = await refreshAccountJwt(accountId);
        return await fn(newJwt, account);
      }
      throw err;
    }
  }

  async function upsertAccount({ mailtmId, address, password, jwt }) {
    const normalized = address.trim().toLowerCase();
    const passwordEnc = password ? encryptText(password, secretKey) : null;
    const jwtEnc = encryptText(jwt, secretKey);
    const now = new Date().toISOString();

    return store.mutate((data) => {
      let existing = data.accounts.find(
        (a) =>
          (mailtmId && a.mailtmId === mailtmId) ||
          a.address.toLowerCase() === normalized
      );
      if (existing) {
        existing.mailtmId = mailtmId || existing.mailtmId;
        existing.address = address.trim();
        if (passwordEnc !== null) {
          existing.passwordEnc = passwordEnc;
        }
        existing.jwtEnc = jwtEnc;
        existing.lastSyncedAt = now;
        return existing;
      }

      const created = {
        id: crypto.randomUUID(),
        mailtmId: mailtmId || null,
        address: address.trim(),
        passwordEnc,
        jwtEnc,
        createdAt: now,
        lastSyncedAt: now
      };
      data.accounts.push(created);
      return created;
    });
  }

  async function fetchCachedMessages(accountId, page = 1) {
    const cacheKey = `${accountId}:${page}`;
    const cached = listCache.get(cacheKey);
    if (cached && Date.now() - cached.at < LIST_CACHE_TTL_MS) {
      return cached.value;
    }
    const value = await withAccountMailTm(accountId, (jwt) => mailtm.listMessages(jwt, page));
    listCache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  function invalidateAccountCache(accountId) {
    for (const key of listCache.keys()) {
      if (key.startsWith(`${accountId}:`)) {
        listCache.delete(key);
      }
    }
  }

  async function resolveShareAccess(rawToken, { countView = false } = {}) {
    if (!rawToken || typeof rawToken !== 'string') {
      return { errorStatus: 401, errorMessage: 'Share access token is required' };
    }
    const tokenHash = sha256(rawToken.trim());
    const state = store.read();
    const record = state.tokens.find((t) => t.tokenHash === tokenHash);

    if (!record) {
      return { errorStatus: 401, errorMessage: 'Invalid share access token' };
    }
    if (!record.active) {
      return { errorStatus: 403, errorMessage: 'This share token has been revoked by the owner' };
    }
    if (record.expiresAt && Date.now() > Date.parse(record.expiresAt)) {
      return { errorStatus: 403, errorMessage: 'This share token has expired' };
    }
    if (record.maxViews !== null && record.maxViews !== undefined) {
      if (countView ? record.viewCount >= record.maxViews : record.viewCount > record.maxViews) {
        return { errorStatus: 403, errorMessage: 'This share token has reached its maximum views' };
      }
    }

    const account = state.accounts.find((a) => a.id === record.accountId);
    if (!account) {
      return { errorStatus: 404, errorMessage: 'The shared mailbox account no longer exists' };
    }

    const now = new Date().toISOString();
    const updated = await store.mutate((data) => {
      const target = data.tokens.find((t) => t.id === record.id);
      if (!target) return null;
      if (countView) {
        target.viewCount = (target.viewCount || 0) + 1;
      }
      target.lastUsedAt = now;
      return { ...target };
    });

    return { record: updated || record, account };
  }

  // -------------------- Admin Auth Routes --------------------

  app.get('/api/admin/status', (req, res) => {
    res.json({
      configured: isAdminConfigured(),
      authenticated: isAuthenticatedAdmin(req),
      envManaged: Boolean(envPasswordDigest)
    });
  });

  app.post('/api/admin/setup', async (req, res) => {
    if (isAdminConfigured()) {
      return res.status(409).json({ error: 'Admin credentials are already configured' });
    }
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (username.length < 3) {
      return res.status(400).json({ error: 'Admin username must be at least 3 characters' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Admin password must be at least 6 characters' });
    }
    const hash = hashPassword(password);
    await store.mutate((data) => {
      data.adminUsername = username;
      data.adminPasswordHash = hash;
    });
    const session = signSession({ role: 'admin', exp: Date.now() + SESSION_TTL_MS }, secretKey);
    setSessionCookie(req, res, session);
    res.status(201).json({ ok: true });
  });

  app.post('/api/admin/login', (req, res) => {
    if (!isAdminConfigured()) {
      return res.status(400).json({ error: 'Admin credentials are not configured yet' });
    }
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const limit = checkRateLimit(ip);
    if (limit.blocked) {
      return res
        .status(429)
        .json({ error: `Too many login attempts. Try again in ${limit.retryAfterSec}s.` });
    }

    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');

    let usernameValid = true;
    const expectedUsername = envPasswordDigest
      ? envUsername
      : (store.read().adminUsername || '');
    if (expectedUsername) {
      const expectedDigest = envUsernameDigest
        ? envUsernameDigest
        : crypto.createHash('sha256').update(expectedUsername, 'utf8').digest();
      const candidateUserDigest = crypto.createHash('sha256').update(username, 'utf8').digest();
      usernameValid = crypto.timingSafeEqual(candidateUserDigest, expectedDigest);
    }

    let passwordValid = false;
    if (envPasswordDigest) {
      const candidate = crypto.createHash('sha256').update(password, 'utf8').digest();
      passwordValid = crypto.timingSafeEqual(candidate, envPasswordDigest);
    } else {
      passwordValid = verifyPassword(password, store.read().adminPasswordHash);
    }

    if (!usernameValid || !passwordValid) {
      recordFailedLogin(ip);
      return res.status(401).json({ error: 'Invalid admin username or password' });
    }

    clearFailedLogin(ip);
    const session = signSession({ role: 'admin', exp: Date.now() + SESSION_TTL_MS }, secretKey);
    setSessionCookie(req, res, session);
    res.json({ ok: true });
  });

  app.post('/api/admin/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // -------------------- Admin Mail.tm Accounts --------------------

  app.get('/api/admin/domains', requireAdmin, async (req, res, next) => {
    try {
      const domains = await mailtm.getDomains();
      res.json({ domains });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/admin/accounts', requireAdmin, (req, res) => {
    const state = store.read();
    res.json({
      accounts: state.accounts.map((a) => sanitizeAccount(a, state.tokens))
    });
  });

  app.post('/api/admin/accounts/login', requireAdmin, async (req, res, next) => {
    try {
      const address = String(req.body?.address || '').trim();
      const password = String(req.body?.password || '');
      if (!address || !password) {
        return res.status(400).json({ error: 'Email address and password are required' });
      }
      const { id, token } = await mailtm.login(address, password);
      const me = await mailtm.getMe(token);
      const saved = await upsertAccount({
        mailtmId: me.id || id,
        address: me.address || address,
        password,
        jwt: token
      });
      res.status(201).json({
        account: sanitizeAccount(saved, store.read().tokens)
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/accounts/create', requireAdmin, async (req, res, next) => {
    try {
      const address = String(req.body?.address || '').trim();
      const password = String(req.body?.password || '');
      if (!address || !address.includes('@') || password.length < 4) {
        return res
          .status(400)
          .json({ error: 'Valid email address and password (min 4 chars) are required' });
      }
      const { id, token } = await mailtm.createAccount(address, password);
      const me = await mailtm.getMe(token);
      const saved = await upsertAccount({
        mailtmId: me.id || id,
        address: me.address || address,
        password,
        jwt: token
      });
      res.status(201).json({
        account: sanitizeAccount(saved, store.read().tokens)
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/accounts/token', requireAdmin, async (req, res, next) => {
    try {
      const jwt = String(req.body?.token || '').trim();
      if (!jwt) {
        return res.status(400).json({ error: 'mail.tm JWT token is required' });
      }
      const me = await mailtm.getMe(jwt);
      if (!me?.address) {
        return res.status(400).json({ error: 'Could not verify mail.tm account from token' });
      }
      const saved = await upsertAccount({
        mailtmId: me.id,
        address: me.address,
        password: null,
        jwt
      });
      res.status(201).json({
        account: sanitizeAccount(saved, store.read().tokens)
      });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/admin/accounts/:id', requireAdmin, async (req, res) => {
    const accountId = req.params.id;
    const removed = await store.mutate((data) => {
      const idx = data.accounts.findIndex((a) => a.id === accountId);
      if (idx === -1) return false;
      data.accounts.splice(idx, 1);
      data.tokens = data.tokens.filter((t) => t.accountId !== accountId);
      return true;
    });
    if (!removed) {
      return res.status(404).json({ error: 'Account not found' });
    }
    invalidateAccountCache(accountId);
    res.json({ ok: true });
  });

  app.get('/api/admin/accounts/:id/messages', requireAdmin, async (req, res, next) => {
    try {
      const page = Number(req.query.page || 1);
      const result = await fetchCachedMessages(req.params.id, page);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/admin/accounts/:id/messages/:msgId', requireAdmin, async (req, res, next) => {
    try {
      const message = await withAccountMailTm(req.params.id, (jwt) =>
        mailtm.getMessage(jwt, req.params.msgId)
      );
      const otpCodes = extractOtpCodes(message.subject, message.text, message.html);
      res.json({ message, otpCodes });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/admin/accounts/:id/messages/:msgId', requireAdmin, async (req, res, next) => {
    try {
      await withAccountMailTm(req.params.id, (jwt) =>
        mailtm.deleteMessage(jwt, req.params.msgId)
      );
      invalidateAccountCache(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // -------------------- Admin Share Tokens --------------------

  app.get('/api/admin/tokens', requireAdmin, (req, res) => {
    const state = store.read();
    const accountMap = new Map(state.accounts.map((a) => [a.id, a]));
    const tokens = state.tokens
      .slice()
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((t) => sanitizeTokenRecord(t, accountMap.get(t.accountId), secretKey));
    res.json({ tokens });
  });

  app.post('/api/admin/tokens', requireAdmin, async (req, res) => {
    const accountId = String(req.body?.accountId || '');
    const label = String(req.body?.label || '').trim().slice(0, 80);
    const expiresInHoursRaw = req.body?.expiresInHours;
    const maxViewsRaw = req.body?.maxViews;

    const account = store.read().accounts.find((a) => a.id === accountId);
    if (!account) {
      return res.status(404).json({ error: 'Selected mailbox account does not exist' });
    }

    let expiresAt = null;
    if (expiresInHoursRaw !== null && expiresInHoursRaw !== undefined && expiresInHoursRaw !== '') {
      const hours = Number(expiresInHoursRaw);
      if (!Number.isFinite(hours) || hours <= 0) {
        return res.status(400).json({ error: 'expiresInHours must be a positive number' });
      }
      expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    }

    let maxViews = null;
    if (maxViewsRaw !== null && maxViewsRaw !== undefined && maxViewsRaw !== '') {
      const views = Number(maxViewsRaw);
      if (!Number.isInteger(views) || views <= 0) {
        return res.status(400).json({ error: 'maxViews must be a positive integer' });
      }
      maxViews = views;
    }

    const rawToken = generateShareToken();
    const record = {
      id: crypto.randomUUID(),
      accountId,
      label,
      tokenHash: sha256(rawToken),
      tokenEnc: encryptText(rawToken, secretKey),
      tokenPreview: maskToken(rawToken),
      active: true,
      expiresAt,
      maxViews,
      viewCount: 0,
      createdAt: new Date().toISOString(),
      lastUsedAt: null
    };

    await store.mutate((data) => {
      data.tokens.push(record);
    });

    res.status(201).json({
      token: sanitizeTokenRecord(record, account, secretKey)
    });
  });

  app.patch('/api/admin/tokens/:id', requireAdmin, async (req, res) => {
    const tokenId = req.params.id;
    const hasActive = typeof req.body?.active === 'boolean';
    const hasLabel = typeof req.body?.label === 'string';

    const updated = await store.mutate((data) => {
      const target = data.tokens.find((t) => t.id === tokenId);
      if (!target) return null;
      if (hasActive) target.active = req.body.active;
      if (hasLabel) target.label = req.body.label.trim().slice(0, 80);
      return target;
    });

    if (!updated) {
      return res.status(404).json({ error: 'Share token not found' });
    }
    const account = store.read().accounts.find((a) => a.id === updated.accountId);
    res.json({ token: sanitizeTokenRecord(updated, account, secretKey) });
  });

  app.delete('/api/admin/tokens/:id', requireAdmin, async (req, res) => {
    const removed = await store.mutate((data) => {
      const idx = data.tokens.findIndex((t) => t.id === req.params.id);
      if (idx === -1) return false;
      data.tokens.splice(idx, 1);
      return true;
    });
    if (!removed) {
      return res.status(404).json({ error: 'Share token not found' });
    }
    res.json({ ok: true });
  });

  // -------------------- Public Shared Mailbox Routes --------------------

  function getShareTokenFromReq(req) {
    const headerToken = req.headers['x-share-token'];
    if (typeof headerToken === 'string' && headerToken.trim()) {
      return headerToken.trim();
    }
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return auth.slice(7).trim();
    }
    return '';
  }

  app.get('/api/share/mailbox', async (req, res, next) => {
    try {
      const access = await resolveShareAccess(getShareTokenFromReq(req), { countView: true });
      if (access.errorStatus) {
        return res.status(access.errorStatus).json({ error: access.errorMessage });
      }
      const { record, account } = access;
      const page = Number(req.query.page || 1);
      const inbox = await fetchCachedMessages(account.id, page);
      res.json({
        mailbox: {
          address: account.address,
          label: record.label || '',
          expiresAt: record.expiresAt,
          maxViews: record.maxViews,
          viewCount: record.viewCount
        },
        ...inbox
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/share/messages', async (req, res, next) => {
    try {
      const access = await resolveShareAccess(getShareTokenFromReq(req), { countView: false });
      if (access.errorStatus) {
        return res.status(access.errorStatus).json({ error: access.errorMessage });
      }
      const { record, account } = access;
      const page = Number(req.query.page || 1);
      const inbox = await fetchCachedMessages(account.id, page);
      res.json({
        mailbox: {
          address: account.address,
          label: record.label || '',
          expiresAt: record.expiresAt,
          maxViews: record.maxViews,
          viewCount: record.viewCount
        },
        ...inbox
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/share/messages/:msgId', async (req, res, next) => {
    try {
      const access = await resolveShareAccess(getShareTokenFromReq(req), { countView: false });
      if (access.errorStatus) {
        return res.status(access.errorStatus).json({ error: access.errorMessage });
      }
      const message = await withAccountMailTm(access.account.id, (jwt) =>
        mailtm.getMessage(jwt, req.params.msgId)
      );
      const otpCodes = extractOtpCodes(message.subject, message.text, message.html);
      res.json({ message, otpCodes });
    } catch (err) {
      next(err);
    }
  });

  // -------------------- Frontend Pages & Health --------------------

  app.get('/healthz', (req, res) => {
    res.json({ ok: true });
  });

  app.use('/assets', express.static(PUBLIC_DIR));

  app.get('/', (req, res) => {
    res.sendFile('index.html', { root: PUBLIC_DIR });
  });

  app.get('/admin', (req, res) => {
    res.sendFile('admin.html', { root: PUBLIC_DIR });
  });

  app.get('/s/:token', (req, res) => {
    res.sendFile('share.html', { root: PUBLIC_DIR });
  });

  // -------------------- Error Handler --------------------

  app.use((err, req, res, next) => {
    const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    const message = err?.message || 'Internal server error';
    if (status >= 500) {
      console.error('[error]', err);
    }
    res.status(status).json({ error: message });
  });

  return app;
}
