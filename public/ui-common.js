window.MtmUI = (function () {
  let toastTimer = null;

  function showToast(message) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  async function copyText(text, label = 'Copied') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(label);
    }
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString();
  }

  async function apiJson(url, options = {}) {
    const res = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function renderMessageList(container, messages, selectedId, onSelect) {
    container.innerHTML = '';
    if (!messages.length) {
      container.innerHTML =
        '<div class="list-item"><span class="muted">No emails yet. Waiting for incoming messages...</span></div>';
      return;
    }

    for (const msg of messages) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'msg-card' + (msg.id === selectedId ? ' active' : '');
      const sender = msg.from?.name || msg.from?.address || 'Unknown Sender';
      btn.innerHTML = `
        <div class="msg-from">
          <span>${escapeHtml(sender)}</span>
          <span class="muted" style="font-size:0.76rem;">${escapeHtml(formatDate(msg.createdAt))}</span>
        </div>
        <div class="msg-subject">${escapeHtml(msg.subject || '(No Subject)')}</div>
        <div class="msg-intro">${escapeHtml(msg.intro || '')}</div>
      `;
      btn.addEventListener('click', () => onSelect(msg.id));
      container.appendChild(btn);
    }
  }

  function renderMessageViewer(container, message, otpCodes = [], extraActions = null) {
    const fromLabel = message.from?.name
      ? `${message.from.name} <${message.from.address || ''}>`
      : message.from?.address || 'Unknown';
    const toList = (message.to || []).map((t) => t.address || t.name).filter(Boolean).join(', ');
    const hasHtml = Boolean(message.html && message.html.trim());
    let mode = hasHtml ? 'html' : 'text';

    container.innerHTML = '';

    const header = document.createElement('div');
    header.innerHTML = `
      <div class="item-header">
        <h3 style="margin:0;">${escapeHtml(message.subject || '(No Subject)')}</h3>
        <div class="actions-row" id="viewer-header-actions"></div>
      </div>
      <div class="muted" style="margin-top:6px;">
        <div><strong>From:</strong> <span class="mono">${escapeHtml(fromLabel)}</span></div>
        ${toList ? `<div><strong>To:</strong> <span class="mono">${escapeHtml(toList)}</span></div>` : ''}
        <div><strong>Date:</strong> ${escapeHtml(formatDate(message.createdAt))}</div>
      </div>
    `;
    container.appendChild(header);

    const actionsRow = header.querySelector('#viewer-header-actions');
    if (hasHtml) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn btn-sm';
      toggleBtn.textContent = 'Plain Text';
      toggleBtn.addEventListener('click', () => {
        mode = mode === 'html' ? 'text' : 'html';
        toggleBtn.textContent = mode === 'html' ? 'Plain Text' : 'HTML View';
        renderBody();
      });
      actionsRow.appendChild(toggleBtn);
    }
    if (typeof extraActions === 'function') {
      extraActions(actionsRow);
    }

    if (otpCodes && otpCodes.length > 0) {
      const otpBar = document.createElement('div');
      otpBar.className = 'otp-bar';
      otpBar.innerHTML = '<span style="font-size:0.85rem;font-weight:600;">Detected Code:</span>';
      for (const code of otpCodes) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'otp-pill';
        pill.textContent = code;
        pill.title = 'Click to copy code';
        pill.addEventListener('click', () => copyText(code, `Copied code ${code}`));
        otpBar.appendChild(pill);
      }
      container.appendChild(otpBar);
    }

    if (message.attachments && message.attachments.length > 0) {
      const attWrap = document.createElement('div');
      attWrap.className = 'actions-row';
      for (const att of message.attachments) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = `Attachment: ${att.filename} (${Math.ceil((att.size || 0) / 1024)} KB)`;
        attWrap.appendChild(badge);
      }
      container.appendChild(attWrap);
    }

    const bodyHost = document.createElement('div');
    bodyHost.style.display = 'flex';
    bodyHost.style.flex = '1';
    container.appendChild(bodyHost);

    function renderBody() {
      bodyHost.innerHTML = '';
      if (mode === 'html' && hasHtml) {
        const iframe = document.createElement('iframe');
        iframe.className = 'email-frame';
        // Strict sandbox: no scripts, no forms, no same-origin access
        iframe.setAttribute('sandbox', '');
        iframe.srcdoc = message.html;
        bodyHost.appendChild(iframe);
      } else {
        const pre = document.createElement('pre');
        pre.className = 'email-text';
        pre.textContent = message.text || message.intro || '(Empty email body)';
        bodyHost.appendChild(pre);
      }
    }

    renderBody();
  }

  return {
    showToast,
    copyText,
    escapeHtml,
    formatDate,
    apiJson,
    renderMessageList,
    renderMessageViewer
  };
})();
