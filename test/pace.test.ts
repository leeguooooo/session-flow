import { test, expect, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAST_MS, Pace, QUIET_AFTER_MS, SLOW_MS, nudge } from "../src/pace";
import { HostRouter } from "../src/hostrun";
import { Progress } from "../src/progress";
import type { TmuxRuntime } from "../src/runtime";
import type { Run, Step } from "../src/types";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function fixture(status = "running") {
  const dir = mkdtempSync(join(tmpdir(), "sf-pace-")); dirs.push(dir); mkdirSync(join(dir, ".protocol"));
  const steps = ["a", "b"].map(id => ({ id, agent: "claude", dependsOn: [] })) as unknown as Step[];
  return { id: "run", dir, status: "running", createdAt: Date.now(), workflow: { version: 1, name: "t", concurrency: 2, steps },
    steps: { a: { status, token: "t", session: "sf-a" }, b: { status: "pending", token: "t", session: "sf-b" } } } as unknown as Run;
}
const menu = " Do you want to proceed?\n\n ❯ 1. Yes\n   2. No\n\n Enter to confirm · Esc to cancel";

test("a quiet run is looked at less often, and any change makes it fast again", () => {
  const run = fixture(); let now = 0; const pace = new Pace(run, () => now);
  expect(pace.interval()).toBe(FAST_MS);
  now = QUIET_AFTER_MS - 1; pace.beat(); expect(pace.interval()).toBe(FAST_MS);
  now = QUIET_AFTER_MS; pace.beat(); expect(pace.interval()).toBe(SLOW_MS);
  run.steps.a.promptAt = now; pace.beat(); expect(pace.interval()).toBe(SLOW_MS); // bookkeeping is not a change
  run.steps.a.status = "done"; pace.beat(); expect(pace.interval()).toBe(FAST_MS);
});
test("starting steps and prompts waiting for the user never slow down", () => {
  const run = fixture("starting"); let now = 0; const pace = new Pace(run, () => now);
  for (const status of ["dispatching", "launching", "starting"] as const) { run.steps.a.status = status; pace.beat(); now += 10 * QUIET_AFTER_MS; expect(pace.interval()).toBe(FAST_MS); }
  run.steps.a.status = "running"; pace.beat(); now += QUIET_AFTER_MS; expect(pace.interval()).toBe(SLOW_MS);
  pace.waitingForUser(true); now += 10 * QUIET_AFTER_MS; expect(pace.interval()).toBe(FAST_MS);
  pace.waitingForUser(false); expect(pace.interval()).toBe(FAST_MS); // just answered
  now += QUIET_AFTER_MS; expect(pace.interval()).toBe(SLOW_MS);
});
test("a watcher that reloads the record sees a step leave its starting phase", () => {
  const run = fixture("starting"); let now = 0; const pace = new Pace(run, () => now), later = structuredClone(run);
  later.steps.a.status = "running"; expect(pace.follow(later)).toBe(true); expect(pace.follow(structuredClone(later))).toBe(false);
  now = QUIET_AFTER_MS; expect(pace.interval()).toBe(SLOW_MS);
});
test("a report, a cancellation or a prompt ends a slow wait at once", async () => {
  const slow = () => { const run = fixture(); let offset = 0; const pace = new Pace(run, () => Date.now() + offset); offset = QUIET_AFTER_MS; expect(pace.interval()).toBe(SLOW_MS); return { run, pace }; };
  const took = async (act: (r: Run, p: Pace) => void) => {
    const { run, pace } = slow(), at = Date.now(), waiting = pace.wait();
    setTimeout(() => act(run, pace), 1100); await waiting; return Date.now() - at;
  };
  expect(await took(run => nudge(run.dir))).toBeLessThan(SLOW_MS - 1500);
  expect(await took(run => writeFileSync(join(run.dir, "cancel.request"), "x"))).toBeLessThan(SLOW_MS - 1500);
  expect(await took((_r, pace) => pace.waitingForUser(true))).toBeLessThan(SLOW_MS - 1500);
}, 20_000);
test("a report that lands during a look is not waited out", async () => {
  const run = fixture(); let offset = 0; const pace = new Pace(run, () => Date.now() + offset); offset = QUIET_AFTER_MS;
  nudge(run.dir); const at = Date.now(); await pace.wait(); expect(Date.now() - at).toBeLessThan(1000);
});
test("a prompt found by progress keeps the pace fast until it is gone", async () => {
  const run = fixture(); let now = 0, screen = menu; const pace = new Pace(run, () => now), lines: string[] = [];
  const { parseMenu } = await import("../src/prompt");
  const rt = { waitingOnPrompt: async () => parseMenu(screen), screen: async () => screen, keys: async () => {} };
  const progress = new Progress(run, rt, "text", l => lines.push(l), false, pace);
  now = QUIET_AFTER_MS; expect(pace.interval()).toBe(SLOW_MS);
  await progress.poll(); expect(lines.some(l => l.includes("waiting for your answer"))).toBe(true);
  now *= 5; expect(pace.interval()).toBe(FAST_MS);
  screen = "working"; await progress.poll(); now += QUIET_AFTER_MS; expect(pace.interval()).toBe(SLOW_MS);
});
test("looks at the same moment share one capture; keys and stops start a new one", async () => {
  const run = fixture(); let captures = 0, checks = 0, live = true;
  const local = { binary: "tmux", async screen() { captures++; if (!live) throw new Error("no session"); return menu; },
    async exists() { checks++; return live; }, async keys() {}, async stop() { live = false; } } as unknown as TmuxRuntime;
  const rt = new HostRouter(local, ["sflow"]);
  const [menuSeen, alive] = await Promise.all([rt.waitingOnPrompt(run, "a"), rt.alive(run, "a"), rt.alive(run, "a")]);
  expect(menuSeen?.options).toEqual(["Yes", "No"]); expect(alive).toBe(true); expect([captures, checks]).toEqual([1, 0]);
  await rt.keys(run, "a", ["Enter"]); await rt.waitingOnPrompt(run, "a"); expect(captures).toBe(2);
  await rt.stop(run, "a"); expect(await rt.alive(run, "a")).toBe(false); expect(await rt.waitingOnPrompt(run, "a")).toBeNull();
  // Decisions never read the shared look.
  expect(await rt.exists(run, "a")).toBe(false); expect(checks).toBe(2);
});
