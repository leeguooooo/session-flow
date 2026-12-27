import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { menuKeys, parseMenu, type Menu } from "./prompt";
import type { Pace } from "./pace";
import { approvalLines, decideApproval, inAgent, loadContent, newCode, parseAnswer, personLines } from "./human";
import { detectLang } from "./lang";
import { isNative, type Run, type Step, type Workflow } from "./types";
import type { Menu as _Menu } from "./prompt";
type PromptRuntime = { waitingOnPrompt(run: Run, id: string): Promise<_Menu | null>; screen(run: Run, id: string): Promise<string>; keys(run: Run, id: string, keys: string[]): Promise<void> };

export type ProgressMode = "text" | "json" | "none";
const QUIET_MS = 120_000;

function since(ms: number) { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`; }

// The plan as the driver understood it, before anything starts.
export function commandPreview(argv: readonly string[]): string {
  const text = argv.join(" ").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, c => {
    if (c === "\n") return "\\n";
    if (c === "\r") return "\\r";
    if (c === "\t") return "\\t";
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
  const characters = Array.from(text);
  if (characters.length <= 160) return text;
  const hash = createHash("sha256").update(JSON.stringify(argv)).digest("hex");
  return `${characters.slice(0, 160).join("")}… [argv sha256 ${hash}]`;
}

export function describe(workflow: Workflow, options: { summary?: boolean } = {}): string[] {
  const lines = [`workflow ${workflow.name}: ${workflow.steps.length} step(s), up to ${workflow.concurrency} at a time`];
  for (const s of workflow.steps) {
    if (s.agent === "person" || s.agent === "approval") {
      lines.push(`  ${s.id}: ${s.agent === "person" ? `done by ${s.owner}, a person` : "waits for the user's approval"}${s.dependsOn.length ? `, after ${s.dependsOn.join(", ")}` : ""}` +
        `${s.when ? `, only if ${Object.entries(s.when).map(([d, f]) => `${d} ${Object.entries(f).map(([k, v]) => `${k}=${v}`).join(" ")}`).join(" and ")}` : ""}`);
      continue;
    }
    if (s.agent === "command") {
      const input = s.input === "none" ? `in a new empty private directory (no files copied; not a sandbox), workflow context ${s.cwd}`
        : `reading a frozen copy of ${s.workspace ? `${s.workspace}'s worktree` : s.cwd}`;
      const artifacts = s.artifacts?.length ? options.summary ? `, brings back ${s.artifacts.length} artifact path(s)` : `, brings back ${s.artifacts.join(", ")}` : "";
      lines.push(`  ${s.id}: command \`${options.summary ? commandPreview(s.command!) : s.command!.join(" ")}\` on ${s.host ? `host ${s.host.join(" or ")}` : "this machine"}, ${input}` +
        `${s.dependsOn.length ? `, after ${s.dependsOn.join(", ")}` : ""}${artifacts}` +
        `${s.when ? `, only if ${Object.entries(s.when).map(([d, f]) => `${d} ${Object.entries(f).map(([k, v]) => `${k}=${v}`).join(" ")}`).join(" and ")}` : ""}` +
        `${s.allowFailure ? ", a failing exit is passed on as its result" : ""}`);
      continue;
    }
    if (s.session) { lines.push(`  ${s.id}: given to ${s.session}, a session that is already open, in ${s.cwd} with its own permissions${s.dependsOn.length ? `, after ${s.dependsOn.join(", ")}` : ""}`); continue; }
    lines.push(`  ${s.id}: ${s.agent}${s.model ? ` (${s.model})` : ""}${s.host ? ` on host ${s.host.join(" or ")}` : ""}, ${s.inPlace ? "WRITES DIRECTLY IN CHECKOUT" : s.workspace ? `writes in ${s.workspace}'s workspace of` : s.policy === "workspace-write" ? "writes in a new git worktree of" : "read-only on"} ${s.cwd}` +
      `${s.reuseSession ? `, continues session from ${s.reuseSession}` : ""}${s.dependsOn.length ? `, after ${s.dependsOn.join(", ")}` : ""}` +
      `${s.when ? `, only if ${Object.entries(s.when).map(([d, f]) => `${d} ${Object.entries(f).map(([k, v]) => `${k}=${v}`).join(" ")}`).join(" and ")}` : ""}` +
      `${s.expect ? `, must report ${Object.entries(s.expect).map(([k, v]) => `${k}=${v}`).join(" ")}` : ""}`);
  }
  return lines;
}

