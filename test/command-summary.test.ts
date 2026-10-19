import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseWorkflow } from "../src/config";
import { commandPreview, describe } from "../src/progress";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sf-summary-")); roots.push(root);
  const marker = join(root, "must-not-execute");
  const body = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'bad');\n//${"x".repeat(4000)} OWNED_ARGUMENT_END`;
  const argv = ["node", "-e", body];
  const raw = { version: 1, name: "summary", steps: [{ id: "check", agent: "command", input: "none", cwd: root, command: argv }] };
  const file = join(root, "workflow.json"); writeFileSync(file, JSON.stringify(raw));
  const home = join(root, "home"); mkdirSync(home);
  const env = { ...process.env, HOME: home, SFLOW_HOME: join(root, "state"), SFLOW_NO_UPDATE_CHECK: "1" };
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], { env });
  return { root, marker, argv, raw, file, cli };
}

test("command previews are bounded, escape controls, preserve Unicode and identify exact argv", () => {
  expect(commandPreview(["bun", "test"])).toBe("bun test");
  expect(commandPreview(["echo", "a\nb\r\t\u001b\u0085\u2028"])).toBe("echo a\\nb\\r\\t\\u001b\\u0085\\u2028");
  const argv = ["echo", "😀".repeat(300)];
  const before = JSON.stringify(argv), preview = commandPreview(argv);
  expect(Array.from(preview).length).toBeLessThan(260);
  expect(preview).not.toContain("\ufffd");
  expect(preview).toContain(createHash("sha256").update(before).digest("hex"));
  expect(JSON.stringify(argv)).toBe(before);
  expect(commandPreview(["echo", "😀".repeat(299) + "x"])).not.toBe(preview);
});

test("summary plans distinguish empty-directory input and keep full plans and arguments available", () => {
  const f = fixture(), workflow = parseWorkflow(f.raw, f.root);
  const full = describe(workflow).join("\n"), summary = describe(workflow, { summary: true }).join("\n");
  expect(full).toContain(f.argv[2]);
  expect(summary).not.toContain("OWNED_ARGUMENT_END");
  expect(summary).toContain("new empty private directory");
  expect(summary).toContain("no files copied; not a sandbox");
  expect(summary).not.toContain("reading a frozen copy");
  expect(workflow.steps[0].command).toEqual(f.argv);
});

test("validate --summary is text only, preserves default JSON and never runs the command", () => {
  const f = fixture(), compact = f.cli("validate", f.file, "--summary");
  expect(compact.exitCode).toBe(0); expect(compact.stderr.toString()).toBe("");
  expect(compact.stdout.toString()).toContain("argv sha256");
  expect(compact.stdout.toString()).not.toContain("OWNED_ARGUMENT_END");
  const full = f.cli("validate", f.file);
  expect(full.exitCode).toBe(0);
  expect(JSON.parse(full.stdout.toString()).workflow.steps[0].command).toEqual(f.argv);
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(join(f.root, "state"))).toBe(false);
  expect(compact.stdout.length).toBeLessThan(full.stdout.length / 10);
});

test("summary flags reject duplicates, values, missing workflows and use on run", () => {
  const f = fixture();
  for (const args of [["validate", f.file, "--summary", "--summary"], ["validate", f.file, "--summary=no"],
    ["validate", "--summary"], ["run", f.file, "--summary"]]) {
    expect(f.cli(...args).exitCode).not.toBe(0);
  }
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(join(f.root, "state"))).toBe(false);
});
