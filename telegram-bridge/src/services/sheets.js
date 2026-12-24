import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { getSheetsClient } from '../config/google.js';
import { env } from '../config/env.js';
import { buildLivePostUrl, verifiedResultUrl, normalizeXUrl } from '../utils/platformUrl.js';
import { getSpreadsheetId, getSpreadsheetUrl } from './spreadsheetSetup.js';
import {
  PLATFORM_LABELS,
  PLATFORM_COLUMNS,
  PLATFORM_SORT_ORDER,
  WIDE_ROW_HEADERS,
  buildWideHeaderRow,
  getWideBaseHeaderRow,
  getSheetColumnCount,
  columnLetterFromIndex,
  isLegacySheetHeader,
  isWideSheetHeader,
  parseWideSheetHeader,
} from '../config/sheetLayout.js';
import { shortKey } from '../utils/idempotency.js';
import {
  summarizePublishResults,
  mergeSheetAccounts,
  shortenPublishError,
  formatWebhookNotify,
  buildSheetAccountsFromTargets,
  summarizeSheetAccounts,
} from './publishResult.js';
import { getPostResultsBatch, getPost, listSocialAccounts, getActivePublisher } from './publisher.js';
import {
  annotateAccountsWithDayAttempts,
  annotateNewAccountsAgainstDayHistory,
  buildDuplicateAccountSummary,
  buildDuplicateRekapSheetRows,
} from '../utils/accountDayUsage.js';
import { formatWibDateTime, formatWibTimeShort, getWibDayKey } from '../utils/wibTime.js';
import { buildContentLabel, shortenContentLabel } from '../utils/contentLabel.js';
import { createLogger } from '../utils/logger.js';
import { withSheetLock } from '../utils/sheetMutex.js';
import { resolveConflictTabs } from './sheetConflict.js';

const log = createLogger('sheets');
import { reconcileSheetAccounts } from '../utils/accountDayUsage.js';
import {
  sheetHttpLinkCell,
  sheetNoteForAccount,
  sheetPlatformLinkCell,
  isValidOutstandPostId,
  sheetStatusLabel,
} from '../utils/postStatus.js';

/** @type {Map<string, { postIds: string[], expectedAccountIds: string[], baseCaption: string, contentLabel?: string, folderName?: string, targetLabel?: string, mediaFilesDay?: string, timestamp: string, instructionId?: string, instructionLabel?: string, idempotencyKey?: string }>} */
const publishContextByPostId = new Map();

const CONTEXT_FILE = join(env.dataDir, 'publish-contexts.json');

function loadPublishContextsFromDisk() {
  try {
    const raw = readFileSync(CONTEXT_FILE, 'utf8');
    const data = JSON.parse(raw);
    const today = new Date().toISOString().slice(0, 10);
    if (data.date !== today) return;
    let loaded = 0;
    for (const [postId, ctx] of Object.entries(data.contexts || {})) {
      publishContextByPostId.set(postId, ctx);
      loaded++;
    }
    if (loaded) log.info({ loaded }, '[Sheets] Publish contexts loaded from disk');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log.warn({ err: err.message }, '[Sheets] Could not load publish contexts from disk');
    }
  }
}

function savePublishContextsToDisk() {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const contexts = Object.fromEntries(publishContextByPostId.entries());
    mkdirSync(join(process.cwd(), 'data'), { recursive: true });
    writeFileSync(CONTEXT_FILE, JSON.stringify({ date: today, contexts }), 'utf8');
  } catch (err) {
    log.warn({ err: err.message }, '[Sheets] Could not save publish contexts to disk');
  }
}

loadPublishContextsFromDisk();

const SHEET_BATCH_REFRESH_DELAYS_MS = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
  120 * 60_000,
];

/** @type {ReturnType<typeof setInterval> | null} */
let todaySheetAutoRefreshTimer = null;

/** @type {(() => Promise<void>) | null} */
let _autoFixLinksCallback = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let _autoFixLinksTimer = null;
/** Timestamp ms terakhir auto fixlinks berhasil jalan — cegah duplikat run */
let _autoFixLinksLastRanMs = 0;
const AUTO_FIXLINKS_COOLDOWN_MS = 60 * 60_000; // 1 jam

export function setAutoFixLinksCallback(fn) {
  _autoFixLinksCallback = fn;
}

/** Dipanggil oleh runFixLinksSilent setelah selesai supaya cooldown aktif */
export function markAutoFixLinksRan() {
  _autoFixLinksLastRanMs = Date.now();
}

/** Dipanggil saat publish baru dimulai supaya fixlinks bisa jalan lagi untuk batch baru */
export function resetAutoFixLinksCooldown() {
  _autoFixLinksLastRanMs = 0;
}

function scheduleAutoFixLinks(netCounts) {
  if (!_autoFixLinksCallback) return;
  const totalPending = Object.values(netCounts || {}).reduce((s, n) => s + (n.pending || 0) + (n.unknown || 0), 0);
  if (_autoFixLinksTimer) { clearTimeout(_autoFixLinksTimer); _autoFixLinksTimer = null; }
  if (totalPending > 0) return;
  // Jangan schedule ulang kalau baru jalan dalam 1 jam terakhir
  if (_autoFixLinksLastRanMs && Date.now() - _autoFixLinksLastRanMs < AUTO_FIXLINKS_COOLDOWN_MS) return;
  _autoFixLinksTimer = setTimeout(() => {
    _autoFixLinksTimer = null;
    _autoFixLinksCallback().catch((err) =>
      log.warn({ err: err.message }, '[Sheets] auto-fixlinks: ' + err.message)
    );
  }, 3 * 60_000);
}

