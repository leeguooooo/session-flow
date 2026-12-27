import { createHash } from "node:crypto";
import { loadRun } from "./store";
import { listRuns } from "./runs";
import { menuKeys, parseMenu } from "./prompt";
import { attemptOf } from "./attempts";
import { isNative, type Run } from "./types";
import { nudge } from "./pace";
import { inAgent } from "./human";

interface Screens {
  screen(run: Run, id: string): Promise<string>;
  keys(run: Run, id: string, keys: string[]): Promise<void>;
}

export async function matchingPrompt(run: Run, id: string, wanted: string, runtime: Screens) {
  const step = run.workflow.steps.find(s => s.id === id), s = run.steps[id];
  if (!step || !s || !isNative(step) || step.session || s.remote || (s.host && s.host !== "local") ||
      !["starting", "running", "blocked"].includes(s.status) || !["running", "blocked"].includes(run.status)) return;
  const menu = parseMenu(await runtime.screen(run, id).catch(() => ""));
  if (menu?.id !== wanted) return;
  return { run: run.id, name: run.workflow.name, step: id, agent: step.agent, cwd: step.cwd,
    attempt: attemptOf(s), session: s.session, question: menu.question, options: menu.options, selected: menu.selected };
}
type Target = NonNullable<Awaited<ReturnType<typeof matchingPrompt>>>;
export function previewId(targets: Target[], choice: number) {
  return createHash("sha256").update(JSON.stringify([targets, choice])).digest("hex").slice(0, 20);
}

export async function batchAnswer(args: string[], runtime: Screens) {
  const [wanted, option, flag, confirmation] = args;
  if (![2, 4].includes(args.length) || (args.length === 4 && flag !== "--confirm") ||
      !/^[a-f0-9]{8}$/.test(wanted) || !/^[1-9][0-9]*$/.test(option))
    throw new Error("answer --all <prompt-id> <n> [--confirm <preview-id>]");
  const choice = Number(option), targets: Target[] = [];
  for (const entry of listRuns().runs.filter(r => ["running", "blocked"].includes(r.status)).sort((a,b) => a.id.localeCompare(b.id))) {
    const run = loadRun(entry.id);
    for (const step of run.workflow.steps) {
      const target = await matchingPrompt(run, step.id, wanted, runtime);
      if (target) targets.push(target);
    }
  }
  if (!targets.length) throw new Error("no matching local worker prompts");
  for (const t of targets) {
    menuKeys({ ...t, id: wanted }, choice);
    if (JSON.stringify([t.agent,t.question,t.options]) !== JSON.stringify([targets[0].agent,targets[0].question,targets[0].options]))
      throw new Error("prompt text differs; inspect each step separately");
  }
  const preview = previewId(targets, choice);
  if (!confirmation) return { targets, choice, answer: targets[0].options[choice-1], confirm: `sflow answer --all ${wanted} ${choice} --confirm ${preview}` };
  if (inAgent() || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error("confirm batch answers from your own terminal");
  if (confirmation !== preview) throw new Error("preview changed; inspect again before answering");
  const sent: string[] = [];
  for (const t of targets) {
    const run = loadRun(t.run), current = await matchingPrompt(run, t.step, wanted, runtime);
    if (JSON.stringify(current) !== JSON.stringify(t)) throw new Error("prompt changed; stopped. Already sent: " + JSON.stringify(sent));
    try { await runtime.keys(run, t.step, menuKeys({ ...t, id: wanted }, choice)); }
    catch { throw new Error("delivery uncertain for " + t.run + "/" + t.step + ". Already sent: " + JSON.stringify(sent)); }
    sent.push(t.run + "/" + t.step);
    nudge(run.dir);
  }
  return { sent };
}
