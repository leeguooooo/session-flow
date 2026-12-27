// `sflow view <run> <step>`: a terminal's window onto one step. The agent keeps running in the run's
// private tmux; this attaches to it, keeps a status line under it, and shows the outcome when the
// session ends. It only reads the run record: closing it, or losing the terminal, changes nothing.
import { watchViewCleanup } from "./close-views";
import { ownSession } from "./adopt";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionLead, viewKey } from "./attempts";
import { stepLabel, type Lang } from "./lang";
import { Pace } from "./pace";
import { command } from "./process";
import { resolveResult } from "./results";
import { driverLive } from "./runs";
import { loadRun } from "./store";
import type { Menu } from "./prompt";
import { CHANGED, approvalLines, decideApproval, inAgent, loadContent, newCode, parseAnswer, showDiff } from "./human";
import type { Run, Step } from "./types";

interface Sessions { binary: string; exists(run: Run, id: string): Promise<boolean>; waitingOnPrompt(run: Run, id: string): Promise<Menu | null> }

export type Phase = "working" | "needs-user" | "trouble" | "no-driver" | "retained" | "done" | "stopped";
// next: the command that gets a stuck step moving; it keeps its place when the line is cut to the window.
export interface Glance { phase: Phase; text: string; next?: string }

// Worker text reaches a terminal and a tmux format here: no control characters, no "#" expansions.
export const plain = (text: string, max = 300) => text.replace(/[\x00-\x1f\x7f-\x9f\u{202a}-\u{202e}\u{2066}-\u{2069}]+/gu, " ").replaceAll("#", "＃").trim().slice(0, max);

// One tab follows one native session. In a reuse chain that is several steps; show the latest started.
export function currentStep(run: Run, root: string): string {
  const members = run.workflow.steps.filter(s => sessionLead(run, s) === root);
  return members.filter(s => run.steps[s.id].startedAt !== undefined).sort((a, b) => run.steps[a.id].startedAt! - run.steps[b.id].startedAt!).at(-1)?.id ?? root;
}
function minutes(ms: number, lang: Lang): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  return lang === "zh" ? (m ? `${m} 分钟` : "不到 1 分钟") : m ? `${m} min` : "under 1 min";
}
// What the status line says. The step's recorded status decides; a menu on screen and a missing
// driver only explain a step that is still open.
export function glance(run: Run, id: string, seen: { menu: Menu | null; driver: boolean; now?: number }, lang: Lang): Glance {
  const s = run.steps[id], steps = run.workflow.steps, zh = lang === "zh", short = run.id.slice(0, 8);
  const n = steps.findIndex(x => x.id === id) + 1;
  const at = zh ? `${stepLabel(id, lang)} · 第 ${n} 步，共 ${steps.length} 步` : `${id} · step ${n} of ${steps.length}`;
  const say = (phase: Phase, z: string, e: string, next?: string): Glance => ({ phase, text: `${at} · ${zh ? z : e}`, ...(next ? { next } : {}) });
  const now = seen.now ?? Date.now(), spent = minutes((s.finishedAt ?? now) - (s.startedAt ?? now), lang);
  if (s.status === "done") {
    const root = sessionLead(run, steps.find(x => x.id === id)!);
    return s.lifecycle !== "closed" && steps.some(x => sessionLead(run, x) === root && run.steps[x.id].status === "pending")
      ? say("retained", "做完了，留着等下一轮", "done, kept for a possible next round") : say("done", `做完了，用了${/^\d/.test(spent) ? " " : ""}${spent}`, `done in ${spent}`);
  }
  if (s.status === "cancelled" || s.status === "skipped") return say("stopped", s.status === "skipped" ? "跳过" : "已停止", s.status);
  if (["failed", "blocked", "uncertain"].includes(s.status)) {
    const word = { failed: ["失败", "failed"], blocked: ["受阻", "blocked"], uncertain: ["结果不明", "outcome unknown"] }[s.status as "failed" | "blocked" | "uncertain"];
    const why = plain(String((s.result as { summary?: unknown } | undefined)?.summary ?? s.error ?? ""), 120);
    return say("trouble", `${word[0]}：${why}`, `${word[1]}: ${why}`, s.status !== "failed" && !s.result ? `sflow resume ${short}` : `sflow retry ${short} ${id}`);
  }
  if (s.status === "starting" && s.possibleKeychainSince !== undefined && !seen.menu)
    return say("needs-user", "请检查 macOS 钥匙串弹窗，勿重发", "Check for a macOS Keychain dialog. Do not resend.");
  if (seen.menu) return say("needs-user", "等你确认，直接在这里选", "waiting for you: choose here");
  if (!seen.driver && run.status === "running") return say("no-driver", "流程没人推进，到终端里执行右边的命令", "nothing drives this run; use the command on the right", `sflow resume ${short}`);
  return s.status === "running" ? say("working", `在跑，${spent}`, `working, ${spent}`) : say("working", "正在启动", "starting");
}

