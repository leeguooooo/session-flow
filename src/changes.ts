// `sflow add`, `sflow drop` and `sflow first`: more steps for a run that is already going, fewer of
// those that have not begun, and which of them to start first.
//
// Only the holder of the driver lock writes the run record. The command leaves a request in the run
// directory; the driver takes it at the start of its next look, or the command itself when nothing
// drives the run. A request takes effect whole, in one write, or not at all. Steps that are already
// in the run are never edited, so they can never come to depend on a new one.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { attemptOf, sessionLead } from "./attempts";
import { checkSteps, sessionRoot, workspaceRoot } from "./config";
import { behindApproval, refreshApprovals } from "./human";
import { nudge } from "./pace";
import { atomicWrite, loadRun, lockRun, saveRun } from "./store";
import { isNative, type HostConfig, type Run, type RunChange, type Step, type StepState } from "./types";

export interface Change { add?: { steps: Step[]; hosts?: Record<string, HostConfig> }; drop?: { steps: string[]; reason?: string }; first?: { steps: string[] } }

// ---- what a change may do ----
interface Next { steps: Step[]; states: Record<string, StepState>; hosts?: Record<string, HostConfig>; first?: string[]; change: Omit<RunChange, "id" | "at"> }
// Throws the reason when the run, as it is now, cannot take the change. Changes nothing.
export function planChange(run: Run, change: Change): Next {
  if (run.version === 1 || run.mirror) throw new Error("this run's steps cannot be changed here");
  if (run.status === "cancelled" || existsSync(join(run.dir, "cancel.request"))) throw new Error("this run was stopped; start a new run");
  if (run.status === "done") throw new Error("this run has finished; start a new run");
  return change.add ? planAdd(run, change.add) : change.first ? planFirst(run, change.first) : planDrop(run, change.drop!);
}
function planAdd(run: Run, { steps: added, hosts }: NonNullable<Change["add"]>): Next {
  const removed = (run.changes ?? []).flatMap(c => c.dropped ?? []), ids = new Set(added.map(s => s.id));
  for (const s of added) {
    if (run.steps[s.id]) throw new Error(`this run already has a step ${s.id}`);
    if (removed.some(d => d.step.id === s.id)) throw new Error(`${s.id} was dropped from this run; use another name`);
  }
  const steps = [...run.workflow.steps, ...added];
  checkSteps(steps);
  const states = { ...run.steps };
  // Sessions are named after the first step of their chain, as in createRun. A chain that was
  // retried goes on in the session that replaced the original one.
  for (const s of added) {
    const prev = s.reuseSession !== undefined ? states[s.reuseSession] : undefined;
    states[s.id] = { status: "pending", token: randomBytes(24).toString("hex"), session: prev?.session ?? `sf-${sessionRoot(steps, s)}`, ...(prev?.lead ? { lead: prev.lead } : {}) };
  }
  const next: Run = { ...run, workflow: { ...run.workflow, steps }, steps: states }, stepOf = (id: string) => steps.find(s => s.id === id)!;
  for (const s of added) {
    const root = workspaceRoot(steps, s);
    if (isNative(s) && [s.reuseSession, s.workspace].some(id => id !== undefined && !ids.has(id) && (states[id].remote || states[id].host)))
      throw new Error(`${s.id}: ${s.reuseSession ?? s.workspace} already works on another machine; continuing it there with an added step is not supported`);
    if (s.reuseSession !== undefined && !ids.has(s.reuseSession) && states[sessionLead(next, s)].lifecycle === "closed")
      throw new Error(`${s.id}: the session of ${s.reuseSession} is already closed; leave out reuseSession`);
    if (s.workspace !== undefined && !ids.has(root) && !stepOf(root).inPlace && !stepOf(root).host && states[root].status === "done" && !existsSync(join(run.dir, root, "worktree")))
      throw new Error(`${s.id}: the worktree of ${root} is gone`);
  }
  // Approvals. A decision covers what its page showed, so nothing new may go on with an old one.
  const before = (id: string, seen = new Set<string>()): Set<string> => { for (const d of stepOf(id).dependsOn) if (!seen.has(d)) { seen.add(d); before(d, seen); } return seen; };
  const gated = [...steps.filter(s => s.agent === "command" && behindApproval(next, s.id)), ...removed.filter(d => d.gated && d.step.agent === "command").map(d => d.step)];
  for (const s of added) {
    const approvals = [...before(s.id)].filter(id => stepOf(id).agent === "approval"), open = approvals.some(id => !["done", "skipped"].includes(states[id].status));
    if (approvals.length && !open && s.agent !== "approval")
      throw new Error(`${s.id} comes after ${approvals.join(", ")}, which was decided without it; put a new approval step before ${s.id} (it can be in the same file)`);
    const same = !approvals.length && s.agent === "command" ? gated.find(g => JSON.stringify(g.command) === JSON.stringify(s.command)) : undefined;
    if (same) throw new Error(`${s.id} runs the same command as ${same.id}, which waits for an approval; make ${s.id} depend on an approval too`);
  }
  return { steps, states, ...(hosts ? { hosts } : {}), change: { added: added.map(s => s.id) } };
}
// Never begun: no session, job, machine or question ever came of it.
function untouched(s: StepState): boolean {
  return ["pending", "blocked"].includes(s.status) && s.startedAt === undefined && attemptOf(s) === 1 && !s.retry && !s.actor && !s.result && !s.remote && !s.again
    && (!s.job || s.job.phase === "placing");
}
function planDrop(run: Run, { steps: ids, reason }: NonNullable<Change["drop"]>): Next {
  const gone = new Set(ids);
  for (const id of gone) {
    const s = run.steps[id];
    if (!s) throw new Error(`no step ${id}; this run has ${run.workflow.steps.map(x => x.id).join(", ")}`);
    if (!untouched(s)) throw new Error(`${id} is ${s.status}${s.status === "pending" || s.status === "blocked" ? " and has begun before" : ""}; only a step that never started can be dropped`);
  }
  const steps = run.workflow.steps.filter(s => !gone.has(s.id)), left = steps.filter(s => s.dependsOn.some(d => gone.has(d)));
  if (left.length) throw new Error(`${left.map(s => `${s.id} depends on ${s.dependsOn.filter(d => gone.has(d)).join(", ")}`).join("; ")}; drop them in the same command, or keep what they need`);
  if (!steps.length) throw new Error("a run needs at least one step; to end it: sflow stop");
  return { steps, states: Object.fromEntries(Object.entries(run.steps).filter(([id]) => !gone.has(id))),
    change: { dropped: run.workflow.steps.filter(s => gone.has(s.id)).map(step => ({ step, ...(behindApproval(run, step.id) ? { gated: true as const } : {}) })), ...(reason ? { reason } : {}) } };
}
// Only the order in which ready steps get a free slot. Dependencies and approvals hold as before, so
// what a named step still waits for has to come forward with it.
function planFirst(run: Run, { steps: ids }: NonNullable<Change["first"]>): Next {
  const order: string[] = [], waits = (id: string) => ["pending", "blocked"].includes(run.steps[id].status) && run.steps[id].startedAt === undefined;
  const bring = (id: string) => {
    if (order.includes(id) || !waits(id)) return;
    run.workflow.steps.find(s => s.id === id)!.dependsOn.forEach(bring); order.push(id);
  };
  for (const id of ids) {
    if (!run.steps[id]) throw new Error(`no step ${id}; this run has ${run.workflow.steps.map(x => x.id).join(", ")}`);
    if (!waits(id)) throw new Error(`${id} is ${run.steps[id].status}; only a step that has not started can be moved forward`);
    bring(id);
  }
  return { steps: run.workflow.steps, states: run.steps, first: [...order, ...(run.first ?? []).filter(id => !order.includes(id))], change: { first: order } };
}
// The order in which the driver offers free slots.
export function startOrder(run: Run): Step[] {
  const first = (run.first ?? []).flatMap(id => run.workflow.steps.find(s => s.id === id) ?? []);
  return [...first, ...run.workflow.steps.filter(s => !first.includes(s))];
}

