// Serveur de développement : PostgreSQL embarqué (PGlite, en mémoire), photos sur disque, emails dans le journal.
//   cd server && npm install && node scripts/dev.js   →  http://localhost:3004
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const port = process.env.PORT || '3004';
const dbPort = 55432;
const db = await PGlite.create();
const srv = new PGLiteSocketServer({ db, port: dbPort, host: '127.0.0.1' });
await srv.start();
console.log(`[dev] PostgreSQL embarqué sur 127.0.0.1:${dbPort}`);

const child = spawn(process.execPath, ['src/main.js'], {
  cwd: path.resolve(import.meta.dirname, '..'),
  env: {
    ...process.env, PORT: port, HOST: '127.0.0.1', APP_URL: `http://localhost:${port}`,
    DATABASE_URL: `postgres://postgres@127.0.0.1:${dbPort}/postgres`, DB_POOL_MAX: '1',
    STORAGE_DRIVER: 'fs', STORAGE_DIR: path.join(os.tmpdir(), 'pokecollec-dev-photos'),
    SETTINGS_KEY: process.env.SETTINGS_KEY || 'cle-de-developpement-seulement-0123456789abcdef',
  },
  stdio: 'inherit',
});
const stop = async () => { child.kill('SIGTERM'); await srv.stop(); await db.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code) => { console.log(`[dev] serveur arrêté (${code})`); stop(); });
