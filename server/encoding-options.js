function normalizeEncoder(value) {
  return String(value || '').trim().toLowerCase() === 'x265' ? 'x265' : 'x264';
}

const TUNES = new Set(['none', 'film', 'animation', 'grain', 'stillimage', 'fastdecode', 'zerolatency', 'psnr', 'ssim']);

function normalizeTune(value) {
  const tune = String(value || '').trim().toLowerCase();
  return TUNES.has(tune) ? tune : 'film';
}

module.exports = { normalizeEncoder, normalizeTune };