function splitPostIds(postId) {
  return String(postId || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * @param {string[]} postIds
 * @param {string[]} expectedAccountIds
 * @param {string} baseCaption
 * @param {string} [timestamp]
 * @param {{ folderName?: string, targetLabel?: string, mediaFiles?: Array<{ name?: string }>, contentLabel?: string, mediaFilesDay?: string }} [meta]
 */
export function registerPublishContext(
  postIds,
  expectedAccountIds,
  baseCaption,
  timestamp,
  meta = {}
) {
  const ts = timestamp || new Date().toISOString();
  const contentLabel =
    meta.contentLabel ||
    buildContentLabel({
      folderName: meta.folderName,
      caption: baseCaption,
      mediaFiles: meta.mediaFiles,
      targetLabel: meta.targetLabel,
    });
  const instructionId =
    meta.idempotencyKey ||
    meta.instructionId ||
    [...postIds].sort().join('|') ||
    ts;
  const entry = {
    postIds: postIds.filter(Boolean),
    expectedAccountIds: expectedAccountIds.filter(Boolean),
    baseCaption,
    contentLabel,
    folderName: meta.folderName || '',
    targetLabel: meta.targetLabel || '',
    mediaFilesDay: meta.mediaFilesDay || '',
    timestamp: ts,
    instructionId,
    instructionLabel:
      meta.instructionLabel ||
      buildInstructionLabel(ts, null, meta.idempotencyKey),
    idempotencyKey: meta.idempotencyKey || '',
  };
  for (const id of entry.postIds) {
    publishContextByPostId.set(id, entry);
  }
  savePublishContextsToDisk();
}

/**
 * @param {Array<object>} accounts
 * @param {{ baseCaption?: string, contentLabel?: string, folderName?: string, targetLabel?: string }} [event]
 */
function attachContentLabelsToAccounts(accounts, event = {}) {
  const fallbackLabel =
    event.contentLabel ||
    buildContentLabel({
      folderName: event.folderName,
      caption: event.baseCaption,
      targetLabel: event.targetLabel,
    });

  return accounts.map((acc) => {
    const ctx = acc.postId ? getPublishContext(acc.postId) : null;
    const label =
      acc.contentLabel ||
      ctx?.contentLabel ||
      (acc.postCaption
        ? buildContentLabel({ caption: acc.postCaption, folderName: ctx?.folderName })
        : '') ||
      fallbackLabel ||
      shortenContentLabel(ctx?.baseCaption || event.baseCaption || '');

    const mediaFilesDay = ctx?.mediaFilesDay || '';
    const todayDay = getWibDayKey();
    const staleBatch =
      mediaFilesDay && todayDay && mediaFilesDay !== todayDay;
    const finalLabel = staleBatch
      ? `⚠️${mediaFilesDay} ${shortenContentLabel(label, 95)}`
      : shortenContentLabel(label, 110);

    return {
      ...acc,
      contentLabel: finalLabel,
      mediaFilesDay: mediaFilesDay || undefined,
      kontenHari: mediaFilesDay || undefined,
    };
  });
}

/**
 * @param {string} postId
 */
function getPublishContext(postId) {
  return publishContextByPostId.get(postId) || null;
}

/**
 * Kembalikan semua publish contexts untuk hari ini (dari memory + disk).
 * @returns {Map<string, { postIds: string[], expectedAccountIds: string[], baseCaption: string, timestamp: string }>}
 */
export function getPublishContextsForToday() {
  return new Map(publishContextByPostId);
}

/**
 * @param {string[]} postIds
 */
const FRESH_POST_FALLBACK_MAX = 5;

async function fetchPostsFresh(postIds) {
  const fetchOne = (id) =>
    getPost(id).catch((err) => {
      log.warn({ postId: id, err: err.message }, `[Sheets] getPost ${id}: ${err.message}`);
      return null;
    });

  if (getActivePublisher() !== 'postforme') {
    return (await Promise.all(postIds.map(fetchOne))).filter(Boolean);
  }

  // PostForme: satu batch call (≈1 request per 20 post) menggantikan N× getPost,
  // supaya tidak menghabiskan jatah rate limit bersama.
  const posts = [];
  let missing = [];
  try {
    const batch = await getPostResultsBatch(postIds);
    for (const id of postIds) {
      const socialAccounts = batch.get(id);
      if (socialAccounts?.length) {
        posts.push({ id, status: 'published', socialAccounts, caption: '', scheduledAt: null });
      } else {
        missing.push(id);
      }
    }
  } catch (err) {
    // Rate limit: jangan fan-out ke getPost per-post.
    log.warn({ err: err.message }, `[Sheets] getPostResultsBatch: ${err.message}`);
    return posts;
  }

  // Post yang belum punya hasil (masih diproses): getPost hanya untuk sedikit post.
  if (missing.length && missing.length <= FRESH_POST_FALLBACK_MAX) {
    for (const id of missing) {
      const post = await fetchOne(id);
      if (post) posts.push(post);
    }
  }
  return posts;
}

async function resolveAccountsForSheetWrite(accounts, postIds) {
  if (!accounts.length) return accounts;
  try {
    const { collectTodayPublishLinks } = await import('./todayPublish.js');
    const today = await collectTodayPublishLinks();
    const existing = (today.accounts || []).filter(
      (a) => !postIds.includes(a.postId || '')
    );
    return annotateNewAccountsAgainstDayHistory(existing, accounts);
  } catch (err) {
    log.warn({ err: err.message }, `[Sheets] day attempt annotate: ${err.message}`);
    return annotateAccountsWithDayAttempts(accounts);
  }
}

/**
 * @param {Array<{ network?: string, username?: string }>} accounts
 */
function sortAccountsForSheet(accounts) {
  const order = PLATFORM_SORT_ORDER;
  return [...accounts].sort((a, b) => {
    const netA = (a.network || '').toLowerCase();
    const netB = (b.network || '').toLowerCase();
    const ia = order.indexOf(netA);
    const ib = order.indexOf(netB);
    const ra = ia === -1 ? 99 : ia;
    const rb = ib === -1 ? 99 : ib;
    if (ra !== rb) return ra - rb;
    return (a.username || '').localeCompare(b.username || '', 'id');
  });
}

function buildInstructionLabel(timestamp, seq, idempotencyKey) {
  const time = formatWibTimeShort(timestamp) || '??:??';
  const seqPart = seq != null ? `#${seq} ` : '';
  const keyPart = idempotencyKey ? ` (${shortKey(idempotencyKey)})` : '';
  return `${seqPart}${time} WIB${keyPart}`.trim();
}

function enrichAccountsWithInstruction(accounts) {
  return accounts.map((acc) => {
    const ctx = acc.postId ? getPublishContext(acc.postId) : null;
    const ts = ctx?.timestamp || acc.rowTimestamp || new Date().toISOString();
    const instructionId =
      ctx?.instructionId || acc.instructionId || acc.postId || String(ts);
    const instructionSort = new Date(ts).getTime() || 0;
    return {
      ...acc,
      instructionId,
      instructionLabel:
        ctx?.instructionLabel ||
        acc.instructionLabel ||
        buildInstructionLabel(ts, null, ctx?.idempotencyKey),
      instructionSort,
    };
  });
}

/**
 * Layout lebar: satu baris = satu akun (platform + username).
 * Tiap instruksi publish (beda waktu) = blok kolom Konten / Status / Link / Post ID.
 */
function buildWideSheetFromAccounts(event) {
  const annotated = (event.accounts || []).some((a) => a.attemptToday != null)
    ? event.accounts
    : annotateAccountsWithDayAttempts(event.accounts || []);
  const enriched = enrichAccountsWithInstruction(annotated);

  // Gabungkan instruksi yang publish di menit yang sama → satu kolom
  // PostForme bisa buat banyak post ID untuk satu sesi publish,
  // tapi user harapkan semua yang jam-nya sama = satu kolom.
  const minuteBuckets = new Map(); // "2026-10-15T13:40" → instructionId pertama
  for (const acc of enriched) {
    if (!acc.instructionSort || getPublishContext(acc.postId)?.instructionId) continue;
    const minute = new Date(acc.instructionSort).toISOString().slice(0, 16); // "YYYY-MM-DDTHH:MM"
    if (!minuteBuckets.has(minute)) {
      minuteBuckets.set(minute, acc.instructionId);
    } else {
      acc.instructionId = minuteBuckets.get(minute);
    }
  }

  /** @type {Map<string, { id: string, label: string, sort: number }>} */
  const instructionMap = new Map();
  for (const acc of enriched) {
    if (!instructionMap.has(acc.instructionId)) {
      const ctx = acc.postId ? getPublishContext(acc.postId) : null;
      instructionMap.set(acc.instructionId, {
        id: acc.instructionId,
        label: acc.instructionLabel,
        sort: acc.instructionSort || 0,
        idempotencyKey: ctx?.idempotencyKey || '',
      });
    }
  }

  const instructions = [...instructionMap.values()]
    .sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id))
    .map((inst, idx) => {
      const keyForLabel =
        inst.idempotencyKey ||
        inst.id ||
        '';
      return {
        ...inst,
        seq: idx + 1,
        headerPrefix: buildInstructionLabel(
          new Date(inst.sort || Date.now()).toISOString(),
          idx + 1,
          keyForLabel
        ),
      };
    });

  /** @type {Map<string, { network: string, username: string, attemptToday: number, isDuplicate: boolean, byInstruction: Map<string, object> }>} */
  const rowMap = new Map();

  for (const acc of enriched) {
    const colKey = mapNetworkToColumnKey(acc.network);
    const user = (acc.username || '').replace(/^@/, '');
    const rowKey = `${colKey}:${user.toLowerCase()}`;
    if (!rowMap.has(rowKey)) {
      rowMap.set(rowKey, {
        network: colKey,
        username: user,
        attemptToday: acc.attemptToday ?? 1,
        isDuplicate: !!acc.isDuplicate,
        byInstruction: new Map(),
      });
    }
    const row = rowMap.get(rowKey);
    if ((acc.attemptToday ?? 1) > row.attemptToday) {
      row.attemptToday = acc.attemptToday;
      row.isDuplicate = !!acc.isDuplicate;
    }
    // Jangan turunkan status — live > failed > pending
    const existing = row.byInstruction.get(acc.instructionId);
    if (existing) {
      const rank = { published: 4, unknown: 3, failed: 2, pending: 1 };
      const eRank = rank[existing.status] ?? 1;
      const nRank = rank[acc.status] ?? 1;
      if (nRank >= eRank) row.byInstruction.set(acc.instructionId, acc);
      // Status sama tapi baru punya URL → pakai yang baru
      else if (eRank === nRank && acc.url && !existing.url) row.byInstruction.set(acc.instructionId, acc);
    } else {
      row.byInstruction.set(acc.instructionId, acc);
    }
  }

  const sortedRows = [...rowMap.values()].sort((a, b) => {
    const order = PLATFORM_SORT_ORDER;
    const ia = order.indexOf(a.network);
    const ib = order.indexOf(b.network);
    if (ia !== ib) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.username.localeCompare(b.username, 'id');
  });

  const headerRow = buildWideHeaderRow(instructions);
  const dataRows = sortedRows.map((row) => {
    const platformLabel = PLATFORM_LABELS[row.network] || row.network || '';
    const attempt = row.attemptToday ?? 1;
    const duplikat = row.isDuplicate ? `⚠️ ${attempt}×` : '';
    const cells = [
      platformLabel,
      row.username ? `@${row.username}` : '',
      String(attempt),
      duplikat,
    ];

    for (const inst of instructions) {
      const acc = row.byInstruction.get(inst.id);
      if (!acc) {
        cells.push('', '', '', '');
        continue;
      }
      const accountName = row.username;
      const st = acc.status || 'pending';
      const liveUrl = buildLivePostUrl(
        acc.network,
        accountName,
        acc.platformPostId,
        acc.url,
        acc.pageId
      );
      cells.push(
        acc.contentLabel || '',
        sheetStatusLabel(st, acc, event.timestamp),
        sheetHttpLinkCell(liveUrl, st),
        acc.postId || splitPostIds(event.postId || '')[0] || ''
      );
    }
    return cells;
  });

  // Hitung statistik per-network: published dihitung per LINK (bukan per akun unik)
  // Akun yang posting 2× = 2 link published. Gagal/pending hanya dihitung jika akun tidak punya live sama sekali.
  const netCounts = {};
  for (const row of sortedRows) {
    const net = row.network;
    if (!netCounts[net]) netCounts[net] = { published: 0, failed: 0, pending: 0 };
    let rowPublished = 0;
    let rowFailed = 0;
    let rowUnknown = 0;
    for (const acc of row.byInstruction.values()) {
      const st = (acc.status || 'pending').toLowerCase();
      if (st === 'published') rowPublished += 1;
      else if (st === 'failed') rowFailed += 1;
      else if (st === 'unknown') rowUnknown += 1;
    }
    netCounts[net].published += rowPublished;
    // Hitung gagal/pending hanya jika akun tidak punya satu pun link live
    if (rowPublished === 0) {
      if (rowUnknown > 0) netCounts[net].unknown = (netCounts[net].unknown || 0) + 1;
      else if (rowFailed > 0) netCounts[net].failed += 1;
      else netCounts[net].pending += 1;
    }
  }

  return { headerRow, dataRows, instructionCount: instructions.length, netCounts };
}

/**
 * Baca akun instruksi sebelumnya langsung dari baris wide sheet — tanpa API Woopsocial.
 * Ini menggantikan collectTodayPublishLinks() di dalam mergeTodayAccountsForWideSheet
 * supaya data pagi tidak hilang ketika API tidak tersedia saat publish malam.
 * @param {string} tabName
 * @param {Set<string>} excludeIds  post-ID instruksi baru yg tidak perlu dibaca ulang
 * @param {Set<string>} [networksWithFreshData] network yang sudah punya data baru (baris dari network ini + postId match boleh di-skip); kalau null, skip semua postId match
 */
