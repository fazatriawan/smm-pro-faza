import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRetryError, RETRY_ACTION } from '../src/utils/retryPublish.js';

test('TikTok daily cap on new active users is not retried now — wait until tomorrow', () => {
  const msg =
    'TikTok has temporarily reached its daily cap on new active users for our app (this is a limit TikTok imposes). This resets automatically within 24 hours; please try again later.';
  assert.equal(classifyRetryError(msg).action, RETRY_ACTION.QUOTA_TOMORROW);
});

test('unrelated unknown errors still default to retry now', () => {
  assert.equal(classifyRetryError('something odd').action, RETRY_ACTION.RETRY_NOW);
});
