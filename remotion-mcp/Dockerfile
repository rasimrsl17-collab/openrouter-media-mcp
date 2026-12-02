# remotion MCP: the agent writes Remotion code, this server checks and renders it. Only Node + Remotion.
FROM node:22-bookworm-slim

ENV NODE_ENV=production PORT=3700 DATA_DIR=/data/remotion

# libraries Remotion's Chrome Headless Shell needs, and fonts (Latin, Azerbaijani/Turkish letters, emoji)
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libnss3 libdbus-1-3 libatk1.0-0 libgbm-dev libasound2 libxrandr2 libxkbcommon-dev \
      libxfixes3 libxcomposite1 libxdamage1 libatk-bridge2.0-0 libpango-1.0-0 libcairo2 libcups2 \
      fonts-dejavu fonts-liberation fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY remotion-base/package.json remotion-base/package-lock.json remotion-base/
RUN cd remotion-base && npm ci --no-audit --no-fund && npx remotion browser ensure
# the renderer looks for the browser next to the nearest package.json of the working dir (each project's dir),
# so point it at the copy downloaded here once
# Chrome is started through chrome-wrapper.sh, which sends its traffic through the egress filter (egress.js)
ENV REMOTION_CHROME_REAL=/app/remotion-base/node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/chrome-headless-shell \
    REMOTION_BROWSER_EXECUTABLE=/app/chrome-wrapper.sh
RUN test -x "$REMOTION_CHROME_REAL" && "$REMOTION_CHROME_REAL" --version || (echo "browser missing"; exit 1)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js worker.mjs budget.js media.js prices.js egress.js social.js guide.md chrome-wrapper.sh ./

# the server runs as root only to start each render as the unprivileged "studio-render" user (see server.js):
# rendered code cannot read the server's files (ledger, usage, keys in the environment). Other users' projects
# are kept out by the import checks (webpack jail, tsc file list), not by the user id: all projects share it.
RUN useradd -r -m -U -u 10002 studio-render && mkdir -p /data/remotion && chmod 755 /data/remotion
VOLUME /data/remotion
EXPOSE 3700
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:3700/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
