// Test de bout en bout : vrai serveur (processus), PostgreSQL embarqué (PGlite), photos sur disque,
// faux service Claude (ANTHROPIC_BASE_URL) et emails lus dans le journal (pas de SMTP).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const PORT = 3900 + Math.floor(Math.random() * 90);
const DB_PORT = PORT + 1000;
const MOCK_PORT = PORT + 2000;
const BASE = `http://127.0.0.1:${PORT}`;
const WEBHOOK_SECRET = 'whsec_test';
let pgdb, pgsrv, child, mock, tmp;
let logs = '';
let mockReply = null;
let lastApiKey = null; // clé reçue par le faux service Claude

const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

async function api(p, { method = 'GET', body, token, raw, headers = {} } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text(), headers: res.headers };
}
const lastLink = (kind) => {
  const m = [...logs.matchAll(new RegExp(`#/${kind}/([A-Za-z0-9_-]+)`, 'g'))];
  return m.length ? m[m.length - 1][1] : null;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pokecollec-'));
  pgdb = await PGlite.create();
  pgsrv = new PGLiteSocketServer({ db: pgdb, port: DB_PORT, host: '127.0.0.1' });
  await pgsrv.start();

  // Faux service Claude : renvoie la réponse préparée par le test.
  mock = http.createServer((req, res) => {
    lastApiKey = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const out = mockReply ?? { is_pokemon_card: true, name: 'Pikachu', english_name: 'Pikachu', number: '025', total: '165', set_code: 'MEW', language: 'fr', confidence: 'high' };
      res.writeHead(200, { 'Content-Type': 'application/json', 'request-id': 'req_test' });
      res.end(JSON.stringify({
        id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
        content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 },
      }));
    });
  });
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

  child = spawn(process.execPath, ['src/main.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ANTHROPIC_'))), PORT: String(PORT), HOST: '127.0.0.1', APP_URL: 'https://poke.test',
      DATABASE_URL: `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`, DB_POOL_MAX: '1',
      STORAGE_DRIVER: 'fs', STORAGE_DIR: path.join(tmp, 'photos'),
      ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, SMTP_URL: '', PROXY_SECRET: 'secret-haproxy-de-test',
      SETTINGS_KEY: 'cle-de-test-pour-chiffrer-les-reglages-0123456789',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 100 && !logs.includes('prêt sur'); i++) await wait(100);
  assert.ok(logs.includes('prêt sur'), `serveur non démarré :\n${logs}`);
});

