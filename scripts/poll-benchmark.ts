// Counts the processes a driven run starts per minute, with a fake ocs and a fake tmux: one step is
// running and nothing changes. No agent, no messages, no real tmux.
//   bun scripts/poll-benchmark.ts [path to a checkout, default this one] [seconds, default 90]
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseWorkflow } from "../src/config";
import { createRun, saveRun } from "../src/store";

const checkout = resolve(process.argv[2] ?? join(import.meta.dir, "..")), seconds = Number(process.argv[3] ?? 90);
const root = mkdtempSync(join(tmpdir(), "sf-poll-")), log = join(root, "calls"), project = join(root, "project");
mkdirSync(project); writeFileSync(log, "");
const fake = (name: string, body: string) => { const path = join(root, name); writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$(date +%s) ${name}" >> '${log}'\n${body}\n`); chmodSync(path, 0o700); return path; };
const env = { ...process.env, SFLOW_HOME: join(root, "state"), SFLOW_OCS_BIN: fake("ocs", "echo '[]'"),
  SFLOW_TMUX_BIN: fake("tmux", 'case "$*" in *display-message*) echo 120;; *capture-pane*) echo "Working on it";; esac') };
process.env.SFLOW_HOME = env.SFLOW_HOME;
const run = createRun(parseWorkflow({ version: 1, name: "poll", steps: [{ id: "work", agent: "claude", cwd: project, prompt: "p" }] }, root));
Object.assign(run.steps.work, { status: "running", actor: "claude-12345678", startedAt: Date.now(), lifecycle: "active" }); saveRun(run);
const child = Bun.spawn([process.execPath, join(checkout, "src/cli.ts"), "resume", run.id, "--view", "none"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
const from = Math.floor(Date.now() / 1000);
try {
  await Bun.sleep(seconds * 1000);
  if (child.exitCode !== null) throw new Error("the driver ended early");
} finally { child.kill(); await child.exited; }
const calls = readFileSync(log, "utf8").trim().split("\n").map(l => l.split(" ")).map(([at, name]) => ({ at: Number(at) - from, name }));
const perMinute = (a: number, b: number) => Object.fromEntries(["ocs", "tmux"].map(n => [n, Math.round(calls.filter(c => c.name === n && c.at >= a && c.at < b).length * 60 / (b - a))]));
console.log(JSON.stringify({ checkout, first25s: perMinute(2, 27), after40s: seconds > 45 ? perMinute(40, seconds) : null }));
rmSync(root, { recursive: true, force: true }); rmSync(join(run.socket, ".."), { recursive: true, force: true });
