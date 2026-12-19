# studio MCP: AI media through LiteLLM/OpenRouter, video editing with FFmpeg, social posting. No browser.

# Border data for make_map_video, downloaded once at build time (pinned commits, sha256-checked; see mapvideo/fetch-data.sh)
FROM debian:bookworm-slim AS mapdata
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY mapvideo/fetch-data.sh mapvideo/data.sha256 /src/
RUN sh /src/fetch-data.sh /opt/mapdata

FROM node:22-bookworm-slim

ENV NODE_ENV=production PORT=3700 DATA_DIR=/data/remotion

# FFmpeg (text on screen, captions with libass, fades, webp pictures, audio mixing, mp3 for speech-to-text) and fonts with Azerbaijani/Turkish letters
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -filters | grep -q drawtext && ffmpeg -hide_banner -filters | grep -q ' subtitles ' \
    && ffmpeg -hide_banner -encoders | grep -q libmp3lame && test -f /usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf

# make_map_video draws its frames in Python (numpy, scipy, Pillow from Debian; no pip)
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-numpy python3-scipy python3-pil \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -c "import numpy, scipy.ndimage, PIL.ImageDraw"
COPY --from=mapdata /opt/mapdata /opt/mapdata
ENV MAP_DATA_DIR=/opt/mapdata

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js budget.js grant-credit.mjs media.js prices.js egress.js social.js editor.js web.js stock.js clips.js tiers.js trial.js mapvideo.js motion.js cartoon.js cartoon-plan.mjs guide.md ./
COPY mapvideo/render.py ./mapvideo/render.py
COPY motion/render.py ./motion/render.py
COPY mapvideo/examples ./mapvideo/examples
COPY sfx ./sfx
COPY test/smoke.mjs ./test/smoke.mjs

RUN mkdir -p /data/remotion && chmod 700 /data/remotion
VOLUME /data/remotion
EXPOSE 3700
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:3700/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
