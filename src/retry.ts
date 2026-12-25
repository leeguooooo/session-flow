// `sflow retry`: run one step again inside its run, keeping everything finished before it.
//
// Only a person or the main agent starts one. The old attempt must have a known end and a session
// sflow itself finds gone; its files are then moved aside (never deleted) and the step returns to
// pending with a new token, session and attempt number, so nothing the old worker still does or
// says can count for the new one.
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { attemptOf, sessionLead, sessionMembers } from "./attempts";
import { workspaceRoot } from "./config";
import { DEPENDENCY_BLOCKED, SLOTS_BLOCKED } from "./engine";
import { freeze, privateEnv } from "./gitsync";
import { checked, command } from "./process";
import { saveRun } from "./store";
import { reopenApprovals } from "./human";
import { observedProject } from "./workspace";
import { isNative } from "./types";
import type { AttemptRecord, Run, SessionRuntime, Source, Step, StepState } from "./types";

export const MAX_ATTEMPTS = 3;
export interface RetryOptions { from?: "start" | "last"; note?: string; stopWorker?: boolean; inspected?: string; beyondLimit?: boolean }
export const MAY_REPEAT = "the earlier attempt may already have acted outside its directory (pushed, sent a request); running the step again may do that again";

const stepOf = (run: Run, id: string): Step => {
  const step = run.workflow.steps.find(s => s.id === id);
  if (!step) throw new Error(`no step ${id}; this run has ${run.workflow.steps.map(s => s.id).join(", ")}`);
  return step;
};
const git = async (cwd: string, args: string[], env: Record<string, string> = {}) =>
  (await checked(["git", "-C", cwd, ...args], { env: { ...process.env, ...env }, timeoutMs: 600_000 })).trim();
const gitOk = async (cwd: string, args: string[]) => (await command(["git", "-C", cwd, ...args], { timeoutMs: 60_000 })).code === 0;

// tmux says "no server" when its socket file is missing, also when that file was merely cleaned out
// of the temp directory while the server lives on. Only absence that can be confirmed counts.
async function processList(): Promise<string> { return checked(["ps", "-axww", "-o", "command="]); }
export async function sessionGone(run: Run, id: string, runtime: SessionRuntime, processes = processList): Promise<boolean> {
  if (await runtime.exists(run, id)) return false;
  return existsSync(run.socket) || !(await processes()).includes(run.socket);
}

function tries(run: Run, id: string): { ran: number; lines: string[] } {
  const s = run.steps[id], why = (x: { status: string; error?: string; result?: Record<string, unknown> }) => `${x.status}: ${String(x.result?.summary ?? x.error ?? "no reason recorded").slice(0, 300)}`;
  const all = [...(s.attempts ?? []), { ...s, attempt: attemptOf(s) }].filter(a => a.startedAt !== undefined);
  return { ran: all.length, lines: all.map(a => `  attempt ${a.attempt} ${why(a)}`) };
}

