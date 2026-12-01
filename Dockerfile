# syntax=docker/dockerfile:1
#
# Image PokeCollec — appli (fichiers statiques) + API Node, exécution NON-root (utilisateur « node »).
# Associée à Docker rootless sur le serveur, comme Lumi / Advisor. Voir deploy/README.md.

FROM node:24-bookworm-slim AS deps
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3004 \
    HOST=0.0.0.0 \
    PUBLIC_DIR=/app/public

# Serveur + dépendances de production.
COPY --from=deps /app/server/node_modules ./server/node_modules
COPY server/package.json ./server/
COPY server/src ./server/src
COPY server/migrations ./server/migrations
COPY server/scripts ./server/scripts

# Appli (seuls les fichiers publics).
COPY index.html manifest.webmanifest sw.js ./public/
COPY css ./public/css
COPY js ./public/js
COPY icons ./public/icons

RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
WORKDIR /app/server
EXPOSE 3004

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3004)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/main.js"]
