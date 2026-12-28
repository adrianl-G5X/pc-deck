// Appairage par code à usage unique, valable 5 minutes : npm test
process.env.PCDECK_DATA = require('path').join(require('os').tmpdir(), 'pcdeck-auth-test-' + process.pid);
const assert = require('node:assert');
const fs = require('fs');
const auth = require('./auth');

assert.throws(() => auth.pair('123456', '10.0.0.2', 'x'), /Pas de code/, 'sans code en cours : refus');
let { code } = auth.newPairingCode();
assert.match(code, /^\d{6}$/);
const wrong = code === '000000' ? '111111' : '000000';
assert.throws(() => auth.pair(wrong, '10.0.0.2', 'x'), /incorrect/);
const token = auth.pair(code, '10.0.0.2', 'Tablette');
assert.ok(auth.isValidToken(token), 'le jeton reçu est accepté ensuite');
assert.throws(() => auth.pair(code, '10.0.0.3', 'y'), /Pas de code/, 'usage unique');
assert.deepStrictEqual(auth.pairingStatus().paired, ['Tablette']);

// Expiration après 5 minutes
({ code } = auth.newPairingCode());
const realNow = Date.now;
Date.now = () => realNow() + 5 * 60 * 1000 + 1;
assert.throws(() => auth.pair(code, '10.0.0.4', 'z'), /expiré/);
Date.now = realNow;

// 10 mauvais essais (plusieurs appareils) : le code est annulé
({ code } = auth.newPairingCode());
for (let i = 0; i < 10; i++) { try { auth.pair(String((Number(code) + 1 + i) % 1e6).padStart(6, '0'), `10.0.1.${i}`, 'pirate'); } catch {} }
assert.throws(() => auth.pair(code, '10.0.0.9', 'ok'), /Pas de code/);
assert.ok(!auth.isValidToken('f'.repeat(64)));

// Connexion sans envoyer le jeton : même calcul des deux côtés (client/secure.js écrit à la main, crypto de Node ici)
const crypto = require('crypto');
const Secure = require('../client/secure');
for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 500]) {
  const text = 'é'.repeat(n);
  assert.strictEqual(Secure.hmac('clé'.repeat(n), text), crypto.createHmac('sha256', 'clé'.repeat(n)).update(text).digest('hex'), `HMAC, ${n} caractères`);
  assert.strictEqual(Secure.keyOf(text), crypto.createHash('sha256').update(text).digest('hex'));
}
const hello = Secure.start(token);
const ch = auth.challenge(hello.message.id, hello.message.nonce);
const reply = Secure.answer(token, hello.mine, ch);
assert.ok(!JSON.stringify([hello.message, ch, reply]).includes(token), 'le jeton ne passe jamais');
assert.ok(auth.checkProof(ch, reply.proof), 'bon appareil accepté');
assert.ok(!auth.checkProof(auth.challenge(hello.message.id, hello.message.nonce), reply.proof), 'ancienne réponse rejouée : refusée');
assert.ok(!auth.checkProof(ch, ch.proof) && !auth.checkProof(ch, undefined) && !auth.checkProof(null, reply.proof));
assert.strictEqual(Secure.answer(token, hello.mine, { nonce: ch.nonce, proof: '0'.repeat(64) }), null, 'faux PC : pas de réponse');
assert.strictEqual(auth.challenge('000000000000', hello.message.nonce), null, 'appareil inconnu');
auth.removeDevice(hello.message.id);
assert.ok(!auth.checkProof(ch, reply.proof), 'appareil retiré : refusé');

fs.rmSync(process.env.PCDECK_DATA, { recursive: true, force: true });
console.log('Appairage : code unique, expiration, annulation : OK');
