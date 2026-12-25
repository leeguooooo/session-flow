import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { OcsTransport } from "../src/ocs";

test("Codex actor uses full native thread id even when discovery omits self", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-identity-")), bin = join(dir, "ocs");
  const old = process.env.CODEX_THREAD_ID;
  writeFileSync(bin, '#!/bin/sh\nif [ "$1" = "whoami" ]; then printf \'{"id":"codex-11111111"}\\n\'; else printf \'{"entries":[]}\\n\'; fi\n'); chmodSync(bin, 0o700);
  try {
    process.env.CODEX_THREAD_ID = "11111111-2222-4333-8444-555555555555";
    expect(await new OcsTransport(bin).whoami()).toBe("codex-11111111-2222-4333-8444-555555555555");
    process.env.CODEX_THREAD_ID = "11111111-6666-4333-8444-555555555555";
    expect(await new OcsTransport(bin).whoami()).toBe("codex-11111111-6666-4333-8444-555555555555");
    delete process.env.CODEX_THREAD_ID;
    await expect(new OcsTransport(bin).whoami()).rejects.toThrow("full native");
  } finally { if (old === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = old; rmSync(dir, { recursive: true, force: true }); }
});

test("a hashed Codex short id (OCS 0.9.26+) is matched to its thread, and another session's is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-identity-")), bin = join(dir, "ocs"), old = process.env.CODEX_THREAD_ID;
  const thread = "01a2a212-d910-7873-8f5a-a29ddb0852ef", says = (body: object) => { writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(body)}'\n`); chmodSync(bin, 0o700); };
  try {
    delete process.env.CODEX_THREAD_ID;
    says({ host: "codex", id: "codex-9dc452c8", threadId: thread }); expect(await new OcsTransport(bin).whoami("codex")).toBe(`codex-${thread}`);
    says({ id: "codex-9dc452c8" }); process.env.CODEX_THREAD_ID = thread; expect(await new OcsTransport(bin).whoami("codex")).toBe(`codex-${thread}`);
    process.env.CODEX_THREAD_ID = "01a2a212-d910-7873-8f5a-a29ddb085200"; await expect(new OcsTransport(bin).whoami("codex")).rejects.toThrow("full native");
  } finally { if (old === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = old; rmSync(dir, { recursive: true, force: true }); }
});

test("Pi actor uses the full session id from the OCS Pi extension; agy is bound to its step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-identity-")), bin = join(dir, "ocs");
  const old = process.env.OCS_PI_SESSION_ID;
  writeFileSync(bin, '#!/bin/sh\nprintf \'{"host":"pi","id":"pi-01a1386a"}\\n\'\n'); chmodSync(bin, 0o700);
  try {
    process.env.OCS_PI_SESSION_ID = "01a1386a-5b57-72eb-9178-7f54f0dd7686";
    expect(await new OcsTransport(bin).whoami("pi")).toBe("pi-01a1386a-5b57-72eb-9178-7f54f0dd7686");
    await expect(new OcsTransport(bin).whoami("claude")).rejects.toThrow("this step runs on claude");
    process.env.OCS_PI_SESSION_ID = "99999999-5b57-72eb-9178-7f54f0dd7686";
    await expect(new OcsTransport(bin).whoami("pi")).rejects.toThrow("ocs doctor --fix");
    delete process.env.OCS_PI_SESSION_ID;
    await expect(new OcsTransport(bin).whoami("pi")).rejects.toThrow("full Pi session identity");
    expect(await new OcsTransport(join(dir, "missing")).whoami("agy", { runId: "cb12bdf2-b686", stepId: "double" })).toBe("agy-cb12bdf2-double");
  } finally { if (old === undefined) delete process.env.OCS_PI_SESSION_ID; else process.env.OCS_PI_SESSION_ID = old; rmSync(dir, { recursive: true, force: true }); }
});

test("AGENT_HOST and AGENT_SESSION_ID stand in for the tool's own session variable, for that host only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-identity-")), bin = join(dir, "ocs");
  const keys = ["CODEX_THREAD_ID", "OCS_PI_SESSION_ID", "AGENT_HOST", "AGENT_SESSION_ID"], old = keys.map(k => process.env[k]);
  const thread = "11111111-2222-4333-8444-555555555555";
  const says = (id: string) => { writeFileSync(bin, `#!/bin/sh\nprintf '{"id":"${id}"}\\n'\n`); chmodSync(bin, 0o700); };
  try {
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, { AGENT_HOST: "codex", AGENT_SESSION_ID: thread });
    says("codex-11111111"); expect(await new OcsTransport(bin).whoami("codex")).toBe(`codex-${thread}`);
    says("pi-11111111"); await expect(new OcsTransport(bin).whoami("pi")).rejects.toThrow("full Pi session identity");
    process.env.AGENT_HOST = "pi"; expect(await new OcsTransport(bin).whoami("pi")).toBe(`pi-${thread}`);
  } finally { keys.forEach((k, i) => { if (old[i] === undefined) delete process.env[k]; else process.env[k] = old[i]; }); rmSync(dir, { recursive: true, force: true }); }
});
