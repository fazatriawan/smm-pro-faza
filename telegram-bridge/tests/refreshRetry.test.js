import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { applyTestEnv } from './helpers/testEnv.js';

process.env.DEFAULT_PUBLISHER = 'postforme';

test('refresh retries only the blocked page, with a bounded wait and no POST', async t => {
  applyTestEnv();
  const calls = [];
  const notices = [];
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  axios.defaults.adapter = async config => {
    assert.equal(config.method, 'get');
    assert.equal(config.url, '/v1/social-post-results');
    calls.push(config.params.post_id[0]);
    if (calls.length === 2) {
      const err = new Error('limited');
      err.response = {status:429, headers:{'retry-after':'1'}};
      throw err;
    }
    return {status:200, data:{data:[]}, headers:{}, config};
  };
  const {getPostResultsBatch} = await import('../src/services/postforme.js');
  const start = performance.now();
  const ids = Array.from({length:21}, (_, i) => 'p' + i);
  await getPostResultsBatch(ids, {remaining: 2, deadline: Date.now() + 130000, onWait: seconds => notices.push(seconds)});
  assert.deepEqual(calls, ['p0', 'p20', 'p20']);
  assert.ok(performance.now() - start >= 1000);
  assert.equal(notices.length, 1);
});

test('a long cooldown gives the remaining seconds without another API call', async t => {
  applyTestEnv();
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  let calls = 0;
  axios.defaults.adapter = async () => {
    calls++;
    const err = new Error('limited');
    err.response = {status:429, headers:{'retry-after':'300'}};
    throw err;
  };
  const {getPostResultsBatch} = await import('../src/services/postforme.js?long');
  await assert.rejects(getPostResultsBatch(['post'], {remaining: 2, deadline: Date.now() + 130000, onWait: () => {}}), err => err.retrySeconds >= 299);
  assert.equal(calls, 1);
});

