import { codexMcpArgs } from "./codex-start";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Check } from "./doctor";
import { cleanEnv } from "./process";

// Explicit only. Never echo model output or startup logs into the report.
export async function checkCodexLaunch(binary = "codex", timeoutMs = 60_000): Promise<Check> {
  const name = "codex launch", cwd = mkdtempSync(join(tmpdir(), "sflow-doctor-"));
  const output = join(cwd, "answer");
  try {
    const result = await new Promise<"ok" | "timeout" | "failed">(resolve => {
      const proc = spawn(binary, ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
        "--output-last-message", output, ...codexMcpArgs(), "Reply with exactly OK. Do not use tools."],
        { cwd, env: cleanEnv(), detached: true, stdio: "ignore" });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (proc.pid) {
          try { process.kill(-proc.pid, "SIGKILL"); }
          catch { proc.kill("SIGKILL"); }
        }
      }, timeoutMs);
      proc.once("error", () => { clearTimeout(timer); resolve("failed"); });
      proc.once("close", code => { clearTimeout(timer); resolve(timedOut ? "timeout" : code === 0 ? "ok" : "failed"); });
    });
    if (result === "timeout") return { name, level: "fail", detail: `no reply after ${timeoutMs / 1000}s`,
      fix: "Check for a system authorization dialog, MCP startup delays or connectivity. Do not resend a pending task." };
    if (result === "ok" && readFileSync(output, "utf8").trim() === "OK")
      return { name, level: "ok", detail: "received the expected reply from an ephemeral read-only session" };
  } catch { /* A missing output file is not a successful reply. */ }
  finally { rmSync(cwd, { recursive: true, force: true }); }
  return { name, level: "fail", detail: "the launch check did not return the expected reply", fix: "Check codex login status and MCP startup." };
}
