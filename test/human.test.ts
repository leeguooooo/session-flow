import { test, expect, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardRun, renderBoard } from "../src/board";
import { leaveRequest } from "../src/changes";
import { parseSteps, parseWorkflow } from "../src/config";
import { tick } from "../src/engine";
import { approvalLines, approvalContent, decide, decideApproval, inAgent, loadContent, parseAnswer, CHANGED } from "../src/human";
import { eventProof } from "../src/protocol";
import { Progress } from "../src/progress";
import { retryStep } from "../src/retry";
import { createRun, loadRun, saveRun } from "../src/store";
import { Tabs } from "../src/tabs";
import { tmuxTest } from "./tmux";
import type { Message, Run, SessionRuntime, Step, Transport } from "../src/types";

const dirs: string[] = [], CLI = join(import.meta.dir, "../src/cli.ts"), oldHome = process.env.SFLOW_HOME, oldLang = process.env.SFLOW_LANG;
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); for (const [k, v] of [["SFLOW_HOME", oldHome], ["SFLOW_LANG", oldLang]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
const git = (cwd: string, ...args: string[]) => { const r = spawnSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }); if (r.status) throw new Error(r.stderr); return r.stdout.trim(); };
function setup(steps: object[], concurrency = 2) {
  const home = mkdtempSync(join(tmpdir(), "sf-human-")); dirs.push(home); process.env.SFLOW_HOME = join(home, "state");
  const project = join(home, "project"); mkdirSync(project); git(project, "init", "-q"); writeFileSync(join(project, "a.txt"), "base\n"); git(project, "add", "."); git(project, "commit", "-qm", "fixture");
  const run = createRun(parseWorkflow({ version: 1, name: "human", concurrency, steps: steps.map(s => ({ cwd: project, agent: "codex", prompt: "task", ...s })) }, home)); dirs.push(join(run.socket, ".."));
  return { run, project, home };
}
class Channel implements Transport {
  rows: Message[] = [];
  async whoami() { return "codex-12345678"; } async read() { return this.rows; }
  async send(_c: string, body: unknown, from: string) { this.rows.push({ seq: this.rows.length + 1, from, body: JSON.stringify(body) }); }
  done(run: Run, id: string, actor = "codex-12345678") { for (const status of ["accepted", "done"] as const) {
    const e = { type: "sflow.worker" as const, version: 1 as const, runId: run.id, stepId: id, actor, status, ...(status === "done" ? { result: { status, summary: `${id} finished` } } : {}) };
    this.rows.push({ seq: this.rows.length + 1, from: actor, body: JSON.stringify({ ...e, proof: eventProof(e, run.steps[id].token) }) }); } }
}
class Runtime implements SessionRuntime {
  live = new Set<string>(); started: string[] = [];
  async create(r: Run, s: Step) { this.live.add(s.id); this.started.push(s.id); if (s.worktree) { const wt = join(r.dir, s.id, "worktree"); if (!existsSync(wt)) { git(s.cwd, "worktree", "add", "-q", "-b", `sflow/${r.id}/${s.id}`, wt); r.steps[s.id].start = { head: git(s.cwd, "rev-parse", "HEAD") }; } r.steps[s.id].cwd = wt; } }
  async exists(_: Run, id: string) { return this.live.has(id); } async stop(_: Run, id: string) { this.live.delete(id); }
}
const approve = (run: Run, id: string, status: "done" | "failed" = "done", reason = "") => decideApproval(run, run.workflow.steps.find(s => s.id === id)!, run.steps[id].approval!.sha256, status === "done" ? { status } : { status, reason });
const flow = [{ id: "impl", policy: "workspace-write", worktree: true }, { id: "approve", agent: "approval", prompt: "Publish the change?", dependsOn: ["impl"] }, { id: "ship", dependsOn: ["approve"], prompt: "ship it" }];
async function toApproval(steps: object[] = flow) {
  const f = setup(steps), rt = new Runtime(), ch = new Channel(), wt = join(f.run.dir, "impl", "worktree"); await tick(f.run, rt, ch);
  writeFileSync(join(wt, "a.txt"), "new\n"); writeFileSync(join(wt, "b.txt"), "b\n"); ch.done(f.run, "impl"); await tick(f.run, rt, ch);
  return { ...f, rt, ch, wt };
}

