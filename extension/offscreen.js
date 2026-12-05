// Plays the Call Desk ring. An offscreen document may play audio without a click on the page,
// so the ring works even when the Call Desk tab was opened and never touched.
let A = null, TONE = '';
// ring tones: [loop seconds, loudness, [start, end, Hz or [Hz,Hz]]...]  (same table as TONES in the app)
const TONES = { classic: [4, .6, [[0, .4, 880], [.5, .9, 660], [1.0, 1.4, 880]]], soft: [4, .35, [[0, .7, 523], [.9, 1.6, 440]]],
  loud: [2, .95, [[0, .2, 1050], [.3, .5, 1050], [.6, .8, 1050], [.9, 1.1, 1050]]], phone: [3, .5, [[0, .4, [400, 450]], [.6, 1.0, [400, 450]]]] };
function ringUrl(tone) {
  const T = TONES[tone] || TONES.classic, sr = 8000, n = sr * T[0], buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf), w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const t = i / sr, tn = T[2].find(x => t >= x[0] && t < x[1]); let y = 0; if (tn) { const a = Math.min(1, (t - tn[0]) * 40, (tn[1] - t) * 40), f = [].concat(tn[2]); y = f.reduce((s, hz) => s + Math.sin(2 * Math.PI * hz * t), 0) / f.length * a * T[1]; } v.setInt16(44 + i * 2, y * 32767, true); }
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
chrome.runtime.onMessage.addListener((m, s, reply) => {
  if (!m || m.target !== 'offscreen') return;
  const custom = m.tone === 'custom' && typeof m.data === 'string' && /^data:audio\//.test(m.data);
  const tone = custom ? 'custom:' + m.data.length + m.data.slice(-32) : TONES[m.tone] ? m.tone : (TONE || 'classic');
  if (!A || tone !== TONE) { if (A) A.pause(); A = new Audio(custom ? m.data : ringUrl(TONES[tone] ? tone : 'classic')); A.loop = true; TONE = tone; }   // custom = the team's own sound (set by an admin)
  if (m.ring) { if (m.vol) A.volume = Math.min(1, Math.max(.1, m.vol / 100)); A.currentTime = 0; A.play().then(() => reply({ ok: true, tone, vol: A.volume })).catch(e => reply({ ok: false, error: String(e) })); return true; }
  A.pause(); A.currentTime = 0; reply({ ok: true });
});
