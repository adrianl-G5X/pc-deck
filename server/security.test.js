// Sécurité du serveur : lance un vrai PC Deck (dossier et port à part) et essaie de le piéger : npm test
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const Secure = require('../client/secure');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcdeck-security-test-'));
const uploads = path.join(dir, 'recus');
fs.mkdirSync(uploads);
fs.writeFileSync(path.join(uploads, 'essai.txt'), 'bonjour');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.default.json'), 'utf8'));
delete config.autostart;
// uploadDir n'accepte que les chemins Windows : ailleurs, le dossier Téléchargements du faux profil sert à la place
const win = process.platform === 'win32';
if (!win) { fs.mkdirSync(path.join(dir, 'Downloads')); fs.copyFileSync(path.join(uploads, 'essai.txt'), path.join(dir, 'Downloads', 'essai.txt')); }
fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...config, buttons: [], usb: { enabled: false }, remoteControl: { enabled: true }, ...(win ? { uploadDir: uploads } : {}) }));
const shared = win ? path.join(uploads, 'essai.txt') : path.join(dir, 'Downloads', 'essai.txt');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let PORT, USB, server, log = '';

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
async function start() {
  PORT = await freePort();
  server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, ...(win ? {} : { HOME: dir }), PORT: String(PORT), PCDECK_DATA: dir, PCDECK_UPDATE_URL: 'http://127.0.0.1:9/aucune' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => { log += d; });
  for (let i = 0; i < 300 && !USB; i++) { await wait(100); USB = Number(/câble USB : (\d+)/.exec(log)?.[1]) || 0; }
  assert.ok(USB, `le serveur ne démarre pas :\n${log}`);
}
// Demande brute : fetch refuserait d'envoyer une adresse mal formée
const raw = (text, port = PORT) => new Promise((resolve) => {
  let out = '';
  const s = net.connect(port, '127.0.0.1', () => s.write(text));
  s.on('data', (d) => { out += d; });
  s.on('error', () => {});
  s.on('close', () => resolve(out));
  setTimeout(() => s.destroy(), 600);
});
const get = (p, opts = {}, port = PORT) => fetch(`http://localhost:${port}${p}`, opts);
// Connexion ; inbox[type] : dernier message reçu de ce type
async function open(port = PORT) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const inbox = {};
  ws.on('message', (d) => { const m = JSON.parse(d); inbox[m.type] = m; });
  ws.on('error', () => {});
  await new Promise((r) => ws.on('open', r));
  const ask = async (msg, type) => {
    delete inbox[type];
    ws.send(JSON.stringify(msg));
    for (let i = 0; i < 400 && !inbox[type]; i++) await wait(50); // 20 s : Windows met parfois du temps à lancer PowerShell
    assert.ok(inbox[type], `pas de réponse « ${type} » à ${msg.type}`);
    return inbox[type];
  };
  return { ws, inbox, ask };
}
const alive = async (what) => {
  assert.strictEqual(server.exitCode, null, `${what} : le serveur s'est arrêté\n${log.slice(-600)}`);
  assert.strictEqual((await get('/')).status, 200, what);
};

