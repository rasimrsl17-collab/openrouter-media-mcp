# studio MCP: AI media through LiteLLM/OpenRouter, video editing with FFmpeg, social posting. No browser.
FROM node:22-bookworm-slim

ENV NODE_ENV=production PORT=3700 DATA_DIR=/data/remotion

# FFmpeg (text on screen, fades, webp pictures, audio mixing) and fonts with Azerbaijani/Turkish letters
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -filters | grep -q drawtext && test -f /usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js budget.js media.js prices.js egress.js social.js editor.js web.js stock.js guide.md ./
COPY test/smoke.mjs ./test/smoke.mjs

RUN mkdir -p /data/remotion && chmod 700 /data/remotion
VOLUME /data/remotion
EXPOSE 3700
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:3700/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
