export type Agent = "claude" | "codex" | "pi" | "agy";
export const AGENTS: readonly Agent[] = ["claude", "codex", "pi", "agy"];
export type Policy = "read-only" | "workspace-write";
// "command" runs a frozen argv instead of a native agent session.
// "person" is done by a named person; "approval" waits for the user. Neither has a session (human.ts).
export type Runner = Agent | "command" | "person" | "approval";
export const isNative = (step: { agent: Runner }): step is { agent: Agent } => (AGENTS as readonly string[]).includes(step.agent);
// May change files: a write step, or a session sflow did not open and does not confine.
export const mayWrite = (step: { policy: Policy; session?: string }) => step.policy === "workspace-write" || step.session !== undefined;
export const isHuman = (step: { agent: Runner }) => step.agent === "person" || step.agent === "approval";
export interface Step {
  id: string;
  agent: Runner;
  model?: string;
  prompt: string;
  cwd: string;
  dependsOn: string[];
  policy: Policy;
  timeoutSeconds: number;
  readyTimeoutSeconds: number;
  worktree?: boolean;
  inPlace?: boolean;
  reuseSession?: string;
  // OCS id of a session that already exists and does this step (adopt.ts), instead of a new one.
  session?: string;
  // Write in an ancestor write step's worktree instead of a new one (a fix after a review).
  workspace?: string;
  // Run only when each named dependency's result has these field values; otherwise "skipped".
  when?: Record<string, Record<string, Scalar>>;
  // A done report must carry these values, or the step ends blocked (the last review round).
  expect?: Record<string, Scalar>;
  // Hosts (names from hosts.json, or "any") the step may run on; absent means this machine.
  host?: string[];
  // Commands default to a Git snapshot; none runs in an empty temporary directory.
  input?: "snapshot" | "none";
  command?: string[];
  artifacts?: string[];
  // A command whose failure is information for the next step (a test before review), not a stop.
  allowFailure?: boolean;
  // Who does a person step: a name for people to read.
  owner?: string;
}
export type Scalar = string | number | boolean;
export interface Workflow {
  version: 1;
  name: string;
  concurrency: number;
  prefixWarmupMs?: number;
  steps: Step[];
}
// waiting: for a person or the user's approval. Nothing runs, and nothing times out.
export type StepStatus = "pending" | "waiting" | "dispatching" | "launching" | "starting" | "running" | "done" | "failed" | "blocked" | "uncertain" | "cancelled" | "skipped";
export interface StepState {
  status: StepStatus;
  token: string;
  session: string;
  actor?: string;
  // The existing session this step was handed to; no other one can report for it.
  adopted?: { actor: string; target: string };
  cwd?: string;
  startedAt?: number;
  result?: Record<string, unknown>;
  error?: string;
  uncertainty?: "dispatch" | "launch" | "worker";
  finishedAt?: number;
  acceptedAt?: number;
  // Last time the worker was seen waiting on a user prompt; readiness restarts from here.
  promptAt?: number;
  possibleKeychainSince?: number;
  prefixGroup?: string;
  lifecycle?: "active" | "retained" | "closed";
  baseline?: string;
  observedEnd?: string;
  workspaceWarning?: string;
  contextBytes?: number;
  dependencyBytes?: number;
  fullDependencyBytes?: number;
  // When no host could take the step yet; cleared once one does. Bounded by timeoutSeconds.
  hostWaitSince?: number;
  // The host this step was placed on (recorded before the host is asked to do anything).
  host?: string;
  // Paths on that host: its run directory, and the working directory of this step.
  remote?: { dir: string; cwd?: string; base?: string; materialized?: boolean; localTree?: string; pathMap?: Record<string, string> };
  job?: JobState;
  // What an approval step last asked about (<run>/<step>/approval.json).
  approval?: { sha256: string };
  // Set on an approval when a step that ran on it is to run once more: one approval, one execution.
  again?: Executed[];
  // Just before tmux was asked to start or continue the session; absent when preparing it failed.
  launchedAt?: number;
  // Which attempt this state describes (absent: the first), and the ones `sflow retry` archived.
  attempt?: number;
  attempts?: AttemptRecord[];
  // The step whose session this one runs in, once a retry replaced the original session.
  lead?: string;
  // The files a write step in a worktree started from: a commit, plus the uncommitted files on top of it as
  // a commit in the run's own object store. Without it only --from last can retry the step.
  start?: Source;
  startError?: string;
  // Set by a retry for the new attempt: the worktree is already in place; the in-place checkout is
  // accepted as it is; what to tell the worker.
  prepared?: boolean;
  acceptCheckout?: boolean;
  retried?: { from?: "start" | "last"; note?: string };
  // A retry that has begun moving files. Finished by the next retry or resume after a crash.
  retry?: RetryIntent;
}
export interface Executed { step: string; attempt: number; status: StepStatus; why: string; note?: string }
export interface Source { head: string; commit?: string; tree?: string }
export interface RetryIntent { attempt: number; from?: "start" | "last"; source?: Source; hadWorktree?: boolean; note?: string; inspected?: string }
export interface AttemptRecord {
  attempt: number; status: StepStatus; session: string; dir: string;
  actor?: string; startedAt?: number; finishedAt?: number; error?: string; result?: Record<string, unknown>;
  host?: string; jobId?: string; worktree?: string; branch?: string; baseline?: string; observedEnd?: string;
  // How this attempt itself was started, when it was a retry; and what the person saw when its
  // outcome was unknown.
  from?: "start" | "last"; note?: string; inspected?: string;
}
export interface JobState {
  id: string;
  phase: "placing" | "sending" | "starting" | "running" | "exited" | "collected";
  commit?: string; tree?: string; head?: string; repo?: string; source?: string; cwd?: string;
  receipt?: Record<string, unknown>;
}
export interface HostConfig {
  ssh: string;
  bin: string;
  slots: number;
  maxLoad: number;
  minFreeGB: number;
  site?: string;
  tags?: string[];
}
export interface RunOrigin {
  template: string; scope: "project" | "global" | "builtin"; path: string; sha256: string;
  params: Record<string, Scalar>; roles: Record<string, { agent: Agent; model?: string; instructions?: string; sources: Record<string, string> }>;
}
// One `sflow add`, `drop` or `first` that took effect (changes.ts), newest last.
export interface RunChange {
  id: string; at: number;
  added?: string[];
  first?: string[];
  // Kept whole: the names stay taken, and gated says that an approval came before the step.
  dropped?: { step: Step; gated?: true }[];
  reason?: string;
}
export interface Run {
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  origin?: RunOrigin;
  id: string;
  channel: string;
  dir: string;
  socket: string;
  workflow: Workflow;
  createdAt: number;
  status: "running" | "done" | "blocked" | "cancelled";
  steps: Record<string, StepState>;
  // Hosts the workflow names, frozen at creation (record version 4).
  hosts?: Record<string, HostConfig>;
  // Steps added or dropped after the start (record version 8).
  changes?: RunChange[];
  // Steps to start before the others when a slot is free, most wanted first (`sflow first`).
  first?: string[];
  // OCS id of the session to wake when there is something for it to do (wake.ts).
  wake?: string;
  // Set on a host's mirror of a run driven from another machine.
  mirror?: { driver: string };
}
export interface TaskEvent {
  type: "sflow.task";
  version: 1;
  runId: string;
  stepId: string;
  prompt: string;
  workspace: string;
  dependencies: Record<string, Record<string, unknown>>;
  workspaceObservation?: { baseline: string; dependencies: Record<string, { baseline: string; end?: string }>; warning: string };
  dependencyManifest?: { path: string; sha256: string; count: number };
  // Absent for a first attempt. The previous attempt's words are evidence, not instructions.
  attempt?: number;
  retry?: { note?: string; from?: string; guide: string; previous: Record<string, unknown> };
  // On another host: driver paths named in dependencies and where their copies are here.
  pathMap?: Record<string, string>;
  // Dependency files too large to copy to that host; read them on the driver machine.
  evidenceNotCopied?: string[];
}
export interface WorkerEvent {
  type: "sflow.worker";
  version: 1;
  runId: string;
  stepId: string;
  proof: string;
  actor: string;
  status: "accepted" | "done" | "failed" | "blocked";
  result?: Record<string, unknown>;
}
export interface Message {
  seq: number;
  from: string;
  body: string;
  ts?: string;
  // The host whose OCS channel this row came from; absent for this machine.
  host?: string;
}
export interface SessionRuntime {
  create(run: Run, step: Step): Promise<void>;
  continue?(run: Run, step: Step): Promise<void>;
  // Why the existing session of a `session` step cannot be given it now; null when it can.
  reach?(run: Run, step: Step): Promise<string | null>;
  exists(run: Run, stepId: string): Promise<boolean>;
  stop(run: Run, stepId: string): Promise<void>;
  // exists for watching: may reuse a look under a second old. Decisions to create or stop use exists.
  alive?(run: Run, stepId: string): Promise<boolean>;
  // The menu the worker's TUI shows the user (trust, approval, login), if any.
  waitingOnPrompt?(run: Run, stepId: string): Promise<{ id: string; question: string[]; options: string[] } | null>;
  waitingOnKeychain?(run: Run, stepId: string): Promise<boolean>;
  // A line from the worker's screen that explains why it has not accepted, if one is recognisable.
  diagnose?(run: Run, stepId: string): Promise<string | null>;
  // Hosts and command steps (HostRouter). Absent on a plain local runtime.
  remoteStep?(run: Run, stepId: string): boolean;
  placeAgent?(run: Run, step: Step): Promise<{ ok: true } | { wait: string } | { error: string }>;
  sendTask?(run: Run, step: Step, task: TaskEvent): Promise<void>;
  remoteRows?(run: Run): Promise<Message[]>;
  materialize?(run: Run, step: Step): Promise<void>;
  startCommand?(run: Run, step: Step): Promise<{ ok: true } | { wait: string } | { error: string }>;
  pollCommand?(run: Run, step: Step): Promise<void>;
  finish?(run: Run): Promise<void>;
}
export interface Transport {
  read(channel: string, as: string): Promise<Message[]>;
  send(channel: string, body: unknown, as: string): Promise<void>;
  whoami(agent?: Agent, scope?: { runId: string; stepId: string }): Promise<string>;
}