after(async () => {
  child?.kill('SIGTERM');
  await wait(300);
  mock?.close();
  await pgsrv?.stop();
  await pgdb?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

let admin, alice;

test('appli et fichiers privés', async () => {
  const home = await api('/');
  assert.equal(home.status, 200);
  assert.match(home.data, /<html/i);
  assert.equal((await api('/server/src/main.js')).status, 404);
  assert.equal((await api('/worker/wrangler.toml')).status, 404);
  assert.equal((await api('/js/../server/package.json')).status, 404);
  assert.equal((await api('/healthz')).status, 200);
});

test('premier compte = administrateur, sans vérification', async () => {
  const r = await api('/auth/register', { method: 'POST', body: { username: 'boss', email: 'boss@poke.test', password: 'motdepasse1' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.token);
  assert.equal(r.data.user.isAdmin, true);
  admin = r.data.token;
  const s = await api('/admin/settings', { method: 'POST', token: admin, body: { aiDailyQuota: 2, aiFreeGlobalDaily: 50, registration: 'open' } });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(s.data.settings.aiDailyQuota, 2);
});

test('inscription : email à confirmer avant de se connecter', async () => {
  const r = await api('/auth/register', { method: 'POST', body: { username: 'alice', email: 'Alice@Poke.test', password: 'motdepasse2' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.pending, true);
  // Email déjà utilisé : même réponse qu'une inscription normale (pas d'énumération), le titulaire est prévenu.
  const dup = await api('/auth/register', { method: 'POST', body: { username: 'alice2', email: 'alice@poke.test', password: 'motdepasse2' } });
  assert.equal(dup.status, 200);
  assert.deepEqual(dup.data, r.data);
  assert.ok(logs.includes('Tu as déjà un compte PokeCollec'), 'le vrai titulaire est prévenu');
  const l = await api('/auth/login', { method: 'POST', body: { login: 'alice', password: 'motdepasse2' } });
  assert.equal(l.status, 403);
  assert.equal(l.data.error, 'unverified');
  const token = lastLink('verify');
  assert.ok(token, 'lien de vérification absent du journal');
  const v = await api('/auth/verify', { method: 'POST', body: { token } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal((await api('/auth/verify', { method: 'POST', body: { token } })).status, 400, 'lien à usage unique');
  const l2 = await api('/auth/login', { method: 'POST', body: { login: 'alice@poke.test', password: 'motdepasse2' } });
  assert.equal(l2.status, 200);
  alice = l2.data.token;
  const m = await api('/me', { token: alice });
  assert.equal(m.data.user.emailVerified, true);
  assert.equal(m.data.ai.limit, 2);
});

test('vérification de l’email désactivable sans redémarrage', async () => {
  const off = await api('/admin/settings', { method: 'POST', token: admin, body: { emailVerification: false } });
  assert.equal(off.data.settings.emailVerification, false);
  const r = await api('/auth/register', { method: 'POST', body: { username: 'pentest1', email: 'pentest1@poke.test', password: 'motdepasse9' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.token, 'compte actif tout de suite');
  assert.equal((await api('/auth/login', { method: 'POST', body: { login: 'pentest1', password: 'motdepasse9' } })).status, 200);
  const on = await api('/admin/settings', { method: 'POST', token: admin, body: { emailVerification: true } });
  assert.equal(on.data.settings.emailVerification, true);
  const r2 = await api('/auth/register', { method: 'POST', body: { username: 'pentest2', email: 'pentest2@poke.test', password: 'motdepasse9' } });
  assert.equal(r2.data.pending, true, 'de nouveau à confirmer');
});

test('synchronisation : photos sorties vers le stockage, puis supprimées', async () => {
  const entry = { uid: 'c1', name: 'Pikachu', qty: 1, image: JPEG, grading: { slabFront: JPEG } };
  const r = await api('/sync', { method: 'POST', token: alice, body: { ops: [{ op: 'put', uid: 'c1', updatedAt: '2026-12-01T10:00:00.000Z', entry }], since: '' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const got = r.data.changes.find((c) => c.uid === 'c1').entry;
  assert.match(got.image, /^\/photos\/u\/\d+\/[a-f0-9]{32}\.jpg$/);
  assert.equal(got.grading.slabFront, got.image, 'même photo = même fichier');
  const photo = await fetch(BASE + got.image);
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('content-type'), 'image/jpeg');
  const cursor = r.data.now;
  // Rien de neuf depuis le curseur.
  assert.equal((await api('/sync', { method: 'POST', token: alice, body: { ops: [], since: cursor } })).data.changes.length, 0);
  // Ancienne modification : ignorée (la plus récente gagne).
  await api('/sync', { method: 'POST', token: alice, body: { ops: [{ op: 'put', uid: 'c1', updatedAt: '2026-12-01T09:00:00.000Z', entry: { ...entry, name: 'Vieux' } }], since: cursor } });
  // Photo retirée de la carte → fichier supprimé.
  const r2 = await api('/sync', { method: 'POST', token: alice, body: { ops: [{ op: 'put', uid: 'c1', updatedAt: '2026-12-01T11:00:00.000Z', entry: { uid: 'c1', name: 'Pikachu', qty: 2 } }], since: cursor } });
  assert.equal(r2.data.changes.length, 1);
  assert.equal(r2.data.changes[0].entry.name, 'Pikachu');
  await wait(200);
  assert.equal((await fetch(BASE + got.image)).status, 404);
  // Un autre compte ne voit pas les cartes d'Alice.
  assert.equal((await api('/sync', { method: 'POST', token: admin, body: { ops: [], since: '' } })).data.changes.length, 0);
});

test('IA : quota du jour, crédits, remboursement en cas d’échec', async () => {
  const img = JPEG.split(',')[1];
  const a = await api('/identify', { method: 'POST', token: alice, body: { image: img } });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.card.name, 'Pikachu');
  assert.ok(!('usage' in a.data) && !JSON.stringify(a.data).includes('req_test'), 'rien du fournisseur IA dans la réponse');
  assert.equal(a.data.ai.used, 1);
  assert.equal((await api('/identify', { method: 'POST', token: alice, body: { image: img } })).status, 200);
  const c = await api('/identify', { method: 'POST', token: alice, body: { image: img } });
  assert.equal(c.status, 429);
  assert.equal(c.data.error, 'quota');
  assert.equal(c.data.offers, true);
  // L'admin offre 3 crédits : un pré-grading en coûte 2.
  await api('/admin/user', { method: 'POST', token: admin, body: { username: 'alice', action: 'add-credits', credits: 3 } });
  mockReply = { is_card_photo: true, photo_quality: 'good', photo_advice: '', corners: 9, corners_notes: '', edges: 9, edges_notes: '', surface: 8.5, surface_notes: '', defects: [], summary: 'ok', confidence: 'high' };
  const p = await api('/identify', { method: 'POST', token: alice, body: { mode: 'pregrade', images: { front: img } } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.ai.credits, 1);
  // Réponse illisible du modèle → erreur, crédit rendu.
  mockReply = { nimporte: 'quoi' };
  const bad = await api('/identify', { method: 'POST', token: alice, body: { image: img } });
  assert.ok(bad.status >= 400);
  mockReply = null;
  assert.equal((await api('/me', { token: alice })).data.ai.credits, 1, 'crédit remboursé');
  // L'administrateur n'a pas de limite.
  for (let i = 0; i < 3; i++) assert.equal((await api('/identify', { method: 'POST', token: admin, body: { image: img } })).status, 200);
});

test('clés des services modifiables dans l’administration, jamais renvoyées en clair', async () => {
  const before = (await api('/admin/overview', { token: admin })).data.services;
  assert.equal(before.anthropic.source, 'env');
  assert.equal(before.canStore, true);
  assert.equal((await api('/admin/services', { method: 'POST', token: alice, body: { anthropicKey: 'sk-ant-pirate' } })).status, 403);
  assert.equal((await api('/admin/services', { method: 'POST', token: admin, body: { anthropicKey: 'pas-une-cle' } })).status, 400);
  const NEW = 'sk-ant-api03-nouvelle-cle-XYZ9';
  const r = await api('/admin/services', { method: 'POST', token: admin, body: { anthropicKey: NEW, mailjetKey: 'mjkey1234', mailjetSecret: 'mjsecret5678', mailFrom: 'PokeCollec <no-reply@poke.test>' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.services.anthropic.source, 'admin');
  assert.equal(r.data.services.anthropic.hint, '…XYZ9');
  assert.equal(r.data.services.mailFrom, 'PokeCollec <no-reply@poke.test>');
  assert.equal(r.data.services.mailReady, true);
  assert.ok(!JSON.stringify(r.data).includes(NEW), 'la clé ne doit jamais repartir vers l’appli');
  assert.ok(!JSON.stringify(r.data).includes('mjsecret5678'));
  // La nouvelle clé est bien celle utilisée pour parler à Claude.
  const t = await api('/admin/test', { method: 'POST', token: admin, body: { what: 'anthropic' } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  assert.equal(lastApiKey, NEW);
  // Effacer = retour à la clé de pokecollec.env.
  const c = await api('/admin/services', { method: 'POST', token: admin, body: { anthropicKey: '', mailjetKey: '', mailjetSecret: '' } });
  assert.equal(c.data.services.anthropic.source, 'env');
  assert.equal(c.data.services.mailReady, false);
});

test('plafond global des scans gratuits', async () => {
  await api('/admin/settings', { method: 'POST', token: admin, body: { aiFreeGlobalDaily: 2, aiDailyQuota: 10 } });
  await wait(10500); // cache des réglages (10 s)
  const img = JPEG.split(',')[1];
  const r = await api('/identify', { method: 'POST', token: alice, body: { image: img } });
  // Alice a déjà consommé 2 unités gratuites aujourd'hui : le plafond global (2) est atteint, ses crédits prennent le relais.
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ai.credits, 0);
  const r2 = await api('/identify', { method: 'POST', token: alice, body: { image: img } });
  assert.equal(r2.status, 429);
  assert.equal(r2.data.error, 'free_paused');
});

test('paiement Stripe (webhook signé) crédité une seule fois', async () => {
  const offers = await api('/billing/offers');
  assert.ok(offers.data.offers.some((o) => o.id === 'pack-100'));
  assert.equal(offers.data.payable, false);
  const me = (await api('/me', { token: alice })).data.user;
  const event = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_1', payment_status: 'paid', amount_total: 199, currency: 'eur', client_reference_id: String(me.id), metadata: { offer: 'pack-100', user: String(me.id) } } } });
  const sign = (body) => {
    const t = Math.floor(Date.now() / 1000);
    return `t=${t},v1=${createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex')}`;
  };
  assert.equal((await api('/billing/webhook', { method: 'POST', raw: event, headers: { 'Stripe-Signature': 't=1,v1=00' } })).status, 400);
  assert.equal((await api('/billing/webhook', { method: 'POST', raw: event, headers: { 'Stripe-Signature': sign(event) } })).status, 200);
  assert.equal((await api('/billing/webhook', { method: 'POST', raw: event, headers: { 'Stripe-Signature': sign(event) } })).status, 200);
  assert.equal((await api('/me', { token: alice })).data.ai.credits, 100);
  // Pass offert par l'admin.
  await api('/admin/user', { method: 'POST', token: admin, body: { username: 'alice', action: 'grant-offer', offer: 'pass-plus' } });
  const st = (await api('/me', { token: alice })).data.ai;
  assert.equal(st.plan, 'pass-plus');
  assert.equal(st.limit, 100);
});

test('mot de passe oublié', async () => {
  assert.equal((await api('/auth/forgot', { method: 'POST', body: { email: 'inconnu@poke.test' } })).status, 200);
  assert.equal((await api('/auth/forgot', { method: 'POST', body: { email: 'alice@poke.test' } })).status, 200);
  const token = lastLink('reset');
  assert.ok(token);
  const r = await api('/auth/reset', { method: 'POST', body: { token, password: 'nouveau-mdp-3' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await api('/me', { token: alice })).status, 401, 'anciennes sessions fermées');
  assert.equal((await api('/auth/login', { method: 'POST', body: { login: 'alice', password: 'nouveau-mdp-3' } })).status, 200);
  alice = r.data.token;
});

test('administration et suppression de compte', async () => {
  const o = await api('/admin/overview?q=ali', { token: admin });
  assert.equal(o.status, 200, JSON.stringify(o.data));
  assert.equal(o.data.users.length, 1);
  assert.equal(o.data.users[0].email, 'alice@poke.test');
  assert.equal(o.data.stats.revenueMonthEur, 1.99);
  assert.equal((await api('/admin/overview', { token: alice })).status, 403);
  assert.equal((await api('/me/delete', { method: 'POST', token: alice, body: { password: 'mauvais' } })).status, 401);
  assert.equal((await api('/me/delete', { method: 'POST', token: alice, body: { password: 'nouveau-mdp-3' } })).status, 200);
  assert.equal((await api('/auth/login', { method: 'POST', body: { login: 'alice', password: 'nouveau-mdp-3' } })).status, 401);
});

// --- Rejeu des attaques du pentest du 13/12 ---------------------------------------------------------

const viaProxy = (ip) => ({ 'X-Proxy-Secret': 'secret-haproxy-de-test', 'X-Forwarded-For': ip });

test('pentest : un X-Forwarded-For forgé ne contourne plus la limite d’inscriptions', async () => {
  const codes = [];
  for (let i = 0; i < 8; i++) {
    const r = await api('/auth/register', { method: 'POST', headers: { 'X-Forwarded-For': `10.9.9.${i}` },
      body: { username: `xff${i}`, email: `xff${i}@poke.test`, password: 'motdepasse9' } });
    codes.push(r.status);
  }
  assert.ok(codes.includes(429), `toujours limité malgré la rotation d'adresse : ${codes}`);
  // Le même en-tête venant de HAProxy (secret correct) est bien pris en compte.
  const ok = await api('/auth/register', { method: 'POST', headers: viaProxy('203.0.113.7'),
    body: { username: 'viaproxy', email: 'viaproxy@poke.test', password: 'motdepasse9' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
});

test('pentest : un tiers ne peut plus bloquer la connexion du vrai titulaire', async () => {
  await api('/admin/settings', { method: 'POST', token: admin, body: { emailVerification: false } });
  const reg = await api('/auth/register', { method: 'POST', headers: viaProxy('203.0.113.50'),
    body: { username: 'victime', email: 'victime@poke.test', password: 'bon-mot-de-passe' } });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  // L'attaquant (une adresse) épuise ses essais, par pseudo puis par email.
  for (let i = 0; i < 6; i++) {
    await api('/auth/login', { method: 'POST', headers: viaProxy('198.51.100.66'), body: { login: i % 2 ? 'victime' : 'victime@poke.test', password: 'faux' } });
  }
  const att = await api('/auth/login', { method: 'POST', headers: viaProxy('198.51.100.66'), body: { login: 'victime', password: 'bon-mot-de-passe' } });
  assert.equal(att.status, 429, 'l’attaquant est bloqué');
  // Le titulaire, depuis sa propre connexion, se connecte normalement.
  const me = await api('/auth/login', { method: 'POST', headers: viaProxy('192.0.2.10'), body: { login: 'victime@poke.test', password: 'bon-mot-de-passe' } });
  assert.equal(me.status, 200, JSON.stringify(me.data));
});
