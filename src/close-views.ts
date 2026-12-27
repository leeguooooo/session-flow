import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, dataHome } from "./store";

// Only a viewer already on a successful outcome page watches this token.
// Never kill a PID or terminal window from an old views.json record.
export function requestViewCleanup() {
  mkdirSync(dataHome(), { recursive: true, mode: 0o700 });
  atomicWrite(join(dataHome(), ".close-views.json"), { token: randomUUID() });
}

export function watchViewCleanup(status: string, env: NodeJS.ProcessEnv): (() => boolean) | undefined {
  if (status !== "done" || !["tmux", "rex"].includes(env.SFLOW_VIEW_TAB ?? "")) return;
  const file = join(dataHome(), ".close-views.json");
  const read = () => {
    try { return JSON.parse(readFileSync(file, "utf8")).token; }
    catch { return undefined; }
  };
  const initial = read();
  return () => {
    const token = read();
    return typeof token === "string" && token !== initial;
  };
}
