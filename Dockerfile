# Multi-stage build for userbase-server on Node 20 (bookworm-slim)
FROM node:20-bookworm-slim AS builder

ENV NODE_OPTIONS=--openssl-legacy-provider

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      make \
      g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install root devDependencies (Babel, Webpack, eslint-loader, etc.) without Cypress binary or postinstall
COPY package.json package-lock.json .eslintrc.js ./
RUN RUNNING_ENV=CI CYPRESS_INSTALL_BINARY=0 npm ci --no-audit --no-fund

# Install userbase-server production dependencies (including native better-sqlite3 & bcrypt)
COPY src/userbase-server/package.json src/userbase-server/package-lock.json ./src/userbase-server/
RUN cd src/userbase-server && npm ci --omit=dev --no-audit --no-fund

# Install admin-panel dependencies
COPY src/userbase-server/admin-panel/package.json src/userbase-server/admin-panel/package-lock.json ./src/userbase-server/admin-panel/
RUN cd src/userbase-server/admin-panel && npm ci --no-audit --no-fund

# Install wrapper dependencies (express, compression, cors)
COPY deploy/singleserver/package.json ./deploy/singleserver/
RUN cd deploy/singleserver && npm install --omit=dev --no-audit --no-fund

# Copy server and admin-panel sources, then transpile and build
COPY src/userbase-server ./src/userbase-server
COPY deploy/singleserver/server.js ./deploy/singleserver/server.js

RUN npx babel src/userbase-server/ \
      --presets=@babel/preset-env \
      --plugins=@babel/transform-runtime \
      --out-dir ./npm_build/userbase-server \
      --source-maps \
      --ignore src/userbase-server/node_modules,src/userbase-server/admin-panel/ \
 && cp src/userbase-server/package.json ./npm_build/userbase-server/package.json \
 && cd src/userbase-server/admin-panel \
 && npm run build \
 && mkdir -p /app/npm_build/userbase-server/admin-panel/dist \
 && cp -R /app/src/userbase-server/admin-panel/dist/. /app/npm_build/userbase-server/admin-panel/dist/

FROM node:20-bookworm-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV HTTP_PORT=8080
ENV AWS_NODEJS_CONNECTION_REUSE_ENABLED=1

COPY --from=builder /app/npm_build/userbase-server ./npm_build/userbase-server
COPY --from=builder /app/src/userbase-server/node_modules ./npm_build/userbase-server/node_modules
COPY --from=builder /app/deploy/singleserver ./deploy/singleserver

# Verify native addons (better-sqlite3 and bcrypt) load and execute cleanly on Node 20
RUN cd npm_build/userbase-server && node -e 'const Database = require("better-sqlite3"); const db = new Database(":memory:"); db.exec("SELECT 1"); db.close(); const bcrypt = require("bcrypt"); const hash = bcrypt.hashSync("test", 4); if (!bcrypt.compareSync("test", hash)) throw new Error("bcrypt verification failed"); console.log("Verified better-sqlite3 and bcrypt on Node", process.version);'

EXPOSE 8080

CMD ["node", "deploy/singleserver/server.js"]
