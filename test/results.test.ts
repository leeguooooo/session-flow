import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { storeResult, storeCommandResult, resolveResult, MAX_COMMAND_RESULT_BYTES } from "../src/results";
import type { Run } from "../src/types";

test("an orphaned file before send cannot prevent a later terminal report", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-orphan-")); const run = { version: 2, dir, steps: { a: { status: "running" } } } as unknown as Run;
  try {
    const orphan = storeResult(run, "a", { status: "done", summary: "first draft" });
    const retry = storeResult(run, "a", { status: "done", summary: "verified draft" });
    expect(retry.fullResultFile).not.toBe(orphan.fullResultFile);
    expect(resolveResult(run, "a", retry).summary).toBe("verified draft");
    expect(storeResult(run, "a", { status: "done", summary: "verified draft" })).toEqual(retry);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("a result reference cannot point at another step or arbitrary local file", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ref-")); const run = { version: 2, dir, steps: { a: { status: "running" }, b: { status: "running" } } } as unknown as Run;
  try {
    const ref = storeResult(run, "a", { status: "done", summary: "verified" });
    expect(() => resolveResult(run, "b", ref)).toThrow("invalid result reference");
    expect(() => resolveResult(run, "a", { ...ref, fullResultFile: "/arbitrary/file" })).toThrow("invalid result reference");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("large command receipts keep complete evidence behind a small immutable reference", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-command-result-"));
  const run = { version:4, dir, workflow:{ steps:[{id:"a",agent:"command"}] }, steps:{a:{status:"running"}} } as unknown as Run;
  try {
    const files = Array.from({length:600}, (_,i) => ({path: "/owned/" + i + "-" + "x".repeat(160), sha256:"a".repeat(64), bytes:i}));
    const result = {status:"done",summary:"command completed",artifacts:files.map(x=>x.path),details:{artifactFiles:files,exitCode:0}};
    const ref = storeCommandResult(run,"a",result);
    expect(ref.bytes).toBeGreaterThan(128*1024);
    expect(Buffer.byteLength(JSON.stringify(ref))).toBeLessThan(1024);
    expect(resolveResult(run,"a",ref)).toEqual(result);
    expect(storeCommandResult(run,"a",result)).toEqual(ref);
    expect(() => storeResult(run,"a",result)).toThrow("128 KiB");
    const agent = {...run,workflow:{...run.workflow,steps:[{...run.workflow.steps[0],agent:"codex"}]}} as Run;
    expect(() => storeCommandResult(agent,"a",result)).toThrow("requires a command step");
    expect(() => resolveResult(agent,"a",{...ref,command:true,maxBytes:MAX_COMMAND_RESULT_BYTES})).toThrow("invalid result file");
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test("command receipt reads still reject byte/hash corruption and over-limit files", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-command-integrity-"));
  const run = { version:4,dir,workflow:{steps:[{id:"a",agent:"command"}]},steps:{a:{status:"running"}} } as unknown as Run;
  try {
    const ref=storeCommandResult(run,"a",{status:"done",summary:"x",details:"x".repeat(150*1024)});
    expect(() => resolveResult(run,"a",{...ref,bytes:ref.bytes+1})).toThrow("byte count mismatch");
    const original=readFileSync(ref.fullResultFile,"utf8");
    writeFileSync(ref.fullResultFile,original.replace('"summary": "x"','"summary": "y"'));
    expect(() => resolveResult(run,"a",ref)).toThrow("hash mismatch");
    writeFileSync(ref.fullResultFile,original);truncateSync(ref.fullResultFile,MAX_COMMAND_RESULT_BYTES+1);
    expect(() => resolveResult(run,"a",ref)).toThrow("invalid result file");
  } finally {rmSync(dir,{recursive:true,force:true});}
});
