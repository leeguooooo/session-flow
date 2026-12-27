# Session Flow

English | [简体中文](README.zh-CN.md)

https://github.com/user-attachments/assets/5f564a03-848a-4a9e-bbf3-ac68cea78efd

The middle of the video is a real run of [examples/smoke.json](examples/smoke.json), captured from its tmux panes.

Run a workflow across independent Claude Code, Codex, Pi and Antigravity CLI (`agy`) sessions. Each step selects its agent and model; OCS carries assignments and explicit results. The first runtime adapter creates native TUIs in private tmux sessions on macOS/Linux.

No orcr, Herdr, API proxy, or copied OCS internals. Native CLIs use their own authenticated accounts.

<p align="center">
  <a href="#install">Install</a> · <a href="#run">Run</a> · <a href="#trust-approvals-and-recovery">Trust, approvals, and recovery</a> · <a href="#other-machines">Other machines</a>
</p>

**Inspect a run after installation**

```sh
sflow doctor
sflow start --task "Add a login screen" --write --dry-run --json
```

Check the dependencies, then inspect the proposed workflow. Keep `--dry-run` while you review which steps would be allowed to edit files.

## Install

GitHub Release binaries are installed with:

```sh
curl -fsSL https://raw.githubusercontent.com/leeguooooo/session-flow/main/install.sh | sh
```

