import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPublishJob, dispatchJob, recordOnce, jobMedia, listJobs, jobReport } from '../src/utils/publishJournal.js';
import { verifiedResultUrl } from '../src/utils/platformUrl.js';

function fixture(t, count) {
  const root = mkdtempSync(join(tmpdir(), 'publish-journal-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const accounts = Array.from({length:count}, (_, i) => ({
    id: String(i), username: 'u' + i, network: i < 9 ? 'tiktok' : 'instagram',
  }));
  const job = openPublishJob(root, 'chat-a-confirm-1', {accounts}, [{buffer:Buffer.from('video')}]);
  recordOnce(job.dir, 'plan', accounts.map(a => ({accounts:[a], delayMs:0})));
  return {root, job};
}

test('restarts after six completed chunks, including remaining platform', async t => {
  const {root, job} = fixture(t, 10);
  assert.equal(openPublishJob(root, 'chat-a-confirm-1', {}).created, false);
  const [reopened] = listJobs(root);
  assert.equal(jobMedia(reopened)[0].buffer.toString(), 'video');
  for (let i=0;i<6;i++) recordOnce(job.dir, i+'.result', {status:'accepted',postId:'p'+i,time:0});
  const sent = [];
  const send = async b => {sent.push(b.accounts[0].id);return 'p'+b.accounts[0].id;};
  await dispatchJob(reopened.dir,send);
  await dispatchJob(reopened.dir,send);
  assert.deepEqual(sent,['6','7','8','9']);
});

test('lost response holds only the ambiguous batch, preserves rejection and reports per account', async t => {
  const {job} = fixture(t,4);
  recordOnce(job.dir,'0.started',{pid:2147483647,time:0});
  const outcomes = await dispatchJob(job.dir,async ({accounts:[a]}) => {
    assert.notEqual(a.id,'0');
    if (a.id === '1') throw new Error('gateway timeout');
    if (a.id === '2') throw Object.assign(new Error('invalid account'),{rejected:true});
    return 'post-id';
  });
  assert.deepEqual(outcomes.map(b=>b.outcome.status),['unknown','unknown','failed','accepted']);
  const report = await jobReport(job,async () => new Map([['post-id',[{id:'3',status:'published'}]]]));
  assert.equal(report.settled,true);
  assert.match(report.text,/1 tayang · 1 gagal · 0 diproses · 0 antre · 2 belum pasti/);
});

test('overlapping workers cannot send one batch twice', async t => {
  const {job} = fixture(t,1);
  let calls = 0, release;
  const hold = new Promise(r=>{ release=r; });
  let signal;
  const started = new Promise(r=>{ signal=r; });
  const send = async () => {calls++; signal(); await hold; return 'p';};
  const first = dispatchJob(job.dir, send);
  await started;
  await assert.rejects(dispatchJob(job.dir,send),/worker lain/);
  release(); await first;
  assert.equal(calls,1);
});

test('link repair requires a unique confirmed post and preserves existing links', () => {
  const cell = {ids:['p1'], network:'tiktok', username:'u',current:''};
  const entry = {network:'tiktok',username:'u',status:'published',url:'https://www.tiktok.com/video/25'};
  const results = new Map([['p1',[entry]]]);
  assert.equal(verifiedResultUrl(cell,results),'https://www.tiktok.com/@u/video/25');
  assert.equal(verifiedResultUrl({...cell,ids:['p2']},results),'');
  assert.equal(verifiedResultUrl({...cell,current:'https://www.tiktok.com/@u/video/13'},results),'');
  results.get('p1').push(entry);
  assert.equal(verifiedResultUrl(cell,results),'');
});

test('reconciles lost responses by external reference without a second submission', async t => {
  const { reconcileUnknownBatches } = await import('../src/utils/publishJournal.js');
  const root = mkdtempSync(join(tmpdir(),'publish-reference-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const accounts = [{id:'42',network:'x',username:'test'}];
  const job = openPublishJob(root,'confirmation',{accounts});
  recordOnce(job.dir,'plan',[{accounts,payload:{external_id:'unique-ref'},delayMs:0}]);
  let calls = 0;
  const send = async () => { calls++; throw new Error('connection closed'); };
  await dispatchJob(job.dir,send);
  await reconcileUnknownBatches(job.dir,async ref => ref === 'unique-ref' ? 'p42' : null);
  const [batch] = await dispatchJob(job.dir,send);
  assert.equal(batch.outcome.postId,'p42');
  assert.equal(calls,1);
});

test('after SIGKILL during the seventh delay a fresh worker sends only remaining targets', async t => {
  const { fork } = await import('node:child_process');
  const { once } = await import('node:events');
  const { writeFileSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(),'publish-crash-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const accounts = Array.from({length:46}, (_,i) => ({
    id:String(i), network:i < 45 ? 'tiktok' : 'instagram', username:'u'+i,
  }));
  const job = openPublishJob(root,'crash',{accounts});
  const batches = [];
  for (let i=0;i<accounts.length;i+=5) batches.push({accounts:accounts.slice(i,i+5),delayMs:60000});
  recordOnce(job.dir,'plan',batches);
  const childPath = join(root,'worker.mjs');
  const moduleUrl = new URL('../src/utils/publishJournal.js',import.meta.url).href;
  writeFileSync(childPath, `
    import { dispatchJob } from ${JSON.stringify(moduleUrl)};
    let n = 0;
    await dispatchJob(process.argv[2],async () => 'post-' + (++n),async () => {
      if (n === 6) { process.send('six saved'); await new Promise(resolve=>setTimeout(resolve,60000)); }
    });
  `);
  const child = fork(childPath,[job.dir],{stdio:['ignore','ignore','ignore','ipc']});
  t.after(() => child.kill('SIGKILL'));
  await once(child,'message');
  const exited = once(child,'exit');
  child.kill('SIGKILL');
  await exited;
  const remaining = [];
  await dispatchJob(job.dir,async batch => {
    remaining.push(...batch.accounts.map(a=>a.id));
    return 'post-'+remaining.length;
  }, async () => {});
  assert.deepEqual(remaining,accounts.slice(30).map(a=>a.id));
});
