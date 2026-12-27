import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { doctor, renderChecks } from "../src/doctor";

const dir = mkdtempSync(join(tmpdir(), "sf-doctor-")), oldPath = process.env.PATH;
afterAll(() => { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });
function script(name: string, body: string) { const p = join(dir, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o700); return p; }
// macOS checks every new executable file the first time it runs, which takes seconds on a busy
// machine. All fakes are therefore links to one file, which looks at the name it was called by.
const clis = script("fake-clis", `case "\${0##*/} $1" in
  "tmux "*) echo tmux 3.5;;
  "ocs-old "*) echo ocs 0.7.9;;
  "ocs "*) echo ocs 0.8.3;;
  "claude --version") echo "2.1 (Claude Code)";;
  "claude auth") echo '{"loggedIn": false}';;
  "codex --version") echo codex-cli 1.0;;
  "codex login") echo "Logged in using ChatGPT" >&2;;
  "pi "*) echo 1.1.0;;
  *) exit 1;;
esac`);
for (const name of ["tmux", "ocs-old", "ocs", "claude", "codex", "pi"]) symlinkSync(clis, join(dir, name));
const tmux = join(dir, "tmux"), oldOcs = join(dir, "ocs-old"), ocs = join(dir, "ocs");

test("doctor reports versions, sign-in and the Pi extension without reading credentials", async () => {
  process.env.PATH = `${dir}:/usr/bin:/bin`;
  const home = join(dir, "home"); mkdirSync(home);

  const checks = await doctor({ tmux, ocs: oldOcs, agents: ["claude", "codex", "pi", "agy"], env: {}, home });
  const by = (name: string) => checks.find(c => c.name === name)!;
  expect(by("tmux").level).toBe("ok");
  expect(by("ocs")).toMatchObject({ level: "fail", fix: "ocs upgrade" });
  expect(by("claude login")).toMatchObject({ level: "fail", fix: "claude auth login" });
  expect(by("codex login").level).toBe("ok");
  expect(by("pi login").level).toBe("skip");
  expect(by("pi ocs extension")).toMatchObject({ level: "fail", fix: "ocs doctor --fix" });
  expect(by("agy")).toMatchObject({ level: "fail" });
  expect(renderChecks(checks).join("\n")).toContain("fix: claude auth login");

  mkdirSync(join(home, ".pi/agent/extensions"), { recursive: true }); writeFileSync(join(home, ".pi/agent/extensions/ocs.ts"), "");
  const unused = await doctor({ tmux, ocs, env: {}, home });
  expect(unused.find(c => c.name === "ocs")!.level).toBe("ok");
  expect(unused.find(c => c.name === "agy")!.level).toBe("skip"); // not needed when no workflow names it
  expect(unused.find(c => c.name === "claude login")!.level).toBe("warn");
  expect(unused.find(c => c.name === "pi ocs extension")!.level).toBe("ok");
}, 15_000); // that one first check alone took up to 4 s

test("command is an executor, never a CLI to version or authenticate", async () => {
  const marker = join(dir, "executed-command");
  script("command", `touch '${marker}'; exit 1`);
  process.env.PATH = `${dir}:/usr/bin:/bin`;
  const checks = await doctor({ tmux, ocs, agents: ["command"], env: {}, home: dir });
  expect(checks.map(c => c.name)).toEqual(["tmux", "ocs"]);
  expect(checks.some(c => c.level === "fail")).toBe(false);
  expect(existsSync(marker)).toBe(false);
});

import { checkCodexLaunch } from "../src/launch-check";
test("opt-in launch checks the reply and discards diagnostics and workspace", async () => {
  const fake = script("launch-test", `
    test "$1 $2 $3 $4 $5 $6" = "exec --ephemeral --skip-git-repo-check --sandbox read-only --output-last-message" || exit 1
    echo "$PWD" > '${dir}/where'
    echo OK > "$7"
  `);
  expect((await checkCodexLaunch(fake)).level).toBe("ok");
  expect(existsSync((await Bun.file(join(dir, "where")).text()).trim())).toBeFalse();
  const wrong = script("wrong-reply", 'echo private > "$7"');
  const result = await checkCodexLaunch(wrong);
  expect(result.level).toBe("fail");
  expect(JSON.stringify(result)).not.toContain("private");
  expect((await checkCodexLaunch(script("slow", "sleep 15"), 100)).detail).toContain("no reply");
}, 15000);

test("doctor launches with the same MCP exclusions as workers", async () => {
  const old = process.env.SFLOW_CODEX_DISABLE_MCP;
  try {
    process.env.SFLOW_CODEX_DISABLE_MCP = "example";
    const fake = script("launch-config", 'test "$8 $9" = "-c mcp_servers.example.enabled=false" || exit 1\necho OK > "$7"');
    expect((await checkCodexLaunch(fake)).level).toBe("ok");
  } finally {
    if (old === undefined) delete process.env.SFLOW_CODEX_DISABLE_MCP;
    else process.env.SFLOW_CODEX_DISABLE_MCP = old;
  }
}, 15000);
