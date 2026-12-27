import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Menu } from "./prompt";

export function promptKey(agent: string, menu: Menu) {
  return JSON.stringify([agent, menu.id, menu.question, menu.options]);
}

// Drivers share a short collection window, never an answer. Each ticket is
// empty. Only the directory digest depends on the question and recipient.
export async function collectRuns(runDir: string, to: string, key: string, delay = 1500): Promise<string[] | null> {
  const dir = join(dirname(runDir), ".wake-" + createHash("sha256").update(JSON.stringify([to, key])).digest("hex"));
  const run = basename(runDir);
  const ticket = join(dir, run);
  const claimed = dir + "-" + randomUUID();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(ticket, "", { mode: 0o600, flag: "wx" });
  await Bun.sleep(delay);
  // Another driver may already have claimed our batch. A later batch with
  // the same question belongs to its own participants.
  if (!existsSync(ticket)) return null;
  try { renameSync(dir, claimed); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return readdirSync(claimed).filter(id => /^[0-9a-f-]{36}$/.test(id) &&
      Date.now() - statSync(join(claimed, id)).mtimeMs < 10_000).sort();
  } finally { rmSync(claimed, { recursive: true, force: true }); }
}
