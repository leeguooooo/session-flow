import { test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardRun, renderBoard } from "../src/board";
import { claim, leaveRequest, pendingChanges, planChange, requestChange, takeChanges, withdraw, type Change } from "../src/changes";
import { parseSteps, parseWorkflow } from "../src/config";
import { DEPENDENCY_BLOCKED, drive, tick } from "../src/engine";
import { approvalLines, decideApproval, loadContent, CHANGED } from "../src/human";
import { eventProof } from "../src/protocol";
import { createRun, loadRun, lockRun, saveRun } from "../src/store";
import type { Message, Run, SessionRuntime, Step, Transport } from "../src/types";

const dirs: string[] = [], CLI = join(import.meta.dir, "../src/cli.ts"), saved = { SFLOW_HOME: process.env.SFLOW_HOME, SFLOW_LANG: process.env.SFLOW_LANG };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
const git = (cwd: string, ...args: string[]) => { const r = spawnSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }); if (r.status) throw new Error(r.stderr); return r.stdout.trim(); };
function setup(steps: object[], concurrency = 4) {
  const home = mkdtempSync(join(tmpdir(), "sf-change-")); dirs.push(home); process.env.SFLOW_HOME = join(home, "state");
  const project = join(home, "project"); mkdirSync(project); git(project, "init", "-q"); writeFileSync(join(project, "a.txt"), "base\n"); git(project, "add", "."); git(project, "commit", "-qm", "fixture");
  const full = (list: object[]) => list.map(s => ({ cwd: project, agent: "codex", prompt: "task", ...s }));
  const run = createRun(parseWorkflow({ version: 1, name: "change", concurrency, steps: full(steps) }, home)); dirs.push(join(run.socket, ".."));
  const add = (...list: object[]): Change => ({ add: { steps: parseSteps(full(list), home) } });
  return { run, project, home, add, full, rt: new Runtime(), ch: new Channel() };
}
class Channel implements Transport {
  rows: Message[] = []; n = 0;
  async whoami() { return "codex-12345678"; } async read() { return this.rows; }
  async send(_c: string, body: unknown, from: string) { this.rows.push({ seq: this.rows.length + 1, from, body: JSON.stringify(body) }); }
  done(run: Run, id: string) { const actor = `codex-${String(++this.n).padStart(8, "0")}`; for (const status of ["accepted", "done"] as const) {
    const e = { type: "sflow.worker" as const, version: 1 as const, runId: run.id, stepId: id, actor, status, ...(status === "done" ? { result: { status, summary: `${id} finished` } } : {}) };
    this.rows.push({ seq: this.rows.length + 1, from: actor, body: JSON.stringify({ ...e, proof: eventProof(e, run.steps[id].token) }) }); } }
}
class Runtime implements SessionRuntime {
  live = new Set<string>(); started: string[] = [];
  async create(r: Run, s: Step) {
    this.live.add(s.id); this.started.push(s.id);
    if (s.worktree) { const wt = join(r.dir, s.id, "worktree"); git(s.cwd, "worktree", "add", "-q", "-b", `sflow/${r.id}/${s.id}`, wt); r.steps[s.id].start = { head: git(s.cwd, "rev-parse", "HEAD") }; r.steps[s.id].cwd = wt; }
  }
  async exists(_: Run, id: string) { return this.live.has(id); } async stop(_: Run, id: string) { this.live.delete(id); }
}
const approve = (run: Run, id: string) => decideApproval(run, run.workflow.steps.find(s => s.id === id)!, run.steps[id].approval!.sha256, { status: "done" });
const impl = { id: "impl", policy: "workspace-write", worktree: true }, ok = { id: "ok", agent: "approval", prompt: "Publish?", dependsOn: ["impl"] }, ship = { id: "ship", agent: "command", command: ["deploy", "prod"], dependsOn: ["ok"] };
const cli = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, SFLOW_NO_UPDATE_CHECK: "1", SFLOW_LANG: "zh", ...env }, encoding: "utf8", timeout: 30_000 });

