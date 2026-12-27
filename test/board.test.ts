import { test, expect, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardRun, openBoard, renderBoard, RECENT_MS } from "../src/board";
import { parseWorkflow } from "../src/config";
import { DEPENDENCY_BLOCKED } from "../src/engine";
import type { Menu } from "../src/prompt";
import { createRun, saveRun } from "../src/store";
import type { Run, StepState } from "../src/types";

const dirs: string[] = [], oldHome = process.env.SFLOW_HOME;
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); if (oldHome === undefined) delete process.env.SFLOW_HOME; else process.env.SFLOW_HOME = oldHome; });
function home() { const root = mkdtempSync(join(tmpdir(), "sf-board-")); dirs.push(root); process.env.SFLOW_HOME = join(root, "state"); return root; }
function make(root: string, name: string, steps: object[], states: Record<string, Partial<StepState>>): Run {
  const cwd = join(root, name); mkdirSync(cwd);
  const run = createRun(parseWorkflow({ version: 1, name, steps: steps.map(s => ({ agent: "codex", cwd, prompt: "SYNTHETIC_PRIVATE_TASK", ...s })) }, root)); dirs.push(join(run.socket, ".."));
  for (const [id, s] of Object.entries(states)) Object.assign(run.steps[id], s);
  saveRun(run); return run;
}
const NOW = Date.now(), ago = (min: number) => NOW - min * 60_000;
const menu = { id: "p1", question: ["Do you trust this folder?\x1b\x07"], options: ["Yes", "No"] } as Menu;
const look = (prompts: string[] = [], gone: string[] = []) => ({ exists: async (_: Run, id: string) => !gone.includes(id), waitingOnPrompt: async (_: Run, id: string) => prompts.includes(id) ? menu : null });

