# Session Flow 0.1

Session Flow creates independent coding-agent sessions and advances a workflow when their explicit reports arrive. OCS remains the communication layer. Neither project imports the other's source.

## Components

- `config.ts`: versioned JSON DAG; agent and model are independent fields. Unsupported agents fail validation. Model availability belongs to the native CLI/account.
- `runtime.ts`: first `SessionRuntime` adapter, using one private tmux socket per run. Agents remain interactive TUIs, not API calls. No Herdr/orcr dependency.
- `ocs.ts`: public `ocs send` and `ocs read --peek --since 0 --json`. Known channel names and structured message bodies avoid parsing human-readable send output. OCS send/dm JSON is useful but not required by this MVP.
- `engine.ts`: one durable driver, dependency and concurrency scheduling, explicit worker-result reconciliation.
- `worker.ts`: protocol wrapper for fetching an assignment and reporting acceptance/completion. Native OCS session identity and a per-step capability prevent accidental cross-step attribution.
- `view.ts` (`sflow view`) and `tabs.ts`: watching a step. The agent always stays in the run's private tmux; a tab only attaches to it, so closing the tab, quitting Rex or losing the terminal never touches the step. `tabs.ts` runs beside the driver and opens one background tab per native session (a reuse chain shares it) in Rex or the user's tmux; its first failure prints one line and stops it, and nothing it does feeds back into step state. `view.ts` reads the run record and `driver.lock` once a second and the screen at the pace described under Lifecycle, so the status line stays true when the driver is gone. Opened tabs are listed in `views.json`, outside the run record, whose format and version are unchanged. It sets tmux options only on the private server, and renames only a tmux window sflow opened whose name is still its own; it never renames a Rex session. Worker text shown there loses control characters and tmux `#` expansions.
- `preflight.ts`: before a run is created, checks tmux, OCS and every agent CLI the workflow names (found on `PATH` and answering its version command) and reports all failures together with install hints. Nothing is created when any check fails.

## Lifecycle

`pending → dispatching → launching → starting → running → done/failed/blocked`, or `pending → skipped` when a step's `when` does not hold.

Review → fix → review is unrolled into distinct steps (`review-1`, `fix-1`, `review-2`, …) gated by `when`, not a loop in the engine. Each round keeps its own token, proof and actor, so a late report from one round can never advance another, and the one-attempt, never-resend rules stay as they are. A skipped step counts as finished for its dependents and is shown to them as `{status: "skipped"}`. A `when` field the dependency did not report blocks the step rather than deciding either way; `expect` turns a `done` without the required values (the last review still saying `needs-fix`) into `blocked`, handing the decision to a person. `workspace: <step>` reuses an ancestor write step's worktree; validation requires every two writers of one worktree to be ordered by dependencies, which is the one-writer-at-a-time guarantee (no lock needed). The default remains a fresh session in an isolated worktree. The opt-in modes below also keep every round as a distinct step.

The driver persists dispatch intent before sending an assignment. After a crash it looks for exactly one matching task in OCS; it never blindly resends. Launch intent is durable before tmux creation. An existing session on this run's private socket is adopted; an absent session after uncertain creation is retained as `uncertain`, never recreated automatically.

Workers fetch their task from OCS using `sflow task`. Returning the task requires explicit acceptance to be stored first. They report a terminal result with `sflow report`. Idle, CLI exit code, process exit, and message delivery are not completion evidence. A successful report is the worker's claim; downstream review and the human/main agent remain responsible for artifact verification.

Looking costs processes (one `ocs read`, one tmux capture per open step), so `pace.ts`
decides when to look. The driver looks every second while something is happening and
every 5 seconds once 30 seconds pass without a change. A step that is starting and a prompt
waiting for the user keep it at one second. A worker on this machine touches
`.protocol/wake` after it sends an event, and `sflow answer` does the same; the waiting
driver checks that file and `cancel.request` five times a second without starting a
process. The file is a hint to look now, never evidence: the driver reads OCS as before, and
a missed hint costs at most one slow interval. Driver, progress and tabs share one capture
per step and second (`HostRouter.alive`, `waitingOnPrompt`). Creating, stopping or giving
up on a session always asks tmux afresh. Reports from other hosts and new prompts on a
running worker are found at the next look. `scripts/poll-benchmark.ts` counts the processes.

Coordination is quiet: one assignment, one acceptance and one terminal result per
step, all without waking another model. Complete results are immutable files;
signed result references are verified before completion. The driver stores the
reference instead of copying the report into every snapshot. Status queries show
summaries, and full results are explicit reads. New run record version 2 prevents
old drivers from interpreting file references as complete inline reports; legacy
version 1 runs keep their wire semantics when the helper is upgraded.

