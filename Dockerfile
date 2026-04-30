# syntax=docker/dockerfile:1.6
#
# Audiobook Tagger Server — single-image build.
#
# Stage 1 builds the React client (Vite → ./dist).
# Stage 2 runs Node 20-slim, serving both the API and the static SPA on one
# port. CSV files persist to /data, which you should mount as a volume.

# ----- Stage 1: build client + native deps -----
FROM node:20-slim AS build
WORKDIR /app

# better-sqlite3 ships prebuilt binaries for the common platforms, but we
# install build tools just in case npm has to fall back to source for an
# unusual base image. They're discarded with this stage, so the runtime
# image stays small.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install all deps (need devDeps to run vite/tailwind during the build).
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

# Bring in everything the client build needs.
COPY index.html vite.config.js tailwind.config.js postcss.config.js ./
COPY src ./src

RUN npm run build && \
    # Drop devDeps so we can copy a lean node_modules into the runtime stage.
    npm prune --omit=dev

# ----- Stage 2: runtime -----
FROM node:20-slim AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

WORKDIR /app

# OCI labels — these populate GHCR's image page and `docker inspect`.
# The source URL is overridden by the GitHub Action at build time so the
# package is automatically linked to your repo.
LABEL org.opencontainers.image.title="Audiobook Tagger Server" \
      org.opencontainers.image.description="Server-backed AudiobookShelf metadata enricher with CSV-based two-stage workflow" \
      org.opencontainers.image.source="https://github.com/your-username/audiobook-tagger-server" \
      org.opencontainers.image.licenses="MIT"

# tini gives us proper PID-1 signal handling without a shell wrapper.
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Create the runtime user and the data dir up front so the volume inherits the
# right ownership when first mounted.
RUN useradd --system --create-home --uid 10001 --shell /usr/sbin/nologin tagger \
    && mkdir -p /data \
    && chown -R tagger:tagger /data

# Copy the built artifacts from the build stage.
COPY --from=build --chown=tagger:tagger /app/node_modules ./node_modules
COPY --from=build --chown=tagger:tagger /app/dist ./dist
COPY --from=build --chown=tagger:tagger /app/package.json ./package.json
COPY --chown=tagger:tagger server ./server

USER tagger
EXPOSE 8080
VOLUME ["/data"]

# Lightweight healthcheck — the /api/config/health endpoint doesn't touch ABS
# or the AI provider, so it reflects the server itself, not external services.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/config/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/index.js"]
