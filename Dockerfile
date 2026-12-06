# Flirtwin dashboard, API and card code. One container per bot; all state lives in /data (mount a volume there).
FROM node:22-bookworm-slim

# python + ffmpeg are for the preview maker (NudeNet runs on onnxruntime, CPU only)
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg libgomp1 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/preview-venv \
 && /opt/preview-venv/bin/pip install --no-cache-dir numpy opencv-python-headless nudenet==3.4.2

WORKDIR /app
COPY --chown=node:node . /app
RUN mkdir -p /data && chown node:node /data

ENV V4_DATA_DIR=/data \
    V4_UPLOAD_HOST=0.0.0.0 \
    V4_UPLOAD_PORT=3100 \
    V4_PREVIEW_PYTHON=/opt/preview-venv/bin/python \
    V4_FFMPEG=ffmpeg
# V4_UPLOAD_TOKEN is required and is NOT baked in: pass it at run time (see compose.yml)

USER node
VOLUME /data
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:'+(process.env.V4_UPLOAD_PORT||3100)+'/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "upload-server.js"]
