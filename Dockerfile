FROM node:22-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV DISPLAY=:99
ENV FB_DATA_DIR=/data
ENV MCP_TRANSPORT=http
ENV HOST=0.0.0.0
ENV PORT=3000
ENV ENABLE_NOVNC=1
ENV NOVNC_PORT=6080

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      xvfb \
      fluxbox \
      x11vnc \
      novnc \
      websockify \
      fonts-noto-core \
      fonts-noto-color-emoji \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund \
 && npx playwright-core install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/*

COPY . .
RUN npm run build \
 && chmod +x /app/docker/entrypoint.sh \
 && mkdir -p /data/chrome-profile /data/photos /tmp/.X11-unix \
 && chmod 1777 /tmp/.X11-unix \
 && chown -R node:node /data /app

USER node

EXPOSE 3000 6080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

ENTRYPOINT ["/app/docker/entrypoint.sh"]
CMD ["node", "dist/index.js"]
