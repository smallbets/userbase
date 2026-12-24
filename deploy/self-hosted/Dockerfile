# syntax=docker/dockerfile:1

# =============================================================================
# Stage 1: Build userbase-js UMD bundle, Admin Panel, and transpiled server
# Supports both linux/amd64 and linux/arm64 on Node 20 LTS.
# Build from the repository root:
#   docker build -f deploy/self-hosted/Dockerfile -t userbase-self-hosted .
# =============================================================================
FROM node:20-bookworm-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    rsync \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /build

# Install root devDependencies (Babel, Webpack, etc.) without running postinstall
COPY package.json package-lock.json ./
RUN RUNNING_ENV=CI npm ci --no-audit --no-fund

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

# Install production-only server dependencies (including better-sqlite3 & bcrypt)
WORKDIR /dist/userbase-server
RUN npm ci --omit=dev --no-audit --no-fund

# =============================================================================
# Stage 2: Minimal non-root runtime image
# =============================================================================
FROM node:20-bookworm-slim AS runtime

RUN groupadd --system --gid 1001 userbase \
  && useradd --system --uid 1001 --gid userbase --home /app --shell /usr/sbin/nologin userbase \
  && mkdir -p /app /data \
  && chown -R userbase:userbase /app /data

WORKDIR /app/userbase-server

COPY --from=builder --chown=userbase:userbase /dist/userbase-server /app/userbase-server
COPY --from=builder --chown=userbase:userbase /dist/userbase-js /app/userbase-js

ENV NODE_ENV=production \
    PORT=8080 \
    USERBASE_SELF_HOSTED=1 \
    USERBASE_STORAGE_BACKEND=sqlite \
    USERBASE_SQLITE_PATH=/data/userbase.db \
    USERBASE_DISABLE_PEER_DISCOVERY=1

VOLUME ["/data"]
EXPOSE 8080

USER userbase

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:' + (process.env.PORT || 8080) + '/ping', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "standalone.js"]
