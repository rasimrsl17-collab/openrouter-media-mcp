# Cartoon shorts on your own PC

Studio's model (Luna) turns a topic into a **spec**: narration lines, a shot type per line (or a few lines of scene code), cast and music mood.
The server (`remotion-mcp/cartoon.js`) queues it. This worker, on a Windows PC with an NVIDIA GPU, pulls the job over HTTPS
(no open ports on the PC), makes the voice (Kokoro, free), music and sound effects (synthesized, no copyright), renders the video with
Remotion + three.js on the GPU, keeps the mp4 in `out\` and uploads it back, where `cartoon_status` gives the link in the chat.

## What the PC needs
| Program | Version | Why |
|---|---|---|
| NVIDIA driver | latest Game Ready / Studio | GPU rendering through Chrome (ANGLE/D3D11) |
| Node.js | 22 LTS | runs the worker and Remotion |
| Git | latest | gets and updates this code |
| Python | 3.12 (Kokoro needs < 3.13) | voice, music |
| FFmpeg | latest (Gyan build) | puts voice and video together |
| npm packages | remotion 4.0.550, @remotion/three, three 0.180.0, @react-three/fiber 9.8.2, postprocessing | the cartoon engine (`package.json`) |
| Python packages | torch (CPU build), kokoro 0.9.4, misaki[en] 0.9.4, soundfile, numpy, scipy, spaCy en_core_web_sm | voice and music (`worker/requirements.txt`) |
| Downloaded on first run | Remotion's Chrome Headless Shell (~100 MB), Kokoro voice model (~330 MB) | |

Disk: about 4 GB. `setup-windows.ps1` installs all of it (winget + npm + pip).

On a laptop with two GPUs, set **Settings > System > Display > Graphics** to "High performance" for `chrome-headless-shell.exe`
(under `node_modules\.remotion\`) so it renders on the RTX card, not the built-in one.

## Run
```
powershell -ExecutionPolicy Bypass -File setup-windows.ps1
node worker\worker.mjs --local worker\test-spec.json     # first test, no server
start-worker.cmd                                          # leave open: renders queued videos
```
The worker token stays in `worker\config.json` on the PC. The server keeps only its SHA-256 (`CARTOON_WORKER_TOKEN_SHA256`),
and the token can only take the next job, report progress or failure, and upload that job's video.

## Server settings (remotion-mcp env)
- `CARTOON_USERS` LibreChat user ids that see the two tools (`make_cartoon_short`, `cartoon_status`)
- `CARTOON_WORKER_TOKEN_SHA256` hash of the worker token
- optional: `CARTOON_MAX_MB` (800), `CARTOON_MAX_QUEUED` (6 per user), `CARTOON_STALE_MINUTES` (45)
- nginx: `location /remotion/cartoon/worker/` must pass large uploads (`client_max_body_size 900m; proxy_request_buffering off;`)

## Limits
- Narration voices: English (US/UK), Spanish, French, Italian, Portuguese, Hindi, Japanese, Chinese. No Azerbaijani, Turkish or Russian voice yet.
- One world: a medieval Central Asian / Middle Eastern town, road, steppe camp, capital with a throne, an island. Scene code can place people,
  riders, camels, sheep and smoke anywhere in it and move the camera.

Engine and audio helpers are adapted from the Otrar sample and claude-animated-shorts (MIT, see `LICENSE-claude-animated-shorts`).