// Watches the run the driver is mutating and reports only what it observes: step status changes,
// prompts on a worker's screen, and a reminder when nothing has changed for a while. Never infers
// completion from a live process. With a terminal on stdin, a typed number answers the prompt shown.
export class Progress {
  private status = new Map<string, string>();
  private keychain = new Map<string, number>();
  private hostWait = new Map<string, number>();
  private prompts = new Map<string, Menu>();
  // The TUI redraws a moment after a key; until then the answered menu is still on screen.
  private answered = new Map<string, { id: string; at: number }>();
  // What waits for a person, each announced once; a resumed run announces it again.
  private waiting = new Map<string, string>();
  private approvals = new Map<string, { code: string; sha256: string }>();
  private changedAt = Date.now();
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private input?: ReturnType<typeof createInterface>;

  constructor(private run: Run, private runtime: PromptRuntime, private mode: ProgressMode,
    private write: (line: string) => void = line => process.stderr.write(line + "\n"), private interactive = Boolean(process.stdin.isTTY), private pace?: Pace) {
    // A resumed run starts from its recorded state; only later changes are reported.
    for (const [id, s] of Object.entries(run.steps)) if (s.status !== "waiting") this.status.set(id, s.status);
  }

  start(intervalMs = 1000) {
    if (this.mode === "none") return;
    if (this.mode === "text") {
      this.write(`run ${this.run.id}`);
      for (const line of describe(this.run.workflow)) this.write(line);
    }
    if (this.interactive && this.mode === "text") {
      this.input = createInterface({ input: process.stdin });
      this.input.on("line", line => { void this.answer(line.trim()); });
    }
    if (!this.pace) { this.timer = setInterval(() => { void this.poll(); }, intervalMs); return; }
    // Right after the driver's own look, whose screens are still fresh. A driver busy with one long
    // look (a checkout, a slow host) must not silence progress, so it also polls by itself then.
    const pace = this.pace;
    let beat = -1, at = 0;
    this.timer = setInterval(() => {
      if (pace.beats === beat && Date.now() - at < pace.interval() + 1000) return;
      beat = pace.beats; at = Date.now(); void this.poll();
    }, 200);
  }
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.input?.close(); if (this.input) process.stdin.pause();
    this.prompts.clear(); await this.poll();
  }

  private emit(event: Record<string, unknown>, text: string) {
    if (this.mode === "json") this.write(JSON.stringify({ at: new Date().toISOString(), runId: this.run.id, ...event }));
    else if (this.mode === "text") this.write(`[+${since(Date.now() - (this.run.createdAt ?? Date.now()))}] ${text}`);
  }

  async poll() {
    if (this.busy) return; this.busy = true;
    try {
      for (const step of this.run.workflow.steps) {
        const s = this.run.steps[step.id], before = this.status.get(step.id);
        if (!s) continue; // dropped while this look was waiting
        if (s.status === "waiting") { this.status.set(step.id, s.status); this.showWaiting(step); continue; }
        this.waiting.delete(step.id); this.approvals.delete(step.id);
        if (s.status !== before) {
          this.status.set(step.id, s.status); this.changedAt = Date.now();
          this.prompts.delete(step.id);
          const result = s.result as { summary?: unknown } | undefined;
          const detail = s.status === "running" ? (step.agent === "command" ? `started on ${s.host ?? "this machine"}` : `accepted the task${s.host ? ` on ${s.host}` : ""}`) : ["done", "failed", "blocked"].includes(s.status) && result?.summary ? String(result.summary).slice(0, 160)
            : s.error ? s.error : "";
          this.emit({ type: "step", step: step.id, agent: step.agent, status: s.status, ...(detail ? { detail } : {}) },
            `${step.id} (${step.agent}): ${s.status}${detail ? ` — ${detail}` : ""}`);
        }
        // A step waiting for a busy host stays pending, so its status never changes: say why once.
        if (s.status === "pending" && s.hostWaitSince !== undefined && this.hostWait.get(step.id) !== s.hostWaitSince) {
          this.hostWait.set(step.id, s.hostWaitSince); this.changedAt = Date.now();
          this.emit({ type: "step", step: step.id, agent: step.agent, status: "pending", detail: s.error ?? "waiting for a host" },
            `${step.id} (${step.agent}): ${s.error ?? "waiting for a host"} (up to ${step.timeoutSeconds}s)`);
        }
        if (s.status === "starting" && s.possibleKeychainSince !== undefined && this.keychain.get(step.id) !== s.possibleKeychainSince) {
          this.keychain.set(step.id, s.possibleKeychainSince);
          const detail = "Check for a possible macOS Keychain dialog. Do not resend the task.";
          this.emit({ type: "waiting", step: step.id, agent: step.agent, for: "keychain", detail }, `${step.id}: ${detail}`);
        }
        // Trust/login prompts come before acceptance, tool approvals after it.
        if (["starting", "running"].includes(s.status) && this.mode !== "none" && isNative(step)) {
          const menu = await this.runtime.waitingOnPrompt(this.run, step.id);
          const recent = this.answered.get(step.id);
          if (menu && recent?.id === menu.id && Date.now() - recent.at < 5000) continue;
          if (menu && this.prompts.get(step.id)?.id !== menu.id) { this.prompts.set(step.id, menu); this.changedAt = Date.now(); this.showPrompt(step.id, step.agent, menu); }
          if (!menu) this.prompts.delete(step.id);
        }
      }
      if (this.mode === "text" && Date.now() - this.changedAt > QUIET_MS && this.run.status === "running") {
        this.changedAt = Date.now();
        const busy = Object.entries(this.run.steps).filter(([, s]) => ["starting", "running"].includes(s.status))
          .map(([id, s]) => `${id} ${s.status} ${since(Date.now() - (s.startedAt ?? Date.now()))}`);
        if (busy.length) this.write(`  still working: ${busy.join("; ")}. Look at one with: sflow logs ${this.run.id} <step>`);
        const waiting = Object.entries(this.run.steps).filter(([, s]) => s.status === "pending" && s.hostWaitSince !== undefined)
          .map(([id, s]) => `${id} ${since(Date.now() - s.hostWaitSince!)}`);
        if (waiting.length) this.write(`  waiting for a host: ${waiting.join("; ")}. See them with: sflow hosts check`);
      }
      this.pace?.waitingForUser(this.prompts.size > 0);
    } finally { this.busy = false; }
  }

  private showWaiting(step: Step) {
    const s = this.run.steps[step.id], key = s.approval?.sha256 ?? String(s.startedAt), short = this.run.id.slice(0, 8);
    if (this.waiting.get(step.id) === key) return;
    const approval = step.agent === "approval", view = `sflow view ${short} ${step.id}`, mark = `sflow mark ${short} ${step.id} done --summary "…"`;
    let content: ReturnType<typeof loadContent> | undefined;
    if (approval) try { content = loadContent(this.run, step.id); } catch { return; } // being written; next look
    this.waiting.set(step.id, key); this.changedAt = Date.now();
    this.emit({ type: "waiting", step: step.id, agent: step.agent, for: approval ? "user" : "person", ...(step.owner ? { owner: step.owner } : {}), request: step.prompt.slice(0, 1000), ...(s.error ? { detail: s.error } : {}), ...(s.again ? { again: s.again } : {}),
      next: approval ? `ask the user to approve in the step's tab, or in their own terminal: ${view}` : `${mark} --source "where they said so"` },
      approval ? `${step.id} is waiting for your approval` : `${step.id} is waiting for ${step.owner}`);
    if (this.mode !== "text") return;
    if (!approval) { for (const line of personLines(this.run, step, detectLang())) this.write(line); this.write(`  When it is done: ${mark}`); return; }
    if (!this.interactive || inAgent()) { this.write(`  Approve in its tab, or in a terminal: ${view}`); return; }
    const code = newCode(); this.approvals.set(step.id, { code, sha256: key });
    for (const line of approvalLines(this.run, content!, code, detectLang(), s.error)) this.write(line);
  }
  // True when the line was about an approval shown here.
  private decide(line: string): boolean {
    if (!this.approvals.size) return false;
    const named = /^([a-z][a-z0-9-]*)\s+(.+)$/s.exec(line), pointed = named && this.approvals.has(named[1]);
    const text = pointed ? named[2] : line, targets = pointed ? [named[1]] : [...this.approvals.keys()];
    const byCode = targets.find(id => parseAnswer(text, this.approvals.get(id)!.code)?.status === "done"), id = byCode ?? targets[0];
    const answer = parseAnswer(text, this.approvals.get(id)!.code);
    if (!answer) { if (!/^\d{4}$/.test(text)) return false; this.write("  that is not the number shown; nothing was decided"); return true; }
    if (answer.status === "failed" && targets.length > 1) { this.write(`  several approvals are waiting (${targets.join(", ")}); type "<step> n"`); return true; }
    try { decideApproval(this.run, this.run.workflow.steps.find(s => s.id === id)!, this.approvals.get(id)!.sha256, answer); this.pace?.changed(); }
    catch (e) { this.write(`  ${(e as Error).message}`); }
    return true;
  }

  private showPrompt(stepId: string, agent: string, menu: Menu) {
    this.emit({ type: "prompt", step: stepId, agent, prompt: menu }, `${stepId} (${agent}) is waiting for your answer:`);
    if (this.mode !== "text") return;
    for (const line of menu.question.filter(Boolean).slice(-8)) this.write(`    ${line}`);
    menu.options.forEach((o, i) => this.write(`    ${i + 1}) ${o}`));
    const multiple = this.prompts.size > 1;
    this.write(this.interactive
      ? `  Type ${multiple ? `"${stepId} <n>"` : "a number"} and Enter to answer here, or run: sflow answer ${this.run.id} ${stepId} ${menu.id} <n>`
      : `  Answer with: sflow answer ${this.run.id} ${stepId} ${menu.id} <n>  (or sflow attach ${this.run.id} ${stepId})`);
  }

  // Typed input answers only a prompt that is still on screen exactly as it was shown.
  async answer(line: string) {
    if (!line || this.decide(line)) return;
    const m = /^(?:([a-z][a-z0-9-]*)\s+)?(\d+)$/.exec(line);
    if (!m) { this.write(`  type a number (or "<step> <n>" when several steps are waiting)`); return; }
    const pending = [...this.prompts.keys()];
    const stepId = m[1] ?? (pending.length === 1 ? pending[0] : undefined);
    if (!stepId || !this.prompts.has(stepId)) { this.write(pending.length ? `  several steps are waiting (${pending.join(", ")}); type "<step> <n>"` : "  no step is waiting for an answer"); return; }
    const shown = this.prompts.get(stepId)!;
    const now = parseMenu(await this.runtime.screen(this.run, stepId).catch(() => ""));
    if (!now || now.id !== shown.id) {
      this.prompts.delete(stepId);
      this.write(`  ${stepId}: the prompt changed before your answer; nothing was sent`);
      return;
    }
    let keys: string[];
    try { keys = menuKeys(now, Number(m[2])); } catch (e) { this.write(`  ${(e as Error).message}`); return; }
    await this.runtime.keys(this.run, stepId, keys);
    this.pace?.changed();
    this.prompts.delete(stepId); this.answered.set(stepId, { id: now.id, at: Date.now() });
    this.emit({ type: "answered", step: stepId, option: now.options[Number(m[2]) - 1] }, `${stepId}: answered "${now.options[Number(m[2]) - 1]}"`);
  }
}