// The status line's two ends for a window this wide; tmux itself would drop the right one first.
export function statusLine(g: Glance, id: string, width: number): { left: string; right: string } {
  const right = ` ${g.next ?? `sflow ${id.slice(0, 8)}`} `, room = width - Bun.stringWidth(right) - 1;
  let left = ` ${plain(g.text)} `;
  if (Bun.stringWidth(left) > room) {
    const chars = Array.from(left.trimEnd());
    while (chars.length && Bun.stringWidth(chars.join("")) > room - 1) chars.pop();
    left = chars.join("") + "…";
  }
  return { left, right };
}

// The page left in the tab once the session has ended.
export async function outcomeLines(run: Run, id: string, lang: Lang, driver = true): Promise<string[]> {
  const s = run.steps[id], zh = lang === "zh", short = run.id.slice(0, 8), step = run.workflow.steps.find(x => x.id === id)!;
  const lines = [glance(run, id, { menu: null, driver }, lang).text, ""];
  if (s.result) {
    let full: Record<string, unknown> = s.result;
    try { full = resolveResult(run, id, s.result); } catch { lines.push(zh ? "（结果文件缺失或校验不对，下面只是摘要）" : "(result file missing or changed; summary only)"); }
    lines.push(`${zh ? "它报告的结果：" : "It reported: "}${plain(String(full.summary ?? ""), 2000)}`);
    const checks = Array.isArray(full.checks) ? full.checks : [];
    if (checks.length) lines.push(zh ? "它报告的检查（sflow 没有重跑）：" : "Checks it reported (not rerun by sflow):",
      ...checks.slice(0, 8).map(c => `  - ${plain(typeof c === "string" ? c : JSON.stringify(c), 200)}`), ...(checks.length > 8 ? [`  … +${checks.length - 8}`] : []));
  } else if (s.error) lines.push(plain(s.error, 600));
  if (step.policy === "workspace-write" && s.cwd && existsSync(s.cwd)) {
    const r = await command(["git", "-C", s.cwd, "status", "--short"]).catch(() => null);
    if (r?.code === 0) {
      const files = r.stdout.split("\n").filter(Boolean);
      lines.push("", zh ? `工作目录：${s.cwd}（${files.length} 个文件有未提交的改动）` : `Working directory: ${s.cwd} (${files.length} file(s) with uncommitted changes)`, ...files.slice(0, 12).map(f => "  " + plain(f, 160)));
    }
  }
  lines.push("", ...(s.result ? [`${zh ? "完整结果：" : "Full result: "}sflow result ${short} ${id}`] : []), `${zh ? "终端记录：" : "Terminal log: "}sflow logs ${short} ${id}`,
    ...(!s.result && (s.status === "uncertain" || s.status === "blocked") ? [`${zh ? "接着推进：" : "Continue: "}sflow resume ${short}`] : []));
  return lines;
}

