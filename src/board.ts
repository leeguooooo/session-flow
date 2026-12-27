// `sflow board`: who is working, who is waiting for whom, what is stuck, over all open runs.
//
// Read-only. It shows the records plus one look at the local sessions (a prompt on screen, a session
// that is gone); it never reconciles, answers or continues anything. The text lines are for a person
// and hold no commands; `next` is for the agent that drives the runs.
import { attemptOf } from "./attempts";
import { DEPENDENCY_BLOCKED } from "./engine";
import { unapproved, unapprovedNote } from "./human";
import { stepLabel, type Lang } from "./lang";
import { promptKey } from "./prompt-group";
import type { Menu } from "./prompt";
import { filterRuns, listRuns } from "./runs";
import { loadRun } from "./store";
import { isNative, type Run, type Step } from "./types";
import { plain } from "./view";
import { observedProject } from "./workspace";

export type BoardState = "working" | "waiting" | "stuck" | "done";
// user: a prompt on the step's screen; steps: unfinished dependencies; host: a busy machine;
// slot: the run's own limit of steps at a time.
// approval: the user's yes; person: the named one who does the step.
export type WaitingFor = { kind: "approval"; request: string } | { kind: "person"; owner: string; request: string } | { kind: "user"; prompt: Menu } | { kind: "steps"; steps: string[] } | { kind: "host" } | { kind: "slot" } | { kind: "keychain" };
export interface BoardStep { id: string; agent: string; status: string; state: BoardState; attempt?: number; host?: string; since?: number; waitingFor?: WaitingFor; why?: string; next?: string; noApproval?: true }
export interface BoardRun { id: string; short: string; name: string; cwds: string[]; status: string; driver: boolean; steps: BoardStep[]; next?: string }
export interface Board { runs: BoardRun[]; older: number; unreadable: string[] }
interface Look { exists(run: Run, id: string): Promise<boolean>; waitingOnPrompt(run: Run, id: string): Promise<Menu | null> }

// Runs nobody has touched for this long are counted, not listed; `sflow runs` still has them.
export const RECENT_MS = 3 * 24 * 3600_000;
const FINISHED = new Set(["done", "skipped", "cancelled"]), ACTIVE = new Set(["dispatching", "launching", "starting", "running"]);

export async function boardRun(run: Run, driver: boolean, look: Look): Promise<BoardRun> {
  const short = run.id.slice(0, 8), steps = await Promise.all(run.workflow.steps.map(s => boardStep(run, s, driver, look)));
  return { id: run.id, short, name: run.workflow.name, cwds: [...new Set(run.workflow.steps.map(s => s.cwd))], status: run.status, driver, steps,
    ...(run.status === "running" && !driver ? { next: `sflow resume ${short}` } : {}) };
}
async function boardStep(run: Run, step: Step, driver: boolean, look: Look): Promise<BoardStep> {
  const s = run.steps[step.id], short = run.id.slice(0, 8);
  const as = (state: BoardState, more: Partial<BoardStep> = {}): BoardStep => ({ id: step.id, agent: step.agent, status: s.status, state,
    ...(attemptOf(s) > 1 ? { attempt: attemptOf(s) } : {}), ...(s.host ? { host: s.host } : {}), ...(unapproved(run, step) ? { noApproval: true as const } : {}), ...more });
  const upstream = step.dependsOn.filter(d => !["done", "skipped"].includes(run.steps[d].status));
  if (FINISHED.has(s.status)) return as("done", s.finishedAt ? { since: s.finishedAt } : {});
  if (s.status === "waiting") {
    const since = s.startedAt ? { since: s.startedAt } : {}, request = step.prompt.slice(0, 1000);
    return step.agent === "approval" ? as("waiting", { ...since, waitingFor: { kind: "approval", request } })
      : as("waiting", { ...since, waitingFor: { kind: "person", owner: step.owner!, request }, next: `sflow mark ${short} ${step.id} done --summary "…" --source "…"` });
  }
  if (s.status === "pending") {
    if (s.hostWaitSince !== undefined) return as("waiting", { waitingFor: { kind: "host" }, since: s.hostWaitSince });
    return as("waiting", { waitingFor: upstream.length ? { kind: "steps", steps: upstream } : { kind: "slot" } });
  }
  if (s.status === "blocked" && s.error === DEPENDENCY_BLOCKED && upstream.length) return as("waiting", { waitingFor: { kind: "steps", steps: upstream } });
  if (ACTIVE.has(s.status)) {
    const since = s.startedAt ? { since: s.startedAt } : {};
    // Another machine is not asked: the board answers at once, also when a host is unreachable.
    if (isNative(step) && !s.host && ["starting", "running"].includes(s.status)) try {
      const prompt = await look.waitingOnPrompt(run, step.id);
      if (prompt) return as("waiting", { ...since, waitingFor: { kind: "user", prompt }, next: `sflow answer ${short} ${step.id} ${prompt.id} <n>` });
      if (!driver && !await look.exists(run, step.id)) return as("stuck", { ...since, why: "its session is gone and nothing drives the run", next: `sflow resume ${short}` });
    } catch { /* tmux did not answer: show what is recorded */ }
    if (driver && s.status === "starting" && s.possibleKeychainSince !== undefined)
      return as("waiting", { since: s.possibleKeychainSince, waitingFor: { kind: "keychain" } });
    return as("working", since);
  }
  const why = String((s.result as { summary?: unknown } | undefined)?.summary ?? s.error ?? "");
  // The same advice as `sflow review`: an unknown outcome is looked at first, and what cannot be
  // retried is not offered for retry.
  const next = step.session && s.status === "blocked" && !s.result ? s.actor ? `sflow review ${short}` : `sflow retry ${short} ${step.id}`
    : s.status === "uncertain" || (step.host && isNative(step)) ? `sflow review ${short}`
    : s.status === "failed" || s.result ? `sflow retry ${short} ${step.id}${observedProject(run, step) ? " --from last" : ""}` : `sflow resume ${short}`;
  return as("stuck", { why, next, ...(s.finishedAt ? { since: s.finishedAt } : {}) });
}