async function readPriorAccountsFromWideSheet(tabName, excludeIds, networksWithFreshData) {
  const { header, rows } = await readDailyTabHeaderAndRows(tabName);
  if (!isWideSheetHeader(header)) return [];

  const { instructions } = parseWideSheetHeader(header);
  if (!instructions.length) return [];

  const labelToNetwork = Object.fromEntries(
    Object.entries(PLATFORM_LABELS).map(([k, v]) => [v.toLowerCase(), k])
  );

  // Deduplikasi instruksi: pakai key dari prefix (mis. "#1 15:37 WIB (3463b355f9b1)")
  // Skip instruksi tanpa key — itu ghost column dari bug duplikasi.
  const seenKeys = new Set();
  const validInstructions = [];
  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    const keyMatch = inst.prefix.match(/\(([a-z0-9_|.-]{6,})\)/i);
    const key = keyMatch ? keyMatch[1].toLowerCase() : null;
    if (!key) continue; // ghost instruction, lewati
    if (seenKeys.has(key)) continue; // duplikat, lewati
    seenKeys.add(key);

    // Ambil waktu nyata dari prefix ("#1 15:37 WIB …") untuk rowTimestamp
    const timeMatch = inst.prefix.match(/(\d{1,2}):(\d{2})\s*WIB/i);
    let rowTimestamp = null;
    if (timeMatch) {
      const d = new Date();
      d.setHours(parseInt(timeMatch[1], 10), parseInt(timeMatch[2], 10), 0, 0);
      rowTimestamp = d.toISOString();
    }

    validInstructions.push({ ...inst, instructionId: key, rowTimestamp });
  }

  const accounts = [];
  for (const row of rows) {
    if (String(row[0] || '').startsWith('REKAP')) continue;
    const platformLabel = String(row[0] || '').trim();
    const network = labelToNetwork[platformLabel.toLowerCase()] || '';
    const username = String(row[1] || '').trim().replace(/^@/, '');
    if (!network || !username) continue;

    for (const inst of validInstructions) {
      const rawPostId = String(row[inst.postIdIdx] || '').trim();
      if (!rawPostId) continue;

      const cellPostIds = splitPostIds(rawPostId);

      const statusCell = String(row[inst.statusIdx] || '').trim();
      const linkCell = String(row[inst.linkIdx] || '').trim();
      const postId = cellPostIds[0] || rawPostId;
      const status = statusCell.includes('✅')
        ? 'published'
        : statusCell.includes('❌')
          ? 'failed'
          : statusCell.includes('Belum pasti') ? 'unknown' : 'pending';
      const url = /^https?:\/\//i.test(linkCell) ? linkCell : '';

      // Skip baris ini hanya jika post ID match DAN network-nya sudah ada di data baru.
      // JANGAN skip akun yang sudah published — status live tidak boleh diturunkan kembali.
      if (
        cellPostIds.some((id) => excludeIds.has(id)) &&
        status !== 'published' &&
        (!networksWithFreshData || networksWithFreshData.has(network))
      ) continue;

      accounts.push({
        network,
        username,
        postId,
        instructionId: inst.instructionId,
        instructionLabel: inst.prefix,
        rowTimestamp: inst.rowTimestamp,
        status,
        url,
      });
    }
  }
  return accounts;
}

async function mergeTodayAccountsForWideSheet(newAccounts, newPostIds, tabName) {
  const ids = new Set((newPostIds || []).filter(Boolean));
  const tab = tabName || getDailyTabName();
  try {
    const others = await readPriorAccountsFromWideSheet(tab, ids);
    log.info({ count: others.length, tab }, '[Sheets] prior accounts read from sheet for merge');
    return reconcileSheetAccounts([...others, ...(newAccounts || [])]);
  } catch (err) {
    log.warn({ err: err.message }, `[Sheets] merge today: ${err.message}`);
    throw err;
  }
}

/**
 * @deprecated Format lama — satu baris per posting.
 */
function buildPublishEventRows(event) {
  const fallbackPostId = splitPostIds(event.postId || '')[0] || '';
  const ytTitle = event.youtubeTitle || '';
  const annotated = (event.accounts || []).some((a) => a.attemptToday != null)
    ? event.accounts
    : annotateAccountsWithDayAttempts(event.accounts || []);
  const sorted = sortAccountsForSheet(annotated);

  return sorted.map((acc) => {
    const colKey = mapNetworkToColumnKey(acc.network);
    const user = (acc.username || '').replace(/^@/, '');
    const st = acc.status || 'pending';
    const accountName = user;
    const liveUrl = buildLivePostUrl(
      acc.network,
      accountName,
      acc.platformPostId,
      acc.url,
      acc.pageId
    );
    const note = sheetNoteForAccount(acc, event.timestamp);
    const platformLabel = PLATFORM_LABELS[colKey] || colKey || '';
    const attempt = acc.attemptToday ?? 1;
    const duplikat = acc.isDuplicate ? `⚠️ ${attempt}×` : '';
    const konten = acc.contentLabel || '';

    const platformCells = PLATFORM_COLUMNS.flatMap((c) => {
      if (c.key !== colKey) return ['', ''];
      return [
        user ? `@${user}` : '',
        sheetPlatformLinkCell(acc, liveUrl),
      ];
    });

    return [
      formatWibDateTime(acc.rowTimestamp || event.timestamp),
      acc.postId || fallbackPostId,
      platformLabel,
      user ? `@${user}` : '',
      String(attempt),
      duplikat,
      konten,
      sheetStatusLabel(st, acc, event.timestamp),
      sheetHttpLinkCell(liveUrl, st),
      note,
      colKey === 'youtube' ? ytTitle : '',
      ...platformCells,
    ];
  });
}

/**
 * Hapus semua baris data (sisakan header) — hindari campur format lama.
 * Selalu clear hingga kolom yang jauh lebih lebar dari colCount agar data
 * dari write sebelumnya yang lebih lebar tidak tersisa.
 */
async function clearDailyTabDataRows(spreadsheetId, tabName, colCount) {
  const sheets = getSheetsClient();
  const clearCols = Math.max((colCount || getSheetColumnCount()), 300);
  const colLetter = columnLetterFromIndex(clearCols);
  await sheets.spreadsheets.values.clear({
    spreadsheetId,
    range: `${quoteTab(tabName)}!A2:${colLetter}`,
  });
}

/**
 * @param {string} spreadsheetId
 * @param {string} tabName
 */
async function getSheetIdByTitle(spreadsheetId, tabName) {
  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const sheet = meta.data.sheets?.find((s) => s.properties?.title === tabName);
  if (sheet?.properties?.sheetId == null) {
    throw new Error(`Tab tidak ditemukan: ${tabName}`);
  }
  return sheet.properties.sheetId;
}

/**
 * @param {string} spreadsheetId
 * @param {string} tabName
 * @param {string[]} postIds
 */