// ---- requests ----
// <id>.json is waiting. Renaming it is how it changes hands: to .taken by the holder of the driver
// lock, to .withdrawn by the command that gives up. Only one of the two renames can succeed.
// The name starts with a dot because step ids are directory names here too.
const dirOf = (run: Run) => join(run.dir, ".changes");
const path = (run: Run, id: string, kind: "json" | "taken" | "withdrawn" | "refused") => join(dirOf(run), `${id}.${kind}`);
function moved(from: string, to: string): boolean {
  try { renameSync(from, to); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
}
export const claim = (run: Run, id: string) => moved(path(run, id, "json"), path(run, id, "taken"));
export function withdraw(run: Run, id: string): boolean {
  if (!moved(path(run, id, "json"), path(run, id, "withdrawn"))) return false;
  rmSync(path(run, id, "withdrawn"), { force: true }); return true;
}
export function pendingChanges(run: Run): string[] {
  if (!existsSync(dirOf(run))) return [];
  return [...new Set(readdirSync(dirOf(run)).filter(n => /^[\w-]+\.(json|taken)$/.test(n)).map(n => n.slice(0, n.lastIndexOf("."))))].sort();
}
export function leaveRequest(run: Run, change: Change): string {
  const id = `${Date.now()}-${randomUUID()}`;
  mkdirSync(dirOf(run), { recursive: true, mode: 0o700 });
  atomicWrite(path(run, id, "json"), change);
  return id;
}
// Called only by the holder of the driver lock. A request left as .taken by a crash is finished here:
// its id is in the record if it already took effect.
export async function takeChanges(run: Run): Promise<void> {
  let changed = false;
  for (const id of pendingChanges(run)) {
    if (!claim(run, id) && !existsSync(path(run, id, "taken"))) continue;
    if (!run.changes?.some(c => c.id === id)) {
      let next: Next;
      try { next = planChange(run, JSON.parse(readFileSync(path(run, id, "taken"), "utf8"))); }
      catch (e) { atomicWrite(path(run, id, "refused"), { error: (e as Error).message }); rmSync(path(run, id, "taken"), { force: true }); continue; }
      run.workflow = { ...run.workflow, steps: next.steps }; run.steps = next.states;
      if (next.first) run.first = next.first;
      // What the run froze at its start stays as it was.
      if (next.hosts || next.steps.some(s => s.agent === "command")) run.hosts = { ...next.hosts, ...run.hosts };
      run.changes = [...(run.changes ?? []), { id, at: Date.now(), ...next.change }];
      run.version = run.version === 9 || next.steps.some(s => s.session) ? 9 : 8; run.status = "running";
      saveRun(run); changed = true;
    }
    rmSync(path(run, id, "taken"), { force: true });
  }
  if (changed) await refreshApprovals(run);
}
function outcome(run: Run, id: string): Run | undefined {
  const refused = path(run, id, "refused");
  if (existsSync(refused)) { const { error } = JSON.parse(readFileSync(refused, "utf8")); rmSync(refused, { force: true }); throw new Error(`${error}. Nothing was changed`); }
  const now = loadRun(run.id);
  return now.changes?.some(c => c.id === id) ? now : undefined;
}
// Leaves the request and waits until it took effect, was refused, or was taken back.
export async function requestChange(run: Run, change: Change, timeoutMs = 60_000): Promise<Run> {
  const id = leaveRequest(run, change), until = Date.now() + timeoutMs;
  const quit = () => { withdraw(run, id); process.exit(130); };
  process.on("SIGINT", quit); process.on("SIGTERM", quit);
  try {
    nudge(run.dir);
    for (;;) {
      const done = outcome(run, id);
      if (done) return done;
      let unlock: (() => void) | undefined, busy = "";
      try { unlock = lockRun(run); } catch (e) { busy = (e as Error).message; }
      if (unlock) {
        try { await takeChanges(loadRun(run.id)); } finally { unlock(); }
        const now = outcome(run, id);
        if (now) return now;
        throw new Error("the request disappeared before it took effect; check sflow status");
      }
      if (Date.now() > until && withdraw(run, id))
        throw new Error(`the run did not take the change within ${Math.round(timeoutMs / 1000)}s (${busy}); it is busy, or its driver is older than sflow 0.12. Nothing was changed`);
      await Bun.sleep(200);
    }
  } finally { process.off("SIGINT", quit); process.off("SIGTERM", quit); }
}
