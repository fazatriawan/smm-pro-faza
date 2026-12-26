import axios from 'axios';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { dirname } from 'path';
import { env } from '../config/env.js';
import { downloadFile } from './drive.js';
import { buildCaptionsByNetwork } from './captionPlatforms.js';
import { generateCaptionVariations } from './ai.js';
import {
  convertDriveImagesToSocialVideo,
  networksNeedingImageToVideo,
  normalizeVideoForTikTok,
} from './imageToVideo.js';
import { createLogger } from '../utils/logger.js';
import { dataPath } from '../utils/dataPath.js';

import { needsTikTokVerification, matchTikTokFeed, isDefinitiveTikTokFailure, describeDefinitiveTikTokFailure } from '../utils/tiktokDelivery.js';

const log = createLogger('postforme');

const BASE_URL = 'https://api.postforme.dev';

let _accountsCache = null;
let _accountsCacheTime = 0;
let _accountsInflight = null;
const ACCOUNTS_CACHE_TTL_MS = 15 * 60 * 1000;

// listSocialAccounts()/getCachedAccounts() only return *connected* accounts,
// so a disconnected/reconnected account's real username+platform would
// otherwise be lost (shown as network "unknown", username raw "spc_..." id)
// the moment it drops out of that list. fetchAccounts() already pages the
// full unfiltered list every refresh — persist identity for every account
// it has ever seen (connected or not) so reports can still show who an
// account was, at zero extra PostForme requests. Never used to decide
// whether an account can be published to — only for display/reporting.
const IDENTITY_CACHE_FILE = dataPath('account-identity-cache.json');
/** @type {Map<string, {network: string, username: string}>} */
let _identityCache = new Map();
try {
  if (existsSync(IDENTITY_CACHE_FILE)) {
    const raw = JSON.parse(readFileSync(IDENTITY_CACHE_FILE, 'utf8'));
    _identityCache = new Map(Object.entries(raw));
  }
} catch (err) {
  log.warn({ err: err.message }, '[PostForme] gagal baca account-identity-cache, mulai dari kosong');
}

