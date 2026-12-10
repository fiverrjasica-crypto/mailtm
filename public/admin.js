(function () {
  const {
    showToast,
    copyText,
    escapeHtml,
    formatDate,
    apiJson,
    renderMessageList,
    renderMessageViewer
  } = window.MtmUI;

  let isSetupMode = false;
  let accounts = [];
  let tokens = [];
  let previewAccountId = null;
  let previewSelectedMsgId = null;

  const authScreen = document.getElementById('auth-screen');
  const dashboardScreen = document.getElementById('dashboard-screen');
  const logoutBtn = document.getElementById('logout-btn');
  const authTitle = document.getElementById('auth-title');
  const authSubtitle = document.getElementById('auth-subtitle');
  const authError = document.getElementById('auth-error');
  const confirmWrap = document.getElementById('confirm-wrap');
  const authForm = document.getElementById('auth-form');
  const accountAlert = document.getElementById('account-alert');

  function showAccountAlert(msg, type = 'error') {
    accountAlert.textContent = msg;
    accountAlert.className = `alert alert-${type}`;
    accountAlert.classList.remove('hidden');
  }

  function clearAccountAlert() {
    accountAlert.classList.add('hidden');
  }

  async function checkStatus() {
    const status = await apiJson('/api/admin/status');
    if (status.authenticated) {
      authScreen.classList.add('hidden');
      dashboardScreen.classList.remove('hidden');
      logoutBtn.classList.remove('hidden');
      await loadDashboardData();
      return;
    }

    dashboardScreen.classList.add('hidden');
    logoutBtn.classList.add('hidden');
    authScreen.classList.remove('hidden');
    isSetupMode = !status.configured;

    if (isSetupMode) {
      authTitle.textContent = 'First-Time Setup';
      authSubtitle.textContent = 'Create an admin username and password to protect your mail.tm accounts and share tokens.';
      confirmWrap.classList.remove('hidden');
      document.getElementById('admin-password-confirm').required = true;
      document.getElementById('auth-submit').textContent = 'Set Admin Credentials';
    } else {
      authTitle.textContent = 'Admin Sign In';
      authSubtitle.textContent = 'Enter your admin username and password to manage mail.tm accounts and generate share tokens.';
      confirmWrap.classList.add('hidden');
      document.getElementById('admin-password-confirm').required = false;
      document.getElementById('auth-submit').textContent = 'Sign In';
    }
  }

  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    authError.classList.add('hidden');
    const username = document.getElementById('admin-username').value.trim();
    const password = document.getElementById('admin-password').value;

    try {
      if (isSetupMode) {
        const confirm = document.getElementById('admin-password-confirm').value;
        if (password !== confirm) {
          throw new Error('Passwords do not match');
        }
        await apiJson('/api/admin/setup', {
          method: 'POST',
          body: JSON.stringify({ username, password })
        });
      } else {
        await apiJson('/api/admin/login', {
          method: 'POST',
          body: JSON.stringify({ username, password })
        });
      }
      authForm.reset();
      await checkStatus();
    } catch (err) {
      authError.textContent = err.message;
      authError.classList.remove('hidden');
    }
  });

  logoutBtn.addEventListener('click', async () => {
    await apiJson('/api/admin/logout', { method: 'POST' });
    await checkStatus();
  });

  // Tabs for Add Account
  const tabForms = {
    login: document.getElementById('form-login-account'),
    create: document.getElementById('form-create-account'),
    jwt: document.getElementById('form-jwt-account')
  };

  let activeAccountTab = 'login';

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      clearAccountAlert();
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const target = btn.dataset.tab;
      activeAccountTab = target;
      for (const [k, form] of Object.entries(tabForms)) {
        form.classList.toggle('hidden', k !== target);
      }
      if (target === 'create') {
        loadDomains();
      }
    });
  });

  async function loadDomains() {
    const select = document.getElementById('create-domain');
    if (select.options.length > 0) return;
    try {
      const { domains } = await apiJson('/api/admin/domains');
      select.innerHTML = '';
      for (const d of domains) {
        const opt = document.createElement('option');
        opt.value = d.domain;
        opt.textContent = '@' + d.domain;
        select.appendChild(opt);
      }
    } catch (err) {
      if (activeAccountTab === 'create') {
        showAccountAlert('Could not load mail.tm domains: ' + err.message);
      }
    }
  }

  function randomString(len) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    for (let i = 0; i < len; i++) {
      out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
  }

  document.getElementById('random-user-btn').addEventListener('click', () => {
    document.getElementById('create-user').value = 'box_' + randomString(8);
  });

  document.getElementById('random-pass-btn').addEventListener('click', () => {
    document.getElementById('create-password').value = randomString(12);
  });

  tabForms.login.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAccountAlert();
    const address = document.getElementById('login-address').value.trim();
    const password = document.getElementById('login-password').value;
    try {
      const { account } = await apiJson('/api/admin/accounts/login', {
        method: 'POST',
        body: JSON.stringify({ address, password })
      });
      tabForms.login.reset();
      showAccountAlert(`Connected ${account.address}`, 'success');
      await loadDashboardData();
    } catch (err) {
      showAccountAlert(err.message);
    }
  });

  tabForms.create.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAccountAlert();
    const user = document.getElementById('create-user').value.trim();
    const domain = document.getElementById('create-domain').value;
    const password = document.getElementById('create-password').value;
    if (!domain) {
      showAccountAlert('No mail.tm domain selected');
      return;
    }
    try {
      const { account } = await apiJson('/api/admin/accounts/create', {
        method: 'POST',
        body: JSON.stringify({ address: `${user}@${domain}`, password })
      });
      tabForms.create.reset();
      showAccountAlert(`Created & connected ${account.address}`, 'success');
      await loadDashboardData();
    } catch (err) {
      showAccountAlert(err.message);
    }
  });

  tabForms.jwt.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAccountAlert();
    const token = document.getElementById('jwt-input').value.trim();
    try {
      const { account } = await apiJson('/api/admin/accounts/token', {
        method: 'POST',
        body: JSON.stringify({ token })
      });
      tabForms.jwt.reset();
      showAccountAlert(`Connected ${account.address}`, 'success');
      await loadDashboardData();
    } catch (err) {
      showAccountAlert(err.message);
    }
  });

  async function loadDashboardData() {
    const [accRes, tokRes] = await Promise.all([
      apiJson('/api/admin/accounts'),
      apiJson('/api/admin/tokens')
    ]);
    accounts = accRes.accounts || [];
    tokens = tokRes.tokens || [];
    renderAccounts();
    renderTokens();
  }

  function renderAccounts() {
    const host = document.getElementById('accounts-list');
    host.innerHTML = '';
    if (!accounts.length) {
      host.innerHTML =
        '<div class="list-item"><span class="muted">No mail.tm accounts added yet. Add one on the left to generate share tokens.</span></div>';
      return;
    }

    for (const acc of accounts) {
      const el = document.createElement('div');
      el.className = 'list-item';
      el.innerHTML = `
        <div class="item-header">
          <div>
            <div class="mono" style="font-weight:700;">${escapeHtml(acc.address)}</div>
            <div class="muted" style="font-size:0.8rem;">Added ${escapeHtml(formatDate(acc.createdAt))}</div>
          </div>
          <div class="actions-row">
            <span class="badge ${acc.hasPassword ? 'badge-success' : 'badge-warning'}">
              ${acc.hasPassword ? 'Auto-refresh JWT' : 'JWT Only'}
            </span>
            <span class="badge">${acc.activeTokenCount} active share(s)</span>
          </div>
        </div>
        <div class="actions-row">
          <button class="btn btn-sm btn-primary" data-action="share">Generate Share Token</button>
          <button class="btn btn-sm" data-action="preview">Preview Inbox</button>
          <button class="btn btn-sm" data-action="copy">Copy Email</button>
          <button class="btn btn-sm btn-danger" data-action="delete">Remove</button>
        </div>
      `;

      el.querySelector('[data-action="share"]').addEventListener('click', () => openShareModal(acc));
      el.querySelector('[data-action="preview"]').addEventListener('click', () => openPreviewModal(acc));
      el.querySelector('[data-action="copy"]').addEventListener('click', () =>
        copyText(acc.address, 'Email copied')
      );
      el.querySelector('[data-action="delete"]').addEventListener('click', async () => {
        if (!confirm(`Remove ${acc.address} and revoke all its share tokens?`)) return;
        await apiJson(`/api/admin/accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' });
        showToast('Account removed');
        await loadDashboardData();
      });

      host.appendChild(el);
    }
  }

  function renderTokens() {
    const host = document.getElementById('tokens-list');
    host.innerHTML = '';
    if (!tokens.length) {
      host.innerHTML =
        '<div class="list-item"><span class="muted">No share tokens generated yet.</span></div>';
      return;
    }

    for (const tok of tokens) {
      let statusBadge = '<span class="badge badge-success">Active</span>';
      if (!tok.active) {
        statusBadge = '<span class="badge badge-danger">Revoked</span>';
      } else if (tok.isExpired) {
        statusBadge = '<span class="badge badge-warning">Expired</span>';
      } else if (tok.isLimitReached) {
        statusBadge = '<span class="badge badge-warning">View Limit Reached</span>';
      }

      const shareUrl = tok.sharePath ? `${window.location.origin}${tok.sharePath}` : '';
      const viewsLabel = tok.maxViews ? `${tok.viewCount} / ${tok.maxViews} opens` : `${tok.viewCount} opens`;
      const expiryLabel = tok.expiresAt ? `Expires ${formatDate(tok.expiresAt)}` : 'No expiry';

      const el = document.createElement('div');
      el.className = 'list-item';
      el.innerHTML = `
        <div class="item-header">
          <div>
            <strong>${escapeHtml(tok.label || 'Untitled Share')}</strong>
            <span class="muted"> &middot; </span>
            <span class="mono muted">${escapeHtml(tok.address)}</span>
          </div>
          <div class="actions-row">
            ${statusBadge}
            <span class="badge">${escapeHtml(viewsLabel)}</span>
            <span class="badge">${escapeHtml(expiryLabel)}</span>
          </div>
        </div>
        <div class="mono muted">${escapeHtml(tok.tokenPreview)}</div>
        <div class="actions-row">
          ${shareUrl ? '<button class="btn btn-sm btn-primary" data-action="copy-url">Copy Share Link</button>' : ''}
          ${tok.token ? '<button class="btn btn-sm" data-action="copy-tok">Copy Token</button>' : ''}
          ${shareUrl ? `<a class="btn btn-sm" href="${escapeHtml(tok.sharePath)}" target="_blank" rel="noopener">Open</a>` : ''}
          <button class="btn btn-sm" data-action="toggle">${tok.active ? 'Revoke' : 'Restore'}</button>
          <button class="btn btn-sm btn-danger" data-action="delete">Delete</button>
        </div>
      `;

      if (shareUrl) {
        el.querySelector('[data-action="copy-url"]').addEventListener('click', () =>
          copyText(shareUrl, 'Share link copied')
        );
      }
      if (tok.token) {
        el.querySelector('[data-action="copy-tok"]').addEventListener('click', () =>
          copyText(tok.token, 'Token copied')
        );
      }
      el.querySelector('[data-action="toggle"]').addEventListener('click', async () => {
        await apiJson(`/api/admin/tokens/${encodeURIComponent(tok.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ active: !tok.active })
        });
        showToast(tok.active ? 'Token revoked' : 'Token restored');
        await loadDashboardData();
      });
      el.querySelector('[data-action="delete"]').addEventListener('click', async () => {
        if (!confirm('Permanently delete this share token?')) return;
        await apiJson(`/api/admin/tokens/${encodeURIComponent(tok.id)}`, { method: 'DELETE' });
        showToast('Token deleted');
        await loadDashboardData();
      });

      host.appendChild(el);
    }
  }

  // Share Token Modal
  const shareModal = document.getElementById('share-modal');
  const shareResult = document.getElementById('share-result');
  const shareForm = document.getElementById('share-token-form');

  function openShareModal(account) {
    document.getElementById('share-account-id').value = account.id;
    document.getElementById('share-modal-address').textContent = `Mailbox: ${account.address}`;
    shareForm.reset();
    document.getElementById('share-expiry').value = '24';
    shareResult.classList.add('hidden');
    shareModal.classList.remove('hidden');
  }

  document.getElementById('close-share-modal').addEventListener('click', () => {
    shareModal.classList.add('hidden');
  });

  shareForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const accountId = document.getElementById('share-account-id').value;
    const label = document.getElementById('share-label').value.trim();
    const expiresInHours = document.getElementById('share-expiry').value;
    const maxViews = document.getElementById('share-max-views').value;

    try {
      const { token } = await apiJson('/api/admin/tokens', {
        method: 'POST',
        body: JSON.stringify({
          accountId,
          label,
          expiresInHours: expiresInHours || null,
          maxViews: maxViews ? Number(maxViews) : null
        })
      });
      const fullUrl = `${window.location.origin}${token.sharePath}`;
      document.getElementById('generated-link').value = fullUrl;
      document.getElementById('generated-token').value = token.token;
      shareResult.classList.remove('hidden');
      await loadDashboardData();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('copy-generated-link').addEventListener('click', () => {
    copyText(document.getElementById('generated-link').value, 'Share link copied');
  });
  document.getElementById('copy-generated-token').addEventListener('click', () => {
    copyText(document.getElementById('generated-token').value, 'Token copied');
  });

  // Preview Inbox Modal
  const previewModal = document.getElementById('preview-modal');
  const previewMsgList = document.getElementById('preview-msg-list');
  const previewViewer = document.getElementById('preview-viewer');

  async function openPreviewModal(account) {
    previewAccountId = account.id;
    previewSelectedMsgId = null;
    document.getElementById('preview-address').textContent = account.address;
    previewViewer.innerHTML = '<p class="muted" style="margin:auto;">Select a message to read.</p>';
    previewModal.classList.remove('hidden');
    await loadPreviewMessages();
  }

  async function loadPreviewMessages() {
    if (!previewAccountId) return;
    try {
      const { messages } = await apiJson(
        `/api/admin/accounts/${encodeURIComponent(previewAccountId)}/messages`
      );
      const handleSelect = async (msgId) => {
        previewSelectedMsgId = msgId;
        renderMessageList(previewMsgList, messages, previewSelectedMsgId, handleSelect);
        await loadPreviewMessageDetail(msgId);
      };
      renderMessageList(previewMsgList, messages, previewSelectedMsgId, handleSelect);
    } catch (err) {
      previewMsgList.innerHTML = `<div class="alert alert-error">${escapeHtml(err.message)}</div>`;
    }
  }

  async function loadPreviewMessageDetail(msgId) {
    previewViewer.innerHTML = '<p class="muted" style="margin:auto;">Loading message...</p>';
    try {
      const { message, otpCodes } = await apiJson(
        `/api/admin/accounts/${encodeURIComponent(previewAccountId)}/messages/${encodeURIComponent(msgId)}`
      );
      renderMessageViewer(previewViewer, message, otpCodes, (actionsRow) => {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-sm btn-danger';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', async () => {
          if (!confirm('Delete this email from mail.tm?')) return;
          await apiJson(
            `/api/admin/accounts/${encodeURIComponent(previewAccountId)}/messages/${encodeURIComponent(msgId)}`,
            { method: 'DELETE' }
          );
          previewSelectedMsgId = null;
          previewViewer.innerHTML = '<p class="muted" style="margin:auto;">Message deleted.</p>';
          await loadPreviewMessages();
        });
        actionsRow.appendChild(delBtn);
      });
    } catch (err) {
      previewViewer.innerHTML = `<div class="alert alert-error">${escapeHtml(err.message)}</div>`;
    }
  }

  document.getElementById('preview-refresh-btn').addEventListener('click', loadPreviewMessages);
  document.getElementById('close-preview-modal').addEventListener('click', () => {
    previewModal.classList.add('hidden');
    previewAccountId = null;
  });
  document.getElementById('refresh-all-btn').addEventListener('click', loadDashboardData);

  checkStatus().catch((err) => {
    authError.textContent = err.message;
    authError.classList.remove('hidden');
  });
})();
