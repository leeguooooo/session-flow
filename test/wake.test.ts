import { test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkflow } from "../src/config";
import { drive, tick } from "../src/engine";
import { decide } from "../src/human";
import type { Menu } from "../src/prompt";
import { eventProof } from "../src/protocol";
import { createRun, loadRun, saveRun } from "../src/store";
import type { Message, Run, SessionRuntime, Step, Transport } from "../src/types";
import { Waker, wakeAddress } from "../src/wake";

const dirs: string[] = [], home0 = process.env.SFLOW_HOME, LEAD = "claude-1a2b3c4d";
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); if (home0 === undefined) delete process.env.SFLOW_HOME; else process.env.SFLOW_HOME = home0; });
class Channel implements Transport {
  rows: Message[] = [];
  async whoami() { return "codex-12345678"; } async read() { return this.rows; }
  async send(_c: string, body: unknown, from: string) { this.rows.push({ seq: this.rows.length + 1, from, body: JSON.stringify(body) }); }
  says(run: Run, id: string, ...states: ("accepted" | "done" | "failed")[]) { const actor = `codex-${String(run.workflow.steps.findIndex(s => s.id === id)).padStart(8, "0")}`; for (const status of states) {
    const e = { type: "sflow.worker" as const, version: 1 as const, runId: run.id, stepId: id, actor, status, ...(status === "accepted" ? {} : { result: { status, summary: `${id} ${status}` } }) };
    this.rows.push({ seq: this.rows.length + 1, from: actor, body: JSON.stringify({ ...e, proof: eventProof(e, run.steps[id].token) }) }); } }
}
class Runtime implements SessionRuntime {
  live = new Set<string>(); menus: Record<string, Menu> = {};
  async create(_: Run, s: Step) { this.live.add(s.id); } async exists(_: Run, id: string) { return this.live.has(id); } async stop(_: Run, id: string) { this.live.delete(id); }
  async waitingOnPrompt(_: Run, id: string) { return this.menus[id] ?? null; }
}
// A stand-in for ocs that notes each dm: its level, then its text.
function setup(steps: object[], code = 0) {
  const home = mkdtempSync(join(tmpdir(), "sf-wake-")); dirs.push(home); process.env.SFLOW_HOME = join(home, "state"); const project = join(home, "project"); mkdirSync(project);
  const ocs = join(home, "ocs"); writeFileSync(ocs, `#!/bin/sh
case "$1" in help) echo '${"--as-decision"}';; who) echo '{"entries":[{"id":"${LEAD}"}]}';; whoami) echo '{"id":"${LEAD}"}';; dm) printf '%s\\n%s\\n=====\\n' "$2 $6" "$3" >> '${home}/dm.log'; echo gone >&2; exit ${code};; esac
`, { mode: 0o755 });
  const run = createRun(parseWorkflow({ version: 1, name: "wake", concurrency: 8, steps: steps.map(s => ({ cwd: project, agent: "codex", prompt: "task", ...s })) }, home)); dirs.push(join(run.socket, "..")); run.wake = LEAD; saveRun(run);
  const rt = new Runtime(), ch = new Channel(), warned: string[] = []; let time = 0; const make = (r = run) => new Waker(r, rt, ocs, l => warned.push(l), () => time);
  const sent = () => existsSync(join(home, "dm.log")) ? readFileSync(join(home, "dm.log"), "utf8").split("=====\n").filter(Boolean) : [];
  return { run, home, ocs, rt, ch, warned, make, sent, pass: (ms: number) => { time += ms; } };
}