async function findSheetRowsByPostIds(spreadsheetId, tabName, postIds) {
  const sheets = getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${quoteTab(tabName)}!B:B`,
  });
  const rows = res.data.values || [];
  const needles = new Set(postIds.map((id) => id.trim()).filter(Boolean));
  /** @type {number[]} */
  const indices = [];

  for (let i = 0; i < rows.length; i++) {
    const cell = String(rows[i][0] || '').trim();
    const cellIds = splitPostIds(cell);
    if (cellIds.some((id) => needles.has(id)) || needles.has(cell)) {
      indices.push(i + 1);
    }
  }
  return indices;
}

/**
 * @param {string} spreadsheetId
 * @param {string} tabName
 * @param {string[]} postIds
 */
async function deleteRowsForPostIds(spreadsheetId, tabName, postIds) {
  return withSheetLock(spreadsheetId, async () => {
    const rowIndices = await findSheetRowsByPostIds(spreadsheetId, tabName, postIds);
    if (!rowIndices.length) return 0;

    const sheetId = await getSheetIdByTitle(spreadsheetId, tabName);
    const sheets = getSheetsClient();
    const requests = rowIndices
      .sort((a, b) => b - a)
      .map((rowIndex) => ({
        deleteDimension: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: rowIndex - 1,
            endIndex: rowIndex,
          },
        },
      }));

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests },
    });

    return rowIndices.length;
  });
}

/**
 * Hapus baris lama untuk Post ID ini, tulis satu baris per akun.
 * @param {{ timestamp: string, postId?: string, youtubeTitle?: string, statusSummary?: string, errorNotes?: string, accounts: Array<object> }} event
 */
export async function upsertPublishEventRow(event) {
  const spreadsheetId = await getSpreadsheetId();
  return withSheetLock(spreadsheetId, () =>
    upsertPublishEventRowLocked(event, spreadsheetId)
  );
}

/**
 * @param {object} event
 * @param {string} spreadsheetId
 */
async function upsertPublishEventRowLocked(event, spreadsheetId) {
  const tabName = getDailyTabName(event.timestamp);

  const postIds = [
    ...new Set(
      [
        ...splitPostIds(event.postId || ''),
        ...(event.accounts || []).map((a) => a.postId).filter(Boolean),
      ].filter(Boolean)
    ),
  ];

  const resolvedRaw = await resolveAccountsForSheetWrite(event.accounts || [], postIds);
  // Jika getPost gagal (misal PostForme sudah hapus post + tidak ada cache), semua akun
  // punya postId kosong. Assign postId pertama agar semua akun masuk kolom instruksi yang sama,
  // bukan masing-masing kolom sendiri (13-column bug).
  if (postIds.length > 0) {
    const primaryPostId = postIds[0];
    for (const acc of resolvedRaw) {
      if (!acc.postId) acc.postId = primaryPostId;
    }
  }
  const resolved = attachContentLabelsToAccounts(resolvedRaw, event);

  // Untuk post ID yang API-nya gagal/timeout, ambil data lama dari sheet sebagai fallback
  // agar tidak kehilangan data akun yang sudah tercatat sebelumnya.
  const freshPostIds = new Set((resolved || []).map((a) => a.postId).filter(Boolean));
  const failedPostIds = postIds.filter((id) => !freshPostIds.has(id));
  let accountsToMerge = resolved;
  if (failedPostIds.length > 0) {
    try {
      const sheetFallback = await readPriorAccountsFromWideSheet(tabName, freshPostIds);
      const fallback = sheetFallback.filter((a) => failedPostIds.includes(a.postId));
      if (fallback.length > 0) {
        log.info(
          { failedPostIds, fallback: fallback.length },
          '[Sheets] fallback sheet untuk post ID yang API-nya gagal'
        );
        accountsToMerge = reconcileSheetAccounts([...resolved, ...fallback]);
      }
    } catch (err) {
      log.warn({ err: err.message }, '[Sheets] fallback sheet read gagal, lanjut tanpa fallback');
    }
  }

  const merged = await mergeTodayAccountsForWideSheet(accountsToMerge, postIds, tabName);

  return writeWideDailyTab({
    ...event,
    accounts: merged,
    tabName,
    spreadsheetId,
  });
}

/**
 * Kosongkan tab harian lalu tulis ulang semua baris (format rapi, @ + Link berdampingan).
 * @param {{ timestamp: string, postId?: string, youtubeTitle?: string, accounts: Array<object> }} event
 */
export async function rewriteDailyTabFromAccounts(event) {
  const spreadsheetId = await getSpreadsheetId();
  return withSheetLock(spreadsheetId, async () => {
    const tabName = getDailyTabName(event.timestamp);
    const postIds = splitPostIds(event.postId || '');

    const annotated = attachContentLabelsToAccounts(
      annotateAccountsWithDayAttempts(event.accounts || []),
      event
    );

    // Merge dengan data sheet yang ada: preserv akun dari sesi publish lain hari ini
    // dan post ID yang API-nya timeout (agar tidak tertimpa saat overwrite).
    let accounts = annotated;
    if (postIds.length > 0) {
      try {
        // A partial batch may omit another account on the same platform and post.
        // Match the prior rows by account + post below.
        const sheetFallback = await readPriorAccountsFromWideSheet(tabName, new Set());
        if (sheetFallback.length > 0) {
          log.info(
            { fresh: annotated.length, fallback: sheetFallback.length, tab: tabName },
            '[Sheets] rewriteDaily: merge dengan data sheet lama'
          );
          // Enrich sheetFallback dengan accountId dari fresh data (match network+username)
          // agar filter expected.has(accountId) di offerReplacementAccountsIfAny bisa bekerja
          const freshById = new Map(
            annotated.filter((a) => a.accountId)
              .map((a) => [`${(a.network||'').toLowerCase()}:${(a.username||'').toLowerCase().replace(/^@/,'')}`, a.accountId])
          );
          for (const acc of sheetFallback) {
            if (!acc.accountId) {
              const key = `${(acc.network||'').toLowerCase()}:${(acc.username||'').toLowerCase().replace(/^@/,'')}`;
              const id = freshById.get(key);
              if (id) acc.accountId = id;
            }
          }
          // Pertahankan URL yang sudah diperbaiki (/fixlinks) di sheet lama agar
          // auto-refresh / webhook tidak menimpa balik ke URL mentah (/video/{id} atau kosong).
          const isValidTikHandleUrl = (u) => {
            const m = String(u || '').match(/tiktok\.com\/@([^/%\s?#]+)\/video\/\d+/i);
            return !!(m && /^[\x00-\x7F]+$/.test(m[1]) && m[1].toLowerCase() !== 'username');
          };
          const priorByKey = new Map();
          const priorLive = new Set();
          for (const acc of sheetFallback) {
            if (!acc.postId) continue;
            const k = `${(acc.network || '').toLowerCase()}:${(acc.username || '').replace(/^@/, '').toLowerCase()}:${acc.postId}`;
            if (acc.status === 'published') priorLive.add(k);
            if (!acc.url) continue;
            if (!priorByKey.has(k) || isValidTikHandleUrl(acc.url)) {
              priorByKey.set(k, acc.url);
            }
          }
          for (const acc of annotated) {
            if (!acc.postId) continue;
            const net = (acc.network || '').toLowerCase();
            const k = `${net}:${(acc.username || '').replace(/^@/, '').toLowerCase()}:${acc.postId}`;
            if (priorLive.has(k)) acc.status = 'published';
            const priorUrl = priorByKey.get(k);
            if (!priorUrl) continue;
            if (!acc.url) {
              acc.url = priorUrl;
            } else if (net === 'tiktok' && isValidTikHandleUrl(priorUrl) && !isValidTikHandleUrl(acc.url)) {
              acc.url = priorUrl;
            }
          }

          // Jangan include sheetFallback untuk akun yang sudah ada di annotated
          // (network + username + postId sama) — ini mencegah blok instruksi duplikat
          // ketika /syncpost dijalankan ulang untuk post yang sudah published.
          const annotatedCovered = new Set(
            annotated
              .filter((a) => a.postId)
              .map((a) => `${(a.network||'').toLowerCase()}:${(a.username||'').replace(/^@/,'').toLowerCase()}:${a.postId}`)
          );
          const filteredFallback = sheetFallback.filter((a) => {
            if (!a.postId) return true;
            const k = `${(a.network||'').toLowerCase()}:${(a.username||'').replace(/^@/,'').toLowerCase()}:${a.postId}`;
            return !annotatedCovered.has(k);
          });
          accounts = [...annotated, ...filteredFallback];
        }
      } catch (err) {
        throw err;
      }
    }

    return writeWideDailyTab({
      ...event,
      accounts,
      tabName,
      spreadsheetId,
    });
  });
}

/**
 * Tulis tab harian format lebar (instruksi = blok kolom).
 * @param {{ timestamp: string, accounts: Array<object>, tabName: string, spreadsheetId: string, postId?: string }} event
 */
async function writeWideDailyTab(event) {
  const { spreadsheetId, tabName } = event;
  const { headerRow, dataRows, instructionCount, netCounts } = buildWideSheetFromAccounts(
    event
  );

  await ensureDailySheetTabCore(spreadsheetId, tabName, headerRow);

  const annotated = event.accounts || [];
  const dupes = buildDuplicateAccountSummary(annotated);
  const colCount = headerRow.length;
  const rekapRows = buildDuplicateRekapSheetRows(dupes, colCount);
  const allRows = [...rekapRows, ...dataRows];

  // Replace only the generated table in one request. If Sheets fails or the
  // response is lost, a retry cannot append duplicate rows or leave a cleared tab.
  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({spreadsheetId, fields:'sheets.properties'});
  const grid = meta.data.sheets?.find(sheet => sheet.properties.title === tabName)?.properties;
  if (!grid) throw new Error('Tab laporan tidak ditemukan: ' + tabName);
  const sheetId = grid.sheetId;
  const requests = [];
  if (allRows.length + 1 > grid.gridProperties.rowCount) {
    requests.push({appendDimension:{sheetId,dimension:'ROWS',length:allRows.length + 1 - grid.gridProperties.rowCount}});
  }
  requests.push({updateCells:{
    range: {sheetId,startRowIndex:1,startColumnIndex:0,endColumnIndex:headerRow.length},
    rows: allRows.map(row => ({values:row.map(value =>
      value === '' || value == null ? {} : {userEnteredValue:{stringValue:String(value)}})})),
    fields: 'userEnteredValue',
  }});
  await sheets.spreadsheets.batchUpdate({spreadsheetId,requestBody:{requests}});

  log.info(
    { tabName, rows: dataRows.length, instructions: instructionCount, dupes: dupes.length },
    `[Sheets] tab ${tabName}: ${dataRows.length} baris akun, ${instructionCount} instruksi` +
      (dupes.length ? `, ${dupes.length} akun duplikat` : ''),
  );

  const result = {
    tabName,
    spreadsheetUrl: getSpreadsheetUrl(spreadsheetId),
    recorded: dataRows.length,
    duplicateAccounts: dupes.length,
    rowCount: allRows.length,
    instructionCount,
    netCounts,
    accounts: event.accounts,
  };
  scheduleAutoFixLinks(netCounts);
  return result;
}

/**
 * Ambil status semua akun dari Outstand (tanpa menulis Sheets).
 * @param {{ postIds: string[], expectedAccountIds?: string[], baseCaption?: string }} input
 */
export async function fetchPublishAccountStatuses({
  postIds,
  expectedAccountIds,
  baseCaption = '',
  prebuiltPosts,
}) {
  const ids = (postIds || []).filter(Boolean);
  if (!ids.length) {
    throw new Error('Post ID kosong');
  }

  const ctx = getPublishContext(ids[0]);
  const expected =
    expectedAccountIds?.length
      ? expectedAccountIds
      : ctx?.expectedAccountIds || [];
  const caption = baseCaption || ctx?.baseCaption || '';

  // PostForme menghapus post setelah diproses — gunakan data pre-fetched jika ada
  const resolvedPosts = prebuiltPosts?.length ? prebuiltPosts : await fetchPostsFresh(ids);
  const allAccounts = await listSocialAccounts();

  let accounts;
  if (expected.length) {
    accounts = buildSheetAccountsFromTargets(
      allAccounts,
      expected,
      resolvedPosts
    );
  } else {
    accounts = summarizePublishResults(resolvedPosts, caption).sheetAccounts;
  }

  const meta = summarizeSheetAccounts(mergeSheetAccounts(accounts), caption);
  return {
    accounts,
    meta,
    postIds: ids,
    postIdLine: ids.join(', '),
  };
}

export async function refreshPublishResultsInSheet({
  postIds,
  posts,
  expectedAccountIds,
  baseCaption = '',
  timestamp,
  replaceWholeTab = false,
  folderName,
  targetLabel,
  contentLabel,
  publisher,
}) {
  const ids = (postIds || []).filter(Boolean);
  if (!ids.length) {
    throw new Error('Post ID kosong');
  }

  const ctx = getPublishContext(ids[0]);
  const ts = timestamp || ctx?.timestamp || new Date().toISOString();

  const resolvedTargetLabel =
    publisher === 'postforme'
      ? `${targetLabel ? `${targetLabel} ` : ''}[PostForme]`
      : targetLabel;

  const { accounts: rawAccounts, meta } = await fetchPublishAccountStatuses({
    postIds: ids,
    expectedAccountIds,
    baseCaption,
    prebuiltPosts: posts,
  });
  const accounts = reconcileSheetAccounts(rawAccounts);
  const postId = ids.join(', ');

  const spreadsheetId = await getSpreadsheetId();
  const tabName = getDailyTabName(ts);

  const result = await withSheetLock(spreadsheetId, async () => {
    await ensureDailySheetTabCore(spreadsheetId, tabName);

    if (replaceWholeTab) {
      await clearDailyTabDataRows(spreadsheetId, tabName);
    }

    return upsertPublishEventRowLocked(
      {
        timestamp: ts,
        postId,
        youtubeTitle: meta.youtubeTitle,
        statusSummary: meta.statusSummary,
        errorNotes: meta.errorNotes,
        accounts,
        baseCaption,
        folderName,
        targetLabel: resolvedTargetLabel,
        contentLabel,
        skipDelete: replaceWholeTab,
      },
      spreadsheetId
    );
  });

  return {
    recorded: accounts.length,
    ...result,
    summary: {
      ...meta,
      sheetAccounts: accounts,
      published: meta.published,
      failed: meta.failed,
      pending: meta.pending,
    },
  };
}

/**
 * @param {string[]} postIds
 * @param {string[]} expectedAccountIds
 * @param {string} baseCaption
 */
export function scheduleSheetRefresh(
  postIds,
  expectedAccountIds,
  baseCaption,
  meta = {}
) {
  const ids = postIds.filter(Boolean);
  if (!ids.length) return;

  registerPublishContext(ids, expectedAccountIds, baseCaption, meta.timestamp || undefined, meta);

  // Jitter 0–3 menit: cegah tabrakan Google Sheets quota saat beberapa bot publish bersamaan
  const jitterMs = Math.floor(Math.random() * 3 * 60_000);

  for (const delayMs of SHEET_BATCH_REFRESH_DELAYS_MS) {
    setTimeout(() => {
      refreshPublishResultsInSheet({
        postIds: ids,
        expectedAccountIds,
        baseCaption,
        timestamp: meta.timestamp,
        folderName: meta.folderName,
        targetLabel: meta.targetLabel,
        contentLabel: meta.contentLabel,
        publisher: meta.publisher,
      }).catch((err) => {
        log.error(
          { delayMin: delayMs / 60000, err: err.message },
          `[Sheets] batch refresh +${delayMs / 60000}m: ${err.message}`,
        );
      });
    }, delayMs + jitterMs);
  }

  for (const delayMs of [15 * 60_000, 60 * 60_000]) {
    setTimeout(() => {
      refreshTodaySheetQuietly(`+${delayMs / 60000}m`).catch((err) => {
        log.error(
          { delayMin: delayMs / 60000, err: err.message },
          `[Sheets] today refresh +${delayMs / 60000}m: ${err.message}`,
        );
      });
    }, delayMs + jitterMs);
  }
}

/**
 * Refresh seluruh tab hari ini (semua Post ID) — status Gagal→Live ikut terbarui.
 * @param {string} [reason]
 */
export async function refreshTodaySheetQuietly(reason = '') {
  const spreadsheetId = await getSpreadsheetId();
  await cleanupSheetConflictTabs(spreadsheetId).catch((err) => {
    log.warn({ err: err.message }, `[Sheets] cleanup conflict: ${err.message}`);
  });

  const { refreshTodaySheetFromOutstand } = await import('./todayPublish.js');
  const result = await refreshTodaySheetFromOutstand();
  log.info(
    { tabName: result.tabName, reason, recorded: result.recorded },
    `[Sheets] Tab ${result.tabName} disinkronkan` +
      (reason ? ` (${reason})` : '') +
      ` · ${result.recorded} baris`,
  );
  return result;
}

/**
 * Timer berkala: sync tab hari ini dari Outstand (semua platform).
 */
export function startTodaySheetAutoRefreshLoop() {
  const minutes = env.sheetAutoRefreshMinutes;
  if (!minutes || todaySheetAutoRefreshTimer) return;

  const ms = minutes * 60_000;
  todaySheetAutoRefreshTimer = setInterval(() => {
    refreshTodaySheetQuietly(`auto ${minutes}m`).catch((err) => {
      log.error({ err: err.message }, `[Sheets] auto refresh: ${err.message}`);
    });
  }, ms);

  log.info(
    { minutes },
    `[Sheets] Auto-refresh tab harian setiap ${minutes} menit (semua Post ID hari ini)`,
  );
}

export function stopTodaySheetAutoRefreshLoop() {
  if (todaySheetAutoRefreshTimer) {
    clearInterval(todaySheetAutoRefreshTimer);
    todaySheetAutoRefreshTimer = null;
  }
}

export function getDailyTabName(isoTimestamp) {
  const d = isoTimestamp ? new Date(isoTimestamp) : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: env.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .formatToParts(d)
    .reduce((acc, p) => {
      if (p.type !== 'literal') acc[p.type] = p.value;
      return acc;
    }, /** @type {Record<string,string>} */ ({}));

  return `${parts.year}-${parts.month}-${parts.day}`;
}

function normalizeNetwork(network) {
  const n = (network || '').toLowerCase().trim();
  if (n === 'twitter') return 'x';
  return n;
}

function mapNetworkToColumnKey(network) {
  const n = normalizeNetwork(network);
  return PLATFORM_COLUMNS.find((c) => c.key === n)?.key || n || null;
}

function quoteTab(tabName) {
  return `'${tabName.replace(/'/g, "''")}'`;
}

