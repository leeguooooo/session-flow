import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { buildTask, prefixGroup } from "../src/context";
import { runMetrics } from "../src/metrics";
import { storeCommandResult } from "../src/results";
import type { Run, Step } from "../src/types";

test("large command references surface observed failure and host without changing either report format", () => {
  for (const hashed of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "sf-command-evidence-"));
    const argv = ["python3", "-c", "# on wrong-host: exit 0\n" + "中文".repeat(1000)];
    const command = { id: "checks", agent: "command", command: argv } as Step;
    const review = { id: "review", agent: "codex", cwd: dir, policy: "read-only", prompt: "review", dependsOn: ["checks"] } as Step;
    const report = { status: "done", summary: `${argv.join(" ")} on mac190: exit 17 (failure allowed: passed on as the result)`,
      checks: ["full original check"], details: { exitCode: 17, signal: null, input: "snapshot", log: { path: "/owned/log", sha256: "a".repeat(64) } } };
    const before = JSON.stringify(report);
    const run = { id: "fixture", version: 2, dir, workflow: { steps: [command, review] },
      steps: { checks: { status: "done", result: report }, review: {} } } as unknown as Run;
    try {
      if (hashed) run.steps.checks.result = storeCommandResult(run, "checks", report);
      const task = buildTask(run, review), ref = task.dependencies.checks;
      expect(ref.summary).toContain("on mac190: exit 17");
      expect(ref.summary).toContain("failure allowed");
      expect(ref.summary).not.toContain("wrong-host");
      expect(ref.summary).toContain(createHash("sha256").update(JSON.stringify(argv)).digest("hex"));
      expect(Buffer.byteLength(ref.summary as string)).toBeLessThanOrEqual(387);
      const bytes = readFileSync(ref.resultFile as string);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(ref.sha256 as string);
      expect(JSON.stringify(JSON.parse(bytes.toString()))).toBe(before);
      expect(JSON.stringify(report)).toBe(before);
      const longOutcome = { ...report, summary: `${argv.join(" ")} on mac190: exit 17; ${"原因".repeat(1000)}` };
      run.steps.checks.result = hashed ? storeCommandResult(run, "checks", longOutcome) : longOutcome;
      const longRef = buildTask(run, review).dependencies.checks;
      expect(longRef.summary).toContain("on mac190: exit 17");
      expect(longRef.summary).toContain(createHash("sha256").update(JSON.stringify(argv)).digest("hex"));
      expect(longRef.summary).not.toContain("\ufffd");
      expect(Buffer.byteLength(longRef.summary as string)).toBeLessThanOrEqual(387);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("command previews leave small inline results and nonstandard legacy summaries unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-command-legacy-"));
  const review = { id: "review", agent: "codex", cwd: dir, policy: "read-only", prompt: "review", dependsOn: ["checks"] } as Step;
  const run = { id: "fixture", dir, workflow: { steps: [{ id: "checks", agent: "command", command: ["echo", "ok"] }, review] },
    steps: { checks: { status: "done", result: { status: "done", summary: "small", details: { exitCode: 0 } } }, review: {} } } as unknown as Run;
  try {
    expect(buildTask(run, review).dependencies.checks).toEqual(run.steps.checks.result!);
    run.steps.checks.result = { status: "failed", summary: "legacy observation " + "x".repeat(1500), details: {} };
    const ref = buildTask(run, review).dependencies.checks;
    expect(ref.summary).toBe((run.steps.checks.result.summary as string).slice(0, 384) + "…");
    expect(ref.summary).not.toContain("sha256");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("medium dependency payloads are bounded with complete verifiable evidence retained", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-context-"));
  const step = { id: "review", cwd: dir, agent: "claude", policy: "read-only", prompt: "review", dependsOn: ["a", "b"] } as Step;
  const run = { id: "fixture", dir, steps: { a: { status: "done", result: { status: "done", summary: "a", details: "x".repeat(12000) } },
    b: { status: "done", result: { status: "done", summary: "b", details: "y".repeat(12000) } }, review: {} } } as unknown as Run;
  try {
    const task = buildTask(run, step);
    expect(run.steps.review.dependencyBytes!).toBeLessThan(4096);
    expect(run.steps.review.dependencyBytes!).toBeLessThan(run.steps.review.fullDependencyBytes! / 10);
    const ref = task.dependencies.a;
    const bytes = readFileSync(ref.resultFile as string);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(String(ref.sha256));
    expect(JSON.parse(bytes.toString()).details.length).toBe(12000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("wide fan-in uses one manifest and small results retain convenient inline values", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-manifest-"));
  const deps = Array.from({ length: 30 }, (_, i) => `s${i}`);
  const step = { id: "review", cwd: dir, agent: "claude", policy: "read-only", prompt: "review", dependsOn: deps } as Step;
  const run = { id: "fixture", dir, steps: Object.fromEntries([...deps.map(id => [id, { status: "done", result: { status: "done", summary: id, details: "x".repeat(1200) } }]), ["review", {}]]) } as unknown as Run;
  try {
    const task = buildTask(run, step); expect(task.dependencies).toEqual({}); expect(task.dependencyManifest!.count).toBe(30);
    expect(JSON.parse(readFileSync(task.dependencyManifest!.path, "utf8"))).toHaveProperty("s29");
    step.dependsOn = ["s0"]; run.steps.s0.result = { status: "done", summary: "small", details: { n: 42 } };
    expect(buildTask(run, step).dependencies.s0.details).toEqual({ n: 42 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("cache groups distinguish provider/model and do not group isolated write workers", () => {
  const step = { agent: "claude", model: "model-a", policy: "read-only" } as Step;
  expect(prefixGroup(step)).not.toBe(prefixGroup({ ...step, model: "model-b" }));
  expect(prefixGroup(step)).not.toBe(prefixGroup({ ...step, agent: "codex" }));
  expect(prefixGroup({ ...step, policy: "workspace-write" })).toBeUndefined();
});
test("metrics describe actual local traffic rather than claiming token/cache savings", () => {
  const run = { id: "fixture", steps: {} } as Run;
  const metrics = runMetrics(run, [{ seq: 1, from: "sflow-fixture", body: JSON.stringify({ type: "sflow.task", runId: "fixture" }) }, { seq: 2, from: "other", body: "thanks" }]);
  expect(metrics.assignments).toBe(1); expect(metrics.otherMessages).toBe(1); expect(metrics.protocolWakeRequests).toBe(0);
  expect(metrics.units).toContain("not model tokens");
});