The installer also installs the `sflow` skill for Claude Code, Codex, Pi and agy (`~/.gemini/config/skills`), so you can ask an agent to write and run a workflow (`/sflow` in Claude Code, `/skill:sflow` in Pi). The skill is embedded in the binary; `sflow skill install` reinstalls it, and `SFLOW_INSTALL_SKILLS=0` skips it. `sflow upgrade` installs the latest release and refreshes the skill (`--check` only looks); other commands print one line on stderr, at most daily, when a newer release exists (`SFLOW_NO_UPDATE_CHECK=1` or `USE_NO_AUTOUPDATE=1` turns that off). It is also in the [use-family](https://github.com/leeguooooo/plugins) Claude Code plugins: `/plugin install sflow@leeguooooo-plugins`.

To build from source instead:

```sh
bun install
bun run build
bun run bench:context
./dist/sflow help
```

Install and authenticate the agent CLIs your workflow uses (`claude`, `codex`, `pi`, `agy`), and install `tmux` and [OCS](https://github.com/leeguooooo/open-cross-session) 0.8.0 or newer. Only the agents named in your workflow are required. tmux hosts each step's native TUI in a private session, which is what makes `attach`, `logs`, Ctrl-C without stopping workers, and `resume` possible. `sflow run` checks every dependency before creating anything and lists what is missing with install commands. Install tmux with `brew install tmux` (macOS) or `sudo apt install tmux` (Debian/Ubuntu); `SFLOW_TMUX_BIN` and `SFLOW_OCS_BIN` point at binaries outside `PATH`. Windows is not supported yet (WSL works). This MVP works with released OCS 0.8.0 and does not require the newer send/dm JSON or whoami threadId additions. There is no npm registry distribution.

## User templates and defaults

Save a team workflow once, then supply only the task:

```sh
sflow template create my-dev --from builtin:dev --project
sflow template use project:my-dev --project
sflow config set --project --role implement=codex --model review=sonnet
sflow start --task "Add a login screen" --write --dry-run --json
sflow start --task "Add a login screen" --write
```

There is no implicit default: until you run `template use`, `start` needs `--template <name>` (for example `--template builtin:dev`) and lists the available templates when it is missing. Templates support arbitrary workflow DAGs, per-role models/instructions, typed task parameters and bounded review/fix rounds. Explicit CLI fields override project defaults, then global defaults, then template fields. `start` shows each field's source; writing still requires `--write` for that task. Existing `init` and `run workflow.json` ignore defaults. See [the complete template guide](docs/templates.md) for management, scope resolution, import/export, parameter rules, skill use and frozen run snapshots.

`sflow validate workflow.json` keeps the complete resolved workflow JSON on stdout.
Use `sflow validate workflow.json --summary` for a text plan with bounded command
previews, exact-argv hashes for abbreviated commands, and artifact counts. It
validates without starting a run. Omit `--summary` when reviewing full arguments;
the summary does not replace that review.

## Run

```sh
sflow doctor                         # tmux, ocs, agent CLIs and their sign-in; no model calls
sflow init implement-review --write --task "Add a --verbose flag"   # or write workflow.json yourself
sflow run .sflow/implement-review.json
```

`sflow init` writes a plain workflow for a common shape: `review`, `implement-review`, `plan-implement-review`, `implement-review-fix` (these three need `--write`, since an agent changes code in a new git worktree), or `fan-out` (several agents in parallel, one joins). `implement-review-fix --rounds N` (default 2) reviews the change; on a `needs-fix` verdict the implementer fixes it in the same worktree and it is reviewed again, at most N times. Rounds that are not needed show as `skipped`; a last review that still says `needs-fix` ends the run `blocked` for you to decide. It prints the agents, directories, dependencies and write policy; edit the file or pass `--implement`/`--review`/`--agents` to change agents. Anything else is a hand-written workflow (below); in an agent conversation, the `sflow` skill writes it from your description.

sflow checks every second while things are changing and every 5 seconds after 30 quiet ones; reports from workers on this machine are picked up at once, and starting steps and open prompts are never checked more slowly.

While it runs, `sflow run` prints each step's observed changes (starting, accepted, done, blocked) and a reminder after two quiet minutes. When a worker shows a trust, login or approval prompt, the question and numbered options appear in the same terminal: type a number and Enter to answer. At the end it prints a review: per step what the worker reported (marked as not verified), what sflow saw in each worktree with git, and what is left to do. Progress goes to stderr; stdout keeps the JSON it always had (run ID first, final state last). `--progress json` prints NDJSON events instead, `--progress none` nothing.

Started inside Rex or your own tmux, `sflow run`, `start` and `resume` also open one tab per agent session, in the background, when its step starts. The tab is the agent's real TUI, so you can read along, type to it or answer its prompt there. A line at the bottom says which step it is and whether it is working, waiting for you, stuck or no longer driven, with the command that continues it; the tab name carries the same mark. Tab titles include the workflow name. Automatically opened worker views exit after success or cancellation once the session ends. Set `SFLOW_VIEW_CLOSE=never` to keep successful results open. Failures and manual views stay open. Closing a tab never stops the agent. `--view none` or `SFLOW_VIEW=none` turns tabs off; `--view rex|tmux` picks one. In any other terminal, over plain SSH and in CI nothing opens and the output is unchanged; `sflow view <run-id> <step-id>` shows the same thing by hand. Steps on other hosts and command steps get no tab. Common step ids get Chinese names in a Chinese environment (`SFLOW_LANG=en|zh` overrides).

**When an agent coordinates the run,** add `--wake me` (or `--wake <ocs id>`) to `run`, `start` or `resume`. sflow then sends that session an OCS message when:

- a step waits for the user's approval or for a person, or its session stopped at a prompt for ten seconds;
- a step failed, is blocked, or its outcome is unknown;
- a finished step let later ones start;
- the run ended.

When several local runs ask the same question within 1.5 seconds, sflow groups prompt-only notifications for the same coordinator. The agent, prompt ID, question and options must all match. Check the affected steps on `sflow board`. Use `sflow answer --all <prompt-id> <n>` to preview matching local targets. The user must confirm the preview from their own terminal. No response is applied automatically.

Accepted tasks, progress and finished steps that open nothing send no message. What is found in one look goes into one message, and each thing is told once, also across `resume`. If a message cannot be delivered, sflow prints a line, does not send it again, and the run goes on; `sflow board` always has the whole picture. An approval is still given only by the user, in its tab or their own terminal. `resume --wake none` ends the messages.

A run ends when all its steps are done, and then takes no more steps. For work that goes on for days, put a `person` step such as `wrap-up` in it, owned by whoever decides that it is over: the run stays open for `sflow add` until that step is marked.

From another terminal or an agent:

```sh
sflow board [<run-id>] [--json]      # open runs at a glance: who works, who waits for whom, what is stuck
sflow runs [--cwd <dir>] [--json]    # recent runs, newest first, to find a run id
sflow status <run-id>                # JSON; a waiting prompt appears on its step
sflow answer <run-id> <step-id> <prompt-id> <n>
sflow mark <run-id> <step-id> done|failed --summary "…" --source "…"  # record a person's answer
sflow add <run-id> <steps.json>       # more steps for a run that is still going
sflow drop <run-id> <step-id>... [--reason "…"]  # take out steps that never started
sflow first <run-id> <step-id>...     # start these before the other waiting steps
sflow review <run-id> [--json]
sflow result <run-id> <step-id>
sflow logs <run-id> <step-id>
sflow view <run-id> <step-id>         # its live session, status line and result, in this terminal
sflow attach <run-id> <step-id>
sflow stats <run-id>
```

Any `<run-id>` may be an unambiguous prefix (`sflow status 8f75`); several matches are listed, never guessed between.

A real change from start to finish, with worktree review and recovery: [docs/dev-workflow.md](docs/dev-workflow.md).

A hand-written workflow looks like this:

```json
{
  "version": 1,
  "name": "review-change",
  "concurrency": 2,
  "steps": [
    {
      "id": "plan",
      "agent": "claude",
      "model": "sonnet",
      "cwd": ".",
      "prompt": "Inspect the code and propose a small change with acceptance criteria."
    },
    {
      "id": "implement",
      "agent": "codex",
      "cwd": ".",
      "policy": "workspace-write",
      "worktree": true,
      "dependsOn": ["plan"],
      "prompt": "Implement the plan in your isolated workspace. Run relevant checks. Report the workspace path, changed files and check results; leave the diff for review."
    },
    {
      "id": "review",
      "agent": "claude",
      "cwd": ".",
      "dependsOn": ["implement"],
      "prompt": "Inspect the implementation workspace and actual diff referenced by the dependency report. Verify the acceptance criteria. Report findings; do not merge or edit."
    }
  ]
}
```

`model` is optional: omit it to use that CLI's configured default, or name a model your account supports. Relative `cwd` paths resolve from the workflow file. `dependsOn` creates a DAG; independent ready steps run concurrently. Default policy is `read-only`; writing defaults to `worktree: true` (or opts into `inPlace: true`, described below) and a Git repository with an existing commit, or `"workspace": "<step>"` to keep working in an earlier write step's worktree (that step must be one of its dependencies; two steps writing in one worktree must be ordered). `"when": {"<dependency>": {"details.verdict": "needs-fix"}}` runs a step only if that dependency's result has those values, otherwise it is `skipped` (which counts as finished for later steps); a result that lacks the field stops the step instead of guessing. `"expect": {"details.verdict": "pass"}` turns a `done` report without those values into `blocked`. Workers set such fields with `report done '<summary>' --detail verdict=pass`. Default execution timeout is 1800 seconds, readiness timeout 90 seconds (`timeoutSeconds` / `readyTimeoutSeconds`).

The synthetic [examples/smoke.json](examples/smoke.json) exercises Claude planning, Claude/Codex parallel workers, and a Codex join without modifying project files. [examples/mixed.json](examples/mixed.json) runs the same graph on four agents: Pi plans, agy and Claude work in parallel, Codex joins.

### Agents

`agent` is `claude`, `codex`, `pi` or `agy`. Each runs as its own native TUI; what differs is how a step is confined and how its report is attributed:

| agent | read-only step | approvals | who may report |
|---|---|---|---|
| `claude` | file-edit tools disabled; only this step's wrappers (or its declared reuse chain) are pre-approved | native Claude prompts | the Claude session (`claude-…`) |
| `codex` | project outside the sandbox write roots | `on-request` | the full Codex thread (`codex-<thread id>`) |
| `pi` | `edit` and `write` tools removed; **bash stays available** (Pi has no per-tool approvals) | none | the Pi session (`pi-<session id>`), which needs the OCS Pi extension (`ocs doctor --fix`) |
| `agy` | instruction plus agy's approvals | agy asks before each command; answer with `sflow attach` | bound to the step (`agy-<run>-<step>`): agy has no per-session identity in OCS, so its report rests on the step's capability alone |

Claude asks before most shell commands. To start every Claude session sflow opens on this machine with `--dangerously-skip-permissions` instead, set it in your own environment (off by default; steps on other hosts follow that host's environment):

```sh
export SFLOW_CLAUDE_SKIP_PERMISSIONS=1
```

Those sessions then run any command without asking, in read-only steps too. Read-only is then an instruction, not a limit: a shell command can still change files. Use it only with workflows and repositories you trust. `sflow run` prints a line when it is on.

Session Flow starts agy as an interactive TUI it owns. This is separate from OCS's optional `ocs agy start` receiver, which serves `ocs dm agy` with headless runs; the two do not share conversations. Hermes is not supported as a worker.

## Less traffic and repeated context

Workers report acceptance and one terminal result through machine-readable OCS
events with no wake. They do not chat acknowledgements or routine progress back
and forth. The driver advances dependencies; models do not negotiate scheduling.

Read-only steps share one protocol working directory and tool set within a run;
approved protocol commands and capabilities remain scoped to each step.
Optional `prefixWarmupMs` (0 by default, at most 5000) lets matching agent/model
groups wait for the first worker to accept or for that timeout before launching
a sibling. Enable it only after measuring whether it helps your workload.
This makes prefix reuse possible;
cache hits still depend on the native CLI and provider. Different models are not
grouped, and write steps use isolated worktrees by default. Shared Claude workers must be
addressed by exact session IDs if you message them, since their workspace alias
is ambiguous.

New runs store complete results in immutable, content-addressed private files. OCS and run snapshots
carry status, summary and SHA-256 references. The driver checks the file/hash
before accepting completion. Small dependency results stay inline; larger ones
use references, and wide fan-in uses one manifest. A reviewer must inspect full
results and artifacts before reaching a conclusion. `status` prints summaries;
`result` reads one complete verified report on demand. Driver-generated command receipts can
retain large artifact indexes (up to 64 MiB) in those files; agent report limits stay unchanged.
When a large command result starts with its exact workflow argv, the dependency reference summary shows the recorded host/exit outcome first and adds the workflow argv hash. The complete original receipt remains in its verified result file; small results and unrecognized legacy summaries keep their existing form.
Receipt reads verify hash and byte count. If saving a command receipt fails, the exited job
remains recoverable with `resume`, without repeating its command. `when` / `expect` paths
address object fields; array indexes and array `length` are not traversed.

`stats` reports message counts and bytes forwarded as task/dependency context.
These are local traffic measurements, not billed tokens or proof of cache hits.
Run records now use version 2; version 1 runs remain readable and keep inline
report semantics when a worker helper is upgraded. Old CLIs refuse version 2
records instead of misreading referenced results.

## Trust, approvals, and recovery

New native sessions can prompt for directory trust, login, or tool approval. sflow never answers one itself. You answer in the `sflow run` terminal by typing the option number, or the agent driving the run asks you in its conversation and passes your choice with `sflow answer <run-id> <step-id> <prompt-id> <n>` (the prompt id comes from `sflow status`); either way the answer is sent only if the screen still shows the exact prompt you saw. `sflow attach` still works. While a prompt is on screen the readiness timeout waits (up to the step timeout) and restarts once it is answered; if the driver already stopped, `sflow resume` gives a still-open worker a fresh readiness window. When a worker does not accept in time, the error quotes what its screen shows (a backend or sign-in error, for example) or says the cause is unknown; it only mentions a prompt when one is on screen.

Read-only Claude steps start in one empty folder sflow owns, `~/.local/state/session-flow/workspaces/claude`, so Claude asks to trust it once per machine instead of once per run. That trust covers only this folder, which holds no project code; run files are passed by absolute path. Write steps start in a new worktree, so Claude or Codex asks about that folder (Codex applies the trust to the repository root). Each worker gets a private `TMPDIR` it may write, so tests that create temp files run without an approval; a tool writing its own cache outside the run (such as `bun install`) still asks once. Standard approvals remain enabled; this version does not promise unattended execution. For Claude, read-only forbids file-edit tools but shell actions still use native permission gates. Pi read-only steps cannot edit or write files through Pi's tools but can still run shell commands. agy asks before every command; approve its wrapper with "always allow in this conversation" to avoid a second prompt for the report. Codex review workers can write protocol/results and OCS messages, while the reviewed repository stays outside their sandbox write roots.

Ctrl-C stops the driver and leaves workers available. Keep the printed run ID:

```sh
sflow resume <run-id>
sflow stop <run-id>
```

Resume reconciles OCS reports before progressing. An uncertain send or worker creation is never retried automatically. A readiness timeout can leave a worker waiting for human intervention; handle the prompt, then resume. Nothing is retried by itself.

When one step fails, fix the cause and run only that step again:

```sh
sflow retry <run-id> <step-id> --note "what changed"
```

Finished steps are kept, the steps after it go on, and the old attempt stays on disk with its log and edits (`sflow review` lists it; `sflow logs` and `sflow result` take `--attempt n`). A step that writes in a worktree starts over in a new copy of the files as they were before it first began, without commits you made in the project since; `--from last` copies the failed attempt's edits instead. With `--in-place` your checkout is never reset, so `--from last` is required. Ignored files such as `node_modules` are not copied.

sflow refuses when it cannot tell that the old attempt is over, and says what to look at first. `--stop-worker` ends a session that never reported. `--inspected "what you saw"` is for a step whose outcome is unknown, and works only once sflow finds its session gone; the old attempt may already have pushed or sent something, and running it again may repeat that. After three attempts it stops for you to decide; `--beyond-limit` allows one more. Agent steps on other machines cannot be retried yet; start a new run for those.

A run with a retried step can only be read by sflow 0.10.0 or later; older versions report `invalid run record` and leave it unchanged.

Only explicit `done` reports advance dependencies. A report is an agent's claim, so review its actual diff and checks. Finished sessions are archived and closed once no declared later round needs them; `logs` reads the retained archive. Worktrees stay on disk for inspection and manual commit/merge. The runner does not automatically commit or merge them.

Run records live at `~/.local/state/session-flow/runs/<id>` (`SFLOW_HOME` overrides this); OCS messages use one `sflow-<id>` channel per run. These records may contain private task text. Keep them out of git. All workers share your OS account; the protocol does not defend against malicious same-user processes.

## Steps for people and approvals

A workflow can wait for a person. Neither kind of step starts an agent, takes a slot or times out.

```json
{ "id": "rotate-key", "agent": "person", "owner": "Ann Example", "cwd": ".", "prompt": "Rotate the staging key and say when it is live." },
{ "id": "approve", "agent": "approval", "cwd": ".", "dependsOn": ["implement"], "prompt": "Publish this change to customers?" }
```

An **approval** opens its own tab (in Rex or tmux). The page shows the question, the results so far, the changed files and what runs next. Type the 4-digit number on the page and press Enter to approve, or `n` and an optional reason to reject; `d` shows the full changes. A run you started in a terminal asks there too. If what it shows changes while it is open, the page redraws itself with a new number and says so; anything typed but not entered is cleared. Without tabs, open it with `sflow view <run-id> <step-id>`. The approval covers exactly what was shown: if the files change before the next step starts, sflow asks again. Rejecting stops the steps after it; `sflow retry <run-id> <step-id> --note "…"` asks once more. One approval covers one execution: if the step after it had started, failed and is retried, sflow asks again and shows why it failed. A step that never got to start does not ask again.

Approvals are taken only in a terminal, and sflow refuses inside a worker or an agent's shell. This stops mistakes and shortcuts, **not a deliberate bypass**: agents run under your own account, so a session set on it could type into a terminal of its own or edit the run record. Protect what cannot be undone with something agents do not hold, such as your release platform's own approval.

A **person** step is recorded when the answer is in: `sflow mark <run-id> <step-id> done|failed --summary "…"`. An agent recording it for them must add `--source "where they said so"`, and the record shows that it did.

Approvals exist only where a workflow file has them; no preset or template adds one. Runs with these steps need sflow 0.11.0 or later to read.

## Give a step to a session that is already open

```json
{ "id": "check-logs", "agent": "claude", "session": "claude-1a2b3c4d", "cwd": "/path/it/works/in", "prompt": "Find out when the errors began and report the time." }
```

`session` is the OCS id of a running Claude, Codex or Pi session on this machine (`ocs who` lists them), and `agent` is its kind. When the step's turn comes, sflow checks that the session is there and works in `cwd` or below it, sends it the assignment once and waits for its report. If the session is missing or works elsewhere, the step stops there; sflow never opens another one in its place.

- The session keeps its own directory, model and permissions. sflow does not confine it, make a worktree for it, answer its prompts or close it. `sflow stop` does not interrupt what it is doing either.
- It takes no `concurrency` slot, and gets one step at a time from a run.
- A busy session may finish its own work first. Default `timeoutSeconds` here is 14400 (4 hours), both for taking the step and, counted again, for doing it.
- A message that did not wake it, or whose fate is unknown, is not sent again. The step stops, and goes on by itself if the session reports after all.
- `sflow retry` can give a failed step to the same session again.
- A step behind an approval is not sent before you approve. The approval page names the session, but does not list or watch the files of a session that worked earlier.

Look at such a session with `ocs peek <id>`. A run with these steps can only be read by sflow 0.13.0 or later; older versions report `invalid run record` and leave it unchanged.

## Change the steps of a run under way

```sh
sflow add <run-id> more.json                      # {"steps": [ … ]}, written as in a workflow file
sflow drop <run-id> docs announce --reason "not this week"
sflow first <run-id> hotfix                       # next free slot goes to this one
```

Steps already in the run keep their definition, their dependencies and their results. A new step may depend on any of them, finished or not, and on other new ones. If it works in the directory of an earlier write step, it must come after every step that already uses that directory.

`drop` takes only steps that never started. If others depend on them, name those in the same command. The name of a dropped step cannot be used again in that run.

`first` changes only which waiting steps get a free slot first, in the order you name them. What a named step still depends on moves forward with it. Running steps are not interrupted, dependencies and approvals hold as before, and an open approval is not asked again. To change what a step depends on, drop it and add it under a new name.

Each takes effect whole or not at all. The driver picks the change up at its next look, and the command waits for that. If the driver does not take it within a minute, the command takes the request back and nothing changes. When nothing drives the run, the change is recorded at once; `sflow resume <run-id>` goes on with it. Workers cannot use these commands.

With approvals in the run:

- A new step after an approval that is still open shows on its page. If the page was already up, you are asked again with the new content.
- After an approval that was already decided, a new step needs another approval before it, which can be in the same file.
- A new step that runs a command or changes files with no approval before it does run. `add`, `status`, `board` and the pages of open approvals say that no approval covers it. A copy of a command that waits for an approval is refused.

Put whatever cannot be undone behind an approval. sflow cannot tell from a step whether it matters.

A changed run needs sflow 0.12.0 or later to read. A step sent to `"host": "any"` may also use a machine that a later step brought in.

## Other machines

Steps can run on other computers you reach with ssh. Each one needs sflow
installed and non-interactive ssh from the driving machine (`ssh -o BatchMode=yes
<target> true` must work); how the network gets there (LAN, VPN, Tailscale, a
jump host in `~/.ssh/config`) is up to you.

```sh
sflow hosts add box --ssh leo@192.168.0.190 --site office
sflow hosts add mini --ssh macmini --site home --slots 1
sflow hosts install box               # runs the release installer there (--from <binary> copies one)
sflow hosts check                     # sflow version, tools, load, free disk, slots in use
```

Then give a step `"host": "box"`, a list of names, or `"any"`. Builds and tests
are command steps: sflow runs the argv itself and records exit code, log and
artifacts, no agent involved.

```json
{ "id": "test", "agent": "command", "host": "any", "cwd": ".", "dependsOn": ["implement"],
  "workspace": "implement", "command": ["bun", "test"], "artifacts": ["coverage/summary.txt"] }
```

- `cwd` is a path on this machine, inside a Git checkout with at least one
  commit; the host never needs that path. `validate`, `doctor` and `run` reject a
  host or command step whose `cwd` is a plain directory, unless the command explicitly uses `input: "none"`.
- For environment checks without a repository, set `"input": "none"` on a command
  step, for example `{ "id": "env", "agent": "command", "input": "none", "cwd": ".", "host": "box", "command": ["uname", "-a"] }`.
  `cwd` remains an existing local directory for run discovery; execution uses a new
  empty directory on the target machine, removed after exit. Omit `host` for local
  execution. No files are copied, `workspace` and `artifacts` are unavailable,
  and the receipt records `input: "none"` with null commit/tree/HEAD plus the argv,
  machine, exit and log evidence. This directory does not sandbox the command.
  These runs use record version 5. Protocol-3 hosts keep existing snapshot support; `input: none` requires the new capability, checked before dispatch.
- `doctor workflow.json` locates command executables locally or on their target
  hosts without executing them, and does not ask for a “command CLI” or AI login.
  Commands using a dependency workspace or a relative remote snapshot path are
  marked as deferred until that workspace/snapshot exists.
- The host gets a frozen copy of the files: tracked and untracked, non-ignored
  ones, including uncommitted edits. Ignored files are not sent;
  submodules and Git LFS are not supported. Your repository's HEAD, index and object store
  are never written; sflow never pushes to `origin`.
- A host is used only while its load per core is under `--max-load` (default
  0.8) and its free disk over `--min-free-gb` (default 5). `--slots` (default 2)
  caps concurrent steps there, shared by everyone driving that host.
- A step with a host never falls back to this machine. If the host stops
  answering after the job started, the step becomes `uncertain`; it is never
  started again or moved elsewhere.
- While every host is busy or full, the step waits (`waiting for a host: …`) and
  the run keeps going; it is tried again until its `timeoutSeconds` (default 1800)
  has passed since the first refusal, and then it is blocked with the reasons.
- Agent steps can have a host too. The native session runs there (its CLI must be
  installed and signed in on that machine, plus tmux and ocs); `status`, `logs`,
  `answer` and `attach` work the same. A write step's changes come back as
  uncommitted edits in a local worktree, exactly like a local write step.
  `inPlace` steps stay local; `workspace` and `reuseSession` chains stay on one host.
- The hosts a workflow names are copied into the run when it starts, so editing
  `hosts.json` does not change a running or resumed run.
- Workflow `concurrency` caps agent sessions and running command steps together.
- A write step on a host works in a fixed directory per project and slot, so codex
  or claude asks to trust it once per slot (two by default), not once per run.
  Each new step starts it fresh from HEAD; changes another run left there are
  saved as a `.leftover-….patch` beside it first.
- One-line test gates: `sflow init implement-review-fix --task "…" --write --test "bun test"
  --host implement=box --host review=mini --host test=mini` runs the tests after
  the implementation and after every fix round, and each review reads them. A
  failing test is passed to the review (`allowFailure`), which asks for a fix.
- Templates can carry `host` and command steps too; `sflow start --host <step>=<host>[,<host>…]` overrides one step's host for a run.
- `sflow hosts gc [--days 7]` deletes finished command jobs on the hosts.

To align versions, inspect with `sflow upgrade --hosts --check`, then apply with
`sflow upgrade --hosts`. It verifies the local upgrade before updating configured
hosts to that exact release. `sflow hosts upgrade box mini --check` / `sflow hosts
upgrade box mini` selects hosts and matches the currently installed driver, without
upgrading the driver. Runs and team sessions that are still alive are left for you to
finish or stop; no worker is stopped by the updater. A partial failure lists each
host and returns nonzero; recheck before explicitly resuming. Don't dispatch new
work concurrently with alignment. Installs verify checksums and atomically replace
the binary. Existing protocol-3 snapshot workflows remain compatible with older
hosts; only new capabilities require an upgrade. On versions before this command
exists, run `sflow upgrade` once first to obtain it.


GUI work, screenshots, signing with your keychain, or anything using this
machine's screen or browser profiles must not get a host. A host step also cannot
reach that host's desktop: it is a terminal session over SSH, and screen
recording or GUI access there is not granted to it.

## Teams: role sessions you talk to

A workflow fixes the steps in advance. A team does not: start sessions with roles, then
hand out work by message and step into any of them yourself. The lead is you, or any agent
session (a Claude Code session you are already talking to works well).

```sh
sflow team spawn reviewer --agent codex --instructions "Review changes for races and missing tests."
sflow team spawn tester --agent claude --write --instructions-file roles/tester.md
sflow team ls                          # members, status, and how to reach each one
sflow team send reviewer "Review the diff in src/parser.ts"
sflow team logs reviewer               # or: sflow team attach reviewer
sflow team stop --all; sflow team gc --apply
```

- `spawn` waits until the member reports ready and prints its OCS id; that report, signed
  with a token only its own wrapper has, is the only thing that marks it ready. A trust or login
  question on its screen is printed with `team attach` as the way to answer it; nothing answers
  it for you or restarts the member.
- `team send` pastes the message into the member's session with a `Reply: ocs dm <you> "…"`
  line, so the member answers whoever sent it (from a plain terminal it answers in its own
  session). It works for every agent. `ocs dm <OCS id>` also reaches Claude and Pi members
  directly; it does **not** wake a Codex CLI session, so use `team send` for Codex.
- Members are read-only unless `--write`, which lets them edit `cwd` in place (a Git checkout;
  no worktree, changes stay uncommitted). The team defaults to `default`; `--team <name>` keeps
  several apart.
- There is no completion guarantee: whether something is done is the lead's call. A member
  whose session disappears without `team stop` is shown as `uncertain` and never restarted.
  Nothing expires on its own; `team gc` lists closed members and removes them with `--apply`.
- Teams run on this machine only (no `host` yet), with claude, codex or pi. They are not counted
  against a run's `concurrency`. Long-lived sessions use memory: stop the ones you are done with.

## Development

```sh
bun test
bun run check
bun run build
```

[DESIGN.md](DESIGN.md) describes ownership, failure semantics, protocol, and MVP limits. Runtime adapters are replaceable; this release implements tmux with Claude, Codex, Pi and agy TUIs.

## Write in the project and retain a worker

Both options are opt-in. For implementation, review and repair in your checkout:

```sh
sflow init implement-review-fix --task "fix the bug" --cwd /path/to/project \
  --write --in-place --reuse-sessions --rounds 2
```

`--in-place` requires `--write` and names the Git checkout root to modify in the
printed plan. It never resets/stashes/cleans the checkout. The generated write
step uses `inPlace: true` instead of `worktree: true`; `workspace` repair steps
inherit it. All readers and writers on that checkout must be dependency ordered.
`sflow start --template dev --write --in-place --task "…"` also supports direct
writes. A template containing inPlace still needs both flags on every start.
A saved JSON workflow explicitly containing inPlace authorizes `sflow run`.

`sflow review` shows a delta between private before/after snapshots, excluding
pre-existing staged, unstaged and non-ignored untracked edits. It provides a
patch path and the snapshots; worker assignments include `workspaceObservation`
so reviewers can inspect the same baseline. Changed HEAD/index, changes during
read-only review, or changes between steps block progression. Ignored files are
excluded; submodules are rejected. Concurrent outside writes during a write
step cannot be distinguished from worker writes, and every summary says so.

`--reuse-sessions` on this init preset retains the implementer's native TUI for
fix rounds. Hand-written workflows and templates use `reuseSession: "<ancestor>"`.
The ancestor must have reported done; agent/model/policy/workspace must match,
and rounds must be ordered. Claude, Codex and Pi support this; agy has no native
session identity and is rejected. Each round keeps a distinct token and result.
An uncertain continuation is never resent, even if its TUI is still alive.
Retained sessions occupy concurrency slots: use at least 2 for an implementer
waiting on a separate reviewer. `status` records active/retained/closed lifecycle
separately from step completion. Cancellation and final completion close owned
sessions and retain artifacts.

Use `sflow answer --all <prompt-id> <n>` to preview matching local prompts. Inspect every directory, question and option, then run the printed confirmation in your own terminal. A changed preview requires another look. This never answers future prompts. On macOS, a Codex startup timeout may point to a Keychain window. Check the desktop before resuming.


### Optional Codex startup check

Only when requested, `sflow doctor --launch codex` sends a short model request using your Codex configuration. This may incur charges and start configured MCP servers or show a Keychain dialog. It runs in a temporary directory with a read-only sandbox and ephemeral session. The check waits up to 60 seconds for the expected reply and discards the output. A timeout alone cannot identify which service blocked startup. Ordinary `sflow doctor` makes no model request.


### Dismiss completed views

Automatic views exit on success or cancellation. With `SFLOW_VIEW_CLOSE=never`, successful views wait for Enter. Run `sflow close-views` to dismiss those waiting views together. This command works with viewers started on 0.13.3 or later, including approval pages. It leaves manual views, failed steps, active sessions and unanswered questions alone. Older windows cannot be identified safely from a saved process ID. Terminal settings control whether a tab closes when its viewer exits.

### Codex startup on macOS

When a local Codex worker shows an empty `›` input and SecurityAgent is running for the current user, progress, board and view ask you to check for a Keychain dialog. Verify its source. Another application could own it. The readiness window restarts when the signal clears. The overall step deadline still applies. Session Flow sends no keys or duplicate tasks.

To leave out specific MCP servers when launching Codex locally, run `SFLOW_CODEX_DISABLE_MCP=docs,tracker sflow run plan.json`. Use comma-separated server names containing ASCII letters, digits, underscores or hyphens. The setting applies to newly launched Codex processes and the optional `sflow doctor --launch codex` check when run with the same variable. It does not edit Codex configuration, change existing sessions or forward local preferences over SSH.