test("a workflow states who does a person step, and neither kind takes agent settings", () => {
  const parse = (s: object) => () => parseWorkflow({ version: 1, name: "x", steps: [{ id: "a", cwd: ".", prompt: "p", ...s }] }, tmpdir());
  expect(parse({ agent: "person", owner: "Ann Example" })().steps[0]).toMatchObject({ agent: "person", owner: "Ann Example" });
  expect(parse({ agent: "person" })).toThrow("needs owner"); expect(parse({ agent: "approval", owner: "x" })).toThrow("owner"); expect(parse({ agent: "codex", owner: "x" })).toThrow("owner belongs");
  for (const extra of [{ timeoutSeconds: 60 }, { model: "m" }, { host: "box" }, { policy: "workspace-write" }, { command: ["x"] }]) expect(parse({ agent: "approval", ...extra })).toThrow("does not apply");
});
test("an approval holds the run without a session or slot until the user decides on exactly what was shown", async () => {
  const { run, rt, ch, wt, project } = await toApproval(); expect(run.version).toBe(7);
  expect(run.steps.approve).toMatchObject({ status: "waiting" }); expect(run.status).toBe("running");
  const c = loadContent(run, "approve"); expect(c.workspaces[0]).toMatchObject({ step: "impl", path: wt, changes: ["M\ta.txt", "A\tb.txt"] }); expect(c.results[0].summary).toBe("impl finished"); expect(c.next).toMatchObject([{ id: "ship", prompt: "ship it" }]);
  run.steps.approve.startedAt = Date.now() - 48 * 3600_000; for (let i = 0; i < 3; i++) await tick(run, rt, ch);
  expect([run.steps.approve.status, run.steps.ship.status, run.status]).toEqual(["waiting", "pending", "running"]); expect(rt.started).toEqual(["impl"]);
  // Nothing in the channel, not even with the step's own token, decides it.
  ch.done(run, "approve"); await tick(run, rt, ch); expect(run.steps.approve.status).toBe("waiting");
  approve(run, "approve"); expect(() => approve(run, "approve")).toThrow("already has a decision");
  await tick(run, rt, ch); expect(run.steps.approve).toMatchObject({ status: "done", result: { approved: true } }); expect(rt.started).toEqual(["impl", "ship"]);
  expect(git(project, "status", "--porcelain")).toBe(""); ch.done(run, "ship", "codex-22222222"); await tick(run, rt, ch); expect(run.status).toBe("done");
});
test("what changes before the next step starts is asked about again; an edited or foreign decision counts for nothing", async () => {
  const { run, rt, ch, wt } = await toApproval(), first = run.steps.approve.approval!.sha256;
  writeFileSync(join(wt, "a.txt"), "changed while reading\n"); approve(run, "approve"); await tick(run, rt, ch);
  expect(run.steps.approve).toMatchObject({ status: "waiting", error: CHANGED }); expect(run.steps.approve.approval!.sha256).not.toBe(first); expect(rt.started).toEqual(["impl"]);
  // A decision about the old content, one that did not come from a terminal, and a broken file.
  const step = run.workflow.steps[1];
  for (const bad of [{ status: "done" as const, summary: "x", via: "terminal" as const, sha256: first }, { status: "done" as const, summary: "x", via: "session" as const, sha256: run.steps.approve.approval!.sha256 }]) { decide(run, step, bad); await tick(run, rt, ch); expect(run.steps.approve.status).toBe("waiting"); }
  writeFileSync(join(run.dir, "approve", "decision.json"), "{"); await tick(run, rt, ch); expect(run.steps.approve).toMatchObject({ status: "waiting" });
  // Approved, but the next step had to wait for a slot, and meanwhile the files changed.
  run.workflow.concurrency = 1; rt.live.add("impl"); run.steps.impl.status = "running"; run.steps.impl.result = undefined; run.workflow.steps[2].dependsOn = ["approve"];
  run.steps.impl.status = "done"; run.steps.impl.result = { status: "done", summary: "impl finished" }; run.steps.approve.status = "done"; run.steps.approve.approval = { sha256: (await import("../src/human")).contentHash(await approvalContent(run, step)) };
  writeFileSync(join(run.dir, "approve", "approval.json"), JSON.stringify(await approvalContent(run, step))); writeFileSync(join(wt, "late.txt"), "late\n");
  await tick(run, rt, ch); expect(run.steps.approve).toMatchObject({ status: "waiting", error: CHANGED }); expect(run.steps.ship.status).toBe("pending"); expect(rt.started).toEqual(["impl"]);
});
test("steps after an approval may change the files without asking again", async () => {
  const { run, rt, ch, wt } = await toApproval([flow[0], flow[1], { id: "fix", policy: "workspace-write", workspace: "impl", dependsOn: ["approve"] }, { id: "check", dependsOn: ["approve", "fix"] }]);
  approve(run, "approve"); await tick(run, rt, ch); expect(run.steps.fix.status).toBe("starting"); writeFileSync(join(wt, "a.txt"), "fixed\n"); ch.done(run, "fix", "codex-33333333"); await tick(run, rt, ch);
  expect(run.steps.approve.status).toBe("done"); expect(run.steps.check.status).toBe("starting");
});
test("a rejection stops what follows and keeps the reason; retry asks again and shows why", async () => {
  const { run, rt, ch } = await toApproval(); approve(run, "approve", "failed", "not today"); await tick(run, rt, ch);
  expect(run.steps.approve).toMatchObject({ status: "failed", result: { summary: "rejected by the user: not today" } }); expect([run.steps.ship.status, run.status]).toEqual(["blocked", "blocked"]);
  await retryStep(run, "approve", { note: "it is tomorrow" }, rt, async () => ""); expect(run.version).toBe(7); await tick(run, rt, ch);
  expect(run.steps.approve).toMatchObject({ status: "waiting", attempt: 2 }); expect(approvalLines(run, loadContent(run, "approve"), "1234", "en").join("\n")).toContain("Why it is asked again: it is tomorrow");
  expect(existsSync(join(run.dir, "approve.1", "decision.json"))).toBe(true); approve(run, "approve"); await tick(run, rt, ch); expect(run.steps.ship.status).toBe("starting");
});
test("one approval covers one execution: a step that had started asks again, one that had not does not", async () => {
  const { run, rt, ch, wt } = await toApproval([...flow, { id: "note", dependsOn: ["approve"] }]); approve(run, "approve"); await tick(run, rt, ch); ch.done(run, "note", "codex-44444444"); await tick(run, rt, ch);
  // Preparing the session failed, so no worker ever existed: the approval is still unused.
  rt.live.delete("ship"); Object.assign(run.steps.ship, { status: "uncertain", uncertainty: "launch", error: "disk full" });
  const unused = await retryStep(run, "ship", { inspected: "no session was made" }, rt, async () => ""); expect(unused.asksAgain).toEqual([]);
  await tick(run, rt, ch); expect([run.steps.approve.status, run.steps.ship.status]).toEqual(["done", "starting"]); expect(rt.started.filter(s => s === "ship").length).toBe(2);
  // Now it ran and failed half-way.
  Object.assign(run.steps.ship, { status: "failed", launchedAt: Date.now(), result: { status: "failed", summary: "half of it went out" } }); await tick(run, rt, ch);
  const used = await retryStep(run, "ship", { note: "the server is back" }, rt, async () => ""); expect(used.asksAgain).toEqual(["approve"]);
  // The old decision is still on disk; it must not answer the new question, also after a crash here.
  const again = loadRun(run.id); for (let i = 0; i < 3; i++) await tick(again, rt, ch);
  expect([again.steps.approve.status, again.steps.ship.status, again.steps.note.status]).toEqual(["waiting", "pending", "done"]); expect(rt.started.filter(s => s === "ship").length).toBe(2);
  const c = loadContent(again, "approve"); expect(c.next.map(n => n.id)).toEqual(["ship"]); const page = approvalLines(again, c, "1234", "zh").join("\n");
  for (const part of ["上次批准后，ship执行失败了，要再执行一次", "失败原因：half of it went out", "这次改了什么：the server is back"]) expect(page).toContain(part);
  // Rejected, asked once more: the page still says that it already ran.
  approve(again, "approve", "failed"); await tick(again, rt, ch); await retryStep(again, "approve", {}, rt, async () => ""); await tick(again, rt, ch); expect(loadContent(again, "approve").again?.[0].why).toBe("half of it went out");
  approve(again, "approve"); await tick(again, rt, ch); expect([again.steps.approve.status, again.steps.ship.status]).toEqual(["done", "starting"]); void wt;
});
test("a command that found no machine keeps its approval; one that ran and failed needs a new one", async () => {
  const { run, rt, ch } = await toApproval([flow[0], flow[1], { id: "ship", agent: "command", command: ["false"], dependsOn: ["approve"] }]);
  let answer: "error" | "run" = "error";
  const commands = Object.assign(rt, { startCommand: async (r: Run, s: Step) => { const st = r.steps[s.id]; st.job = { id: "j", phase: answer === "error" ? "placing" : "collected" }; if (answer === "error") return { error: "no host can run this command" };
    Object.assign(st, { status: "failed", result: { status: "failed", summary: "exit 1" } }); return { ok: true as const }; } });
  approve(run, "approve"); await tick(run, commands, ch); expect(run.steps.ship.status).toBe("blocked");
  answer = "run"; expect((await retryStep(run, "ship", {}, rt, async () => "")).asksAgain).toEqual([]); await tick(run, commands, ch); expect([run.steps.approve.status, run.steps.ship.status]).toEqual(["done", "failed"]);
  expect((await retryStep(run, "ship", {}, rt, async () => "")).asksAgain).toEqual(["approve"]); await tick(run, commands, ch); expect([run.steps.approve.status, run.steps.ship.status]).toEqual(["waiting", "pending"]);
});
test("the page says in plain words what is approved and how; only the shown number approves", async () => {
  const { run } = await toApproval([flow[0], { ...flow[1], prompt: "Publish?\x1b[2J" }, { id: "ship", agent: "command", command: ["deploy", "--to", "prod env"], prompt: "x", dependsOn: ["approve"] }]);
  const zh = approvalLines(run, loadContent(run, "approve"), "4821", "zh").join("\n");
  for (const part of ["需要你批准：审批（human）", "改动了 2 个文件", "修改  a.txt", "新增  b.txt", "执行命令", 'deploy --to "prod env"', "批准：输入 4821，按回车", "拒绝：输入 n，按回车"]) expect(zh).toContain(part);
  expect(zh).not.toContain("\x1b"); expect(approvalLines(run, loadContent(run, "approve"), "4821", "en").join("\n")).toContain("To approve: type 4821");
  expect(parseAnswer(" 4821 ", "4821")).toEqual({ status: "done" }); expect(parseAnswer("n 先别发", "4821")).toEqual({ status: "failed", reason: "先别发" }); expect(parseAnswer("N", "4821")).toEqual({ status: "failed", reason: "" });
  for (const line of ["y", "yes", "4822", "48210", "", "next"]) expect(parseAnswer(line, "4821")).toBeNull();
  expect(inAgent({ CLAUDECODE: "1" })).toBe(true); expect(inAgent({ SFLOW_TOKEN: "t", SFLOW_STEP_ID: "a" })).toBe(true); expect(inAgent({ AGENT_SESSION_ID: "s-1" })).toBe(true); expect(inAgent({ TERM: "xterm" })).toBe(false);
});
test("a person step waits for its owner; an agent may record the answer only with its source", async () => {
  const { run, home } = setup([{ id: "ask", agent: "person", owner: "Ann Example", prompt: "Rotate the test key" }, { id: "use", dependsOn: ["ask"] }]), rt = new Runtime(), ch = new Channel(); await tick(run, rt, ch);
  expect(run.steps.ask.status).toBe("waiting"); expect(rt.started).toEqual([]);
  const board = { runs: [await boardRun(run, true, { exists: async () => true, waitingOnPrompt: async () => null })], older: 0, unreadable: [] };
  expect(renderBoard(board, "zh").join("\n")).toContain("在等：ask，等 Ann Example：Rotate the test key。等了不到 1 分钟");
  const asked = (request: string, minutes: number, lang: "zh" | "en") => { board.runs[0].steps[0] = { ...board.runs[0].steps[0], since: 0, waitingFor: { kind: "approval", request } }; return renderBoard(board, lang, minutes * 60_000).join("\n"); }, first = board.runs[0].steps[0];
  expect(asked("把旧服务停掉。", 0, "zh")).toContain("把旧服务停掉。等了不到 1 分钟，"); expect(asked("发布吗？", 5, "zh")).toContain("发布吗？等了 5 分钟，"); expect(asked("Stop it.", 5, "en")).toContain("Stop it. 5 min so far"); board.runs[0].steps[0] = first;
  expect(board.runs[0].steps[0].next).toContain("sflow mark");
  const cli = (env: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, [CLI, "mark", run.id, ...args], { env: { ...process.env, SFLOW_NO_UPDATE_CHECK: "1", ...env }, encoding: "utf8", timeout: 20_000 });
  expect(cli({}, "ask", "done", "--summary", "rotated").stderr).toContain("say where Ann Example said so"); expect(cli({ SFLOW_TOKEN: "t", SFLOW_STEP_ID: "use" }, "ask", "done", "--summary", "x", "--source", "y").stderr).toContain("a worker cannot");
  expect(cli({}, "use", "done", "--summary", "x", "--source", "y").stderr).toContain("not a step for a person");
  const ok = cli({}, "ask", "done", "--summary", "rotated", "--source", "team chat, 10:42"); expect(JSON.parse(ok.stdout)).toMatchObject({ by: "main session", next: expect.stringContaining("sflow resume") });
  await tick(run, rt, ch); expect(run.steps.ask).toMatchObject({ status: "done", result: { owner: "Ann Example", recordedBy: "main session", source: "team chat, 10:42" } }); expect(run.steps.use.status).toBe("starting"); void home;
});
test("waiting is announced once per driver, with what to do; the driver's own terminal takes the answer", async () => {
  process.env.SFLOW_LANG = "en"; const { run, rt, ch } = await toApproval(), out: string[] = [], text: string[] = [], quiet = { waitingOnPrompt: async () => null, screen: async () => "", keys: async () => {} };
  const json = new Progress(run, quiet, "json", l => out.push(l), false); for (let i = 0; i < 3; i++) await json.poll();
  const events = out.map(l => JSON.parse(l)); expect(events.length).toBe(1); expect(events[0]).toMatchObject({ type: "waiting", step: "approve", for: "user", request: "Publish the change?", next: expect.stringContaining("sflow view") }); expect(out[0]).not.toMatch(/type \d{4}/);
  const saved = Object.fromEntries(["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "PI_CODING_AGENT", "ANTIGRAVITY_AGENT"].map(k => [k, process.env[k]])); for (const k of Object.keys(saved)) delete process.env[k];
  try {
    const tty = new Progress(run, quiet, "text", l => text.push(l), true); await tty.poll(); const code = /type (\d{4}) and press/.exec(text.join("\n"))![1];
    await tty.answer(code === "1000" ? "1001" : "1000"); expect(text.at(-1)).toContain("not the number shown"); await tick(run, rt, ch); expect(run.steps.approve.status).toBe("waiting");
    await tty.answer(code); await tick(run, rt, ch); expect(run.steps.approve.status).toBe("done");
  } finally { for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v; }
});
test("an approval's tab opens by itself and does not inherit the agent's environment", async () => {
  const { run, home } = await toApproval(), log = join(home, "rex.log"), bin = join(home, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "rex"), `#!/bin/sh\nprintf '%s ' "$@" >> '${log}'\necho '{"window_id":"window:1","block_ids":["block:1"]}'\n`); chmodSync(join(bin, "rex"), 0o700);
  const old = process.env.PATH; process.env.PATH = `${bin}:${old}`;
  try { const tabs = new Tabs(run, "rex", ["sflow"], async () => false, "zh", () => {}, { PATH: process.env.PATH, REX_BLOCK: "block:0" }); await tabs.poll(); await tabs.poll(); } finally { process.env.PATH = old; }
  const calls = readFileSync(log, "utf8"); expect(calls.match(/run /g)?.length).toBe(1); expect(calls).toContain("-u CLAUDECODE"); expect(calls).toContain(`sflow view ${run.id} approve`); expect(calls).toContain("✋ human · 审批");
});
tmuxTest("the user approves on the page in a terminal and the run goes on; an agent's shell is refused", async () => {
  const { run: unused, home, project } = setup([{ id: "x" }]); rmSync(unused.dir, { recursive: true, force: true });
  const bin = join(home, "bin"); mkdirSync(bin); writeFileSync(join(bin, "ocs"), "#!/bin/sh\n[ \"$1\" = read ] && echo '[]' || echo 'ocs 1.0.0'\n"); chmodSync(join(bin, "ocs"), 0o700);
  const wf = join(home, "wf.json"); writeFileSync(wf, JSON.stringify({ version: 1, name: "e2e", steps: [{ id: "approve", agent: "approval", cwd: project, prompt: "Go?" }, { id: "go", agent: "command", input: "none", cwd: project, dependsOn: ["approve"], command: ["touch", join(home, "went")] }] }));
  const env: Record<string, string> = { ...process.env as Record<string, string>, SFLOW_OCS_BIN: join(bin, "ocs"), SFLOW_VIEW: "none", SFLOW_NO_UPDATE_CHECK: "1", SFLOW_LANG: "en" };
  const driver = Bun.spawn([process.execPath, CLI, "run", wf, "--progress", "json"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" }), sock = join(mkdtempSync(join(tmpdir(), "sfh-")), "t"); dirs.push(join(sock, ".."));
  const tmux = (...a: string[]) => spawnSync("tmux", ["-S", sock, ...a], { encoding: "utf8" }).stdout;
  const until = async (f: () => boolean) => { for (let i = 0; i < 300; i++) { if (f()) return true; await Bun.sleep(100); } return false; };
  try {
    const runs = join(home, "state", "runs"); let id = ""; const waiting = () => { try { id = spawnSync("ls", [runs], { encoding: "utf8" }).stdout.trim(); return loadRun(id).steps.approve.status === "waiting"; } catch { return false; } };
    expect(await until(waiting)).toBe(true); dirs.push(join(loadRun(id).socket, ".."));
    expect(spawnSync(process.execPath, [CLI, "mark", id, "approve", "done", "--summary", "x", "--source", "y"], { env, encoding: "utf8" }).stderr).toContain("needs the user's own approval");
    const open = (name: string, extra: string[]) => tmux("new-session", "-d", "-s", name, "-x", "150", "-y", "40", "env", "-u", "CLAUDECODE", "-u", "CODEX_THREAD_ID", "-u", "CODEX_SANDBOX", "-u", "CODEX_CI", "-u", "PI_CODING_AGENT", "-u", "ANTIGRAVITY_AGENT", "-u", "REX_BLOCK",
      `SFLOW_HOME=${env.SFLOW_HOME}`, "SFLOW_LANG=en", ...extra, "sh", "-c", `'${process.execPath}' '${CLI}' view ${id} approve; sleep 60`);
    open("agent", ["CLAUDECODE=1"]); expect(await until(() => tmux("capture-pane", "-p", "-t", "agent").includes("an agent cannot give it"))).toBe(true);
    open("user", []); let page = ""; expect(await until(() => (page = tmux("capture-pane", "-p", "-t", "user")).includes("To approve: type"))).toBe(true); expect(page).toContain("runs");
    tmux("send-keys", "-t", "user", "yes", "Enter"); expect(await until(() => tmux("capture-pane", "-p", "-t", "user").includes("Nothing was decided"))).toBe(true); expect(existsSync(join(home, "went"))).toBe(false);
    tmux("send-keys", "-t", "user", /To approve: type (\d{4})/.exec(page)![1], "Enter"); expect(await until(() => tmux("capture-pane", "-p", "-t", "user").includes("Approved."))).toBe(true);
    expect(await driver.exited).toBe(0); expect(existsSync(join(home, "went"))).toBe(true); expect(loadRun(id).steps.approve.result).toMatchObject({ approved: true, terminal: expect.stringContaining("/dev/") });
  } finally { driver.kill(); tmux("kill-server"); }
}, 120_000);

tmuxTest("an open page follows the run by itself; a line not entered yet decides nothing", async () => {
  const { run, project, home, rt, ch } = await toApproval(), sock = join(mkdtempSync(join(tmpdir(), "sfh-")), "t"); dirs.push(join(sock, ".."));
  const tmux = (...a: string[]) => spawnSync("tmux", ["-S", sock, ...a], { encoding: "utf8" }).stdout, screen = () => tmux("capture-pane", "-p", "-t", "user"), number = () => /To approve: type (\d{4})/.exec(screen())?.[1];
  const until = async (f: () => boolean) => { for (let i = 0; i < 300; i++) { if (f()) return; await Bun.sleep(100); } throw new Error(`not on the page:\n${screen()}`); };
  const add = async (...steps: object[]) => { leaveRequest(run, { add: { steps: parseSteps(steps.map(s => ({ cwd: project, agent: "codex", prompt: "task", ...s })), home) } }); await tick(run, rt, ch); };
  try {
    tmux("new-session", "-d", "-s", "user", "-x", "150", "-y", "50", "env", ...["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "PI_CODING_AGENT", "ANTIGRAVITY_AGENT", "REX_BLOCK"].flatMap(k => ["-u", k]),
      `SFLOW_HOME=${process.env.SFLOW_HOME}`, "SFLOW_LANG=en", "SFLOW_NO_UPDATE_CHECK=1", "sh", "-c", `'${process.execPath}' '${CLI}' view ${run.id} approve; echo LEFT; sleep 60`);
    await until(() => !!number()); const first = number()!; await Bun.sleep(1500); expect(number()).toBe(first); expect(screen()).not.toContain("has changed since");
    // "n" would reject; it was typed for the old page and Enter comes after the new one.
    tmux("send-keys", "-t", "user", "n"); await add({ id: "more", prompt: "one more thing", dependsOn: ["approve"] });
    await until(() => screen().includes("one more thing") && !!number()); expect(screen()).toContain("has changed since"); expect(screen()).toContain("it decided nothing"); expect(number()).not.toBe(first);
    tmux("send-keys", "-t", "user", "Enter"); await Bun.sleep(1000); await tick(run, rt, ch); expect(run.steps.approve.status).toBe("waiting"); expect(existsSync(join(run.dir, "approve", "decision.json"))).toBe(false);
    // The old number is worth nothing, and a step beside the approval shows up too.
    await until(() => !!number()); tmux("send-keys", "-t", "user", number() === first ? "0000" : first, "Enter"); await until(() => screen().includes("Nothing was decided"));
    const sha = run.steps.approve.approval!.sha256;
    await add({ id: "aside", agent: "command", command: ["echo", "beside"], dependsOn: ["impl"] }); expect(run.steps.approve.approval!.sha256).toBe(sha); await until(() => screen().includes("not waiting for your approval") && !!number());
    // Stopped while a line is half typed: the page says so and stays until Enter.
    tmux("send-keys", "-t", "user", "12"); await Bun.sleep(300); writeFileSync(join(run.dir, "cancel.request"), ""); await tick(run, rt, ch);
    await until(() => screen().includes("This step was stopped")); await Bun.sleep(500); expect(screen()).not.toContain("LEFT"); tmux("send-keys", "-t", "user", "Enter"); await until(() => screen().includes("LEFT"));
  } finally { tmux("kill-server"); }
}, 120_000);
