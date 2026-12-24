import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';
import { applyTestEnv } from './helpers/testEnv.js';

test('sheet status fetch for many PostForme posts uses batch calls, not one getPost per post', async t => {
  applyTestEnv();
  const dir = mkdtempSync(join(tmpdir(), 'sheetsbatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  Object.assign(process.env, { DATA_DIR: dir, DEFAULT_PUBLISHER: 'postforme',
    GOOGLE_SERVICE_ACCOUNT_PATH: join(dir, 'credentials.json'), GOOGLE_SPREADSHEET_ID: 'mock_spreadsheet_identifier' });
  writeFileSync(process.env.GOOGLE_SERVICE_ACCOUNT_PATH, '{}');
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  const ids = Array.from({ length: 30 }, (_, i) => `sp_${i}`);
  const urls = [];
  axios.defaults.adapter = async config => {
    urls.push(config.url);
    let data;
    if (config.url === '/v1/social-post-results') {
      data = config.params.post_id.map(id => ({ post_id: id, social_account_id: 'a', success: true,
        platform_data: { id: '1', url: 'https://www.instagram.com/p/x' } }));
    } else if (config.url === '/v1/social-accounts') data = [{ id: 'a', platform: 'instagram', username: 'tester' }];
    else throw new Error('unexpected ' + config.url);
    return { status: 200, data: { data }, headers: {}, config };
  };
  const { fetchPublishAccountStatuses } = await import('../src/services/sheets.js');
  const out = await fetchPublishAccountStatuses({ postIds: ids });
  assert.equal(urls.filter(u => u.startsWith('/v1/social-posts/')).length, 0);
  assert.equal(urls.filter(u => u === '/v1/social-post-results').length, 2); // 30 ids / 20 per chunk
  assert.equal(out.accounts.length, 30);
});
