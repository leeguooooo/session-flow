import { spawnSync } from "node:child_process";
export type Lang = "en" | "zh";

// SFLOW_LANG (or OCS_LANG) decides; then the locale; on macOS, where terminals often run with
// LANG=en_US whatever the system language is, the system language last.
export function detectLang(env: NodeJS.ProcessEnv = process.env, system: () => string = macLanguage): Lang {
  for (const explicit of [env.SFLOW_LANG, env.OCS_LANG]) if (explicit === "zh" || explicit === "en") return explicit;
  if (/^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || "")) return "zh";
  return /^zh/i.test(system()) ? "zh" : "en";
}
function macLanguage(): string {
  if (process.platform !== "darwin") return "";
  const r = spawnSync("defaults", ["read", "-g", "AppleLanguages"], { encoding: "utf8", timeout: 2000 });
  return /[A-Za-z][\w-]*/.exec(r.stdout ?? "")?.[0] ?? "";
}

const NAMES: Record<string, string> = { plan: "计划", implement: "实现", review: "审查", fix: "修复", test: "测试", join: "汇总", look: "调查",
  investigate: "调查", research: "调研", design: "设计", verify: "验证", check: "检查", build: "构建", docs: "文档", lead: "统筹", summary: "总结", approve: "审批", approval: "审批", deploy: "部署", release: "发布", summarize: "总结" };
// The name a step's tab carries: its id, or for the usual ids a Chinese name (review-1 → 审查 1).
export function stepLabel(id: string, lang: Lang): string {
  if (lang === "en") return id;
  const parts = id.split("-"), number = parts.length > 1 && /^\d+$/.test(parts.at(-1)!) ? parts.pop()! : "";
  if (!parts.every(p => Object.hasOwn(NAMES, p))) return id;
  return parts.map(p => NAMES[p]).join("") + (number ? ` ${number}` : "");
}
