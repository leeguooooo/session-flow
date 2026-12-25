// Steps a person does (agent: "person") and steps that wait for the user's approval
// (agent: "approval"). Neither has a session, a worker or a time limit: the driver records what is
// being asked, waits for a decision file, and goes on.
//
// What this does not protect against: agents run under the user's own account, so a session set on
// it could type into a terminal of its own or edit the run record. The checks here stop mistakes and
// shortcuts, not a deliberate bypass.
import { createHash, randomInt, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { attemptOf } from "./attempts";
import { workspaceRoot } from "./config";
import { freeze, privateEnv } from "./gitsync";
import { stepLabel, type Lang } from "./lang";
import { nudge } from "./pace";
import { command } from "./process";
import { resolveResult } from "./results";
import { atomicWrite, saveRun } from "./store";
import { isHuman, isNative, mayWrite, type Executed, type Run, type Step, type StepState } from "./types";

export interface ApprovedWorkspace { step: string; path: string; inPlace?: true; base: string; tree: string; commit: string; changes: string[] }
// Everything the user is shown. Its hash is what a decision is about.
export interface ApprovalContent {
  step: string; attempt: number; request: string; note?: string;
  // What already ran on an earlier approval and is to run once more.
  again?: Executed[];
  results: { step: string; status: string; summary: string; sha256: string }[];
  workspaces: ApprovedWorkspace[];
  next: { id: string; agent: string; session?: string; command?: string[]; prompt?: string; cwd: string; writes?: true; host?: string[]; person?: string }[];
}
export interface Decision { version: 1; attempt: number; status: "done" | "failed"; summary: string; at: number; via: "terminal" | "session"; sha256?: string; tty?: string; source?: string }

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stepOf = (run: Run, id: string) => run.workflow.steps.find(s => s.id === id)!;
const contentPath = (run: Run, id: string) => join(run.dir, id, "approval.json");
// Not in .protocol, the directory every worker's sandbox may write.
const decisionPath = (run: Run, id: string) => join(run.dir, id, "decision.json");
function ancestors(run: Run, id: string, seen = new Set<string>()): Set<string> {
  for (const d of stepOf(run, id).dependsOn) if (!seen.has(d)) { seen.add(d); ancestors(run, d, seen); }
  return seen;
}
export const behindApproval = (run: Run, id: string) => [...ancestors(run, id)].some(d => stepOf(run, d).agent === "approval");
// When `sflow add` put this step into the run; undefined for the steps it started with.
export const addedAt = (run: Run, id: string) => run.changes?.find(c => c.added?.includes(id))?.at;
// Added later, does something, and no approval comes before it although the run has approvals.
// sflow cannot tell whether it matters, so it says so wherever the step is shown.
export function unapproved(run: Run, step: Step): boolean {
  return addedAt(run, step.id) !== undefined && (step.agent === "command" || mayWrite(step)) && !behindApproval(run, step.id)
    && (run.workflow.steps.some(s => s.agent === "approval") || !!run.changes?.some(c => c.dropped?.some(d => d.step.agent === "approval")));
}
export const unapprovedNote = (lang: Lang) => lang === "zh" ? "没有经过审批" : "not covered by any approval";
const rootOf = (run: Run, step: Step) => stepOf(run, workspaceRoot(run.workflow.steps, step));

// `known` is the approved content: a working directory that steps after the approval have begun to
// change is no longer compared, because those changes are what was approved.
export async function approvalContent(run: Run, step: Step, known?: ApprovalContent): Promise<ApprovalContent> {
  const approvedAt = run.steps[step.id].finishedAt ?? Infinity, before = ancestors(run, step.id), roots = new Map<string, Step>(), started = new Set<string>(), foreign = new Set<string>();
  for (const s of run.workflow.steps) if (s.policy === "workspace-write") {
    const root = rootOf(run, s);
    if (before.has(s.id) && run.steps[s.id].status !== "skipped") roots.set(root.id, root);
    if ((run.steps[s.id].startedAt ?? -1) < approvedAt) continue;
    // A step added after the decision was never on the page, so what it changes was not approved.
    if ((addedAt(run, s.id) ?? -1) >= approvedAt) foreign.add(root.id);
    else if (ancestors(run, s.id).has(step.id)) started.add(root.id);
  }
  const workspaces: ApprovedWorkspace[] = [];
  for (const root of roots.values()) {
    const old = known?.workspaces.find(w => w.step === root.id);
    if (old && started.has(root.id) && !foreign.has(root.id)) { workspaces.push(old); continue; }
    const path = root.inPlace ? root.cwd : join(run.dir, root.id, "worktree"), priv = join(run.dir, "objects");
    if (!existsSync(path)) throw new Error(`${path} is gone`);
    const f = await freeze(path, priv), base = root.inPlace ? f.head : run.steps[root.id].start?.head ?? f.head;
    const diff = await command(["git", "-C", path, "diff", "--name-status", "--no-renames", base, f.commit], { env: { ...process.env, ...await privateEnv(path, priv) } });
    if (diff.code) throw new Error(diff.stderr.trim());
    workspaces.push({ step: root.id, path, ...(root.inPlace ? { inPlace: true as const } : {}), base, tree: f.tree, commit: f.commit, changes: diff.stdout.split("\n").filter(Boolean) });
  }
  const note = run.steps[step.id].retried?.note;
  return { step: step.id, attempt: attemptOf(run.steps[step.id]), request: step.prompt, ...(note ? { note } : {}), ...(run.steps[step.id].again ? { again: run.steps[step.id].again } : {}),
    results: step.dependsOn.map(id => {
      const s = run.steps[id], full = s.result ? resolveResult(run, id, s.result) : {};
      return { step: id, status: s.status, summary: String((full as { summary?: unknown }).summary ?? "").slice(0, 4000), sha256: hash(full) };
    }), workspaces,
    next: known?.next ?? nextSteps(run, step) };
}
// What the approval lets go on: the steps right after it, and every later one that was added to the
// run, because nobody has seen those in the workflow file.
function nextSteps(run: Run, step: Step): ApprovalContent["next"] {
  return run.workflow.steps.filter(s => (s.dependsOn.includes(step.id) || (addedAt(run, s.id) !== undefined && ancestors(run, s.id).has(step.id))) && !["done", "skipped"].includes(run.steps[s.id].status)).map(s => ({ id: s.id, agent: s.agent, ...(s.command ? { command: s.command } : { prompt: s.prompt }), cwd: s.cwd,
      ...(mayWrite(s) ? { writes: true as const } : {}), ...(s.session ? { session: s.session } : {}), ...(s.host ? { host: s.host } : {}), ...(s.owner ? { person: s.owner } : {}) }));
}
// Steps were added or dropped: an approval that is being asked shows what follows it now. A
// decision about the old page no longer matches, here or in settle.
export async function refreshApprovals(run: Run): Promise<void> {
  for (const step of run.workflow.steps) {
    const s = run.steps[step.id];
    if (step.agent !== "approval" || s.status !== "waiting") continue;
    try {
      if (JSON.stringify(loadContent(run, step.id).next) === JSON.stringify(nextSteps(run, step))) continue;
      await ask(run, step, CHANGED);
    } catch (e) { s.status = "blocked"; s.error = `cannot tell what is being approved: ${(e as Error).message}`; }
    saveRun(run);
  }
}
// The hash the user's decision names. It covers the files, not the id of the snapshot that holds them.
export const contentHash = (c: ApprovalContent) => hash(c);

// Asks: records what is asked and since when. A failure to record it is the step's, not the run's.
export async function ask(run: Run, step: Step, why?: string): Promise<void> {
  const s = run.steps[step.id];
  setAside(run, step.id);
  if (step.agent === "approval") {
    const content = await approvalContent(run, step);
    mkdirSync(join(run.dir, step.id), { recursive: true, mode: 0o700 }); atomicWrite(contentPath(run, step.id), content);
    s.approval = { sha256: contentHash(content) };
  }
  s.status = "waiting"; s.startedAt = Date.now(); delete s.finishedAt; delete s.result;
  if (why) s.error = why; else delete s.error;
}
function setAside(run: Run, id: string) {
  const path = decisionPath(run, id);
  if (existsSync(path)) renameSync(path, join(run.dir, id, `decision-${Date.now()}-${randomUUID().slice(0, 4)}.json`));
}
export function loadContent(run: Run, id: string): ApprovalContent {
  const content = JSON.parse(readFileSync(contentPath(run, id), "utf8")) as ApprovalContent;
  if (contentHash(content) !== run.steps[id].approval?.sha256) throw new Error(`what ${id} asks about is being updated; try again`);
  return content;
}
export const CHANGED = "what was shown changed before it could go on; please look again";
// Takes a decision if there is one. An approval counts only for exactly what was shown.
export async function settle(run: Run, step: Step): Promise<boolean> {
  const s = run.steps[step.id], path = decisionPath(run, step.id);
  if (s.status !== "waiting" || !existsSync(path)) return false;
  let d: Decision;
  try { d = JSON.parse(readFileSync(path, "utf8")); if (d.version !== 1 || !["done", "failed"].includes(d.status) || typeof d.summary !== "string") throw new Error(); }
  catch { setAside(run, step.id); s.error = "an unreadable decision was set aside; please decide again"; return true; }
  if (d.attempt !== attemptOf(s) || (step.agent === "approval" && (d.via !== "terminal" || d.sha256 !== s.approval?.sha256))) { setAside(run, step.id); return true; }
  if (step.agent === "approval" && d.status === "done" && contentHash(await approvalContent(run, step)) !== s.approval!.sha256) {
    await ask(run, step, CHANGED); return true;
  }
  s.status = d.status; s.finishedAt = d.at; delete s.error;
  s.result = { status: d.status, summary: d.summary, ...(step.agent === "approval" ? { approved: d.status === "done", contentSha256: d.sha256, terminal: d.tty } : { owner: step.owner, recordedBy: d.via === "session" ? "main session" : "a terminal", ...(d.source ? { source: d.source } : {}) }) };
  return true;
}
// Looked at again right before a step that depends on an approval starts. True: asked again.
export async function approvalStale(run: Run, step: Step): Promise<boolean> {
  for (const id of step.dependsOn) {
    const s = run.steps[id], approval = stepOf(run, id);
    if (approval.agent !== "approval" || s.status !== "done") continue;
    if (contentHash(await approvalContent(run, approval, loadContent(run, id))) === s.approval!.sha256) continue;
    await ask(run, approval, CHANGED); return true;
  }
  return false;
}

// Did this attempt really begin: a session was asked for, or a command was started? Waiting for a
// machine, or failing while the directory was prepared, is not a beginning.
export function executed(step: Step, s: StepState): boolean {
  if (step.agent === "command") return !!s.job && !["placing", "sending"].includes(s.job.phase);
  if (s.startedAt === undefined) return false;
  return !(isNative(step) && s.uncertainty === "launch" && s.launchedAt === undefined);
}
// A retried step used up the approvals it ran on. Returns the approvals that will be asked again;
// the caller saves the record.
export function reopenApprovals(run: Run, step: Step, old: StepState, note?: string): string[] {
  if (step.agent === "approval" || !executed(step, old)) return [];
  const ids = step.dependsOn.filter(id => stepOf(run, id).agent === "approval" && run.steps[id].status !== "skipped");
  for (const id of ids) {
    const s = run.steps[id], entry: Executed = { step: step.id, attempt: attemptOf(old), status: old.status, why: String(old.result?.summary ?? old.error ?? "").slice(0, 1000), ...(note ? { note } : {}) };
    // An approval still open has not been given since the earlier entries, so they stay on the page.
    s.again = [...(s.status === "done" ? [] : s.again ?? []), entry];
    s.status = "pending"; delete s.startedAt; delete s.finishedAt; delete s.result; delete s.error;
  }
  return ids;
}

// The decision is complete the moment its file exists, and the first one stands.
export function decide(run: Run, step: Step, d: Omit<Decision, "version" | "attempt" | "at">): void {
  const s = run.steps[step.id];
  if (!isHuman(step)) throw new Error(`${step.id} is not a step for a person; its worker reports for itself`);
  if (s.status !== "waiting") throw new Error(`${step.id} is ${s.status}, not waiting for anyone`);
  mkdirSync(join(run.dir, step.id), { recursive: true, mode: 0o700 });
  const path = decisionPath(run, step.id), temp = `${path}.${randomUUID()}.tmp`;
  atomicWrite(temp, { version: 1, attempt: attemptOf(s), at: Date.now(), ...d });
  try { linkSync(temp, path); } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${step.id} already has a decision; the run takes it at its next look`); throw e; }
  finally { unlinkSync(temp); }
  nudge(run.dir);
}

// Set by agent CLIs in the shells they run commands in.
const AGENT_ENV = ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "PI_CODING_AGENT", "ANTIGRAVITY_AGENT", "AGENT_SESSION_ID"];
export const inAgent = (env: NodeJS.ProcessEnv = process.env) => !!(env.SFLOW_TOKEN && env.SFLOW_STEP_ID) || AGENT_ENV.some(k => !!env[k]);
export const cleanEnv = ["env", ...AGENT_ENV.flatMap(k => ["-u", k])];
export const newCode = () => String(randomInt(1000, 10_000));
export function terminalName(): string | undefined {
  const r = spawnSync("tty", [], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

// Worker text on a terminal: no escape sequences or direction marks, line breaks kept.
const shown = (text: string, max = 1500) => {
  const t = text.replace(/\r\n/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u{202a}-\u{202e}\u{2066}-\u{2069}]+/gu, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};
const indent = (text: string) => text.split("\n").map(l => `  ${l}`);
// What exactly runs next must be readable: arguments quoted where a shell would need it.
const argv = (command: string[]) => command.map(a => /^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a)).join(" ");
export function approvalLines(run: Run, c: ApprovalContent, code: string, lang: Lang, why?: string): string[] {
  const zh = lang === "zh", say = (z: string, e: string) => zh ? z : e, name = (id: string) => stepLabel(id, lang), lines: string[] = [];
  lines.push(say(`需要你批准：${name(c.step)}（${run.workflow.name}）`, `Your approval is needed: ${c.step} (${run.workflow.name})`), "");
  if (why === CHANGED) lines.push(say("注意：上次给你看的内容后来变了，请重新看一遍。", "Note: what you were shown has changed since. Please look again."), "");
  for (const a of c.again ?? []) {
    lines.push(a.status === "uncertain" ? say(`注意：上次批准后，${name(a.step)}已经执行过，结果不明，要再执行一次。`, `Note: ${a.step} already ran after your last approval and its outcome is unknown. It is to run once more.`)
      : say(`注意：上次批准后，${name(a.step)}执行失败了，要再执行一次。`, `Note: ${a.step} ran after your last approval and failed. It is to run once more.`));
    lines.push(...indent(say("失败原因：", "Reason: ") + (shown(a.why) || say("没有记录", "none recorded"))), ...(a.note ? indent(say("这次改了什么：", "What changed since: ") + shown(a.note)) : []), "");
  }
  lines.push(...indent(shown(c.request, 6000)));
  if (c.note) lines.push("", say("再次询问的原因：", "Why it is asked again: ") + shown(c.note));
  if (c.results.length) {
    lines.push("", say("前面的结果（各步骤自己说的，sflow 没有核实）：", "Results so far (as each step reported them, not verified by sflow):"));
    for (const r of c.results) lines.push(...indent(`${name(r.step)}${say("：", ": ")}${r.status === "skipped" ? say("跳过了", "skipped") : shown(r.summary)}`));
  }
  for (const w of c.workspaces) {
    lines.push("", w.changes.length ? say(`改动了 ${w.changes.length} 个文件，在 ${w.path}${w.inPlace ? "（你自己的目录，也包含你原有的改动）" : ""}：`, `${w.changes.length} changed file(s) in ${w.path}${w.inPlace ? " (your own checkout, including edits you already had)" : ""}:`)
      : say(`没有改动文件：${w.path}`, `No changed files in ${w.path}`));
    for (const line of w.changes.slice(0, 20)) { const [kind, ...file] = line.split("\t"); lines.push(`  ${({ A: say("新增", "added"), D: say("删除", "deleted"), M: say("修改", "changed") } as Record<string, string>)[kind] ?? kind}  ${shown(file.join(" "), 200)}`); }
    if (w.changes.length > 20) lines.push(say(`  还有 ${w.changes.length - 20} 个`, `  and ${w.changes.length - 20} more`));
  }
  // Nor is what such a session did pinned the way a worktree is, and the user should know.
  for (const s of run.workflow.steps) if (s.session && ancestors(run, c.step).has(s.id) && run.steps[s.id].status !== "skipped")
    lines.push("", say(`${stepLabel(s.id, lang)} 由 ${s.session} 在它自己的目录里做：${s.cwd}。那里的文件这一页没有列，批准后变了也不会重新问。`, `${stepLabel(s.id, lang)} was done by ${s.session} in its own directory, ${s.cwd}. The files there are not listed here, and you are not asked again if they change.`));
  lines.push("", c.next.length ? say("批准后会接着做：", "Once approved, this happens next:") : say("批准后没有后续步骤。", "No step follows this one."));
  for (const n of c.next) {
    const where = `${n.host ? say(`，在 ${n.host.join(" / ")} 上`, ` on ${n.host.join(" or ")}`) : ""}${n.writes ? say("，会改文件", ", changes files") : ""}`;
    lines.push(...indent(`${name(n.id)}${n.command ? `${say("：执行命令", ": runs")}${where}${say("：", ": ")}${shown(argv(n.command), 8000)}` : n.person ? say(`：由 ${n.person} 来做`, `: done by ${n.person}`) : n.agent === "approval" ? say("：再问你一次", ": asks you again")
      : `${say("：由 ", ": ")}${n.session ?? n.agent}${where}${say("：", ": ")}${shown(n.prompt ?? "", 600)}`}`));
  }
  // Not part of what is approved, so it is not in the content the decision names.
  const beside = run.workflow.steps.filter(s => unapproved(run, s));
  if (beside.length) lines.push("", say("流程开始后加了这些步骤，它们不等你批准（没有经过审批）：", "Added after the run started, and not waiting for your approval:"),
    ...beside.flatMap(s => indent(`${name(s.id)}${say("：", ": ")}${s.command ? shown(argv(s.command), 2000) : `${s.agent}${say("，会改文件：", ", changes files: ")}${shown(s.prompt, 300)}`}`)));
  lines.push("", say(`批准：输入 ${code}，按回车`, `To approve: type ${code} and press Enter`), say("拒绝：输入 n，按回车；想写原因就写在 n 后面，例如：n 先别发", "To reject: type n and press Enter; add a reason after it if you like, for example: n not yet"));
  return lines;
}
// One typed line: the shown code approves, n rejects, anything else decides nothing.
export function parseAnswer(line: string, code: string): { status: "done" } | { status: "failed"; reason: string } | null {
  if (line.trim() === code) return { status: "done" };
  const no = /^(?:n|no|拒绝|不批准|不行)(?:[\s,，:：]+(.*))?$/iu.exec(line.trim());
  return no ? { status: "failed", reason: (no[1] ?? "").trim().slice(0, 1000) } : null;
}
export function decideApproval(run: Run, step: Step, sha256: string, answer: NonNullable<ReturnType<typeof parseAnswer>>) {
  decide(run, step, { status: answer.status, via: "terminal", sha256, tty: terminalName(),
    summary: answer.status === "done" ? "approved by the user" : `rejected by the user${answer.reason ? `: ${answer.reason}` : ""}` });
}
export async function showDiff(run: Run, c: ApprovalContent) {
  for (const w of c.workspaces) if (w.changes.length)
    spawnSync("git", ["-C", w.path, "--paginate", "diff", w.base, w.commit], { stdio: "inherit", env: { ...process.env, ...await privateEnv(w.path, join(run.dir, "objects")), LESS: "R" } });
}
export function personLines(run: Run, step: Step, lang: Lang): string[] {
  return [lang === "zh" ? `等 ${step.owner} 来做：${stepLabel(step.id, lang)}` : `${step.id} is waiting for ${step.owner}:`, ...indent(shown(step.prompt, 6000))];
}
export { isHuman, isNative };
