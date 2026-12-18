import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { applyTestEnv } from './helpers/testEnv.js';

test('output AI tanpa blok platform (mis. hanya X) memberi caption fallback, bukan loop AI tanpa akhir', async t => {
  applyTestEnv();
  process.env.TOKENPLUS_API_KEY = 'test_tokenplus_key';
  const original = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = original; });
  let calls = 0;
  axios.defaults.adapter = async config => {
    if (++calls > 5) throw new Error('loop: AI dipanggil berulang');
    return { status: 200, headers: {}, config, data: { choices: [{ message: {
      content: 'Pemerintah menyalurkan bantuan untuk 12.247 pengungsi Papua. Apa yang bisa kita lakukan?' } }] } };
  };
  const { generateCaptionsByNetwork } = await import('../src/services/ai.js');
  const result = await generateCaptionsByNetwork({
    folderName: 'papua', mediaFiles: [{ name: 'a.mp4', mimeType: 'video/mp4' }], targetNetworks: ['x'],
  });
  assert.equal(calls, 1);
  assert.match(result.captionsByNetwork.x, /12\.247 pengungsi Papua/);
  assert.ok(result.captionsByNetwork.x.length <= 275);
});
