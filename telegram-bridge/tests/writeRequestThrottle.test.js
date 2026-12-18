import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { applyTestEnv } from './helpers/testEnv.js';

// PostForme's rate limit counts every request, not just GETs. These tests
// prove publish/media-upload POSTs draw from the same shared budget as GETs
// (so a burst of either alone, or both together, trips the same limiter),
// and that hitting the limiter before a write is ever sent is never treated
// as an ambiguous "maybe sent" failure — it is always safe to retry, and the
// structured .code/.retrySeconds survive instead of being flattened away.

test('a publish POST is throttled by the same budget as GETs and never reaches the network once exhausted', async t => {
  applyTestEnv();
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now);
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  let getCalls = 0;
  let postCalls = 0;
  axios.defaults.adapter = async config => {
    if (config.method === 'get') {
      getCalls++;
      return { status: 200, data: { data: [{ id: 'a1', platform: 'x' }], meta: { total: 1 } }, headers: {}, config };
    }
    if (config.url === '/v1/social-posts') {
      postCalls++;
      return { status: 200, data: { data: { id: 'sp_new' } }, headers: {}, config };
    }
    throw new Error('unexpected request ' + config.url);
  };
  const api = await import('../src/services/postforme.js?write-throttle-publish');

  // Fill the shared 32-slot budget with GETs, respecting the 300ms spacing deterministically.
  for (let i = 0; i < 32; i++) {
    now += 300;
    await api.listSocialAccounts();
    api.invalidateAccountsCache();
  }
  assert.equal(getCalls, 32);

  // Land just before the oldest GET ages out of the 60s window, so the
  // synthetic cooldown this trips is tiny (deterministic, no slow real sleep).
  now = 300 + 59900;

  await assert.rejects(
    api.sendPostformeBatch({ accounts: [{ id: 'a1', network: 'x', username: 'u' }], payload: {} }),
    err => err.code === 'POSTFORME_ACCOUNTS_LIMIT' && err.retrySeconds === 1
  );
  assert.equal(postCalls, 0, 'the publish POST must never reach the network once the shared budget is exhausted');
});

test('uploadMediaBuffer recognizes the pre-send limiter, retries using its retrySeconds, and never crashes', async t => {
  applyTestEnv();
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now);
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  let createUploadUrlCalls = 0;
  axios.defaults.adapter = async config => {
    if (config.method === 'get') {
      return { status: 200, data: { data: [{ id: 'a1', platform: 'x' }], meta: { total: 1 } }, headers: {}, config };
    }
    if (config.url === '/v1/media/create-upload-url') {
      createUploadUrlCalls++;
      return { status: 200, data: { data: { upload_url: 'https://upload.example/signed' } }, headers: {}, config };
    }
    throw new Error('unexpected request ' + config.url);
  };
  const api = await import('../src/services/postforme.js?write-throttle-media');

  for (let i = 0; i < 32; i++) {
    now += 300;
    await api.listSocialAccounts();
    api.invalidateAccountsCache();
  }

  // Freeze time right where the budget is exhausted — blockedUntil never
  // moves, so every one of uploadMediaBuffer's 4 attempts is throttled
  // identically and it must give up cleanly instead of looping forever.
  now = 300 + 59900;

  await assert.rejects(
    api.uploadMediaBuffer({ buffer: Buffer.from('x'), filename: 'a.jpg', mimeType: 'image/jpeg' }),
    err => /PostForme 429 — tunggu 1 detik/.test(err.message)
  );
  assert.equal(createUploadUrlCalls, 0, 'create-upload-url must never reach the network once the shared budget is exhausted');
});
