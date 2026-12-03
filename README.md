# studio MCP

An MCP server for LibreChat agents: AI media through LiteLLM/OpenRouter (paid from each user's LiteLLM balance),
fast video editing with FFmpeg (no browser), and posting to the user's own social accounts (Post for Me).

- `remotion-mcp/` — the server (`server.js`), FFmpeg editing (`editor.js`), AI media (`media.js`, prices in
  `prices.js`), credit (`budget.js`), social posting (`social.js`), the agent guide (`guide.md`), Dockerfile, tests
  (`test/edit.mjs`, `test/media.mjs`, `test/social.mjs`). The folder, container and volume keep their old
  names (remotion-mcp, remotion-data) so existing installs and links keep working.
- `deploy/litellm-add-media.sh` — on the LiteLLM server: adds the media models and the MCP's key.
- `deploy/install-remotion-mcp.sh` — on the LibreChat server: installs this MCP.
- `deploy/remotion-agent-instructions.md` — instructions to paste into the agent.
- Read-only checks: `deploy/diag-media.sh`, `deploy/credit-audit.sh`, `deploy/model-prices.sh`, `deploy/list-tools.sh`.

Tools: `studio_guide`, `read_website`, `import_media`, `make_video`, `extend_audio`, `job_status`, `cancel_job`, `generate_image`, `generate_video`,
`generate_speech`, `generate_music`, `credit_status`, `get_media_info`, `load_video` + `get_video_transcript` + `cut_clips`
(long video -> vertical clips with word captions, Whisper speech-to-text, real cost charged), `make_thumbnail`, with a Pixabay key `find_stock` (free stock clips/photos,
saved on the server, searches cached 24 h; `PIX_SET=1 bash deploy/install-remotion-mcp.sh` to set the key), and with a Post for Me key `social_accounts`,
`social_connect_account`, `social_post`, `social_post_status`.

Limits (env): `EDIT_MAX_SECONDS` 600, `EDIT_MAX_SCENES` 200, `EDITS_PER_DAY` 30, `EDIT_PARALLEL` 1,
`MAX_CLIP_SECONDS` 30 (and each video model's own limit), `POSTS_PER_DAY` 10, `DIRECT_USD_PER_DAY` 30,
`DIRECT_USD_PER_USER_DAY` 10, `RETENTION_DAYS` 14.
