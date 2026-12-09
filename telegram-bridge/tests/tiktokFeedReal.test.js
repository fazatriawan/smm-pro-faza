import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyTestEnv } from './helpers/testEnv.js';

const CAPTION = 'Dari Pemuda Lintas Iman, tokoh agama.\n#StopKekerasan #JagaIndonesia';
const realFeedItem = (over = {}) => ({
  platform_account_id: 'x', platform_post_id: '7717274033439477025', platform: 'tiktok',
  social_account_id: 'account', social_post_id: null, caption: CAPTION.replace('\n', ' '),
  platform_url: 'https://www.tiktok.com/@putri.delii/video/7717274033439477025?utm_campaign=tt4d_open_api',
  posted_at: '2026-12-09T12:04:46.000Z', ...over,
});

test('hasil dari sendPostformeBatch: error status TikTok tetap belum pasti, naik ke live lewat feed asli, tanpa request publish kedua', async t => {
  applyTestEnv();
  const dir = mkdtempSync(join(tmpdir(),'tiktok-real-'));
  process.env.DATA_DIR = dir;
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  let now = Date.parse('2026-12-09T12:04:22.216Z');
  t.mock.method(Date,'now',()=>now);
  let publishRequests = 0, feedHasVideo = false, success = false;
  const original = axios.defaults.adapter;
  t.after(()=>{axios.defaults.adapter = original;});
  axios.defaults.adapter = async config => {
    let data;
    if (config.url === '/v1/social-posts' && config.method === 'post') { publishRequests++; data = { id: 'p' + publishRequests }; }
    else if (config.url === '/v1/social-post-results') data = [{
      post_id:config.params.post_id,social_account_id:'account',success,error:success ? null : 'Failed to post to TikTok',platform_data:success ? {id:'123456789'} : null }];
    else if (config.url === '/v1/social-account-feeds/account') {
      data = feedHasVideo ? [realFeedItem({ posted_at: new Date(now - 150_000).toISOString() })] : [];
    } else if (config.url === '/v1/social-accounts') data = [{id:'account',platform:'tiktok',username:'Putri Deli'}];
    else throw new Error('Unexpected request ' + config.method + ' ' + config.url);
    return {status:200,data:{data},headers:{},config};
  };
  const { sendPostformeBatch, getPostResults } = await import('../src/services/postforme.js');
  const { buildRetryPlan } = await import('../src/utils/retryPublish.js');
  const postId = await sendPostformeBatch({ accounts:[{id:'account',network:'tiktok',username:'Putri Deli'}], payload:{ caption: CAPTION } });
  assert.equal(postId,'p1');
  let [result] = await getPostResults(postId);
  assert.equal(result.status,'unknown');
  assert.deepEqual(buildRetryPlan([result]).retryNow,[]);
  now += 180001;
  [result] = await getPostResults(postId);
  assert.equal(result.status,'unknown');
  feedHasVideo = true;
  now += 180001;
  [result] = await getPostResults(postId);
  assert.equal(result.status,'published');
  assert.match(result.url,/video\/7717274033439477025/);
  assert.deepEqual(buildRetryPlan([result]).retryNow,[]);
  assert.equal(publishRequests,1);

  success = true;
  feedHasVideo = false;
  const otherId = await sendPostformeBatch({ accounts:[{id:'account',network:'tiktok',username:'Putri Deli'}], payload:{caption:CAPTION} });
  [result] = await getPostResults(otherId);
  assert.equal(result.status,'published');
  assert.equal(result.url,'');
  assert.equal(result.platformPostId,null);
  feedHasVideo = true;
  now += 180001;
  [result] = await getPostResults(otherId);
  assert.equal(result.platformPostId,'7717274033439477025');
  assert.match(result.url,/video\/7717274033439477025/);
});

test('public link builder never derives a TikTok video ID from an upload operation', async () => {
  const { buildLivePostUrl } = await import('../src/utils/platformUrl.js');
  assert.equal(buildLivePostUrl('tiktok','putri.delii','v_pub_file~v2-1.123456789'), '');
  const item = realFeedItem();
  assert.equal(buildLivePostUrl('tiktok','putri.delii','123456789',item.platform_url), item.platform_url);
});
