# Multi-stage build: compile + test with dev deps, ship runtime only.
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
# Build and run the test suite inside the image: this validates node:sqlite
# and the whole app on the exact base platform (tests use in-memory DBs,
# no filesystem side effects). A broken build fails here, loudly.
RUN npm run build && npm test

# Runtime stage: production deps + compiled output + static assets only.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY public ./public
# The server resolves every path cwd-relative: data/notesy.db, data/secret,
# public/, dist/src/client. data/ holds the DB + auto-generated session
# secret, so it must be writable by the (non-root) runtime user.
RUN mkdir -p /app/data && chown -R node:node /app
USER node
EXPOSE 3717
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3717/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/src/server/main.js"]