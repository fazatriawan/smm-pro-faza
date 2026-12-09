// The adapter sometimes reports a polling failure as a publish failure.
export function needsTikTokVerification(network, error) {
  if (network && String(network).toLowerCase() !== 'tiktok') return false;
  if (!error) return false;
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