test("each step says who works, who waits for whom and what is stuck, in words without commands", async () => {
  const root = home(), run = make(root, "demo", [{ id: "plan" }, { id: "implement", dependsOn: ["plan"] }, { id: "review-1", dependsOn: ["plan"] }, { id: "test", dependsOn: ["plan"] }, { id: "join", dependsOn: ["review-1", "test"] }, { id: "docs" }], {
    plan: { status: "done", finishedAt: ago(90) }, implement: { status: "running", startedAt: ago(65) }, "review-1": { status: "starting", startedAt: ago(2) },
    test: { status: "failed", result: { summary: "two checks fail" }, finishedAt: ago(5) }, join: { status: "blocked", error: DEPENDENCY_BLOCKED } });
  const board = { runs: [await boardRun(run, true, look(["review-1"]))], older: 0, unreadable: [] }, s = run.id.slice(0, 8), by = Object.fromEntries(board.runs[0].steps.map(x => [x.id, x]));
  expect(by["review-1"]).toMatchObject({ state: "waiting", waitingFor: { kind: "user", prompt: { id: "p1" } }, next: `sflow answer ${s} review-1 p1 <n>` });
  expect(by.test).toMatchObject({ state: "stuck", next: `sflow retry ${s} test` });
  expect(by.join).toMatchObject({ state: "waiting", waitingFor: { kind: "steps", steps: ["review-1", "test"] } }); expect(by.docs.waitingFor).toEqual({ kind: "slot" });
  expect(renderBoard(board, "zh", NOW)).toEqual(["1 个流程：等你 1 步，卡住 1 步，在做 1 步，在等 2 步", "", `demo (${s}) · 共 6 步，做完 1 步`,
    "  等你：审查 1，codex 停下来问你：Do you trust this folder?在它的标签页里选，或告诉主会话选哪个", "  卡住：测试，失败（5 分钟前）：two checks fail", "  在做：实现，codex 跑了 1 小时 5 分钟",
    "  在等：汇总，审查 1、测试做完才能开始", "  在等：文档，排队，等前面的步骤让出位置", "  做完：计划"]);
  const en = renderBoard(board, "en", NOW).join("\n"); expect(en).toContain("stuck: test, failed (5 min ago): two checks fail"); expect(en).toContain("waiting: join, starts after review-1, test");
  for (const text of [en, renderBoard(board, "zh", NOW).join("\n")]) { expect(text).not.toContain("sflow "); expect(text).not.toContain("\x1b"); }
  const json = JSON.stringify(board); expect(json).not.toContain(run.steps.plan.token); expect(json).not.toContain("SYNTHETIC_PRIVATE_TASK");
});
test("a run nobody drives says so, and the advice fits what may be done with the step", async () => {
  const root = home(), run = make(root, "idle", [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], { a: { status: "running", startedAt: ago(9) }, b: { status: "running", startedAt: ago(9) },
    c: { status: "uncertain", error: "launch outcome unknown" }, d: { status: "blocked", error: "no acceptance within 90s" } }), s = run.id.slice(0, 8);
  const r = await boardRun(run, false, look([], ["b"])); expect(r.next).toBe(`sflow resume ${s}`);
  expect(r.steps.map(x => [x.state, x.next])).toEqual([["working", undefined], ["stuck", `sflow resume ${s}`], ["stuck", `sflow review ${s}`], ["stuck", `sflow resume ${s}`]]);
  const zh = renderBoard({ runs: [r], older: 0, unreadable: [] }, "zh", NOW).join("\n"); expect(zh).toContain("现在没人推进"); expect(zh).toContain("b，中断：会话已经不在，流程也没人推进"); expect(zh).toContain("不知道做没做完");
  // tmux not answering leaves the recorded state; a step on another machine is not looked at.
  const broken = { exists: async () => { throw new Error("tmux"); }, waitingOnPrompt: async () => { throw new Error("tmux"); } };
  expect((await boardRun(run, false, broken)).steps[1].state).toBe("working");
  run.steps.b.host = "box"; const remote = (await boardRun(run, false, look(["b"], ["b"]))).steps[1]; expect([remote.state, remote.host]).toEqual(["working", "box"]);
});
test("the board lists open runs, counts forgotten and unreadable ones, and changes no record", async () => {
  const root = home(), a = make(root, "open", [{ id: "x" }], { x: { status: "running", startedAt: ago(1) } }), done = make(root, "finished", [{ id: "x" }], { x: { status: "done" } });
  done.status = "done"; saveRun(done); const failed = make(root, "broke", [{ id: "x" }], { x: { status: "failed", error: "no" } }); failed.status = "blocked"; saveRun(failed);
  const old = make(root, "old", [{ id: "x" }], {}); old.createdAt = NOW - RECENT_MS - 1000; saveRun(old);
  const bad = join(process.env.SFLOW_HOME!, "runs", "00000000-0000-4000-8000-000000000000"); mkdirSync(bad); writeFileSync(join(bad, "run.json"), "{");
  const before = readFileSync(join(a.dir, "run.json"), "utf8"), b = await openBoard(look(), { now: NOW });
  expect(b.runs.map(r => r.name).sort()).toEqual(["broke", "open"]); expect([b.older, b.unreadable.length]).toEqual([1, 1]);
  expect((await openBoard(look(), { now: NOW, cwd: join(root, "open") })).runs.map(r => r.name)).toEqual(["open"]);
  const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dir, "../src/cli.ts"), "board", ...args], { env: { ...process.env, SFLOW_LANG: "zh", SFLOW_NO_UPDATE_CHECK: "1" }, encoding: "utf8", timeout: 20_000 });
  expect(cli().stdout).toContain("2 个流程"); expect(JSON.parse(cli(done.id.slice(0, 8), "--json").stdout).runs[0]).toMatchObject({ name: "finished", status: "done" });
  expect(cli("--nope").status).toBe(1); expect(readFileSync(join(a.dir, "run.json"), "utf8")).toBe(before);
  rmSync(process.env.SFLOW_HOME!, { recursive: true, force: true }); expect(renderBoard(await openBoard(look()), "zh")).toEqual(["没有进行中的流程。"]);
}, 60_000);

test("the board groups matching questions across workflows", async () => {
  const root = home();
  const runs = await Promise.all(["first", "second"].map(name =>
    boardRun(make(root, name, [{ id: "task" }], { task: { status: "running", startedAt: ago(1) } }), true, look(["task"]))));
  const board = { runs, older: 0, unreadable: [] };
  expect(renderBoard(board, "en", NOW)).toContain("2 steps are waiting on the same question (p1)");
  expect(renderBoard(board, "zh", NOW)).toContain("2 个步骤在等同一问题（p1）");
});

test("a possible Keychain wait needs attention without an answer command", async () => {
  const run = make(home(), "dialog", [{ id: "a" }], { a: { status: "starting", possibleKeychainSince: ago(1) } });
  const r = await boardRun(run, true, look());
  expect(r.steps[0].waitingFor).toEqual({ kind: "keychain" });
  expect(r.steps[0].next).toBeUndefined();
  const board = { runs: [r], older: 0, unreadable: [] };
  expect(renderBoard(board, "zh", NOW).join("\n")).toContain("钥匙串");
  expect(renderBoard(board, "en", NOW).join("\n")).toContain("Keychain");
  expect((await boardRun(run, false, look())).steps[0].waitingFor).toBeUndefined();
});
