// Comptes : mots de passe (PBKDF2), sessions par jeton, protection contre les essais répétés.
export const PBKDF2_ITERATIONS = 100000;
const SESSION_DAYS = 180;
const MAX_FAILURES = 5; // essais ratés autorisés…
const FAILURE_WINDOW_MIN = 15; // …par période de 15 minutes et par pseudo

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const toB64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const nowIso = () => new Date().toISOString();

async function hashPassword(password, saltHex, iterations) {
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return toHex(bits);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const sha256Hex = async (s) => toHex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

export function validateCredentials(username, password) {
  if (typeof username !== 'string' || !/^[A-Za-z0-9_.-]{3,24}$/.test(username)) {
    throw new HttpError(400, 'bad_username', 'Pseudo : 3 à 24 caractères (lettres, chiffres, . _ -)');
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    throw new HttpError(400, 'bad_password', 'Mot de passe : au moins 8 caractères');
  }
}

async function createSession(env, userId) {
  const token = toB64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(token), userId, nowIso(), expires).run();
  return token;
}

async function newPasswordFields(password) {
  const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await hashPassword(password, salt, PBKDF2_ITERATIONS), iterations: PBKDF2_ITERATIONS };
}

export async function register(env, { username, password, invite }) {
  validateCredentials(username, password);
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  const isFirst = n === 0;
  // Le premier compte devient administrateur. Ensuite, il faut le code d'invitation.
  if (!isFirst) {
    if (!env.INVITE_CODE) throw new HttpError(403, 'closed', 'Les inscriptions sont fermées');
    if (typeof invite !== 'string' || !timingSafeEqual(invite.trim(), env.INVITE_CODE)) {
      throw new HttpError(403, 'bad_invite', 'Code d\'invitation invalide');
    }
  }
  const exists = await env.DB.prepare('SELECT 1 FROM users WHERE username = ?').bind(username).first();
  if (exists) throw new HttpError(409, 'taken', 'Ce pseudo est déjà pris');
  const p = await newPasswordFields(password);
  const res = await env.DB.prepare(
    'INSERT INTO users (username, pass_hash, salt, iterations, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(username, p.hash, p.salt, p.iterations, isFirst ? 1 : 0, nowIso()).run();
  const userId = res.meta.last_row_id;
  return { token: await createSession(env, userId), user: { id: userId, username, isAdmin: isFirst } };
}

export async function login(env, { username, password }) {
  if (typeof username !== 'string' || typeof password !== 'string') throw new HttpError(400, 'bad_request', 'Pseudo et mot de passe requis');
  const since = new Date(Date.now() - FAILURE_WINDOW_MIN * 60000).toISOString();
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE username = ? AND at > ?').bind(username, since).first();
  if (n >= MAX_FAILURES) throw new HttpError(429, 'locked', `Trop d'essais. Réessayez dans ${FAILURE_WINDOW_MIN} minutes.`);

  const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
  const ok = user && timingSafeEqual(await hashPassword(password, user.salt, user.iterations), user.pass_hash);
  if (!ok) {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO login_failures (username, at) VALUES (?, ?)').bind(username, nowIso()),
      env.DB.prepare('DELETE FROM login_failures WHERE at < ?').bind(since),
    ]);
    throw new HttpError(401, 'bad_login', 'Pseudo ou mot de passe incorrect');
  }
  await env.DB.prepare('DELETE FROM login_failures WHERE username = ?').bind(username).run();
  return { token: await createSession(env, user.id), user: { id: user.id, username: user.username, isAdmin: !!user.is_admin } };
}

/** Retrouve l'utilisateur à partir de l'en-tête « Authorization: Bearer … ». */
export async function authenticate(env, request) {
  const m = (request.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/);
  if (!m) throw new HttpError(401, 'no_session', 'Connexion requise');
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.is_admin, s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(await sha256Hex(m[1]), nowIso()).first();
  if (!row) throw new HttpError(401, 'expired', 'Session expirée, reconnectez-vous');
  return { id: row.id, username: row.username, isAdmin: !!row.is_admin, tokenHash: row.token_hash };
}

export async function logout(env, user) {
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(user.tokenHash).run();
}

export async function changePassword(env, user, { oldPassword, newPassword }) {
  const row = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  const ok = timingSafeEqual(await hashPassword(String(oldPassword ?? ''), row.salt, row.iterations), row.pass_hash);
  if (!ok) throw new HttpError(401, 'bad_login', 'Ancien mot de passe incorrect');
  validateCredentials(user.username, newPassword);
  await setPassword(env, user.id, newPassword, user.tokenHash);
}

/** Change le mot de passe et ferme les autres sessions (sauf celle à garder). */
export async function setPassword(env, userId, password, keepTokenHash = '') {
  const p = await newPasswordFields(password);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET pass_hash = ?, salt = ?, iterations = ? WHERE id = ?').bind(p.hash, p.salt, p.iterations, userId),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(userId, keepTokenHash),
  ]);
}
