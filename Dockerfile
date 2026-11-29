FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

# ffmpeg (with libass) builds the Shorts; DejaVu covers Latin incl. Azerbaijani/Turkish letters, Cyrillic, Greek
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY assets ./assets
COPY deploy/fetch-animal-sfx.mjs ./deploy/
# free CC0 animal sounds (BigSoundBank); a failed download never breaks the build
RUN node deploy/fetch-animal-sfx.mjs || true

# media files + quota/job state live here; mount a volume
RUN mkdir -p /data/media /data/state /data/music && chown -R node:node /data
VOLUME ["/data"]

USER node
ENV PORT=3400 MEDIA_DIR=/data/media STATE_DIR=/data/state
EXPOSE 3400

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3400)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.js"]
