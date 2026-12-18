import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { applyTestEnv } from './helpers/testEnv.js';

test('publish shares account pages, respects cooldown and never caches partial results', async t => {
  applyTestEnv();
  let requests = 0;
  let limited = false;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  axios.defaults.adapter = async config => {
    assert.equal(config.url, '/v1/social-accounts');
    requests++;
    if (limited && config.params.offset) {
      const err = new Error('limited');
      err.response = { status: 429, headers: { 'retry-after': new Date(now + 180000).toUTCString() } };
      throw err;
    }
    const offset = config.params.offset;
    const data = Array.from({length: offset ? 1 : 100}, (_, i) => ({id:String(offset + i), platform:'x'}));
    return { status:200, data:{data, meta:{total:101, next:offset ? null : 'next'}}, headers:{}, config };
  };
  const api = await import('../src/services/postforme.js');
  const results = await Promise.all([api.listSocialAccounts(), api.getCachedAccounts(), api.listSocialAccounts()]);
  assert.deepEqual(results.map(r => r.length), [101,101,101]);
  assert.equal(requests, 2);
  await api.listSocialAccounts();
  assert.equal(requests, 2);
  api.invalidateAccountsCache();
  limited = true;
  await assert.rejects(api.listSocialAccounts(), {code:'POSTFORME_ACCOUNTS_LIMIT'});
  await assert.rejects(api.getCachedAccounts(), {code:'POSTFORME_ACCOUNTS_LIMIT'});
  assert.equal(requests, 4);
  now += 181000;
  limited = false;
  assert.equal((await api.listSocialAccounts()).length, 101);
  assert.equal(requests, 6);
});

test('a 429 on batch results stops per-post fallback until Retry-After expires', async t => {
  applyTestEnv();
  let calls = 0;
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  axios.defaults.adapter = async config => {
    calls++;
    assert.equal(config.url, '/v1/social-post-results');
    const err = new Error('HTTP 429');
    err.response = {status:429, headers:{'retry-after':'60'}};
    throw err;
  };
  const api = await import('../src/services/postforme.js?batch-limit');
  await assert.rejects(api.getPostResultsBatch(['p']), /429/);
  await assert.rejects(api.getPostResultsBatch(['p']), /429/);
  assert.equal(calls, 1);
});
