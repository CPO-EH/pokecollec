// Configuration lue dans l'environnement (fichier pokecollec.env monté par docker compose).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);

export const config = {
  port: int(env.PORT, 3004),
  host: env.HOST || '0.0.0.0',
  // Adresse publique de l'appli (liens des emails, retours de paiement), sans « / » final.
  appUrl: (env.APP_URL || 'http://localhost:3004').replace(/\/+$/, ''),
  // Dossier des fichiers de l'appli (index.html, js/, css/…).
  publicDir: env.PUBLIC_DIR || path.resolve(here, '../..'),
  // Derrière HAProxy : X-Forwarded-For n'est cru que si la requête porte aussi X-Proxy-Secret = PROXY_SECRET
  // (posé par HAProxy). Sans secret, ou en accès direct, on prend l'adresse de la connexion : un client
  // ne peut donc plus choisir l'adresse vue par les limites d'essais.
  proxySecret: env.PROXY_SECRET || '',
  // Inscriptions au total par heure, toutes adresses confondues (garde-fou contre la création de comptes en masse).
  registerGlobalHourly: int(env.REGISTER_GLOBAL_HOURLY, 100),
  // Autres sites autorisés à appeler l'API (ex. l'ancienne adresse GitHub Pages pendant la transition).
  allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),

  databaseUrl: env.DATABASE_URL || 'postgres://pokecollec@localhost:5432/pokecollec',
  dbPoolMax: int(env.DB_POOL_MAX, 10),

  // Stockage des photos : « s3 » (MinIO, R2, OVH…) ou « fs » (dossier local).
  storage: {
    driver: env.STORAGE_DRIVER || 's3',
    dir: env.STORAGE_DIR || '/app/data/photos',
    s3: {
      endpoint: env.S3_ENDPOINT || '',
      region: env.S3_REGION || 'us-east-1',
      bucket: env.S3_BUCKET || 'pokecollec',
      accessKeyId: env.S3_ACCESS_KEY || '',
      secretAccessKey: env.S3_SECRET_KEY || '',
      forcePathStyle: env.S3_PATH_STYLE !== '0', // nécessaire pour MinIO
    },
  },

  // Emails (vérification de l'adresse, mot de passe oublié). Sans SMTP_URL : emails écrits dans le journal.
  mail: {
    url: env.SMTP_URL || '',
    from: env.MAIL_FROM || 'PokeCollec <no-reply@localhost>',
  },

  anthropicKey: env.ANTHROPIC_API_KEY || '',

  // Paiements Stripe (facultatif : sans clé, les offres s'affichent « bientôt disponibles »).
  stripe: {
    secretKey: env.STRIPE_SECRET_KEY || '',
    webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
  },

  // Code d'invitation de secours (si le mode d'inscription « invite » est choisi sans code en base).
  inviteCode: env.INVITE_CODE || '',
};
