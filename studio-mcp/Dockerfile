# studio MCP: OpenMontage (AGPL-3.0) + Remotion, served over MCP for LibreChat.
FROM node:22-bookworm-slim

ARG OM_REPO=https://github.com/calesthio/OpenMontage.git
ARG OM_COMMIT=2e003e6

ENV DEBIAN_FRONTEND=noninteractive \
    OM_DIR=/opt/openmontage \
    DATA_DIR=/data/studio \
    PORT=3600 \
    REMOTION_BROWSER_EXECUTABLE=/usr/bin/chromium \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    PYTHONUNBUFFERED=1 \
    PATH=/opt/venv/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates python3 python3-venv python3-pip ffmpeg chromium \
      fonts-dejavu fonts-liberation fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

RUN git clone ${OM_REPO} ${OM_DIR} && cd ${OM_DIR} && git checkout ${OM_COMMIT} && rm -rf .git

RUN python3 -m venv /opt/venv \
    && pip install --no-cache-dir -r ${OM_DIR}/requirements.txt

RUN cd ${OM_DIR}/remotion-composer && npm ci --no-audit --no-fund --loglevel=error

WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY om_tools/openrouter ${OM_DIR}/tools/openrouter
COPY server.py runner.py producer.py media_proxy.py ./

RUN useradd -m -u 10001 studio && mkdir -p /data/studio && chown -R studio /data/studio ${OM_DIR}
USER studio
VOLUME /data/studio
EXPOSE 3600
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s CMD node -e "fetch('http://127.0.0.1:3600/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["python", "server.py"]
