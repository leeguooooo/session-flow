// Opens a terminal tab per native session while a run is driven, showing `sflow view`. Tabs are a
// convenience on top of the run: any failure here costs one line of output and never a step.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionLead, viewKey } from "./attempts";
import { type Lang } from "./lang";
import { checked } from "./process";
import { atomicWrite } from "./store";
import { tabTitle, viewerAlive } from "./view";
import { cleanEnv } from "./human";
import { isNative, type Run } from "./types";

export type ViewKind = "rex" | "tmux" | "none";

// --view, then SFLOW_VIEW, then where sflow was started: a Rex tab, the user's tmux, or nowhere.
// Finding neither is the normal case for scripts and other terminals, so it says nothing.
export function resolveView(flag: string | undefined, env: NodeJS.ProcessEnv = process.env, has: (binary: string) => boolean = b => Bun.which(b) !== null): ViewKind {
  const name = flag !== undefined ? "--view" : "SFLOW_VIEW", wanted = flag ?? (env.SFLOW_VIEW || "auto");
  if (!["auto", "rex", "tmux", "none"].includes(wanted)) throw new Error(`${name} must be auto, rex, tmux or none`);
  // sflow's own private tmux (a worker's shell) is not a place the user is looking at.
  const inTmux = !!env.TMUX && !/\/sf-[0-9a-f-]{12}\/tmux\.sock,/.test(env.TMUX);
  if (wanted === "rex") { if (!has("rex")) throw new Error(`${name} rex: rex is not on PATH`); return "rex"; }
  if (wanted === "tmux") { if (!inTmux) throw new Error(`${name} tmux: run sflow inside your tmux session`); return "tmux"; }
  if (wanted === "none") return "none";
  if (env.REX_BLOCK && has("rex")) return "rex";
  return inTmux && has("tmux") ? "tmux" : "none";
}

interface Tab { label: string; cwd: string; argv: string[]; env: Record<string, string> }
// Both open in the background: the tab the user is typing in keeps the focus.
export async function openTab(kind: Exclude<ViewKind, "none">, tab: Tab, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const pairs = Object.entries(tab.env).map(([k, v]) => `${k}=${v}`);
  if (kind === "tmux") {
    const session = (await checked(["tmux", "display-message", "-p", ...(env.TMUX_PANE ? ["-t", env.TMUX_PANE] : []), "#{session_id}"], { env })).trim();
    return (await checked(["tmux", "-u", "new-window", "-d", "-P", "-F", "#{window_id}", "-t", `${session}:`, "-n", tab.label, "-c", tab.cwd,
      ...[...pairs, "SFLOW_VIEW_TAB=tmux"].flatMap(p => ["-e", p]), ...tab.argv], { env })).trim();
  }
  const session = env.REX_BLOCK ? ["-s", env.REX_BLOCK] : [];
  const made = JSON.parse(await checked(["rex", "run", ...session, "--autostart=false", "--focus=false", "--json", "--shell=none", "--cwd", tab.cwd, ...pairs.flatMap(p => ["--env", p]), "--", ...tab.argv], { env })) as { window_id?: string; block_ids?: string[] };
  if (!made.window_id) throw new Error("rex did not report the tab it opened");
  // The tab works without its name, so a failed rename is not a failed tab.
  await checked(["rex", "window", "rename", made.window_id, ...(made.block_ids?.[0] ? ["-s", made.block_ids[0]] : session), "--autostart=false", "--", tab.label], { env }).catch(() => {});
  return made.window_id;
}

export class Tabs {
  private timer?: ReturnType<typeof setInterval>;
  private current?: Promise<void>;
  private off = false;
  private path: string;
  // Sessions that already had their tab. One the user closed stays closed, also after a resume.
  private opened: Record<string, { kind: ViewKind; id: string }> = {};
  // Approvals whose tab this driver opened. A resumed driver opens it again: the user is needed there.
  private asked = new Set<string>();
  constructor(private run: Run, private kind: ViewKind, private cli: string[], private exists: (run: Run, id: string) => Promise<boolean>, private lang: Lang,
    private warn: (line: string) => void, private env: NodeJS.ProcessEnv = process.env) {
    this.path = join(run.dir, "views.json");
    try { if (existsSync(this.path)) this.opened = JSON.parse(readFileSync(this.path, "utf8")).tabs ?? {}; } catch {}
  }
  start(intervalMs = 500) {
    if (this.kind === "none") return;
    this.timer = setInterval(() => { this.current ??= this.poll().finally(() => { this.current = undefined; }); }, intervalMs);
  }
  async stop() { if (this.timer) clearInterval(this.timer); await this.current; }
  async poll() {
    if (this.kind === "none" || this.off) return;
    for (const step of this.run.workflow.steps) {
      const s = this.run.steps[step.id];
      if (!s) continue; // dropped while a tab was opening
      const approval = step.agent === "approval" && s.status === "waiting";
      if (approval) {
        const key = viewKey(this.run, step.id), once = `${key} ${s.approval?.sha256}`;
        if (this.asked.has(once) || viewerAlive(this.run, key)) continue;
        this.asked.add(once);
      } else if (!isNative(step) || step.session || s.remote || !["starting", "running"].includes(s.status)) continue;
      const root = sessionLead(this.run, step), key = viewKey(this.run, root);
      if (!approval && (this.opened[key] || viewerAlive(this.run, key))) continue;
      try {
        if (!approval && !await this.exists(this.run, step.id)) continue;
        const env: Record<string, string> = { SFLOW_LANG: this.lang, ...(this.kind === "rex" ? { SFLOW_VIEW_TAB: "rex" } : {}) };
        for (const key of ["PATH", "SFLOW_HOME", "SFLOW_TMUX_BIN", "SFLOW_VIEW_CLOSE"]) if (this.env[key]) env[key] = this.env[key]!;
        const id = await openTab(this.kind, { label: (approval ? "✋ " : "") + tabTitle(this.run, root, this.lang), cwd: step.cwd,
          // The tab is the user's even when an agent started the driver, so it must not look like the agent's shell.
          argv: [...(approval ? cleanEnv : []), ...this.cli, "view", this.run.id, root], env }, this.env);
        this.opened[key] = { kind: this.kind, id }; atomicWrite(this.path, { version: 1, tabs: this.opened });
      } catch (e) {
        this.off = true;
        const why = (e as Error).message.split("\n")[0].slice(0, 200);
        this.warn(this.lang === "zh" ? `打不开标签（${why}）；步骤照常进行，可以用 sflow attach ${this.run.id.slice(0, 8)} <step> 查看` : `could not open a tab (${why}); steps are unaffected, look with sflow attach ${this.run.id.slice(0, 8)} <step>`);
        return;
      }
    }
  }
}
