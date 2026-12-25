import { test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdoptedSessions } from "../src/adopt";
import { leaveRequest } from "../src/changes";
import { parseSteps, parseWorkflow } from "../src/config";
import { tick } from "../src/engine";
import { HostRouter } from "../src/hostrun";
import { approvalLines, decideApproval, loadContent } from "../src/human";
import { eventProof } from "../src/protocol";
import { retryStep } from "../src/retry";
import type { TmuxRuntime } from "../src/runtime";
import { createRun, loadRun, saveRun } from "../src/store";
import type { Message, Run, Transport } from "../src/types";
import { workerReport, workerTask } from "../src/worker";

const dirs: string[] = [], KEYS = ["SFLOW_HOME", "SFLOW_RUN_ID", "SFLOW_STEP_ID", "SFLOW_TOKEN"], saved = KEYS.map(k => [k, process.env[k]] as const);
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
const ME = "claude-1a2b3c4d", OTHER = "claude-99999999", THREAD = "01a2a212-d910-4873-8f5a-a29ddb0852ef";
class Channel implements Transport {
  rows: Message[] = []; me = ME;
  async whoami() { return this.me; } async read() { return this.rows; }
  async send(_c: string, body: unknown, from: string) { this.rows.push({ seq: this.rows.length + 1, from, body: JSON.stringify(body) }); }
  says(run: Run, id: string, status: "accepted" | "done" | "failed", actor = ME) {
    const e = { type: "sflow.worker" as const, version: 1 as const, runId: run.id, stepId: id, actor, status, ...(status === "accepted" ? {} : { result: { status, summary: `${id} ${status}` } }) };
    this.rows.push({ seq: this.rows.length + 1, from: actor, body: JSON.stringify({ ...e, proof: eventProof(e, run.steps[id].token) }) });
  }
}
// A stand-in for ocs: `who` prints who.json, `dm` notes its arguments and exits as told.
function setup(steps: object[], concurrency = 1) {
  const home = mkdtempSync(join(tmpdir(), "sf-adopt-")); dirs.push(home); process.env.SFLOW_HOME = join(home, "state");
  const project = join(home, "project"); mkdirSync(join(project, "sub"), { recursive: true });
  const bin = join(home, "ocs"); writeFileSync(bin, `#!/bin/sh\nif [ "$1" = who ]; then cat '${home}/who.json'; else printf '%s\\n' "$2" >> '${home}/dm.log'; printf '%s' "$3" > '${home}/text'; echo refused >&2; exit $(cat '${home}/code'); fi\n`, { mode: 0o755 });
  const who = (...entries: object[]) => writeFileSync(join(home, "who.json"), JSON.stringify({ entries })), code = (n: number) => writeFileSync(join(home, "code"), String(n));
  who({ kind: "claude", id: ME, cwd: project }, { kind: "claude", id: OTHER, cwd: project }); code(0);
  const full = (list: object[]) => list.map(s => ({ cwd: project, agent: "claude", prompt: "task", ...("agent" in s ? {} : { session: ME }), ...s }));
  const run = createRun(parseWorkflow({ version: 1, name: "adopt", concurrency, steps: full(steps) }, home)); dirs.push(join(run.socket, ".."));
  let time = Date.now();
  // Any use of tmux for such a step is a failure: the stand-in has no methods.
  const rt = new HostRouter({} as TmuxRuntime, ["sflow"], new AdoptedSessions(["sflow"], bin, () => time, 0));
  return { run, home, project, who, code, rt, ch: new Channel(), full, later: (ms: number) => { time += ms; }, sent: () => existsSync(join(home, "dm.log")) ? readFileSync(join(home, "dm.log"), "utf8").trim().split("\n") : [], text: () => readFileSync(join(home, "text"), "utf8") };
}
const as = (run: Run, id: string) => Object.assign(process.env, { SFLOW_RUN_ID: run.id, SFLOW_STEP_ID: id, SFLOW_TOKEN: run.steps[id].token });

