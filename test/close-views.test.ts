import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestViewCleanup, watchViewCleanup } from "../src/close-views";

test("only successful automatic views already waiting see a cleanup request", () => {
  const before = process.env.SFLOW_HOME;
  const dir = mkdtempSync(join(tmpdir(), "sf-close-"));
  process.env.SFLOW_HOME = dir;
  try {
    for (const tab of ["tmux", "rex"]) {
      const env = { SFLOW_VIEW_TAB: tab, SFLOW_VIEW_CLOSE: "never" };
      for (const s of ["waiting", "running", "failed", "blocked", "uncertain"])
        expect(watchViewCleanup(s, env)).toBeUndefined();
      expect(watchViewCleanup("done", {})).toBeUndefined();
      const changed = watchViewCleanup("done", env)!;
      expect(changed()).toBe(false);
      requestViewCleanup();
      expect(changed()).toBe(true);
      expect(watchViewCleanup("done", env)!()).toBe(false);
    }
  } finally {
    if (before === undefined) delete process.env.SFLOW_HOME;
    else process.env.SFLOW_HOME = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