function _saveIdentityCacheToDisk() {
  try {
    const dir = dirname(IDENTITY_CACHE_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(IDENTITY_CACHE_FILE, JSON.stringify(Object.fromEntries(_identityCache)), 'utf8');
  } catch (err) {
    log.warn({ err: err.message }, '[PostForme] gagal simpan account-identity-cache');
  }
}

/** Known username+network for any account PostForme has ever returned, connected or not. */
export function getAccountIdentity(id) {
  return _identityCache.get(String(id ?? '')) || null;
}

// Cache menyimpan target serta hasil per akun terakhir yang diketahui.
// Cache juga disimpan ke disk supaya survive restart bot.
const _postResultCache = new Map(); // postId → { post, savedAt }
const CACHE_FILE = dataPath('postforme-cache.json');
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 hari

function _loadCacheFromDisk() {
  try {
    if (!existsSync(CACHE_FILE)) return;
    const raw = readFileSync(CACHE_FILE, 'utf8');
    const entries = JSON.parse(raw);
    const now = Date.now();
    let loaded = 0;
    for (const [postId, { post, savedAt }] of Object.entries(entries)) {
      if (post && now - savedAt < CACHE_TTL_MS) {
        // Older cache entries could promote every target to published on a 404.
        if (!post.accountStatusesVerified) {
          for (const a of post.socialAccounts || []) {
            if (a.error) a.status = 'failed';
            else if (!a.url && !a.platformPostId) a.status = 'pending';
          }
          post.status = aggregateStatus(post.socialAccounts || []);
        }
        _postResultCache.set(postId, { post, savedAt });
        loaded++;
      }
    }
    if (loaded > 0) log.info({ loaded }, '[PostForme] cache dipulihkan dari disk');
  } catch (err) {
    log.warn({ err: err.message }, '[PostForme] gagal baca cache dari disk, mulai dari kosong');
  }
}

function _saveCacheToDisk() {
  try {
    const dir = dirname(CACHE_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const obj = {};
    for (const [postId, entry] of _postResultCache.entries()) {
      obj[postId] = entry;
    }
    writeFileSync(CACHE_FILE, JSON.stringify(obj), 'utf8');
  } catch (err) {
    log.warn({ err: err.message }, '[PostForme] gagal simpan cache ke disk');
  }
}

// Load cache dari disk saat module pertama kali diinisialisasi
_loadCacheFromDisk();

function buildCachedPost(postId, accts) {
  return {
    id: String(postId),
    status: 'pending',
    socialAccounts: accts.map((a) => ({
      id: a.id,
      network: a.network,
      username: a.username,
      status: 'pending',
      url: '',
      error: null,
    })),
    caption: '',
    scheduledAt: null,
  };
}

const client = axios.create({
  baseURL: BASE_URL,
  headers: {
    Authorization: `Bearer ${env.postformeApiKey}`,
    'Content-Type': 'application/json',
  },
  timeout: 120_000,
});

// PostForme pakai nama platform lowercase
const NETWORK_TO_PLATFORM = {
  instagram: 'instagram',
  threads: 'threads',
  facebook: 'facebook',
  twitter: 'x',
  x: 'x',
  tiktok: 'tiktok',
  youtube: 'youtube',
  linkedin: 'linkedin',
  bluesky: 'bluesky',
  pinterest: 'pinterest',
};

const PLATFORM_TO_NETWORK = {};
for (const [k, v] of Object.entries(NETWORK_TO_PLATFORM)) {
  if (!PLATFORM_TO_NETWORK[v]) PLATFORM_TO_NETWORK[v] = k;
}
// Alias platform PostForme yang mungkin berbeda dari nama standar
Object.assign(PLATFORM_TO_NETWORK, {
  ig: 'instagram',
  instagram_business: 'instagram',
  instagram_personal: 'instagram',
  fb: 'facebook',
  tt: 'tiktok',
  tw: 'x',
  twitter: 'x',
  x: 'x', // override hasil loop yang salah (loop pasang 'x' → 'twitter' karena twitter:x di NETWORK_TO_PLATFORM)
});

function toNetwork(platform) {
  const p = (platform || '').toLowerCase();
  return PLATFORM_TO_NETWORK[p] || p;
}

function toPlatform(network) {
  return NETWORK_TO_PLATFORM[(network || '').toLowerCase()] || network;
}

function formatError(err) {
  const data = err.response?.data;
  if (!data) return err.message;
  if (typeof data === 'string') return data;
  const rawMsg = data?.message ?? data?.error ?? '';
  const msg = typeof rawMsg === 'string' ? rawMsg : JSON.stringify(rawMsg).slice(0, 300);
  const details = data?.errors;
  if (details) {
    const s = typeof details === 'string' ? details : JSON.stringify(details).slice(0, 400);
    return msg ? `${msg} — ${s}` : s;
  }
  return msg || JSON.stringify(data).slice(0, 300) || err.message;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function groupAccountsByNetwork(socialAccountIds, allAccounts) {
  const idSet = new Set(socialAccountIds);
  const byNet = {};
  for (const a of allAccounts) {
    if (!idSet.has(a.id)) continue;
    const net = (a.network || 'unknown').toLowerCase();
    if (!byNet[net]) byNet[net] = [];
    byNet[net].push(a);
  }
  return byNet;
}

// ─── Accounts ────────────────────────────────────────────────────────────────

let blockedUntil = 0;

function retryDelay(header) {
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(header);
  return date > Date.now() ? date - Date.now() : 60000;
}

// Background polling and interactive publishing share the same API quota.
client.interceptors.response.use(undefined, err => {
  if (err.response?.status === 429) {
    const delay = retryDelay(err.response.headers?.['retry-after']);
    blockedUntil = Math.max(blockedUntil, Date.now() + delay);
  }
  throw err;
});

// Space out every PostForme request from this process — polling, manual
// refresh, feed checks, publish submissions, cancels and media uploads
// all draw from the same 32-per-60s budget, safely under PostForme's
// documented ~40/min limit.
const requestTimes = [];
let readQueue = Promise.resolve();

async function acquireReadSlot() {
  if (blockedUntil > Date.now()) throw accountLimitError();
  const last = requestTimes.at(-1);
  if (last !== undefined) {
    const spacing = last + 300 - performance.now();
    if (spacing > 0) await sleep(Math.ceil(spacing));
  }
  if (blockedUntil > Date.now()) throw accountLimitError();
  const now = performance.now();
  while (requestTimes.length && now - requestTimes[0] >= 60000) requestTimes.shift();
  if (requestTimes.length >= 32) {
    blockedUntil = Date.now() + Math.ceil(60000 - (now - requestTimes[0]));
    throw accountLimitError();
  }
  requestTimes.push(now);
}

// PostForme's rate limit counts every request, not just GETs — a burst of
// publish/cancel/media POSTs can exceed it on its own even while GETs stay
// under budget. Route every method through the same shared slot so the
// limiter reflects total traffic, not just reads. Throwing here happens
// before the request is ever dispatched, so it is always safe to retry —
// never an ambiguous "maybe sent" state.
client.interceptors.request.use(async config => {
  const slot = readQueue.then(acquireReadSlot);
  readQueue = slot.catch(() => {});
  await slot;
  return config;
});

function accountLimitError() {
  const retrySeconds = Math.max(1, Math.ceil((blockedUntil - Date.now()) / 1000));
  return Object.assign(new Error('PostForme 429 — tunggu ' + retrySeconds + ' detik'), {
    code: 'POSTFORME_ACCOUNTS_LIMIT', retrySeconds,
  });
}

async function readPage(path, config, refresh) {
  for (;;) {
    try {
      return await client.get(path, config);
    } catch (err) {
      if (err.response?.status !== 429 && err.code !== 'POSTFORME_ACCOUNTS_LIMIT') throw err;
      const limited = accountLimitError();
      if (!refresh || refresh.remaining === 0 || blockedUntil > refresh.deadline) throw limited;
      refresh.remaining--;
      await refresh.onWait(limited.retrySeconds);
      await sleep(Math.max(0, blockedUntil - Date.now()) + 250);
    }
  }
}

export function getCachedAccounts() {
  return loadAccounts(ACCOUNTS_CACHE_TTL_MS);
}

export function listSocialAccounts() {
  return loadAccounts(60000);
}

async function loadAccounts(maxAge) {
  if (_accountsCache && Date.now() - _accountsCacheTime < maxAge) {
    return _accountsCache;
  }
  if (_accountsInflight) return _accountsInflight;
  _accountsInflight = fetchAccounts()
    .then((data) => {
      _accountsCache = data;
      _accountsCacheTime = Date.now();
      _accountsInflight = null;
      return data;
    })
    .catch((err) => {
      _accountsInflight = null;
      throw err;
    });
  return _accountsInflight;
}

/**
 * Ambil semua akun dari post result cache yang punya URL dan network tertentu.
 * Dipakai untuk /fixlinks pada platform yang feed-nya tidak tersedia (mis. X).
 * @param {string} network  — 'x' atau 'twitter'
 * @param {string} [sinceDate]  — 'YYYY-MM-DD' WIB, filter berdasarkan savedAt (opsional)
 * @returns {Array<{ username: string, url: string, platformPostId: string|null }>}
 */
export function getCachedPostResultsByNetwork(network, sinceDate) {
  const nets = new Set(network === 'x' || network === 'twitter' ? ['x','twitter'] : [network]);
  const sinceMs = sinceDate
    ? new Date(sinceDate + 'T00:00:00+07:00').getTime()
    : 0;
  /** @type {Map<string, { url: string, platformPostId: string|null }>} */
  const byUsername = new Map();
  for (const { post, savedAt } of _postResultCache.values()) {
    if (sinceMs && savedAt < sinceMs) continue;
    for (const acc of (post?.socialAccounts || [])) {
      if (!nets.has((acc.network || '').toLowerCase())) continue;
      // PostForme kadang mengembalikan '/user/status/ID' (placeholder, bukan username asli)
      const rawUrl = acc.url || '';
      const url = (rawUrl && !/\/user\/status\//i.test(rawUrl))
        ? rawUrl
        : buildLivePostUrl_(acc.network, acc.username, acc.platformPostId);
      if (!url) continue;
      const uname = (acc.username || '').replace(/^@/, '').toLowerCase();
      if (!uname) continue;
      if (!byUsername.has(uname)) {
        byUsername.set(uname, { url, platformPostId: acc.platformPostId ?? null });
      }
    }
  }
  return [...byUsername.entries()].map(([username, v]) => ({ username, ...v }));
}

function buildLivePostUrl_(network, username, platformPostId) {
  if (!platformPostId) return '';
  const handle = (username || '').replace(/^@/, '').trim();
  if (network === 'x' || network === 'twitter') {
    return handle
      ? `https://x.com/${encodeURIComponent(handle)}/status/${platformPostId}`
      : `https://x.com/i/web/status/${platformPostId}`;
  }
  return '';
}

export function invalidateAccountsCache() {
  _accountsCache = null;
  _accountsCacheTime = 0;
}

async function fetchAccounts() {
  const PAGE_LIMIT = 100;
  const MAX_PAGES = 25;
  /** @type {any[]} */
  const allRaw = [];
  let currentOffset = 0;

  const deadline = Date.now() + 130000;
  for (let page = 1; page <= MAX_PAGES; page++) {
    let res;
    const params = { limit: PAGE_LIMIT, offset: currentOffset };

    for (let attempt = 0; attempt < 3; attempt++) {
      while (blockedUntil > Date.now()) {
        const wait = blockedUntil - Date.now();
        if (blockedUntil > deadline || wait > 65000) throw accountLimitError();
        await sleep(wait);
      }
      try {
        res = await client.get('/v1/social-accounts', { params });
        break;
      } catch (err) {
        const status = err.response?.status ?? 0;
        if (err.code === 'POSTFORME_ACCOUNTS_LIMIT') throw err;
        if (status === 429) {
          if (attempt === 2) throw accountLimitError();
          continue;
        }
        const detail = formatError(err);
        log.error({ status, detail }, `[PostForme] listSocialAccounts error (${status}): ${detail}`);
        throw new Error(`PostForme listSocialAccounts gagal (${status}): ${detail}`);
      }
    }
    const body = res.data;
    const pageItems = Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body)
        ? body
        : body?.items ?? body?.accounts ?? [];

    if (!pageItems.length) break;

    allRaw.push(...pageItems);

    // PostForme pakai offset-based pagination via meta.next / meta.total
    const meta = body?.meta;
    const total = meta?.total ?? null;
    if (total !== null && allRaw.length >= total) break;
    if (!meta?.next) break; // tidak ada halaman berikutnya
    if (pageItems.length < PAGE_LIMIT) break; // halaman terakhir

    currentOffset += pageItems.length;
  }

  // Dedup di akhir — berdasarkan id yang sudah di-map, bukan raw field
  log.info({ total: allRaw.length }, '[PostForme] listSocialAccounts — total sebelum dedup');

  // PostForme mungkin tidak punya status filter — ambil semua, filter yg tidak disconnected
  const connected = allRaw.filter((a) => {
    const s = (a.status || '').toLowerCase();
    return s !== 'disconnected' && s !== 'revoked' && s !== 'error';
  });

  log.info({ connected: connected.length }, '[PostForme] listSocialAccounts — connected');

  // Log semua nilai platform unik — bantu debug kalau ada nama platform tidak dikenal
  const platformCounts = {};
  for (const a of allRaw) {
    const p = String(a.platform ?? a.type ?? a.provider ?? '').toLowerCase() || '(kosong)';
    platformCounts[p] = (platformCounts[p] || 0) + 1;
  }
  log.info({ platformCounts }, '[PostForme] listSocialAccounts — platform counts dari raw API');

  let identityChanged = false;
  for (const a of allRaw) {
    const id = String(a.id ?? '');
    const network = toNetwork(a.platform ?? a.type ?? a.provider ?? '');
    const username = a.username ?? a.name ?? a.handle ?? a.display_name ?? '';
    if (!id || !network || !username) continue;
    const prev = _identityCache.get(id);
    if (prev?.network !== network || prev?.username !== username) {
      _identityCache.set(id, { network, username });
      identityChanged = true;
    }
  }
  if (identityChanged) _saveIdentityCacheToDisk();

  const mapped = connected
    .map((a) => {
      const network = toNetwork(a.platform ?? a.type ?? a.provider ?? '');
      const pageId = network === 'facebook'
        ? (a.page_id ?? a.pageId ?? a.user_id ?? a.platform_id ?? a.external_id ?? null)
        : (a.page_id ?? a.pageId ?? null);
      const externalId = String(a.external_id ?? a.platform_id ?? a.provider_id ?? '');
      return {
        id: String(a.id ?? ''),
        externalId: externalId || undefined,
        network,
        username: a.username ?? a.name ?? a.handle ?? a.display_name ?? '',
        // handle: TikTok real username (bisa berbeda dari display name yang ada spasi)
        handle: a.handle ?? null,
        pageId,
      };
    })
    .filter((a) => a.id);

  // Dedup by id — jaga kalau API mengembalikan akun yang sama di beberapa halaman
  const seenIds = new Set();
  return mapped.filter((a) => {
    if (seenIds.has(a.id)) return false;
    seenIds.add(a.id);
    return true;
  });
}

// ─── Media ───────────────────────────────────────────────────────────────────

/**
 * Upload media ke PostForme — 3 langkah: create-upload-url → PUT binary → pakai media_url
 * @param {{ buffer: Buffer, filename: string, mimeType: string }} file
 * @returns {Promise<{ id: string, url: string, filename: string, mimeType: string }>}
 */
export async function uploadMediaBuffer({ buffer, filename, mimeType }) {
  // Step 1: minta signed upload URL — retry pada rate limit (429) & error upstream transien (502/503/504/bad_gateway)
  let createRes;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      createRes = await client.post('/v1/media/create-upload-url', {
        filename,
        content_type: mimeType,
        size: buffer.length,
      });
      break;
    } catch (err) {
      const status = err.response?.status;
      const isLimiter = err.code === 'POSTFORME_ACCOUNTS_LIMIT';
      const isRateLimit = isLimiter || status === 429 || String(err.response?.data?.code ?? '').includes('rate_limit');
      const isTransient =
        status === 502 || status === 503 || status === 504 ||
        err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'ECONNABORTED' ||
        /bad_gateway|frontline:upstream/.test(String(err.response?.data ?? ''));
      if ((isRateLimit || isTransient) && attempt < 3) {
        const retryAfter = isLimiter
          ? err.retrySeconds
          : isRateLimit
            ? Number(err.response?.headers?.['retry-after'] || 10) * (attempt + 1)
            : 5 * (attempt + 1);
        log.warn({ attempt, retryAfter, transient: isTransient }, '[PostForme] create-upload-url gagal sementara — retry');
        await sleep(retryAfter * 1000);
        continue;
      }
      throw new Error(`Upload media gagal: ${formatError(err)}`);
    }
  }
  const raw = createRes.data;
  const meta = raw?.data ?? raw;
  log.info({ meta }, '[PostForme] create-upload-url response');

  const uploadUrl = meta?.upload_url ?? meta?.uploadUrl ?? meta?.signed_url;
  if (!uploadUrl) throw new Error('PostForme: tidak mendapat upload_url dari API');

  // Step 2: PUT binary ke signed URL — retry pada 524/timeout (Cloudflare proxy)
  for (let putAttempt = 0; putAttempt < 3; putAttempt++) {
    try {
      await axios.put(uploadUrl, buffer, {
        headers: { 'Content-Type': mimeType },
        timeout: 300_000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
      });
      break;
    } catch (putErr) {
      const putStatus = putErr.response?.status;
      const isRetryable =
        putStatus === 524 || putStatus === 502 || putStatus === 503 || putStatus === 504 ||
        putErr.code === 'ECONNRESET' || putErr.code === 'ETIMEDOUT' || putErr.code === 'ECONNABORTED';
      if (isRetryable && putAttempt < 2) {
        log.warn({ attempt: putAttempt + 1, status: putStatus, code: putErr.code }, '[PostForme] PUT media timeout — retry');
        await sleep(5000 * (putAttempt + 1));
        continue;
      }
      throw new Error(`Upload binary ke signed URL gagal: ${putErr.message}`);
    }
  }

  // Coba semua kemungkinan field URL dari PostForme
  const mediaUrl =
    meta?.media_url ??
    meta?.url ??
    meta?.file_url ??
    meta?.public_url ??
    meta?.cdn_url ??
    meta?.asset_url ??
    '';

  log.info({ filename, mimeType, bytes: buffer.length, mediaUrl }, '[PostForme] Media uploaded');

  if (!mediaUrl) {
    log.warn({ meta }, '[PostForme] media URL kosong — cek field response di atas');
  }

  return {
    id: meta?.id ?? mediaUrl ?? filename,
    url: mediaUrl,
    filename,
    mimeType,
  };
}

async function resolveMediaBytes(mediaFile) {
  if (mediaFile.buffer) {
    return {
      buffer: mediaFile.buffer,
      mimeType: mediaFile.mimeType || 'application/octet-stream',
      name: mediaFile.name || 'media.bin',
    };
  }
  if (mediaFile.id) return downloadFile(mediaFile.id);
  throw new Error(`Media "${mediaFile.name || 'file'}" tidak punya data.`);
}

async function uploadMediaFromDrive(driveFile) {
  const { buffer, mimeType, name } = await resolveMediaBytes(driveFile);
  const filename = name.includes('.') ? name : `${name}.bin`;
  return uploadMediaBuffer({ buffer, filename, mimeType });
}

/**
 * Upload semua media yang dibutuhkan untuk publish.
 * Returns { mediaUrls, imageToVideoNetworks, imageToVideoSilent, tiktokNormalized }
 * — interface sama seperti woopsocial agar bot.js bisa pakai keduanya.
 */
export async function uploadMediaForTargets(driveMediaFiles, socialAccountIds, opts = {}) {
  const { carouselMode = false, preUploadedUrls = null } = opts;
  const allAccounts = await listSocialAccounts();
  const byNet = groupAccountsByNetwork(socialAccountIds, allAccounts);
  const networks = Object.keys(byNet);

  // Fill-up re-use: kalau caller sudah punya URL PostForme dari upload sebelumnya,
  // skip semua proses upload dan langsung pakai URL tersebut.
  if (preUploadedUrls?.length) {
    const allAccounts2 = await getCachedAccounts();
    const byNet2 = groupAccountsByNetwork(socialAccountIds, allAccounts2);
    const mediaItems = preUploadedUrls.map((url, i) => ({ id: `pf_reuse_${i}`, url }));
    const byNetwork = {};
    for (const net of Object.keys(byNet2)) { byNetwork[net] = mediaItems; }
    return { byNetwork, imageToVideoNetworks: [], imageToVideoSilent: false, tiktokNormalized: null };
  }

  const hasVideo = driveMediaFiles.some((f) => f.mimeType?.startsWith('video/'));
  const images = driveMediaFiles.filter((f) => f.mimeType?.startsWith('image/'));
  // Carousel mode: upload gambar langsung tanpa konversi ke video
  const convertNetworks = carouselMode
    ? []
    : networksNeedingImageToVideo(networks, hasVideo, images.length > 0);

  let imageToVideoSilent = false;
  let mediaUrls = [];
  let tiktokNormalized = null;

  if (convertNetworks.length) {
    if (!images.length) {
      throw new Error('Platform terpilih butuh video, atau gambar + musik latar (assets/audio/).');
    }
    const primaryNet = convertNetworks.includes('youtube') ? 'youtube' : convertNetworks[0];
    const video = await convertDriveImagesToSocialVideo(images, primaryNet);
    if (video.silent) imageToVideoSilent = true;
    const item = await uploadMediaBuffer({
      buffer: video.buffer,
      filename: video.name,
      mimeType: video.mimeType,
    });
    mediaUrls = [item.url];
    log.info({ networks: convertNetworks }, `[Image→Video] PostForme video untuk: ${convertNetworks.join(', ')}`);
  } else if (driveMediaFiles.length) {
    const hasTikTok = networks.includes('tiktok');
    let filesToUpload = driveMediaFiles;

    if (hasTikTok && hasVideo) {
      filesToUpload = await Promise.all(
        driveMediaFiles.map(async (f) => {
          if (!f.mimeType?.startsWith('video/')) return f;
          if (!f.buffer && !f.id) return f; // Telegram upload yang buffernya sudah di-clear — skip normalisasi
          const resolved = f.buffer
            ? { buffer: f.buffer, mimeType: f.mimeType, name: f.name }
            : await downloadFile(f.id);
          const normalized = await normalizeVideoForTikTok(
            resolved.buffer,
            resolved.name || f.name || 'video.mp4'
          );
          tiktokNormalized = { buffer: normalized.buffer, name: normalized.name };
          return { ...f, buffer: normalized.buffer, name: normalized.name, mimeType: normalized.mimeType };
        })
      );
    }

    for (const file of filesToUpload) {
      const item = await uploadMediaFromDrive(file);
      mediaUrls.push(item.url);
    }
  }

  // Bangun byNetwork dengan format sama seperti woopsocial agar bot.js kompatibel
  const allAccounts2 = await getCachedAccounts();
  const byNet2 = groupAccountsByNetwork(socialAccountIds, allAccounts2);
  const mediaItems = mediaUrls.map((url, i) => ({ id: `pf_${i}`, url }));
  const byNetwork = {};
  for (const net of Object.keys(byNet2)) {
    byNetwork[net] = mediaItems;
  }

  return {
    byNetwork,
    imageToVideoNetworks: convertNetworks,
    imageToVideoSilent,
    tiktokNormalized,
  };
}

// ─── Publish ─────────────────────────────────────────────────────────────────

/**
 * Publish konten ke beberapa akun via PostForme.
 * @param {{
 *   baseCaption: string,
 *   captionsByNetwork?: Record<string,string>,
 *   mediaUrls?: string[],
 *   scheduledAt?: string|null,
 *   socialAccountIds: string[],
 * }} opts
 * @returns {Promise<{ postIds: string[], results: Array<object> }>}
 */
export async function publishBulk({
  baseCaption,
  captionsByNetwork: captionsByNetworkIn,
  mediaUrls: mediaUrlsIn,
  mediaByNetwork,       // dari bot.js (format woopsocial)
  scheduledAt,
  socialAccountIds,
  // parameter woopsocial-specific — diabaikan
  youtubeFields: _yf,
  tiktokVideoBuffer: _tvb,
  tiktokVideoName: _tvn,
}) {
  const batches = await planPostformeBatches({
    baseCaption, captionsByNetwork: captionsByNetworkIn, mediaUrls: mediaUrlsIn,
    mediaByNetwork, scheduledAt, socialAccountIds,
  });
  const postIds = [];
  const results = [];
  for (const batch of batches) {
    await sleep(batch.delayMs);
    const postId = await sendPostformeBatch(batch);
    postIds.push(postId);
    results.push(...batch.accounts.map(a => ({ accountId: a.id, network: a.network,
      username: a.username, status: 'pending', postId })));
  }
  return { postIds, results, accountCount: results.length, batchCount: batches.length };
}

export async function planPostformeBatches({ baseCaption, captionsByNetwork, mediaUrls,
  mediaByNetwork, scheduledAt, socialAccountIds, staggerMs = 0, accounts }) {
  const byNet = groupAccountsByNetwork(socialAccountIds, accounts ?? await getCachedAccounts());
  const networks = Object.keys(byNet);
  if (Object.values(byNet).flat().length !== new Set(socialAccountIds).size) {
    throw new Error('Sebagian target PostForme tidak ditemukan. Periksa pilihan akun.');
  }
  const captions = captionsByNetwork || buildCaptionsByNetwork(baseCaption, networks);
  const batches = [];
  const start = Date.now();
  for (const [index, net] of networks.entries()) {
    const group = byNet[net];
    const caption = captions[net] || baseCaption;
    const count = Math.ceil(group.length / 5);
    const variants = await generateCaptionVariations(caption, count).catch(() => []);
    const urls = mediaUrls ?? (mediaByNetwork?.[net] ?? []).map(m => m.url).filter(Boolean);
    const schedule = scheduledAt || (staggerMs && index ? new Date(start + index * staggerMs).toISOString() : null);
    for (let i = 0; i < count; i++) {
      const accounts = group.slice(5 * i, 5 * i + 5).map(({ id, network, username }) => ({ id, network, username }));
      batches.push({
        accounts,
        delayMs: net === 'tiktok' && i > 0 ? 60_000 : batches.length ? 300 : 0,
        payload: {
          caption: variants[i] ?? caption,
          social_accounts: accounts.map(a => a.id),
          ...(urls.length ? { media: urls.map(url => ({ url })) } : {}),
          ...(schedule ? { scheduled_at: new Date(schedule).toISOString() } : {}),
        },
      });
    }
  }
  return batches;
}

export async function lookupPostByReference(reference) {
  const { data } = await client.get('/v1/social-posts', { params: { external_id: reference, limit: 2 } });
  const items = Array.isArray(data?.data) ? data.data : data;
  if (!Array.isArray(items) || data?.meta?.next || Number(data?.meta?.total) > 1) return null;
  const matches = items.filter(p => p.external_id === reference && p.id);
  return matches.length === 1 ? String(matches[0].id) : null;
}

export async function sendPostformeBatch({ accounts, payload }) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await client.post('/v1/social-posts', payload);
    } catch (err) {
      const status = err.response?.status;
      const isLimiter = err.code === 'POSTFORME_ACCOUNTS_LIMIT';
      if ((status === 429 || isLimiter) && attempt < 2) {
        const waitMs = isLimiter
          ? err.retrySeconds * 1000
          : 1000 * (Number(err.response.headers?.['retry-after']) || 5);
        await sleep(waitMs);
        continue;
      }
      // Thrown by our own limiter before the request was ever sent — never
      // ambiguous, so preserve .code/.retrySeconds for callers instead of
      // flattening it into an opaque, unrecognized error.
      if (isLimiter) throw err;
      const failure = new Error(formatError(err));
      failure.rejected = [400, 401, 403, 404, 413, 422, 429].includes(status);
      throw failure;
    }
    const postId = String((response.data?.data ?? response.data)?.id ?? '');
    if (!postId) throw new Error('Respons PostForme tanpa post ID');
    const post = { ...buildCachedPost(postId, accounts), caption: payload.caption || '',
      scheduledAt: payload.scheduled_at || new Date(Date.now()).toISOString() };
    _postResultCache.set(postId, { post, savedAt: Date.now() });
    _saveCacheToDisk();
    return postId;
  }
}