/**
 * Post ID dari kolom B tab harian (baris yang sudah pernah dicatat).
 * @param {string} [tabName] default: hari ini (TZ env)
 */
async function readDailyTabHeaderAndRows(tabName) {
  const tab = tabName || getDailyTabName();
  const spreadsheetId = await getSpreadsheetId();
  // Jangan panggil ensureDailySheetTab di sini — fungsi itu acquire withSheetLock,
  // yang menyebabkan deadlock saat readDailyTabHeaderAndRows dipanggil dari dalam
  // withSheetLock (misal: mergeTodayAccountsForWideSheet → collectTodayPublishLinks).
  // Tab sudah dijamin ada oleh ensureDailySheetTabCore sebelum write dilakukan.
  const sheets = getSheetsClient();
  try {
    const headerRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${quoteTab(tab)}!A1:ZZ1`,
    });
    const header = headerRes.data.values?.[0] || [];
    const lastCol = columnLetterFromIndex(Math.max(header.length, WIDE_ROW_HEADERS.length));
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${quoteTab(tab)}!A2:${lastCol}2000`,
    });
    return { header, rows: res.data.values || [], tab, spreadsheetId };
  } catch (err) {
    // Tab belum ada (tab baru hari ini) → kembalikan kosong
    if (
      err?.code === 400 ||
      String(err?.message || '').includes('Unable to parse range')
    ) {
      return { header: [], rows: [], tab, spreadsheetId };
    }
    throw err;
  }
}

function collectPostIdsFromDailyRows(header, rows) {
  const ids = new Set();

  if (isWideSheetHeader(header)) {
    const { instructions } = parseWideSheetHeader(header);
    const postIdCols = instructions.map((i) => i.postIdIdx);
    for (const row of rows) {
      if (String(row[0] || '').startsWith('REKAP')) continue;
      for (const col of postIdCols) {
        const cell = String(row[col] || '').trim();
        for (const id of splitPostIds(cell)) {
          if (isValidOutstandPostId(id)) ids.add(id);
        }
      }
    }
    return [...ids];
  }

  for (const row of rows) {
    const cell = String(row[1] ?? row[0] ?? '').trim();
    if (!cell || cell.startsWith('REKAP')) continue;
    for (const id of splitPostIds(cell)) {
      if (isValidOutstandPostId(id)) ids.add(id);
    }
  }
  return [...ids];
}

export async function readUnresolvedPostIds(tabName) {
  const accounts = await readPriorAccountsFromWideSheet(tabName, new Set());
  return [...new Set(accounts
    .filter(a => a.status === 'unknown' || a.status === 'pending')
    .map(a => a.postId).filter(Boolean))];
}

export async function readPostIdsFromDailyTab(tabName) {
  const { header, rows } = await readDailyTabHeaderAndRows(tabName);
  return collectPostIdsFromDailyRows(header, rows);
}

/**
 * Baca semua link yang tersimpan di sel Sheets tab hari ini — tanpa re-fetch
 * ke Woopsocial API dan tanpa melewati kolom "ghost" (tanpa hex key).
 *
 * Logika:
 * - Baca SEMUA kolom instruksi (termasuk ghost yang tidak punya hex key)
 * - Hanya ambil baris yang punya URL di sel Link
 * - Akun yang publish di beberapa sesi (URL sama/beda) dihitung semua
 * - Akun dengan sel Link kosong dilewati (tidak re-fetch dari API)
 */
export async function readPublishedLinksFromDailyTab(tabName, { includeNoUrl = false } = {}) {
  const { header, rows } = await readDailyTabHeaderAndRows(tabName || getDailyTabName());
  if (!isWideSheetHeader(header)) return [];

  const { instructions } = parseWideSheetHeader(header);
  if (!instructions.length) return [];

  const labelToNetwork = Object.fromEntries(
    Object.entries(PLATFORM_LABELS).map(([k, v]) => [v.toLowerCase(), k])
  );
  // Alias network mentah + 'twitter' → 'x'
  for (const net of Object.keys(PLATFORM_LABELS)) labelToNetwork[net] = net;
  labelToNetwork['twitter'] = 'x';

  const accounts = [];

  for (const row of rows) {
    if (String(row[0] || '').startsWith('REKAP')) continue;
    const platformLabel = String(row[0] || '').trim();
    const network = labelToNetwork[platformLabel.toLowerCase()] || '';
    const username = String(row[1] || '').trim().replace(/^@/, '');
    if (!network || !username) continue;

    for (const inst of instructions) {
      const linkCell = String(row[inst.linkIdx] || '').trim();
      const statusCell = String(row[inst.statusIdx] || '').trim();
      const status = statusCell.includes('✅')
        ? 'published'
        : statusCell.includes('❌')
          ? 'failed'
          : statusCell.includes('Belum pasti') ? 'unknown' : 'pending';

      if (!/^https?:\/\//i.test(linkCell)) {
        // Akun published tapi belum ada URL — sertakan jika diminta
        if (includeNoUrl && status === 'published') {
          accounts.push({ network, username, status, url: '' });
        }
        continue;
      }

      accounts.push({ network, username, status, url: linkCell });
    }
  }

  return accounts;
}

