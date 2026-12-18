// Stages that prove a video was (or may have been) handed to TikTok —
// once reached, a failure can only be judged by feed verification, never
// treated as definitive from the error string alone.
const UPLOAD_STARTED_KEYS = ['publishIdRequest', 'videoUploadRequest', 'statusRequest'];
const KNOWN_REQUEST_KEYS = ['refreshRequest', 'creatorRequest', ...UPLOAD_STARTED_KEYS];

/** True only when every entry in details.requests is a recognizable, well-formed stage marker. */
function hasWellFormedRequestLog(details) {
  const requests = details?.requests;
  if (!Array.isArray(requests) || !requests.length) return false;
  return requests.every(r => r && typeof r === 'object' &&
    KNOWN_REQUEST_KEYS.some(k => k in r));
}

function uploadStageReached(details) {
  const requests = details?.requests;
  if (!Array.isArray(requests)) return true; // unknown shape — assume it could have started
  return requests.some(r => r && typeof r === 'object' &&
    UPLOAD_STARTED_KEYS.some(k => k in r));
}

/**
 * A failure is only "definitive" (no feed check needed) when there is
 * positive evidence of rejection strictly before any upload stage:
 *   - the request log is complete and well-formed,
 *   - no publish ID / upload / status-poll stage was ever reached,
 *   - the rejection is an explicit auth error (401 / access_token_invalid).
 * Any missing, malformed, or incomplete evidence defaults to ambiguous —
 * absence of an upload log alone is never proof upload never happened.
 */
export function isDefinitiveTikTokFailure(error, details) {
  if (!error) return false;
  if (!hasWellFormedRequestLog(details)) return false;
  if (uploadStageReached(details)) return false;
  return /access_token_invalid|status code 401/i.test(JSON.stringify(details));
}

/** Sanitized, user-facing reason for a definitive pre-upload auth failure. */
export function describeDefinitiveTikTokFailure(details) {
  if (/access_token_invalid|status code 401/i.test(JSON.stringify(details ?? ''))) {
    return 'Token TikTok kedaluwarsa — reconnect akun di PostForme.';
  }
  return null;
}

// The adapter sometimes reports a polling failure as a publish failure.
export function needsTikTokVerification(network, error, details) {
  if (network && String(network).toLowerCase() !== 'tiktok') return false;
  if (!error) return false;
  if (isDefinitiveTikTokFailure(error, details)) return false;
  const message = typeof error === 'string' ? error : JSON.stringify(error);
  return /failed to post to tiktok/i.test(message) ||
    (/PROCESSING_UPLOAD/i.test(message) && /internal_error|\b5\d\d\b/i.test(message));
}

const squash = text => String(text || '').replace(/\s+/g, ' ').trim();

export function matchTikTokFeed(items, postId, account, post = {}) {
  const matches = items.filter(item => {
    if (item.social_account_id && String(item.social_account_id) !== String(account.id)) return false;
    if (item.social_post_id) return String(item.social_post_id) === String(postId);
    if (account.platformPostId) return String(item.platform_post_id) === String(account.platformPostId);
    // Feed TikTok asli tidak mengisi social_post_id, dan hasil gagal tidak punya platform_data.
    const at = Date.parse(item.posted_at);
    return Boolean(post.caption && post.scheduledAt) && squash(item.caption) === squash(post.caption) &&
      at >= post.scheduledAt - 120_000 && at <= post.scheduledAt + 15 * 60_000;
  });
  const urls = new Set(matches.map(item => item.platform_url).filter(url =>
    /^https:\/\/(?:www\.|m\.)?tiktok\.com\/(?:@[^/?#]+\/)?(?:video|photo)\/\d+(?:[/?#]|$)/i.test(url)));
  return urls.size === 1 ? [...urls][0] : null;
}
