/**
 * Persistent cache post ID hari ini.
 *
 * Menyimpan post ID ke data/today-post-ids.json saat publish,
 * sehingga /refresh tetap bisa menemukan post ID meski PostForme
 * sudah menghapus post dari /v1/social-posts (terjadi setelah diproses).
 *
 * Format: { "YYYY-MM-DD": ["id1", "id2", ...] }
 * Hanya dua hari terakhir disimpan untuk mencegah file membesar.
 */

import fs from 'fs/promises';
import { dataPath } from './dataPath.js';
import { getWibDayKey } from './wibTime.js';

const FILE = dataPath('today-post-ids.json');

/** @type {Record<string, string[]> | null} */
let _mem = null;

async function load() {
  if (_mem) return _mem;
  try {
    const raw = await fs.readFile(FILE, 'utf8');
    _mem = JSON.parse(raw);
  } catch {
    _mem = {};
  }
  return _mem;
}

async function persist(data) {
  await fs.mkdir(FILE.replace(/\/[^/]+$/, ''), { recursive: true });
  await fs.writeFile(FILE, JSON.stringify(data, null, 2), 'utf8');
}

/**
 * Simpan satu atau beberapa post ID untuk hari ini (WIB).
 * Idempoten — duplikat diabaikan.
 * @param {string | string[]} ids
 */
export async function savePostIds(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean);
  if (!list.length) return;

  const today = getWibDayKey();
  const data = await load();

  // Jaga hanya dua hari terakhir
  const days = Object.keys(data).sort();
  for (const d of days) {
    if (d < today && days.length > 1) delete data[d];
  }

  if (!data[today]) data[today] = [];
  const existing = new Set(data[today]);
  let changed = false;
  for (const id of list) {
    if (!existing.has(id)) {
      data[today].push(id);
      existing.add(id);
      changed = true;
    }
  }
  if (changed) await persist(data);
}

/**
 * Ambil semua post ID yang tersimpan untuk hari ini (WIB).
 * @returns {Promise<string[]>}
 */
export async function getTodayPostIds() {
  const today = getWibDayKey();
  const data = await load();
  return data[today] ?? [];
}
