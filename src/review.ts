import { existsSync } from "node:fs";
import { attemptOf } from "./attempts";
import { observedProject, changedFiles, readSnapshot, snapshotDiff } from "./workspace";
import { join } from "node:path";
import { workspaceRoot } from "./config";
import { command } from "./process";
import { resolveResult } from "./results";
import type { Run, SessionRuntime } from "./types";

export interface StepReview {
  id: string; agent: string; model?: string; status: string; actor?: string; elapsed?: string; error?: string;
  // What the worker reported. sflow checked the file and hash, not the claims inside.
  reported?: { status: unknown; summary: string; resultFile?: string; sha256?: string; source?: unknown; recordedBy?: unknown; artifacts?: unknown; checks?: unknown; details?: unknown };
  // What sflow saw itself in a write step's worktree.
  worktree?: { path: string; branch?: string; exists: boolean; changes?: string[]; diffStat?: string };
  workspaceDelta?: { path: string; baseline: string; end?: string; changes?: string[]; diff?: string; warning: string };
  session: "open" | "closed";
  // Earlier attempts that `sflow retry` archived, oldest first.
  attempt?: number;
  earlier?: { attempt: number; status: string; why: string; files: string; worktree?: string; branch?: string; note?: string; inspected?: string }[];
}
export interface RunReview { origin?: { template: string; scope: string; path: string; sha256: string }; runId: string; workflow: string; status: string; steps: StepReview[]; next: string[]; note: string }

