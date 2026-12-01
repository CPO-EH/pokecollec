// Import d'un export D1 : comptes (mot de passe conservé), cartes, photos sorties vers le stockage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pbkdf2Sync } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('import D1 → PostgreSQL puis connexion avec l’ancien mot de passe', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pokecollec-imp-'));
  const port = 4900 + Math.floor(Math.random() * 90), dbPort = port + 500;
  const db = await PGlite.create();
  const srv = new PGLiteSocketServer({ db, port: dbPort, host: '127.0.0.1' });
  await srv.start();
  const salt = '00112233445566778899aabbccddeeff';
  const hash = pbkdf2Sync('ancien-mdp-1', Buffer.from(salt, 'hex'), 100000, 32, 'sha256').toString('hex');
  const exportFile = path.join(tmp, 'd1-export.json');
  await fs.writeFile(exportFile, JSON.stringify({
    users: [{ id: 7, username: 'Cyril', pass_hash: hash, salt, iterations: 100000, is_admin: 1, disabled: 0, ai_quota: null, created_at: '2026-10-01T10:00:00.000Z', last_seen: null }],
    settings: [{ key: 'ai_daily_quota', value: '30' }, { key: 'registration', value: 'invite' }],
    cards: [{ user_id: 7, uid: 'abc', data: JSON.stringify({ uid: 'abc', name: 'Dracaufeu', qty: 1, image: JPEG }), deleted: 0, updated_at: '2026-11-01T10:00:00.000Z' }],
  }));
  const env = {
    ...process.env, PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: `postgres://postgres@127.0.0.1:${dbPort}/postgres`,
    DB_POOL_MAX: '1', STORAGE_DRIVER: 'fs', STORAGE_DIR: path.join(tmp, 'photos'),
  };
  const cwd = path.resolve(import.meta.dirname, '..');
  // Asynchrone : la base PGlite tourne dans ce même processus.
  const { stdout: out } = await promisify(execFile)(process.execPath, ['scripts/import.js', exportFile], { cwd, env, encoding: 'utf8' });
  assert.match(out, /1 compte\(s\), 1 carte\(s\), photos sorties de 1 carte/);

  const child = spawn(process.execPath, ['src/main.js'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    for (let i = 0; i < 100 && !logs.includes('prêt sur'); i++) await wait(100);
    const base = `http://127.0.0.1:${port}`;
    const login = await (await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'cyril', password: 'ancien-mdp-1' }) })).json();
    assert.ok(login.token, JSON.stringify(login));
    assert.equal(login.user.isAdmin, true);
    const sync = await (await fetch(`${base}/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` }, body: '{"ops":[],"since":"2026-11-30T00:00:00Z"}' })).json();
    assert.equal(sync.changes.length, 1, 'ancien curseur (date) : tout est renvoyé');
    assert.match(sync.changes[0].entry.image, /^\/photos\//);
    assert.equal((await fetch(base + sync.changes[0].entry.image)).status, 200);
    const me = await (await fetch(`${base}/me`, { headers: { Authorization: `Bearer ${login.token}` } })).json();
    assert.equal(me.user.email, null, 'email à ajouter dans les réglages');
  } finally {
    child.kill('SIGTERM');
    await wait(300);
    await srv.stop();
    await db.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
