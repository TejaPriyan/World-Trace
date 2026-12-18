# syntax=docker/dockerfile:1
#
# WORLDTRACE production image (Next.js "standalone" output).
#
# NOT BUILT OR RUN where this file was written: that environment had no Docker and no network. Treat it as a
# starting point and read docs/DEPLOYMENT.md before relying on it.
#
#   docker build -t worldtrace .
#   docker run --rm -p 3000:3000 --env-file .env worldtrace
#
# Only NEXT_PUBLIC_MAP_STYLE_URL is a build-time setting (Next.js inlines NEXT_PUBLIC_ values into the browser bundle).
# Every key is read when the server starts, so no secret is ever baked into the image. Do not pass a secret as a
# build argument.

ARG NODE_VERSION=22

# ---- dependencies ------------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
# The repository was written without being able to run `npm install`, so it may not carry a lockfile yet. Create one
# on your machine (`npm install`) and commit it; with it present this stage uses the exact versions in it.
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

# ---- build -------------------------------------------------------------------------------------------------------
# This stage also holds the sources and dev dependencies, so it is the one the `migrate` service in
# docker-compose.yml runs (`npm run db:migrate`).
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ARG NEXT_PUBLIC_MAP_STYLE_URL=
ENV NEXT_PUBLIC_MAP_STYLE_URL=${NEXT_PUBLIC_MAP_STYLE_URL}
# `next/font/google` downloads IBM Plex while building, so this step needs network access to fonts.googleapis.com.
RUN npm run build

# ---- run ---------------------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS run
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
RUN groupadd --system --gid 1001 worldtrace && useradd --system --uid 1001 --gid worldtrace worldtrace
COPY --from=build --chown=worldtrace:worldtrace /app/.next/standalone ./
COPY --from=build --chown=worldtrace:worldtrace /app/.next/static ./.next/static
COPY --from=build --chown=worldtrace:worldtrace /app/public ./public
USER worldtrace
EXPOSE 3000
# /api/health answers 200 while the process is up, even when some sources are failing; the body says which.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
