// A step normally has one attempt. `sflow retry` (retry.ts) archives it and gives the step another one
// with its own token, session and files. These helpers answer "which attempt is this about" for the
// rest of the code; for a step that was never retried they give the same answers as before.
import { sessionRoot } from "./config";
import { isNative, type Run, type Step, type StepState } from "./types";

export const attemptOf = (s: Pick<StepState, "attempt">) => s.attempt ?? 1;

// The step whose native session this one runs in. A retried step starts a new session, and later
// rounds of its reuse chain continue that one instead of the original.
export function sessionLead(run: Run, step: Step): string { return run.steps[step.id].lead ?? sessionRoot(run.workflow.steps, step); }
export function sessionMembers(run: Run, step: Step): Step[] {
  const lead = sessionLead(run, step);
  return run.workflow.steps.filter(s => isNative(s) && sessionLead(run, s) === lead);
}
// The earlier round whose session this step continues; undefined when it starts its own.
export function previousRound(run: Run, step: Step): string | undefined {
  const lead = sessionLead(run, step);
  if (!step.reuseSession || lead === step.id) return undefined;
  const named = run.workflow.steps.find(s => s.id === step.reuseSession)!;
  return sessionLead(run, named) === lead ? named.id : lead;
}
// The name differs per attempt, so a process left over from an earlier attempt that still calls its
// own wrapper finds nothing there, never the new attempt's token.
export function wrapperName(s: StepState): string { return attemptOf(s) > 1 ? `worker-${attemptOf(s)}` : "worker"; }
// Names a session's tab and viewer; the first attempt keeps the name it always had.
export function viewKey(run: Run, lead: string): string {
  const n = attemptOf(run.steps[lead]);
  return n > 1 ? `${lead}.${n}` : lead;
}
