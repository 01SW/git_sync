# syntax=docker/dockerfile:1

###############################################################################
# Build stage: install all dependencies (incl. dev) and compile server + web.
###############################################################################
FROM node:24-bookworm-slim AS build

WORKDIR /app
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN npm install -g pnpm@12.8.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

###############################################################################
# Runtime stage: production dependencies + compiled artifacts + git tooling.
###############################################################################
FROM node:24-bookworm-slim AS runtime

LABEL org.opencontainers.image.title="Git Sync" \
      org.opencontainers.image.description="Git remote repository sync service with web UI, scheduling, conflict detection and email alerts" \
      org.opencontainers.image.version="0.1.0"

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080 \
    HOST=0.0.0.0 \
    PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN apt-get update \
    && apt-get install -y --no-install-recommends git git-lfs openssh-client ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g pnpm@12.8.1 \
    && git config --system --add safe.directory '*'

WORKDIR /app
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Install production deps, then drop the package manager and its store from the
# runtime image: the container only ever runs `node dist/server/index.js`.
RUN pnpm install --prod --frozen-lockfile \
    && pnpm store prune \
    && npm uninstall -g pnpm \
    && rm -rf "$PNPM_HOME" /root/.npm

COPY --chown=node:node --from=build /app/dist ./dist

RUN mkdir -p /data \
    && chown node:node /data
USER node

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/index.js"]
