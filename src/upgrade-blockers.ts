// What still runs under this machine's sflow records, so an upgrade does not replace the helper
// beneath it. A record's status is history, not evidence: a blocked or cancelled run from months ago
// has nothing left to protect. Only something found alive blocks, or something that may be alive and
// could not be checked. Everything here reads; no record is changed and nothing is stopped.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SshLink } from "./hosts";
import { command } from "./process";
import { jobStatus } from "./remote";
import type { HostConfig, Run, StepState } from "./types";

export interface Blocker { what: string; why: string; fix: string }
export interface Probes {
  // Command lines of this machine's processes; a tmux server names its socket there.
  processes(): Promise<string>;
  sessions(socket: string): Promise<boolean>;
  remote(name: string, config: HostConfig, op: string, input: unknown): Promise<any>;
}
const defaultProbes: Probes = {
  async processes() {
    const r = await command(["ps", "-axww", "-o", "command="]);
    if (r.code) throw new Error(r.stderr.trim() || `ps exited ${r.code}`);
    return r.stdout;
  },
  async sessions(socket) {
    const r = await command([process.env.SFLOW_TMUX_BIN ?? "tmux", "-S", socket, "list-sessions"]);
    if (r.code === 0) return true;
    if (/no server running|no sessions|error connecting|No such file/.test(r.stderr)) return false;
    throw new Error(r.stderr.trim() || `tmux exited ${r.code}`);
  },
  remote: (name, config, op, input) => new SshLink(name, config).call(op, input, 20_000),
};
// A team member's record is written just before tmux is asked to start it.
const STARTING_MS = 120_000;

export async function localUpgradeBlockers(env: NodeJS.ProcessEnv, probes: Partial<Probes> = {}): Promise<Blocker[]> {
  const io = { ...defaultProbes, ...probes };
  const home = env.SFLOW_HOME ?? join(env.HOME || homedir(), ".local/state/session-flow"), found: Blocker[] = [];
  let listed: Promise<string> | undefined;
  // The socket file can be cleaned out of the temp directory while its server lives on, so its
  // absence alone proves nothing.
  const sessionsAlive = async (socket: string) => existsSync(socket) ? io.sessions(socket) : (await (listed ??= io.processes())).includes(socket);
  // One failed connection answers for every record on that host.
  const down = new Map<string, string>();
  const ask = async (run: Run, name: string, op: string, input: unknown) => {
    const config = run.hosts?.[name];
    if (!config) throw new Error(`the record has no address for ${name}`);
    const gone = down.get(config.ssh);
    if (gone) throw new Error(gone);
    try { return await io.remote(name, config, op, input); }
    catch (e) {
      const message = (e as Error).message;
      if (/: ssh .* failed:|timed out|cannot run ssh/.test(message)) down.set(config.ssh, message);
      throw e;
    }
  };
  const entries = (kind: string, file: string) => {
    const dir = join(home, kind);
    return existsSync(dir) ? readdirSync(dir).filter(id => existsSync(join(dir, id, file))).map(id => ({ id, dir: join(dir, id), path: join(dir, id, file) })) : [];
  };
  const unreadable = (what: string, dir: string, e: unknown): Blocker => ({ what, why: `cannot tell what it left running: ${(e as Error).message}`, fix: `inspect it; if nothing of it runs any more, move ${dir} somewhere else` });

  for (const { id, dir, path } of entries("runs", "run.json")) {
    const what = `run ${id}`, short = id.slice(0, 8);
    try {
      const run = JSON.parse(readFileSync(path, "utf8")) as Run;
      if (!run.steps || typeof run.steps !== "object" || typeof run.socket !== "string") throw new Error("invalid run record");
      const pid = driverPid(dir);
      if (pid) { found.push({ what, why: `its driver (pid ${pid}) is running`, fix: `wait for it, or sflow stop ${short}` }); continue; }
      let live: boolean;
      try { live = await sessionsAlive(run.socket); }
      catch (e) {
        // A run whose steps all closed has nothing to look for.
        if (Object.values(run.steps).every(s => s.lifecycle === "closed" || s.startedAt === undefined)) live = false; else throw e;
      }
      if (live) { found.push({ what, why: "its agent session is still open", fix: `sflow attach ${short} <step> to look, sflow stop ${short} to end it` }); continue; }
      const blocker = await stepsElsewhere(run, home, (name, op, input) => ask(run, name, op, input));
      if (blocker) found.push({ what, why: blocker.why, fix: blocker.unknown ? `run this again when ${blocker.host} answers; if that machine is gone for good, move ${dir} somewhere else` : `wait for it, or sflow stop ${short}` });
    } catch (e) { found.push(unreadable(what, dir, e)); }
  }
  for (const { id, dir, path } of entries("teams", "team.json")) {
    const what = `team ${id}`;
    try {
      const team = JSON.parse(readFileSync(path, "utf8"));
      if (!team.members || typeof team.members !== "object") throw new Error("invalid team record");
      const open = Object.values(team.members as Record<string, any>).filter(m => m.status !== "closed");
      if (!open.length) continue;
      if (typeof team.socket !== "string") throw new Error("invalid team record");
      if (await sessionsAlive(team.socket) || open.some(m => m.status === "launching" && Date.now() - (m.launch?.attemptedAt ?? 0) < STARTING_MS))
        found.push({ what, why: "a member's session is still open", fix: `sflow team stop --all --team ${id}` });
    } catch (e) { found.push(unreadable(what, dir, e)); }
  }
  return found;
}