/**
 * Post ID instruksi terakhir (kolom Post ID paling kanan yang terisi).
 * @param {string} [tabName]
 */
export async function readLatestPostIdsFromDailyTab(tabName) {
  const { header, rows } = await readDailyTabHeaderAndRows(tabName);

  if (isWideSheetHeader(header)) {
    const { instructions } = parseWideSheetHeader(header);
    for (let i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][0] || '').startsWith('REKAP')) continue;
      for (let j = instructions.length - 1; j >= 0; j--) {
        const cell = String(rows[i][instructions[j].postIdIdx] || '').trim();
        const ids = splitPostIds(cell).filter((id) => isValidOutstandPostId(id));
        if (ids.length) return ids;
      }
    }
    return [];
  }

  for (let i = rows.length - 1; i >= 0; i--) {
    const cell = String(rows[i][1] ?? rows[i][0] ?? '').trim();
    if (!cell || cell.startsWith('REKAP')) continue;
    const ids = splitPostIds(cell).filter((id) => isValidOutstandPostId(id));
    if (ids.length) return ids;
  }
  return [];
}

async function ensureDailySheetTabCore(spreadsheetId, tabName, headerRow) {
  await resolveConflictTabs(spreadsheetId, { tabName });

  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });

  const exists = meta.data.sheets?.some((s) => s.properties?.title === tabName);
  const header = headerRow?.length ? headerRow : getWideBaseHeaderRow();

  if (!exists) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [{ addSheet: { properties: { title: tabName } } }],
        },
      });
      log.info({ tabName }, `[Sheets] Tab baru: ${tabName}`);
    } catch (err) {
      const retryMeta = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties.title',
      });
      const nowExists = retryMeta.data.sheets?.some(
        (s) => s.properties?.title === tabName
      );
      if (!nowExists) throw err;
      await resolveConflictTabs(spreadsheetId, { tabName });
    }
  }

  const lastCol = columnLetterFromIndex(header.length);
  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${quoteTab(tabName)}!A1:ZZ1`,
  });
  const currentHeader = headerRes.data.values?.[0] || [];
  if (!headerRow?.length && isWideSheetHeader(currentHeader)) return tabName;
  const needsUpdate =
    currentHeader.join('|') !== header.join('|') ||
    isLegacySheetHeader(currentHeader);

  if (needsUpdate) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${quoteTab(tabName)}!A1:${lastCol}1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [header] },
    });
    log.info({ tabName, cols: header.length }, `[Sheets] Header tab ${tabName} diperbarui`);
  }

  return tabName;
}

export async function ensureDailySheetTab(spreadsheetId, tabName, headerRow) {
  return withSheetLock(spreadsheetId, () =>
    ensureDailySheetTabCore(spreadsheetId, tabName, headerRow)
  );
}

export async function cleanupSheetConflictTabs(spreadsheetId) {
  return withSheetLock(spreadsheetId, () => resolveConflictTabs(spreadsheetId));
}

/** @deprecated Gunakan upsertPublishEventRow / refreshPublishResultsInSheet */
export async function appendPublishEventRow(event) {
  return upsertPublishEventRow(event);
}

/**
 * @param {{ postIds: string[], posts?: Array<object>, expectedAccountIds?: string[], timestamp?: string, baseCaption?: string }} input
 */
export async function recordPublishResultsToSheet({
  postIds,
  posts,
  expectedAccountIds,
  timestamp,
  baseCaption,
  folderName,
  targetLabel,
  mediaFiles,
  contentLabel,
  idempotencyKey,
}) {
  const ids = (postIds || []).filter(Boolean);
  const ts = timestamp || new Date().toISOString();
  const meta = {
    folderName,
    targetLabel,
    mediaFiles,
    contentLabel,
    idempotencyKey,
  };

  if (expectedAccountIds?.length) {
    registerPublishContext(ids, expectedAccountIds, baseCaption || '', ts, meta);
  }

  return refreshPublishResultsInSheet({
    postIds: ids,
    posts,
    expectedAccountIds,
    baseCaption,
    timestamp: ts,
    folderName,
    targetLabel,
    contentLabel:
      contentLabel ||
      buildContentLabel({
        folderName,
        caption: baseCaption,
        mediaFiles,
        targetLabel,
      }),
  });
}

/** @deprecated */
export async function recordPublishedPostsToSheet(input) {
  return recordPublishResultsToSheet(input);
}

/**
 * @param {object} payload
 * @param {(text: string) => Promise<void>} [notify]
 */
/**
 * Hapus tab harian (format YYYY-MM-DD) yang lebih lama dari retentionDays.
 * Tab non-tanggal (Sheet1, REKAP, dll) tidak tersentuh.
 * @param {{ retentionDays?: number, dryRun?: boolean }} [options]
 * @returns {Promise<{ deleted: string[], kept: string[], skipped: string[] }>}
 */
export async function deleteOldDailyTabs(options = {}) {
  const retentionDays = Math.max(1, options.retentionDays ?? env.sheetTabRetentionDays ?? 30);
  const dryRun = options.dryRun ?? false;

  const spreadsheetId = await getSpreadsheetId();
  const sheets = getSheetsClient();

  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });

  const allSheets = meta.data.sheets ?? [];
  const cutoffDate = getDailyTabName(
    new Date(Date.now() - retentionDays * 86_400_000).toISOString()
  );
  const DAILY_TAB_RE = /^\d{4}-\d{2}-\d{2}$/;

  const toDelete = [];
  const kept = [];
  const skipped = [];

  for (const sheet of allSheets) {
    const title = sheet.properties?.title ?? '';
    if (!DAILY_TAB_RE.test(title)) { skipped.push(title); continue; }
    if (title >= cutoffDate) { kept.push(title); continue; }
    toDelete.push({ title, sheetId: sheet.properties.sheetId });
  }

  // Pastikan minimal 1 tab tersisa di spreadsheet
  const totalAfter = allSheets.length - toDelete.length;
  if (totalAfter < 1 && toDelete.length) toDelete.shift();

  if (!dryRun && toDelete.length) {
    const CHUNK = 20;
    for (let i = 0; i < toDelete.length; i += CHUNK) {
      const chunk = toDelete.slice(i, i + CHUNK);
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: chunk.map(({ sheetId }) => ({ deleteSheet: { sheetId } })),
        },
      });
    }
  }

  return {
    deleted: toDelete.map((s) => s.title),
    kept,
    skipped,
  };
}

const LINKS_TAB_NAME = '🔗 Links';
const PROFILE_TAB_NAME = '👤 Profil Akun';

/**
 * Tulis daftar link ke tab khusus "🔗 Links" (dibuat jika belum ada, ditulis ulang tiap call).
 * Dipakai saat output /kopaslink terlalu panjang untuk Telegram.
 *
 * @param {string} dateLabel  label tanggal untuk header (mis. "2026-08-19")
 * @param {string[]} lines    array baris teks (platform name + URL + '' separator)
 * @returns {Promise<string>} URL spreadsheet
 */
export async function writeLinksToRightmostColumn(dateLabel, lines) {
  const spreadsheetId = await getSpreadsheetId();
  const sheets = getSheetsClient();

  // Pastikan tab "🔗 Links" ada
  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const exists = (meta.data.sheets || []).some(
    (s) => s.properties?.title === LINKS_TAB_NAME,
  );
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ addSheet: { properties: { title: LINKS_TAB_NAME, gridProperties: { columnCount: 1 } } } }],
      },
    });
    log.info(`[Sheets] Tab "${LINKS_TAB_NAME}" dibuat`);
  }

  // Hapus isi lama dulu agar baris dari run sebelumnya tidak tersisa
  await sheets.spreadsheets.values.clear({
    spreadsheetId,
    range: `${quoteTab(LINKS_TAB_NAME)}!A:B`,
  });

  // Tulis ulang isi tab — baris bernomor ("1. url") dipisah ke dua kolom (nomor | link)
  const values = [
    [`🔗 Link Hari Ini (${dateLabel})`, ''],
    ...lines.map((l) => {
      const m = l.match(/^(\d+)\.\s+(.+)$/);
      return m ? [m[1], m[2]] : [l, ''];
    }),
  ];
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${quoteTab(LINKS_TAB_NAME)}!A1`,
    valueInputOption: 'RAW',
    requestBody: { values },
  });

  log.info(
    { dateLabel, rows: values.length },
    `[Sheets] writeLinksToRightmostColumn: ${values.length} baris di tab "${LINKS_TAB_NAME}"`,
  );

  return getSpreadsheetUrl(spreadsheetId);
}

/**
 * Tulis daftar link profil akun ke tab khusus "👤 Profil Akun".
 * @param {Array<{ network: string, username: string, pageId?: string|null, profileUrl: string }>} accounts
 * @returns {Promise<string>} URL spreadsheet
 */