function since(ms: number) { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`; }
async function git(cwd: string, args: string[]) {
  const r = await command(["git", "-C", cwd, ...args]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  return r.code === 0 ? r.stdout.trimEnd() : undefined;
}

// One place to accept or pick up a run: per step what was claimed, what was observed, and what is
// still open. Leaves out prompts, capability tokens and terminal transcripts.
export async function reviewRun(run: Run, runtime: SessionRuntime): Promise<RunReview> {
  const steps: StepReview[] = [];
  const next: string[] = [];
  for (const step of run.workflow.steps) {
    const s = run.steps[step.id];
    const review: StepReview = { id: step.id, agent: step.agent, ...(step.model ? { model: step.model } : {}), status: s.status,
      ...(s.actor ? { actor: s.actor } : {}), ...(s.error ? { error: s.error } : {}), session: "closed" };
    if (s.attempts?.length) {
      review.attempt = attemptOf(s);
      review.earlier = s.attempts.map(a => ({ attempt: a.attempt, status: a.status, why: String(a.result?.summary ?? a.error ?? ""), files: a.dir,
        ...(a.worktree ? { worktree: a.worktree, branch: a.branch } : {}), ...(a.note ? { note: a.note } : {}), ...(a.inspected ? { inspected: a.inspected } : {}) }));
    }
    if (s.startedAt) review.elapsed = since((s.finishedAt ?? Date.now()) - s.startedAt);
    try { if (await runtime.exists(run, step.id)) review.session = "open"; } catch {}
    if (s.result) {
      let full: Record<string, unknown> = s.result;
      try { full = resolveResult(run, step.id, s.result); } catch { review.error = "result file missing or does not match its hash"; }
      review.reported = { status: full.status, summary: String(full.summary ?? ""),
        ...(typeof s.result.fullResultFile === "string" ? { resultFile: s.result.fullResultFile, sha256: String(s.result.sha256) } : {}),
        ...(full.artifacts !== undefined ? { artifacts: full.artifacts } : {}), ...(full.source !== undefined ? { source: full.source } : {}), ...(full.recordedBy !== undefined ? { recordedBy: full.recordedBy } : {}), ...(full.checks !== undefined ? { checks: full.checks } : {}),
        ...(full.details !== undefined ? { details: full.details } : {}) };
    }
    if (s.baseline) {
      const before = readSnapshot(s.baseline);
      review.workspaceDelta = { path: before.root, baseline: s.baseline, ...(s.observedEnd ? { end: s.observedEnd } : {}),
        warning: s.workspaceWarning ?? "Step has no end snapshot yet; no change attribution available." };
      if (s.observedEnd) {
        review.workspaceDelta.changes = changedFiles(before, readSnapshot(s.observedEnd));
        review.workspaceDelta.diff = await snapshotDiff(s.baseline, s.observedEnd, join(run.dir, `${step.id}-delta.patch`));
      }
    }
    if (step.policy === "workspace-write" && s.cwd && !s.baseline) {
      const exists = existsSync(s.cwd);
      review.worktree = { path: s.cwd, exists, branch: `sflow/${run.id}/${workspaceRoot(run.workflow.steps, step)}` };
      if (exists) {
        const status = await git(s.cwd, ["status", "--short"]);
        review.worktree.changes = status ? status.split("\n") : [];
        const stat = await git(s.cwd, ["diff", "--stat", "HEAD"]);
        if (stat) review.worktree.diffStat = stat.split("\n").pop()!.trim();
      }
    }
    steps.push(review);
    if (["blocked", "uncertain"].includes(s.status) && review.session === "open")
      next.push(`${step.id}: look with sflow logs ${run.id} ${step.id} (or sflow status ${run.id} for a waiting prompt), then sflow resume ${run.id}`);
    else if (s.status === "uncertain")
      next.push(`${step.id}: outcome unknown and never retried automatically; find out what the original did before anything else (sflow retry ${run.id} ${step.id} says how)`);
    else if (["failed", "blocked"].includes(s.status) && s.result)
      next.push(`${step.id}: ended ${s.status}. Fix the cause, then run only this step again: sflow retry ${run.id} ${step.id}${observedProject(run, step) ? " --from last" : ""}; finished steps are kept`);
    if (s.status === "waiting") next.push(step.agent === "approval" ? `${step.id}: waits for the user's own approval, in the step's tab or in their terminal: sflow view ${run.id} ${step.id}` : `${step.id}: waits for ${step.owner}; when they have answered: sflow mark ${run.id} ${step.id} done|failed --summary "…" --source "…"`);
    if (review.worktree?.exists && step.worktree)
      next.push(`${step.id}: worktree kept at ${review.worktree.path}; review it (git -C <path> diff), then commit/merge yourself or remove it with git worktree remove`);
  }
  return { ...(run.origin ? { origin: { template: run.origin.template, scope: run.origin.scope, path: run.origin.path, sha256: run.origin.sha256 } } : {}), runId: run.id, workflow: run.workflow.name, status: run.status, steps, next,
    note: "reported = what the worker claimed (sflow verified the result file and hash only); worktree = what sflow observed with git. Review the actual diff and rerun checks before accepting." };
}

export function renderReview(r: RunReview): string[] {
  const lines = [`run ${r.runId} (${r.workflow}): ${r.status}`];
  if (r.origin) lines.push(`  template ${r.origin.template} (${r.origin.scope}), from ${r.origin.path}`);
  for (const s of r.steps) {
    lines.push(`  ${s.id} — ${s.agent}${s.model ? ` (${s.model})` : ""}: ${s.status}${s.attempt ? ` (attempt ${s.attempt})` : ""}${s.elapsed ? `, ${s.elapsed}` : ""}${s.session === "open" ? ", session still open" : ""}`);
    if (s.reported) {
      lines.push(`    ${s.agent === "approval" ? "decision" : s.agent === "person" ? "recorded" : "worker reported"}: ${s.reported.summary}`);
      if (s.reported.recordedBy !== undefined) lines.push(`    recorded by ${s.reported.recordedBy}${s.reported.source ? `, source: ${s.reported.source}` : ""}`);
      if (s.reported.checks !== undefined) lines.push(`    checks (as reported, not rerun): ${JSON.stringify(s.reported.checks).slice(0, 300)}`);
      if (s.reported.artifacts !== undefined) lines.push(`    artifacts (as reported): ${JSON.stringify(s.reported.artifacts).slice(0, 300)}`);
      if (s.reported.resultFile) lines.push(`    full result: sflow result ${r.runId} ${s.id}`);
    }
    if (s.workspaceDelta) {
      lines.push(`    in-place checkout: ${s.workspaceDelta.path}; ${s.workspaceDelta.changes?.length ?? "unknown"} file(s) changed since step start${s.workspaceDelta.diff ? `; diff ${s.workspaceDelta.diff}` : ""}`);
      lines.push(`    observation: ${s.workspaceDelta.warning}`);
    }
    if (s.worktree) lines.push(`    worktree: ${s.worktree.path}${s.worktree.exists ? ` — sflow sees ${s.worktree.changes?.length ?? 0} changed file(s)${s.worktree.diffStat ? ` (${s.worktree.diffStat})` : ""}` : " (gone)"}`);
    if (s.error) lines.push(`    note: ${s.error}`);
    for (const a of s.earlier ?? []) lines.push(`    attempt ${a.attempt}: ${a.status}${a.why ? ` — ${a.why.slice(0, 300)}` : ""}; kept in ${a.files}${a.worktree ? `, its edits in ${a.worktree} (${a.branch})` : ""}${a.inspected ? `; seen before the retry: ${a.inspected}` : ""}`);
  }
  if (r.next.length) { lines.push("  next:"); for (const n of r.next) lines.push(`    - ${n}`); }
  lines.push(`  ${r.note}`);
  return lines;
}
