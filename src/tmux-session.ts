import { command } from "./process";

// The last pane can close while has-session is connecting. Only retry the
// read, never a launch. Preserve unexpected errors such as permission failures.
export async function hasSession(binary: string, socket: string, session: string) {
  for (let attempt = 0; ; attempt++) {
    const r = await command([binary, "-S", socket, "has-session", "-t", `=${session}`]);
    if (r.code === 0) return true;
    if (r.code === 1 && r.stderr.trim() === "server exited unexpectedly" && attempt === 0) {
      await Bun.sleep(100);
      continue;
    }
    if (r.code === 1 && /no server running|no sessions|can't find session|error connecting|No such file/.test(r.stderr)) return false;
    throw new Error(`cannot inspect tmux session: ${r.stderr}`);
  }
}