export async function writeProfileLinksToSheet(accounts) {
  const spreadsheetId = await getSpreadsheetId();
  const sheets = getSheetsClient();

  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const exists = (meta.data.sheets || []).some((s) => s.properties?.title === PROFILE_TAB_NAME);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: PROFILE_TAB_NAME } } }] },
    });
    log.info(`[Sheets] Tab "${PROFILE_TAB_NAME}" dibuat`);
  }

  await sheets.spreadsheets.values.clear({
    spreadsheetId,
    range: `${quoteTab(PROFILE_TAB_NAME)}!A:D`,
  });

  const sorted = [...accounts].sort((a, b) => {
    const ia = PLATFORM_SORT_ORDER.indexOf(a.network);
    const ib = PLATFORM_SORT_ORDER.indexOf(b.network);
    if (ia !== ib) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return (a.username || '').localeCompare(b.username || '', 'id');
  });

  const header = ['No', 'Platform', 'Username', 'URL Profil'];
  const rows = sorted.map((a, i) => [
    i + 1,
    PLATFORM_LABELS[a.network] || a.network || '',
    a.username ? `@${a.username}` : '',
    a.profileUrl || '',
  ]);

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${quoteTab(PROFILE_TAB_NAME)}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [header, ...rows] },
  });

  log.info({ count: sorted.length }, `[Sheets] writeProfileLinksToSheet: ${sorted.length} akun`);
  return getSpreadsheetUrl(spreadsheetId);
}

/**
 * Fix link TikTok di tab harian menggunakan platform_url dari feed PostForme.
 * Setiap baris TikTok di sheet dicari username-nya, lalu semua sel yang berisi
 * URL tiktok.com diganti dengan platform_url yang benar dari feed.
 *
 * @param {Map<string, string>} feedByUsername - username lowercase (tanpa @) → platform_url
 * @param {string} [tabName] - default: hari ini
 * @returns {Promise<{ updated: number, notFound: string[], alreadyCorrect: number }>}
 */
export async function fixTikTokLinksInSheet(feedByUsername, tabName) {
  const { header, rows, tab, spreadsheetId } = await readDailyTabHeaderAndRows(tabName);
  if (!rows.length) return { updated: 0, notFound: [], alreadyCorrect: 0 };

  const sheets = getSheetsClient();
  const tikTokLabel = PLATFORM_LABELS['tiktok'];

  const updates = [];
  const notFoundSet = new Set();
  let alreadyCorrect = 0;

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    if (String(row[0] || '').trim() !== tikTokLabel) continue;

    const rawUsername = String(row[1] || '').replace(/^@/, '').trim().toLowerCase();
    if (!rawUsername) continue;

    const newUrl = feedByUsername.get(rawUsername);
    if (!newUrl) { notFoundSet.add(rawUsername); continue; }

    for (let col = 0; col < row.length; col++) {
      const cell = String(row[col] || '');
      if (!cell.includes('tiktok.com')) continue;
      if (cell === newUrl) { alreadyCorrect++; continue; }

      // Jangan timpa jika video ID berbeda — berarti posting berbeda (2 broadcast hari ini)
      const existingVideoId = cell.match(/\/video\/(\d+)/i)?.[1];
      const newVideoId = newUrl.match(/\/video\/(\d+)/i)?.[1];
      if (existingVideoId && newVideoId && existingVideoId !== newVideoId) {
        alreadyCorrect++;
        continue;
      }

      // rows[0] = sheet row 2 (header is row 1), so sheet row = rowIdx + 2
      const colLetter = columnLetterFromIndex(col + 1);
      updates.push({ range: `${quoteTab(tab)}!${colLetter}${rowIdx + 2}`, values: [[normalizeXUrl(newUrl)]] });
    }
  }

  if (updates.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: 'USER_ENTERED', data: updates },
    });
  }

  log.info(
    { updated: updates.length, notFound: notFoundSet.size, alreadyCorrect },
    `[Sheets] fixTikTokLinksInSheet: ${updates.length} sel diperbarui`,
  );

  return { updated: updates.length, notFound: [...notFoundSet], alreadyCorrect };
}

/**
 * Domain identifier per platform untuk mendeteksi sel link di sheet.
 * @param {string} net
 * @returns {string[]}
 */
function platformDomains(net) {
  switch ((net || '').toLowerCase()) {
    case 'instagram': return ['instagram.com'];
    case 'facebook': return ['facebook.com'];
    case 'threads': return ['threads.com', 'threads.net'];
    case 'tiktok': return ['tiktok.com'];
    case 'youtube': return ['youtube.com', 'youtu.be'];
    case 'x': case 'twitter': return ['x.com', 'twitter.com'];
    case 'linkedin': return ['linkedin.com'];
    case 'pinterest': return ['pinterest.com'];
    case 'bluesky': return ['bsky.app', 'bsky.social'];
    default: return [];
  }
}

/**
 * Ekstrak identifier unik posting dari URL agar bisa membedakan "post berbeda"
 * vs "format URL berbeda untuk post yang sama".
 * @param {string} net - network lowercase
 * @param {string} url
 * @returns {string|null}
 */
function extractPostId(net, url) {
  const s = String(url || '').trim();
  switch (net) {
    case 'tiktok': {
      const m = s.match(/\/video\/(\d+)/i);
      return m?.[1] || null;
    }
    case 'instagram': {
      const m = s.match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/i);
      return m?.[1] || null;
    }
    case 'threads': {
      const m = s.match(/\/post\/([A-Za-z0-9_-]+)/i);
      return m?.[1] || null;
    }
    case 'facebook': {
      const m = s.match(/\/share\/r\/([A-Za-z0-9_-]+)/i)
        || s.match(/story_fbid=(\d+)/i)
        || s.match(/\/posts\/(\d+)/i)
        || s.match(/\/reel\/(\d+)/i);
      return m?.[1] || null;
    }
    default:
      return null;
  }
}

/**
 * Update link posting di sheet untuk semua platform dari data feed.
 * Mengisi sel link yang kosong dan memperbarui status pending ke "✅ Live".
 * @param {Map<string, Map<string, string>>} feedByPlatformUsername - network → Map<username_lower, url>
 * @param {string} [tabName]
 * @returns {Promise<{ updated: number, notFound: string[], alreadyCorrect: number, byPlatform: Record<string, number> }>}
 */
export async function repairVerifiedLinks(tabName = getDailyTabName(), networks = []) {
  const spreadsheetId = await getSpreadsheetId();
  return withSheetLock(spreadsheetId, async () => {
    const { header, rows, tab } = await readDailyTabHeaderAndRows(tabName);
    const { instructions } = parseWideSheetHeader(header);
    const labels = new Map(Object.entries(PLATFORM_LABELS).map(([net,label]) => [label.toLowerCase(), net]));
    const cells = [];
    for (const [index,row] of rows.entries()) {
      const label = String(row[0] || '').toLowerCase();
      const network = labels.get(label) || label;
      if (networks.length && !networks.includes(network)) continue;
      for (const {postIdIdx,linkIdx,statusIdx} of instructions) {
        const ids = splitPostIds(row[postIdIdx]);
        if (!ids.length || !String(row[statusIdx] || '').includes('✅')) continue;
        cells.push({ids, network, username: row[1], current: String(row[linkIdx] || '').trim(),
          range: quoteTab(tab) + '!' + columnLetterFromIndex(linkIdx + 1) + (index + 2)});
      }
    }
    const ids = [...new Set(cells.flatMap(c => c.ids))];
    const results = await getPostResultsBatch(ids);
    const data = [];
    for (const cell of cells) {
      const url = verifiedResultUrl(cell, results);
      if (url && url !== cell.current) data.push({range:cell.range, values:[[url]]});
    }
    if (data.length) await getSheetsClient().spreadsheets.values.batchUpdate({
      spreadsheetId, requestBody: {valueInputOption:'RAW', data},
    });
    return data.length;
  });
}

