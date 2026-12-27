import { diagnoseScreen } from "./prompt";

// Local operator preference only. Never accept free-form CLI switches from a workflow.
export function codexMcpArgs(value = process.env.SFLOW_CODEX_DISABLE_MCP ?? ""): string[] {
  if (!value.trim()) return [];
  const names = [...new Set(value.split(",").map(s => s.trim()))];
  if (names.some(n => !/^[A-Za-z0-9_-]+$/.test(n)))
    throw new Error("SFLOW_CODEX_DISABLE_MCP expects comma-separated MCP names (letters, digits, _ or -)");
  return names.flatMap(n => ["-c", `mcp_servers.${n}.enabled=false`]);
}

let checkedAt = -Infinity, active = false;
export function securityAgentActive(): boolean {
  if (process.platform !== "darwin" || !process.getuid) return false;
  const now = performance.now();
  if (now - checkedAt >= 1500) {
    checkedAt = now;
    try {
      active = Bun.spawnSync(["/usr/bin/pgrep", "-u", String(process.getuid()), "-x", "SecurityAgent"],
        { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
    } catch { active = false; }
  }
  return active;
}

// A system dialog has no tmux menu. Never offer keys, approval, or automatic input.
export function emptyCodexPrompt(screen: string): boolean {
  if (diagnoseScreen(screen) || /queued follow-up inputs|esc to interrupt|^\s*error\s*:/im.test(screen)) return false;
  const prompt = screen.split("\n").reverse().find(line => /^\s*›/.test(line));
  return !!prompt && /^\s*›\s*$/.test(prompt);
}
