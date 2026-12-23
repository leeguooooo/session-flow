import { test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checked, command } from "../src/process";
import { upgrade } from "../src/upgrade";
import { localUpgradeBlockers, renderBlockers, type Probes } from "../src/upgrade-blockers";
import { tmuxTest } from "./tmux";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function state() { const home = mkdtempSync(join(tmpdir(), "sf-blk-")); dirs.push(home); return home; }
const uuid = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
function record(home: string, n: number, run: object) {
  const id = uuid(n), dir = join(home, "runs", id); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ version: 4, id, socket: join(home, `gone-${n}.sock`), status: "blocked", hosts: { mini: { ssh: "mini" } }, steps: {}, ...run }));
  return dir;
}
const quiet: Partial<Probes> = { processes: async () => "", sessions: async () => { throw new Error("no socket to ask"); }, remote: async () => { throw new Error("must not ask a host"); } };

test("old blocked, cancelled and interrupted records with nothing alive do not block an upgrade, and are not touched", async () => {
  const home = state(), step = { startedAt: 1, session: "sf-a" };
  const dir = record(home, 1, { steps: { a: { ...step, status: "blocked" } } });
  record(home, 2, { status: "cancelled", steps: { a: { ...step, status: "cancelled", lifecycle: "active" } } });
  record(home, 3, { status: "running", steps: { a: { ...step, status: "uncertain", lifecycle: "active" } } });
  record(home, 4, { steps: { a: { ...step, status: "failed", lifecycle: "closed", host: "mini", job: { id: "j", phase: "collected" } } } });
  record(home, 5, { status: "cancelled", steps: { a: { ...step, status: "cancelled", host: "mini", job: { id: "j", phase: "sending" } } } });
  writeFileSync(join(dir, "driver.lock"), "2147483000");
  mkdirSync(join(home, "teams/t"), { recursive: true });
  writeFileSync(join(home, "teams/t/team.json"), JSON.stringify({ socket: join(home, "t.sock"), members: { rev: { status: "uncertain" }, old: { status: "launching", launch: { attemptedAt: 1 } } } }));
  const before = readFileSync(join(dir, "run.json"), "utf8");
  expect(await localUpgradeBlockers({ SFLOW_HOME: home }, quiet)).toEqual([]);
  expect(readFileSync(join(dir, "run.json"), "utf8")).toBe(before); expect(existsSync(join(dir, "driver.lock"))).toBe(true);
});

test("a live driver, a session whose socket file is gone, and a member just starting block", async () => {
  const home = state();
  writeFileSync(join(record(home, 1, { status: "done" }), "driver.lock"), String(process.pid));
  record(home, 2, { status: "cancelled" });
  mkdirSync(join(home, "teams/t"), { recursive: true });
  writeFileSync(join(home, "teams/t/team.json"), JSON.stringify({ socket: join(home, "t.sock"), members: { rev: { status: "launching", launch: { attemptedAt: Date.now() } } } }));
  const found = await localUpgradeBlockers({ SFLOW_HOME: home }, { ...quiet, processes: async () => `tmux -S ${join(home, "gone-2.sock")} new-session` });
  expect(found.map(b => b.what).sort()).toEqual([`run ${uuid(1)}`, `run ${uuid(2)}`, "team t"]);
  expect(found.find(b => b.what.endsWith(uuid(1)))!.why).toContain(`pid ${process.pid}`);
  expect(found.find(b => b.what === "team t")!.fix).toBe("sflow team stop --all --team t");
});

