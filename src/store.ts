import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync, closeSync, unlinkSync, fsyncSync, existsSync, lstatSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, basename, dirname } from "node:path";
import { sessionRoot } from "./config";
import { isHuman, type Run, type Workflow, type RunOrigin, type HostConfig } from "./types";

export function dataHome(): string { return resolve(process.env.SFLOW_HOME ?? join(homedir(), ".local/state/session-flow")); }
export function atomicWrite(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}
export function createRun(workflow: Workflow, origin?: RunOrigin, hosts?: Record<string, HostConfig>): Run {
  const id = randomUUID();
  const dir = join(dataHome(), "runs", id);
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  // Unix socket path length is limited to ~104 bytes on macOS. Place it in a
  // private, short directory; never share the user's default tmux server.
  const socketDir = join(process.env.TMPDIR ?? "/tmp", `sf-${id.slice(0, 12)}`);
  mkdirSync(socketDir, { mode: 0o700 });
  const remote = workflow.steps.some(s => s.host || s.agent === "command");
  const run: Run = { version: workflow.steps.some(s => s.session) ? 9 : workflow.steps.some(isHuman) ? 7 : workflow.steps.some(s => s.input === "none") ? 5 : remote ? 4 : workflow.steps.some(s => s.inPlace || s.reuseSession) ? 3 : 2, id, ...(remote ? { hosts: hosts ?? {} } : {}), dir, socket: join(socketDir, "tmux.sock"), channel: `sflow-${id}`,
    workflow, ...(origin ? { origin } : {}), createdAt: Date.now(), status: "running", steps: Object.fromEntries(workflow.steps.map(s => [s.id,
      { status: "pending", token: randomBytes(24).toString("hex"), session: `sf-${sessionRoot(workflow.steps, s)}` }])) };
  saveRun(run); return run;
}
export function saveRun(run: Run) { atomicWrite(join(run.dir, "run.json"), run); }
export function loadRun(id: string): Run {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("invalid run id");
  const dir = join(dataHome(), "runs", id);
  const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as Run;
  if (![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(run.version) || run.id !== id || run.dir !== dir) throw new Error("invalid run record");
  if (basename(run.socket) !== "tmux.sock" || basename(dirname(run.socket)) !== `sf-${id.slice(0, 12)}`) throw new Error("invalid owned runtime socket path");
  if (existsSync(dirname(run.socket))) {
    const owner = lstatSync(dirname(run.socket));
    if (!owner.isDirectory() || owner.isSymbolicLink() || (owner.mode & 0o077) !== 0 || (process.getuid && owner.uid !== process.getuid())) throw new Error("runtime socket directory is not private and owned");
  }
  return run;
}
export function lockRun(run: Run): () => void { return lockDir(run.dir); }
// One driver per record directory. A lock left by a dead process is taken over atomically.
export function lockDir(dir: string, file = "driver.lock"): () => void {
  const path = join(dir, file);
  try {
    const fd = openSync(path, "wx", 0o600);
    writeFileSync(fd, String(process.pid)); closeSync(fd);
  } catch {
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("invalid driver lock; inspect before recovering");
    try { process.kill(pid, 0); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        // Claim the stale lock atomically; only one recovery process wins.
        const claim = `${path}.stale`;
        if (existsSync(claim)) throw new Error("driver lock recovery already in progress");
        try { mkdirSync(claim, { mode: 0o700 }); } catch { throw new Error("driver lock recovery already in progress"); }
        try { unlinkSync(path); } finally { /* retained tombstone prevents competing takeover */ }
        const release = lockDir(dir, file);
        return () => { release(); requireRemoveDir(claim); };
      }
      throw err;
    }
    throw new Error(`run already driven by pid ${pid}`);
  }
  return () => { if (readFileSync(path, "utf8") === String(process.pid)) unlinkSync(path); };
}
import { rmdirSync } from "node:fs";
function requireRemoveDir(path: string) { rmdirSync(path); }