(async () => {
  await start();

  // Demandes mal formées, sans être connecté : refusées, sans arrêter le serveur
  for (const line of ['GET /%00', 'GET http://[', 'GET //', 'GET /%E0%A4%A']) {
    await raw(`${line} HTTP/1.1\r\nHost: x\r\n\r\n`);
    await alive(line);
  }
  await raw('GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  await alive('connexion mal formée');
  for (const text of ['null', '3', '[]', '"x"', '{"type":{}}', '{"type":"auth-start"}', '{"type":"auth-proof"}', '{"type":"pair","code":{}}', 'x'.repeat(600 * 1024)]) {
    const { ws } = await open();
    ws.send(text);
    await wait(80);
    ws.terminate();
    await alive(text.slice(0, 30));
  }
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%5cpackage.json', '/CON', '/con.js'])
    assert.match(await raw(`GET ${p} HTTP/1.1\r\nHost: x\r\n\r\n`), /^HTTP\/1\.1 404/, p);

  // Cadre invisible sur un autre site : interdit
  assert.strictEqual((await get('/settings')).headers.get('x-frame-options'), 'SAMEORIGIN');

  // Câble USB : l'interface oui, les pages de ce PC jamais
  assert.strictEqual((await get('/', {}, USB)).status, 200);
  for (const host of [`localhost:${PORT}`, `localhost:${USB}`]) for (const [m, p] of [['GET', '/settings'], ['GET', '/api/settings'], ['POST', '/api/settings/test'], ['GET', '/connect'], ['POST', '/api/pairing'], ['GET', '/api/stats']])
    assert.match(await raw(`${m} ${p} HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 0\r\n\r\n`, USB), /^HTTP\/1\.1 403/, `USB : ${m} ${p}`);
  assert.strictEqual((await get('/api/settings')).status, 200, 'sur ce PC : toujours ouvert');
  assert.strictEqual((await get('/api/settings', { headers: { Origin: 'http://localhost:3000' } })).status, 403, 'autre page locale');

  // Fond d'écran (photo personnelle) : seulement avec la clé donnée aux appareils connectés
  assert.strictEqual((await get('/wallpaper/info', {}, USB)).status, 403);
  assert.strictEqual((await get('/wallpaper/info')).status, 200);
  // Import : une image piégée est refusée
  const check = async (b) => (await (await get('/api/settings/check', { method: 'POST', body: JSON.stringify({ buttons: [{ id: 'a', action: { type: 'lock' }, ...b }] }) })).json());
  assert.deepStrictEqual(await check({}), { ok: true });
  assert.match((await check({ logoImage: 'x" onerror="alert(1)' })).error, /logoImage/);
  assert.match((await check({ color: 'red"><img src=x>' })).error, /color/);

  // Appairage, puis connexion par preuve (aussi par le câble)
  const { code } = await (await get('/api/pairing', { method: 'POST' })).json();
  const a = await open();
  const { token } = await a.ask({ type: 'pair', code, device: 'Essai' }, 'paired');
  for (const port of [PORT, USB]) {
    const b = await open(port);
    const { mine, message } = Secure.start(token);
    const reply = Secure.answer(token, mine, await b.ask(message, 'auth-challenge'));
    const { wallKey } = await b.ask(reply, 'hello');
    assert.strictEqual((await get(`/wallpaper/info?k=${wallKey}`, {}, USB)).status, 200);
    b.ws.terminate();
  }
  const bad = await open();
  await bad.ask({ type: 'auth-start', id: Secure.keyOf(token).slice(0, 12), nonce: '0'.repeat(32) }, 'auth-challenge');
  await bad.ask({ type: 'auth-proof', proof: '0'.repeat(64) }, 'auth-error');
  await bad.ask({ type: 'files' }, 'auth-error');

  // Envoi : lien valable une seule fois ; l'ancien jeton en clair ne sert plus à rien ici
  const { k: up } = await a.ask({ type: 'upload-ticket' }, 'upload-ticket');
  const post = (q, headers) => get(`/api/upload?name=con.txt${q}`, { method: 'POST', body: 'abc', headers });
  assert.strictEqual((await post('', { 'X-PCDeck-Token': token })).status, 403);
  const sent = await post(`&k=${up}`);
  assert.deepStrictEqual([sent.status, (await sent.json()).name], [200, '_con.txt']);
  assert.strictEqual((await post(`&k=${up}`)).status, 403, 'lien déjà utilisé');

  // Fichiers : dossiers personnels seulement ; appareil retiré = liens et connexion coupés
  assert.match((await a.ask({ type: 'file-ticket', path: path.join(dir, 'devices.json') }, 'result')).error, /autorisé/);
  assert.match((await a.ask({ type: 'file-ticket', path: '\\\\serveur\\partage\\x' }, 'result')).error, /autorisé/);
  const { k } = await a.ask({ type: 'file-ticket', path: shared }, 'file-ticket');
  assert.strictEqual(await (await get(`/api/file?k=${k}`)).text(), 'bonjour');
  assert.strictEqual((await get(`/api/devices/${Secure.keyOf(token).slice(0, 12)}`, { method: 'DELETE' })).status, 200);
  assert.strictEqual((await get(`/api/file?k=${k}`)).status, 403, 'lien d\'un appareil retiré');
  await wait(100);
  assert.strictEqual(a.ws.readyState, WebSocket.CLOSED, 'appareil retiré : déconnecté');

  await alive('à la fin');
  console.log('Sécurité : demandes piégées, câble USB, connexion par preuve, liens, retrait : OK');
})().then(() => 0, (err) => { console.error(err); return 1; }).then((exit) => {
  server?.kill();
  setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} process.exit(exit); }, 500);
});
