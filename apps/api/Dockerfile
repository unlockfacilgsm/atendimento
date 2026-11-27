# Imagem da API e do worker (o mesmo código; o comando muda no docker-compose).
# Build a partir da RAIZ do monorepo: docker build -f apps/api/Dockerfile .
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace @plataforma/shared --workspace @plataforma/api --include-workspace-root=false
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN npm run build -w @plataforma/shared && npm run build -w @plataforma/api \
 && npm prune --omit=dev --workspace @plataforma/shared --workspace @plataforma/api

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN useradd --system --uid 10001 --home /app plataforma && mkdir -p /data/storage && chown plataforma /data/storage
COPY --from=build --chown=plataforma /src/node_modules ./node_modules
COPY --from=build --chown=plataforma /src/packages/shared/package.json ./packages/shared/package.json
COPY --from=build --chown=plataforma /src/packages/shared/dist ./packages/shared/dist
COPY --from=build --chown=plataforma /src/apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=plataforma /src/apps/api/dist ./apps/api/dist
COPY --from=build --chown=plataforma /src/apps/api/migrations ./apps/api/migrations
USER plataforma
WORKDIR /app/apps/api
ENV STORAGE_DIR=/data/storage
EXPOSE 3200
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:3200/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