test("steps join a run under way; what is there keeps its record, and a crash does not add twice", async () => {
  const { run, rt, ch, add } = setup([{ id: "a" }, { id: "b", dependsOn: ["a"] }]);
  await tick(run, rt, ch); ch.done(run, "a"); await tick(run, rt, ch); expect(run.steps.b.status).toBe("starting");
  const old = JSON.stringify([run.workflow.steps, run.steps]), id = leaveRequest(run, add({ id: "c", dependsOn: ["a", "d"] }, { id: "d", dependsOn: ["b"] }));
  // Taken, and the driver died before it did anything.
  expect(claim(run, id)).toBe(true); await takeChanges(run);
  expect(JSON.stringify([run.workflow.steps.slice(0, 2), { a: run.steps.a, b: run.steps.b }])).toBe(old);
  // Written, and the driver died before it cleared the request.
  writeFileSync(join(run.dir, ".changes", `${id}.taken`), JSON.stringify(add({ id: "c" }))); const again = loadRun(run.id); await takeChanges(again);
  expect(again.version).toBe(8); expect(again.workflow.steps.map(s => s.id)).toEqual(["a", "b", "c", "d"]); expect(again.changes!.length).toBe(1); expect(pendingChanges(again)).toEqual([]);
  ch.done(again, "b"); await tick(again, rt, ch); ch.done(again, "d"); await tick(again, rt, ch); ch.done(again, "c"); await tick(again, rt, ch);
  expect(rt.started).toEqual(["a", "b", "d", "c"]); expect(again.status).toBe("done"); expect(() => planChange(again, add({ id: "e" }))).toThrow("has finished");
}, 30_000);
test("a run about to end reads a request that arrived during its last look", async () => {
  const { run, rt, ch, add } = setup([{ id: "a" }]); await tick(run, rt, ch); ch.done(run, "a");
  const read = ch.read.bind(ch); ch.read = async () => { ch.read = read; leaveRequest(run, add({ id: "b", dependsOn: ["a"] })); return read(); };
  await tick(run, rt, ch); expect(run.status).toBe("running"); await tick(run, rt, ch); expect(run.steps.b.status).toBe("starting");
}, 30_000);
test("additions that do not fit are refused whole", async () => {
  const { run, rt, ch, add } = setup([impl, { id: "fix", policy: "workspace-write", workspace: "impl", dependsOn: ["impl"] }, { id: "a" }]);
  await tick(run, rt, ch); ch.done(run, "a"); await tick(run, rt, ch);
  const no = (change: Change, why: string) => expect(() => planChange(run, change)).toThrow(why), w = { policy: "workspace-write", workspace: "impl" };
  no(add({ id: "a" }), "already has a step a"); no(add({ id: "x", dependsOn: ["nope"] }), "unknown dependency"); no(add({ id: "x", dependsOn: ["y"] }, { id: "y", dependsOn: ["x"] }), "cycle");
  no(add({ id: "x", ...w, dependsOn: ["impl"] }), "one must depend on the other"); planChange(run, add({ id: "x", ...w, dependsOn: ["fix"] }));
  run.steps.a.lifecycle = "closed"; no(add({ id: "x", reuseSession: "a", dependsOn: ["a"] }), "already closed");
  run.steps.impl.host = "box"; no(add({ id: "x", ...w, dependsOn: ["fix"] }), "another machine"); delete run.steps.impl.host;
  const before = JSON.stringify(loadRun(run.id)), unlock = lockRun(run); unlock();
  await expect(requestChange(run, add({ id: "good" }, { id: "a" }))).rejects.toThrow("Nothing was changed"); expect(JSON.stringify(loadRun(run.id))).toBe(before); expect(pendingChanges(run)).toEqual([]);
  run.status = "cancelled"; no(add({ id: "x" }), "was stopped");
}, 30_000);
test("only steps that never started can be dropped, together with whatever needs them", async () => {
  const { run, rt, ch, add } = setup([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }, { id: "d" }]); await tick(run, rt, ch);
  const drop = (...steps: string[]): Change => ({ drop: { steps, reason: "not needed" } });
  expect(() => planChange(run, drop("a", "b", "c"))).toThrow("a is starting; only a step that never started"); expect(() => planChange(run, drop("b"))).toThrow("c depends on b"); expect(() => planChange(run, drop("nope"))).toThrow("no step nope");
  run.steps.b.attempt = 2; expect(() => planChange(run, drop("b", "c"))).toThrow("has begun before"); delete run.steps.b.attempt;
  Object.assign(run.steps.a, { status: "failed", result: { status: "failed", summary: "no" } }); await tick(run, rt, ch); expect(run.steps.b.error).toBe(DEPENDENCY_BLOCKED);
  leaveRequest(run, drop("b", "c")); await tick(run, rt, ch); expect(Object.keys(run.steps)).toEqual(["a", "d"]); expect(run.changes![0]).toMatchObject({ reason: "not needed", dropped: [{ step: { id: "b" } }, { step: { id: "c" } }] });
  expect(() => planChange(run, add({ id: "b" }))).toThrow("was dropped from this run");
  const all = setup([{ id: "a" }]); expect(() => planChange(all.run, drop("a"))).toThrow("at least one step");
}, 30_000);
test("steps moved forward get the free slots first, with what they wait for; dependencies and approvals hold", async () => {
  const { run, rt, ch, add } = setup([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e", dependsOn: ["d"] }], 1);
  const first = (...steps: string[]): Change => ({ first: { steps } }); await tick(run, rt, ch); expect(rt.started).toEqual(["a"]);
  expect(() => planChange(run, first("a"))).toThrow("a is starting; only a step that has not started"); expect(() => planChange(run, first("nope"))).toThrow("no step nope");
  leaveRequest(run, first("c")); await tick(run, rt, ch); leaveRequest(run, first("e")); await tick(run, rt, ch);
  expect(run.first).toEqual(["d", "e", "c"]); expect(run.workflow.steps.map(s => s.id)).toEqual(["a", "b", "c", "d", "e"]);
  // Kept in the record, and a dropped step leaves no gap.
  const again = loadRun(run.id); for (const id of ["a", "d", "e", "c", "b"]) { ch.done(again, id); await tick(again, rt, ch); }
  expect(rt.started).toEqual(["a", "d", "e", "c", "b"]); expect(again.status).toBe("done");
  const gated = setup([impl, ok, { id: "note", dependsOn: ["ok"] }, { id: "other", dependsOn: ["ok"] }], 1); await tick(gated.run, gated.rt, gated.ch); gated.ch.done(gated.run, "impl"); await tick(gated.run, gated.rt, gated.ch);
  const sha = gated.run.steps.ok.approval!.sha256; leaveRequest(gated.run, first("other")); await tick(gated.run, gated.rt, gated.ch);
  // The open question is the same question, and nothing went past it.
  expect(gated.run.steps.ok).toMatchObject({ status: "waiting", approval: { sha256: sha } }); expect(gated.rt.started).toEqual(["impl"]);
  approve(gated.run, "ok"); await tick(gated.run, gated.rt, gated.ch); await tick(gated.run, gated.rt, gated.ch); expect(gated.rt.started).toEqual(["impl", "other"]);
}, 30_000);
test("an approval never covers a step its page did not show", async () => {
  const { run, rt, ch, add } = setup([impl, ok, { id: "note", dependsOn: ["ok"] }, { id: "later", dependsOn: ["note"] }]); await tick(run, rt, ch); ch.done(run, "impl"); await tick(run, rt, ch);
  const first = run.steps.ok.approval!.sha256; approve(run, "ok");
  // Typed on the old page while the request was on its way: asked again, now with the new steps, also the indirect one.
  leaveRequest(run, add({ id: "x", dependsOn: ["ok"] }, { id: "y", dependsOn: ["later"] })); await tick(run, rt, ch);
  expect(run.steps.ok).toMatchObject({ status: "waiting", error: CHANGED }); expect(run.steps.ok.approval!.sha256).not.toBe(first); expect(loadContent(run, "ok").next.map(n => n.id)).toEqual(["note", "x", "y"]); expect(rt.started).toEqual(["impl"]);
  leaveRequest(run, { drop: { steps: ["x"] } }); await tick(run, rt, ch); expect(loadContent(run, "ok").next.map(n => n.id)).toEqual(["note", "y"]);
  // A request that changes nothing on the page leaves the question alone.
  const shown = run.steps.ok.approval!.sha256; leaveRequest(run, add({ id: "aside" })); await tick(run, rt, ch); expect(run.steps.ok.approval!.sha256).toBe(shown);
  approve(run, "ok"); await tick(run, rt, ch); expect(run.steps.ok.status).toBe("done"); expect(run.steps.note.status).toBe("starting");
  for (const on of ["ok", "note", "later"]) expect(() => planChange(run, add({ id: "z", dependsOn: [on] }))).toThrow("was decided without it");
  planChange(run, add({ id: "ok-2", agent: "approval", dependsOn: ["later"] }, { id: "z", dependsOn: ["ok-2"] }));
  expect(() => planChange(run, { drop: { steps: ["ok"] } })).toThrow("never started");
  const fresh = setup([impl, ok, ship]); expect(() => planChange(fresh.run, { drop: { steps: ["ok"] } })).toThrow("ship depends on ok");
}, 30_000);
test("files an added step changes after the decision are asked about; those of the approved steps are not", async () => {
  const flow = [impl, ok, { id: "fix", policy: "workspace-write", workspace: "impl", dependsOn: ["ok"] }, { id: "slow", dependsOn: ["ok"] }, { id: "check", dependsOn: ["ok", "fix", "slow"] }];
  const go = async (extra: boolean) => {
    const { run, rt, ch, add } = setup(flow), wt = join(run.dir, "impl", "worktree"); await tick(run, rt, ch); ch.done(run, "impl"); await tick(run, rt, ch);
    approve(run, "ok"); await tick(run, rt, ch); writeFileSync(join(wt, "a.txt"), "fixed\n"); await Bun.sleep(5);
    // Behind an approval of its own, so it may run; the first approval still never showed it.
    if (extra) leaveRequest(run, add({ id: "ok-2", agent: "approval", dependsOn: ["fix"] }, { id: "more", policy: "workspace-write", workspace: "impl", dependsOn: ["ok-2"] }));
    ch.done(run, "fix"); await tick(run, rt, ch);
    if (extra) { expect(run.steps.ok.status).toBe("done"); approve(run, "ok-2"); await tick(run, rt, ch); expect(run.steps.more.status).toBe("starting"); writeFileSync(join(wt, "b.txt"), "more\n"); ch.done(run, "more"); await tick(run, rt, ch); }
    ch.done(run, "slow"); await tick(run, rt, ch); return { run, rt, ch };
  };
  const plain = await go(false); expect([plain.run.steps.ok.status, plain.run.steps.check.status]).toEqual(["done", "starting"]);
  const { run, rt, ch } = await go(true); expect(run.steps.ok).toMatchObject({ status: "waiting", error: CHANGED }); expect(run.steps.check.status).toBe("pending"); expect(loadContent(run, "ok").workspaces[0].changes).toContain("A\tb.txt");
  approve(run, "ok"); await tick(run, rt, ch); expect([run.steps.ok.status, run.steps.check.status]).toEqual(["done", "starting"]);
}, 30_000);
test("a step beside the approval runs, is marked everywhere, and may not copy an approved command", async () => {
  const { run, rt, ch, add } = setup([impl, ok, ship]); await tick(run, rt, ch); ch.done(run, "impl"); await tick(run, rt, ch);
  expect(() => planChange(run, add({ id: "now", agent: "command", command: ["deploy", "prod"], dependsOn: ["impl"] }))).toThrow("same command as ship");
  planChange(run, add({ id: "now", agent: "command", command: ["deploy", "prod"], dependsOn: ["ok"] }));
  leaveRequest(run, add({ id: "tests", agent: "command", command: ["bun", "test"], dependsOn: ["impl"] }, { id: "read", dependsOn: ["impl"] })); const sha = run.steps.ok.approval!.sha256; await tick(run, rt, ch);
  expect(run.steps.ok.approval!.sha256).toBe(sha); const page = approvalLines(run, loadContent(run, "ok"), "1234", "zh").join("\n"); expect(page).toContain("没有经过审批"); expect(page).toContain("bun test"); expect(page).not.toContain("read：");
  const board = { runs: [await boardRun(run, true, { exists: async () => true, waitingOnPrompt: async () => null })], older: 0, unreadable: [] }, text = renderBoard(board, "zh");
  expect(board.runs[0].steps.filter(s => s.noApproval).map(s => s.id)).toEqual(["tests"]); expect(text.filter(l => l.includes("没有经过审批")).length).toBe(1);
  // Also once the approval and what it guarded are gone.
  const gone = setup([impl, ok, ship]); leaveRequest(gone.run, { drop: { steps: ["ship", "ok"] } }); await takeChanges(gone.run);
  expect(() => planChange(gone.run, gone.add({ id: "now", agent: "command", command: ["deploy", "prod"], dependsOn: ["impl"] }))).toThrow("same command as ship");
}, 30_000);
test("a request is either taken or withdrawn, never both", async () => {
  const { run, add } = setup([{ id: "a" }]), one = leaveRequest(run, add({ id: "x" })); expect(withdraw(run, one)).toBe(true); expect(claim(run, one)).toBe(false); await takeChanges(run); expect(run.steps.x).toBeUndefined();
  const two = leaveRequest(run, add({ id: "y" })); expect(claim(run, two)).toBe(true); expect(withdraw(run, two)).toBe(false); await takeChanges(run); expect(run.steps.y.status).toBe("pending");
  // Another process withdraws the same requests, in the opposite direction half of the time.
  const ids = Array.from({ length: 300 }, () => leaveRequest(run, add({ id: "z" }))), list = join(run.dir, "ids.json"), go = join(run.dir, "go");
  writeFileSync(list, JSON.stringify(ids));
  const child = spawn(process.execPath, ["-e", `const { withdraw } = await import(${JSON.stringify(join(import.meta.dir, "../src/changes.ts"))}); const fs = await import("node:fs"); const ids = JSON.parse(fs.readFileSync(${JSON.stringify(list)}, "utf8")); fs.writeFileSync(${JSON.stringify(go)}, ""); console.log(JSON.stringify(ids.filter(id => withdraw({ dir: ${JSON.stringify(run.dir)} }, id))));`], { stdio: ["ignore", "pipe", "inherit"] });
  let out = ""; child.stdout.on("data", d => { out += d; }); const ended = new Promise(r => child.on("close", r));
  while (!existsSync(go)) await Bun.sleep(1);
  const mine = [...ids].reverse().filter(id => claim(run, id)); await ended;
  const theirs = JSON.parse(out) as string[]; expect(mine.length + theirs.length).toBe(300); expect(new Set([...mine, ...theirs]).size).toBe(300);
}, 30_000);
test("a live driver takes the request; one that never does leaves the run as it was", async () => {
  const { run, rt, ch, add } = setup([{ id: "a" }]), unlock = lockRun(run), before = readFileSync(join(run.dir, "run.json"), "utf8");
  await expect(requestChange(loadRun(run.id), add({ id: "b" }), 300)).rejects.toThrow("older than sflow 0.12"); expect(readFileSync(join(run.dir, "run.json"), "utf8")).toBe(before); expect(pendingChanges(run)).toEqual([]);
  mkdirSync(join(run.dir, ".protocol"), { recursive: true }); const driving = drive(run, rt, ch);
  try { const now = await requestChange(loadRun(run.id), add({ id: "b", dependsOn: ["a"] }), 10_000); expect(now.steps.b).toBeDefined(); ch.done(run, "a"); while (!rt.started.includes("b")) await Bun.sleep(20); ch.done(run, "b"); await driving; }
  finally { unlock(); }
  expect(run.status).toBe("done");
}, 30_000);
test("the commands work without a driver, say what to do next, and refuse a worker", async () => {
  const { run, home, full } = setup([impl, ok, ship]); run.status = "blocked"; saveRun(run);
  const file = join(home, "more.json"), short = run.id.slice(0, 8); writeFileSync(file, JSON.stringify({ steps: full([{ id: "tests", agent: "command", command: ["true"], input: "none" }]) }));
  for (const args of [["add", short, file], ["drop", short, "ship"], ["first", short, "ship"]]) expect(cli(args, { SFLOW_TOKEN: "t", SFLOW_STEP_ID: "impl" }).stderr).toContain("a worker cannot add or drop");
  // Stand-ins, so that the test needs neither tool: only their version is asked.
  const bin = join(home, "bin"); mkdirSync(bin); for (const t of ["tmux", "ocs"]) writeFileSync(join(bin, t), "#!/bin/sh\necho '99.0.0'\n", { mode: 0o755 });
  const r = cli(["add", short, file], { PATH: `${bin}:${process.env.PATH}` }); expect(r.stderr).toContain("tests: 没有经过审批"); expect(JSON.parse(r.stdout)).toMatchObject({ added: ["tests"], noApproval: { steps: ["tests"] }, next: expect.stringContaining("sflow resume") });
  expect(JSON.parse(cli(["first", short, "tests"]).stdout)).toMatchObject({ first: ["tests"], next: expect.stringContaining("sflow resume") });
  expect(JSON.parse(cli(["drop", short, "ship", "ok", "--reason", "later"]).stdout).dropped).toEqual(["ship", "ok"]);
  const now = loadRun(run.id); expect(now.status).toBe("running"); expect(Object.keys(now.steps)).toEqual(["impl", "tests"]); expect(now.hosts).toEqual({}); expect(existsSync(join(run.dir, "driver.lock"))).toBe(false);
  writeFileSync(file, JSON.stringify({ version: 1, name: "x", steps: full([{ id: "n" }]) })); expect(cli(["add", short, file]).stderr).toContain("remove version, name");
}, 60_000);