Read-only workers share `.protocol` as their native cwd and the same tool set;
per-step approved wrappers, tokens and result paths remain distinct. No shared
dispatcher lets a model select another step. A native session that accepted one
step cannot claim an unrelated step; declared reuse chains may accept a later round after explicit completion. Identical agent/model groups may opt into a bounded
prefix warmup hold with `prefixWarmupMs` (default 0, maximum 5000). This
does not prove a cache hit, and tool/account/model differences may prevent reuse.
Write workers stay isolated. Dependency context is inline only up to 1 KiB per
result and 4 KiB aggregate; larger fan-in is a SHA-256 manifest. The full evidence
remains available for verification. Byte/message metrics are not token billing.

There is no automatic retry, model fallback, or reassignment. The engine gives a step one attempt; a further one exists only when someone asks for it with `sflow retry` (see Retrying one step).

Dependency outputs are data, not instructions. Small results are inline; large results are referenced by private local file and SHA-256. No automatic cherry-pick, merge, or push. Write steps default to isolated worktrees (inPlace is explicit opt-in) and retain their diffs for the main agent to review and commit. Review steps receive artifact paths from preceding workers.

## Retrying one step

`sflow retry <run> <step>` (`retry.ts`) runs one ended step again and drives the run on.
Finished steps keep their results; steps that were blocked by this one return to pending.
The engine never calls it and a worker is refused.

Who qualifies. The old attempt must have a known end: `failed`, or `blocked` by a report or
an unmet `expect`. sflow then closes the session and checks that it is gone. A step blocked
without a report (a timeout) may still be working, so an open session refuses until
`--stop-worker`. `uncertain` always refuses first and names the commands to look with;
`--inspected "<what was seen>"` admits it only when sflow itself finds the session gone, and
the words are recorded. A failed check counts as "still open", and so does a missing socket
file while the process list still shows a server for it. A command whose outcome is unknown
is not admitted, nor is an agent step on another host (the remote protocol has no retry yet).
Three started attempts are the limit; `--beyond-limit` admits one more each time, and the
refusal lists every attempt's reason for the user to decide on.

Identity. An attempt has its own token, session name, wrapper file name, TMPDIR and command
job id, and `sflow.task` carries its number. An old report fails the new token's proof; the
actor of an earlier attempt cannot accept a later one (agy, whose actor is fixed, rests on
the token and wrapper). A continuation round (`reuseSession`) is retried in a fresh session,
recorded as `lead`; later rounds of the chain continue that one.

Files. The old attempt moves to `<step>.<n>/` with its terminal log, observation snapshots and
worktree (`git worktree move`, branch renamed `sflow/<run>/<step>.<n>`). The new worktree
takes the old path, because earlier results and prompts name it. It holds the files the step
first started from: the base commit for a step with its own worktree; for a step in an
ancestor's worktree, a snapshot taken just before it started, since that work is uncommitted.
Snapshots are commits in the run's `objects/`, never in the project; they include untracked
files and leave out ignored ones. A snapshot that fails is noted in `startError` and only
limits a later retry to `--from last`, which copies the previous attempt's files instead.
Runs from before 0.10.0 have no snapshots: a step's own worktree restarts from its branch's
first reflog entry, a shared one needs `--from last`. An in-place checkout is never reset, so
it always needs `--from last` and starts observing from the checkout as it is.

Crashes. The driver lock is taken before the record is loaded, so of two retries one is
refused. The intent (`retry` on the step) is saved before the first file moves; every move
checks what is already there, and one last write gives the step its new token and makes it
runnable. The next `retry` or `resume` completes an interrupted one; until then nothing can
start, so there is never a second session.

A run becomes record version 6 when a step is first retried; other runs keep their version.
sflow 0.9 and older report "invalid run record" for it and change nothing. Version 1 runs
stay readable but cannot be retried.

## Board

