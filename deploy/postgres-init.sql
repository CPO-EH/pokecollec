-- Base et utilisateur dédiés à PokeCollec sur le PostgreSQL mutualisé (à lancer une fois, en superutilisateur) :
--   psql -U postgres -f deploy/postgres-init.sql
-- Les tables sont créées automatiquement au démarrage de l'appli (migrations).
CREATE ROLE pokecollec LOGIN PASSWORD 'CHANGE_MOI' CONNECTION LIMIT 40;
CREATE DATABASE pokecollec OWNER pokecollec ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE pokecollec FROM PUBLIC;
\connect pokecollec
ALTER SCHEMA public OWNER TO pokecollec;