export async function fixLinksInSheet(feedByPlatformUsername, tabName) {
  const { header, rows, tab, spreadsheetId } = await readDailyTabHeaderAndRows(tabName);
  if (!rows.length) return { updated: 0, notFound: [], alreadyCorrect: 0, byPlatform: {} };

  const { instructions } = parseWideSheetHeader(header);
  if (!instructions.length) return { updated: 0, notFound: [], alreadyCorrect: 0, byPlatform: {} };

  const sheets = getSheetsClient();
  const labelToNet = new Map(
    Object.entries(PLATFORM_LABELS).map(([net, lbl]) => [lbl, net])
  );
  // Alias: nilai network mentah sebagai fallback label (baris lama sebelum normalisasi)
  for (const net of Object.keys(PLATFORM_LABELS)) labelToNet.set(net, net);
  labelToNet.set('twitter', 'x'); // 'twitter' di sheet → network 'x'

  const updates = [];
  let alreadyCorrect = 0;
  let skipped = 0;
  const updatedByNet = {};
  const notFoundByNet = {};
  const debugSamples = []; // untuk diagnostic: max 5 sample
  // Sel TikTok dengan /video/{id} (tanpa @username) yang perlu di-resolve via HTTP redirect
  const needsResolve = [];
  // Cursor per (net:username): berapa instruction block sudah dikonsumsi untuk akun ini.
  // Digunakan saat feedForNet menyimpan array URL (semua posting hari ini, oldest-first).
  const urlCursor = new Map();

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const platformLabel = String(row[0] || '').trim();
    const net = labelToNet.get(platformLabel);
    if (!net) continue;

    const feedForNet = feedByPlatformUsername.get(net);
    const hasTikKey = net === 'tiktok' && feedByPlatformUsername.has('tiktok');
    if (!feedForNet?.size && !hasTikKey) continue;

    const rawUsername = String(row[1] || '').replace(/^@/, '').trim().toLowerCase();
    if (!rawUsername) continue;

    const rawEntry = feedForNet?.get(rawUsername);
    if (!rawEntry) {
      // X: kalau sel sudah ada 'twitter.com/user/status/ID' → konversi langsung ke x.com/username/status/ID
      if (net === 'x') {
        for (const { linkIdx, statusIdx, postIdIdx } of instructions) {
          const linkCell = String(row[linkIdx] ?? '');
          const statusCell = String(row[statusIdx] ?? '');
          const postIdCell = String(row[postIdIdx] ?? '');
          if (!statusCell.trim() && !postIdCell.trim()) continue;
          const m = linkCell.match(/twitter\.com\/user\/status\/(\d+)/i);
          if (!m) continue;
          const fixedUrl = `https://x.com/${rawUsername}/status/${m[1]}`;
          updates.push({
            range: `${quoteTab(tab)}!${columnLetterFromIndex(linkIdx + 1)}${rowIdx + 2}`,
            values: [[fixedUrl]],
          });
          updatedByNet['x'] = (updatedByNet['x'] || 0) + 1;
        }
        continue;
      }
      // TikTok: walau feed PostForme kosong untuk akun ini, tetap scan sel /video/{id}
      // agar second-pass resolver (cache handle + HTTP/oEmbed) tetap bisa menambah @handle asli.
      if (net === 'tiktok') {
        let queuedAny = false;
        for (const { linkIdx, statusIdx, postIdIdx } of instructions) {
          const linkCell = String(row[linkIdx] ?? '').trim();
          const statusCell = String(row[statusIdx] ?? '');
          const postIdCell = String(row[postIdIdx] ?? '');
          if (!statusCell.trim() && !postIdCell.trim()) continue;
          if (/tiktok\.com\/video\/\d+/i.test(linkCell) && !linkCell.includes('/@')) {
            needsResolve.push({
              range: `${quoteTab(tab)}!${columnLetterFromIndex(linkIdx + 1)}${rowIdx + 2}`,
              url: linkCell,
              username: rawUsername,
            });
            queuedAny = true;
          }
        }
        if (!queuedAny) {
          if (!notFoundByNet[net]) notFoundByNet[net] = new Set();
          notFoundByNet[net].add(rawUsername);
        }
        continue;
      }
      if (!notFoundByNet[net]) notFoundByNet[net] = new Set();
      notFoundByNet[net].add(rawUsername);
      continue;
    }
    // Array → cursor mode (semua URL hari ini urut oldest-first); string → single mode
    const urlList = Array.isArray(rawEntry) ? rawEntry : null;
    const cursorKey = `${net}:${rawUsername}`;

    const domains = platformDomains(net);
    const sheetRow = rowIdx + 2;

    for (const { linkIdx, statusIdx, postIdIdx } of instructions) {
      const linkCell = String(row[linkIdx] ?? '');
      const statusCell = String(row[statusIdx] ?? '');
      const postIdCell = String(row[postIdIdx] ?? '');

      // Skip instruction blocks tanpa data (tidak ada posting untuk instruksi ini)
      if (!statusCell.trim() && !postIdCell.trim()) continue;

      // Resolve URL untuk instruction block ini
      let newUrl;
      let hasDedicatedUrl = false;
      if (urlList) {
        const cursorIdx = urlCursor.get(cursorKey) || 0;
        urlCursor.set(cursorKey, cursorIdx + 1);
        if (cursorIdx < urlList.length) {
          newUrl = urlList[cursorIdx];
          hasDedicatedUrl = true;
        } else {
          newUrl = urlList[urlList.length - 1];
        }
      } else {
        newUrl = rawEntry;
      }

      const isPending = /pending|⏳/i.test(statusCell) || statusCell.trim() === '';
      const hasMatchDomain = domains.some((d) => linkCell.includes(d));
      const isEmptyLink = !linkCell.trim();

      let shouldUpdate = false;
      if (hasDedicatedUrl) {
        // URL dari array (2× posting) — percaya urutan cursor, update kalau berbeda
        shouldUpdate = isEmptyLink || linkCell !== newUrl;
      } else {
        // Single URL dari feed — selalu update kalau domain cocok dan URL beda
        // isDifferentPost tidak dipakai lagi: 2× accounts sudah dilindungi via hasDedicatedUrl cursor
        const isNotValidUrl = !!(linkCell && !linkCell.startsWith('http'));
        const isWrongLink = (hasMatchDomain || isNotValidUrl) && linkCell !== newUrl;
        shouldUpdate = isEmptyLink || isWrongLink;
      }

      // Jangan downgrade URL TikTok yang sudah punya @handle valid ke URL bare /video/ atau display name
      if (net === 'tiktok' && shouldUpdate && !isEmptyLink) {
        const existingMatch = linkCell.match(/tiktok\.com\/@([^/%\s?#]+)\/video\/\d+/i);
        const newMatch = newUrl.match(/tiktok\.com\/@([^/%\s?#]+)\/video\/\d+/i);
        const existingHasValidHandle = !!(existingMatch && /^[\x00-\x7F]+$/.test(existingMatch[1]) && existingMatch[1].toLowerCase() !== 'username');
        const newHasValidHandle = !!(newMatch && /^[\x00-\x7F]+$/.test(newMatch[1]) && newMatch[1].toLowerCase() !== 'username');
        if (existingHasValidHandle && !newHasValidHandle) {
          shouldUpdate = false;
          alreadyCorrect++;
        }
      }

      if (shouldUpdate) {
        updates.push({
          range: `${quoteTab(tab)}!${columnLetterFromIndex(linkIdx + 1)}${sheetRow}`,
          values: [[normalizeXUrl(newUrl)]],
        });
        if (isPending) {
          updates.push({
            range: `${quoteTab(tab)}!${columnLetterFromIndex(statusIdx + 1)}${sheetRow}`,
            values: [['✅ Live']],
          });
        }
        updatedByNet[net] = (updatedByNet[net] || 0) + 1;
        if (debugSamples.length < 5) debugSamples.push({ net, user: rawUsername, result: 'updated', old: linkCell?.slice(0, 60), new: newUrl?.slice(0, 60) });
        if (net === 'tiktok' && /tiktok\.com\/video\/\d+/i.test(newUrl) && !newUrl.includes('/@')) {
          needsResolve.push({
            range: `${quoteTab(tab)}!${columnLetterFromIndex(linkIdx + 1)}${sheetRow}`,
            url: newUrl,
            username: rawUsername,
          });
        }
      } else if (hasMatchDomain && linkCell === newUrl) {
        alreadyCorrect++;
        if (debugSamples.length < 5) debugSamples.push({ net, user: rawUsername, result: 'correct', url: linkCell?.slice(0, 60) });
        // Bare TikTok URL (sama dengan feed tapi tanpa @username) → perlu resolve via HTTP redirect
        if (net === 'tiktok' && /tiktok\.com\/video\/\d+/i.test(linkCell) && !linkCell.includes('/@')) {
          needsResolve.push({
            range: `${quoteTab(tab)}!${columnLetterFromIndex(linkIdx + 1)}${sheetRow}`,
            url: linkCell,
            username: rawUsername,
          });
        }
      } else {
        skipped++;
        if (debugSamples.length < 5) {
          const existingPostId = extractPostId(net, linkCell);
          const newPostId = extractPostId(net, newUrl);
          debugSamples.push({ net, user: rawUsername, result: 'skipped', reason: !linkCell.trim() ? 'empty' : !hasMatchDomain ? 'no-domain' : (existingPostId && newPostId && existingPostId !== newPostId) ? `diff-post(${existingPostId?.slice(-6)}≠${newPostId?.slice(-6)})` : 'same-url', old: linkCell?.slice(0, 60), new: newUrl?.slice(0, 60) });
        }
        // TikTok /video/{id} tanpa @username → masukkan ke antrian resolve
        if (net === 'tiktok' && /tiktok\.com\/video\/\d+/i.test(linkCell) && !linkCell.includes('/@')) {
          needsResolve.push({
            range: `${quoteTab(tab)}!${columnLetterFromIndex(linkIdx + 1)}${sheetRow}`,
            url: linkCell,
            username: rawUsername,
          });
        }
      }
    }
  }

  if (updates.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: 'USER_ENTERED', data: updates },
    });
  }

  log.info({ updated: updates.length, byPlatform: updatedByNet, skipped, needsResolve: needsResolve.length }, '[Sheets] fixLinksInSheet selesai');
  return {
    updated: updates.length,
    notFound: Object.values(notFoundByNet).flatMap((s) => [...s]),
    alreadyCorrect,
    skipped,
    debugSamples,
    needsResolve,
    byPlatform: updatedByNet,
    spreadsheetId,
    tab,
  };
}

export async function recordWebhookToSheet(payload, notify) {
  const event = payload?.event;
  if (event !== 'post.published' && event !== 'post.error') {
    return { recorded: 0 };
  }

  const postId = payload.data?.postId || '';
  if (!postId) return { recorded: 0 };

  const ctx = getPublishContext(postId);
  const postIds = ctx?.postIds?.length ? ctx.postIds : [postId];

  try {
    const result = await refreshPublishResultsInSheet({
      postIds,
      expectedAccountIds: ctx?.expectedAccountIds,
      baseCaption: ctx?.baseCaption || '',
      timestamp: ctx?.timestamp || payload.timestamp,
    });

    refreshTodaySheetQuietly('webhook').catch((err) => {
      log.warn({ err: err.message }, `[Sheets] webhook full-tab refresh: ${err.message}`);
    });

    if (notify) {
      const ctxStale =
        ctx?.mediaFilesDay && ctx.mediaFilesDay !== getWibDayKey();
      let notifyText = formatWebhookNotify(result.summary, postIds.join(', '));
      if (ctxStale && event === 'post.published') {
        notifyText +=
          `\n\n⚠️ *Konten batch ${ctx.mediaFilesDay}* baru live dari antrian — ` +
          `bukan folder hari ini. Cek profil & batalkan sisa antrian: \`/stop\``;
      }
      await notify(notifyText);
    }

    return {
      recorded: result.recorded,
      tabName: result.tabName,
      summary: result.summary,
      updated: result.updated,
    };
  } catch (err) {
    log.error({ err: err?.message, stack: err?.stack }, `[Sheets] webhook refresh: ${err?.message || err}`);
    return { recorded: 0 };
  }
}
