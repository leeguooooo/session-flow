# Session Flow

Independent workflow layer over the public OCS CLI. Do not import or copy OCS internals.
Read DESIGN.md before changing lifecycle or recovery.

Validation: `bun test`, `bun run check`, `bun run build`.
Never treat idle, process exit, a send receipt, or a local dispatched flag as completion.
Never automatically resend an uncertain assignment or recreate an uncertain worker. `sflow retry` is the one way to run a step again: always asked for explicitly, only after its old session is confirmed gone, never from the engine or a worker.
Only the holder of the driver lock writes run.json. `sflow add`/`drop`/`first` leave a request for it and never edit a step that is already in the run.
Only manage tmux sessions on the private socket recorded for this run. A session named by a step's `session` belongs to someone else: message it once, never close it, type into it or replace it.
Do not alter global Claude/Codex permissions. Do not add bypass flags; the one exception is `SFLOW_CLAUDE_SKIP_PERMISSIONS`, which stays off by default,
is set only by the user in their own environment, and must never become a workflow, template or config field.
GitHub Release binaries and checksums are the distribution channel, not npm.
Use synthetic fixtures for tests; keep real workflow records out of git.
