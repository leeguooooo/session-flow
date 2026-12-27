#!/usr/bin/env bun
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { spawn } from "node:child_process";
import { parseSteps, parseWorkflow } from "./config";
import { planChange, requestChange } from "./changes";
import { createRun, loadRun, lockRun, saveRun } from "./store";
import { OcsTransport } from "./ocs";
import { TmuxRuntime, claudeSkipsPermissions, SKIP_PERMISSIONS_NOTICE } from "./runtime";
import { drive, reconcile } from "./engine";
import { workerTask, workerReport, plainReport } from "./worker";
import { driverLive, listRuns, filterRuns, renderRuns, resolveRunId } from "./runs";
import { checked } from "./process";
import { attemptOf } from "./attempts";
import { ownSession } from "./adopt";
import { describeRetry, finishRetries, retryStep } from "./retry";
import { boardRun, openBoard, renderBoard, type Board } from "./board";
import { decide, inAgent, unapproved, unapprovedNote } from "./human";
import { isHuman } from "./types";
import { runMetrics } from "./metrics";
import { resolveResult } from "./results";
import { preflight, requiredTools } from "./preflight";
import { installSkill } from "./skill";
import { batchAnswer } from "./batch-answer";
import { afterAnswer, parseMenu, menuKeys } from "./prompt";
import { Tabs, resolveView, type ViewKind } from "./tabs";
import { view } from "./view";
import { detectLang } from "./lang";
import { Pace, nudge } from "./pace";
import { Progress, describe, type ProgressMode } from "./progress";
import { reviewRun, renderReview } from "./review";
import { Waker, wakeAddress } from "./wake";
import { requestViewCleanup } from "./close-views";
import { checkCodexLaunch } from "./launch-check";
import { doctor, renderChecks } from "./doctor";
import { buildPreset, PRESETS } from "./presets";
import { maybeNotice, runUpdateCheck, upgrade, UPDATE_CHECK_COMMAND } from "./upgrade";
import { templateCommand, configCommand, startPlan, describePlan, originSummary } from "./template-cli";
import { HostRouter } from "./hostrun";
import { hostsCommand, hostPreflight, freezeHosts } from "./hosts-cli";
import { attach as remoteAttach, serve as remoteServe } from "./remote";
import { teamCommand } from "./team-cli";
import pkg from "../package.json";