// Everything that can refuse a retry. Changes nothing except, when allowed to, ending the old session.
async function admit(run: Run, step: Step, o: RetryOptions, runtime: SessionRuntime, processes?: () => Promise<string>): Promise<{ from?: "start" | "last"; source?: Source; hadWorktree?: boolean }> {
  const s = run.steps[step.id], id = step.id, short = run.id.slice(0, 8), again = `sflow retry ${short} ${id}`;
  if (run.version === 1) throw new Error("this run was recorded by sflow 0.1 and cannot be continued step by step; start a new run");
  if (run.status === "cancelled" || existsSync(join(run.dir, "cancel.request"))) throw new Error("this run was stopped; start a new run");
  if (["pending", "waiting", "dispatching", "launching", "starting", "running"].includes(s.status)) throw new Error(`${id} is ${s.status}, not finished; continue with: sflow resume ${short}`);
  if (!["failed", "blocked", "uncertain"].includes(s.status)) throw new Error(`${id} is ${s.status}; only a failed or blocked step can be retried`);
  if (s.status === "blocked" && s.error === DEPENDENCY_BLOCKED) {
    const open = step.dependsOn.filter(d => !["done", "skipped"].includes(run.steps[d].status));
    throw new Error(`${id} never ran: it waits for ${open.map(d => `${d} (${run.steps[d].status})`).join(", ")}. Retry that step; ${id} then continues by itself`);
  }
  if (step.host && isNative(step)) throw new Error(`${id} is an agent step on another machine; retrying those is not supported yet. Start a new run`);
  const look = `look at the original first: sflow review ${short}, sflow logs ${short} ${id}${!isNative(step) ? "" : `, sflow attach ${short} ${id}`}`;
  // Working in a session that is not sflow's to close: only its own report, or someone who looked, ends that.
  const mayWork = !!step.session && s.actor !== undefined && !s.result;
  if (step.session) {
    if ((mayWork || s.status === "uncertain") && !o.inspected?.trim())
      throw new Error(`${id} was given to ${step.session}, which may still work on it (${s.error ?? s.status}). Look first: ocs peek ${step.session}. If it has stopped, say what you saw: ${again} --inspected "…". Note: ${MAY_REPEAT}`);
    if (o.stopWorker) throw new Error(`sflow did not open ${step.session} and does not close it; --stop-worker does not apply`);
  } else if (!isNative(step)) {
    if (s.status === "uncertain" || (s.job && ["starting", "running", "exited"].includes(s.job.phase)))
      throw new Error(`whether ${id}'s command still runs on ${s.host ?? "its host"} is unknown (${s.error ?? s.status}); it cannot be retried. Check that machine, then start a new run`);
  } else {
    if (s.status === "uncertain" && !o.inspected?.trim())
      throw new Error(`${id} has an unknown outcome (${s.error ?? "no detail"}); ${look}. If it really ended without finishing, say what you saw: ${again} --inspected "…". Note: ${MAY_REPEAT}`);
    let gone: boolean;
    try { gone = await sessionGone(run, id, runtime, processes); }
    catch (e) { throw new Error(`cannot tell whether ${id}'s session is still open (${(e as Error).message}); not retrying`); }
    if (!gone) {
      // A signed report is the worker's own word that it finished; without one it may still be working.
      if (!s.result && !o.stopWorker) throw new Error(`${id}'s session is still open and has not reported an end; ${look}. To end that session and retry: ${again} --stop-worker${s.status === "uncertain" ? ' --inspected "…"' : ""}`);
      if (sessionMembers(run, step).some(m => m.id !== id && ["starting", "running", "launching", "dispatching"].includes(run.steps[m.id].status))) throw new Error(`${id}'s session is in use by another step`);
    }
  }
  if (o.inspected !== undefined && s.status !== "uncertain" && !mayWork) throw new Error(`--inspected is only for a step whose outcome is unknown; ${id} is ${s.status}`);
  const { ran, lines } = tries(run, id);
  if (ran >= MAX_ATTEMPTS && !o.beyondLimit)
    throw new Error(`${id} has been tried ${ran} times without finishing; stopping here for the user to decide:\n${lines.join("\n")}\nRead why it keeps failing and fix the cause, or change the task in a new run. Only if the user wants one more attempt: ${again} --beyond-limit`);
  if (o.beyondLimit && ran < MAX_ATTEMPTS) throw new Error(`--beyond-limit is only for a step already tried ${MAX_ATTEMPTS} times; ${id} was tried ${ran}`);

  // Where the new attempt works.
  let plan: { from?: "start" | "last"; source?: Source; hadWorktree?: boolean } = {};
  const inPlace = observedProject(run, step);
  if (inPlace) {
    if (o.from !== "last") throw new Error(`${id} works directly in ${inPlace}, which sflow never resets. Review what is there now, then go on from it with: ${again} --from last`);
    plan = { from: "last" };
  } else if (step.policy === "workspace-write") plan = await worktreeSource(run, step, o.from ?? "start", again);
  else if (o.from) throw new Error(`--from is only for steps that write; ${id} does not`);

  if (isNative(step) && !step.session && !await sessionGone(run, id, runtime, processes)) {
    await runtime.stop(run, id);
    if (!await sessionGone(run, id, runtime, processes)) throw new Error(`${id}'s session could not be ended; not retrying`);
    // Taken after the worker is gone, so its last edits are in the copy.
    if (plan.from === "last" && !inPlace) plan = await worktreeSource(run, step, "last", again);
  }
  return plan;
}
async function worktreeSource(run: Run, step: Step, from: "start" | "last", again: string): Promise<{ from: "start" | "last"; source: Source; hadWorktree: boolean }> {
  const s = run.steps[step.id], root = workspaceRoot(run.workflow.steps, step), wt = join(run.dir, root, "worktree"), hadWorktree = existsSync(wt);
  if (hadWorktree && (await git(wt, ["ls-files", "--stage"])).split("\n").some(l => l.startsWith("160000 "))) throw new Error(`${wt} contains submodules, which git cannot move aside; start a new run`);
  if (from === "last") {
    if (!hadWorktree) throw new Error(`${wt} is gone, so there are no edits to go on from`);
    const f = await freeze(wt, join(run.dir, "objects"));
    return { from, hadWorktree, source: { head: f.head, commit: f.commit, tree: f.tree } };
  }
  let source = s.start;
  if (!source && root === step.id) {
    // Recorded before 0.10.0: the branch's first reflog entry is the commit it was created from.
    const log = (await command(["git", "-C", step.cwd, "log", "-g", "--format=%H", `refs/heads/sflow/${run.id}/${root}`, "--"])).stdout.trim().split("\n").filter(Boolean);
    if (log.length) source = { head: log.at(-1)! };
    else if (s.startedAt === undefined && !hadWorktree) source = { head: await git(step.cwd, ["rev-parse", "--verify", "HEAD^{commit}"]) };
  }
  if (!source) throw new Error(`sflow has no copy of the files ${step.id} started from (${s.startError ?? "the step began under an older sflow"}). Go on from the previous attempt's files instead: ${again} --from last`);
  return { from, hadWorktree, source };
}

