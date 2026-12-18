import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDefinitiveTikTokFailure,
  needsTikTokVerification,
  describeDefinitiveTikTokFailure,
} from '../src/utils/tiktokDelivery.js';

const ERROR = 'Failed to post to TikTok';
const preUploadAuthDetails = {
  error: { response: { status: 401, data: { error: { code: 'access_token_invalid' } } } },
  requests: [{ refreshRequest: {} }, { creatorRequest: '' }],
  responses: [],
};

test('Rani case: pre-upload 401 with complete request log is definitive', () => {
  assert.equal(isDefinitiveTikTokFailure(ERROR, preUploadAuthDetails), true);
  assert.equal(needsTikTokVerification('tiktok', ERROR, preUploadAuthDetails), false);
  assert.equal(describeDefinitiveTikTokFailure(preUploadAuthDetails), 'Token TikTok kedaluwarsa — reconnect akun di PostForme.');
});

test('Putri Deli case: videoUploadRequest reached, then 500 during status poll — stays ambiguous', () => {
  const details = {
    requests: [{ refreshRequest: {} }, { creatorRequest: '' }, { publishIdRequest: {} }, { videoUploadRequest: {} }, { statusRequest: {} }],
    responses: [{ statusResponse: { error: { code: 'internal_error', message: 'PROCESSING_UPLOAD' } } }],
  };
  assert.equal(isDefinitiveTikTokFailure('Failed to post to TikTok: 500 internal_error', details), false);
  assert.equal(needsTikTokVerification('tiktok', 'Failed to post to TikTok: 500 internal_error', details), true);
});

test('auth failure after upload already started (publishIdRequest present) stays ambiguous', () => {
  const details = {
    error: { response: { status: 401, data: { error: { code: 'access_token_invalid' } } } },
    requests: [{ refreshRequest: {} }, { creatorRequest: '' }, { publishIdRequest: {} }],
    responses: [],
  };
  assert.equal(isDefinitiveTikTokFailure(ERROR, details), false);
  assert.equal(needsTikTokVerification('tiktok', ERROR, details), true);
});

test('auth failure during status polling (statusRequest present) stays ambiguous', () => {
  const details = {
    error: { response: { status: 401, data: { error: { code: 'access_token_invalid' } } } },
    requests: [{ refreshRequest: {} }, { creatorRequest: '' }, { publishIdRequest: {} }, { videoUploadRequest: {} }, { statusRequest: {} }],
    responses: [],
  };
  assert.equal(isDefinitiveTikTokFailure(ERROR, details), false);
  assert.equal(needsTikTokVerification('tiktok', ERROR, details), true);
});

test('missing request history is ambiguous, not definitive', () => {
  assert.equal(isDefinitiveTikTokFailure(ERROR, undefined), false);
  assert.equal(isDefinitiveTikTokFailure(ERROR, null), false);
  assert.equal(isDefinitiveTikTokFailure(ERROR, {}), false);
  assert.equal(needsTikTokVerification('tiktok', ERROR, undefined), true);
});

test('empty request array is ambiguous, not definitive', () => {
  const details = { requests: [], error: { response: { status: 401 } } };
  assert.equal(isDefinitiveTikTokFailure(ERROR, details), false);
  assert.equal(needsTikTokVerification('tiktok', ERROR, details), true);
});

test('malformed / unrecognized request entries are ambiguous, not definitive', () => {
  const details1 = { requests: [{}], error: { response: { status: 401 } } };
  const details2 = { requests: ['not-an-object'], error: { response: { status: 401 } } };
  const details3 = { requests: [{ someUnknownStage: {} }], error: { response: { status: 401 } } };
  for (const details of [details1, details2, details3]) {
    assert.equal(isDefinitiveTikTokFailure(ERROR, details), false);
    assert.equal(needsTikTokVerification('tiktok', ERROR, details), true);
  }
});

test('incomplete provider metadata (no 401/access_token_invalid signature) never counts as definitive', () => {
  const details = {
    requests: [{ refreshRequest: {} }, { creatorRequest: '' }],
    error: { message: 'network timeout' },
  };
  assert.equal(isDefinitiveTikTokFailure(ERROR, details), false);
  assert.equal(describeDefinitiveTikTokFailure(details), null);
});

test('a non-TikTok network is never routed through TikTok verification regardless of details', () => {
  assert.equal(needsTikTokVerification('instagram', ERROR, preUploadAuthDetails), false);
});

test('no error at all is never flagged, even with a suspicious details blob', () => {
  assert.equal(needsTikTokVerification('tiktok', null, preUploadAuthDetails), false);
  assert.equal(isDefinitiveTikTokFailure(null, preUploadAuthDetails), false);
});
