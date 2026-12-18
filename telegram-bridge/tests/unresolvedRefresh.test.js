import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { google } from 'googleapis';
import axios from 'axios';
import { applyTestEnv } from './helpers/testEnv.js';

test('refresh includes older uncertain TikTok posts and verifies a pending result without reposting', async t => {
  applyTestEnv();
  const dir = mkdtempSync(join(tmpdir(), 'refresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  Object.assign(process.env, { DATA_DIR:dir, DEFAULT_PUBLISHER:'postforme',
    GOOGLE_SERVICE_ACCOUNT_PATH:join(dir,'credentials.json'), GOOGLE_SPREADSHEET_ID:'mock_spreadsheet_identifier' });
  writeFileSync(process.env.GOOGLE_SERVICE_ACCOUNT_PATH, '{}');
  const prefix = '#1 16:50 WIB (d194abc7d01d)';
  const header = ['Platform','Akun','Ke-#','Duplikat',...['Konten','Status','Link','Post ID'].map(x => prefix + ' ' + x)];
  const table = [['TikTok','@tester','1','','video','🔎 Belum pasti','','sp_old']];
  t.mock.method(google, 'sheets', () => ({spreadsheets:{values:{
    get:async ({range}) => ({data:{values:range.includes('!A1:') ? [header] : table}}),
  }}}));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  let feeds = 0;
  const batches = [];
  axios.defaults.adapter = async config => {
    assert.equal(config.method,'get');
    let data;
    if (config.url === '/v1/social-posts') data = [{id:'sp_new'}];
    else if (config.url === '/v1/social-post-results') {
      batches.push(config.params.post_id);
      data = [{post_id:'sp_old', social_account_id:'a', success:null}];
    } else if (config.url === '/v1/social-accounts') data = [{id:'a',platform:'tiktok',username:'tester'}];
    else if (config.url === '/v1/social-account-feeds/a') {
      feeds++;
      data = [{social_account_id:'a',social_post_id:'sp_old',platform_url:'https://www.tiktok.com/@tester/video/123456789'}];
    } else throw new Error(config.url);
    return {status:200,data:{data},headers:{},config};
  };
  const {collectTodayPublishLinks} = await import('../src/services/todayPublish.js');
  const first = await collectTodayPublishLinks({_forceIndividual:true});
  assert.deepEqual(batches[0], ['sp_new','sp_old']);
  assert.equal(first.accounts[0].status,'pending');
  now += 181000;
  const second = await collectTodayPublishLinks({_forceIndividual:true});
  assert.equal(second.accounts[0].status,'published');
  assert.equal(feeds,1);
});
