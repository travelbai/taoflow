import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { shouldRunFullRefresh } from '../src/index.js';

class MemoryKV {
  values = new Map();
  async get(key, options) {
    const value = this.values.get(key);
    return value == null ? null : options?.type === 'json' ? JSON.parse(value) : value;
  }
  async put(key, value) { this.values.set(key, value); }
}

test('core refresh joins v1 snapshots and preserves the frontend format', async () => {
  const kv = new MemoryKV();
  const originalFetch = globalThis.fetch;
  const responses = {
    '/v1/subnets/metrics': [{ netuid: 1, emission: '100000000' }],
    '/v1/subnets/hyperparameters': [{ netuid: 1, subnet_is_active: true }],
    '/v1/subnets/identities': [{ netuid: 1, subnet_name: 'Example' }],
    '/v1/subnets/pools': [{ netuid: 1, price: '0.5', tao_in_pool: '2000000000000' }],
    '/v1/subnets/pools/aggregate': [{ netuid: 1, price_change_1_day: '2.5' }],
    '/v1/subnets/registrations': [{ netuid: 1, timestamp: new Date().toISOString() }],
    '/v1/subnets/trades': [{ from_name: 'TAO', to_name: 'SN1', tao_value: '1500000000000' }],
    '/v1/price/simple': [{ price: '100' }],
  };
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'api.coingecko.com') throw new Error('CoinGecko should not be required');
    assert.ok(Object.hasOwn(responses, url.pathname), url.pathname);
    return Response.json({ data: responses[url.pathname], pagination: { total_pages: 1 } });
  };
  try {
    const env = { TAOFLOW_KV: kv, TAOSTATS_API_KEY: 'test', REFRESH_TOKEN: 'test' };
    const response = await worker.fetch(new Request('https://worker.test/refresh?token=test&type=core', { method: 'POST' }), env);
    assert.equal(response.status, 200);
    const data = await kv.get('taoflow_data', { type: 'json' });
    assert.equal(data.subnets.length, 1);
    assert.equal(data.subnets[0].name, 'Example');
    assert.equal(data.subnets[0].priceChange, 2.5);
    assert.equal(data.subnets[0].tvlUsd, 200000);
    assert.equal(data.subnets[0].signal, 'in');
    assert.equal(data.subnets[0].isNew, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('full refresh maps registration cost and owner from v1', async () => {
  const kv = new MemoryKV();
  await kv.put('taoflow_data', JSON.stringify({ subnets: [], meta: { updatedAt: '2026-01-01T00:00:00Z' } }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.pathname === '/v1/subnets/registration-cost') {
      return Response.json({ data: { registration_cost: '3000000000' } });
    }
    if (url.pathname === '/v1/subnets/registrations') {
      return Response.json({ data: [{ netuid: 7, owner: 'owner', registration_cost: '2000000000', timestamp: '2026-01-01T00:00:00Z' }] });
    }
    throw new Error('unexpected URL ' + url.pathname);
  };
  try {
    const response = await worker.fetch(new Request('https://worker.test/refresh?token=test&type=full', { method: 'POST' }),
      { TAOFLOW_KV: kv, TAOSTATS_API_KEY: 'test', REFRESH_TOKEN: 'test' });
    assert.equal(response.status, 200);
    const data = await kv.get('taoflow_data', { type: 'json' });
    assert.equal(data.meta.recycleFee, 3);
    assert.equal(data.timeline[0].creator, 'owner');
    assert.equal(data.timeline[0].fee, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('empty upstream snapshots do not replace the last good data', async () => {
  const kv = new MemoryKV();
  const previous = JSON.stringify({ subnets: [{ id: 1 }], meta: { updatedAt: 'old' } });
  await kv.put('taoflow_data', previous);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ data: [], pagination: { total_pages: 1 } });
  try {
    let task;
    await worker.scheduled({ cron: '*/20 * * * *', scheduledTime: Date.parse('2026-12-26T13:20:00Z') },
      { TAOFLOW_KV: kv, TAOSTATS_API_KEY: 'test', STAKING_WARMUP_COOLDOWN_MS: 0 },
      { waitUntil(promise) { task = promise; } });
    await assert.rejects(task, /empty Taostats subnet data/);
    const stored = await kv.get('taoflow_data', { type: 'json' });
    assert.deepEqual(stored.subnets, JSON.parse(previous).subnets);
    assert.equal(stored.meta.updatedAt, 'old');
    assert.equal(stored.meta.refreshStatus.state, 'failed');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('optional metadata failure still updates core prices and retains prior labels', async () => {
  const kv = new MemoryKV();
  await kv.put('taoflow_data', JSON.stringify({
    subnets: [{ id: 1, name: 'Previous name', priceChange: 4, isNew: true }],
    meta: { updatedAt: 'old' },
  }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'api.coingecko.com') return Response.json({ bittensor: { usd: 100 } });
    if (url.pathname === '/v1/subnets/metrics') return Response.json({ data: [{ netuid: 1, emission: '100000000' }] });
    if (url.pathname === '/v1/subnets/hyperparameters') return Response.json({ data: [{ netuid: 1, subnet_is_active: true }] });
    if (url.pathname === '/v1/subnets/pools') return Response.json({ data: [{ netuid: 1, price: '0.75', tao_in_pool: '2000000000000' }] });
    return Response.json({}, { status: 503 });
  };
  try {
    let task;
    await worker.scheduled({ cron: '*/20 * * * *', scheduledTime: Date.parse('2026-12-26T13:20:00Z') }, { TAOFLOW_KV: kv, TAOSTATS_API_KEY: 'test', STAKING_WARMUP_COOLDOWN_MS: 0 },
      { waitUntil(promise) { task = promise; } });
    await task;
    const data = await kv.get('taoflow_data', { type: 'json' });
    assert.equal(data.subnets[0].price, 0.75);
    assert.equal(data.subnets[0].name, 'Previous name');
    assert.equal(data.subnets[0].priceChange, 4);
    assert.equal(data.meta.refreshStatus.state, 'ok');
    assert.equal(data.meta.taoPrice, 100);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('full refresh schedule stays on even UTC hours', () => {
  assert.equal(shouldRunFullRefresh('*/20 * * * *', new Date('2026-12-26T12:00:30Z')), true);
  assert.equal(shouldRunFullRefresh('*/20 * * * *', new Date('2026-12-26T12:20:00Z')), false);
  assert.equal(shouldRunFullRefresh('*/20 * * * *', new Date('2026-12-26T13:00:00Z')), false);
  assert.equal(shouldRunFullRefresh('0 */2 * * *', new Date('2026-12-26T13:00:00Z')), true);
});
