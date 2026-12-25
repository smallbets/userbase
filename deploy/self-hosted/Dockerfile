# syntax=docker/dockerfile:1

# =============================================================================
# Stage 1: Build arch-independent JS bundles on $BUILDPLATFORM (no QEMU overhead)
# Builds userbase-js UMD bundle, Admin Panel static bundle, and transpiled server.
# Build from the repository root:
#   docker build -f deploy/self-hosted/Dockerfile -t userbase-self-hosted .
# =============================================================================
FROM --platform=$BUILDPLATFORM node:20-bookworm-slim AS js-builder

WORKDIR /build

# Install root devDependencies (Babel, etc.) without postinstall or Cypress binary download
COPY package.json package-lock.json ./
RUN RUNNING_ENV=CI CYPRESS_INSTALL_BINARY=0 npm ci --no-audit --no-fund --ignore-scripts

# Build userbase-js UMD bundle (/sdk/2/userbase.js)
COPY src/userbase-js/package.json src/userbase-js/package-lock.json ./src/userbase-js/
RUN cd src/userbase-js && npm ci --no-audit --no-fund
COPY src/userbase-js ./src/userbase-js
RUN cd src/userbase-js && NODE_OPTIONS=--openssl-legacy-provider npm run build:umd

# Build Admin Panel static bundle
COPY src/userbase-server/admin-panel/package.json src/userbase-server/admin-panel/package-lock.json ./src/userbase-server/admin-panel/
RUN cd src/userbase-server/admin-panel && npm ci --no-audit --no-fund
COPY src/userbase-server/admin-panel ./src/userbase-server/admin-panel
RUN cd src/userbase-server/admin-panel && NODE_OPTIONS=--openssl-legacy-provider npm run build

# Transpile userbase-server to CommonJS
COPY src/userbase-server ./src/userbase-server
RUN npx babel src/userbase-server/ \
      --presets=@babel/preset-env \
      --plugins=@babel/transform-runtime \
      --out-dir /dist/userbase-server \
      --source-maps \
      --ignore src/userbase-server/node_modules,src/userbase-server/admin-panel/ \
  && cp src/userbase-server/package.json src/userbase-server/package-lock.json /dist/userbase-server/ \
  && mkdir -p /dist/userbase-server/admin-panel/dist /dist/userbase-js/dist \
  && cp -R src/userbase-server/admin-panel/dist/. /dist/userbase-server/admin-panel/dist/ \
  && cp src/userbase-js/dist/userbase.js /dist/userbase-js/dist/userbase.js \
  && if [ -f src/userbase-js/dist/userbase.js.map ]; then cp src/userbase-js/dist/userbase.js.map /dist/userbase-js/dist/userbase.js.map; fi

# =============================================================================
# Stage 2: Install production server dependencies & native addons for $TARGETPLATFORM
# Supports both linux/amd64 and linux/arm64 (better-sqlite3 & bcrypt).
# =============================================================================
FROM node:20-bookworm-slim AS server-deps

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /deps
COPY src/userbase-server/package.json src/userbase-server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
  && node -e 'const Database = require("better-sqlite3"); const db = new Database(":memory:"); db.exec("SELECT 1"); db.close(); const bcrypt = require("bcrypt"); const hash = bcrypt.hashSync("test", 4); if (!bcrypt.compareSync("test", hash)) throw new Error("bcrypt verification failed"); console.log("Verified native addons on", process.platform, process.arch);'

# =============================================================================
# Stage 3: Minimal runtime image (drops privileges to UID 1001 via entrypoint)
# =============================================================================
FROM node:20-bookworm-slim AS runtime

LABEL org.opencontainers.image.source="https://github.com/dvassallo/userbase" \
      org.opencontainers.image.description="Self-hosted Userbase server (Docker + SQLite)" \
      org.opencontainers.image.licenses="MIT"

RUN groupadd --system --gid 1001 userbase \
  && useradd --system --uid 1001 --gid userbase --home /app --shell /usr/sbin/nologin userbase \
  && mkdir -p /app /data \
  && chown -R userbase:userbase /app /data \
  && command -v setpriv >/dev/null

WORKDIR /app/userbase-server

COPY --from=js-builder --chown=userbase:userbase /dist/userbase-server /app/userbase-server
COPY --from=server-deps --chown=userbase:userbase /deps/node_modules /app/userbase-server/node_modules
COPY --from=js-builder --chown=userbase:userbase /dist/userbase-js /app/userbase-js
COPY deploy/self-hosted/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh

ENV NODE_ENV=production \
    PORT=8080 \
    USERBASE_SELF_HOSTED=1 \
    USERBASE_STORAGE_BACKEND=sqlite \
    USERBASE_SQLITE_PATH=/data/userbase.db \
    USERBASE_DISABLE_PEER_DISCOVERY=1

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:' + (process.env.PORT || 8080) + '/ping', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "standalone.js"]
