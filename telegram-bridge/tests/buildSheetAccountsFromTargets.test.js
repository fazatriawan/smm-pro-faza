import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTestEnv } from './helpers/testEnv.js';

applyTestEnv();

const { buildSheetAccountsFromTargets } = await import('../src/services/publishResult.js');

// Found during the 2026-12-16 Sheets audit: a TikTok account's live link
// ended up written into an unrelated X account's row. Traced to a fallback
// here that borrowed a Post ID from ANY other account on the same network
// when the expected account's own result wasn't found — a cross-account
// data leak. The fallback was removed; an unmatched account must stay
// unresolved (pending, no borrowed postId/status/url) instead of silently
// picking up another account's data.

test('an account whose own result is missing never borrows another account on the same network', async () => {
  const allAccounts = [
    { id: 'spc_x_missing', network: 'x', username: 'yabisaniandes' },
    { id: 'spc_x_other', network: 'x', username: 'someoneelse' },
  ];
  const posts = [
    {
      id: 'sp_other_x_post',
      socialAccounts: [
        { id: 'spc_x_other', network: 'x', username: 'someoneelse', status: 'published', url: 'https://x.com/user/status/1' },
      ],
    },
  ];

  const [missing] = buildSheetAccountsFromTargets(allAccounts, ['spc_x_missing'], posts);

  assert.equal(missing.status, 'pending');
  assert.equal(missing.postId, '');
  assert.equal(missing.url, undefined);
  assert.equal(missing.platformPostId, undefined);
});

test('an account is still resolved correctly by id when its own result exists', async () => {
  const allAccounts = [{ id: 'spc_tiktok_1', network: 'tiktok', username: 'andriyanti3205' }];
  const posts = [
    {
      id: 'sp_tiktok_post',
      socialAccounts: [
        { id: 'spc_tiktok_1', network: 'tiktok', username: 'andriyanti3205', status: 'published', platformPostId: '123', url: 'https://www.tiktok.com/@andriyanti3205/video/123' },
      ],
    },
  ];

  const [resolved] = buildSheetAccountsFromTargets(allAccounts, ['spc_tiktok_1'], posts);

  assert.equal(resolved.status, 'published');
  assert.equal(resolved.postId, 'sp_tiktok_post');
  assert.equal(resolved.url, 'https://www.tiktok.com/@andriyanti3205/video/123');
});