`sflow board` (`board.ts`) sorts every step of the open runs into working, waiting (and for
whom: the user's answer to a prompt or approval, a person, earlier steps, a busy host, a free slot), stuck or done.
A step blocked only because an earlier one did not finish counts as waiting for that one. It
reads the records and looks once at this machine's sessions; it does not read the channel,
contact other hosts or write anything, so a report no driver has processed yet is not shown.
A run is open until it is done or cancelled; one without a driver and without a step starting
or ending for three days is only counted. The text is for people and has no commands in it,
in Chinese or English like the tabs; `--json` adds the `next` command for the driving agent.

## Waking the coordinator

`--wake` stores an OCS id in the record (`wake`; older versions ignore it, so the version stays).
After each look the driver hands the record to `wake.ts`, which lists the situations that hold now:
an approval or person waiting, a prompt on screen for ten seconds, a step that failed, is blocked for
its own reason or uncertain, a step with dependencies that started, the end of the run. Those not in
`<run>/wakes.json` go out as one `ocs dm`: `--as-decision` if any needs one, otherwise
`--as-result`, which lets a busy session finish its turn. The list is written before sending and
replaced on every change, so nothing is sent twice after a crash (it can be lost then; the board has
it), and a situation that ended and came back is told again. A driver that starts waking later takes
steps already started as known. Sending never holds up the run and its failure changes nothing. The
messages quote step text as data and offer no way to answer an approval.

## Steps for people

A `person` or `approval` step (`human.ts`) has no session, worker or timeout. When its
dependencies finish it becomes `waiting`: the run stays `running`, no slot is held, and the
driver keeps looking at the slow pace. It ends only through `<step>/decision.json`, created whole
and only once (a hard link), which the driver reads at its next look. Channel messages never
end it. The run directory, unlike `.protocol`, is outside the workers' sandbox write roots.

For an approval the driver first writes `<step>/approval.json`: the question, the results of its
dependencies, each upstream working directory as a snapshot in the run's own object store with
its list of changes, and the steps that follow. The decision names the SHA-256 of that content.
The driver computes it again when it takes the decision and before each step that directly depends
on the approval starts; if it differs, the step goes back to `waiting` with the new content.
One approval covers one execution. Retrying a step that directly depends on an approval and had
really begun (tmux was asked for its session, or its command job was started) puts the approval
back to `pending` in the same write that makes the new attempt runnable; the new question carries
the earlier failure, so the old decision cannot match it. A step that found no machine or failed
while being prepared has not used the approval. An unknown start counts as begun.
A directory that steps after the approval have begun to write is not compared any more. A
snapshot that cannot be taken blocks the step: nobody can approve what sflow cannot pin down.

An open page looks at the record twice a second and redraws itself, with a new number, when what it
shows has changed or the step has ended. A line that was not entered yet is thrown away then.

An approval is taken on its page (`sflow view`) or in the driver's own terminal, by typing a
number made up for that display. It is in no file or event. Both refuse without a terminal
and in an agent's shell (known by its environment variables); a tab sflow opens for the page
drops those variables, since it is the user's. No command takes a yes as an argument, and
`sflow mark` refuses approvals. All of this runs under the user's account, so it prevents
mistakes and shortcuts, not a session that sets out to forge a decision; the record keeps when,
in which terminal and for which content it was given. `sflow mark` records a person's answer;
from an agent it needs a source, and the result says who recorded it.

Runs with such a step use record version 7. The host protocol is unchanged: these steps never
leave the driving machine. Templates and presets cannot contain them.

## Existing sessions

A step with `session` (`adopt.ts`) is done by a session sflow did not open. It keeps the whole worker
protocol: a committed assignment, a wrapper with its own token, a signed acceptance and one signed
report. Only delivery differs. After the approval check and before the assignment is committed, sflow
looks the id up in `ocs who` and compares the directory; the identity found (`adopted`) is the only
actor whose events count. The prompt goes out as one `ocs dm`. Exit 0 is starting, not acceptance;
"not woken" and "not sent" block the step; anything else, a crash while sending included, is
`uncertain`. None is sent again, and a later signed report still counts.

Such a session is outside the run's tmux: `stop` leaves it alone, no slot is counted, prompts on its
screen are not read, and there is no readiness limit. It is looked up at most every 30 seconds and
counts as gone after two minutes without a sighting, because OCS can miss a busy Codex task. sflow
cannot confine it, so it counts as a step that may change files wherever approvals matter; its
directory is not snapshotted. It may not share a checkout with an `inPlace` step, whose observation
its edits would spoil. A retry gives the same session a new token; without a report, only
`--inspected` admits it once the session had accepted. These runs use record version 9.

## Changing the steps of a run

`sflow add`, `sflow drop` and `sflow first` (`changes.ts`) never write the run record beside a live driver. The
command puts a request into `<run>/.changes/` (outside the workers' sandbox write roots). Whoever
holds the driver lock takes it: the driver at the start of a look, or the command itself when the
lock is free. A request changes hands by a rename, to `.taken` or, when the command gives up, to
`.withdrawn`, so exactly one side gets it. Its id goes into the record in the same write as the
steps; a crash on either side of that write neither loses nor repeats it. A driver does not end the
run while a request is waiting.

The request is checked against the run as it is at that moment, over the whole graph
(`checkSteps`), and refused whole. Existing steps are never edited, so they cannot depend on new
ones and no cycle can form. Only a step without any trace of a start can be dropped, and only
together with its dependents. `changes` in the record lists what was added and keeps dropped steps
whole. Continuing a worktree or session that already works on another machine is not supported, nor is
a session that is already closed. Hosts a new step names are frozen then; those frozen at the start keep their settings.

Approvals. `next` on the page also lists added steps that follow only indirectly. A change that
alters it asks again; `settle` compares too, so a decision about the old page never counts. A step
behind decided approvals only is refused. When files are compared before a step starts, a directory
written by a step added after the decision is compared again, although changes by the approved
steps themselves are not. An added command or write step with no approval before it runs, and is marked
wherever it is shown; the marks on the page are outside the approved content, so they do not ask again.
A command identical to one behind an approval, dropped ones included, is refused. That catches a
copy, not a deliberate detour; the limits described for approvals apply here as well.

Order. `sflow first` writes a list of step ids (`first` in the record) that only decides which ready
step is offered a free slot first; the driver's start loop is its one reader. The workflow itself keeps
its order, so an open approval page and its hash stay the same. sflow 0.12 reads such a run and
ignores the list; its driver refuses the request.

A changed run uses record version 8.

## Permissions and resource ownership

Every worker gets its own `TMPDIR`, `sflow-<run>-<step>` in the system temp
directory (never inside sflow's state, where a project may not be), added to
Codex's writable roots explicitly, so tests that create temp files run without a
sandbox approval; Codex otherwise excludes `/tmp` and the inherited TMPDIR. Tool caches outside the run (for example `~/.bun` during an
install) still ask once.

Review verdicts separate blocking problems from minor ones: `needs-fix` only for
wrong behaviour, a failing or missing check, data loss, a security hole or the
task not met; everything else is reported as `minor:` checks with a `pass`, so
repair rounds stop on what matters.

Read-only Claude workers start in one stable, empty directory owned by sflow (`$SFLOW_HOME/workspaces/claude`) instead of the per-run `.protocol`. The run directory and the step's project are opened to them with `Read(//<dir>/**)` rules in the step's own `--settings` file, not with `--add-dir`: Claude asks about every added directory it has no trust record for, forgets the answer when the session ends, and still asks under `--dangerously-skip-permissions`, so a new run directory stopped every run. The rules permit the same reads, load no skills or settings from those directories, and change no trust record; writing there or running other commands asks as before. Claude records folder trust per directory, so a per-run cwd asked for trust on every run; a stable one asks once per machine, and the user still makes that choice. Other read-only agents keep `.protocol`: Codex's sandbox write roots are scoped to the run there. Write steps start in their new worktree, so the native trust question for that folder remains.

`sflow run` reports progress on stderr from what it observes (step status changes, menus on worker screens, a reminder after two quiet minutes) and never infers completion from a live process; stdout keeps the JSON contract. With a terminal on stdin, a typed option number answers the menu shown, after re-reading the screen and matching the prompt id. At the end, and through `sflow review`, it lists per step what the worker reported (resolved through the hash-checked result file, claims not rerun) and what sflow observed with git in each worktree, without prompts, tokens or transcripts. A readiness timeout records what the worker screen shows when it matches a known error pattern, otherwise "cause unknown"; on `resume`, a step blocked only by readiness whose session is still open returns to starting with a fresh window (same worker, no resend).

No global permission settings are changed, and no bypass flag is used unless the user sets `SFLOW_CLAUDE_SKIP_PERMISSIONS=1` in their environment. That starts local Claude sessions (steps and team members) with `--dangerously-skip-permissions`; it is not a workflow, template or config field, so a repository cannot turn it on, and it is not sent to other hosts. Native trust/login/approval prompts may require a human: `sflow logs` and `sflow attach` expose the owned session. `sflow status` parses a selection menu on a starting worker's visible screen into `prompt` (question, options, and an id hashed from both); `sflow answer` re-reads the screen, refuses when the id no longer matches, and sends only arrow keys and Enter, so the user can confirm in the driving agent's conversation. The runtime never chooses an option itself. While a menu is visible the readiness window stays open and restarts from the last sighting; the step timeout bounds the whole wait. A readiness timeout prints the `resume` command; after intervention, resuming reconciles reports before progressing.

Codex review workers run in a protocol directory with a workspace-write sandbox, with default `/tmp` writable exceptions disabled. The inspected project is outside the write roots; the protocol directory and OCS home are writable for reporting. The workflow rejects overlap with those roots. This is not the native `read-only` sandbox. Claude review workers deny file-edit tools and retain standard shell approvals; their read-only policy is an instruction plus permission gates, not a filesystem security boundary. Pi review workers lose Pi's `edit` and `write` tools, but Pi has no per-tool approvals, so bash remains unrestricted. agy workers keep agy's own approval prompts and receive the protocol, step and OCS directories via `--add-dir`.

Reports are attributed to the native session of the step's agent: `claude-<8 hex>`, `codex-<full thread id>`, `pi-<full session id>` (exported by the OCS Pi extension). The driver accepts an actor only if its shape matches the step's agent. agy has no per-session identity in OCS, so an agy actor is the fixed name `agy-<run id prefix>-<step id>`; its reports rest on the step's capability token alone, and the one-actor-one-step check cannot tell two agy sessions apart.

OCS and native auth/config stay in the user's account. Workers share that OS user. The run directory is private, but same-user processes can read it. Capabilities/proofs prevent accidental misrouting and corrupted reports, not a malicious same-user agent. No security isolation between workers is claimed. Workflow prompts and results must not contain credentials.

Per-step command scoping is enforced by Claude's allow rules. Codex's shell can
execute another step's wrapper as the same user; before its own first acceptance,
the one-actor-one-step check cannot bind it to the intended step. Workers must
follow their own bootstrap. This is a same-user trust boundary, not agent
authentication or protection against hostile project instructions.

The concurrency cap includes live blocked workers. Completed owned sessions are captured to `terminal.txt` before cleanup to release slots; worktrees and results are retained. Cancelling stops only sessions on this run's private socket. A crash during stale-lock recovery leaves a tombstone requiring inspection; fail closed rather than risk two drivers. Restart/OS cleanup may remove the tmux socket; absent workers become uncertain.

## MVP exclusions

No GUI, automatic branch/repair loop, cron, Desktop-hosted worker creation, automatic model routing, or automatic artifact merge. Other machines are reached over SSH (see Hosts below).

## User template expansion

Templates are version-1 workflow-shaped data with role bindings and typed parameters. Only prompts and role instructions have single-pass placeholders. Step paths are relative to the invocation project and cannot escape it, including through symlinks. reviewFix uses the same bounded expansion as presets; planning acceptance is carried to every review. Expansion passes parseWorkflow before preflight.

The start entrypoint alone merges CLI > project > global > template fields and records their sources. It requires per-invocation --write if any expanded step writes. Legacy init/run do not consult these files. Project config/templates live at the Git root (otherwise cwd); global config honors SFLOW_CONFIG_HOME/XDG_CONFIG_HOME. Files are atomically written and default-referenced templates cannot be removed accidentally.

createRun stores optional origin with template hash, parameters and final role values/sources without changing run version. Resume uses the saved workflow, never current preferences. Public views expose template identity only; full parameters remain private. The conversational main agent handles user intent/acceptance; lead/plan roles are explicit steps, not extra schedulers. Native approval/lifecycle/proof semantics are unchanged.

## In-place writes and retained sessions (#11)

`inPlace: true` is an explicit alternative to `worktree: true` on a write step.
It writes the canonical Git checkout named by cwd; it never resets, stashes or
cleans existing edits. init/start require both --write and --in-place and print
that exact directory. A saved workflow's inPlace field is the authorization for
run/resume. workspace chains may inherit this mode. All readers and writers of
an in-place checkout (including nested directories and symlink aliases) must
be ordered by dependencies whenever one is a writer.

Before dispatch, sflow saves a private snapshot of HEAD, the index, tracked and
non-ignored untracked files, including symlink targets and modes. After an
explicit terminal report it saves an end snapshot. Review compares those two
snapshots rather than HEAD, so earlier edits are not attributed to the step.
Snapshots and diffs stay in the private run directory, never in the project.
Ignored files are outside the observation contract. Snapshots are not backups
of all personal data. Changed HEAD/index and changes during read-only steps
block advancement; differences between a previous end and the next start also
block. Simultaneous outside writes during a write step cannot be attributed to
an actor: review always warns about that limitation. This is cooperative access
control within a validated workflow, not a lock on a human or another program.

Runs using either new mode use record version 3; old drivers reject them rather than applying the earlier cleanup/recovery rules. Legacy v1/v2 runs remain supported.

`reuseSession: <ancestor step>` continues one retained native TUI. Chains must
use the same agent, model, policy and effective workspace; agy is excluded
because its public OCS identity is per-step, not per native session. All members
are dependency ordered. A distinct token, wrapper and immutable result remain
per round; only the native actor and tmux session are shared. Claude's launch
allow rules name the wrappers in this declared chain, without global changes.
Acceptance is allowed only after the previous round's explicit done report,
and the bound actor must match. Previous reports cannot complete a later round.

Worker lifecycle (active/retained/closed) is recorded separately from step
status. A done worker is retained while a possible future round needs it; it
stops when no pending chain member remains, or on cancellation/final cleanup.
Retained TUIs count toward the actual-session concurrency cap. If retention
fills all slots before another session can run, the next step blocks with an
instruction to increase concurrency in a new workflow, rather than hanging.

Continuation prepares the new wrapper and bootstrap, persists launch intent,
then sends the bootstrap to the exact owned tmux pane once. A crash in this
window cannot establish delivery from session existence: the round remains
uncertain unless its own signed acceptance arrives. Never resend a continuation
or recreate a missing retained worker automatically. Human input and trust
prompts keep their native approval semantics.

## Hosts: steps on other machines

A step may run on another computer the user can reach with non-interactive SSH
(`ssh -o BatchMode=yes <target>`). SSH reachability is the prerequisite; how the
network gets there (same LAN, VPN, Tailscale, a jump host in `~/.ssh/config`) is
the user's choice. OCS is not the channel: OCS LAN does not replicate channels and
has no remote execution, so sflow talks to each host with `ssh <target> <bin>
remote <op>`, JSON on stdin and stdout. Host key checking, agent forwarding and the
rest of the SSH configuration stay as the user set them.

Templates may carry `host` and command steps (no role); `sflow start --host
<step>=<hosts>` overrides one step's host for a run and is recorded as its source.

Hosts live in `<config home>/hosts.json`: name → `{ssh, bin, slots, maxLoad,
minFreeGB, site, tags}`. A run freezes the entries its steps name at creation
(record version 4); resume uses the frozen copy, never the current file. Every
remote path (its data home, repos, worktrees) comes from the host's own `remote
hello`, never computed locally: home directories and user names differ between
machines. Driver and remote must speak the same `REMOTE_PROTOCOL` number.

`host` on a step names one host, a list of hosts, or `"any"` (every host in the
file). Without it the step runs locally as before. A step with `host` never falls
back to the local machine. Selection probes each candidate (load per core under
`maxLoad`, free disk over `minFreeGB`, protocol match) and then claims a slot on
the remote atomically (`mkdir` of `slots/<n>`, shared by every controller using
that host). A probe or claim refused before anything started is safe to retry on
another host; after a claim the step belongs to that host.

When no candidate can take the step yet (busy, out of slots, a send that failed
before anything started) the step stays `pending` with `waiting for a host: <reasons>`
and records `hostWaitSince`. Such a step can still start, so the run keeps running and
placement is tried again on later ticks. The wait is bounded by the step's own
`timeoutSeconds`, counted from the first refusal; past it the step is `blocked` with the
last reasons. Once a host takes it, `hostWaitSince` and the stale placement error are cleared after a positive start/adoption result; new uncertain or failed outcomes keep their diagnostics. When every candidate is
unusable for good (no such tool, wrong protocol, unreachable), the step is blocked at once,
as before.

### Code on the remote

Each host keeps one private bare repository per project under its data home.
The driver never pushes to `origin`, never commits in the user's repository and
never touches its HEAD or index. Objects created for transfer go to a private
object directory in the run (alternates point at the project's objects).

- Readers (read-only steps and command steps) see the same files as a local
  reader: tracked plus untracked, non-ignored files of the checkout or of the
  worktree they read, frozen into a commit with a temporary index, the same set
  `workspace.ts` snapshots. Submodules are refused; ignored files are not sent;
  Git LFS is not supported.
- Write steps start from HEAD, as a local write step's new worktree does. When a
  remote write step reports, the driver asks the host for a binary patch of the
  remote worktree against that HEAD (untracked files included), verifies its
  hash and applies it to a fresh run-owned local worktree at the same HEAD. The
  result is a worktree with uncommitted changes, exactly what a local write step
  leaves for review. Nothing is merged into the project.
- The remote verifies the commit and tree it received before using them.
- A write step's directory on a host is fixed per project and slot
  (`workspaces/<repo>/<slot>`), because agents record folder trust per path: the
  trust question comes once per slot, not once per run. Reuse switches it to the
  new step's branch at the new commit and removes everything else, ignored files
  included (`git clean -ffdx`), so it starts as a new worktree would. Changes a
  previous run left there are saved first as `<slot>.leftover-<branch>-<time>.patch`
  next to it; the previous `sflow/…` branch is deleted. The same step preparing
  again (a resumed driver) keeps the directory as it is. `cleanup` leaves
  workspaces in place; `gc` removes leftover patches past its cutoff.

`inPlace` steps cannot have a host. `workspace` and `reuseSession` chains stay on
one host. In-place observation snapshots do not apply to remote readers: they read
a frozen copy, so their writes cannot reach the checkout.

### Command steps

`allowFailure: true` on a command step records a non-zero exit as `done`, the exit
code being the result: a test before a review is information, not a stop.
`sflow init … --test "<cmd>"` inserts such a step after the write step and after
every fix round; each review depends on its round's test and is told to treat a
failing exit as blocking. `--host role=hosts` places plan, implement (and its fix
rounds), review and test steps.

`agent: "command"` with `command: [argv]` runs a program instead of an agent:
builds and tests. It reads `cwd` or the worktree of `workspace: <write step>`
(that step must be an ancestor). `artifacts` lists paths inside the checkout to
bring back. The argv, input commit and artifact list are frozen in the run; no
worker can submit a command, and no wrapper accepts free-form shell.

A command step is a job with a durable journal:

1. The driver records `jobId` (run + step) and the chosen host before contacting it.
2. The remote claims a slot, then `jobs/<jobId>` with an exclusive `mkdir`. An
   existing job is reported, never started twice.
3. The remote checks out the frozen commit in a job directory and starts the
   command in its own process group, detached from SSH. It writes `started.json`,
   the log, then `exit.json` (exit code or signal, times, arch), hashes the
   declared artifacts (inside the checkout only; `..` and escaping symlinks are
   refused), copies them out, removes the checkout and releases the slot.
4. The driver polls by `jobId`. Losing SSH after step 2 makes the step
   `uncertain`; it is never re-run, moved to another host or run locally. A job
   whose runner died without `exit.json` is reported as lost.
5. The driver fetches the log and artifacts, verifies every hash and stores the
   receipt as the step's result: host, jobId, input commit and tree, argv hash,
   arch, exit code or signal, times, log and artifact hashes. Exit 0 is `done`,
   anything else `failed`; a hash mismatch or missing artifact is `blocked`.

Command receipts may contain up to 64 MiB of driver-generated evidence metadata,
kept in the same immutable, content-addressed result files. The run and dependency
messages still carry only their bounded references. Agent reports retain their
64 KiB input / 128 KiB formatted-file limits; the larger read limit is selected
only from the frozen command-step kind, never from a result's own claim. Hash,
byte count, step binding and regular-file checks remain in force. A driver older
than this support may reject a large receipt; the remote protocol stays unchanged.

A receipt-storage exception leaves the journal at `exited`, persists a collection
error and stops the driver. `resume` collects the same job again; it never starts
its command again. An already-written immutable receipt is reusable after a crash
before the journal update. Already-downloaded regular artifacts are reused only after
matching the host manifest's size and SHA-256; changed, unreadable or symlink files are
fetched again and verified before receipt completion. Artifact hash or size mismatches
still block success. `when` / `expect` paths traverse object fields only, not array indexes
or `length`. Gate on declared scalar fields (for example `details.exitCode`) and inspect
the full artifact index separately.

The receipt is evidence of what the command printed and returned; downstream
review still decides what it means. A timeout or cancellation kills only the
job's process group; when the host cannot be reached the cancellation is
recorded as unknown, never as done. Without `host`, a command step runs the same
journal on the local machine.

### Commands without a Git input (#19)

A command step may explicitly set `input: "none"`. The default remains `snapshot`:
all existing Git validation, freezing, transfers and artifact semantics stay in place.
With `none`, `cwd` still names an existing local directory for workflow context and
run discovery; it need not be in Git, is never copied, and is not the execution
working directory. On the selected machine the journal runner creates a private,
empty `jobs/<jobId>/work`, runs the frozen argv there and removes it after exit.
`workspace` and `artifacts` are rejected in this mode. Agent steps cannot use it.

The result states `input: "none"`, null commit/tree/HEAD, the actual working
directory, argv hash, host/platform/architecture, timestamps, exit and log hash.
It makes no claim about a code snapshot or the reproducibility of external system
state. An empty cwd is not a sandbox: the command keeps the invoking user's OS
permissions. Slots, process-group cancellation, job-id tombstones and never-resend
recovery apply unchanged. Adoption and collection verify the input mode as well
as the existing command evidence; an uncertain launch is not retried.

Runs containing this mode use record version 5 so older drivers refuse them.
The wire protocol stays at 3: the additive `command-input-none` and `command-check`
capabilities in hello gate the new operations. An older protocol-3 host can still
run snapshot commands and native agents. Missing input-none capability blocks
before job-start with a host-upgrade command; doctor defers executable lookup on
hosts without command-check instead of mistaking it for a missing AI CLI.
Native-agent mirrors contain no input-none command and retain record version 4,
including in a mixed version-5 driver run. The new driver still reads run versions
1 through 4 and snapshot job records without an explicit input mode.

`doctor <workflow>` checks only local native agents for local CLI/login state.
Remote agent tools and protocol are checked on their hosts. Command steps never
request an AI CLI or login: doctor locates their program on the executing machine
without running it. Workspace commands and relative remote snapshot executables
are explicitly deferred until that snapshot/worktree exists.

### Agent steps on a host

The driver stays the only writer of the run record. Before dispatch it sends the
host a mirror: run id, channel, the tokens of that host's steps only, and the
steps with remote paths. The remote's own tmux runtime creates the native
session on a private socket there, so the worker wrapper, `ocs whoami` and the
one-actor-one-step checks work unchanged on that machine. Assignments are sent
to the host's own OCS channel; the driver reads each host's channel separately
and accepts a report for a step only from the host that step runs on (sequence
numbers are per machine). Dependency result files are uploaded and their paths
rewritten; terminal results are fetched into the local result path with their
SHA-256 checked before reconciliation. For a continuation round the driver
updates the mirror's previous-round state first. status, logs, answer, attach,
stop and cancel go through the same remote operations. Remote sessions count
toward the workflow's concurrency and hold a host slot until they are closed.
A step placed on a host that never runs (the run stays blocked) keeps that slot
until `stop` or the run's cleanup; `sflow hosts check` lists slot owners. `sflow hosts gc` also removes mirror runs older than its
cutoff that validate as mirrors, have no live tmux session (probed under the
journal lock, 3 s bound, a timeout keeps the run), no checkout being prepared and
no slot claimed in the last hour; under the lock it only releases slots and moves
the run aside, deleting after. Known limit: the hour is a grace period, not a
lease, so `--days 0` during a placement that takes longer than an hour (a huge
evidence upload) can remove that mirror. Running
command jobs (and uncertain ones) count toward `concurrency` together with sessions.

## Teams: role sessions coordinated by message

A team is a set of long-lived native sessions with roles, started one at a time with
`sflow team spawn`. There is no workflow and no engine: a lead (a person, or any agent
session) hands out work by message and judges whether it is done. **Teams carry no
completion guarantee.** Nothing in `engine.ts` reads or drives a team, and a team never
appears among runs.

Split of responsibility. sflow starts a member, gives it its role, owns its private tmux
session, records what it started and stops it. OCS keeps discovery, identity, messages and
wakes. Nothing is added to OCS.

Records live in `teams/<team>/team.json` with `kind: "sflow-team"` and their own
`schemaVersion`, separate from runs: run tools never see them, and a record written by a
newer sflow is refused rather than reinterpreted. Each team has its own private socket
directory (`$TMPDIR/sf-t-<12 hex>/`, the same ownership checks as a run's) and its own lock,
held only for short record changes, never while waiting for a member.

A member's states are `launching`, `ready`, `closed` and `uncertain`.

- `spawn` writes the member as `launching`, with `launch.attemptedAt`, before tmux is asked to
  start anything. tmux is asked once. If it fails and no session exists, the member is
  `closed` with the error; if whether it exists cannot be determined, it is `uncertain`.
- The first prompt is the role and one instruction: run `<team>/<role>/member ready`. It
  carries no task. Tasks come later by message, so an uncertain start never leads to a task
  being sent twice.
- `ready` runs through the member wrapper (the capability token travels there, because Codex
  filters `*TOKEN*` variables). It checks the token, takes the native identity from
  `ocs whoami`, and sends a ready event signed with the token on the team channel, from that
  identity.
- The driver marks a member `ready` only for such an event: valid proof, sender equal to the
  claimed actor, actor shape matching the member's agent, the member still `launching`, its
  tmux session present, and the actor not already bound to another open member. A later
  report cannot rebind it. Neither `ocs who`, a session in the same directory, nor an idle
  TUI counts.
- Pane evidence is recorded with the ready event. If `$TMUX` names another tmux server, or
  `$TMUX_PANE` belongs to another session or is dead, `ready` refuses. If the check cannot run,
  the member is ready with `pane.verified: false` and the reason. Codex hides `TMUX` and
  `TMUX_PANE` from the commands it runs, so Codex members are always in this case. This
  guards against one session of the user being mistaken for another; it is not
  authentication, and same-user processes can read the token, as for runs.
- A `launching` or `ready` member whose session is gone without `team stop` becomes
  `uncertain`. Nothing restarts it; `spawn` refuses that role until a person stops it.

Messages. Claude members are started with `crossSessionInbound: accept` and Pi members wake
through the OCS Pi extension, so `ocs dm <OCS id>` reaches them. OCS wakes a Codex session only
when it is a task open in the desktop app, not a Codex CLI in tmux, so `sflow team send` is the
path that works for every agent. It writes the message to the team channel first (if that
fails, nothing was delivered), then pastes it into the member's pane once with an Enter. A paste
that fails part-way is reported as uncertain and never retried. The pasted text names the
sender's OCS id and a `Reply: ocs dm <sender> "…"` line; from a plain terminal there is no
sender id and the member answers in its own session.

`team stop` touches only the member's session on the team's socket, after saving its last
2000 lines to `terminal.txt`. There is no idle or age expiry: a quiet member may be working.
`team gc` lists closed members and empty teams, and removes them only with `--apply`.

Team members are not counted against any run's `concurrency`, and there is no machine-wide slot
count on this machine. Teams run on this machine only. Running members on hosts needs slot
accounting and SSH-loss handling there, and is not offered yet. agy is excluded: it has no
per-session identity, so two agy members could not be told apart.

## Coordinated upgrades

`sflow upgrade --hosts --check` plans a local and configured-host upgrade without
installing anything; `--json` provides the same plan as JSON. `sflow upgrade --hosts`
updates and verifies the local binary first, then hands host alignment to that NEW
executable. A failed local install never starts host updates. `sflow hosts upgrade
[name...] [--check] [--json]` targets the current driver's exact version, not latest.

Before replacement, anything local records still have alive blocks the local upgrade:
a driver process, a tmux session (found by its socket, or by the process list when the
socket file is gone), a command job, or a job or agent session on another host, which is
asked read-only. A record's status alone never blocks: an old blocked or cancelled run
with nothing alive is history. What cannot be checked (an unreachable host, an unreadable
record) still blocks, with how to resolve it. No record is changed.
For each host the updater reads hello, the complete run inventory and (on 0.7+)
team members. Occupied slots, unresolved runs, live drivers, open members or
unreadable inventories skip that host. Activity is rechecked before applying.
No update stops a worker, answers a prompt, retries a lost installer receipt or
automatically downgrades/rolls back. Hosts are independent: partial success returns
nonzero and lists current/available/busy/updated/failed/uncertain per host.
This is not a distributed transaction or a scheduling lock; another controller
can start work after the last check. Backwards-compatible protocol 3 and atomic
binary replacement keep existing executables intact; do not concurrently dispatch
new work while aligning hosts.

The installer accepts a validated SFLOW_VERSION, verifies the release SHA-256 and
the staged binary's version, then renames a staged executable on the destination
filesystem. It never truncates the active executable. Remote installers and binaries
are pinned to the same release tag, support the configured absolute or ~/.../sflow
path, and refresh installer-managed skill copies. Afterwards hello must report the
exact target version, expected protocol and new command capability before success.
An SSH failure after installation begins is uncertain, with a readback command and
no automatic retry. A subsequent explicit invocation reconciles an already updated
host before deciding whether it needs installation.
