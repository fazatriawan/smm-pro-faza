/** @type {Record<string, { label: string, prompt: string }>} */
export const CAPTION_TONES = {
  informative: {
    label: '📰 Informatif',
    prompt:
      'Gaya INFORMATIF: jelas, faktual, minim hype, cocok berita/ekonomi. Hindari clickbait berlebihan.',
  },
  viral: {
    label: '🔥 Viral',
    prompt:
      'Gaya VIRAL: hook kuat di awal, CTA ajak komentar/share, tetap relevan dengan media. ' +
      'Hindari metafor klise (jas hujan, badai) kecuali memang ada di video. Fokus fakta & manfaat.',
  },
  formal: {
    label: '🏛 Formal',
    prompt:
      'Gaya FORMAL: sopan, profesional, seperti rilis media/korporat, tanpa slang berlebihan.',
  },
  genz: {
    label: '✨ Gen Z / Santai',
    prompt:
      'Gaya GEN Z / SANTAI: bahasa cair, natural, relatable kayak ngobrol sama temen. ' +
      'Boleh pakai singkatan umum (btw, ngl, fyi, literally, literally gak nyangka, dll) dan ekspresi Gen Z ' +
      '(no cap, real talk, fr fr, gaskeun, dll) tapi jangan berlebihan. ' +
      'Ajak engagement: tanya pendapat, minta komen, atau kasih pilihan jawaban di caption. ' +
      'Hook di kalimat pertama harus bikin penasaran atau relate. ' +
      'Hashtag tetap relevan dan sesuai topik — jangan asal tempel hashtag trending yang tidak nyambung.',
  },
};

export function getTonePrompt(toneKey) {
  return CAPTION_TONES[toneKey]?.prompt || '';
}

export function getToneLabel(toneKey) {
  return CAPTION_TONES[toneKey]?.label || toneKey;
}