test("a running session gets the step once, reports like any worker, and takes the next one after it", async () => {
  const { run, rt, ch, sent, text } = setup([{ id: "a" }, { id: "b" }, { id: "c", session: OTHER }]); expect(run.version).toBe(9); expect(loadRun(run.id).version).toBe(9);
  await tick(run, rt, ch); await tick(run, rt, ch);
  // One step at a time per session, and none of the run's single slot is used.
  expect([run.steps.a.status, run.steps.b.status, run.steps.c.status]).toEqual(["starting", "pending", "starting"]); expect(sent().sort()).toEqual([ME, OTHER].sort());
  expect(existsSync(join(run.dir, "a", "worker"))).toBe(true);
  // Another session that got hold of the wrapper is refused, and its signed report does not count.
  as(run, "a"); ch.me = "claude-77777777"; await expect(workerTask(ch)).rejects.toThrow(`given to ${ME}`);
  ch.says(run, "a", "accepted", "claude-77777777"); await tick(run, rt, ch); expect(run.steps.a.actor).toBeUndefined();
  ch.me = ME; expect(((await workerTask(ch)) as { prompt: string }).prompt).toBe("task"); await workerReport(ch, { status: "done", summary: "a is done" });
  await tick(run, rt, ch); expect([run.steps.a.status, run.steps.b.status]).toEqual(["done", "starting"]); expect(sent().length).toBe(3); expect(text()).toContain(join(run.dir, "b", "worker"));
  as(run, "b"); await workerTask(ch); await workerReport(ch, { status: "done", summary: "b is done" }); ch.says(run, "c", "accepted", OTHER); ch.says(run, "c", "done", OTHER);
  await tick(run, rt, ch); expect(run.status).toBe("done");
}, 30_000);
test("a session that is missing or works elsewhere stops the step; nothing is sent or started instead", async () => {
  const { run, project, home, who, rt, ch, sent } = setup([{ id: "a" }, { id: "b", session: OTHER }, { id: "c", agent: "codex", session: `codex-${THREAD}` }]);
  who({ kind: "claude", id: OTHER, cwd: home }, { kind: "codex-task", threadId: THREAD, target: "codex-9dc452c8", cwd: join(project, "sub") });
  await tick(run, rt, ch); expect([run.steps.a.status, run.steps.b.status]).toEqual(["blocked", "blocked"]); expect(run.steps.a.error).toContain("is not there"); expect(run.steps.b.error).toContain("works in");
  expect(run.steps.c.status).toBe("starting"); expect(run.steps.c.adopted!.actor).toBe(`codex-${THREAD}`); expect(sent()).toEqual(["codex-9dc452c8"]); expect(ch.rows.length).toBe(1);
  who({ kind: "claude", id: ME, cwd: project }); await tick(run, rt, ch); expect(run.steps.a.status).toBe("blocked");
  await retryStep(run, "a", {}, rt); await tick(run, rt, ch); expect(run.steps.a).toMatchObject({ status: "starting", attempt: 2 });
}, 30_000);
test("a message that did not wake the session or whose fate is unknown is never sent again", async () => {
  for (const [exit, status] of [[2, "blocked"], [1, "blocked"], [3, "uncertain"]] as const) {
    const { run, code, rt, ch, sent } = setup([{ id: "a" }]); code(exit); await tick(run, rt, ch); expect(run.steps.a.status).toBe(status);
    const again = loadRun(run.id); again.status = "running"; saveRun(again); await tick(again, rt, ch); expect(again.steps.a.status).toBe(status); expect(sent().length).toBe(1);
    // It read the message after all.
    ch.says(again, "a", "accepted"); ch.says(again, "a", "done"); again.status = "running"; await tick(again, rt, ch); expect(again.steps.a.status).toBe("done");
  }
  // The driver died while sending.
  const { run, rt, ch, sent } = setup([{ id: "a" }]); run.steps.a.status = "launching"; await tick(run, rt, ch); expect(run.steps.a).toMatchObject({ status: "uncertain" }); expect(sent()).toEqual([]);
}, 30_000);
test("a busy session is waited for; one that is gone or silent leaves the step for a person", async () => {
  const { run, who, rt, ch, later } = setup([{ id: "a", timeoutSeconds: 600 }]); await tick(run, rt, ch);
  run.steps.a.startedAt! -= 300_000; await tick(run, rt, ch); expect(run.steps.a.status).toBe("starting"); // far past any readiness limit
  ch.says(run, "a", "accepted"); run.steps.a.startedAt! -= 600_000; await tick(run, rt, ch); expect(run.steps.a.status).toBe("running"); // counted from its acceptance
  who(); later(31_000); await tick(run, rt, ch); expect(run.steps.a.status).toBe("running"); later(60_000); await tick(run, rt, ch); expect(run.steps.a.status).toBe("running");
  later(61_000); await tick(run, rt, ch); expect(run.steps.a).toMatchObject({ status: "uncertain", error: expect.stringContaining("never reported an end") });
  await expect(retryStep(run, "a", {}, rt)).rejects.toThrow("--inspected"); await expect(retryStep(run, "a", { inspected: "idle", stopWorker: true }, rt)).rejects.toThrow("does not close it");
  const slow = setup([{ id: "a", timeoutSeconds: 600 }]); await tick(slow.run, slow.rt, slow.ch); slow.run.steps.a.startedAt! -= 601_000; await tick(slow.run, slow.rt, slow.ch); expect(slow.run.steps.a).toMatchObject({ status: "blocked", error: expect.stringContaining("did not take the step") });
}, 30_000);
test("a failed step can go to the same session again; the old wrapper is worth nothing", async () => {
  const { run, rt, ch, sent } = setup([{ id: "a" }]); await tick(run, rt, ch); const old = run.steps.a.token; ch.says(run, "a", "accepted"); ch.says(run, "a", "failed"); await tick(run, rt, ch); expect(run.steps.a.status).toBe("failed");
  await retryStep(run, "a", { note: "again" }, rt); await tick(run, rt, ch); expect(sent().length).toBe(2); expect(run.steps.a.status).toBe("starting"); expect(run.steps.a.token).not.toBe(old);
  as(run, "a"); expect(await workerTask(ch)).toMatchObject({ attempt: 2, retry: { note: "again" } }); await workerReport(ch, { status: "done", summary: "fine now" }); await tick(run, rt, ch); expect(run.status).toBe("done");
}, 30_000);
test("nothing reaches the session before the user approves, and the page says who does it", async () => {
  const { run, rt, ch, sent, full } = setup([{ id: "look" }, { id: "ok", agent: "approval", prompt: "Go on?", dependsOn: ["look"] }, { id: "act", dependsOn: ["ok"] }]);
  await tick(run, rt, ch); ch.says(run, "look", "accepted"); ch.says(run, "look", "done"); await tick(run, rt, ch); await tick(run, rt, ch); expect(run.steps.ok.status).toBe("waiting"); expect(sent().length).toBe(1);
  // Not even its own signed report of the approval counts.
  ch.says(run, "ok", "accepted"); ch.says(run, "ok", "done"); await tick(run, rt, ch); expect(run.steps.ok.status).toBe("waiting");
  const page = () => approvalLines(run, loadContent(run, "ok"), "1234", "en").join("\n"); expect(page()).toContain(`act: ${ME}, changes files`); expect(page()).toContain("not listed here");
  leaveRequest(run, { add: { steps: parseSteps(full([{ id: "beside" }]), run.dir) } }); await tick(run, rt, ch); expect(run.version).toBe(9); expect(page()).toContain("beside"); expect(page()).toContain("not waiting for your approval");
  ch.says(run, "beside", "accepted"); ch.says(run, "beside", "done"); decideApproval(run, run.workflow.steps[1], run.steps.ok.approval!.sha256, { status: "done" }); await tick(run, rt, ch); expect(run.steps.act.status).toBe("starting"); expect(sent().length).toBe(3);
}, 30_000);
test("the workflow says which session and nothing that only a new one could honour", () => {
  const { project, home } = setup([{ id: "a" }]), parse = (...steps: object[]) => parseWorkflow({ version: 1, name: "x", steps: steps.map(s => ({ cwd: project, agent: "claude", prompt: "p", ...s })) }, home);
  expect(parse({ id: "a", session: ME }).steps[0]).toMatchObject({ session: ME, timeoutSeconds: 14400 });
  for (const session of ["reviewer", "claude-1A2B3C4D", "claude-1a2b3c4d@laptop", "agy-1a2b3c4d", 7]) expect(() => parse({ id: "a", session })).toThrow("OCS id");
  expect(() => parse({ id: "a", session: "codex-1a2b3c4d" })).toThrow("agent must be codex"); expect(() => parse({ id: "a", session: ME, policy: "workspace-write", worktree: true })).toThrow("policy, worktree does not apply");
  expect(() => parse({ id: "a", session: ME }, { id: "b", reuseSession: "a", dependsOn: ["a"] })).toThrow("the same session instead");
});
