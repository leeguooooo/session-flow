import { test, expect, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkflow } from "../src/config";
import { createRun, loadRun, lockRun, saveRun } from "../src/store";
import { tick, isTask, parseBody } from "../src/engine";
import { eventProof } from "../src/protocol";
import { executed } from "../src/human";
import { finishRetries, retryStep, sessionGone, type RetryOptions } from "../src/retry";
import { workerReport, workerTask } from "../src/worker";
import { reviewRun, renderReview } from "../src/review";
import { TmuxRuntime } from "../src/runtime";
import { HostRouter } from "../src/hostrun";
import { tmuxTest } from "./tmux";
import type { Message, Run, SessionRuntime, Step, Transport } from "../src/types";

const dirs: string[] = [], CLI = join(import.meta.dir, "../src/cli.ts"), oldPath = process.env.PATH;
afterEach(() => { process.env.PATH = oldPath; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); for (const k of ["SFLOW_HOME", "SFLOW_RUN_ID", "SFLOW_STEP_ID", "SFLOW_TOKEN"]) delete process.env[k]; });
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" });
  if (r.status) throw new Error(r.stderr); return r.stdout.trim();
};
function setup(steps: object[], concurrency = 3) {
  const home = mkdtempSync(join(tmpdir(), "sf-retry-")); dirs.push(home); process.env.SFLOW_HOME = join(home, "state");
  const project = join(home, "project"); mkdirSync(project); git(project, "init", "-q");
  writeFileSync(join(project, "a.txt"), "base\n"); writeFileSync(join(project, "gone.txt"), "x\n"); writeFileSync(join(project, ".gitignore"), "ignored\n");
  git(project, "add", "."); git(project, "commit", "-qm", "fixture");
  const run = createRun(parseWorkflow({ version: 1, name: "retry", concurrency, steps: steps.map(s => ({ cwd: project, agent: "codex", prompt: "task", ...s })) }, home));
  dirs.push(join(run.socket, "..")); return { run, project, home };
}
class Channel implements Transport {
  rows: Message[] = []; actor = "codex-12345678";
  async whoami() { return this.actor; }
  async read() { return this.rows; }
  async send(_c: string, body: unknown, from: string) { this.rows.push({ seq: this.rows.length + 1, from, body: JSON.stringify(body) }); }
  report(run: Run, id: string, status: string, actor: string, token = run.steps[id].token, result: object = { summary: `${id} ${status}` }) {
    const e = { type: "sflow.worker" as const, version: 1 as const, runId: run.id, stepId: id, actor, status: status as "done", ...(status === "accepted" ? {} : { result: { status, ...result } }) };
    this.rows.push({ seq: this.rows.length + 1, from: actor, body: JSON.stringify({ ...e, proof: eventProof(e, token) }) });
  }
  tasks(run: Run, id: string) { return this.rows.map(parseBody).filter((e: any) => e?.type === "sflow.task" && e.stepId === id && e.runId === run.id) as any[]; }
}
// The real worktree and wrapper code; only tmux is replaced, by a set of live session names.
class Runtime extends TmuxRuntime {
  live = new Set<string>(); started: string[] = [];
  constructor(home: string) {
    const fake = join(home, "tmux"); writeFileSync(fake, "#!/bin/sh\nexit 0\n"); chmodSync(fake, 0o700); super(["/bin/true"], fake);
  }
  override async exists(r: Run, id: string) { return this.live.has(r.steps[id].session); }
  override async create(r: Run, s: Step) { await super.create(r, s); this.live.add(r.steps[s.id].session); this.started.push(r.steps[s.id].session); }
  override async continue(r: Run, s: Step) { await super.continue(r, s); this.started.push(`+${r.steps[s.id].session}`); }
  override async stop(r: Run, id: string) { this.live.delete(r.steps[id].session); }
}
const none = async () => "";
const actor = (n: number) => `codex-${String(n).repeat(8)}`;
async function finish(run: Run, rt: SessionRuntime, ch: Channel, id: string, status: string, by: string, result?: object) {
  ch.report(run, id, "accepted", by); ch.report(run, id, status, by, undefined, result); await tick(run, rt, ch);
}
const retry = (run: Run, id: string, rt: SessionRuntime, o: RetryOptions = {}) => retryStep(run, id, o, rt, none);
const write = { policy: "workspace-write", worktree: true };