export async function openBoard(look: Look, opts: { cwd?: string; now?: number } = {}): Promise<Board> {
  const now = opts.now ?? Date.now(), { runs, broken } = listRuns(), open: { run: Run; driver: boolean }[] = [];
  let older = 0;
  for (const entry of filterRuns(runs, { cwd: opts.cwd, limit: Infinity })) {
    if (FINISHED.has(entry.status)) continue;
    const run = loadRun(entry.id), driver = entry.driver === "live";
    const touched = Math.max(run.createdAt, ...Object.values(run.steps).flatMap(s => [s.startedAt ?? 0, s.finishedAt ?? 0]));
    if (driver || now - touched < RECENT_MS) open.push({ run, driver }); else older++;
  }
  return { runs: await Promise.all(open.map(o => boardRun(o.run, o.driver, look))), older, unreadable: broken.map(b => b.id) };
}

function span(ms: number, lang: Lang): string {
  const m = Math.floor(Math.max(0, ms) / 60_000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (lang === "zh") return d ? `${d} 天 ${h % 24} 小时` : h ? `${h} 小时 ${m % 60} 分钟` : m ? `${m} 分钟` : "不到 1 分钟";
  return d ? `${d}d ${h % 24}h` : h ? `${h}h ${m % 60}m` : m ? `${m} min` : "under 1 min";
}
type Group = "you" | "stuck" | "working" | "waiting" | "done";
const groupOf = (s: BoardStep): Group => s.state === "waiting" && ["user", "approval", "keychain"].includes(s.waitingFor?.kind ?? "") ? "you" : s.state;
const TITLE: Record<Group, [string, string]> = { you: ["等你", "waiting for you"], stuck: ["卡住", "stuck"], working: ["在做", "working"], waiting: ["在等", "waiting"], done: ["做完", "done"] };
const REASON: Record<string, string> = { "its session is gone and nothing drives the run": "会话已经不在，流程也没人推进" };

export function renderBoard(board: Board, lang: Lang, now = Date.now()): string[] {
  const zh = lang === "zh", say = (z: string, e: string) => zh ? z : e, lines: string[] = [];
  const mark = (s: BoardStep) => s.noApproval ? say(`（${unapprovedNote("zh")}）`, ` (${unapprovedNote("en")})`) : "";
  const all = board.runs.flatMap(r => r.steps), count = (g: Group) => all.filter(s => groupOf(s) === g).length;
  if (!board.runs.length) lines.push(say("没有进行中的流程。", "No open runs."));
  else {
    const parts = (["you", "stuck", "working", "waiting"] as Group[]).filter(count).map(g => zh ? `${TITLE[g][0]} ${count(g)} 步` : `${count(g)} ${TITLE[g][1]}`);
    lines.push(say(`${board.runs.length} 个流程`, `${board.runs.length} run${board.runs.length > 1 ? "s" : ""}`) + (parts.length ? say("：", ": ") + parts.join(say("，", ", ")) : ""));
  }
  const repeated = new Map<string, { id: string; count: number }>();
  for (const s of all) {
    if (s.waitingFor?.kind !== "user") continue;
    const menu = s.waitingFor.prompt, key = promptKey(s.agent, menu);
    const entry = repeated.get(key) ?? { id: menu.id, count: 0 };
    entry.count++;
    repeated.set(key, entry);
  }
  for (const { id, count } of repeated.values()) {
    if (count > 1) lines.push(say(`${count} 个步骤在等同一问题（${id}）`, `${count} steps are waiting on the same question (${id})`));
  }
  for (const run of board.runs) {
    const done = run.steps.filter(s => s.state === "done");
    lines.push("", `${plain(run.name)} (${run.short}) · ` + say(`共 ${run.steps.length} 步，做完 ${done.length} 步`, `${done.length} of ${run.steps.length} steps done`)
      + (run.next ? say(" · 现在没人推进", " · nobody is driving it") : ""));
    for (const group of ["you", "stuck", "working", "waiting"] as Group[]) for (const s of run.steps.filter(s => groupOf(s) === group))
      lines.push(`  ${TITLE[group][zh ? 0 : 1]}${say("：", ": ")}${stepLabel(s.id, lang)}${s.attempt ? say(`（第 ${s.attempt} 次）`, ` (attempt ${s.attempt})`) : ""}${mark(s)}${say("，", ", ")}${detail(s, lang, now)}`);
    if (done.length) lines.push(`  ${TITLE.done[zh ? 0 : 1]}${say("：", ": ")}${done.map(s => stepLabel(s.id, lang) + (s.status === "done" ? "" : s.status === "skipped" ? say("（跳过）", " (skipped)") : say("（已停止）", " (stopped)")) + mark(s)).join(say("、", ", "))}`);
  }
  if (board.older) lines.push("", say(`另有 ${board.older} 个没做完的流程，三天多没有动静，没有列出。`, `${board.older} more unfinished run(s) had no activity for over three days and are not listed.`));
  if (board.unreadable.length) lines.push("", say(`有 ${board.unreadable.length} 份记录读不出来，没有列出。`, `${board.unreadable.length} run record(s) could not be read and are not listed.`));
  return lines;
}
// People write requests with or without a full stop; the line goes on after exactly one.
const sentence = (text: string, lang: Lang) => /[。．.!！?？…]$/.test(text) ? text + (lang === "zh" ? "" : " ") : text + (lang === "zh" ? "。" : ". ");
function detail(s: BoardStep, lang: Lang, now: number): string {
  const zh = lang === "zh", who = s.agent === "command" ? (zh ? "命令" : "the command") : s.agent, at = s.host ? (zh ? `在 ${s.host} 上` : ` on ${s.host}`) : "";
  const time = s.since === undefined ? "" : span(now - s.since, lang), w = s.waitingFor;
  const waited = `等了${/^\d/.test(time) ? " " : ""}${time}`;
  if (s.state === "working") return s.status !== "running" ? (zh ? `${who} ${at}正在启动` : `${who}${at} is starting`) : zh ? `${who} ${at}跑了${/^\d/.test(time) ? " " : ""}${time}` : `${who}${at}, ${time} so far`;
  if (s.state === "stuck") {
    if (s.agent === "approval" && s.status === "failed") return zh ? `没有批准（${time}前）：${plain(s.why ?? "", 160)}` : `not approved (${time} ago): ${plain(s.why ?? "", 160)}`;
    const word = { failed: ["失败", "failed"], blocked: ["做不下去", "blocked"], uncertain: ["不知道做没做完", "outcome unknown"] }[s.status] ?? ["中断", "interrupted"];
    const why = zh ? REASON[s.why ?? ""] ?? s.why : s.why, ago = time && !["starting", "running"].includes(s.status) ? (zh ? `（${time}前）` : ` (${time} ago)`) : "";
    return `${word[zh ? 0 : 1]}${ago}${why ? `${zh ? "：" : ": "}${plain(why, 160)}` : ""}`;
  }
  if (w?.kind === "user") {
    const question = plain(w.prompt.question.filter(Boolean).slice(-3).join(" "), 160);
    return zh ? `${who} 停下来问你：${sentence(question || "需要你选一项", lang)}在它的标签页里选，或告诉主会话选哪个` : `${who} asks: ${sentence(question || "pick an option", lang)}Choose in its tab, or tell the main session which one`;
  }
  if (w?.kind === "approval") return zh ? `要你批准：${sentence(plain(w.request, 160), lang)}${waited}，在它的标签页里批` : `your approval: ${sentence(plain(w.request, 160), lang)}${time} so far; decide in its tab`;
  if (w?.kind === "person") return zh ? `等 ${plain(w.owner)}：${sentence(plain(w.request, 160), lang)}${waited}` : `for ${plain(w.owner)}: ${sentence(plain(w.request, 160), lang)}${time} so far`;
  if (w?.kind === "steps") return zh ? `${w.steps.map(x => stepLabel(x, lang)).join("、")}做完才能开始` : `starts after ${w.steps.join(", ")}`;
  if (w?.kind === "keychain") return zh ? "请检查 macOS 钥匙串授权弹窗，勿重发任务" : "Check for a macOS Keychain dialog. Do not resend the task.";
  if (w?.kind === "host") return zh ? `等机器空出来，${waited}` : `for a free machine, ${time} so far`;
  return zh ? "排队，等前面的步骤让出位置" : "queued until another step makes room";
}
