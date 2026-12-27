import { test, expect, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseWorkflow } from "../src/config";
import { detectLang, stepLabel } from "../src/lang";
import { checked } from "../src/process";
import { TmuxRuntime } from "../src/runtime";
import { createRun, saveRun } from "../src/store";
import { Tabs, resolveView } from "../src/tabs";
import { currentStep, glance, outcomeLines, plain, statusLine, statusReport } from "../src/view";
import { tmuxTest } from "./tmux";
import type { Run } from "../src/types";

const cleanup: string[] = [], oldPath = process.env.PATH, oldHome = process.env.SFLOW_HOME;
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
  process.env.PATH = oldPath; if (oldHome === undefined) delete process.env.SFLOW_HOME; else process.env.SFLOW_HOME = oldHome;
});
function setup(steps?: Record<string, unknown>[]) {
  const root = mkdtempSync(join(tmpdir(), "sf-view-")); cleanup.push(root); process.env.SFLOW_HOME = join(root, "state");
  const project = join(root, "project"), bin = join(root, "bin"); mkdirSync(project); mkdirSync(bin);
  const run = createRun(parseWorkflow({ version: 1, name: "view", steps: (steps ?? [{ id: "plan" }, { id: "review-1", dependsOn: ["plan"] }]).map(s => ({ agent: "pi", cwd: project, prompt: "p", ...s })) }, root));
  cleanup.push(join(run.socket, "..")); return { root, project, bin, run };
}
const seen = { menu: null, driver: true, now: 600_000 };

test("a tab opens in Rex, else in the user's tmux, else nowhere, and flags win over the environment", () => {
  const has = () => true, none = () => false;
  expect(resolveView(undefined, {}, has)).toBe("none");
  expect(resolveView(undefined, { REX_BLOCK: "block:1", TMUX: "/tmp/t,1,0" }, has)).toBe("rex");
  expect(resolveView(undefined, { TMUX: "/tmp/tmux-501/default,1,0" }, has)).toBe("tmux");
  // Rex not installed (a forwarded variable) is not an error and not a hint.
  expect(resolveView(undefined, { REX_BLOCK: "block:1" }, none)).toBe("none");
  // A worker's own shell sits in sflow's private tmux.
  expect(resolveView(undefined, { TMUX: "/tmp/sf-01234567-89a/tmux.sock,1,0" }, has)).toBe("none");
  expect(resolveView(undefined, { REX_BLOCK: "block:1", SFLOW_VIEW: "none" }, has)).toBe("none");
  expect(resolveView("tmux", { REX_BLOCK: "block:1", TMUX: "/tmp/t,1,0", SFLOW_VIEW: "none" }, has)).toBe("tmux");
  expect(() => resolveView("tmux", {}, has)).toThrow("inside your tmux");
  expect(() => resolveView("rex", {}, none)).toThrow("not on PATH");
  expect(() => resolveView(undefined, { SFLOW_VIEW: "window" }, has)).toThrow("SFLOW_VIEW must be");
});

test("tabs are named in Chinese for the usual step ids in a Chinese environment", () => {
  expect(["plan", "implement", "review", "review-2", "test-0", "review-fix-1"].map(id => stepLabel(id, "zh"))).toEqual(["计划", "实现", "审查", "审查 2", "测试 0", "审查修复 1"]);
  expect(stepLabel("api-review", "zh")).toBe("api-review"); expect(stepLabel("constructor", "zh")).toBe("constructor");
  expect(stepLabel("review-2", "en")).toBe("review-2");
  expect(detectLang({ LANG: "en_US.UTF-8" }, () => "zh-Hans-JP")).toBe("zh");
  expect(detectLang({ LANG: "zh_CN.UTF-8" }, () => "")).toBe("zh");
  expect(detectLang({ LANG: "zh_CN.UTF-8", SFLOW_LANG: "en" }, () => "zh")).toBe("en");
  expect(detectLang({}, () => "en-US")).toBe("en");
});

