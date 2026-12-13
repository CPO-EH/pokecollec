// Envoi des emails (vérification d'adresse, mot de passe oublié).
import nodemailer from 'nodemailer';
import { config } from './config.js';
import { getSettings } from './db.js';
import { getSecret } from './secrets.js';

const MAILJET_HOST = process.env.MAILJET_SMTP_HOST || 'in-v3.mailjet.com';

// Transport : clés Mailjet de l'administration, sinon SMTP_URL de pokecollec.env. Recréé si les clés changent.
let transport = null;
let transportKey = '';
async function getTransport() {
  const [key, secret] = [await getSecret('mailjet_key'), await getSecret('mailjet_secret')];
  const id = key && secret ? `mj:${key}:${secret}` : config.mail.url ? `url:${config.mail.url}` : '';
  if (!id) return null;
  if (id !== transportKey) {
    transport?.close();
    transport = key && secret
      ? nodemailer.createTransport({ host: MAILJET_HOST, port: 587, secure: false, requireTLS: true, auth: { user: key, pass: secret } })
      : nodemailer.createTransport(config.mail.url);
    transportKey = id;
  }
  return transport;
}

export async function mailFrom() {
  return (await getSettings()).mail_from || config.mail.from;
}
export async function mailConfigured() {
  return !!(await getTransport());
}

/** Derniers emails envoyés (pour les tests et le mode sans SMTP). */
export const outbox = [];

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function layout(title, intro, button, url, outro) {
  const text = `${title}\n\n${intro}\n\n${button} : ${url}\n\n${outro}\n\nPokeCollec`;
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#f4f5f7;padding:24px;color:#14161c">
<div style="max-width:480px;margin:auto;background:#fff;border-radius:12px;padding:24px">
<h2 style="margin-top:0">${esc(title)}</h2><p>${esc(intro)}</p>
<p style="text-align:center;margin:28px 0"><a href="${esc(url)}" style="background:#ffcb05;color:#1a1400;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:600">${esc(button)}</a></p>
<p style="font-size:13px;color:#666">${esc(outro)}</p>
<p style="font-size:12px;color:#999;word-break:break-all">${esc(url)}</p>
</div></body></html>`;
  return { text, html };
}

async function send(to, subject, body) {
  const msg = { from: await mailFrom(), to, subject, ...body };
  outbox.push({ to, subject, text: body.text, at: Date.now() });
  if (outbox.length > 50) outbox.shift();
  const t = await getTransport();
  if (!t) {
    console.log(`[mail] (pas de SMTP_URL) à ${to} : ${subject}\n${body.text}`);
    return;
  }
  await t.sendMail(msg);
}

export function sendVerify(to, username, url) {
  return send(to, 'Confirme ton adresse email – PokeCollec', layout(
    `Bienvenue ${username} !`,
    'Confirme ton adresse email pour activer ton compte PokeCollec.',
    'Confirmer mon adresse', url,
    'Ce lien est valable 24 heures. Si tu n’as pas créé de compte, ignore simplement cet email.',
  ));
}

export function sendAlreadyRegistered(to, username, url) {
  return send(to, 'Tu as déjà un compte PokeCollec', layout(
    `Bonjour ${username},`,
    'Quelqu’un (peut-être toi) a essayé de créer un compte PokeCollec avec cette adresse, mais tu en as déjà un. Connecte-toi avec ton pseudo ou ton email ; en cas d’oubli, utilise « Mot de passe oublié ».',
    'Ouvrir PokeCollec', url,
    'Si ce n’était pas toi, tu peux ignorer cet email : rien n’a été modifié.',
  ));
}

export function sendTest(to) {
  return send(to, 'Test d’envoi – PokeCollec', layout(
    'Les emails fonctionnent ✓',
    'Cet email de test a été envoyé depuis l’administration de PokeCollec.',
    'Ouvrir PokeCollec', config.appUrl,
    'Rien à faire : c’était juste pour vérifier la configuration d’envoi.',
  ));
}

export function sendReset(to, username, url) {
  return send(to, 'Nouveau mot de passe – PokeCollec', layout(
    `Bonjour ${username},`,
    'Tu as demandé à changer ton mot de passe PokeCollec.',
    'Choisir un nouveau mot de passe', url,
    'Ce lien est valable 1 heure. Si tu n’as rien demandé, ignore cet email : ton mot de passe ne change pas.',
  ));
}