const cli = import.meta.path.includes("$bunfs") ? [process.execPath] : [process.execPath, import.meta.path];
const transport = new OcsTransport(), runtime = new HostRouter(new TmuxRuntime(cli), cli);
const args = process.argv.slice(2);
function print(value: unknown) { console.log(JSON.stringify(value, null, 2)); }
function publicRun(run: ReturnType<typeof loadRun>, full = false) {
  return { version: run.version, id: run.id, name: run.workflow.name, status: run.status, channel: run.channel, ...(run.origin ? { origin: originSummary(run.origin) } : {}), ...(run.wake ? { wake: run.wake } : {}),
    ...(run.changes?.length ? { changes: run.changes.map(c => ({ at: new Date(c.at).toISOString(), ...(c.added ? { added: c.added } : {}), ...(c.first ? { first: c.first } : {}), ...(c.dropped ? { dropped: c.dropped.map(d => d.step.id) } : {}), ...(c.reason ? { reason: c.reason } : {}) })) } : {}),
    steps: Object.fromEntries(Object.entries(run.steps).map(([id, { token: _, retry: _r, result, attempts, ...state }]) => [id, {
      ...state, ...(unapproved(run, run.workflow.steps.find(s => s.id === id)!) ? { approval: unapprovedNote(detectLang()) } : {}), ...(attempts?.length ? { attempts: attempts.map(({ result: old, ...a }) => ({ ...a, ...(old ? { result: { status: old.status, summary: String(old.summary ?? "").slice(0, 384),
        readFullResult: `sflow result ${run.id} ${id} --attempt ${a.attempt}` } } : {}) })) } : {}), ...(result ? { result: full ? result : { status: result.status, summary: String(result.summary ?? "").slice(0, 384),
        readFullResult: `sflow result ${run.id} ${id}` } } : {}),
      ...(state.startedAt ? { elapsedMs: Math.max(0, (state.finishedAt ?? Date.now()) - state.startedAt) } : {}),
    }])) };
}
// Removes "--name value" from the argument list and returns the value.
function takeFlag(list: string[], name: string): string | undefined {
  const i = list.indexOf(name);
  if (i < 0) return undefined;
  const value = list[i + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  list.splice(i, 2); return value;
}
// Before a run is created or resumed, so that a wrong address stops there.
async function takeWake(list: string[]): Promise<string | undefined> {
  const value = takeFlag(list, "--wake");
  return value === undefined || value === "none" ? value : wakeAddress(value, transport.binary);
}
function setWake(run: ReturnType<typeof loadRun>, to: string | undefined) {
  if (to === undefined) return;
  if (to === "none") delete run.wake; else run.wake = to;
  saveRun(run);
}
function progressMode(list: string[]): ProgressMode {
  const mode = takeFlag(list, "--progress") ?? "text";
  if (!["text", "json", "none"].includes(mode)) throw new Error("--progress text|json|none");
  return mode as ProgressMode;
}
// stdout keeps the machine-readable JSON (run id first, final state last); progress goes to stderr.
async function driveWatched(run: ReturnType<typeof loadRun>, mode: ProgressMode, viewKind: ViewKind) {
  const pace = new Pace(run);
  const progress = new Progress(run, runtime, mode, undefined, undefined, pace); progress.start();
  const tabs = viewKind === "none" ? undefined : new Tabs(run, viewKind, cli, (r, id) => runtime.alive(r, id), detectLang(), line => { if (mode === "text") console.error(line); });
  tabs?.start();
  const waker = new Waker(run, runtime, transport.binary, line => { if (mode !== "none") console.error(mode === "json" ? JSON.stringify({ type: "warning", detail: line }) : line); });
  try { await drive(run, runtime, transport, pace, () => waker.look()); }
  catch (error) { waker.driverStopped(); throw error; }
  finally { await progress.stop(); await tabs?.stop(); await waker.stop(); }
  if (mode === "text") for (const line of renderReview(await reviewRun(run, runtime))) console.error(line);
  else if (mode === "json") console.error(JSON.stringify({ type: "review", ...await reviewRun(run, runtime) }));
}
// Checked before a run is created, so a mistyped value never surfaces as a blocked step.
function noteSkippedPermissions(workflow: ReturnType<typeof parseWorkflow>, mode: string) {
  if (claudeSkipsPermissions() && mode === "text" && workflow.steps.some(s => s.agent === "claude" && !s.host && !s.session)) console.error(SKIP_PERMISSIONS_NOTICE);
}
const RUN_COMMANDS = new Set(["status", "stats", "result", "attach", "view", "logs", "answer", "review", "resume", "retry", "mark", "add", "drop", "first", "stop"]);
async function main() {
  const [cmd, arg, ...rest] = args;
  maybeNotice(pkg.version, cmd, cli);
  // Inside a worker wrapper the only useful commands are task and report; a bare call (seen from a
  // Pi worker) gets that, not the driver help it would then improvise from.
  if (!cmd && process.env.SFLOW_TOKEN && process.env.SFLOW_STEP_ID) {
    console.log(`This is the Session Flow worker command for step ${process.env.SFLOW_STEP_ID}. Run it with "task" to get your assignment, then "report done '<summary>'" once when finished.`);
    return;
  }
  const topic = arg === "--help" || arg === "-h" ? cmd : undefined;
  if ((topic && topic !== "init") || !cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    const help = `Session Flow ${pkg.version} — native agent sessions, connected by OCS

sflow start --task "…" [--template name] [--cwd dir] [--write] [--in-place] [--dry-run] [--json]
                                     use a reusable template (project/global defaults); --role r=agent,
                                     --model r=name, --host step=host[,host…], --param k=v, --params-file file
sflow template <command>             list/show/create/validate/use/clear-default/remove
sflow config show|set|clear           inspect or change role/model/parameter defaults
sflow doctor [workflow.json] [--json] check tmux, ocs, agent CLIs and their sign-in (no model calls)
sflow doctor --launch codex          send one model request in a temporary directory (may incur charges)
sflow init <preset> --task "…"       write a workflow for a common shape (review, implement-review,
                                     plan-implement-review, fan-out); run "sflow init" to list them
sflow validate <workflow.json> [--summary] validate without starting agents; default: full JSON
sflow run <workflow.json> [--progress text|json|none] [--view auto|rex|tmux|none] [--wake me|<ocs id>]
                                     create workers and drive the workflow; progress on stderr,
                                     typed numbers answer a worker's trust/approval prompt
sflow resume <run-id> [--progress …]  reconcile and continue; never recreate uncertain workers
sflow retry <run-id> <step-id> [--note "…"] [--from start|last]
                                     run one failed step again and continue; finished steps, the old
                                     attempt and its edits are kept. Refusals say what to check first
sflow add <run-id> <steps.json>      add steps to a run that is still going: {"steps": [...]}, written as in
                                     a workflow file; steps already in the run stay as they are
sflow drop <run-id> <step-id>... [--reason "…"]
                                     take out steps that never started; name what depends on them too
sflow first <run-id> <step-id>...    start these before the other waiting steps, in this order, with
                                     what they still depend on; dependencies and approvals still hold
sflow mark <run-id> <step-id> done|failed --summary "…" [--source "…"]
                                     record what the person of a "person" step did; an agent
                                     recording it for them must say where they said so
sflow review <run-id> [--json]        what each step reported, what sflow saw, what is left to do
sflow board [run-id | --cwd dir] [--json]  open runs at a glance: who works, who waits for whom,
                                     what is stuck; --json adds the next command for each
sflow runs [--cwd dir] [--status s] [--json]  list recent runs (newest first) to find a run id
sflow status <run-id>                reconcile explicit worker reports, print JSON
                                     (any command taking <run-id> accepts an unambiguous prefix)
sflow stats <run-id>                 message counts and context bytes (not tokens)
sflow result <run-id> <step-id>       read one complete result on demand; --attempt n for an archived one
                                     run, start and resume open a tab per agent when started in Rex or
                                     tmux; --view none (or SFLOW_VIEW=none) turns that off
                                     --wake me|<ocs id> on the same three messages that session when a step
                                     needs a decision or stopped, a finished step let others start, or the
                                     run ended; kept for later resumes, --wake none ends it
sflow close-views                     dismiss completed automatic views kept open by SFLOW_VIEW_CLOSE=never
sflow view <run-id> <step-id>         watch and use one step, with a status line and its result at the end
sflow attach <run-id> <step-id>       inspect/interact with one owned native session
sflow answer <run-id> <step-id> <prompt-id> <n>
                                     choose option n of the prompt status reported
sflow answer --all <prompt-id> <n>   preview identical local prompts, then confirm from your own terminal
sflow logs <run-id> <step-id>         capture its terminal output; --attempt n for an archived one
sflow stop <run-id>                  stop only this run's workers; retain artifacts
sflow task                          worker: read assignment and report acceptance
sflow report --file <result.json>    worker: report done/blocked/failed
sflow report done '<summary>' [--check …] [--artifact …] [--detail k=v]  worker: report (or failed/blocked)
sflow report --json '<JSON>'         worker: report without writing a file
sflow hosts list|add|remove|check|install|upgrade  machines steps can run on over ssh (see sflow hosts)
sflow team spawn|ls|send|logs|attach|stop|gc  long-lived role sessions coordinated by message (see sflow team)
sflow remote <op>                    host side of a step on this machine (called over ssh)
sflow skill install                 install the sflow skill for Claude Code, Codex, Pi and agy
sflow upgrade [--hosts] [--check|--json]       install the latest release and refresh the skill
sflow version

Claude/Codex authenticate through their own CLIs. No orcr or Herdr required.
Native tmux adapter currently supports macOS/Linux. Ctrl-C stops the driver,
leaves workers running, and allows resume. Keep run IDs for recovery.`;
    if (!topic || topic === "help") console.log(help);
    else {
      const entries = help.split(/\n(?=sflow )/).filter(line => line.startsWith("sflow " + topic + " ") || line.startsWith("sflow " + topic + "\n"));
      if (!entries.length) throw new Error("unknown command: " + topic);
      console.log(entries.join("\n"));
    }
    return;
  }
  if (cmd === "close-views") {
    if (args.length !== 1) throw new Error("close-views takes no arguments");
    requestViewCleanup();
    print({ requested: true, scope: "completed automatic views" });
    return;
  }
  if (cmd === "answer" && arg === "--all") { print(await batchAnswer(rest, runtime)); return; }
  if (arg?.startsWith("-") && topic !== "init" && (RUN_COMMANDS.has(cmd) || ["run", "validate", "init", "skill", "version"].includes(cmd)))
    throw new Error("unknown option: " + arg);
  if (cmd === "version" || cmd === "--version") { console.log(pkg.version); return; }
  if (cmd === "remote") {
    if (arg === "attach") { await remoteAttach(rest[0], rest[1], cli); return; }
    if (!arg) throw new Error("remote <op>: called by another machine's sflow over ssh");
    await remoteServe(arg, pkg.version, cli); return;
  }
  if (cmd === "hosts") { process.exitCode = await hostsCommand(args.slice(1), runtime); return; }
  if (cmd === "team") { process.exitCode = await teamCommand(args.slice(1), cli); return; }
  if (cmd === UPDATE_CHECK_COMMAND) { await runUpdateCheck(); return; }
  if (cmd === "upgrade") {
    const flags = args.slice(1), withHosts = flags.includes("--hosts");
    if (new Set(flags).size !== flags.length || flags.some(f => !["--check", "--json", "--hosts"].includes(f)) || (flags.includes("--check") && flags.includes("--json"))) throw new Error("upgrade [--hosts] [--check|--json]");
    process.exitCode = await upgrade(pkg.version, flags.includes("--check") ? "check" : flags.includes("--json") ? "json" : "install", process.env, withHosts); return;
  }
  if (cmd === "skill") {
    if (arg !== "install" || rest.length) throw new Error("skill install");
    for (const path of installSkill()) console.log(`installed ${path}`); return;
  }
  if (cmd === "init") {
    const list = args.slice(2);
    if (!arg || arg === "--help" || arg === "-h") {
      console.log(`sflow init <preset> --task "<what to do>" [--cwd <project>] [options]\n\npresets:\n${Object.entries(PRESETS).map(([k, v]) => `  ${k.padEnd(22)} ${v}`).join("\n")}\n\noptions: --in-place (with --write, edits --cwd directly), --reuse-sessions (fix rounds), --write (required for presets that change code), --plan/--implement/--review/--join <agent>, --agents a,b, --rounds n (implement-review-fix, default 2), --test "<command>" (run on the worktree after each write round; reviews read it), --host role=host[,host…] (role: plan, implement, review, test; repeatable), --name <name>, --out <file>, --print, --force`);
      return;
    }
    const flag = (name: string) => takeFlag(list, name);
    const bool = (name: string) => { const i = list.indexOf(name); if (i < 0) return false; list.splice(i, 1); return true; };
    const write = bool("--write"), inPlace = bool("--in-place"), reuseSessions = bool("--reuse-sessions"), printOnly = bool("--print"), force = bool("--force");
    const opts = { task: flag("--task") ?? "", cwd: flag("--cwd") ?? ".", write, inPlace, reuseSessions, plan: flag("--plan"), implement: flag("--implement"), review: flag("--review"),
      join: flag("--join"), agents: flag("--agents")?.split(",").map(a => a.trim()).filter(Boolean), name: flag("--name"), test: flag("--test"),
      hosts: (() => { const h: Record<string, string[]> = {}; for (let v = flag("--host"); v; v = flag("--host")) {
        const i = v.indexOf("="); if (i < 1) throw new Error("--host role=host[,host…] (role: plan, implement, review, test)");
        h[v.slice(0, i)] = v.slice(i + 1).split(",").map(x => x.trim()).filter(Boolean); } return h; })(),
      ...(() => { const r = flag("--rounds"); return r === undefined ? {} : { rounds: /^\d+$/.test(r) ? Number(r) : NaN }; })() };
    const out = resolve(flag("--out") ?? `.sflow/${opts.name ?? arg}.json`);
    if (list.length) throw new Error(`unexpected arguments: ${list.join(" ")}`);
    const json = buildPreset(arg, opts);
    const workflow = parseWorkflow(json, dirname(out));
    if (printOnly) { for (const line of describe(workflow)) console.error(line); print(json); return; }
    if (existsSync(out) && !force) throw new Error(`${out} exists; pass --force to replace it or --out <file>`);
    mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(json, null, 2) + "\n");
    console.log([`wrote ${out}`, ...describe(workflow), `edit it if needed, then: sflow run ${out}`].join("\n")); return;
  }
  if (cmd === "doctor") {
    const list = args.slice(1), json = list.includes("--json"), launch = takeFlag(list, "--launch");
    if (launch !== undefined && (launch !== "codex" || list.some(a => a !== "--json")))
      throw new Error("doctor --launch codex [--json]");
    const files = list.filter(a => a !== "--json");
    if (files.length > 1) throw new Error("doctor [workflow.json] [--json]");
    const workflow = files[0] ? parseWorkflow(JSON.parse(readFileSync(resolve(files[0]), "utf8")), dirname(resolve(files[0]))) : undefined;
    const checks = await doctor({ tmux: runtime.binary, ocs: transport.binary, workflow });
    if (launch === "codex") checks.push(await checkCodexLaunch());
    if (json) print(checks); else console.log(renderChecks(checks).join("\n"));
    if (checks.some(c => c.level === "fail")) process.exitCode = 1; return;
  }
  if (cmd === "template") { templateCommand(args.slice(1)); return; }
  if (cmd === "config") { configCommand(args.slice(1)); return; }
  if (cmd === "start") {
    const startArgs = args.slice(1), viewKind = resolveView(takeFlag(startArgs, "--view")), wake = await takeWake(startArgs);
    const { plan, dryRun, json, progress } = startPlan(startArgs);
    if (!json) for (const line of describePlan(plan)) console.error(line);
    if (dryRun) { print({ dryRun: true, ...plan }); return; }
    if (process.platform === "win32") throw new Error("tmux adapter requires macOS/Linux");
    noteSkippedPermissions(plan.workflow, progress);
    await preflight(requiredTools(runtime.binary, transport.binary, plan.workflow.steps.filter(s => !s.host && !s.session).map(s => s.agent)));
    const hosts = freezeHosts(plan.workflow); await hostPreflight(plan.workflow, hosts);
    const run = createRun(plan.workflow, plan.origin, hosts); setWake(run, wake); print({ runId: run.id, channel: run.channel, origin: originSummary(plan.origin) });
    const unlock = lockRun(run);
    try { await driveWatched(run, progress as ProgressMode, viewKind); } finally { unlock(); }
    print(publicRun(run)); if (run.status !== "done") { console.error(`Answer any prompt in sflow status (or logs/attach), then: sflow resume ${run.id}`); process.exitCode = 2; } return;
  }
  if (cmd === "task") { if (arg) throw new Error("task takes no arguments"); print(await workerTask(transport)); return; }
  if (cmd === "report") {
    // Plain arguments keep JSON braces out of the shell command, which Claude flags for approval.
    if (["done", "failed", "blocked"].includes(arg)) { print(await workerReport(transport, plainReport(arg, rest))); return; }
    if (!["--file", "--json"].includes(arg) || rest.length !== 1) throw new Error("report done|failed|blocked '<summary>' [--check '<what ran, what it showed>']... [--artifact <path>]..., or report --json '<JSON>' / --file <result.json>");
    print(await workerReport(transport, JSON.parse(arg === "--file" ? readFileSync(rest[0], "utf8") : rest[0] === "-" ? readFileSync(0, "utf8") : rest[0]))); return;
  }
  if (cmd === "validate" || cmd === "run") {
    const summary = cmd === "validate" && rest.length === 1 && rest[0] === "--summary";
    if (summary) rest.splice(0, 1);
    const mode = cmd === "run" ? progressMode(rest) : "none", viewKind = cmd === "run" ? resolveView(takeFlag(rest, "--view")) : "none", wake = cmd === "run" ? await takeWake(rest) : undefined;
    const unknown = rest.find(option => option.startsWith("-"));
    if (unknown) throw new Error("unknown option: " + unknown);
    if (!arg || (cmd === "validate" && arg === "--summary") || rest.length) throw new Error(`${cmd} <workflow.json>${cmd === "run" ? " [--progress text|json|none] [--view auto|rex|tmux|none] [--wake me|<ocs id>]" : " [--summary]"}`);
    const file = resolve(arg), workflow = parseWorkflow(JSON.parse(readFileSync(file, "utf8")), dirname(file));
    if (cmd === "validate") {
      if (summary) {
        console.log(describe(workflow, { summary: true }).join("\n"));
        console.log("Summary only; omit --summary for full workflow JSON and exact arguments.");
      } else { for (const line of describe(workflow)) console.error(line); print({ valid: true, workflow }); }
      return;
    }
    if (process.platform === "win32") throw new Error("tmux adapter requires macOS/Linux");
    noteSkippedPermissions(workflow, mode);
    await preflight(requiredTools(runtime.binary, transport.binary, workflow.steps.filter(s => !s.host && !s.session).map(s => s.agent)));
    const hosts = freezeHosts(workflow); await hostPreflight(workflow, hosts);
    const run = createRun(workflow, undefined, hosts); setWake(run, wake); print({ runId: run.id, channel: run.channel });
    const unlock = lockRun(run);
    try { await driveWatched(run, mode, viewKind); } finally { unlock(); }
    print(publicRun(run)); if (run.status !== "done") { console.error(`Answer any prompt in sflow status (or logs/attach), then: sflow resume ${run.id}`); process.exitCode = 2; } return;
  }
  if (cmd === "board") {
    const list = args.slice(1), at = list.indexOf("--json"), json = at >= 0; if (json) list.splice(at, 1);
    const cwd = takeFlag(list, "--cwd"), id = list.shift();
    if (list.length || id?.startsWith("-") || (id && cwd)) throw new Error("board [run-id | --cwd dir] [--json]");
    let board: Board;
    if (id) { const run = loadRun(resolveRunId(id)); board = { runs: [await boardRun(run, driverLive(run.dir), runtime)], older: 0, unreadable: [] }; }
    else board = await openBoard(runtime, { cwd });
    if (json) print(board); else console.log(renderBoard(board, detectLang()).join("\n")); return;
  }
  if (cmd === "runs") {
    const flags = args.slice(1), opts: { cwd?: string; status?: string; limit?: number } = {};
    let json = false;
    for (let i = 0; i < flags.length; i++) {
      const f = flags[i], v = flags[i + 1];
      if (f === "--json") json = true;
      else if (f === "--cwd" && v) { opts.cwd = v; i++; }
      else if (f === "--status" && v) { opts.status = v; i++; }
      else if (f === "--limit" && v && /^\d+$/.test(v)) { opts.limit = Number(v); i++; }
      else throw new Error("runs [--cwd <dir>] [--status running|done|blocked|cancelled] [--limit n] [--json]");
    }
    const { runs, broken } = listRuns(), shown = filterRuns(runs, opts);
    if (json) print({ runs: shown, broken, note: "step states are as recorded; sflow status <id> shows live prompts" });
    else console.log(renderRuns(shown, broken, runs.length + broken.length).join("\n"));
    return;
  }
  if (!RUN_COMMANDS.has(cmd)) throw new Error(`unknown command: ${cmd} (see sflow help)`);
  if (!arg) throw new Error(`${cmd} needs a run id; find it with: sflow runs`);
  const runId = resolveRunId(arg);
  if (runId !== arg) console.error(`run ${runId}`);
  let run = loadRun(runId);
  const attempt = ["result", "logs"].includes(cmd) ? takeFlag(rest, "--attempt") : undefined;
  const past = attempt === undefined || !run.steps[rest[0]] || attempt === String(attemptOf(run.steps[rest[0]])) ? undefined
    : run.steps[rest[0]].attempts?.find(a => String(a.attempt) === attempt) ?? (() => { throw new Error(`${rest[0]} has no attempt ${attempt}`); })();
  if (past && cmd === "result") {
    if (!past.result) throw new Error(`attempt ${past.attempt} reported no result (${past.status}: ${past.error ?? "no detail"})`);
    print(resolveResult(run, rest[0], past.result)); return;
  }
  if (past && cmd === "logs") {
    const saved = ["terminal.txt", "log.txt"].map(f => resolve(past.dir, f)).find(f => existsSync(f));
    if (!saved) throw new Error(`attempt ${past.attempt} left no terminal output in ${past.dir}`);
    console.log(readFileSync(saved, "utf8")); return;
  }
  if (cmd === "result") {
    if (rest.length !== 1 || !run.steps[rest[0]]) throw new Error("valid step id required");
    reconcile(run, await transport.read(run.channel, `sflow-${run.id}`));
    if (!run.steps[rest[0]].result) throw new Error("no terminal result yet");
    print(resolveResult(run, rest[0], run.steps[rest[0]].result!)); return;
  }
  if (cmd === "view") {
    if (rest.length !== 1) throw new Error("view <run-id> <step-id>");
    await view(run.id, rest[0], runtime, detectLang()); return;
  }
  if (cmd === "attach" || cmd === "logs") {
    if (rest.length !== 1 || !run.steps[rest[0]]) throw new Error("valid step id required");
    if (isHuman(run.workflow.steps.find(x => x.id === rest[0])!)) throw new Error(`${rest[0]} is not done by an agent, so it has no session; see sflow review ${run.id}`);
    const step = run.workflow.steps.find(x => x.id === rest[0])!;
    if (step.session) throw new Error(ownSession(step));
    if (cmd === "logs") {
      if (step.agent === "command") {
        const log = resolve(run.dir, rest[0], "log.txt");
        if (existsSync(log)) { console.log(readFileSync(log, "utf8")); return; }
        throw new Error(`${rest[0]} is a command on ${run.steps[rest[0]].host ?? "no host yet"}; its log arrives when the job exits (status: ${run.steps[rest[0]].status})`);
      }
      const archive = resolve(run.dir, rest[0], "terminal.txt");
      if (runtime.remoteStep(run, rest[0])) {
        if (!await runtime.exists(run, rest[0]) && existsSync(archive)) { console.log(readFileSync(archive, "utf8")); return; }
        console.log(await runtime.screen(run, rest[0])); return;
      }
      if (!await runtime.exists(run, rest[0]) && existsSync(archive)) { console.log(readFileSync(archive, "utf8")); return; }
      console.log(await checked([runtime.binary, "-S", run.socket, "capture-pane", "-p", "-t", `${run.steps[rest[0]].session}:0.0`, "-S", "-200"])); return;
    }
    const argv = runtime.attachArgs(run, rest[0]);
    const child = spawn(argv[0], argv.slice(1), { stdio: "inherit" });
    await new Promise<void>((res, rej) => { child.on("error", rej); child.on("exit", c => { process.exitCode = c ?? 1; res(); }); }); return;
  }
  if (cmd === "answer") {
    // The prompt id pins the exact question and options the user saw; a changed screen is refused.
    const [step, id, choice] = rest;
    if (rest.length !== 3 || !run.steps[step]) throw new Error("answer <run-id> <step-id> <prompt-id> <n>");
    if (!await runtime.exists(run, step)) throw new Error(`${step} has no live session`);
    const menu = parseMenu(await runtime.screen(run, step));
    if (!menu) throw new Error(`${step} is not waiting on a prompt now; check sflow status ${run.id}`);
    if (menu.id !== id) throw new Error(`${step} now shows a different prompt (${menu.id}); show it to the user again: ${JSON.stringify(menu)}`);
    const keys = menuKeys(menu, Number(choice));
    await runtime.keys(run, step, keys);
    nudge(run.dir);
    // The TUI redraws a moment after the keys. Until the answered menu leaves the screen it is not
    // a follow-up: only a different prompt is reported as nextPrompt (#7).
    const after = await afterAnswer(id, async () => parseMenu(await runtime.screen(run, step)));
    const answered = menu.options[Number(choice) - 1];
    if (after === "unchanged") { print({ step, answered, screen: "still shows the answered prompt; check sflow status before asking again" }); return; }
    print({ step, answered, ...(after ? { nextPrompt: after } : {}) }); return;
  }
  const resumeMode = cmd === "resume" ? progressMode(rest) : "none", resumeView = cmd === "resume" ? resolveView(takeFlag(rest, "--view")) : "none", resumeWake = cmd === "resume" ? await takeWake(rest) : undefined;
  if (cmd === "review") {
    const json = rest[0] === "--json";
    if (rest.length > (json ? 1 : 0)) throw new Error("review <run-id> [--json]");
    reconcile(run, await transport.read(run.channel, `sflow-${run.id}`));
    const review = await reviewRun(run, runtime);
    if (json) print(review); else console.log(renderReview(review).join("\n"));
    return;
  }
  if (cmd === "mark") {
    if (process.env.SFLOW_TOKEN && process.env.SFLOW_STEP_ID) throw new Error("a worker cannot record a person's step; report your own step and let the main agent do it");
    const summary = takeFlag(rest, "--summary"), source = takeFlag(rest, "--source"), [id, status] = rest, step = run.workflow.steps.find(s => s.id === id);
    if (rest.length !== 2 || !step || !["done", "failed"].includes(status) || !summary?.trim()) throw new Error('mark <run-id> <step-id> done|failed --summary "what they did or said" [--source "where they said so"]');
    if (step.agent === "approval") throw new Error(`${id} needs the user's own approval, in the step's tab or in their terminal: sflow view ${run.id} ${id}. It cannot be recorded for them`);
    if ([summary, source].some(t => t !== undefined && Buffer.byteLength(t) > 4096)) throw new Error("--summary and --source take at most 4 KiB");
    const via = inAgent() || !process.stdin.isTTY ? "session" : "terminal";
    if (via === "session" && !source?.trim()) throw new Error(`say where ${step.owner} said so: --source "…"`);
    decide(run, step, { status: status as "done" | "failed", summary, via, ...(source ? { source } : {}) });
    print({ step: id, recorded: status, owner: step.owner, by: via === "session" ? "main session" : "a terminal", ...(driverLive(run.dir) ? {} : { next: `nothing drives this run now; continue it with: sflow resume ${run.id}` }) }); return;
  }
  if (cmd === "add" || cmd === "drop" || cmd === "first") {
    // What a run consists of is for whoever drives it to decide, not for one of its steps.
    if (process.env.SFLOW_TOKEN && process.env.SFLOW_STEP_ID) throw new Error("a worker cannot add or drop steps, or change their order; say what is missing in your report and let the main agent decide");
    const reason = cmd === "drop" ? takeFlag(rest, "--reason") : undefined;
    if (!rest.length || (cmd === "add" && rest.length !== 1) || rest.some(r => r.startsWith("--"))) throw new Error(cmd === "add" ? "add <run-id> <steps.json>" : cmd === "first" ? "first <run-id> <step-id>..." : 'drop <run-id> <step-id>... [--reason "…"]');
    if (reason !== undefined && Buffer.byteLength(reason) > 4096) throw new Error("--reason takes at most 4 KiB");
    const resume = (now: typeof run) => driverLive(now.dir) ? {} : { next: `nothing drives this run now; continue it with: sflow resume ${run.id}` };
    if (cmd === "drop") {
      const now = await requestChange(run, { drop: { steps: rest, ...(reason ? { reason } : {}) } });
      print({ runId: run.id, dropped: [...new Set(rest)], ...resume(now) }); return;
    }
    if (cmd === "first") {
      const now = await requestChange(run, { first: { steps: rest } });
      print({ runId: run.id, first: now.changes!.filter(c => c.first).at(-1)!.first, ...resume(now) }); return;
    }
    const file = resolve(rest[0]), input = JSON.parse(readFileSync(file, "utf8"));
    const extra = input && typeof input === "object" ? Object.keys(input).filter(k => k !== "steps") : [];
    if (!input?.steps || extra.length) throw new Error(`the file holds only the new steps: {"steps": [...]}${extra.length ? `; remove ${extra.join(", ")}` : ""}`);
    const added = parseSteps(input.steps, dirname(file)), only = { ...run.workflow, steps: added };
    // Everything slow or likely to be refused is found out before the run is asked.
    planChange(run, { add: { steps: added } });
    noteSkippedPermissions(only, "text");
    await preflight(requiredTools(runtime.binary, transport.binary, added.filter(s => !s.host && !s.session).map(s => s.agent)));
    const hosts = freezeHosts(only); await hostPreflight(only, hosts);
    const now = await requestChange(run, { add: { steps: added, ...(hosts ? { hosts } : {}) } }), open = added.filter(s => unapproved(now, s)).map(s => s.id);
    for (const line of describe(only).slice(1)) console.error(line);
    const note = unapprovedNote(detectLang());
    for (const id of open) console.error(`  ${id}: ${note}`);
    print({ runId: run.id, added: added.map(s => s.id), ...(open.length ? { noApproval: { steps: open, note } } : {}), ...resume(now) }); return;
  }
  if (cmd === "retry") {
    // A worker must not decide that its own step, or another, runs again.
    if (process.env.SFLOW_TOKEN && process.env.SFLOW_STEP_ID) throw new Error("a worker cannot retry steps; report blocked and let the main agent decide");
    const usage = `retry <run-id> <step-id> [--from start|last] [--note "what changed"] [--stop-worker] [--inspected "what you saw"] [--beyond-limit] [--progress …] [--view …]`;
    const bool = (name: string) => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
    const stopWorker = bool("--stop-worker"), beyondLimit = bool("--beyond-limit"), from = takeFlag(rest, "--from"), note = takeFlag(rest, "--note"), inspected = takeFlag(rest, "--inspected");
    const mode = progressMode(rest), viewKind = resolveView(takeFlag(rest, "--view"));
    if (rest.length !== 1 || (from !== undefined && from !== "start" && from !== "last")) throw new Error(usage);
    if ([note, inspected].some(t => t !== undefined && Buffer.byteLength(t) > 4096)) throw new Error("--note and --inspected take at most 4 KiB");
    let unlock: () => void;
    try { unlock = lockRun(run); }
    catch (e) { throw new Error(`${(e as Error).message}. A step is retried between drivers: wait for that one to end, or end it with Ctrl-C (its workers keep running), then retry`); }
    try {
      // What the lock protects is the record as it is now, not as it was before waiting for it.
      run = loadRun(run.id);
      reconcile(run, await transport.read(run.channel, `sflow-${run.id}`)); saveRun(run);
      let report;
      try { report = await retryStep(run, rest[0], { from, note, stopWorker, inspected, beyondLimit }, runtime); }
      catch (e) { throw new Error(run.steps[rest[0]]?.retry ? `the retry stopped part-way: ${(e as Error).message}. Nothing was started and nothing was deleted; run the same command again to finish it` : (e as Error).message); }
      for (const line of describeRetry(run, report)) console.error(line);
      noteSkippedPermissions(run.workflow, mode);
      print({ runId: run.id, retried: { step: report.step, attempt: report.attempt, ...(report.from ? { from: report.from } : {}), previous: { status: report.kept.status, files: report.kept.dir, ...(report.kept.worktree ? { worktree: report.kept.worktree } : {}) }, warnings: report.warnings } });
      await driveWatched(run, mode, viewKind);
    } finally { unlock(); }
    print(publicRun(run)); if (String(run.status) !== "done") { console.error(`See what is left: sflow review ${run.id}`); process.exitCode = 2; } return;
  }
  if (rest.length) throw new Error("unexpected arguments");
  if (cmd === "status" || cmd === "stats") {
    // Read-only observer; the driver owns durable state mutations.
    const rows = await transport.read(run.channel, `sflow-${run.id}`);
    reconcile(run, rows);
    if (cmd === "stats") { print(runMetrics(run, rows)); return; }
    const view = publicRun(run);
    for (const [step, state] of Object.entries(run.steps)) {
      if (!state.session || ["done", "failed", "blocked", "cancelled"].includes(state.status)) continue;
      try {
        if (!await runtime.exists(run, step)) continue;
        const menu = parseMenu(await runtime.screen(run, step));
        if (menu) Object.assign(view.steps[step], { prompt: { ...menu, previewMatching: `sflow answer --all ${menu.id} <n>`, answer: `sflow answer ${run.id} ${step} ${menu.id} <n>` } });
      } catch {}
    }
    print(view); return;
  }
  if (cmd !== "resume" && cmd !== "stop") throw new Error(`unknown command: ${cmd}`);
  if (cmd === "stop") {
    const lock = resolve(run.dir, "driver.lock");
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, "utf8"));
      let live = false;
      try { process.kill(pid, 0); live = true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
      if (live) {
        writeFileSync(resolve(run.dir, "cancel.request"), "cancel\n", { mode: 0o600 });
        for (let i = 0; i < 30; i++) {
          await Bun.sleep(500); const current = loadRun(run.id);
          if (current.status === "cancelled") { print(publicRun(current)); return; }
          try { process.kill(pid, 0); } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
            const fresh = loadRun(run.id), release = lockRun(fresh);
            try {
              for (const step of fresh.workflow.steps) { await runtime.stop(fresh, step.id); if (fresh.steps[step.id].status !== "done") fresh.steps[step.id].status = "cancelled"; }
              fresh.status = "cancelled"; saveRun(fresh); print(publicRun(fresh)); return;
            } finally { release(); }
          }
        }
        throw new Error("cancellation requested; driver has not confirmed it yet");
      }
    }
  }
  const unlock = lockRun(run);
  try {
    run = loadRun(run.id);
    if (cmd === "stop") {
      for (const step of run.workflow.steps) {
        await runtime.stop(run, step.id);
        if (run.steps[step.id].status !== "done") run.steps[step.id].status = "cancelled";
      }
      run.status = "cancelled"; saveRun(run);
    } else {
      if (run.status === "cancelled") throw new Error("cancelled runs cannot be resumed");
      if (existsSync(resolve(run.dir, "cancel.request"))) throw new Error("cancellation is pending; run sflow stop to finish cancelling before starting a new run");
      for (const report of await finishRetries(run)) for (const line of describeRetry(run, report)) console.error(line);
      // A worker that missed its readiness window but is still open gets a fresh one: the same
      // session, no resend. Terminal reports and uncertain outcomes stay as they are.
      for (const step of run.workflow.steps) {
        const s = run.steps[step.id];
        if (s.status === "blocked" && !s.result && !s.actor && s.error?.startsWith("no acceptance") && await runtime.exists(run, step.id)) {
          s.status = "starting"; s.promptAt = Date.now(); delete s.error;
        }
      }
      setWake(run, resumeWake);
      noteSkippedPermissions(run.workflow, resumeMode);
      run.status = "running"; saveRun(run); await driveWatched(run, resumeMode, resumeView);
    }
  } finally { unlock(); }
  print(publicRun(run)); if (String(run.status) !== "done" && cmd === "resume") { console.error(`Answer any prompt in sflow status (or logs/attach), then: sflow resume ${run.id}`); process.exitCode = 2; }
}
main().catch(e => { console.error(`sflow: ${e.message ?? e}`); process.exitCode = 1; });
