import { expect, test } from "bun:test";
import { codexMcpArgs, emptyCodexPrompt } from "../src/codex-start";
import { nativeArgv } from "../src/runtime";

test("only an empty Codex input without a visible failure qualifies", () => {
  expect(emptyCodexPrompt("OpenAI Codex\n  ›  \n model")).toBeTrue();
  for (const screen of ["", "› prompt", "›\n› prompt", "Error: quota\n›", "Queued follow-up inputs\n›", "esc to interrupt\n›", "HTTP 524 gateway timeout\n›"])
    expect(emptyCodexPrompt(screen)).toBeFalse();
});
test("MCP exclusions are switches for named servers only", () => {
  expect(codexMcpArgs("")).toEqual([]);
  expect(codexMcpArgs("one, two_2,one")).toEqual(["-c","mcp_servers.one.enabled=false","-c","mcp_servers.two_2.enabled=false"]);
  for (const value of ["foo.bar", "x=true", "name,","x --other", "a;echo", "a\nb"])
    expect(() => codexMcpArgs(value)).toThrow();
  const old = process.env.SFLOW_CODEX_DISABLE_MCP;
  try {
    process.env.SFLOW_CODEX_DISABLE_MCP = "example-server";
    const opts = { prompt: "task", readOnly: true, dirs: [] };
    const argv = nativeArgv("codex", opts);
    expect(argv).toContain("mcp_servers.example-server.enabled=false");
    expect(argv.slice(-2)).toEqual(["--", "task"]);
    expect(argv).toContain("on-request");
    expect(nativeArgv("pi", opts)).not.toContain("mcp_servers.example-server.enabled=false");
  } finally {
    if (old === undefined) delete process.env.SFLOW_CODEX_DISABLE_MCP;
    else process.env.SFLOW_CODEX_DISABLE_MCP = old;
  }
});
