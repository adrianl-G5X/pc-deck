// Preuve d'identité entre l'appareil et le PC, sans jamais envoyer le jeton secret sur le réseau.
// Chacun tire un nombre au hasard, et prouve qu'il connaît le secret en le mélangeant à ces nombres (HMAC-SHA-256).
// Écrit à la main : le navigateur ne fournit son chiffrement (crypto.subtle) qu'en https, pas en http://192.168.x.x.
// Même fichier pour la tablette (window.Secure) et pour les tests du PC (require).
const Secure = (() => {
  const K = [];
  const H0 = [];
  // Constantes de SHA-256 : partie décimale des racines carrées et cubiques des premiers nombres premiers
  for (let n = 2; K.length < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (H0.length < 8) H0.push((Math.sqrt(n) % 1) * 2 ** 32 | 0);
    K.push((Math.cbrt(n) % 1) * 2 ** 32 | 0);
  }
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  function sha256(bytes) {
    const size = (((bytes.length + 8) >> 6) + 1) * 64;
    const data = new Uint8Array(size);
    data.set(bytes);
    data[bytes.length] = 0x80;
    const view = new DataView(data.buffer);
    view.setUint32(size - 4, bytes.length * 8);
    const h = H0.slice();
    const w = new Int32Array(64);
    for (let at = 0; at < size; at += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getInt32(at + i * 4);
      for (let i = 16; i < 64; i++) {
        const a = w[i - 15], b = w[i - 2];
        w[i] = w[i - 16] + w[i - 7] + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10));
      }
      let [a, b, c, d, e, f, g, x] = h;
      for (let i = 0; i < 64; i++) {
        const t1 = (x + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
        const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        x = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      [a, b, c, d, e, f, g, x].forEach((v, i) => { h[i] = (h[i] + v) | 0; });
    }
    const out = new Uint8Array(32);
    h.forEach((v, i) => new DataView(out.buffer).setInt32(i * 4, v));
    return out;
  }

  const utf8 = (text) => new TextEncoder().encode(text);
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const join = (a, b) => { const r = new Uint8Array(a.length + b.length); r.set(a); r.set(b, a.length); return r; };

  // Même résultat que crypto.createHmac('sha256', key).update(text).digest('hex')
  function hmac(key, text) {
    let k = utf8(key);
    if (k.length > 64) k = sha256(k);
    const pad = (v) => Uint8Array.from({ length: 64 }, (_, i) => (k[i] || 0) ^ v);
    return hex(sha256(join(pad(0x5c), sha256(join(pad(0x36), utf8(text))))));
  }

  const keyOf = (token) => hex(sha256(utf8(token))); // ce que le PC garde du jeton
  const nonce = () => hex(crypto.getRandomValues(new Uint8Array(16)));
  const same = (a, b) => { // comparaison sans fuite de temps
    a = String(a); b = String(b);
    let diff = a.length ^ b.length;
    for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  };

  return {
    keyOf, hmac,
    // 1. L'appareil se présente : début de l'empreinte (pas secret) et son nombre au hasard
    start(token) {
      const mine = nonce();
      return { mine, message: { type: 'auth-start', id: keyOf(token).slice(0, 12), nonce: mine } };
    },
    // 2. Le PC doit prouver qu'il est le bon ; sinon null, et on ne lui répond pas
    answer(token, mine, challenge) {
      const key = keyOf(token), theirs = String(challenge.nonce);
      if (!/^[0-9a-f]{32}$/.test(theirs) || !same(challenge.proof, hmac(key, `pc|${mine}|${theirs}`))) return null;
      return { type: 'auth-proof', proof: hmac(key, `appareil|${mine}|${theirs}`) };
    },
  };
})();
if (typeof module !== 'undefined') module.exports = Secure;