function driverPid(dir: string): number | null {
  try {
    const pid = Number(readFileSync(join(dir, "driver.lock"), "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 2) return null;
    try { process.kill(pid, 0); return pid; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM" ? pid : null; }
  } catch { return null; }
}

// Command jobs and steps on other machines outlive this machine's tmux and driver; whoever runs
// them keeps the truth, so ask there. Closing an agent step means its session was stopped, but a cancelled job
// is closed as soon as the signal is sent: only its phase says whether its exit was seen.
async function stepsElsewhere(run: Run, home: string, ask: (name: string, op: string, input: unknown) => Promise<any>): Promise<{ why: string; unknown?: true; host?: string } | null> {
  for (const [id, s] of Object.entries(run.steps) as [string, StepState][]) {
    if (!s.host) continue;
    if (s.job) {
      // Before "starting" no host was asked to run anything; after "running" the exit is known.
      if (!["starting", "running"].includes(s.job.phase)) continue;
      let state: string;
      if (s.host === "local") state = jobStatus({ jobId: s.job.id }, home).state;
      else try { state = (await ask(s.host, "job-status", { jobId: s.job.id })).state; } catch (e) { return unknown(id, s.host, e); }
      if (["running", "claimed"].includes(state)) return { why: `${id} is still running on ${s.host === "local" ? "this machine" : s.host}` };
      if (!["exited", "missing", "lost", "removed"].includes(state)) return unknown(id, s.host, new Error(`unexpected job state ${state}`));
    } else if (s.lifecycle !== "closed" && s.host !== "local" && s.remote) {
      try { if ((await ask(s.host, "rt", { runId: run.id, stepId: id, action: "exists" })).exists !== false) return { why: `${id}'s agent session is still open on ${s.host}` }; }
      catch (e) {
        // The host's cleanup removes a run's copy only once nothing of it is active.
        if (!/ENOENT.*run\.json/.test((e as Error).message)) return unknown(id, s.host, e);
      }
    }
  }
  return null;
}
const unknown = (id: string, host: string, e: unknown) => ({ why: `cannot tell whether ${id} still runs on ${host}: ${(e as Error).message}`, unknown: true as const, host });

const SHOWN = 3;
export function renderBlockers(list: Blocker[]): string[] {
  return [`${list.length} ${list.length === 1 ? "record is" : "records are"} still in use, or could not be checked:`,
    ...list.slice(0, SHOWN).flatMap(b => [`  ${b.what}: ${b.why}`, `    ${b.fix}`]),
    ...(list.length > SHOWN ? [`  and ${list.length - SHOWN} more; list them all with: sflow upgrade --json`] : [])];
}