// Program Status Protocol (OSC 7501), which Rex shows on the tab.
const OSC: Record<Phase, string> = { working: "state=working", "needs-user": "state=blocked:kind=permission", trouble: "state=error", "no-driver": "state=blocked:kind=question",
  retained: "state=idle", done: "state=done", stopped: "state=idle" };
export function statusReport(g: Glance, label: string): string {
  const b64 = (t: string) => Buffer.from(t).toString("base64");
  return `\x1b]7501;${OSC[g.phase]}:app=sflow:title=${b64(label.slice(0, 40))}:msg=${b64(plain(g.text))}\x1b\\`;
}
const MARK: Record<Phase, string> = { working: "", "needs-user": "✋ ", trouble: "✗ ", "no-driver": "✋ ", retained: "", done: "✓ ", stopped: "" };
const STYLE: Record<Phase, string> = { working: "bg=colour236,fg=colour252", "needs-user": "bg=colour220,fg=colour16,bold", trouble: "bg=colour160,fg=colour231,bold", "no-driver": "bg=colour220,fg=colour16,bold",
  retained: "bg=colour236,fg=colour252", done: "bg=colour28,fg=colour231", stopped: "bg=colour236,fg=colour252" };

const pidFile = (run: Run, key: string) => join(run.dir, ".views", `${key}.pid`);
export function viewerAlive(run: Run, key: string): boolean {
  try {
    const pid = Number(readFileSync(pidFile(run, key), "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) return false;
    process.kill(pid, 0); return true;
  } catch { return false; }
}

// Keys typed for the agent just as its session ended must not answer the page below. Says whether
// there were any; a line not yet entered counts, it leaves the terminal's own buffer here.
function drainInput(): boolean {
  const stty = (...args: string[]) => spawnSync("stty", args, { stdio: ["inherit", "ignore", "ignore"] });
  const buffer = Buffer.alloc(4096);
  let some = false;
  stty("-icanon", "-echo", "min", "0", "time", "3");
  try { for (let i = 0; i < 50 && readSync(0, buffer) > 0; i++) some = true; } catch {}
  stty("sane"); return some;
}
function readLine(): string | null {
  const buffer = Buffer.alloc(1024);
  try { const n = readSync(0, buffer); return n ? buffer.toString("utf8", 0, n).trim() : null; } catch { return null; }
}

// One line, or "changed" as soon as the page is out of date. A read of our own could not be called off
// and would swallow the next line, so a child reads; what was typed without Enter stays in the
// terminal for drainInput.
async function lineUnless(changed: () => boolean): Promise<string | null | "changed"> {
  const child = Bun.spawn(["/bin/sh", "-c", 'IFS= read -r line || exit 1; printf "%s\\n" "$line"'], { stdin: "inherit", stdout: "pipe", stderr: "ignore" });
  const line = Promise.all([new Response(child.stdout).text(), child.exited]).then(([text, code]) => ({ line: code === 0 ? text.trim() : null }));
  try {
    for (;;) {
      const got = await Promise.race([line, Bun.sleep(500)]);
      if (got) return got.line;
      if (changed()) return "changed";
    }
  } finally { child.kill("SIGKILL"); await child.exited; }
}

// The page of an approval step: what is asked, then one line of input. Only this page and the
// driver's own terminal take an approval, and only from someone who read the code off the screen.
async function approvalPage(runId: string, step: Step, lang: Lang, env: NodeJS.ProcessEnv): Promise<void> {
  const say = (z: string, e: string) => lang === "zh" ? z : e, label = env.SFLOW_VIEW_TAB ? tabTitle(loadRun(runId), step.id, lang) : stepLabel(step.id, lang);
  if (inAgent(env)) throw new Error(`${step.id} needs the user's own approval; an agent cannot give it. Ask the user to open the step's tab`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("an approval is given in a terminal by the user; ask them to open the step's tab");
  let run = loadRun(runId), refused = "", last: string | undefined;
  // All that the page says, but for its number: also the added steps that need no approval.
  const text = (r: Run, content: ReturnType<typeof loadContent>) => approvalLines(r, content, "0000", lang).join("\n");
  const outdated = (): boolean => {
    try {
      const now = loadRun(runId);
      return now.steps[step.id].status !== "waiting" || text(now, loadContent(now, step.id)) !== last;
    } catch { return false; } // being written; the next look tells
  };
  const s = () => run.steps[step.id], key = viewKey(run, step.id);
  if (["pending", "blocked"].includes(s().status)) throw new Error(`${step.id} is ${s().status}; there is nothing to approve now`);
  mkdirSync(join(run.dir, ".views"), { recursive: true, mode: 0o700 }); writeFileSync(pidFile(run, key), String(process.pid), { mode: 0o600 });
  const mark = async (phase: Phase, text: string) => {
    if (env.REX_BLOCK && !env.TMUX) process.stdout.write(statusReport({ phase, text }, label));
    if (env.SFLOW_VIEW_TAB === "tmux" && env.TMUX_PANE) await command(["tmux", "-u", "rename-window", "-t", env.TMUX_PANE, MARK[phase] + label]).catch(() => null);
  };
  const close = (text: string) => { console.log(`\n${text}\n${say("按回车关闭。", "Press Enter to close.")}`); readLine(); };
  try {
    for (;;) {
      run = loadRun(runId);
      if (s().status !== "waiting") {
        // Whatever was being typed was for the question, not for the page that closes on Enter.
        if (last !== undefined) drainInput();
        const ok = s().status === "done";
        await mark(ok ? "done" : "stopped", label);
        if (closeCompletedView(s().status, env)) return;
        if (ok && env.SFLOW_VIEW_CLOSE === "never") {
          const changed = watchViewCleanup(s().status, env);
          if (changed) {
            console.log(say("已批准。按回车关闭。", "Approved. Press Enter to close."));
            await lineUnless(changed);
            return;
          }
        }
        close(ok ? say("已批准，流程接着往下走。", "Approved. The run goes on.") : s().status === "failed" ? say("已拒绝，后面的步骤不会执行。", "Rejected. The steps after it will not run.") : say("这一步已经停止，不需要你批了。", "This step was stopped; no approval is needed."));
        return;
      }
      let content: ReturnType<typeof loadContent>;
      try { content = loadContent(run, step.id); } catch (e) { if (refused) throw e; refused = "once"; await Bun.sleep(1500); continue; }
      refused = "";
      const sha256 = s().approval!.sha256, code = newCode(), changes = content.workspaces.some(w => w.changes.length);
      const now = text(run, content), changed = last !== undefined && last !== now, why = changed ? CHANGED : s().error; last = now;
      const typed = drainInput() && changed;
      const show = () => console.log(["\x1b[2J\x1b[H" + approvalLines(run, content, code, lang, why).join("\n"),
        ...(typed ? [say("你刚才没输完的内容已经清掉，没有生效。", "What you had begun to type was cleared; it decided nothing.")] : []), ...(changes ? [say("看完整改动：输入 d，按回车", "To read the full changes: type d and press Enter")] : [])].join("\n"));
      show(); await mark("needs-user", say("等你批准", "waiting for your approval"));
      for (;;) {
        const line = await lineUnless(outdated);
        if (line === null) return;
        if (line === "" || line === "changed") break;
        if (line.toLowerCase() === "d" && changes) { await showDiff(run, content); show(); continue; }
        const answer = parseAnswer(line, code);
        if (!answer) { console.log(say(`没有生效。批准请输入 ${code}，拒绝请输入 n。`, `Nothing was decided. Type ${code} to approve or n to reject.`)); continue; }
        run = loadRun(runId);
        if (s().status !== "waiting" || s().approval?.sha256 !== sha256) break;
        try { decideApproval(run, step, sha256, answer); } catch (e) { console.log((e as Error).message); }
        for (let i = 0; i < 40; i++) {
          run = loadRun(runId);
          if (s().status !== "waiting" || s().approval?.sha256 !== sha256 || s().error === CHANGED || !driverLive(run.dir)) break;
          await Bun.sleep(500);
        }
        if (s().status === "waiting" && s().approval?.sha256 === sha256 && !driverLive(run.dir)) {
          close(say("记下了。现在没有人推进这个流程，跟主会话说一声，它会接着跑。", "Recorded. Nobody is driving this run now; tell the main session and it will go on.")); return;
        }
        break;
      }
    }
  } finally { rmSync(pidFile(run, key), { force: true }); }
}

export function tabTitle(run: Run, id: string, lang: Lang): string {
  return (plain(run.workflow.name, 26) || run.id.slice(0, 8)) + " · " + stepLabel(id, lang);
}
export function closeCompletedView(status: string, env: NodeJS.ProcessEnv) {
  return (env.SFLOW_VIEW_TAB === "tmux" || env.SFLOW_VIEW_TAB === "rex") &&
    (status === "cancelled" || (status === "done" && env.SFLOW_VIEW_CLOSE !== "never"));
}

export async function view(runId: string, stepId: string, rt: Sessions, lang: Lang, env = process.env): Promise<void> {
  let run = loadRun(runId);
  const step = run.workflow.steps.find(s => s.id === stepId);
  if (!step) throw new Error("valid step id required");
  if (step.agent === "approval") return approvalPage(runId, step, lang, env);
  if (step.agent === "person") throw new Error(`${stepId} is done by ${step.owner}, not in a session; see sflow board ${runId}`);
  if (step.agent === "command") throw new Error(`${stepId} is a command step without a session; see sflow logs ${runId} ${stepId}`);
  if (step.session) throw new Error(ownSession(step));
  const host = run.steps[stepId].host;
  if (host && host !== "local") throw new Error(`${stepId} runs on ${host}; use sflow attach ${runId} ${stepId}`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("view needs a terminal; use sflow logs or sflow status instead");
  const root = sessionLead(run, step), session = run.steps[root].session, key = viewKey(run, root), label = env.SFLOW_VIEW_TAB ? tabTitle(run, root, lang) : stepLabel(root, lang);
  const tmux = (...args: string[]) => command([rt.binary, "-S", run.socket, ...args]).catch(() => null);
  if (!await rt.exists(run, root) && run.steps[currentStep(run, root)].startedAt === undefined) throw new Error(`${stepId} has not started yet`);
  mkdirSync(join(run.dir, ".views"), { recursive: true, mode: 0o700 }); writeFileSync(pidFile(run, key), String(process.pid), { mode: 0o600 });

  // Marks go only to a tab sflow opened itself, never to a window the user named.
  const inRex = !!env.REX_BLOCK && !env.TMUX, ownWindow = env.SFLOW_VIEW_TAB === "tmux" ? env.TMUX_PANE : undefined;
  let windowName = label, phase: Phase | undefined, reported = "", text = "";
  const mark = async (g: Glance) => {
    if (inRex && g.text !== reported) { reported = g.text; process.stdout.write(statusReport(g, label)); }
    if (g.phase === phase) return;
    phase = g.phase;
    if (ownWindow) {
      const now = await command(["tmux", "-u", "display-message", "-p", "-t", ownWindow, "#{window_name}"]).catch(() => null), next = MARK[g.phase] + label;
      if (now?.code === 0 && now.stdout.trim() === windowName && (await command(["tmux", "-u", "rename-window", "-t", ownWindow, next]).catch(() => null))?.code === 0) windowName = next;
    }
  };
  let busy = false, seen = "", polledAt = 0;
  const pace = new Pace(run);
  const poll = async (force = false) => {
    if (busy) return;
    busy = true;
    try {
      // The record is a file and is read every second. tmux is asked less often once nothing changes.
      run = loadRun(runId);
      const id = currentStep(run, root), open = ["starting", "running"].includes(run.steps[id].status), driver = driverLive(run.dir);
      const state = `${id} ${driver}`, moved = pace.follow(run);
      if (moved || state !== seen) { seen = state; pace.changed(); force = true; }
      if (!force && Date.now() - polledAt < pace.interval() - 100) return;
      polledAt = Date.now();
      const menu = open ? await rt.waitingOnPrompt(run, id) : null;
      pace.waitingForUser(!!menu);
      const g = glance(run, id, { menu, driver }, lang);
      const t = `=${session}:`, width = Number((await tmux("display-message", "-p", "-t", t, "#{window_width}"))?.stdout) || 80;
      const line = statusLine(g, run.id, width), key = JSON.stringify([line, g.phase]);
      if (key !== text) { text = key; await tmux("set-option", "-t", t, "@sflow", line.left, ";", "set-option", "-t", t, "@sflow_right", line.right, ";", "set-option", "-t", t, "status-style", STYLE[g.phase]); }
      await mark(g);
    } catch {} finally { busy = false; }
  };
  try {
    for (;;) {
      if (await rt.exists(run, root)) {
        const t = `=${session}:`;
        await tmux("set-option", "-t", t, "status", "on", ";", "set-option", "-t", t, "status-position", "bottom", ";", "set-option", "-t", t, "status-justify", "left",
          ";", "set-option", "-t", t, "status-left-length", "300", ";", "set-option", "-t", t, "status-left", "#{@sflow}", ";", "set-option", "-t", t, "status-right", "#{@sflow_right}", ";", "set-option", "-t", t, "status-right-length", "60",
          ";", "set-option", "-w", "-t", t, "window-status-format", "", ";", "set-option", "-w", "-t", t, "window-status-current-format", "",
          // Without this a mouse wheel reaches the agent as arrow keys instead of scrolling.
          ";", "set-option", "-t", t, "mouse", "on",
          // Older tmux holds Esc for half a second, which every agent TUI uses.
          ";", "set-option", "-s", "escape-time", "10");
        text = ""; await poll(true);
        const timer = setInterval(() => { void poll(); }, 1000), resized = () => { void poll(true); };
        process.on("SIGWINCH", resized);
        const { TMUX: _t, TMUX_PANE: _p, ...clean } = env;
        // -u: the tab may have no UTF-8 locale of its own.
        const child = Bun.spawn([rt.binary, "-u", "-S", run.socket, "attach-session", "-t", `=${session}`], { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: clean as Record<string, string> });
        await child.exited; clearInterval(timer); process.off("SIGWINCH", resized);
      }
      drainInput();
      run = loadRun(runId);
      if (run.steps[root].session !== session) {
        // `sflow retry` ended this session; the new attempt has a tab of its own.
        console.log(lang === "zh" ? `\n${label}：这一次已留档，新的一次在另一个会话里。按回车关闭。` : `\n${label}: this attempt was archived; the new one runs in another session. Press Enter to close.`);
        readLine(); return;
      }
      if (await rt.exists(run, root)) {
        console.log(lang === "zh" ? `\n${label}：agent 还在跑。回车重新进入，输入 q 再回车关闭。` : `\n${label}: the agent is still running. Enter to go back in, q and Enter to close.`);
        const line = readLine();
        if (line === null || line === "q") return;
        continue;
      }
      // The driver stops a session just before or after recording why; give it a moment.
      for (let i = 0; i < 10; i++) {
        run = loadRun(runId);
        if (!["starting", "running", "launching"].includes(run.steps[currentStep(run, root)].status) || !driverLive(run.dir)) break;
        await Bun.sleep(500);
      }
      while (busy) await Bun.sleep(20);
      const id = currentStep(run, root), driver = driverLive(run.dir);
      if (closeCompletedView(run.steps[id].status, env)) return;
      await mark(glance(run, id, { menu: null, driver }, lang));
      console.log(["\x1b[2J\x1b[H" + (await outcomeLines(run, id, lang, driver)).join("\n"), "", lang === "zh" ? "按回车关闭。" : "Press Enter to close."].join("\n"));
      const changed = watchViewCleanup(run.steps[id].status, env);
      if (changed) await lineUnless(changed);
      else readLine();
      return;
    }
  } finally { rmSync(pidFile(run, key), { force: true }); }
}
