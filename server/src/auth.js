// Comptes : inscription avec email vérifié, connexion (pseudo ou email), sessions, mot de passe oublié.
// Mots de passe en PBKDF2-SHA256 (mêmes paramètres que la version Cloudflare : les comptes importés restent valides).
import { webcrypto as crypto } from 'node:crypto';
import { config } from './config.js';
import { query, one, tx, getSettings, throttle, clearThrottle } from './db.js';
import { HttpError, bearer, clientIp } from './http.js';
import * as mail from './mail.js';

export const PBKDF2_ITERATIONS = 100000;
const SESSION_DAYS = 180;
const VERIFY_HOURS = 24;
const RESET_HOURS = 1;

const enc = new TextEncoder();
const toHex = (buf) => Buffer.from(buf).toString('hex');
const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
export const sha256Hex = async (s) => toHex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

async function hashPassword(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: Buffer.from(saltHex, 'hex'), iterations }, key, 256);
  return toHex(bits);
}

function timingSafeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const EMAIL_RE = /^[^\s@<>()[\],;:"]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;
export const normEmail = (e) => String(e ?? '').trim().toLowerCase();

export function validateUsername(username) {
  if (typeof username !== 'string' || !/^[A-Za-z0-9_.-]{3,24}$/.test(username)) {
    throw new HttpError(400, 'bad_username', 'Pseudo : 3 à 24 caractères (lettres, chiffres, . _ -)');
  }
}
export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    throw new HttpError(400, 'bad_password', 'Mot de passe : au moins 8 caractères');
  }
}
function validateEmail(email) {
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'bad_email', 'Adresse email invalide');
}

async function newPasswordFields(password) {
  const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await hashPassword(password, salt, PBKDF2_ITERATIONS), iterations: PBKDF2_ITERATIONS };
}

async function createSession(userId) {
  const token = randomToken();
  await query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
    [await sha256Hex(token), userId, new Date(Date.now() + SESSION_DAYS * 86400000)]);
  return token;
}

const publicUser = (u) => ({ id: u.id, username: u.username, isAdmin: !!u.is_admin, email: u.email || null });

async function issueToken(userId, kind, hours, email = null) {
  const token = randomToken();
  // Un seul lien valide à la fois par type : les précédents sont annulés.
  await query('UPDATE tokens SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL', [userId, kind]);
  await query('INSERT INTO tokens (token_hash, user_id, kind, email, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [await sha256Hex(token), userId, kind, email, new Date(Date.now() + hours * 3600000)]);
  return token;
}

/** Consomme un jeton reçu par email (une seule utilisation). */
async function consumeToken(token, kind) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw new HttpError(400, 'bad_token', 'Lien invalide');
  const row = await one(
    `UPDATE tokens SET used_at = now() WHERE token_hash = $1 AND kind = $2 AND used_at IS NULL AND expires_at > now()
     RETURNING user_id, email`, [await sha256Hex(token), kind]);
  if (!row) throw new HttpError(400, 'bad_token', 'Ce lien n’est plus valable (déjà utilisé ou expiré). Redemande-en un nouveau.');
  return row;
}

async function sendVerification(user, email) {
  const token = await issueToken(user.id, 'verify', VERIFY_HOURS, email);
  try {
    await mail.sendVerify(email, user.username, `${config.appUrl}/#/verify/${token}`);
  } catch (err) {
    // Le compte existe déjà : la personne pourra redemander le lien (« Renvoyer le lien » à la connexion).
    console.error('[mail] envoi impossible', err.message);
    throw new HttpError(502, 'mail', 'L’email de confirmation n’a pas pu partir. Réessaie dans quelques minutes avec « Se connecter » puis « Renvoyer le lien ».');
  }
}

// --- Inscription ---------------------------------------------------------------------------

