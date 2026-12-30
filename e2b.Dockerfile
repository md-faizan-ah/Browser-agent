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
# Intentionally NO CMD/ENTRYPOINT here so E2B does NOT start & snapshot server.ts at build time
# before per-sandbox envs (CORE_SIGNING_SECRET, ALLOWED_FRAME_ORIGINS, LLM keys) are provided.
# Start once at Sandbox.create() via:
#   sandbox.commands.run("cd /app && npm run start", { background: true, timeoutMs: 0, envs })
ENV NODE_ENV=production
ENV PORT=3000
ENV REQUIRE_CORE_AUTH=true

EXPOSE 3000
