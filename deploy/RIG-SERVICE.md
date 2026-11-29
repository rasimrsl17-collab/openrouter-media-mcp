# Rig service (optional skeleton animation)

Makes `animate_scene` characters bend their arms, legs and body like a real cartoon, using
Meta's AnimatedDrawings (MIT) renderer and its bundled motion-capture clips. It runs as a separate
container; the MCP uses it only when `RIG_SERVICE_URL` is set. If the service is down, scenes fall
back to the normal paper-puppet motion (a warning is logged), so nothing breaks.

Motions: `walk`, `wave`, `jump`, `dab`, `jumping_jacks`, `dance`.

## Install on the droplet (2 vCPU, 4 GB RAM, no GPU)

```bash
cd /root/LibreChat/openrouter-media-mcp
git pull
docker build -t rig-service ./rig-service
docker run -d --name rig-service --restart unless-stopped \
  --network "$(docker inspect openrouter-media -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}')" \
  --memory 1500m --cpus 1.5 rig-service
docker logs rig-service --tail 5          # -> "rig service on :3500"
```

Then turn it on for the MCP and rebuild it:

```bash
echo 'RIG_SERVICE_URL=http://rig-service:3500' >> /root/LibreChat/openrouter-media-mcp/.env
cd /root/LibreChat && bash openrouter-media-mcp/deploy/install-librechat-docker.sh
```

Check: `docker exec openrouter-media wget -qO- http://rig-service:3500/health`

Turn it off: remove the `RIG_SERVICE_URL` line, rebuild, `docker rm -f rig-service`.

## What to expect

- Speed (measured on a 2-core CPU): about 12-17 s fixed cost per character and scene (mesh set-up +
  process start) plus ~0.05 s per frame at 30 fps. A 3 s scene took 28 s in total including our
  compositing. Scenes render in the MCP's background queue, so the agent is not blocked.
- Memory: ~300-500 MB while rendering; the `--memory 1500m` limit keeps LibreChat safe.
- Image size: ~1.5 GB (no PyTorch).
- Best input: ONE character, FRONT view, full body, arms a little away from the body, legs apart,
  on a plain flat background (green is fine). Side or three-quarter views and arms glued to the body
  give poor rigs (the skeleton is estimated from the silhouette).
- Optional, more accurate skeletons: run Meta's pose model container from the AnimatedDrawings repo
  (`torchserve/Dockerfile`, ~6 GB, ~2 GB RAM) and start the rig service with
  `-e TORCHSERVE_URL=http://torchserve:8080`. Not recommended on a 4 GB droplet next to LibreChat.
