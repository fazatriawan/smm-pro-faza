import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyTestEnv } from './helpers/testEnv.js';

test('TikTok polling error stays uncertain through retry, until the exact account feed confirms it', async t => {
  applyTestEnv();
  const dir = mkdtempSync(join(tmpdir(),'tiktok-feed-'));
  process.env.DATA_DIR = dir;
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  let now = Date.now();
  t.mock.method(Date,'now',()=>now);
  let matches = false, checks = 0;
  const original = axios.defaults.adapter;
  t.after(()=>{axios.defaults.adapter = original;});
  axios.defaults.adapter = async config => {
    let data;
    if (config.url === '/v1/social-accounts') data = [{id:'account',platform:'tiktok',username:'test'}];
    else if (config.url === '/v1/social-post-results') data = [{
      post_id:'p',social_account_id:'account',success:false,error:'Failed to post to TikTok',platform_data:null,
    }];
    else if (config.url === '/v1/social-account-feeds/account') {
      checks++;
      data = [{social_post_id:matches ? 'p' : 'unrelated',platform_url:'https://www.tiktok.com/@test/video/133'}];
    } else throw new Error('Unexpected request ' + config.url);
    return {status:200,data:{data},headers:{},config};
  };
  const { getPostResultsBatch, getPostResults } = await import('../src/services/postforme.js');
  const { buildRetryPlan } = await import('../src/utils/retryPublish.js');
  const { sheetStatusLabel } = await import('../src/utils/postStatus.js');
  let [result] = await getPostResults('p');
  assert.equal(result.status,'unknown');
  assert.equal(checks,0);
  assert.equal(sheetStatusLabel(result.status),'🔎 Belum pasti');
  assert.deepEqual(buildRetryPlan([result]).retryNow,[]);
  now += 180001;
  [result] = (await getPostResultsBatch(['p'])).get('p');
  assert.equal(checks,1);
  assert.equal(result.status,'unknown');
  matches = true;
  now += 180001;
  [result] = await getPostResults('p');
  assert.equal(result.status,'published');
  assert.match(result.url,/video\/133$/);
  [result] = await getPostResults('p');
  assert.equal(checks,2);
  assert.equal(result.status,'published');
});

test('expired TikTok token rejected before any upload is a definitive failure, not belum pasti', async t => {
  applyTestEnv();
  const dir = mkdtempSync(join(tmpdir(),'tiktok-401-'));
  process.env.DATA_DIR = dir;
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const original = axios.defaults.adapter;
  t.after(()=>{axios.defaults.adapter = original;});
  axios.defaults.adapter = async config => {
    let data;
    if (config.url === '/v1/social-accounts') data = [{id:'account',platform:'tiktok',username:'Rani Haryani'}];
    else if (config.url === '/v1/social-post-results') data = [{
      post_id:'p', social_account_id:'account', success:false, error:'Failed to post to TikTok', platform_data:null,
      details: {
        error: { response: { status: 401, data: { error: { code: 'access_token_invalid' } } } },
        requests: [{ refreshRequest: {} }, { creatorRequest: '' }],
        responses: [],
      },
    }];
    else throw new Error('Unexpected request ' + config.url);
    return {status:200,data:{data},headers:{},config};
  };
  const { getPostResults } = await import('../src/services/postforme.js?expired-token');
  const { sheetStatusLabel, sheetNoteForAccount } = await import('../src/utils/postStatus.js');
  const [result] = await getPostResults('p');
  assert.equal(result.status,'failed');
  assert.equal(result._rawDetails, undefined);
  assert.notEqual(sheetStatusLabel(result.status),'🔎 Belum pasti');
  assert.equal(sheetNoteForAccount(result), 'Token TikTok kedaluwarsa — reconnect akun di PostForme.');
});

test('batch and individual lookups classify the same pre-upload 401 identically', async t => {
  applyTestEnv();
  const dir = mkdtempSync(join(tmpdir(),'tiktok-401-batch-'));
  process.env.DATA_DIR = dir;
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const original = axios.defaults.adapter;
  t.after(()=>{axios.defaults.adapter = original;});
  const details = {
    error: { response: { status: 401, data: { error: { code: 'access_token_invalid' } } } },
    requests: [{ refreshRequest: {} }, { creatorRequest: '' }],
    responses: [],
  };
  axios.defaults.adapter = async config => {
    let data;
    if (config.url === '/v1/social-accounts') data = [{id:'account',platform:'tiktok',username:'Rani Haryani'}];
    else if (config.url === '/v1/social-post-results') data = [{
      post_id:'p', social_account_id:'account', success:false, error:'Failed to post to TikTok', platform_data:null, details,
    }];
    else throw new Error('Unexpected request ' + config.url);
    return {status:200,data:{data},headers:{},config};
  };
  const { getPostResults, getPostResultsBatch } = await import('../src/services/postforme.js?expired-token-batch');
  const [individual] = await getPostResults('p');
  const [batch] = (await getPostResultsBatch(['p'])).get('p');
  assert.equal(individual.status, 'failed');
  assert.equal(batch.status, 'failed');
  assert.equal(individual.error, batch.error);
  assert.equal(batch._rawDetails, undefined);
});

const CAPTION = 'Dari Pemuda Lintas Iman, tokoh agama.\n#StopKekerasan #JagaIndonesia';
const realFeedItem = (over = {}) => ({
  platform_account_id: 'x', platform_post_id: '7717274033439477025', platform: 'tiktok',
  social_account_id: 'account', social_post_id: null, caption: CAPTION.replace('\n', ' '),
  platform_url: 'https://www.tiktok.com/@putri.delii/video/7717274033439477025?utm_campaign=tt4d_open_api',
  posted_at: '2026-12-09T12:04:46.000Z', ...over,
});
const submitted = { caption: CAPTION, scheduledAt: Date.parse('2026-12-09T12:04:22.216Z') };

test('feed asli tanpa social_post_id: cocok hanya bila caption persis, waktu dekat, dan tepat satu video', async () => {
  const { matchTikTokFeed } = await import('../src/utils/tiktokDelivery.js');
  const account = { id: 'account', platformPostId: null };
  assert.match(matchTikTokFeed([realFeedItem()], 'p', account, submitted), /video\/7717274033439477025/);
  assert.equal(matchTikTokFeed([realFeedItem({ caption: 'konten lain' })], 'p', account, submitted), null);
  assert.equal(matchTikTokFeed([realFeedItem({ posted_at: '2026-12-08T09:37:55.000Z' })], 'p', account, submitted), null);
  assert.equal(matchTikTokFeed([realFeedItem(), realFeedItem({ platform_url: 'https://www.tiktok.com/@putri.delii/video/7717274033439477999' })],
    'p', account, submitted), null);
  assert.equal(matchTikTokFeed([realFeedItem()], 'p', account, {}), null);
  assert.equal(matchTikTokFeed([realFeedItem({ social_post_id: 'lain' })], 'p', account, submitted), null);
});
