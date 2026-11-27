# Painel + porta de entrada (Caddy): serve os arquivos do painel, encaminha /api para a API
# e cuida do HTTPS (certificado automático). Build a partir da RAIZ: docker build -f apps/web/Dockerfile .
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
RUN npm ci --workspace @plataforma/shared --workspace @plataforma/web --include-workspace-root=false
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN npm run build -w @plataforma/shared && npm run build -w @plataforma/web

FROM caddy:2.10-alpine
COPY infra/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/apps/web/dist /srv
