(function () {
  const {
    copyText,
    escapeHtml,
    formatDate,
    renderMessageList,
    renderMessageViewer
  } = window.MtmUI;

  const pathMatch = window.location.pathname.match(/^\/s\/([^/]+)/);
  const rawToken = pathMatch
    ? decodeURIComponent(pathMatch[1])
    : new URLSearchParams(window.location.search).get('token') || '';

  let selectedMsgId = null;
  let currentMessages = [];
  let autoRefreshEnabled = true;
  let pollTimer = null;

  const errorState = document.getElementById('error-state');
  const errorMsg = document.getElementById('error-message');
  const inboxShell = document.getElementById('inbox-shell');
  const addressEl = document.getElementById('mailbox-address');
  const labelBadge = document.getElementById('label-badge');
  const copyEmailBtn = document.getElementById('copy-email-btn');
  const autoRefreshBtn = document.getElementById('auto-refresh-btn');
  const refreshBtn = document.getElementById('refresh-btn');
  const msgListEl = document.getElementById('msg-list');
  const viewerPane = document.getElementById('viewer-pane');

  async function shareApi(path) {
    const res = await fetch(path, {
      headers: {
        'X-Share-Token': rawToken
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Error (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function showFatalError(message) {
    stopAutoRefresh();
    inboxShell.classList.add('hidden');
    copyEmailBtn.classList.add('hidden');
    autoRefreshBtn.classList.add('hidden');
    refreshBtn.classList.add('hidden');
    errorMsg.textContent = message;
    errorState.classList.remove('hidden');
  }

  function updateMailboxHeader(mailbox, total) {
    addressEl.textContent = mailbox.address;
    if (mailbox.label) {
      labelBadge.textContent = mailbox.label;
      labelBadge.classList.remove('hidden');
    }
    document.getElementById('msg-count-badge').textContent = `${total} message(s)`;
    document.getElementById('expiry-badge').textContent = mailbox.expiresAt
      ? `Expires ${formatDate(mailbox.expiresAt)}`
      : 'No expiry';
    document.getElementById('views-badge').textContent = mailbox.maxViews
      ? `Opens: ${mailbox.viewCount} / ${mailbox.maxViews}`
      : `Opens: ${mailbox.viewCount}`;
    document.getElementById('last-updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  }

  async function openMessage(msgId, scrollToViewer = false) {
    selectedMsgId = msgId;
    renderMessageList(msgListEl, currentMessages, selectedMsgId, (id) => openMessage(id, true));
    viewerPane.innerHTML = '<p class="muted" style="margin:auto;">Loading email...</p>';
    try {
      const { message, otpCodes } = await shareApi(
        `/api/share/messages/${encodeURIComponent(msgId)}`
      );
      renderMessageViewer(viewerPane, message, otpCodes);
      if (scrollToViewer && window.matchMedia('(max-width: 900px)').matches) {
        viewerPane.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (err) {
      if (err.status === 401 || err.status === 403 || err.status === 404) {
        showFatalError(err.message);
      } else {
        viewerPane.innerHTML = `<div class="alert alert-error">${escapeHtml(err.message)}</div>`;
      }
    }
  }

  async function refreshMessages() {
    try {
      const data = await shareApi('/api/share/messages');
      currentMessages = data.messages || [];
      updateMailboxHeader(data.mailbox, data.total ?? currentMessages.length);
      renderMessageList(msgListEl, currentMessages, selectedMsgId, (id) => openMessage(id, true));
    } catch (err) {
      if (err.status === 401 || err.status === 403 || err.status === 404) {
        showFatalError(err.message);
      }
    }
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    if (!autoRefreshEnabled) return;
    pollTimer = setInterval(refreshMessages, 10000);
  }

  function stopAutoRefresh() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  autoRefreshBtn.addEventListener('click', () => {
    autoRefreshEnabled = !autoRefreshEnabled;
    autoRefreshBtn.textContent = autoRefreshEnabled ? 'Auto: ON (10s)' : 'Auto: OFF';
    autoRefreshBtn.className = autoRefreshEnabled
      ? 'btn btn-sm btn-success'
      : 'btn btn-sm';
    if (autoRefreshEnabled) {
      startAutoRefresh();
    } else {
      stopAutoRefresh();
    }
  });

  refreshBtn.addEventListener('click', refreshMessages);
  copyEmailBtn.addEventListener('click', () => copyText(addressEl.textContent, 'Email copied'));

  async function init() {
    if (!rawToken) {
      showFatalError('Missing share access token.');
      return;
    }
    try {
      const data = await shareApi('/api/share/mailbox');
      currentMessages = data.messages || [];
      updateMailboxHeader(data.mailbox, data.total ?? currentMessages.length);

      inboxShell.classList.remove('hidden');
      copyEmailBtn.classList.remove('hidden');
      autoRefreshBtn.classList.remove('hidden');
      refreshBtn.classList.remove('hidden');

      renderMessageList(msgListEl, currentMessages, selectedMsgId, (id) => openMessage(id, true));
      if (currentMessages.length > 0) {
        await openMessage(currentMessages[0].id);
      }
      startAutoRefresh();
    } catch (err) {
      showFatalError(err.message);
    }
  }

  init();
})();
