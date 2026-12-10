import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { RemoteJsonStore } from '../src/store.js';

const originalFetch = globalThis.fetch;

function mockStateServer({ initial = null } = {}) {
  const state = { value: initial };
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', key: init.headers?.['x-state-key'] });
    if ((init.method || 'GET') === 'GET') {
      if (state.value === null) {
        return new Response(JSON.stringify({ detail: 'No state stored yet' }), { status: 404 });
      }
      return new Response(JSON.stringify(state.value), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    state.value = JSON.parse(init.body);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  return { state, calls };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('seeds remote state when the worker has nothing stored', async () => {
  const server = mockStateServer();
  const store = await new RemoteJsonStore({ url: 'https://worker.test/state', key: 'k' }).init();
  assert.deepEqual(store.read(), {
    adminUsername: null,
    adminPasswordHash: null,
    accounts: [],
    tokens: []
  });
  assert.deepEqual(server.state.value, store.read());
  assert.equal(server.calls[0].method, 'GET');
  assert.equal(server.calls[0].key, 'k');
  assert.equal(server.calls[1].method, 'PUT');
});

test('loads existing remote state and persists mutations', async () => {
  const server = mockStateServer({
    initial: {
      adminUsername: 'admin',
      adminPasswordHash: 'hash',
      accounts: [{ id: 'a1', address: 'x@nexvora.uk' }],
      tokens: [],
      ignored: 'dropped'
    }
  });
  const store = await new RemoteJsonStore({ url: 'https://worker.test/state', key: 'k' }).init();
  assert.equal(store.read().adminUsername, 'admin');
  assert.equal(store.read().accounts.length, 1);
  assert.equal('ignored' in store.read(), false);

  const result = await store.mutate((data) => {
    data.tokens.push({ id: 't1' });
    return 'done';
  });

  assert.equal(result, 'done');
  assert.equal(server.state.value.tokens.length, 1);
  assert.equal(server.state.value.adminUsername, 'admin');
});

test('rejects when the state endpoint is unauthorised', async () => {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ detail: 'Forbidden' }), { status: 403 });
  await assert.rejects(
    () => new RemoteJsonStore({ url: 'https://worker.test/state', key: 'wrong' }).init({ attempts: 1 }),
    /state fetch failed \(HTTP 403\)/
  );
});
