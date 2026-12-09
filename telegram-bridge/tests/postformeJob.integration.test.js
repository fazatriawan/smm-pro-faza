import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';
import { google } from 'googleapis';
import { Telegram } from 'telegraf';
import { applyTestEnv } from './helpers/testEnv.js';

test('Telegram confirmation persists the job, deduplicates accounts and preserves mixed provider results', async t => {
  applyTestEnv();
  const dir = mkdtempSync(join(tmpdir(), 'telegram-job-'));
  Object.assign(process.env, { DATA_DIR: dir, DEFAULT_PUBLISHER: 'postforme' });
  process.env.GOOGLE_SERVICE_ACCOUNT_PATH = join(dir, 'test-credentials.json');
  process.env.GOOGLE_SPREADSHEET_ID = 'mock_spreadsheet_identifier';
  writeFileSync(process.env.GOOGLE_SERVICE_ACCOUNT_PATH, '{}');
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const accounts = ['one','two'].map(id => ({id, username:id, platform:'x'}));
  const submissions = [];
  const messages = [];
  let visible = false;
  const realAdapter = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = realAdapter; });
  axios.defaults.adapter = async config => {
    let data;
    if (config.url === '/v1/social-accounts') data = accounts;
    else if (config.url === '/v1/social-post-results') data = visible ? [
      {post_id:'p', social_account_id:'one', success:true},
      {post_id:'p', social_account_id:'two', success:false, error:'failed on platform'},
    ] : [];
    else if (config.url === '/v1/social-posts' && config.method === 'post') {
      submissions.push(JSON.parse(config.data));
      data = {id:'p'};
    } else if (config.url === '/v1/social-posts') data = [];
    else throw new Error('Unexpected HTTP request ' + config.url);
    return {status:200, data:{data}, headers:{}, config};
  };
  t.mock.method(Telegram.prototype, 'callApi', async (method, payload) => {
    messages.push(payload?.text || method);
    return {message_id: 4,chat:{id:42}};
  });
  const { createBot, recoverPublishJobs } = await import('../src/services/bot.js');
  const { updateSession } = await import('../src/utils/session.js');
  const { getPostResultsBatch, waitForPostsSettled } = await import('../src/services/postforme.js');
  const { listJobs, jobReport } = await import('../src/utils/publishJournal.js');
  const { getDailyTabName } = await import('../src/services/sheets.js');
  let header = [], table = [], sheetAttempts = 0;
  const mockSheets = { spreadsheets: {
    get: async () => ({data:{sheets:[{properties:{title:getDailyTabName(),sheetId:1,gridProperties:{rowCount:1000}}}]}}),
    values: {
      get: async ({range}) => ({data:{values:range.includes('!A1:') ? [header] : table}}),
      update: async ({requestBody}) => {header = requestBody.values[0];},
    },
    batchUpdate: async ({requestBody}) => {
      const write = requestBody.requests.find(r=>r.updateCells)?.updateCells;
      assert.ok(write);
      table = write.rows.map(r => r.values.map(v => v.userEnteredValue?.stringValue || ''));
      if (++sheetAttempts === 1) throw new Error('response lost after Sheets write');
    },
  }};
  t.mock.method(google, 'sheets', () => mockSheets);
  const bot = createBot();
  bot.botInfo = {id:22,username:'testbot',is_bot:true,first_name:'Test'};
  const chat = {id:42,type:'private'};
  const from = {id:42,is_bot:false,first_name:'Test'};
  updateSession(42,{step:'ready',caption:'test media',mediaFiles:[{name:'sample.mp4',mimeType:'video/mp4'}],
    mediaFilesSetAt:new Date().toISOString(),pfUploadedUrls:['https://example.invalid/sample.mp4'],
    selectedAccountIds:['one','two','one']});
  await bot.handleUpdate({update_id:1,callback_query:{id:'c',from,message:{message_id:1,chat,date:0},
    data:'sched:+1h',chat_instance:'test'}});
  for (let i=0;i<100 && !messages.some(m=>m.includes('Post dijadwalkan'));i++) {
    await new Promise(r=>setTimeout(r,20));
  }
  assert.equal(submissions.length,1, messages.join('\n'));
  assert.deepEqual(submissions[0].social_accounts,['one','two']);
  const [job] = listJobs(join(dir,'postforme-jobs',process.env.TELEGRAM_BOT_TOKEN.split(':')[0]));
  const pending = await jobReport(job,getPostResultsBatch);
  assert.match(pending.text,/0 tayang · 0 gagal · 2 diproses/);
  visible = true;
  const [post] = await waitForPostsSettled(['p'],{intervalMs:1,maxWaitMs:1000});
  assert.deepEqual(post.socialAccounts.map(a=>a.status),['published','failed']);
  await bot.handleUpdate({update_id:2,message:{message_id:2,chat,from,date:0,text:'/jobstatus',
    entities:[{offset:0,length:10,type:'bot_command'}]}});
  assert.match(messages.at(-1),/1 tayang · 1 gagal/);
  let notices = 0;
  const monitorBot = {telegram:{sendMessage:async () => {
    if (++notices === 1) throw new Error('Telegram temporary outage');
  }}};
  for (let retry=0;retry<3;retry++) await recoverPublishJobs(monitorBot);
  assert.equal(notices,2);
  assert.equal(sheetAttempts,2);
  assert.equal(table.filter(row => row.includes('@one')).length,1);
  assert.equal(table.filter(row => row.includes('@two')).length,1);
  assert.ok(table.find(row=>row.includes('@two')).includes('❌ Gagal'));
  assert.equal(submissions.length,1);
});
