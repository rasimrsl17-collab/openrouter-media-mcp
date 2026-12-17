# Map videos (Velorafy YouTube map channel)

Code-made map documentaries and Shorts: equal-area maps from Natural Earth (public domain),
Kokoro voice, burned captions, music bed, loudness -14 LUFS. No AI video generator, no paid API.

## Layout
- `fonts/` Inter (SIL OFL 1.1, see LICENSE-Inter.txt)
- `fetch_data.py` downloads the Natural Earth 1:10m layers into `aral/data/`
- `aral/code/`
  - `script_data.py` narration: `SEGMENTS` (one long-video scene each) and `SHORTS`
  - `engine.py` map engine (projection, camera, Aral shoreline morph, labels, cards, ffmpeg encoder)
  - `long.py` 16 scenes of the 1920x1080 video; each scene lasts as long as its voice line + 0.25 s
  - `shorts.py` three 1080x1920 Shorts
  - `tts_kokoro.py` Kokoro voice per segment -> `durations.json` (`torch` = PyTorch kokoro, GPU if present)
  - `assemble.py` joins scenes, voice, music, SRT; Shorts mix
- `setup.ps1` one-time: own `.venv`, pip packages, map data
- `make.ps1` voice -> scenes -> Shorts -> `out\<project>\`

## Run (Windows)
    powershell -ExecutionPolicy Bypass -File setup.ps1
    powershell -ExecutionPolicy Bypass -File make.ps1 -TtsPython <python.exe of a venv that has kokoro>

Outputs: `out\aral\aral_sea_long_v1.mp4`, `aral_sea_long_v1.srt`, `short1_aral_v1.mp4`, `short2_uzbekistan_v1.mp4`, `short3_kazakhstan_v1.mp4`.

## New video
Copy `aral\` to a new folder, rewrite `script_data.py`, and write new scene functions in `long.py` / `shorts.py`
using the engine (`World`, `Camera`, `draw_base`, `label`, `card`, `compose`). Run `make.ps1 -Project <folder>`.
Fact-check numbers; between dated shorelines the Aral morph is an approximation (the videos say so on screen).

Nothing here uploads or publishes anything.