test("work on another machine is asked about there; no answer keeps blocking and says what to do", async () => {
  const home = state(), job = (n: number) => ({ steps: { build: { status: "cancelled", lifecycle: "closed", host: "mini", job: { id: `j${n}`, phase: "running" } } } });
  const agent = { steps: { impl: { status: "cancelled", lifecycle: "active", host: "mini", remote: { dir: "/r" } } } };
  for (const n of [1, 2]) record(home, n, job(n));
  record(home, 3, agent); record(home, 4, agent);
  const answers = async (_n: string, _c: unknown, op: string, input: any) => op === "job-status" ? { state: input.jobId === "j1" ? "running" : "exited" }
    : input.runId === uuid(3) ? { exists: true } : (() => { throw new Error("mini: ENOENT: no such file or directory, open '/h/runs/x/run.json'"); })();
  const found = await localUpgradeBlockers({ SFLOW_HOME: home }, { ...quiet, remote: answers });
  expect(found.map(b => b.what).sort()).toEqual([`run ${uuid(1)}`, `run ${uuid(3)}`]);
  let calls = 0;
  const offline = await localUpgradeBlockers({ SFLOW_HOME: home }, { ...quiet, remote: async () => { calls++; throw new Error("mini: ssh mini failed: Connection refused"); } });
  expect(offline).toHaveLength(4); expect(calls).toBe(1);
  expect(offline[0].why).toContain("cannot tell"); expect(offline[0].fix).toContain("when mini answers"); expect(offline[0].fix).toContain(join(home, "runs"));
});

test("a job of this machine blocks while its process lives", async () => {
  const home = state(), job = `${uuid(1)}-t`, dir = join(home, "jobs", job); mkdirSync(dir, { recursive: true });
  record(home, 1, { steps: { t: { status: "running", lifecycle: "active", host: "local", job: { id: job, phase: "running" } } } });
  writeFileSync(join(dir, "started.json"), "{}"); writeFileSync(join(dir, "runner.json"), JSON.stringify({ pid: process.pid }));
  expect((await localUpgradeBlockers({ SFLOW_HOME: home }, quiet))[0].why).toBe("t is still running on this machine");
  writeFileSync(join(dir, "exit.json"), "{}"); expect(await localUpgradeBlockers({ SFLOW_HOME: home }, quiet)).toEqual([]);
});

test("unreadable records block with a way out, and a long list is cut short", async () => {
  const home = state();
  for (let n = 1; n <= 40; n++) { const dir = join(home, "runs", uuid(n)); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "run.json"), "{"); }
  const found = await localUpgradeBlockers({ SFLOW_HOME: home }, quiet); expect(found).toHaveLength(40);
  const text = renderBlockers(found).join("\n");
  expect(text).toStartWith("40 records are"); expect(text).toContain("and 37 more"); expect(text.split("\n").length).toBeLessThan(10); expect(text).toContain("move ");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ tag_name: "v9.0.0" }) }), lines: string[] = [], old = console.error; console.error = (l: string) => lines.push(l);
  try { expect(await upgrade("0.8.0", "install", { SFLOW_HOME: home, HOME: home, SFLOW_UPGRADE_LATEST_URL: `http://127.0.0.1:${server.port}/`, SFLOW_UPGRADE_INSTALLER: "/nonexistent" })).toBe(2); }
  finally { console.error = old; server.stop(true); }
  expect(lines.join("\n")).toContain("not upgrading"); expect(lines.join("\n")).toContain("40 records");
});

tmuxTest("a real session blocks, with its socket file and after that file was cleaned away", async () => {
  const home = state(), socket = join(home, "s.sock"); record(home, 1, { status: "cancelled", socket });
  await checked(["tmux", "-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "sf-a", "sleep", "60"]);
  const pid = Number(await checked(["tmux", "-S", socket, "display-message", "-p", "#{pid}"]));
  try {
    expect((await localUpgradeBlockers({ SFLOW_HOME: home }))[0].why).toContain("still open");
    rmSync(socket); expect((await localUpgradeBlockers({ SFLOW_HOME: home }))[0].why).toContain("still open");
  } finally { process.kill(pid); }
  for (let i = 0; i < 50 && (await command(["ps", "-p", String(pid)])).code === 0; i++) await Bun.sleep(50);
  expect(await localUpgradeBlockers({ SFLOW_HOME: home })).toEqual([]);
});