test("the coordinator hears of decisions, stops, opened steps and the end; everything else is silent", async () => {
  const { run, rt, ch, make, sent } = setup([{ id: "a" }, { id: "b" }, { id: "c", dependsOn: ["a"] }, { id: "d", dependsOn: ["a"] }, { id: "ann", agent: "person", owner: "Ann Example", prompt: "Rotate the key", dependsOn: ["a"] }]);
  const w = make(), look = async () => { await tick(run, rt, ch); await w.look(); await w.stop(); };
  await look(); ch.says(run, "a", "accepted"); await look(); await look(); expect(sent()).toEqual([]); // started, accepted, nothing new
  ch.says(run, "b", "accepted", "done"); await look(); expect(sent()).toEqual([]); // finished, and opens nothing
  // One look, three things, one message.
  ch.says(run, "a", "done"); await look(); await look(); expect(sent().length).toBe(1);
  expect(sent()[0]).toStartWith(`${LEAD} --as-decision\n`); expect(sent()[0]).toContain("Finished: a. Started: c, d."); expect(sent()[0]).toContain("ann waits for Ann Example"); expect(sent()[0]).toContain("sflow mark");
  ch.says(run, "c", "accepted", "failed"); await look(); await look(); expect(sent().length).toBe(2); expect(sent()[1]).toContain('c is failed: "c failed"');
  decide(run, run.workflow.steps[4], { status: "done", summary: "rotated", via: "session", source: "chat" }); ch.says(run, "d", "accepted", "done"); await look(); expect(run.status).toBe("blocked"); expect(sent().length).toBe(3); expect(sent()[2]).toContain("nothing drives it now"); expect(sent()[2]).not.toContain("c is failed");
}, 30_000);
test("an opened step alone waits for the coordinator's turn to end, and a finished run is told once", async () => {
  const { run, rt, ch, make, sent } = setup([{ id: "a" }, { id: "b", dependsOn: ["a"] }]), w = make();
  await tick(run, rt, ch); ch.says(run, "a", "accepted", "done"); const going = drive(run, rt, ch, undefined, () => w.look());
  while (run.steps.b.status !== "starting") await Bun.sleep(10); ch.says(run, "b", "accepted", "done"); await going; await w.stop();
  expect(sent().map(m => m.split("\n")[0])).toEqual([`${LEAD} --as-result`, `${LEAD} --as-result`]); expect(sent()[1]).toContain("The run is done");
}, 30_000);
test("a restarted driver does not repeat itself; one that starts waking later skips old news but not open questions", async () => {
  const { run, rt, ch, make, sent } = setup([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "ok", agent: "approval", prompt: "Publish?", dependsOn: ["a"] }]);
  await tick(run, rt, ch); ch.says(run, "a", "accepted", "done"); await tick(run, rt, ch); const late = make(); await late.look(); await late.stop();
  expect(sent().length).toBe(1); expect(sent()[0]).not.toContain("Started"); expect(sent()[0]).toContain("You cannot answer it for them"); expect(sent()[0]).not.toContain("sflow mark");
  const again = make(loadRun(run.id)); await again.look(); await again.stop(); expect(sent().length).toBe(1);
  delete run.wake; run.steps.b.status = "failed"; const off = make(); await off.look(); expect(sent().length).toBe(1);
}, 30_000);
test("a prompt is told after ten seconds, again when it comes back, and not at all when answered at once", async () => {
  const { run, rt, ch, make, sent, pass } = setup([{ id: "a" }]), w = make(), menu = (id: string): Menu => ({ id, question: ["Run ls?"], options: ["Yes", "No"] }) as Menu, look = async () => { await w.look(); await w.stop(); };
  await tick(run, rt, ch); rt.menus.a = menu("m1"); await look(); pass(9_000); await look(); delete rt.menus.a; await look(); expect(sent()).toEqual([]);
  for (const n of [1, 2]) { rt.menus.a = menu("m1"); await look(); pass(10_000); await look(); await look(); expect(sent().length).toBe(n); delete rt.menus.a; await look(); }
  expect(sent()[0]).toContain("1) Yes; 2) No"); expect(sent()[0]).toContain("The user chooses");
}, 30_000);
test("a failed wake is said once and never repeated; long news still fits one message", async () => {
  const { run, rt, ch, make, sent, warned } = setup(Array.from({ length: 40 }, (_, i) => ({ id: `s${i}` })), 2), w = make(); await tick(run, rt, ch);
  for (const s of Object.values(run.steps)) { s.status = "failed"; s.error = "x".repeat(300); } await w.look(); await w.look(); await w.stop();
  expect(sent().length).toBe(1); expect(warned).toEqual([expect.stringContaining("could not wake")]); expect(Buffer.byteLength(sent()[0])).toBeLessThan(3600); expect(sent()[0]).toMatch(/and \d+ more/);
}, 30_000);
test("a wrong address is refused before anything starts", async () => {
  const { ocs } = setup([{ id: "a" }]); expect(await wakeAddress("me", ocs)).toBe(LEAD); expect(await wakeAddress(LEAD, ocs)).toBe(LEAD);
  await expect(wakeAddress("claude-00000000", ocs)).rejects.toThrow("no running session"); await expect(wakeAddress("--json", ocs)).rejects.toThrow("OCS id");
}, 30_000);

test("a driver error tells only a subscribed coordinator how to resume", async () => {
  const { run, make, sent } = setup([{ id: "a" }]);
  const w = make();
  w.driverStopped();
  await w.stop();
  expect(sent()).toHaveLength(1);
  expect(sent()[0]).toContain(`sflow resume ${run.id}`);
  run.wake = undefined;
  w.driverStopped();
  await w.stop();
  expect(sent()).toHaveLength(1);
});

test("two runs wake one coordinator once for matching prompts, without sending keys", async () => {
  const { run, rt, make, sent, pass } = setup([{ id: "a" }]);
  const second = createRun(run.workflow); dirs.push(join(second.socket, ".."));
  second.wake = run.wake;
  run.steps.a.status = second.steps.a.status = "running";
  rt.menus.a = { id: "12345678", question: ["Continue?"], options: ["Yes", "No"], selected: 0 };
  const drivers = [make(), make(second)];
  await Promise.all(drivers.map(w => w.look()));
  pass(11_000);
  await Promise.all(drivers.map(w => w.look()));
  await Promise.all(drivers.map(w => w.stop()));
  expect(sent()).toHaveLength(1);
  for (const r of [run, second]) expect(sent()[0]).toContain(r.id.slice(0, 8));
  expect(sent()[0]).toContain("answer --all 12345678");
}, 15000);

import { collectRuns } from "../src/prompt-group";
test("different coordinators or prompt text never share a batch", async () => {
  const { run } = setup([{ id: "a" }]);
  const r = createRun(run.workflow); dirs.push(join(r.socket, ".."));
  const groups = await Promise.all([
    collectRuns(run.dir, LEAD, "question", 20),
    collectRuns(r.dir, "codex-12345678", "question", 20),
    collectRuns(r.dir, LEAD, "other", 20),
  ]);
  expect(groups).toEqual([[run.id], [r.id], [r.id]]);
});
