# Multi-stage build for userbase-server on Node v12.22.12 (glibc/buster required for bcrypt)
FROM node:12.22.12-buster AS builder

WORKDIR /app

# Install root devDependencies (Babel, Webpack, eslint-loader, etc.) without Cypress binary or postinstall
COPY package.json package-lock.json .eslintrc.js ./
RUN RUNNING_ENV=CI CYPRESS_INSTALL_BINARY=0 npm ci --no-audit --no-fund

# Install userbase-server production dependencies
COPY src/userbase-server/package.json src/userbase-server/package-lock.json ./src/userbase-server/
RUN cd src/userbase-server && npm ci --only=production --no-audit --no-fund

# Install admin-panel dependencies
COPY src/userbase-server/admin-panel/package.json src/userbase-server/admin-panel/package-lock.json ./src/userbase-server/admin-panel/
RUN cd src/userbase-server/admin-panel && npm ci --no-audit --no-fund

# Install wrapper dependencies (express, compression, cors)
COPY deploy/singleserver/package.json ./deploy/singleserver/
RUN cd deploy/singleserver && npm install --only=production --no-audit --no-fund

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

FROM node:12.22.12-buster-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV HTTP_PORT=8080
ENV AWS_NODEJS_CONNECTION_REUSE_ENABLED=1

COPY --from=builder /app/npm_build/userbase-server ./npm_build/userbase-server
COPY --from=builder /app/src/userbase-server/node_modules ./npm_build/userbase-server/node_modules
COPY --from=builder /app/deploy/singleserver ./deploy/singleserver

EXPOSE 8080

CMD ["node", "deploy/singleserver/server.js"]
