import { securityAgentActive } from "./codex-start";
import { attemptOf, previousRound, sessionLead } from "./attempts";
import { beginObservation, endObservation } from "./workspace";
import { saveRun } from "./store";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { buildTask, prefixGroup } from "./context";
import { resolveResult, resultFile } from "./results";
import { nativeActor, validProof } from "./protocol";
import { Pace } from "./pace";
import { approvalStale, ask, settle } from "./human";
import { pendingChanges, startOrder, takeChanges } from "./changes";
import { isHuman, isNative, type Agent } from "./types";
import type { Run, SessionRuntime, Step, StepState, Transport, TaskEvent, Message, WorkerEvent } from "./types";

export const DEPENDENCY_BLOCKED = "dependency did not complete successfully";
export const SLOTS_BLOCKED = "retained/blocked workers or jobs fill concurrency slots; inspect them and use higher concurrency in a new workflow";
const active = new Set(["dispatching", "launching", "starting", "running"]);
const terminal = new Set(["done", "failed", "blocked", "uncertain", "cancelled", "skipped"]);
// A step waiting for a busy host can still start: the run keeps going while it waits.
const waitingForHost = (s: StepState) => s.status === "pending" && s.hostWaitSince !== undefined;
// No host could take the step yet. It waits at most its own timeout, counted from the first
// refusal; then it is blocked with the last reasons. Nothing has started, so retrying is safe.
function hostWait(s: StepState, step: Step, why: string) {
  s.hostWaitSince ??= Date.now();
  if (Date.now() - s.hostWaitSince > step.timeoutSeconds * 1000) {
    s.status = "blocked"; s.error = `no host could take this step within ${step.timeoutSeconds}s: ${why}`; delete s.hostWaitSince;
  } else { s.status = "pending"; s.error = `waiting for a host: ${why}`; }
}
// A skipped step (its when did not hold) counts as finished for whatever comes after it.
const finished = (status: string) => status === "done" || status === "skipped";
export function field(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>)[k] : undefined, value);
}
// The result a when/expect looks at: the full report, or { status: "skipped" } for a skipped step.
function outcome(run: Run, id: string): Record<string, unknown> {
  const s = run.steps[id];
  return s.status === "skipped" ? { status: "skipped" } : { ...resolveResult(run, id, s.result!), status: s.status };
}
// Undecidable (a field the report left out) is not "false": the step stops for a person.
export function decideWhen(run: Run, step: Step): { run: boolean } | { error: string } {
  for (const [dep, want] of Object.entries(step.when ?? {})) {
    const got = outcome(run, dep);
    for (const [path, value] of Object.entries(want)) {
      const actual = field(got, path);
      if (actual === undefined && got.status !== "skipped") return { error: `${dep} reported no ${path}; cannot decide whether ${step.id} runs` };
      if (actual !== value) return { run: false };
    }
  }
  return { run: true };
}
export function parseBody(row: Message): unknown {
  try { return JSON.parse(row.body); } catch { return null; }
}
export function isTask(value: unknown, run: Run, stepId: string): value is TaskEvent {
  const e = value as TaskEvent | null;
  return !!e && e.type === "sflow.task" && e.version === 1 && e.runId === run.id && e.stepId === stepId && (e.attempt ?? 1) === attemptOf(run.steps[stepId]);
}
// A step placed on another host reports only through that host's channel (sequence numbers are per machine).
function fromItsHost(run: Run, row: Message, stepId: string): boolean {
  const state = run.steps[stepId], step = run.workflow.steps.find(s => s.id === stepId);
  const remote = !!state?.host && state.host !== "local" && step?.agent !== "command";
  return remote ? row.host === state.host : row.host === undefined;
}
export function reconcile(run: Run, rows: Message[]) {
  for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
    const e = parseBody(row) as WorkerEvent | null;
    if (!e || e.type !== "sflow.worker" || e.version !== 1 || e.runId !== run.id) continue;
    const state = run.steps[e.stepId];
    const owner = run.workflow.steps.find(s => s.id === e.stepId), agent = owner?.agent as Agent;
    // Command steps and people have no worker; nothing said in the channel can finish them.
    if (!state || !owner || !isNative(owner) || !fromItsHost(run, row, e.stepId) || !validProof(e, state.token) || row.from !== e.actor ||
      !nativeActor(e.actor, agent, { runId: run.id, stepId: e.stepId })) continue;
    if (state.actor && state.actor !== e.actor) continue;
    if (owner.session && state.adopted?.actor !== e.actor) continue;
    // A new attempt is a new session: the one that ran an earlier attempt cannot be its worker.
    if (agent !== "agy" && !owner.session && state.attempts?.some(a => a.actor === e.actor)) continue;
    const previous = previousRound(run, run.workflow.steps.find(s => s.id === e.stepId)!);
    if (previous && (run.steps[previous].status !== "done" || run.steps[previous].actor !== e.actor)) continue;
    // Only workers that this driver actually tried to create can report.
    if (["pending", "dispatching", "cancelled", "skipped"].includes(state.status)) continue;
    if (e.status === "accepted") {
      if (["done", "failed", "blocked"].includes(state.status) && state.result) continue;
      state.actor = e.actor; state.status = "running"; delete state.possibleKeychainSince; state.lifecycle = "active"; delete state.error;
      state.acceptedAt ??= row.ts && Number.isFinite(Date.parse(row.ts)) ? Date.parse(row.ts) : Date.now();
    } else if (["done", "failed", "blocked"].includes(e.status)) {
      if (!state.actor || !e.result || typeof e.result !== "object" || Array.isArray(e.result)) continue;
      if (["done", "failed", "blocked"].includes(state.status) && state.result) continue;
      let result: Record<string, unknown>;
      // A remote report names the host's file; the driver checks and keeps its own copy.
      if (row.host && typeof e.result.fullResultFile === "string" && typeof e.result.sha256 === "string") e.result = { ...e.result, fullResultFile: resultFile(run, e.stepId, e.result.sha256) };
      try { result = resolveResult(run, e.stepId, e.result); } catch {
        state.status = "blocked"; state.error = "terminal report evidence missing or corrupted; inspect result file/hash"; continue;
      }
      state.status = e.status; state.result = e.result.fullResultFile ? e.result : result; delete state.error;
      state.finishedAt ??= row.ts && Number.isFinite(Date.parse(row.ts)) ? Date.parse(row.ts) : Date.now();
      const expect = run.workflow.steps.find(s => s.id === e.stepId)?.expect;
      const miss = e.status === "done" && expect ? Object.entries(expect).find(([path, value]) => field(result, path) !== value) : undefined;
      if (miss) { state.status = "blocked"; state.error = `reported ${miss[0]} = ${JSON.stringify(field(result, miss[0]) ?? null)}, expected ${JSON.stringify(miss[1])}; over to you`; }
    }
  }
}
// concurrency counts native sessions (one per reuse chain, live or retained) and running command jobs together.
function commandsRunning(run: Run): number {
  return run.workflow.steps.filter(x => x.agent === "command" && (active.has(run.steps[x.id].status) || (run.steps[x.id].status === "uncertain" && run.steps[x.id].job))).length;
}
// Live native sessions, one per reuse chain. Sessions no step can use any more are stopped first,
// so a finished worker never holds a slot that a later agent or command step needs.
async function occupancy(run: Run, runtime: SessionRuntime): Promise<number> {
  const groups = new Map<string, Step[]>();
  for (const member of run.workflow.steps.filter(s => isNative(s) && !s.session) as Step[]) {
    const root = sessionLead(run, member);
    groups.set(root, [...(groups.get(root) ?? []), member]);
  }
  let occupied = 0;
  for (const members of groups.values()) {
    const owner = members.find(m => run.steps[m.id].lifecycle === "active") ?? members[0];
    const live = await runtime.exists(run, owner.id);
    const needsLater = members.some(m => run.steps[m.id].status === "pending");
    const busy = members.some(m => active.has(run.steps[m.id].status) || ["blocked", "uncertain", "failed"].includes(run.steps[m.id].status));
    if (live && !busy && !needsLater) {
      await runtime.stop(run, owner.id);
      for (const m of members) run.steps[m.id].lifecycle = "closed";
    } else if (live) {
      occupied++;
      if (!busy) for (const m of members.filter(m => finished(run.steps[m.id].status))) run.steps[m.id].lifecycle = "retained";
    }
  }
  return occupied;
}
// Nothing can free a slot: every one is held by a retained, blocked or uncertain worker or job.
function stuck(run: Run, s: StepState) {
  if (Object.values(run.steps).some(x => active.has(x.status) || x.status === "waiting")) return false;
  s.status = "blocked"; s.error = SLOTS_BLOCKED; saveRun(run);
  return true;
}
// The last look before a step starts: is what the user approved still what is there?
async function gate(run: Run, step: Step): Promise<boolean> {
  try { if (!await approvalStale(run, step)) return false; }
  catch (e) { run.steps[step.id].status = "blocked"; run.steps[step.id].error = `cannot compare with what was approved: ${(e as Error).message}`; }
  saveRun(run); return true;
}
export async function tick(run: Run, runtime: SessionRuntime, transport: Transport) {
  if (existsSync(join(run.dir, "cancel.request"))) {
    for (const step of run.workflow.steps) {
      await runtime.stop(run, step.id); run.steps[step.id].lifecycle = "closed";
      if (!finished(run.steps[step.id].status)) run.steps[step.id].status = "cancelled";
    }
    run.status = "cancelled"; saveRun(run); return;
  }
  await takeChanges(run);
  const sender = `sflow-${run.id}`;
  const rows = await transport.read(run.channel, sender);
  if (runtime.remoteRows) {
    // An unreachable host leaves its steps as they are; its reports are read on a later tick.
    try { rows.push(...await runtime.remoteRows(run)); } catch {}
  }
  reconcile(run, rows); saveRun(run);
  for (const step of run.workflow.steps) {
    try { await endObservation(run, step); }
    catch (e) { run.steps[step.id].status = "blocked"; run.steps[step.id].error = `workspace observation failed: ${String(e)}`; }
    try { await runtime.materialize?.(run, step); }
    catch (e) { run.steps[step.id].status = "blocked"; run.steps[step.id].error = `bringing the remote worktree back failed: ${String(e)}`; }
    if (step.agent === "command" && run.steps[step.id].job && ["running"].includes(run.steps[step.id].status)) await runtime.pollCommand?.(run, step);
  }
  saveRun(run);
  for (const step of run.workflow.steps) {
    const s = run.steps[step.id];
    if (s.status === "blocked" && s.error === DEPENDENCY_BLOCKED && step.dependsOn.every(id => finished(run.steps[id].status))) {
      s.status = "pending"; delete s.error; saveRun(run);
    }
    if (isHuman(step)) {
      try { if (await settle(run, step)) saveRun(run); }
      catch (e) { s.status = "blocked"; s.error = `cannot tell what is being approved: ${(e as Error).message}`; saveRun(run); }
      continue;
    }
    if (step.agent === "command") {
      // A command job left mid-start is asked again by its job id; the host never starts it twice.
      if (s.status === "launching" && s.job && s.job.phase !== "placing" && runtime.startCommand) {
        const r = await runtime.startCommand(run, step);
        if ("ok" in r) { delete s.error; delete s.hostWaitSince; }
        if ("error" in r && s.status === "launching") { s.status = "blocked"; s.error = r.error; }
        saveRun(run);
      }
      continue;
    }
    if (s.status === "launching" || (s.status === "uncertain" && s.uncertainty === "launch")) {
      // Crash between creating the process and recording success: adopting the
      // one exact owned tmux session is safe; creating another is not.
      if (step.session) {
        s.status = "uncertain"; s.uncertainty = "launch"; s.error ??= `whether ${step.session} got the assignment is unknown; it is not sent again`;
      } else if (previousRound(run, step)) {
        s.status = "uncertain"; s.uncertainty = "launch"; s.error = "continuation delivery unknown; wait for signed acceptance, no automatic resend";
      } else if (await runtime.exists(run, step.id)) { s.status = "starting"; delete s.uncertainty; delete s.error; }
      else { s.status = "uncertain"; s.uncertainty = "launch"; s.error = "creation outcome unknown; no automatic recreation"; }
      saveRun(run);
    }
    if (s.status === "dispatching" || (s.status === "uncertain" && s.uncertainty === "dispatch")) {
      const assignments = rows.filter(r => r.from === sender && isTask(parseBody(r), run, step.id) && fromItsHost(run, r, step.id));
      if (assignments.length === 1) {
        // Assignment is committed, but a crash may have occurred before launch.
        // No launch was attempted until status=launching was durable.
        s.status = "pending"; delete s.uncertainty; delete s.error;
      } else { s.status = "uncertain"; s.error = "assignment outcome unknown; no automatic resend"; }
      saveRun(run);
    }
    if (["starting", "running"].includes(s.status)) {
      // A prompt the user is still answering keeps readiness open, and readiness restarts once
      // it is answered; the step timeout still bounds the whole wait.
      if (s.status === "starting") {
        const menu = await runtime.waitingOnPrompt?.(run, step.id);
        const possible = !menu && !s.remote && !step.session && step.agent === "codex" &&
          await runtime.waitingOnKeychain?.(run, step.id);
        if (menu || possible || s.possibleKeychainSince !== undefined) {
          if (possible) s.possibleKeychainSince ??= Date.now();
          else delete s.possibleKeychainSince;
          s.promptAt = Date.now();
          saveRun(run);
        }
      }
      const readyFrom = Math.max(s.startedAt ?? Date.now(), s.promptAt ?? 0);
      // An existing session may first finish other work; its own time counts from its acceptance.
      const from = (step.session ? s.acceptedAt : undefined) ?? s.startedAt ?? Date.now();
      if (Date.now() - from > step.timeoutSeconds * 1000) {
        s.status = "blocked"; s.error = step.session ? `${step.session} ${s.acceptedAt ? "did not report" : "did not take the step"} within ${step.timeoutSeconds}s; it was left alone and may still report` : s.possibleKeychainSince !== undefined
          ? "step timed out; check for a possible macOS Keychain dialog. Worker retained. Do not resend the task"
          : "step timed out; worker retained for inspection"; saveRun(run);
      } else if (s.status === "starting" && !step.session && Date.now() - readyFrom > step.readyTimeoutSeconds * 1000) {
        const seen = await runtime.diagnose?.(run, step.id);
        const keychain = !seen && !s.remote && step.agent === "codex" && securityAgentActive();
        s.status = "blocked";
        s.error = `no acceptance within ${step.readyTimeoutSeconds}s; ${seen ? `the worker screen shows: ${seen}` : "cause unknown (no prompt or error recognised on screen)"}${keychain ? "; macOS SecurityAgent is active. Check for a Keychain dialog before resuming. Do not resend the task" : ""}; inspect with sflow logs ${run.id} ${step.id}`;
        saveRun(run);
      } else if (!await (runtime.alive?.(run, step.id) ?? runtime.exists(run, step.id)) && !await runtime.exists(run, step.id)) {
        s.status = "uncertain"; s.uncertainty = "worker"; s.error = step.session ? `${step.session} is gone and never reported an end` : "worker exited without an explicit completion report"; saveRun(run);
      }
    }
  }
  for (const step of startOrder(run)) {
    const s = run.steps[step.id];
    if (s.status !== "pending") continue;
    if (step.dependsOn.some(id => terminal.has(run.steps[id].status) && !finished(run.steps[id].status))) {
      s.status = "blocked"; s.error = DEPENDENCY_BLOCKED; saveRun(run); continue;
    }
    if (!step.dependsOn.every(id => finished(run.steps[id].status))) continue;
    if (step.when) {
      let decision: ReturnType<typeof decideWhen>;
      try { decision = decideWhen(run, step); } catch (e) { decision = { error: `dependency evidence unavailable: ${String(e)}` }; }
      if ("error" in decision) { s.status = "blocked"; s.error = decision.error; saveRun(run); continue; }
      if (!decision.run) { s.status = "skipped"; s.finishedAt = Date.now(); saveRun(run); continue; }
    }
    if (isHuman(step)) {
      try { if (!await approvalStale(run, step)) await ask(run, step); }
      catch (e) { s.status = "blocked"; s.error = `cannot tell what is being approved: ${(e as Error).message}`; }
      saveRun(run); continue;
    }
    if (step.agent === "command") {
      if (await occupancy(run, runtime) + commandsRunning(run) >= run.workflow.concurrency) { stuck(run, s); continue; }
      if (await gate(run, step)) continue;
      if (!runtime.startCommand) { s.status = "blocked"; s.error = "this runtime cannot run command steps"; saveRun(run); continue; }
      s.status = "launching"; s.startedAt ??= Date.now(); saveRun(run);
      let r: Awaited<ReturnType<NonNullable<SessionRuntime["startCommand"]>>>;
      try { r = await runtime.startCommand(run, step); } catch (e) { r = { error: (e as Error).message }; }
      if ("wait" in r) { delete s.startedAt; hostWait(s, step, r.wait); }
      else if ("error" in r && s.status === "launching") { s.status = "blocked"; s.error = r.error; delete s.hostWaitSince; }
      else { delete s.hostWaitSince; if ("ok" in r) delete s.error; }
      saveRun(run); continue;
    }
    if (step.session) {
      // One step at a time for each session; it takes none of the run's slots.
      if (run.workflow.steps.some(x => x.session === step.session && active.has(run.steps[x.id].status))) continue;
      const why = runtime.reach ? await runtime.reach(run, step) : "this runtime cannot use existing sessions";
      if (why) { s.status = "blocked"; s.error = why; saveRun(run); continue; }
    }
    const group = prefixGroup(step);
    // Let the first matching worker begin its response before a sibling is
    // launched. This only enables compatible caching; it never claims a hit.
    if (group && Object.values(run.steps).some(other => other.prefixGroup === group && other.status === "starting" && Date.now() - (other.startedAt ?? 0) < (run.workflow.prefixWarmupMs ?? 0))) continue;
    // Stop only a whole worker group with no active or possible future round.
    const occupied = await occupancy(run, runtime), previous = previousRound(run, step);
    if (!previous && !step.session && occupied + commandsRunning(run) >= run.workflow.concurrency) { stuck(run, s); continue; }
    if (previous && run.steps[previous].status !== "done") {
      s.status = "blocked"; s.error = "reuseSession ancestor did not report done; no continuation"; saveRun(run); continue;
    }
    if (await gate(run, step)) continue;
    // Placement first: a continuation inherits its chain's host, where its retained worker lives.
    if (step.host && !s.remote) {
      if (!runtime.placeAgent) { s.status = "blocked"; s.error = "this runtime cannot place steps on hosts"; saveRun(run); continue; }
      let r: Awaited<ReturnType<NonNullable<SessionRuntime["placeAgent"]>>>;
      try { r = await runtime.placeAgent(run, step); } catch (e) { r = { error: (e as Error).message }; }
      if ("wait" in r) { hostWait(s, step, r.wait); saveRun(run); continue; }
      delete s.hostWaitSince;
      if ("error" in r) { s.status = "blocked"; s.error = r.error; saveRun(run); continue; }
      delete s.error; saveRun(run);
    }
    if (previous && (!runtime.continue || !await runtime.exists(run, step.id))) {
      s.status = "uncertain"; s.uncertainty = "worker"; s.error = "retained worker unavailable; no automatic recreation"; saveRun(run); continue;
    }
    try { await beginObservation(run, step); } catch (e) {
      s.status = "blocked"; s.error = `workspace observation failed: ${String(e)}`; saveRun(run); continue;
    }
    const assignments = rows.filter(r => r.from === sender && isTask(parseBody(r), run, step.id) && fromItsHost(run, r, step.id));
    if (assignments.length > 1) { s.status = "uncertain"; s.error = "duplicate assignments found"; saveRun(run); continue; }
    if (!assignments.length) {
      s.status = "dispatching"; saveRun(run);
      let task: TaskEvent;
      // Ends a step whose assignment was never sent; a first round placed on a host gives its slot back.
      const unsent = async (status: "blocked" | "failed", error: string) => {
        s.status = status; s.error = error; saveRun(run);
        if (s.remote && !previous) await runtime.stop(run, step.id).catch(() => {});
      };
      try { task = buildTask(run, step); } catch (e) { await unsent("blocked", `dependency evidence unavailable: ${String(e)}`); continue; }
      if (Buffer.byteLength(JSON.stringify(task)) > 99000) { await unsent("failed", "assignment exceeds OCS message limit; shorten prompt or dependency fan-in"); continue; }
      try { if (runtime.remoteStep?.(run, step.id)) await runtime.sendTask!(run, step, task); else await transport.send(run.channel, task, sender); }
      catch (e) {
        if ((e as { notSent?: boolean }).notSent) { await unsent("blocked", `assignment not sent: ${(e as Error).message}`); continue; }
        s.status = "uncertain"; s.uncertainty = "dispatch"; s.error = String(e); saveRun(run); continue;
      }
    }
    s.status = "launching"; s.startedAt = Date.now(); s.prefixGroup = group; saveRun(run);
    try {
      if (previous) await runtime.continue!(run, step); else await runtime.create(run, step);
      s.status = "starting"; s.lifecycle = "active";
    }
    catch (e) {
      s.error = step.session ? (e as Error).message : String(e);
      if ((e as { notWoken?: boolean }).notWoken) s.status = "blocked"; else { s.status = "uncertain"; s.uncertainty = "launch"; }
    }
    saveRun(run);
  }
  // A request that arrived during this look may add steps: the run does not end before it is read.
  if (pendingChanges(run).length) { saveRun(run); return; }
  if (Object.values(run.steps).every(s => finished(s.status))) {
    run.status = "done";
    for (const step of run.workflow.steps) { await runtime.stop(run, step.id); run.steps[step.id].lifecycle = "closed"; }
    await runtime.finish?.(run);
  } else if (!Object.values(run.steps).some(s => active.has(s.status) || s.status === "waiting" || waitingForHost(s))) run.status = "blocked";
  saveRun(run);
}
export async function drive(run: Run, runtime: SessionRuntime, transport: Transport, pace = new Pace(run), looked?: () => Promise<void>) {
  while (run.status === "running") {
    await tick(run, runtime, transport);
    pace.beat();
    await looked?.();
    if (run.status === "running") await pace.wait();
  }
  return run;
}
