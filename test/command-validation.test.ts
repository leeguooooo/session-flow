import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkflow } from "../src/config";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sf-command-validation-")); roots.push(root);
  const raw = (command: unknown) => ({ version: 1, name: "validation", steps: [{ id: "check", agent: "command", input: "none", cwd: root, command }] });
  return { root, raw, parse: (command: unknown) => parseWorkflow(raw(command), root) };
}

test("command diagnostics distinguish shape, entry count and invalid element position", () => {
  const f = fixture();
  for (const value of [undefined, null, "echo", []]) expect(() => f.parse(value)).toThrow('needs command: ["program", "arg", …]');
  expect(() => f.parse(Array(257).fill("x"))).toThrow("check: command has 257 entries; maximum is 256 (including the program)");
  for (const value of [null, 1, false, {}, ""]) expect(() => f.parse(["echo", value])).toThrow("check: command[1] must be a non-empty string");
});

test("command byte diagnostics use UTF-8 rather than character count without exposing content", () => {
  const f = fixture();
  for (const value of ["x".repeat(8193), "界".repeat(2731)]) {
    expect(() => f.parse(["echo", value])).toThrow("check: command[1] is 8193 UTF-8 bytes; maximum is 8192");
  }
  const sensitive = "OWNED_PRIVATE_ARGUMENT" + "x".repeat(8192);
  try { f.parse([sensitive]); throw new Error("expected rejection"); }
  catch (error) {
    const message = String(error);
    expect(message).toContain("command[0]");
    expect(message).toContain("input: snapshot with a script file");
    expect(message).not.toContain("OWNED_PRIVATE_ARGUMENT");
  }
});

test("existing byte and argument-count boundaries retain exact accepted argv", () => {
  const f = fixture();
  for (const argv of [["echo", "x".repeat(8192)], ["echo", "界".repeat(2730) + "xx"], Array(256).fill("x")]) {
    expect(f.parse(argv).steps[0].command).toEqual(argv);
  }
});

test("CLI validation and run reject oversized commands before execution or run creation", () => {
  const f = fixture(), home = join(f.root, "home"), state = join(f.root, "state"), marker = join(f.root, "executed");
  mkdirSync(home);
  const script = 'printf owned > "$OWNED_MARKER"\n# OWNED_PRIVATE_ARGUMENT ' + "x".repeat(8192);
  const file = join(f.root, "workflow.json"); writeFileSync(file, JSON.stringify(f.raw(["sh", "-c", script])));
  const env = { ...process.env, HOME: home, SFLOW_HOME: state, SFLOW_NO_UPDATE_CHECK: "1", OWNED_MARKER: marker };
  for (const action of ["validate", "run"]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), action, file], { env });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(`command[2] is ${Buffer.byteLength(script)} UTF-8 bytes; maximum is 8192`);
    expect(result.stderr.toString()).not.toContain("OWNED_PRIVATE_ARGUMENT");
    expect(result.stdout.toString()).toBe("");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(state)).toBe(false);
  }
});