test("a failed step runs again in its run: finished steps stay, dependents go on, the old attempt is kept", async () => {
  const { run, home } = setup([{ id: "plan" }, { id: "check", dependsOn: ["plan"] }, { id: "sum", dependsOn: ["check"] }]), rt = new Runtime(home), ch = new Channel();
  await tick(run, rt, ch); await finish(run, rt, ch, "plan", "done", actor(1));
  const token = run.steps.check.token, before = structuredClone(run.steps.plan);
  await finish(run, rt, ch, "check", "failed", actor(2));
  await tick(run, rt, ch); expect([run.status, run.steps.sum.status]).toEqual(["blocked", "blocked"]);
  const report = await retry(run, "check", rt, { note: "the service is up again" });
  expect(report.kept).toMatchObject({ attempt: 1, status: "failed", actor: actor(2) });
  expect(run.version).toBe(6); expect(run.steps.check).toMatchObject({ status: "pending", attempt: 2 }); expect(run.steps.check.token).not.toBe(token);
  await tick(run, rt, ch); expect(run.steps.check.status).toBe("starting");
  expect(rt.started).toEqual(["sf-plan", "sf-check", "sf-check_2"]);
  // Late words from the old attempt, under its own token or from its own session, count for nothing.
  ch.report(run, "check", "done", actor(2), token); ch.report(run, "check", "accepted", actor(2)); ch.report(run, "check", "done", actor(2));
  await tick(run, rt, ch); expect(run.steps.check.status).toBe("starting");
  const tasks = ch.tasks(run, "check"); expect(tasks.map(t => t.attempt)).toEqual([undefined, 2]);
  expect(tasks[1].retry).toMatchObject({ note: "the service is up again", previous: { status: "failed", summary: "check failed" } });
  expect(existsSync(join(run.dir, "check.1", "worker"))).toBe(true); expect(existsSync(join(run.dir, "check", "worker"))).toBe(false);
  expect(readFileSync(join(run.dir, "check", "worker-2"), "utf8")).toContain(run.steps.check.token);
  await finish(run, rt, ch, "check", "done", actor(3)); await finish(run, rt, ch, "sum", "done", actor(4));
  expect(run.status).toBe("done"); expect({ ...run.steps.plan, lifecycle: 0 }).toEqual({ ...before, lifecycle: 0 } as any); expect(ch.tasks(run, "plan").length).toBe(1);
  expect(renderReview(await reviewRun(run, rt)).join("\n")).toContain("attempt 1: failed — check failed; kept in");
});
test("the worker helper serves only the current attempt, and not to the session that ran the last one", async () => {
  const { run, home } = setup([{ id: "a" }]), rt = new Runtime(home), ch = new Channel(); await tick(run, rt, ch);
  const old = run.steps.a.token; process.env.SFLOW_RUN_ID = run.id; process.env.SFLOW_STEP_ID = "a"; process.env.SFLOW_TOKEN = old;
  await workerTask(ch); await workerReport(ch, { status: "failed", summary: "no" }); await tick(run, rt, ch);
  await retry(run, "a", rt); await tick(run, rt, ch);
  await expect(workerReport(ch, { status: "done", summary: "late" })).rejects.toThrow("invalid worker capability");
  process.env.SFLOW_TOKEN = run.steps.a.token; await expect(workerTask(ch)).rejects.toThrow("earlier attempt");
  ch.actor = actor(9); expect((await workerTask(ch) as any).attempt).toBe(2);
  await workerReport(ch, { status: "done", summary: "yes" }); await tick(run, rt, ch); expect(run.status).toBe("done");
});
test("what may be retried: a known end, a session that is gone, and an unknown outcome only after a look", async () => {
  const { run, home } = setup([{ id: "a", readyTimeoutSeconds: 5 }, { id: "b", dependsOn: ["a"] }]), rt = new Runtime(home), ch = new Channel(); await tick(run, rt, ch);
  await expect(retry(run, "a", rt)).rejects.toThrow("sflow resume");
  await expect(retry(run, "zz", rt)).rejects.toThrow("no step zz");
  run.steps.a.startedAt = Date.now() - 6000; await tick(run, rt, ch); expect(run.steps.a.status).toBe("blocked");
  await expect(retry(run, "b", rt)).rejects.toThrow("waits for a (blocked)");
  await expect(retry(run, "a", rt)).rejects.toThrow("--stop-worker"); expect(rt.live.size).toBe(1);
  expect(run.steps.a.retry).toBeUndefined(); expect(run.version).toBe(2);
  const forced = await retry(run, "a", rt, { stopWorker: true }); expect(rt.live.size).toBe(0); expect(forced.warnings.join()).toContain("may do that again");
  await tick(run, rt, ch); rt.live.clear(); await tick(run, rt, ch); expect(run.steps.a.status).toBe("uncertain");
  await expect(retry(run, "a", rt)).rejects.toThrow("--inspected"); await expect(retry(run, "a", rt, { stopWorker: true })).rejects.toThrow("--inspected");
  const o = { inspected: "it crashed before doing anything" };
  // Absence that cannot be confirmed counts as present.
  await expect(retryStep(run, "a", o, rt, async () => `tmux -S ${run.socket} new-session`)).rejects.toThrow("still open");
  await expect(retryStep(run, "a", o, rt, async () => { throw new Error("no ps"); })).rejects.toThrow("cannot tell whether");
  const broken = Object.create(rt, { exists: { value: async () => { throw new Error("tmux broke"); } } });
  await expect(retryStep(run, "a", o, broken, none)).rejects.toThrow("cannot tell whether");
  expect(run.steps.a.status).toBe("uncertain");
  const r = await retry(run, "a", rt, o); expect(r.kept.inspected).toBe(o.inspected); expect(r.warnings.join()).toContain("may do that again");
  writeFileSync(join(run.dir, "cancel.request"), "x"); run.steps.a.status = "failed"; await expect(retry(run, "a", rt)).rejects.toThrow("stopped");
});
test("after three attempts it stops for the user; each further one is asked for by itself", async () => {
  const { run, home } = setup([{ id: "a" }]), rt = new Runtime(home), ch = new Channel(); await tick(run, rt, ch);
  await finish(run, rt, ch, "a", "failed", actor(1), { summary: "reason one" });
  await expect(retry(run, "a", rt, { beyondLimit: true })).rejects.toThrow("only for a step already tried 3 times");
  for (const n of [2, 3]) { await retry(run, "a", rt); await tick(run, rt, ch); await finish(run, rt, ch, "a", "failed", actor(n), { summary: `reason ${n}` }); }
  const refusal = await retry(run, "a", rt).then(() => "", e => e.message);
  for (const part of ["tried 3 times", "attempt 1 failed: reason one", "attempt 3 failed: reason 3", "--beyond-limit", "user"]) expect(refusal).toContain(part);
  await retry(run, "a", rt, { beyondLimit: true }); await tick(run, rt, ch); await finish(run, rt, ch, "a", "failed", actor(4));
  await expect(retry(run, "a", rt)).rejects.toThrow("tried 4 times");
});
test("a write step starts over in a new copy at the same path; its old edits stay on their own branch", async () => {
  const { run, project, home } = setup([{ id: "impl", ...write }]), rt = new Runtime(home), ch = new Channel(); await tick(run, rt, ch);
  const wt = join(run.dir, "impl", "worktree"), head = git(project, "rev-parse", "HEAD");
  writeFileSync(join(wt, "a.txt"), "half\n"); writeFileSync(join(wt, "new.txt"), "half new\n");
  writeFileSync(join(project, "a.txt"), "later\n"); git(project, "commit", "-qam", "project moves on");
  await finish(run, rt, ch, "impl", "failed", actor(1)); const status = git(project, "status", "--porcelain"), r = await retry(run, "impl", rt);
  expect(r.from).toBe("start"); expect(git(wt, "rev-parse", "HEAD")).toBe(head); expect(git(wt, "status", "--porcelain")).toBe("");
  expect(git(wt, "branch", "--show-current")).toBe(`sflow/${run.id}/impl`);
  const old = join(run.dir, "impl.1", "worktree"); expect(r.kept).toMatchObject({ worktree: old, branch: `sflow/${run.id}/impl.1` });
  expect(readFileSync(join(old, "a.txt"), "utf8")).toBe("half\n"); expect(git(old, "status", "--porcelain")).toContain("?? new.txt"); expect(git(old, "branch", "--show-current")).toBe(`sflow/${run.id}/impl.1`);
  expect(git(project, "status", "--porcelain")).toBe(status);
  await tick(run, rt, ch); expect(run.steps.impl).toMatchObject({ status: "starting", cwd: wt });
  // --from last carries edits over without touching the original.
  writeFileSync(join(wt, "a.txt"), "second\n"); rmSync(join(wt, "gone.txt")); writeFileSync(join(wt, "n2.txt"), "n2\n"); writeFileSync(join(wt, "ignored"), "i");
  await finish(run, rt, ch, "impl", "blocked", actor(2)); await retry(run, "impl", rt, { from: "last" });
  expect(git(wt, "status", "--porcelain").split("\n").map(l => l.trim()).sort()).toEqual(["?? n2.txt", "D gone.txt", "M a.txt"]);
  expect(existsSync(join(wt, "ignored"))).toBe(false); expect(existsSync(join(run.dir, "impl.2", "worktree", "ignored"))).toBe(true);
  // And a later one can still go back to the very beginning.
  await tick(run, rt, ch); await finish(run, rt, ch, "impl", "failed", actor(3)); await retry(run, "impl", rt, { beyondLimit: true }); expect(git(wt, "status", "--porcelain")).toBe("");
});
const rounds = [{ id: "impl", ...write }, { id: "review", dependsOn: ["impl"] }, { id: "fix", policy: "workspace-write", workspace: "impl", reuseSession: "impl", dependsOn: ["review"] },
  { id: "fix-2", policy: "workspace-write", workspace: "impl", reuseSession: "impl", dependsOn: ["fix"] }];