export async function register(req, { username, email, password, invite }) {
  const ip = clientIp(req);
  if (!(await throttle(`register:${ip}`, 5, 3600))) throw new HttpError(429, 'throttled', 'Trop d’inscriptions depuis cette connexion. Réessaie dans une heure.');
  if (!(await throttle('register:all', config.registerGlobalHourly, 3600))) throw new HttpError(429, 'throttled', 'Beaucoup d’inscriptions en ce moment. Réessaie dans un moment.');
  validateUsername(username);
  email = normEmail(email);
  validateEmail(email);
  validatePassword(password);

  const settings = await getSettings();
  const { n } = await one('SELECT COUNT(*)::int AS n FROM users');
  const isFirst = n === 0; // le tout premier compte devient administrateur
  if (!isFirst) {
    if (settings.registration === 'closed') throw new HttpError(403, 'closed', 'Les inscriptions sont fermées pour le moment');
    if (settings.registration === 'invite') {
      const code = settings.invite_code || config.inviteCode;
      if (!code || typeof invite !== 'string' || !timingSafeEqual(invite.trim(), code)) throw new HttpError(403, 'bad_invite', 'Code d’invitation invalide');
    }
  }
  if (await one('SELECT 1 FROM users WHERE lower(username) = lower($1)', [username])) throw new HttpError(409, 'taken', 'Ce pseudo est déjà pris');

  // Vérification de l'email désactivable dans l'administration (réglage lu à chaud, sans redémarrage).
  const skipVerify = isFirst || settings.email_verification === 'off';
  const existing = await one('SELECT * FROM users WHERE lower(email) = $1', [email]);
  if (existing) {
    // Même réponse qu'une inscription réussie (on ne révèle pas qui a un compte) ; le vrai titulaire est
    // prévenu par email. Sans vérification d'email (tests), pas d'autre choix que de refuser.
    if (skipVerify) throw new HttpError(409, 'email_taken', 'Un compte existe déjà avec cet email. Connecte-toi ou utilise « Mot de passe oublié ».');
    if (await throttle(`exists:u${existing.id}`, 2, 3600)) {
      await mail.sendAlreadyRegistered(email, existing.username, `${config.appUrl}/#/settings`).catch((err) => console.error('[mail]', err.message));
    }
    return { pending: true, email };
  }
  const p = await newPasswordFields(password);
  const user = await one(
    `INSERT INTO users (username, email, email_verified_at, pass_hash, salt, iterations, is_admin)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [username, email, skipVerify ? new Date() : null, p.hash, p.salt, p.iterations, isFirst],
  );
  if (skipVerify) return { token: await createSession(user.id), user: publicUser(user) };
  await sendVerification(user, email);
  return { pending: true, email };
}

/** Lien de confirmation cliqué : l'adresse est validée et l'utilisateur connecté. */
export async function verifyEmail({ token }) {
  const t = await consumeToken(token, 'verify');
  const user = await tx(async (q) => {
    if (t.email && await q.one('SELECT 1 FROM users WHERE lower(email) = lower($1) AND id <> $2', [t.email, t.user_id])) {
      throw new HttpError(409, 'email_taken', 'Cette adresse est déjà utilisée par un autre compte');
    }
    return q.one('UPDATE users SET email = COALESCE($2, email), email_verified_at = now() WHERE id = $1 RETURNING *', [t.user_id, t.email]);
  });
  if (!user || user.disabled) throw new HttpError(403, 'disabled', 'Ce compte est désactivé');
  return { token: await createSession(user.id), user: publicUser(user) };
}

export async function resendVerification(req, { login }) {
  const ip = clientIp(req);
  if (!(await throttle(`resend:${ip}`, 5, 3600))) throw new HttpError(429, 'throttled', 'Trop de demandes. Réessaie dans une heure.');
  const user = await findByLogin(login);
  if (user?.email && !user.email_verified_at && (await throttle(`resend:u${user.id}`, 3, 3600))) await sendVerification(user, user.email);
  return { ok: true };
}

// --- Connexion -----------------------------------------------------------------------------

const findByLogin = (login) => {
  const l = String(login ?? '').trim();
  if (!l) return null;
  return l.includes('@')
    ? one('SELECT * FROM users WHERE lower(email) = $1', [normEmail(l)])
    : one('SELECT * FROM users WHERE lower(username) = lower($1)', [l]);
};

export async function login(req, { login, username, password }) {
  login = String(login ?? username ?? '').trim();
  if (!login || typeof password !== 'string') throw new HttpError(400, 'bad_request', 'Identifiant et mot de passe requis');
  const ip = clientIp(req);
  if (!(await throttle(`loginip:${ip}`, 30, 900))) throw new HttpError(429, 'locked', 'Trop d’essais depuis cette connexion. Réessaie dans 15 minutes.');

  // Compteurs d'échecs par compte (pseudo et email partagent le même) :
  //  - par compte ET par adresse : 5 essais / 15 min, ne bloque que l'adresse qui se trompe ;
  //  - par compte, toutes adresses : 50 / 15 min, garde-fou contre une attaque distribuée.
  // Un tiers ne peut donc plus bloquer le vrai titulaire en tapant de faux mots de passe.
  const user = await findByLogin(login);
  const acct = user ? `u${user.id}` : `x:${login.toLowerCase()}`;
  const keyIp = `login:${acct}:${ip}`;
  const keyAll = `loginall:${acct}`;
  const recent = async (k) => (await one('SELECT COUNT(*)::int AS n FROM throttle WHERE key = $1 AND at > now() - interval \'15 minutes\'', [k])).n;
  if ((await recent(keyIp)) >= 5 || (await recent(keyAll)) >= 50) throw new HttpError(429, 'locked', 'Trop d’essais. Réessaie dans 15 minutes.');

  const ok = user && timingSafeEqual(await hashPassword(password, user.salt, user.iterations), user.pass_hash);
  if (!ok) {
    await query('INSERT INTO throttle (key) VALUES ($1), ($2)', [keyIp, keyAll]);
    throw new HttpError(401, 'bad_login', 'Identifiant ou mot de passe incorrect');
  }
  await clearThrottle(keyIp);
  if (user.disabled) throw new HttpError(403, 'disabled', 'Ce compte est désactivé. Contacte l’administrateur.');
  if (user.email && !user.email_verified_at && (await getSettings()).email_verification !== 'off') {
    throw new HttpError(403, 'unverified', `Confirme d’abord ton adresse : un lien a été envoyé à ${user.email}.`, { email: user.email });
  }
  return { token: await createSession(user.id), user: publicUser(user) };
}

/** Utilisateur connecté (en-tête « Authorization: Bearer … »), ou erreur 401. */
export async function authenticate(req) {
  const token = bearer(req);
  if (!token) throw new HttpError(401, 'no_session', 'Connexion requise');
  const tokenHash = await sha256Hex(token);
  const row = await one(
    `SELECT u.*, s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`, [tokenHash]);
  if (!row) throw new HttpError(401, 'expired', 'Session expirée, reconnecte-toi');
  if (row.disabled) throw new HttpError(401, 'disabled', 'Ce compte est désactivé');
  // Dernière activité, mise à jour au plus toutes les 10 minutes.
  if (!row.last_seen || Date.now() - row.last_seen.getTime() > 600000) {
    query('UPDATE users SET last_seen = now() WHERE id = $1', [row.id]).catch(() => {});
  }
  return { ...row, isAdmin: !!row.is_admin, tokenHash };
}

export const logout = (user) => query('DELETE FROM sessions WHERE token_hash = $1', [user.tokenHash]);

export async function checkPassword(user, password, message = 'Mot de passe incorrect') {
  const ok = timingSafeEqual(await hashPassword(String(password ?? ''), user.salt, user.iterations), user.pass_hash);
  if (!ok) throw new HttpError(401, 'bad_login', message);
}

export async function changePassword(user, { oldPassword, newPassword }) {
  await checkPassword(user, oldPassword, 'Ancien mot de passe incorrect');
  validatePassword(newPassword);
  await setPassword(user.id, newPassword, user.tokenHash);
}

/** Change le mot de passe et ferme les autres sessions (sauf celle à garder). */
export async function setPassword(userId, password, keepTokenHash = '') {
  const p = await newPasswordFields(password);
  await tx(async (q) => {
    await q.query('UPDATE users SET pass_hash = $1, salt = $2, iterations = $3 WHERE id = $4', [p.hash, p.salt, p.iterations, userId]);
    await q.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [userId, keepTokenHash]);
  });
}

// --- Mot de passe oublié ---------------------------------------------------------------------

export async function forgotPassword(req, { email }) {
  const ip = clientIp(req);
  email = normEmail(email);
  if (!(await throttle(`forgot:${ip}`, 5, 3600))) throw new HttpError(429, 'throttled', 'Trop de demandes. Réessaie dans une heure.');
  const user = EMAIL_RE.test(email) ? await one('SELECT * FROM users WHERE lower(email) = $1 AND NOT disabled', [email]) : null;
  // Même réponse que l'adresse existe ou non (on ne révèle pas qui a un compte).
  if (user && (await throttle(`forgot:u${user.id}`, 3, 3600))) {
    const token = await issueToken(user.id, 'reset', RESET_HOURS);
    await mail.sendReset(email, user.username, `${config.appUrl}/#/reset/${token}`).catch((err) => {
      console.error('[mail] envoi impossible', err.message);
      throw new HttpError(502, 'mail', 'L’email n’a pas pu partir. Réessaie dans quelques minutes.');
    });
  }
  return { ok: true };
}

export async function resetPassword({ token, password }) {
  validatePassword(password);
  const t = await consumeToken(token, 'reset');
  await setPassword(t.user_id, password);
  // Le lien prouve l'accès à la boîte mail : l'adresse est donc vérifiée.
  const user = await one('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 RETURNING *', [t.user_id]);
  if (user.disabled) throw new HttpError(403, 'disabled', 'Ce compte est désactivé');
  return { token: await createSession(user.id), user: publicUser(user) };
}

/** Ajouter ou changer l'adresse email (comptes créés avant les emails, ou changement d'adresse). */
export async function requestEmailChange(req, user, { email, password }) {
  email = normEmail(email);
  validateEmail(email);
  await checkPassword(user, password);
  if (!(await throttle(`email:u${user.id}`, 5, 3600))) throw new HttpError(429, 'throttled', 'Trop de demandes. Réessaie dans une heure.');
  if (await one('SELECT 1 FROM users WHERE lower(email) = $1 AND id <> $2', [email, user.id])) {
    throw new HttpError(409, 'email_taken', 'Cette adresse est déjà utilisée par un autre compte');
  }
  await sendVerification(user, email);
  return { ok: true, pending: email };
}
