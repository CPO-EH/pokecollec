-- Administration : comptes désactivables, quota IA par compte, dernière activité, réglages de l'appli.
ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN ai_quota INTEGER; -- NULL = quota par défaut
ALTER TABLE users ADD COLUMN last_seen TEXT;

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
