const BASE_URL = (process.env.MAILTM_API_URL || 'https://api.mail.tm').replace(/\/+$/, '');

export class MailTmError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.name = 'MailTmError';
    this.status = status;
    this.details = details;
  }
}

async function request(path, { method = 'GET', token = null, body = null } = {}) {
  const headers = {
    Accept: 'application/ld+json, application/json',
    'User-Agent': 'mailtm-share/1.0'
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
  }

  let res;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
  } catch (err) {
    throw new MailTmError(502, `Failed to reach mail.tm API: ${err.message}`);
  }

  if (res.status === 204) {
    return null;
  }

  const contentType = res.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('json')) {
    data = await res.json().catch(() => null);
  } else {
    const text = await res.text().catch(() => '');
    data = text ? { message: text } : null;
  }

  if (!res.ok) {
    const rawMsg =
      data?.['hydra:description'] ||
      data?.detail ||
      data?.message ||
      '';
    const isHtmlBlock = typeof rawMsg === 'string' && /<html|<!doctype/i.test(rawMsg);
    const msg =
      res.status === 403 && (isHtmlBlock || !rawMsg)
        ? 'mail.tm blocked the request from this server IP (HTTP 403). Try running locally with Cloudflare Tunnel or on a VPS.'
        : isHtmlBlock || !rawMsg
          ? `mail.tm API error (${res.status})`
          : rawMsg;
    throw new MailTmError(res.status, msg, data);
  }

  return data;
}

function extractList(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data['hydra:member'])) return data['hydra:member'];
  return [];
}

export async function getDomains() {
  const data = await request('/domains');
  return extractList(data)
    .filter((d) => d && d.isActive !== false)
    .map((d) => ({
      id: d.id,
      domain: d.domain,
      isPrivate: Boolean(d.isPrivate)
    }));
}

export async function login(address, password) {
  const data = await request('/token', {
    method: 'POST',
    body: { address, password }
  });
  if (!data?.token) {
    throw new MailTmError(502, 'mail.tm did not return an authentication token');
  }
  return {
    id: data.id || null,
    token: data.token
  };
}

export async function createAccount(address, password) {
  await request('/accounts', {
    method: 'POST',
    body: { address, password }
  });
  return login(address, password);
}

export async function getMe(token) {
  const data = await request('/me', { token });
  return {
    id: data.id,
    address: data.address,
    quota: data.quota ?? null,
    used: data.used ?? null,
    isDisabled: Boolean(data.isDisabled),
    isDeleted: Boolean(data.isDeleted),
    createdAt: data.createdAt || null
  };
}

export async function listMessages(token, page = 1) {
  const data = await request(`/messages?page=${Number(page) || 1}`, { token });
  const members = extractList(data);
  const total =
    typeof data?.['hydra:totalItems'] === 'number'
      ? data['hydra:totalItems']
      : members.length;

  return {
    total,
    messages: members.map((m) => ({
      id: m.id,
      from: m.from || { name: '', address: '' },
      to: Array.isArray(m.to) ? m.to : [],
      subject: m.subject || '(No Subject)',
      intro: m.intro || '',
      seen: Boolean(m.seen),
      hasAttachments: Boolean(m.hasAttachments),
      size: m.size ?? 0,
      createdAt: m.createdAt || null
    }))
  };
}

export async function getMessage(token, messageId) {
  const m = await request(`/messages/${encodeURIComponent(messageId)}`, { token });
  const htmlParts = Array.isArray(m.html) ? m.html : m.html ? [String(m.html)] : [];
  return {
    id: m.id,
    from: m.from || { name: '', address: '' },
    to: Array.isArray(m.to) ? m.to : [],
    cc: Array.isArray(m.cc) ? m.cc : [],
    subject: m.subject || '(No Subject)',
    intro: m.intro || '',
    text: m.text || '',
    html: htmlParts.join('\n'),
    seen: Boolean(m.seen),
    hasAttachments: Boolean(m.hasAttachments),
    attachments: Array.isArray(m.attachments)
      ? m.attachments.map((a) => ({
          id: a.id,
          filename: a.filename,
          contentType: a.contentType,
          size: a.size
        }))
      : [],
    createdAt: m.createdAt || null
  };
}

export async function deleteMessage(token, messageId) {
  await request(`/messages/${encodeURIComponent(messageId)}`, {
    method: 'DELETE',
    token
  });
}
