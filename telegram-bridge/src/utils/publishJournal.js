import { mkdtempSync, renameSync, rmSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

// Publish the complete record atomically. A second PM2 instance cannot replace it.
export function recordOnce(dir, name, value) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID() + '.tmp');
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  try { linkSync(tmp, join(dir, name)); return true; }
  catch (err) { if (err.code === 'EEXIST') return false; throw err; }
  finally { unlinkSync(tmp); }
}

export function openPublishJob(root, identity, meta, files = []) {
  const id = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  const dir = join(root, id);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(root, '.stage-'));
  try {
    const media = files.map(({id, name, mimeType, buffer}, i) => {
      const file = buffer ? String(i) + '.media' : null;
      if (file) writeFileSync(join(tmp, file), buffer, { mode: 0o600 });
      return { id, name, mimeType, file };
    });
    const job = { ...meta, id, media, createdAt: new Date().toISOString() };
    recordOnce(tmp, 'job', job);
    try { renameSync(tmp, dir); }
    catch (err) {
      if (!['EEXIST','ENOTEMPTY'].includes(err.code)) throw err;
      return { dir, id, created: false };
    }
    return { ...job, dir, created: true };
  } finally { rmSync(tmp, {recursive:true, force:true}); }
}

export function jobMedia(job) {
  return job.media.map(m => m.file ? {...m, buffer: readFileSync(join(job.dir,m.file))} : m);
}
export function discardMedia(job) {
  for (const m of job.media) if (m.file) rmSync(join(job.dir,m.file), {force:true});
}
export function recorded(dir, name) { return read(join(dir, name)); }

export function listJobs(root) {
  try {
    return readdirSync(root).filter(n => /^[a-f0-9]{24}$/.test(n)).map(n => {
      const dir = join(root, n);
      const meta = read(join(dir, 'job'));
      return meta && { ...meta, dir };
    }).filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
}

export function jobBatches(dir) {
  const plan = read(join(dir, 'plan'));
  return plan?.map((batch, i) => ({
    ...batch,
    claim: read(join(dir, i + '.started')),
    outcome: read(join(dir, i + '.reconciled')) || read(join(dir, i + '.result')),
  }));
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== 'ESRCH'; }
}

let stopping = false;
const inFlight = new Set();

export async function drainPublishJournal(timeoutMs = 1200) {
  stopping = true;
  let timer;
  try {
    await Promise.race([
      Promise.allSettled([...inFlight]),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function submitClaimedBatch(dir, index, batch, send) {
  let outcome;
  try {
    const postId = await send(batch);
    if (!postId) throw new Error('Respons tanpa post ID');
    outcome = { status: 'accepted', postId };
  } catch (err) {
    outcome = { status: err.rejected === true ? 'failed' : 'unknown', error: err.message };
  }
  outcome.time = Date.now();
  recordOnce(dir, index + '.result', outcome);
  return outcome;
}

export async function dispatchJob(dir, send, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const batches = jobBatches(dir);
  if (!batches) throw new Error('Media dan batch belum siap.');
  let previousEnd = 0;
  for (const [i, batch] of batches.entries()) {
    let outcome = read(join(dir, i + '.result'));
    if (!outcome) {
      await sleep(Math.max(0, previousEnd + batch.delayMs - Date.now()));
      if (stopping) throw new Error('Worker berhenti. Batch menunggu restart.');
      if (recordOnce(dir, i + '.started', { pid: process.pid, time: Date.now() })) {
        const pending = submitClaimedBatch(dir, i, batch, send);
        inFlight.add(pending);
        try { outcome = await pending; }
        finally { inFlight.delete(pending); }
      } else {
        outcome = read(join(dir, i + '.result'));
        if (!outcome) {
          const claim = read(join(dir, i + '.started'));
          if (alive(claim.pid)) throw new Error('Batch masih ditangani worker lain.');
          outcome = { status: 'unknown', time: claim.time, error: 'Worker berhenti sebelum respons tersimpan' };
          recordOnce(dir, i + '.result', outcome);
        }
      }
    }
    previousEnd = outcome.time;
  }
  return jobBatches(dir);
}

export async function reconcileUnknownBatches(dir, lookup) {
  for (const [index, batch] of (jobBatches(dir) || []).entries()) {
    if (batch.outcome?.status !== 'unknown' || !batch.payload?.external_id) continue;
    const postId = await lookup(batch.payload.external_id);
    if (postId) recordOnce(dir, index + '.reconciled', {status: 'accepted', postId, time: Date.now()});
  }
}

export async function jobReport(job, fetchResults) {
  const batches = jobBatches(job.dir) || [];
  const statuses = new Map();
  const accepted = batches.filter(b => b.outcome?.postId);
  const results = accepted.length ? await fetchResults(accepted.map(b => b.outcome.postId)) : new Map();
  for (const batch of batches) {
    const rows = results.get(batch.outcome?.postId) || [];
    for (const a of batch.accounts) {
      const key = 'account-' + createHash('sha256').update(String(a.id)).digest('hex');
      const latest = rows.find(r => String(r.id) === String(a.id));
      if (latest && ['failed', 'published'].includes(latest.status)) recordOnce(job.dir, key, latest);
      const row = latest && latest.status !== 'pending' ? latest : recorded(job.dir, key) || latest;
      const status = row?.status === 'pending' ? 'accepted' : row?.status;
      statuses.set(a.id, {status: status || batch.outcome?.status || (batch.claim ? 'unknown' : 'waiting'),
        error: row?.error || batch.outcome?.error, platformPostId: row?.platformPostId, url: row?.url});
    }
  }
  const posts = accepted.map(batch => ({
    id: batch.outcome.postId,
    socialAccounts: batch.accounts.map(a => {
      const result = statuses.get(a.id);
      return { ...a, ...result, status: result.status === 'accepted' ? 'pending' : result.status };
    }),
  }));
  const counts = new Map();
  const issues = [];
  for (const a of job.accounts) {
    const result = statuses.get(a.id) || {status:'waiting'};
    const count = counts.get(a.network) || {published:0, failed:0, accepted:0, waiting:0, unknown:0};
    count[result.status]++;
    counts.set(a.network, count);
    if (['failed','unknown'].includes(result.status)) {
      const reason = result.error || 'menunggu rekonsiliasi';
      issues.push(a.network + ' @' + a.username + ' · ' + (typeof reason === 'string' ? reason : JSON.stringify(reason)).slice(0,180));
    }
  }
  const lines = [...counts].map(([net,c]) => net + ': ' + c.published + ' tayang · ' +
    c.failed + ' gagal · ' + c.accepted + ' diproses · ' + c.waiting + ' antre · ' + c.unknown + ' belum pasti');
  return {text:['Job ' + job.id + ' · ' + job.accounts.length + ' akun',...lines,...issues].join('\n'),
    posts, accepted, settled:!posts.some(p => p.socialAccounts.some(a => a.status === 'unknown')) && batches.length > 0 && batches.every(b => b.outcome) &&
      [...counts.values()].every(c => !c.accepted && !c.waiting)};
}
