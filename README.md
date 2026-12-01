# studio MCP (Remotion)

An MCP server for LibreChat agents. The agent writes Remotion (React) code for every video; the server checks
it (TypeScript + loading the compositions in the browser), renders stills to look at, and renders the mp4.
Paid AI media for the code: pictures and music go through LiteLLM (cost charged to the user's LiteLLM
balance by LiteLLM); video, speech and Flux 3 Klein go direct to OpenRouter and their cost is taken off the same
balance (the customer's max_budget is lowered).

- `remotion-mcp/` — the server (`server.js`), the Remotion worker (`worker.mjs`), the agent guide (`guide.md`),
  the shared Remotion packages (`remotion-base/`), Dockerfile, tests (`test/run-local.sh`).
- `deploy/litellm-add-media.sh` — on the LiteLLM server: adds the media models, creates the MCP's key.
- `deploy/remove-old-mcps.sh` — on the LibreChat server: removes the old openrouter-media and studio MCPs.
- `deploy/install-remotion-mcp.sh` — on the LibreChat server: installs this MCP.
- `deploy/remotion-agent-instructions.md` — instructions to paste into the agent.

Tools: `generate_image`, `generate_video`, `generate_speech`, `generate_music`, `credit_status`, `remotion_guide`, `create_project`, `write_files`, `read_file`, `list_projects`, `check_project`,
`render_still`, `render_video`, `job_status`, `cancel_job`, `get_media_info`.

Limits (env): `RENDER_MAX_SECONDS` 180, `MAX_SIDE` 1920, `RENDER_PARALLEL` 2, `REMOTION_CONCURRENCY` 2,
`RENDERS_PER_DAY` 20, `MIN_FREE_MB` 1200, `RENDER_TIMEOUT_SECONDS` 1800.

Remotion is under the Remotion License (a company license is needed above the free tier).
