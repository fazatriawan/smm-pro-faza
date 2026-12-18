import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { applyTestEnv } from './helpers/testEnv.js';

process.env.DEFAULT_PUBLISHER = 'postforme';

test('manual refresh waits on the initial list and propagates the remaining delay', async t => {
  applyTestEnv();
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  const waits = [];
  let calls = 0;
  axios.defaults.adapter = async config => {
    assert.equal(config.url, '/v1/social-posts');
    const err = new Error('limited');
    err.response = {status:429, headers:{'retry-after':++calls === 1 ? '1' : '300'}};
    throw err;
  };
  const {collectTodayPublishLinks} = await import('../src/services/todayPublish.js');
  await assert.rejects(collectTodayPublishLinks({_forceIndividual:true, onWait:s => waits.push(s)}),
    err => err.retrySeconds >= 299);
  assert.equal(calls,2);
  assert.equal(waits.length,1);
});
