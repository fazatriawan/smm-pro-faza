import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyTestEnv } from './helpers/testEnv.js';

test('a disconnected account keeps its real username/network instead of showing raw spc_ id as unknown', async t => {
  applyTestEnv();
  const dir = mkdtempSync(join(tmpdir(),'identity-recovery-'));
  process.env.DATA_DIR = dir;
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const original = axios.defaults.adapter;
  t.after(()=>{axios.defaults.adapter = original;});
  axios.defaults.adapter = async config => {
    let data;
    if (config.url === '/v1/social-accounts') {
      // Full raw list includes a disconnected account — listSocialAccounts()
      // filters it out, but fetchAccounts() still sees it once and should
      // remember its identity.
      data = [
        { id: 'spc_live', platform: 'x', username: 'stillconnected', status: 'connected' },
        { id: 'spc_gone', platform: 'x', username: 'realhandle123', status: 'disconnected' },
      ];
    } else if (config.url === '/v1/social-post-results') {
      data = [{ post_id: 'p', social_account_id: 'spc_gone', success: false, error: 'some error', platform_data: null }];
    } else throw new Error('Unexpected request ' + config.url);
    return {status:200,data:{data},headers:{},config};
  };
  const { getPostResults, getAccountIdentity } = await import('../src/services/postforme.js?identity-recovery');
  const [result] = await getPostResults('p');
  assert.equal(result.network, 'x');
  assert.equal(result.username, 'realhandle123');
  assert.notEqual(result.network, 'unknown');
  assert.equal(getAccountIdentity('spc_gone')?.username, 'realhandle123');
});