export interface RetryReport { step: string; attempt: number; from?: "start" | "last"; kept: AttemptRecord; warnings: string[]; asksAgain: string[] }
// The caller holds the run's driver lock and has loaded the record under it.
export async function retryStep(run: Run, id: string, o: RetryOptions, runtime: SessionRuntime, processes?: () => Promise<string>): Promise<RetryReport> {
  const finished = await finishRetries(run);
  const resumed = finished.find(r => r.step === id);
  if (resumed) return resumed; // this very retry was interrupted; its first options stand
  const step = stepOf(run, id), s = run.steps[id], unknown = s.status === "uncertain" || (!s.result && s.startedAt !== undefined && isNative(step));
  const plan = await admit(run, step, o, runtime, processes);
  // Durable before the first file moves. Version 6 makes an older sflow refuse the record instead of
  // reading a retried step as a first attempt.
  s.retry = { attempt: attemptOf(s), ...plan, ...(o.note ? { note: o.note } : {}), ...(o.inspected ? { inspected: o.inspected } : {}) };
  if (run.version < 6) run.version = 6;
  saveRun(run);
  const report = await finishRetry(run, step);
  if (unknown) report.warnings.push(MAY_REPEAT);
  return report;
}
// Completes retries a crash interrupted. Every part looks at what is already there, so it can be
// repeated from any point; the new attempt becomes runnable only in the last, single write.
export async function finishRetries(run: Run): Promise<RetryReport[]> {
  const reports: RetryReport[] = [];
  for (const step of run.workflow.steps) if (run.steps[step.id].retry) reports.push(await finishRetry(run, step));
  return reports;
}
async function finishRetry(run: Run, step: Step): Promise<RetryReport> {
  const id = step.id, s = run.steps[id], intent = s.retry!, n = intent.attempt;
  const dir = join(run.dir, id), kept = `${dir}.${n}`, root = workspaceRoot(run.workflow.steps, step);
  const wt = join(run.dir, root, "worktree"), oldWt = join(kept, "worktree"), branch = `sflow/${run.id}/${root}`, oldBranch = `sflow/${run.id}/${id}.${n}`;
  mkdirSync(kept, { recursive: true, mode: 0o700 });
  if (intent.source) {
    if (intent.hadWorktree && !existsSync(oldWt)) await git(step.cwd, ["worktree", "move", wt, oldWt]);
    // git moves the directory first and its own record of it second; repair completes a move cut in between.
    if (existsSync(oldWt)) await git(step.cwd, ["worktree", "repair", oldWt]);
    if (!await gitOk(step.cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${oldBranch}`]) && await gitOk(step.cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]))
      await git(step.cwd, ["branch", "-m", branch, oldBranch]);
  }
  if (existsSync(dir)) for (const name of readdirSync(dir)) if (name !== "worktree" && !existsSync(join(kept, name))) renameSync(join(dir, name), join(kept, name));
  for (const [from, to] of [["before", "before"], ["after", "after"], ["delta.patch", "delta.patch"], ["dependencies.json", "dependencies.json"]])
    if (existsSync(join(run.dir, `${id}-${from}`)) && !existsSync(join(kept, to))) renameSync(join(run.dir, `${id}-${from}`), join(kept, to));
  if (intent.source) await layOut(run, step, wt, branch, intent.source);

  const record: AttemptRecord = { attempt: n, status: s.status, session: s.session, dir: kept,
    ...pick(s, ["actor", "startedAt", "finishedAt", "error", "result", "host"]), ...(s.job ? { jobId: s.job.id } : {}),
    ...(intent.source && existsSync(oldWt) ? { worktree: oldWt, branch: oldBranch } : {}),
    ...(s.baseline ? { baseline: join(kept, "before") } : {}), ...(s.observedEnd ? { observedEnd: join(kept, "after") } : {}),
    ...(s.retried ?? {}), ...(intent.inspected ? { inspected: intent.inspected } : {}) };
  const next = n + 1, session = `sf-${id}_${next}`, members = !isNative(step) ? [] : sessionMembers(run, step);
  // Rounds after this one continue the new session; rounds before it are over, and so is theirs.
  const later = members.filter(m => m.id !== id && dependsOn(run, m, id));
  for (const m of members) if (!later.includes(m)) run.steps[m.id].lifecycle = "closed";
  for (const m of later) Object.assign(run.steps[m.id], { session, lead: id });
  run.steps[id] = { status: "pending", token: randomBytes(24).toString("hex"), session, attempt: next, attempts: [...(s.attempts ?? []), record],
    ...(!isNative(step) ? {} : { lead: id }),
    ...(s.start ? { start: s.start } : intent.from === "start" && intent.source ? { start: intent.source } : {}),
    ...(!s.start && intent.from === "last" ? { startError: s.startError ?? "the step began under an older sflow" } : {}),
    ...(intent.source ? { prepared: true } : {}), ...(intent.from === "last" && !intent.source ? { acceptCheckout: true } : {}),
    ...(intent.from || intent.note ? { retried: { ...(intent.from ? { from: intent.from } : {}), ...(intent.note ? { note: intent.note } : {}) } } : {}) };
  // In the same write, so the new attempt can never start on the approval the old one used up.
  if (s.again) run.steps[id].again = s.again;
  const asksAgain = reopenApprovals(run, step, s, intent.note);
  for (const other of run.workflow.steps) {
    const o = run.steps[other.id];
    if (o.status === "blocked" && o.startedAt === undefined && (o.error === SLOTS_BLOCKED || (o.error === DEPENDENCY_BLOCKED && dependsOn(run, other, id)))) { o.status = "pending"; delete o.error; }
  }
  run.status = "running"; saveRun(run);
  return { step: id, attempt: next, from: intent.from, kept: record, warnings: [], asksAgain };
}
// The new worktree, at the path the old one had: earlier results and later prompts name that path.
async function layOut(run: Run, step: Step, wt: string, branch: string, source: Source) {
  const priv = join(run.dir, "objects"), tree = source.tree ?? await git(step.cwd, ["rev-parse", `${source.head}^{tree}`]);
  if (existsSync(wt)) {
    // Left by an interrupted run of this function; no worker has been in it. The old one is already aside.
    const whole = await freeze(wt, priv).then(f => f.tree === tree && f.head === source.head, () => false);
    if (whole) return;
    if (!await gitOk(step.cwd, ["worktree", "remove", "--force", wt])) rmSync(wt, { recursive: true, force: true });
  }
  mkdirSync(join(wt, ".."), { recursive: true, mode: 0o700 });
  // --force: git may still list the interrupted one at this path. The branch was renamed above.
  await git(step.cwd, ["worktree", "add", "--quiet", "--force", "-B", branch, wt, source.head]);
  if (source.commit) {
    // Uncommitted work comes back as uncommitted: files change, the worktree's own index does not.
    const index = await git(wt, ["rev-parse", "--git-path", "index"]), copy = join(priv, `retry-index-${step.id}`);
    copyFileSync(isAbsolute(index) ? index : resolve(wt, index), copy);
    try { await git(wt, ["read-tree", "-m", "-u", source.head, source.commit], { ...await privateEnv(wt, priv), GIT_INDEX_FILE: copy }); }
    finally { rmSync(copy, { force: true }); rmSync(`${copy}.lock`, { force: true }); }
  }
  const got = (await freeze(wt, priv)).tree;
  if (got !== tree) throw new Error(`the restored files in ${wt} do not match the snapshot (${got}, expected ${tree}); nothing was started`);
}
function dependsOn(run: Run, step: Step, id: string, seen = new Set<string>()): boolean {
  return step.dependsOn.some(d => d === id || (!seen.has(d) && (seen.add(d), dependsOn(run, run.workflow.steps.find(s => s.id === d)!, id, seen))));
}
function pick<K extends keyof StepState>(s: StepState, keys: K[]): Pick<StepState, K> {
  return Object.fromEntries(keys.filter(k => s[k] !== undefined).map(k => [k, s[k]])) as Pick<StepState, K>;
}
export function describeRetry(run: Run, r: RetryReport): string[] {
  return [`${r.step}: attempt ${r.attempt} starts; finished steps are kept`,
    `  attempt ${r.kept.attempt} (${r.kept.status}) is kept in ${r.kept.dir}${r.kept.branch ? `, branch ${r.kept.branch}` : ""}`,
    ...(r.from === "start" ? ["  it works in a new copy of the files as they were before the step first began"] : r.from === "last" ? [r.kept.worktree ? "  it works in a new copy that includes the previous attempt's edits" : "  it continues in your checkout as it is now"] : []),
    ...r.asksAgain.map(a => `  ${a}: the user is asked again first; an approval covers one execution, and ${r.step} had already started`),
    ...r.warnings.map(w => `  warning: ${w}`)];
}
