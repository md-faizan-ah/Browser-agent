FROM node:22-bookworm-slim

USER root
WORKDIR /app

# Base networking, TLS certs, and headless font support
RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

# Store Patchright Chromium in a deterministic path accessible to root and sandbox runners
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Copy manifest and install Node dependencies + Patchright Chromium binary
COPY package.json ./
RUN npm install --no-audit --no-fund \
  && npx patchright install-deps chromium \
  && npx patchright install chromium \
  && chmod -R 755 /ms-playwright \
  && rm -rf /var/lib/apt/lists/*

# Copy application source and build the React/Vite frontend
COPY . .
RUN mkdir -p /app/.chrome-profile && npm run build

# Enable production serving of built ./dist assets via server.ts
# Fail closed in production containers if CORE_SIGNING_SECRET is omitted (override via REQUIRE_CORE_AUTH=false for local testing)
ENV NODE_ENV=production
ENV PORT=3000
ENV REQUIRE_CORE_AUTH=true

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["npm", "run", "start"]