const feedChecks = new Map();
const FEED_CHECK_DELAY = 3 * 60_000;

async function verifyTikTokResult(postId, account) {
  const network = account.network || _postResultCache.get(postId)?.post?.socialAccounts?.find(a => a.id === account.id)?.network;
  const published = account.status === 'published';
  const ambiguous = needsTikTokVerification(network, account.error, account._rawDetails);
  if (!published && !ambiguous && isDefinitiveTikTokFailure(account.error, account._rawDetails)) {
    account = { ...account, error: describeDefinitiveTikTokFailure(account._rawDetails) || account.error };
  }
  if (account._rawDetails) { account = { ...account }; delete account._rawDetails; }
  if (network !== 'tiktok' && !ambiguous) return account;
  const direct = String(account.url || '').match(/^https:\/\/(?:www\.|m\.)?tiktok\.com\/(?:@[^/?#]+\/)?(?:video|photo)\/(\d+)(?:[/?#]|$)/i);
  // A publish operation ID, even if numeric, cannot identify a public video.
  account = { ...account, network: network || 'tiktok', platformPostId: direct?.[1] || null, url: direct ? account.url : '' };
  const cached = _postResultCache.get(postId)?.post?.socialAccounts?.find(a => a.id === account.id && a.feedConfirmed);
  if (cached) return cached;
  const awaitingResult = ['pending', 'unknown'].includes(account.status);
  if ((published && direct) || (!published && !ambiguous && !awaitingResult)) return account;
  const key = JSON.stringify([postId, account.id]);
  const uncertain = ambiguous && !published ? { ...account, status: 'unknown' } : account;
  if (!account.id || !postId) return uncertain;
  const now = Date.now();
  if (blockedUntil > now) return uncertain;
  const next = feedChecks.get(key);
  if ((!published && next == null) || next > now) {
    if (next == null) feedChecks.set(key, now + FEED_CHECK_DELAY);
    return uncertain;
  }
  feedChecks.set(key, now + FEED_CHECK_DELAY);
  const submitted = _postResultCache.get(postId)?.post;
  const url = matchTikTokFeed(await getAccountFeed(account.id), postId, account,
    { caption: submitted?.caption, scheduledAt: Date.parse(submitted?.scheduledAt || '') });
  if (!url) return uncertain;
  const confirmed = { ...account, status: 'published', url, platformPostId: url.match(/\/(?:video|photo)\/(\d+)/i)[1], feedConfirmed: true };
  const prior = _postResultCache.get(postId)?.post || { id: postId, socialAccounts: [] };
  const socialAccounts = prior.socialAccounts.filter(a => a.id !== account.id).concat(confirmed);
  _postResultCache.set(postId, { post: { ...prior, socialAccounts, accountStatusesVerified: true,
    status: aggregateStatus(socialAccounts) }, savedAt: Date.now() });
  _saveCacheToDisk();
  feedChecks.delete(key);
  return confirmed;
}

function aggregateStatus(accounts) {
  if (!accounts.length || accounts.some(a => ['pending','unknown'].includes(a.status))) return 'pending';
  return accounts.every(a => a.status === 'failed') ? 'failed' : 'published';
}

// ─── Post status ─────────────────────────────────────────────────────────────

function normalizePost(raw) {
  if (!raw) return null;
  const status = (raw.status || '').toLowerCase();
  const results = raw.results ?? raw.post_results ?? raw.accounts ?? [];

  const socialAccounts = results.map((r) => {
    const rawStatus = (r.status || '').toLowerCase();
    const normalStatus =
      r.success === true || rawStatus === 'success' || rawStatus === 'published'
        ? 'published'
        : r.success === false || r.error || rawStatus === 'failed' || rawStatus === 'error'
          ? 'failed'
          : 'pending';
    return {
      id: String(r.social_account_id ?? r.account_id ?? r.id ?? ''),
      network: toNetwork(r.platform ?? r.network ?? ''),
      username: r.username ?? r.account_username ?? r.name ?? '',
      status: normalStatus,
      platformPostId: r.platform_post_id ?? r.platformPostId ?? r.external_id ?? null,
      url: r.post_url ?? r.url ?? r.link ?? '',
      error: r.error ?? r.message ?? null,
    };
  });

  const normalStatus =
    status === 'success' || status === 'processed' || status === 'published'
      ? 'published'
      : status === 'failed' || status === 'error'
        ? 'failed'
        : 'pending';

  return {
    id: String(raw.id ?? ''),
    status: normalStatus,
    socialAccounts,
    caption: raw.caption ?? '',
    scheduledAt: raw.scheduled_at ?? null,
  };
}

/**
 * Ambil hasil publish per-akun untuk banyak postId sekaligus (batch).
 * Mengembalikan Map<postId, socialAccounts[]>.
 * @param {string[]} postIds
 * @returns {Promise<Map<string, Array<{id,network,username,status,platformPostId,url,error}>>>}
 */
export async function getPostResultsBatch(postIds, refresh) {
  const ids = (postIds || []).filter(Boolean);
  if (!ids.length) return new Map();
  try {
    const PAGE_SIZE = 100; // PostForme max limit=100
    const CHUNK_SIZE = 20; // NestJS terima repeated key: post_id=val1&post_id=val2
    const paramsSerializer = (params) => {
      const parts = [];
      for (const [k, v] of Object.entries(params)) {
        if (Array.isArray(v)) {
          // NestJS style: post_id=val1&post_id=val2 (tanpa brackets)
          for (const val of v) parts.push(`${k}=${encodeURIComponent(val)}`);
        } else {
          parts.push(`${k}=${encodeURIComponent(v)}`);
        }
      }
      return parts.join('&');
    };

    const allItems = [];
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      let offset = 0;
      let previousPage;
      try {
        for (;;) {
          const { data } = await readPage('/v1/social-post-results', {
            params: { post_id: chunk, limit: PAGE_SIZE, offset }, paramsSerializer,
          }, refresh);
          const items = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
          const signature = items.map(r => [r.id, r.post_id, r.social_account_id].join('/')).join('|');
          if (!items.length || signature === previousPage) break;
          previousPage = signature;
          allItems.push(...items.filter(r => chunk.includes(String(r.post_id))));
          offset += items.length;
          if (data?.meta?.total != null && offset >= data.meta.total) break;
          if (!data?.meta?.next && items.length < PAGE_SIZE) break;
        }
      } catch (err) {
        if (![400, 404].includes(err.response?.status)) throw err;
        log.warn({size:chunk.length, status:err.response.status}, '[PostForme] Hasil belum tersedia');
      }
    }

    if (!allItems.length) {
      // API tidak punya hasil — cek cache disk (PostForme hapus data setelah diproses)
      const fromCache = new Map();
      for (const id of ids) {
        const entry = _postResultCache.get(id);
        if (entry?.post?.socialAccounts?.length) {
          fromCache.set(id, await Promise.all(entry.post.socialAccounts.map(a => verifyTikTokResult(id, a))));
        }
      }
      if (fromCache.size > 0) {
        log.info({ count: fromCache.size, total: ids.length }, '[PostForme] getPostResultsBatch kosong — pakai cache disk');
        return fromCache;
      }
      return new Map();
    }

    const accts = await getCachedAccounts();
    const acctMap = new Map(accts.map((a) => [a.id, a]));

    /** @type {Map<string, Array>} */
    const byPostId = new Map();
    for (const r of allItems) {
      const pid = String(r.post_id ?? '');
      if (!ids.includes(pid)) continue;
      if (!byPostId.has(pid)) byPostId.set(pid, []);
      const acct = acctMap.get(String(r.social_account_id ?? ''));
      const identity = acct ? null : getAccountIdentity(r.social_account_id);
      const status = r.success === true ? 'published' : (r.success === false || r.error) ? 'failed' : 'pending';
      byPostId.get(pid).push(await verifyTikTokResult(pid, {
        id: String(r.social_account_id ?? ''),
        network: acct?.network || identity?.network || toNetwork(r.platform ?? r.network ?? ''),
        username: acct?.username ?? identity?.username ?? '',
        status,
        platformPostId: r.platform_data?.id ?? r.platform_post_id ?? null,
        url: r.platform_data?.url ?? r.post_url ?? r.url ?? r.link ?? '',
        error: r.error ?? null,
        _rawDetails: r.details ?? null,
      }));
    }
    // Deduplikasi per post: satu entri per social_account_id (ambil status terbaik)
    // API bisa mengembalikan akun yang sama berkali-kali via pagination
    // Tiebreaker saat status sama: pilih entry yang punya url/platformPostId
    const _rank = { published: 4, unknown: 3, failed: 2, pending: 1 };
    for (const [pid, accList] of byPostId) {
      const best = new Map();
      for (const acc of accList) {
        const key = acc.id || `${acc.network}:${acc.username}`;
        const existing = best.get(key);
        const newRank = _rank[acc.status] ?? 1;
        const oldRank = existing ? (_rank[existing.status] ?? 1) : -1;
        const newHasUrl = !!(acc.url || acc.platformPostId);
        const oldHasUrl = !!(existing?.url || existing?.platformPostId);
        if (!existing || newRank > oldRank || (newRank === oldRank && newHasUrl && !oldHasUrl)) {
          best.set(key, acc);
        }
      }
      byPostId.set(pid, [...best.values()]);
    }

    // Untuk postId yang tidak ada di hasil API, tambahkan dari cache disk
    for (const id of ids) {
      if (!byPostId.has(id)) {
        const entry = _postResultCache.get(id);
        if (entry?.post?.socialAccounts?.length) {
          byPostId.set(id, await Promise.all(entry.post.socialAccounts.map(a => verifyTikTokResult(id, a))));
        }
      }
    }
    return byPostId;
  } catch (err) {
    // Preserve 429 so /refresh does not fan out into one GET per post.
    if (err.response?.status === 429 || err.code === 'POSTFORME_ACCOUNTS_LIMIT') throw err;
    log.warn({ postIds, err: err.message }, `[PostForme] getPostResultsBatch gagal: ${err.message}`);
    return new Map();
  }
}

/**
 * Ambil hasil publish per-akun dari endpoint khusus (tidak dihapus PostForme).
 * Mengembalikan socialAccounts dengan platformPostId dan url yang benar.
 * @param {string} postId
 * @returns {Promise<Array<{id,network,username,status,platformPostId,url,error}>>}
 */
export async function getPostResults(postId) {
  try {
    const res = await client.get('/v1/social-post-results', {
      params: { post_id: postId, limit: 100 },
    });
    const body = res.data;
    const items = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    if (!items.length) return [];

    // Cross-reference dengan account cache untuk username & network
    const accts = await getCachedAccounts();
    const acctMap = new Map(accts.map((a) => [a.id, a]));
    // Secondary: external_id / platform_id fallback (kalau social_account_id pakai format berbeda)
    const acctByExternal = new Map(accts.filter((a) => a.externalId).map((a) => [a.externalId, a]));

    let mismatches = 0;
    const mapped = items.filter(r => !r.post_id || String(r.post_id) === String(postId)).map((r) => {
      const sid = String(r.social_account_id ?? '');
      const acct = acctMap.get(sid) ?? acctByExternal.get(sid);
      if (!acct) mismatches++;
      const identity = acct ? null : getAccountIdentity(sid);
      const status = r.success === true ? 'published' : (r.success === false || r.error) ? 'failed' : 'pending';
      return {
        id: sid,
        network: acct?.network || identity?.network || toNetwork(r.platform ?? r.network ?? ''),
        username: acct?.username ?? identity?.username ?? r.username ?? r.account_username ?? '',
        status,
        platformPostId: r.platform_data?.id ?? r.platform_post_id ?? null,
        url: r.platform_data?.url ?? r.post_url ?? r.url ?? r.link ?? '',
        error: r.error ?? null,
        _rawDetails: r.details ?? null,
      };
    });
    if (mismatches > 0) {
      log.warn({
        postId,
        total: items.length,
        mismatches,
        sampleSocialIds: items.slice(0, 3).map((r) => r.social_account_id),
        sampleCacheIds: accts.slice(0, 3).map((a) => a.id),
      }, '[PostForme] getPostResults: social_account_id tidak cocok dengan cache — username/network mungkin kosong');
    }
    return Promise.all(mapped.map(a => verifyTikTokResult(postId, a)));
  } catch (err) {
    log.warn({ postId, err: err.message }, `[PostForme] getPostResults gagal: ${err.message}`);
    return [];
  }
}

export async function getPost(postId) {
  try {
    const res = await client.get(`/v1/social-posts/${postId}`);
    const body = res.data?.data ?? res.data;
    const post = normalizePost(body);

    if (post) {
      const submitted = _postResultCache.get(postId)?.post;
      post.caption ||= submitted?.caption || '';
      post.scheduledAt ||= submitted?.scheduledAt || body.created_at || null;
      post.socialAccounts = await Promise.all(post.socialAccounts.map(a => verifyTikTokResult(postId, a)));
      post.accountStatusesVerified = true;
    }

    // Jika socialAccounts kosong (PostForme masih memproses / belum hapus post),
    // coba getPostResults untuk ambil hasil nyata per-akun
    if (post && (!post.socialAccounts.length || post.socialAccounts.some(a => a.status === 'failed' && (!a.network || a.network === 'tiktok')))) {
      const results = await getPostResults(postId).catch(() => []);
      if (results.length > 0) {
        log.info({ postId, count: results.length }, '[PostForme] getPost socialAccounts kosong — dapat hasil dari getPostResults');
        const byId = new Map(post.socialAccounts.map(a => [a.id, a]));
        for (const a of results) byId.set(a.id, a);
        const socialAccounts = [...byId.values()];
        const enrichedPost = { ...post, socialAccounts, status: aggregateStatus(socialAccounts) };
        _postResultCache.set(postId, { post: enrichedPost, savedAt: Date.now() });
        _saveCacheToDisk();
        return enrichedPost;
      }
    }

    // Update cache hanya jika API mengembalikan socialAccounts nyata — jangan overwrite
    // cache buildCachedPost yang bagus dengan response kosong (PostForme masih memproses)
    if (post && post.socialAccounts?.length > 0 && _postResultCache.has(postId)) {
      _postResultCache.set(postId, { post, savedAt: Date.now() });
      _saveCacheToDisk();
    }
    return post;
  } catch (err) {
    const status = err.response?.status;
    // PostForme menghapus post setelah diproses → 404 = sudah selesai diproses
    if (status === 404) {
      // Coba ambil hasil nyata dari /v1/social-post-results (endpoint persisten)
      const results = await getPostResults(postId).catch(() => []);
      if (results.length > 0) {
        log.info({ postId, count: results.length }, '[PostForme] getPost 404 — dapat hasil nyata dari getPostResults');
        const post = {
          id: postId,
          accountStatusesVerified: true, status: aggregateStatus(results),
          socialAccounts: results,
          caption: _postResultCache.get(postId)?.post?.caption || '',
          scheduledAt: _postResultCache.get(postId)?.post?.scheduledAt || null,
        };
        _postResultCache.set(postId, { post, savedAt: Date.now() });
        _saveCacheToDisk();
        return post;
      }
      // Fallback ke cache buildCachedPost
      const entry = _postResultCache.get(postId);
      if (entry) {
        log.info({ postId }, '[PostForme] getPost 404 — pakai cache (post sudah diproses)');
        const cached = entry.post ?? entry;
        const socialAccounts = await Promise.all(cached.socialAccounts.map(a => verifyTikTokResult(postId, a)));
        return { ...cached, socialAccounts, status: aggregateStatus(socialAccounts) };
      }
    }
    if (status === 429 || err.code === 'POSTFORME_ACCOUNTS_LIMIT') throw accountLimitError();
    throw new Error(`PostForme getPost gagal: ${formatError(err)}`);
  }
}

export async function waitForPostsSettled(
  postIds,
  { maxWaitMs = 120_000, pollIntervalMs = 5_000, intervalMs, onProgress } = {}
) {
  if (!postIds?.length) return [];

  const interval = intervalMs ?? pollIntervalMs;
  const startMs = Date.now();
  const deadline = startMs + maxWaitMs;
  const latest = new Map();

  // Helper: ambil akun dari cache sebagai pending (PostForme masih memproses)
  const getCachePendingAccs = () =>
    postIds.flatMap((id) => {
      const entry = _postResultCache.get(id);
      return (entry?.post?.socialAccounts ?? []).map((a) => ({ ...a, status: 'pending' }));
    });

  // Post ID dengan hasil terminal untuk semua akun.
  const settledPids = new Set();

  while (Date.now() < deadline) {
    // Satu batch call untuk semua account results — ganti N individual getPostResults calls
    let batchResults = new Map();
    try {
      batchResults = await getPostResultsBatch(postIds.filter(id => !settledPids.has(id)));
    } catch (batchErr) {
      const bs = batchErr?.response?.status;
      log.warn({ status: bs }, '[PostForme] waitForPostsSettled batch error — tunggu interval');
      await sleep(interval);
      continue;
    }

    for (const pid of postIds) {
      if (settledPids.has(pid)) continue;
      const cached = _postResultCache.get(pid)?.post;
      const accounts = new Map((cached?.socialAccounts || []).map(a => [a.id, a]));
      for (const account of batchResults.get(pid) || []) {
        const previous = accounts.get(account.id);
        if (account.status !== 'pending' || !previous || previous.status === 'pending') {
          accounts.set(account.id, account);
        }
      }
      const socialAccounts = [...accounts.values()];
      const status = aggregateStatus(socialAccounts);
      const post = { ...cached, id: pid, status, socialAccounts, accountStatusesVerified: true };
      latest.set(pid, post);
      if (status !== 'pending') settledPids.add(pid);
      _postResultCache.set(pid, { post, savedAt: Date.now() });
    }
    _saveCacheToDisk();

    const allPosts = postIds.map((id) => latest.get(id) ?? null).filter(Boolean);
    const allAcc = allPosts.flatMap((p) => p?.socialAccounts ?? []);
    const reportAcc = allAcc.length > 0 ? allAcc : getCachePendingAccs();

    if (onProgress) {
      const toInfo = (a) => ({ username: a.username, network: a.network, error: a.error ?? null });
      onProgress({
        published: reportAcc.filter((a) => a.status === 'published').length,
        failed: reportAcc.filter((a) => a.status === 'failed').length,
        pending: reportAcc.filter((a) => ['pending','unknown'].includes(a.status)).length,
        total: reportAcc.length,
        elapsedMs: Date.now() - startMs,
        publishedAccounts: reportAcc.filter((a) => a.status === 'published').map(toInfo),
        failedAccounts: reportAcc.filter((a) => a.status === 'failed').map(toInfo),
        pendingAccounts: reportAcc.filter((a) => ['pending','unknown'].includes(a.status)).map(toInfo),
      });
    }

    if (postIds.every((id) => settledPids.has(id))) {
      return postIds.map((id) => latest.get(id)).filter(Boolean);
    }

    await sleep(interval);
  }

  // Timeout: kembalikan post terbaik, fallback ke cached post dengan status pending
  return postIds.map((id) => {
    const live = latest.get(id);
    if (live?.socialAccounts?.length) return live;
    const entry = _postResultCache.get(id);
    if (entry?.post) return entry.post;
    return live ?? null;
  }).filter(Boolean);
}

export async function cancelPost(postId) {
  try {
    await client.delete(`/v1/social-posts/${postId}`);
    return true;
  } catch (err) {
    log.warn({ postId, err: err.message }, `[PostForme] cancelPost gagal: ${err.message}`);
    return false;
  }
}

export async function listRecentPostIds({ daysBack = 1, date, refresh } = {}) {
  try {
    const since = new Date(Date.now() - Math.max(daysBack, 3) * 86_400_000).toISOString();
    const res = await readPage('/v1/social-posts', {
      params: { limit: 50, created_after: since },
    }, refresh);
    const body = res.data;
    const posts = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];

    if (date) {
      // PostForme API may ignore created_after — filter client-side by WIB calendar date
      const filtered = posts.filter((p) => {
        const ts = p.created_at || p.scheduled_at || p.published_at || p.updated_at || '';
        if (!ts) return true;
        const wibDay = new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
        return wibDay === date;
      });
      log.info({ date, total: posts.length, filtered: filtered.length }, '[PostForme] listRecentPostIds client-side date filter');
      return filtered.map((p) => String(p.id)).filter(Boolean);
    }

    return posts.map((p) => String(p.id)).filter(Boolean);
  } catch (err) {
    if (refresh && err.retrySeconds) throw err;
    return [];
  }
}

export async function fetchCaptionFromPostIds(postIds) {
  for (const id of postIds || []) {
    try {
      const post = await getPost(id);
      if (post?.caption) return post.caption;
    } catch { /* coba id berikutnya */ }
  }
  return '';
}

// ─── Analytics ───────────────────────────────────────────────────────────────

/**
 * Ambil feed + metrics untuk satu akun sosial.
 * @param {string} socialAccountId
 * @returns {Promise<{ metrics: object|null, feed: object[] }>}
 */
/**
 * Ambil feed recent posts untuk satu akun sosial.
 * Response: array of { platform_url, platform_post_id, caption, posted_at, social_post_id, ... }
 * @param {string} socialAccountId
 * @returns {Promise<object[]>}
 */
export async function getAccountFeed(socialAccountId) {
  try {
    const res = await client.get(`/v1/social-account-feeds/${socialAccountId}`, {
      params: { expand: 'metrics' },
    });
    const data = res.data?.data;
    return Array.isArray(data) ? data : [];
  } catch (err) {
    log.warn({ socialAccountId, err: err.message }, '[PostForme] getAccountFeed gagal');
    return [];
  }
}

/**
 * Ambil metrics untuk beberapa akun sekaligus (throttled).
 * @param {string[]} socialAccountIds
 * @returns {Promise<Map<string, { metrics: object|null, feed: object[] }>>}
 */
export async function getMultiAccountFeed(socialAccountIds) {
  const result = new Map();
  for (const id of socialAccountIds) {
    await sleep(400);
    result.set(id, await getAccountFeed(id));
  }
  return result;
}

function extractValidTikHandleFromLocation(loc) {
  const m = String(loc || '').match(/tiktok\.com\/@([^/?#]+)\/video\/(\d+)/i);
  if (!m) return null;
  const handle = m[1];
  if (!handle || handle.includes(' ') || handle.includes('%') || !/^[\x00-\x7F]+$/.test(handle)) return null;
  if (handle.toLowerCase() === 'username') return null;
  return `https://www.tiktok.com/@${handle}/video/${m[2]}`;
}

/**
 * Resolve URL TikTok format /video/{id} ke /@username/video/{id}.
 * Strategi berjenjang:
 *   1. Redirect check (Googlebot UA)
 *   2. TikTok oEmbed API (author_unique_id / author_url)
 *   3. Redirect check (Browser UA)
 * Return URL yang sudah ada @handle asli, atau null kalau gagal/diblokir.
 * @param {string} shortUrl
 * @returns {Promise<string|null>}
 */
export async function resolveTikTokVideoUrl(shortUrl, { timeout = 8000 } = {}) {
  if (!shortUrl || shortUrl.includes('/@')) return null;
  const vidMatch = shortUrl.match(/tiktok\.com\/video\/(\d+)/i);
  if (!vidMatch) return null;
  const videoId = vidMatch[1];

  // 1. Redirect check dengan Googlebot UA
  try {
    const res = await axios.get(shortUrl, {
      maxRedirects: 0,
      timeout,
      validateStatus: (s) => s >= 200 && s < 400,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
    });
    const resolved = extractValidTikHandleFromLocation(res.headers?.location);
    if (resolved) return resolved;
  } catch (err) {
    const resolved = extractValidTikHandleFromLocation(err.response?.headers?.location);
    if (resolved) return resolved;
  }

  // 2. Fallback: TikTok oEmbed API (tidak butuh redirect, jarang diblokir)
  try {
    const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(`https://www.tiktok.com/video/${videoId}`)}`;
    const res = await axios.get(oembedUrl, {
      timeout,
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' },
    });
    const data = res.data || {};
    let handle = String(data.author_unique_id || '').replace(/^@/, '').trim();
    if (!handle && data.author_url) {
      const m = String(data.author_url).match(/tiktok\.com\/@([^/?#]+)/i);
      if (m) handle = m[1];
    }
    if (handle && !handle.includes(' ') && !handle.includes('%') && /^[\x00-\x7F]+$/.test(handle) && handle.toLowerCase() !== 'username') {
      return `https://www.tiktok.com/@${handle}/video/${videoId}`;
    }
  } catch { /* lanjut ke fallback berikutnya */ }

  // 3. Fallback: Redirect check dengan Browser UA
  try {
    const res = await axios.get(shortUrl, {
      maxRedirects: 0,
      timeout,
      validateStatus: (s) => s >= 200 && s < 400,
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' },
    });
    const resolved = extractValidTikHandleFromLocation(res.headers?.location);
    if (resolved) return resolved;
  } catch (err) {
    const resolved = extractValidTikHandleFromLocation(err.response?.headers?.location);
    if (resolved) return resolved;
  }

  return null;
}

/**
 * Batch-resolve URL TikTok /video/{id} secara parallel (max 5 concurrent, timeout 6s/akun).
 * Return Map: shortUrl → resolvedUrl (atau shortUrl asli kalau gagal).
 * @param {string[]} urls
 * @returns {Promise<Map<string, string>>}
 */
export async function batchResolveTikTokUrls(urls) {
  const toResolve = urls.filter((u) => /tiktok\.com\/video\/\d+/i.test(u) && !u.includes('/@'));
  const result = new Map(urls.map((u) => [u, u]));
  if (!toResolve.length) return result;

  const CONCURRENCY = 5;
  const failed = [];

  for (let i = 0; i < toResolve.length; i += CONCURRENCY) {
    const batch = toResolve.slice(i, i + CONCURRENCY);
    const resolved = await Promise.all(batch.map((u) => resolveTikTokVideoUrl(u)));
    for (let j = 0; j < batch.length; j++) {
      if (resolved[j]) result.set(batch[j], resolved[j]);
      else failed.push(batch[j]);
    }
  }

  // Retry sekali untuk yang gagal dengan timeout lebih panjang
  if (failed.length) {
    await new Promise((r) => setTimeout(r, 1000));
    for (let i = 0; i < failed.length; i += CONCURRENCY) {
      const batch = failed.slice(i, i + CONCURRENCY);
      const retried = await Promise.all(batch.map((u) => resolveTikTokVideoUrl(u, { timeout: 12000 })));
      for (let j = 0; j < batch.length; j++) {
        if (retried[j]) result.set(batch[j], retried[j]);
      }
    }
  }

  return result;
}

// ─── OAuth ───────────────────────────────────────────────────────────────────

/**
 * Generate OAuth URL untuk connect akun sosial ke PostForme.
 * @param {{ platform: string, redirectUrl?: string, externalId?: string }} opts
 * @returns {Promise<string>} URL OAuth yang dikirim ke user
 */
export async function generateOAuthUrl({ platform, redirectUrl, externalId, connectionType }) {
  const platformKey = toPlatform(platform);
  const payload = {
    platform: platformKey,
    ...(redirectUrl ? { redirect_url: redirectUrl } : {}),
    ...(externalId ? { external_id: String(externalId) } : {}),
    ...(connectionType ? {
      platform_data: { [platformKey]: { connection_type: connectionType } },
      permissions: ['posts', 'feeds'],
    } : {}),
  };

  // redirect_url wajib di PostForme
  if (!payload.redirect_url) {
    payload.redirect_url = 'https://t.me/';
  }

  log.info({ payload }, '[PostForme] generateOAuthUrl payload');

  try {
    const res = await client.post('/v1/social-accounts/auth-url', payload);
    const body = res.data?.data ?? res.data;
    const url = body?.auth_url ?? body?.url ?? body?.redirect_url;
    if (!url || typeof url !== 'string') {
      throw new Error(`PostForme tidak mengembalikan auth URL untuk platform: ${platform}`);
    }
    return url;
  } catch (err) {
    const detail = formatError(err);
    const status = err.response?.status ?? '';
    throw new Error(`PostForme OAuth gagal (${status}): ${detail}`);
  }
}

// Platform yang didukung untuk OAuth.
// cbKey = suffix callback Telegram (harus unik); connectionType = opsional field PostForme.
export const POSTFORME_PLATFORMS = [
  { cbKey: 'ig_fb',      key: 'instagram', label: 'Instagram (via Facebook)',  connectionType: 'facebook'  },
  { cbKey: 'ig_ig',      key: 'instagram', label: 'Instagram (Login Langsung)', connectionType: 'instagram' },
  { cbKey: 'tiktok',     key: 'tiktok',    label: 'TikTok' },
  { cbKey: 'tiktok_biz', key: 'tiktok',    label: 'TikTok Business', connectionType: 'business' },
  { cbKey: 'facebook',   key: 'facebook',  label: 'Facebook' },
  { cbKey: 'threads',    key: 'threads',   label: 'Threads' },
  { cbKey: 'youtube',    key: 'youtube',   label: 'YouTube' },
  { cbKey: 'x',          key: 'x',         label: 'X / Twitter' },
  { cbKey: 'linkedin',   key: 'linkedin',  label: 'LinkedIn' },
  { cbKey: 'bluesky',    key: 'bluesky',   label: 'Bluesky' },
  { cbKey: 'pinterest',  key: 'pinterest', label: 'Pinterest' },
];