async function toFix() {
  const f = setup(rounds), rt = new Runtime(f.home), ch = new Channel(), wt = join(f.run.dir, "impl", "worktree"); await tick(f.run, rt, ch);
  writeFileSync(join(wt, "a.txt"), "implemented\n"); writeFileSync(join(wt, "new.txt"), "implemented\n");
  await finish(f.run, rt, ch, "impl", "done", actor(1)); await finish(f.run, rt, ch, "review", "done", actor(2));
  return { ...f, rt, ch, wt };
}
test("a failed fix goes back to the implementer's uncommitted work, in a new session later rounds continue", async () => {
  const { run, project, rt, ch, wt } = await toFix(); expect(rt.started.at(-1)).toBe("+sf-impl");
  const objects = git(project, "count-objects");
  writeFileSync(join(wt, "a.txt"), "broken\n"); rmSync(join(wt, "new.txt")); writeFileSync(join(wt, "mess.txt"), "mess\n");
  await finish(run, rt, ch, "fix", "failed", actor(1)); await retry(run, "fix", rt);
  expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("implemented\n"); expect(readFileSync(join(wt, "new.txt"), "utf8")).toBe("implemented\n"); expect(existsSync(join(wt, "mess.txt"))).toBe(false);
  expect(readFileSync(join(run.dir, "fix.1", "worktree", "mess.txt"), "utf8")).toBe("mess\n"); expect(existsSync(join(run.dir, "impl", "worker"))).toBe(true);
  expect(git(project, "count-objects")).toBe(objects); // snapshots live with the run, not in the project
  await tick(run, rt, ch); expect(rt.started.at(-1)).toBe("sf-fix_2"); expect(run.steps.impl.lifecycle).toBe("closed");
  await finish(run, rt, ch, "fix", "done", actor(3)); expect(rt.started.at(-1)).toBe("+sf-fix_2"); expect(run.steps["fix-2"].status).toBe("starting");
  ch.report(run, "fix-2", "accepted", actor(1)); await tick(run, rt, ch); expect(run.steps["fix-2"].status).toBe("starting"); // not the original session
  await finish(run, rt, ch, "fix-2", "done", actor(3)); expect(run.status).toBe("done"); expect(rt.live.size).toBe(0);
});
test("without a snapshot the step still runs, and a retry can only go on from the last files", async () => {
  const { run, rt, ch } = await toFix();
  delete run.steps.fix.start; run.steps.fix.startError = "disk full"; await finish(run, rt, ch, "fix", "failed", actor(1));
  await expect(retry(run, "fix", rt)).rejects.toThrow("disk full"); expect(run.steps.fix.retry).toBeUndefined();
  await retry(run, "fix", rt, { from: "last" }); await tick(run, rt, ch); expect(run.steps.fix.status).toBe("starting"); expect(run.steps.fix.start).toBeUndefined();
});
test("a snapshot that fails does not stop the step", async () => {
  const f = setup(rounds), rt = new Runtime(f.home), ch = new Channel(); await tick(f.run, rt, ch);
  writeFileSync(join(f.run.dir, "objects"), "not a directory"); await finish(f.run, rt, ch, "impl", "done", actor(1)); await finish(f.run, rt, ch, "review", "done", actor(2));
  expect(f.run.steps.fix.status).toBe("starting"); expect(f.run.steps.fix.startError).toBeTruthy();
});
test("a session that could not be prepared is told apart from one that was asked for", async () => {
  const { run, home } = setup([{ id: "bad", ...write }, { id: "good" }]), rt = new Runtime(home); mkdirSync(join(run.dir, "bad", "worktree"), { recursive: true });
  await tick(run, rt, new Channel()); const [bad, good] = run.workflow.steps;
  expect(run.steps.bad).toMatchObject({ status: "uncertain", uncertainty: "launch" }); expect(executed(bad, run.steps.bad)).toBe(false);
  expect(run.steps.good.status).toBe("starting"); expect(executed(good, run.steps.good)).toBe(true); expect(loadRun(run.id).steps.good.launchedAt).toBeGreaterThan(0);
  // tmux was asked and failed: it may have started something, so this one counts.
  expect(executed(good, { ...run.steps.good, status: "uncertain", uncertainty: "launch" })).toBe(true);
});
test("a run recorded by 0.9 can be read and retried from its branch's first commit", async () => {
  const { run, project, home } = setup([{ id: "impl", ...write }]), rt = new Runtime(home), ch = new Channel(); await tick(run, rt, ch);
  delete run.steps.impl.start; const head = git(project, "rev-parse", "HEAD"), wt = join(run.dir, "impl", "worktree");
  writeFileSync(join(wt, "a.txt"), "committed by the worker\n"); git(wt, "commit", "-qam", "against the rules");
  await finish(run, rt, ch, "impl", "failed", actor(1)); expect(loadRun(run.id).version).toBe(2);
  await retry(run, "impl", rt); expect(git(wt, "rev-parse", "HEAD")).toBe(head); expect(readFileSync(join(run.dir, "impl.1", "worktree", "a.txt"), "utf8")).toContain("committed by");
  expect(loadRun(run.id).version).toBe(6);
});
test("a checkout edited in place is never reset: going on from it must be asked for", async () => {
  const { run, project, home } = setup([{ id: "impl", policy: "workspace-write", inPlace: true }]), rt = new Runtime(home), ch = new Channel(); await tick(run, rt, ch);
  writeFileSync(join(project, "a.txt"), "half\n"); await finish(run, rt, ch, "impl", "failed", actor(1));
  await expect(retry(run, "impl", rt)).rejects.toThrow("never resets"); writeFileSync(join(project, "a.txt"), "fixed by hand\n");
  await retry(run, "impl", rt, { from: "last" }); await tick(run, rt, ch);
  expect(run.steps.impl.status).toBe("starting"); expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("fixed by hand\n"); expect(existsSync(join(run.dir, "impl.1", "before", "snapshot.json"))).toBe(true);
  await finish(run, rt, ch, "impl", "done", actor(2)); expect(run.status).toBe("done");
});
test("a retry cut off at any point is finished by the next one: no edits lost, one new session", async () => {
  const states: ((c: { run: Run; project: string; wt: string; kept: string; branch: string }) => void)[] = [
    () => {}, // only the intent was saved
    ({ kept }) => mkdirSync(kept),
    ({ project, wt, kept }) => { mkdirSync(kept); git(project, "worktree", "move", wt, join(kept, "worktree")); },
    // git renamed the directory but not yet its own record of it
    ({ wt, kept }) => { mkdirSync(kept); spawnSync("mv", [wt, join(kept, "worktree")]); },
    ({ project, wt, kept, branch }) => { mkdirSync(kept); git(project, "worktree", "move", wt, join(kept, "worktree")); git(project, "branch", "-m", branch, `${branch.replace(/impl$/, "fix")}.1`); },
    // the new copy exists without the restored files, or only as a directory
    ({ project, wt, kept, branch }) => { mkdirSync(kept); git(project, "worktree", "move", wt, join(kept, "worktree")); git(project, "branch", "-m", branch, `${branch.replace(/impl$/, "fix")}.1`); git(project, "worktree", "add", "-q", "-b", branch, wt, "HEAD"); },
    ({ project, wt, kept, branch }) => { mkdirSync(kept); git(project, "worktree", "move", wt, join(kept, "worktree")); git(project, "branch", "-m", branch, `${branch.replace(/impl$/, "fix")}.1`); mkdirSync(wt); writeFileSync(join(wt, "part"), ""); },
  ];
  for (const [i, cut] of states.entries()) {
    const { run, project, rt, ch, wt } = await toFix();
    writeFileSync(join(wt, "a.txt"), "broken\n"); await finish(run, rt, ch, "fix", "failed", actor(1)); await rt.stop(run, "fix");
    run.steps.fix.retry = { attempt: 1, from: "start", source: run.steps.fix.start, hadWorktree: true, note: "first" }; run.version = 6; saveRun(run);
    cut({ run, project, wt, kept: join(run.dir, "fix.1"), branch: `sflow/${run.id}/impl` });
    const again = loadRun(run.id);
    // resume and retry share this path; a second retry does not add a third attempt
    if (i % 2) await finishRetries(again); else expect((await retry(again, "fix", rt)).attempt).toBe(2);
    expect(again.steps.fix.attempts?.length).toBe(1); expect(again.steps.fix.retry).toBeUndefined();
    expect(readFileSync(join(run.dir, "fix.1", "worktree", "a.txt"), "utf8")).toBe("broken\n"); expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("implemented\n"); expect(readFileSync(join(wt, "new.txt"), "utf8")).toBe("implemented\n");
    const listed = git(project, "worktree", "list", "--porcelain"); for (const p of [join("fix.1", "worktree"), join("impl", "worktree")]) expect(listed.split("\n").filter(l => l.startsWith("worktree ") && l.endsWith(p)).length).toBe(1);
    expect(git(join(run.dir, "fix.1", "worktree"), "branch", "--show-current")).toBe(`sflow/${run.id}/fix.1`);
    const from = rt.started.length; await tick(again, rt, ch); await tick(again, rt, ch); expect(rt.started.slice(from)).toEqual(["sf-fix_2"]); expect(ch.tasks(run, "fix").length).toBe(2);
  }
}, 120_000);
test("two retries at once: one gets the lock; a worker may not retry; an older sflow would refuse the record", async () => {
  const { run, home } = setup([{ id: "a" }]), rt = new Runtime(home), ch = new Channel(); await tick(run, rt, ch); await finish(run, rt, ch, "a", "failed", actor(1)); rt.live.clear(); saveRun(run);
  const env = { ...process.env, SFLOW_OCS_BIN: join(home, "ocs"), SFLOW_TMUX_BIN: join(home, "tmux"), SFLOW_VIEW: "none" }; writeFileSync(env.SFLOW_OCS_BIN, "#!/bin/sh\necho '[]'\n"); chmodSync(env.SFLOW_OCS_BIN, 0o700);
  const cli = (extra: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
  const unlock = lockRun(run), busy = cli({}, "retry", run.id, "a"); unlock();
  expect(busy.status).toBe(1); expect(busy.stderr).toContain("already driven by pid"); expect(loadRun(run.id).steps.a.attempt).toBeUndefined();
  expect(cli({ SFLOW_TOKEN: "t", SFLOW_STEP_ID: "a" }, "retry", run.id, "a").stderr).toContain("a worker cannot retry steps");
  await retry(run, "a", rt); const status = cli({}, "status", run.id); expect(status.stdout).not.toContain(run.steps.a.token);
  expect(JSON.parse(status.stdout).steps.a.attempts[0]).toMatchObject({ attempt: 1, status: "failed", result: { summary: "a failed" } });
  expect(cli({}, "result", run.id, "a", "--attempt", "1").stdout).toContain("a failed"); expect(cli({}, "result", run.id, "a", "--attempt", "7").stderr).toContain("no attempt 7");
}, 60_000);
test("a missing tmux socket file is not proof that its server is gone", async () => {
  const { run, home } = setup([{ id: "a" }]), rt = new Runtime(home);
  expect(await sessionGone(run, "a", rt, async () => `tmux -S ${run.socket} new`)).toBe(false); expect(await sessionGone(run, "a", rt, none)).toBe(true);
  expect(isTask({ type: "sflow.task", version: 1, runId: run.id, stepId: "a", attempt: 2 }, run, "a")).toBe(false);
});
test("a failed command runs again as a new job on the files as they are now; its first log is kept", async () => {
  const { run, project, home } = setup([{ id: "test", agent: "command", command: ["sh", "-c", "cat a.txt; grep -q fixed a.txt"] }, { id: "after", dependsOn: ["test"] }]);
  const rt = new HostRouter(new TmuxRuntime([process.execPath, CLI], join(home, "no-tmux")), [process.execPath, CLI]), ch = new Channel();
  rt.local.exists = async () => false; rt.local.create = async () => {};
  const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) { await tick(run, rt, ch); await Bun.sleep(50); } };
  await until(() => run.status !== "running"); expect(run.steps.test.status).toBe("failed"); const first = run.steps.test.job!.id;
  await expect(retry(run, "test", rt, { from: "last" })).rejects.toThrow("only for steps that write");
  writeFileSync(join(project, "a.txt"), "fixed\n"); await retry(run, "test", rt);
  await until(() => run.steps.test.status === "done"); expect(run.steps.test.status).toBe("done"); expect(run.steps.test.job!.id).not.toBe(first); expect(run.steps.test.attempts![0].jobId).toBe(first);
  expect(readFileSync(join(run.dir, "test.1", "log.txt"), "utf8")).toBe("base\n"); expect(readFileSync(join(run.dir, "test", "log.txt"), "utf8")).toBe("fixed\n");
  run.steps.test.status = "uncertain"; await expect(retry(run, "test", rt, { inspected: "x" })).rejects.toThrow("cannot be retried");
}, 60_000);
tmuxTest("the retry command drives a real session from failure to done", async () => {
  const { run: unused, project, home } = setup([{ id: "x" }]); rmSync(unused.dir, { recursive: true, force: true });
  const bin = join(home, "bin"), log = join(home, "channel"); mkdirSync(bin); writeFileSync(log, "");
  // A file-backed ocs and an agent that fails until the marker exists.
  writeFileSync(join(bin, "ocs.ts"), `import { appendFileSync, readFileSync } from "node:fs";
const [cmd, , body, flag, as] = process.argv.slice(2), log = ${JSON.stringify(log)};
if (cmd === "whoami") console.log(JSON.stringify({ id: "codex-" + process.env.CODEX_THREAD_ID.slice(0, 8), threadId: process.env.CODEX_THREAD_ID }));
else if (cmd === "send") appendFileSync(log, JSON.stringify({ from: as, body }) + "\\n");
else if (cmd === "read") console.log(JSON.stringify(readFileSync(log, "utf8").split("\\n").filter(Boolean).map((l, i) => ({ seq: i + 1, ...JSON.parse(l) }))));`);
  writeFileSync(join(bin, "ocs"), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, "ocs.ts")}' "$@"\n`);
  writeFileSync(join(bin, "codex"), `#!/bin/sh
[ "$1" = --version ] && { echo "codex 1.0"; exit 0; }
for last; do :; done
export CODEX_THREAD_ID=$(uuidgen | tr A-Z a-z)
w=$(printf '%s' "$last" | sed -n "s/^Session Flow worker. Run '\\([^']*\\)' task once.*/\\1/p")
"$w" task > task.json || exit 1
if [ -e '${home}/ready' ]; then echo good > out.txt; "$w" report done 'made it'; else echo bad > out.txt; "$w" report failed 'not ready'; fi
while :; do sleep 1; done
`);
  for (const f of ["ocs", "codex"]) chmodSync(join(bin, f), 0o700);
  const wf = join(home, "wf.json"); writeFileSync(wf, JSON.stringify({ version: 1, name: "e2e", steps: [{ id: "impl", agent: "codex", cwd: project, prompt: "p", ...write }, { id: "next", agent: "codex", cwd: project, prompt: "n", dependsOn: ["impl"] }] }));
  const env = { ...process.env, PATH: `${bin}:${oldPath}`, SFLOW_OCS_BIN: join(bin, "ocs"), SFLOW_VIEW: "none", SFLOW_NO_UPDATE_CHECK: "1" };
  const cli = async (...args: string[]) => { const p = Bun.spawn([process.execPath, CLI, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" }); const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]); return { code: await p.exited, out, err }; };
  const first = await cli("run", wf); expect(first.code).toBe(2); const id = JSON.parse(first.out.slice(0, first.out.indexOf("}") + 1)).runId as string;
  dirs.push(join(loadRun(id).socket, ".."));
  try {
    expect(first.err).toContain(`sflow retry ${id} impl`); writeFileSync(join(home, "ready"), "");
    const second = await cli("retry", id, "impl", "--note", "it is ready"); expect(second.err).toContain("attempt 2 starts"); expect(second.code).toBe(0);
    const run = loadRun(id); expect(run.status).toBe("done"); expect(readFileSync(join(run.dir, "impl", "worktree", "out.txt"), "utf8")).toBe("good\n"); expect(readFileSync(join(run.dir, "impl.1", "worktree", "out.txt"), "utf8")).toBe("bad\n");
    expect(JSON.parse(readFileSync(join(run.dir, "impl", "worktree", "task.json"), "utf8")).retry.note).toBe("it is ready");
    expect((await cli("logs", id, "impl", "--attempt", "1")).code).toBe(0);
  } finally { spawnSync("tmux", ["-S", loadRun(id).socket, "kill-server"]); }
}, 120_000);