test("the status line says what the step is doing and what to do next", () => {
  const { run } = setup(), s = run.steps.plan; s.status = "running"; s.startedAt = 360_000;
  expect(glance(run, "plan", seen, "zh")).toEqual({ phase: "working", text: "计划 · 第 1 步，共 2 步 · 在跑，4 分钟" });
  expect(glance(run, "plan", seen, "en").text).toBe("plan · step 1 of 2 · working, 4 min");
  expect(glance(run, "plan", { ...seen, menu: { id: "x", question: "q", options: ["a"] } as never }, "zh").phase).toBe("needs-user");
  const stopped = glance(run, "plan", { ...seen, driver: false }, "zh");
  expect(stopped.phase).toBe("no-driver"); expect(stopped.next).toBe(`sflow resume ${run.id.slice(0, 8)}`);
  for (const width of [140, 80, 60]) {
    const line = statusLine({ ...stopped, text: stopped.text + "，".repeat(80) }, run.id, width);
    expect(Bun.stringWidth(line.left + line.right)).toBeLessThan(width); expect(line.right).toContain("sflow resume");
  }
  s.status = "blocked"; s.error = "no key\x1b[2J #(rm x)";
  const trouble = glance(run, "plan", seen, "zh");
  expect(trouble.phase).toBe("trouble"); expect(trouble.text).not.toMatch(/[\x1b#]/); expect(trouble.text).toContain("no key");
  s.status = "done"; s.finishedAt = 480_000; delete s.error;
  expect(glance(run, "plan", seen, "zh").text).toContain("做完了，用了 2 分钟");
  expect(statusReport(trouble, "计划")).toStartWith("\x1b]7501;state=error:app=sflow:title=");
  expect(plain("a\nb\x07")).toBe("a b");
});

test("one tab follows a reused session to its latest round", () => {
  const { run } = setup([{ id: "implement" }, { id: "fix-1", dependsOn: ["implement"], reuseSession: "implement" }]);
  run.steps.implement.status = "done"; run.steps.implement.startedAt = 1; run.steps.implement.lifecycle = "retained";
  expect(currentStep(run, "implement")).toBe("implement");
  expect(glance(run, "implement", seen, "en").phase).toBe("retained");
  run.steps["fix-1"].status = "running"; run.steps["fix-1"].startedAt = 2;
  expect(currentStep(run, "implement")).toBe("fix-1");
});

test("the result page carries the report and the commands that show the rest", async () => {
  const { run } = setup(); Object.assign(run.steps.plan, { status: "done", startedAt: 1, finishedAt: 2, result: { status: "done", summary: "all fine\x1b]0;x\x07", checks: ["bun test: 3 pass"] } });
  const page = (await outcomeLines(run, "plan", "zh")).join("\n");
  expect(page).toContain("它报告的结果：all fine"); expect(page).toContain("bun test: 3 pass"); expect(page).toContain(`sflow result ${run.id.slice(0, 8)} plan`);
  expect(page).not.toMatch(/[\x07\x1b]/);
});

test("a Rex tab opens unfocused in the session sflow runs in, once, and a failure costs one line", async () => {
  const { run, bin, root } = setup(), calls = join(root, "calls");
  writeFileSync(join(bin, "rex"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n[ "$1" = run ] && echo '{"window_id":"window:9","block_ids":["block:9"]}'\nexit 0\n`); chmodSync(join(bin, "rex"), 0o700);
  const env = { ...process.env, PATH: bin + ":" + oldPath, REX_BLOCK: "block:1" }, warnings: string[] = [];
  process.env.PATH = env.PATH;
  const make = () => new Tabs(run, "rex", ["/opt/sflow"], async () => true, "zh", l => warnings.push(l), env);
  const tabs = make();
  await tabs.poll(); expect(existsSync(calls)).toBe(false); // nothing has started
  run.steps.plan.status = "starting"; await tabs.poll(); await tabs.poll(); await make().poll();
  const lines = readFileSync(calls, "utf8").trim().split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toStartWith("run -s block:1 --autostart=false --focus=false --json --shell=none"); expect(lines[0]).toEndWith(`-- /opt/sflow view ${run.id} plan`);
  expect(lines[1]).toBe("window rename window:9 -s block:9 --autostart=false -- view · 计划");
  expect(warnings).toEqual([]);
  writeFileSync(join(bin, "rex"), "#!/bin/sh\necho 'server gone' >&2; exit 1\n");
  run.steps["review-1"].status = "running"; const failing = make(); await failing.poll(); await failing.poll();
  expect(warnings).toHaveLength(1); expect(warnings[0]).toContain("server gone"); expect(run.steps["review-1"].status).toBe("running");
});

// The user's tmux here is a private server of the test; sflow's own is the run's, as always.
tmuxTest("a tmux tab shows the agent, its prompt and its result, and closing it leaves the agent alone", async () => {
  const { root, project, bin, run } = setup(), outer = join(root, "o.sock"), cli = [process.execPath, resolve(import.meta.dir, "../src/cli.ts")];
  process.env.PATH = bin + ":" + oldPath;
  writeFileSync(join(bin, "pi"), "#!/bin/sh\necho AGENT-READY\nread line\necho \"GOT $line\"\nprintf 'Proceed?\\n\\n❯ 1. Yes\\n  2. No\\n\\n Enter to confirm\\n'\nwhile :; do sleep 1; done\n"); chmodSync(join(bin, "pi"), 0o700);
  const user = (...a: string[]) => checked(["tmux", "-u", "-S", outer, ...a]);
  const until = async (what: () => Promise<boolean>) => { for (let i = 0; i < 100; i++) { if (await what().catch(() => false)) return; await Bun.sleep(100); } throw new Error("timed out: " + what); };
  const rt = new TmuxRuntime(["/bin/true"]);
  writeFileSync(join(run.dir, "driver.lock"), String(process.pid));
  try {
    await user("-f", "/dev/null", "new-session", "-d", "-s", "mine", "-n", "work", "-x", "80", "-y", "24", "/bin/sh");
    const env = { ...process.env, SFLOW_HOME: process.env.SFLOW_HOME!, TMUX: `${outer},${(await user("display-message", "-p", "#{pid}")).trim()},0`, TMUX_PANE: (await user("display-message", "-p", "#{pane_id}")).trim() };
    Object.assign(run.steps.plan, { status: "launching", startedAt: Date.now() }); await rt.create(run, run.workflow.steps[0]);
    run.steps.plan.status = "running"; saveRun(run);
    const warnings: string[] = [], tabs = new Tabs(run, "tmux", cli, (r, id) => rt.exists(r, id), "zh", l => warnings.push(l), env);
    await tabs.poll(); expect(warnings).toEqual([]);
    const windows = async () => (await user("list-windows", "-t", "mine", "-F", "#{window_active} #{window_name}")).trim().split("\n");
    const page = () => user("capture-pane", "-p", "-t", "mine:1");
    expect(await windows()).toEqual(["1 work", "0 view · 计划"]);
    await until(async () => { const p = await page(); return p.includes("AGENT-READY") && p.includes("计划 · 第 1 步，共 2 步 · 在跑"); });
    await user("send-keys", "-t", "mine:1", "hello", "Enter");
    await until(async () => (await page()).includes("GOT hello"));
    await until(async () => (await page()).includes("等你确认") && (await windows())[1] === "0 ✋ view · 计划");
    // The user renames the window: their name stays.
    await user("rename-window", "-t", "mine:1", "我的名字");
    await user("kill-window", "-t", "mine:1");
    expect(await rt.exists(run, "plan")).toBe(true);
    await tabs.poll(); expect(await windows()).toEqual(["1 work"]);
    // Opened by hand again, it stays for the result after the session ends.
    await user("new-window", "-d", "-n", "again", "-t", "mine:", "-e", `SFLOW_HOME=${env.SFLOW_HOME}`, "-e", "SFLOW_LANG=en", ...cli, "view", run.id, "plan");
    await until(async () => (await page()).includes("waiting for you"));
    Object.assign(run.steps.plan, { status: "done", finishedAt: Date.now(), result: { status: "done", summary: "planned it" } }); saveRun(run); await rt.stop(run, "plan");
    await until(async () => { const p = await page(); return p.includes("It reported: planned it") && p.includes("Press Enter to close"); });
    await user("send-keys", "-t", "mine:1", "Enter");
    await until(async () => (await windows()).length === 1);
  } finally { await rt.stop(run, "plan").catch(() => {}); await user("kill-server").catch(() => {}); }
}, 30_000);

test("auto views exit on success or cancellation but manual and failed views remain", async () => {
  const { closeCompletedView, tabTitle } = await import("../src/view");
  const { run } = setup();
  run.workflow.name = "task#1\x1b\n";
  expect(tabTitle(run, "plan", "en")).toBe("task＃1 · plan");
  for (const kind of ["rex", "tmux"]) {
    const env = { SFLOW_VIEW_TAB: kind };
    for (const state of ["done", "cancelled"]) expect(closeCompletedView(state, env)).toBe(true);
    for (const state of ["failed", "blocked", "waiting", "uncertain", "running"]) expect(closeCompletedView(state, env)).toBe(false);
    expect(closeCompletedView("done", { ...env, SFLOW_VIEW_CLOSE: "never" })).toBe(false);
  }
  expect(closeCompletedView("done", {})).toBe(false);
});

test("subcommand help takes precedence over paths and never launches a run", () => {
  const invoke = (...args: string[]) => Bun.spawnSync([process.execPath, "src/cli.ts", ...args], { env: { ...process.env, SFLOW_NO_UPDATE_CHECK: "1" } });
  for (const cmd of ["run", "stop", "answer", "init", "validate", "doctor"]) {
    const result = invoke(cmd, "--help");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("sflow " + cmd);
  }
  expect(invoke("run", "--bogus").stderr.toString()).toContain("unknown option: --bogus");
});

test("batch answers preview only owned prompts and bind confirmation to choice and attempt", async () => {
  const { matchingPrompt, previewId } = await import("../src/batch-answer");
  const { parseMenu } = await import("../src/prompt");
  const { run } = setup();
  run.steps.plan.status = "starting";
  const screen = "Pick a color\n› Blue\n  Green\nEnter to confirm";
  const runtime = { screen: async () => screen, keys: async () => { throw Error("preview must never send"); } };
  const id = parseMenu(screen)!.id;
  const target = (await matchingPrompt(run, "plan", id, runtime))!;
  expect(target.step).toBe("plan");
  expect(previewId([target], 1)).not.toBe(previewId([target], 2));
  expect(previewId([target], 1)).not.toBe(previewId([{ ...target, attempt: 2 }], 1));
  expect(await matchingPrompt(run, "plan", "00000000", runtime)).toBeUndefined();
  run.workflow.steps[0].session = "other";
  expect(await matchingPrompt(run, "plan", id, runtime)).toBeUndefined();
});
