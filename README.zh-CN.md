# Session Flow

[English](README.md) | 简体中文

https://github.com/user-attachments/assets/87ca55f0-c839-41f6-ac16-4725542c7e24

视频中段是 [examples/smoke.json](examples/smoke.json) 的一次真实运行，画面取自它的 tmux 窗格。

在多个彼此独立的 Claude Code、Codex、Pi 和 Antigravity CLI（`agy`）会话之间跑一套工作流。每个步骤自己选 agent 和模型；任务分派和明确的结果由 OCS 传递。首个运行时适配器在 macOS/Linux 上用私有 tmux 会话拉起原生 TUI。

不依赖 orcr、Herdr、API 代理，也没有拷贝 OCS 内部实现。原生 CLI 用的是各自已登录的账号。

<p align="center">
  <a href="#安装">安装</a> · <a href="#运行">运行</a> · <a href="#信任审批与恢复">信任、审批与恢复</a> · <a href="#其他机器">其他机器</a>
</p>

**安装后先预览流程**

```sh
sflow doctor
sflow start --task "添加登录页" --write --dry-run --json
```

第一条检查依赖，第二条预览任务。核对哪些步骤可以改文件时，保留 `--dry-run`。

## 用户模板与默认流程

配置一次，以后只传任务：

```sh
sflow template create my-dev --from builtin:dev --project
sflow template use project:my-dev --project
sflow config set --project --role implement=codex --model review=sonnet
sflow start --task "增加登录页面" --write --dry-run --json
sflow start --task "增加登录页面" --write
```

没有隐式默认模板：执行 `template use` 之前，`start` 必须带 `--template <名称>`（例如 `--template builtin:dev`），漏写时会列出可用模板。模板支持任意现有 DAG、角色模型和提示词、类型参数及审查修复轮次。字段优先级是本次 CLI、项目配置、全局配置、模板自带；启动展示每个字段来源。写模板每次仍需 --write，旧 init/run 不读取新默认。管理、参数规则、导入导出和 skill 自动套用见[完整说明](docs/templates.zh-CN.md)。

## 安装

通过下面的命令安装 GitHub Release 二进制：

```sh
curl -fsSL https://raw.githubusercontent.com/leeguooooo/session-flow/main/install.sh | sh
```

安装脚本同时会给 Claude Code、Codex、Pi 和 agy（`~/.gemini/config/skills`）装上 `sflow` 技能，之后可以直接让 agent 写并运行工作流（Claude Code 里用 `/sflow`，Pi 里用 `/skill:sflow`）。技能内置在二进制里；`sflow skill install` 可重新安装，设置 `SFLOW_INSTALL_SKILLS=0` 则跳过。`sflow upgrade` 安装最新版并刷新技能（`--check` 只查看不改动）；有新版时，其他命令每天最多在 stderr 提示一行（设 `SFLOW_NO_UPDATE_CHECK=1` 或 `USE_NO_AUTOUPDATE=1` 关闭）。它也在 [use-family](https://github.com/leeguooooo/plugins) 的 Claude Code 插件里：`/plugin install sflow@leeguooooo-plugins`。

如果想从源码构建：

```sh
bun install
bun run build
bun run bench:context
./dist/sflow help
```

需要先安装并登录工作流用到的 agent 命令行（`claude`、`codex`、`pi`、`agy`），再装好 `tmux` 和 [OCS](https://github.com/leeguooooo/open-cross-session) 0.8.0 或更新版本。只有工作流里用到的 agent 才必须安装。每个步骤的原生 TUI 跑在一个私有的 tmux 会话里，`attach`、`logs`、按 Ctrl-C 只停调度器而不停 worker、以及 `resume` 都靠它。`sflow run` 会在创建任何东西之前检查所有依赖，缺什么就列出来，并给出安装命令。tmux 用 `brew install tmux`（macOS）或 `sudo apt install tmux`（Debian/Ubuntu）安装；二进制不在 `PATH` 里时，用 `SFLOW_TMUX_BIN` 和 `SFLOW_OCS_BIN` 指定路径。暂不支持 Windows（WSL 可以）。这个 MVP 用已发布的 OCS 0.8.0 就能跑，不需要后来新增的 send/dm JSON 输出和 whoami threadId。不通过 npm registry 分发。

## 运行

```sh
sflow doctor                         # 检查 tmux、ocs、各 agent 命令行及登录状态，不调用模型
sflow init implement-review --write --task "加一个 --verbose 参数"   # 也可以自己写 workflow.json
sflow run .sflow/implement-review.json
```

`sflow init` 按常见形态生成一份普通的工作流：`review`、`implement-review`、`plan-implement-review`、`implement-review-fix`（后三种要加 `--write`，因为会有 agent 在新的 git worktree 里改代码），或 `fan-out`（几个 agent 并行，最后一个汇总）。`implement-review-fix --rounds N`（默认 2）先审查改动；审查结论是 `needs-fix` 时，实现者在同一个 worktree 里修，再审一遍，最多 N 轮。用不到的轮次显示为 `skipped`；最后一轮审查仍是 `needs-fix` 时，运行以 `blocked` 结束，交给你决定。它会打印每步用的 agent、目录、依赖和写入策略；想换 agent 就改文件，或传 `--implement`/`--review`/`--agents`。其他形态就自己写工作流（见下文）；在 agent 对话里，`sflow` 技能会根据你的描述写好。

有变化时 sflow 每秒检查一次，30 秒没变化就放慢到 5 秒一次。本机 worker 一上报就会立刻检查。步骤启动时和有提示等你回答时不会放慢。

运行期间，`sflow run` 会打印每个步骤实际观察到的变化（启动、接单、完成、受阻），两分钟没动静会提醒一次。某个 worker 弹出信任、登录或审批提示时，问题和带编号的选项会直接显示在同一个终端里，输入数字回车就能回答。结束时会打印一份验收摘要：每步 worker 报告了什么（标明未经核实）、sflow 用 git 在 worktree 里实际看到了什么、还剩什么要处理。进度写到 stderr；stdout 仍是原来的 JSON（第一段是 run ID，最后一段是最终状态）。`--progress json` 改为输出 NDJSON 事件，`--progress none` 不输出进度。

**由一个 agent 会话来统筹时**，给 `run`、`start` 或 `resume` 加上 `--wake me`（或 `--wake <ocs id>`）。下面这些时候，sflow 会用 OCS 给那个会话发消息：

- 有步骤在等你审批、等某个人做，或者会话停在提示上超过 10 秒；
- 有步骤失败、受阻，或者不知道做没做完；
- 某步做完，后面的步骤因此开始了；
- 整个流程结束。

接单、进度，以及做完但没有让任何步骤开始的，都不发消息。同一次检查里发现的事并成一条，每件事只说一次，`resume` 之后也不重复。消息没送到时，sflow 会打印一行，不重发，流程照常走；完整情况随时看 `sflow board`。审批仍然只能由你本人在它的标签页或自己的终端里给。`resume --wake none` 可以关掉。

步骤全部做完，流程就结束了，之后不能再加步骤。要持续好几天的事，放一个 `person` 步骤（比如 `wrap-up`），负责人写决定何时收尾的人：在它被 `mark` 之前，流程一直开着，可以随时 `sflow add`。

在 Rex 或你自己的 tmux 里执行 `sflow run`、`start` 或 `resume` 时，每个 agent 会话开始后会在后台多出一个标签，不抢焦点。标签里就是 agent 的原生界面，可以看、可以直接打字，确认提示也能在那里选。最下面一行写着这是第几步，在跑、等你确认、受阻还是没人推进，需要时给出接着执行的命令；标签名上也有对应的标记。标签名包含流程名。自动打开的工作标签在成功或取消且会话结束后退出。设置 `SFLOW_VIEW_CLOSE=never` 可保留成功结果。失败和手动查看的标签继续保留。关掉标签不会停止 agent。`--view none` 或 `SFLOW_VIEW=none` 关闭自动开标签，`--view rex|tmux` 指定开在哪里。在其他终端、普通 SSH 和 CI 里不会开标签，输出和以前一样；想看时手动执行 `sflow view <run-id> <step-id>`。跑在其他机器上的步骤和命令步骤没有标签。中文环境下常见步骤的标签用中文名，可以用 `SFLOW_LANG=en|zh` 指定。

在另一个终端或由 agent 调用：

```sh
sflow board [<run-id>] [--json]      # 看板：没做完的流程里谁在做、谁在等谁、卡在哪
sflow runs [--cwd <目录>] [--json]   # 最近的运行，新的在前，用来找回 run ID
sflow status <run-id>                # JSON；等待中的提示会出现在对应步骤上
sflow answer <run-id> <step-id> <prompt-id> <n>
sflow mark <run-id> <step-id> done|failed --summary "…" --source "…"  # 登记同事的答复
sflow add <run-id> <steps.json>       # 给没跑完的流程加步骤
sflow drop <run-id> <step-id>... [--reason "…"]  # 去掉还没开始的步骤
sflow first <run-id> <step-id>...     # 让这几步排到其他等着的步骤前面
sflow review <run-id> [--json]
sflow result <run-id> <step-id>
sflow logs <run-id> <step-id>
sflow view <run-id> <step-id>         # 在当前终端看这一步：实时会话、状态条、结果
sflow attach <run-id> <step-id>
sflow stats <run-id>
```

`<run-id>` 可以只写不会混淆的前几位（`sflow status 8f75`）；匹配到多个时会全部列出，不会替你猜。

从头到尾改一次真实代码（含 worktree 审查和故障恢复）：[docs/dev-workflow.zh-CN.md](docs/dev-workflow.zh-CN.md)。

手写的工作流长这样：

```json
{
  "version": 1,
  "name": "review-change",
  "concurrency": 2,
  "steps": [
    {
      "id": "plan",
      "agent": "claude",
      "model": "sonnet",
      "cwd": ".",
      "prompt": "Inspect the code and propose a small change with acceptance criteria."
    },
    {
      "id": "implement",
      "agent": "codex",
      "cwd": ".",
      "policy": "workspace-write",
      "worktree": true,
      "dependsOn": ["plan"],
      "prompt": "Implement the plan in your isolated workspace. Run relevant checks. Report the workspace path, changed files and check results; leave the diff for review."
    },
    {
      "id": "review",
      "agent": "claude",
      "cwd": ".",
      "dependsOn": ["implement"],
      "prompt": "Inspect the implementation workspace and actual diff referenced by the dependency report. Verify the acceptance criteria. Report findings; do not merge or edit."
    }
  ]
}
```

`model` 可选：不写就用该 CLI 配置的默认模型，也可以写你账号支持的任意模型。相对路径的 `cwd` 以工作流文件所在目录为基准解析。`dependsOn` 构成一张 DAG，互不依赖且已就绪的步骤会并发执行。默认 policy 是 `read-only`；写文件默认设 `worktree: true`，也可显式启用下文的 `inPlace: true`，并且项目得是至少有一个提交的 Git 仓库；或者用 `"workspace": "<步骤>"` 接着在前面某个写步骤的 worktree 里改（那个步骤必须是它的依赖；在同一个 worktree 里写的两个步骤必须有先后依赖）。`"when": {"<依赖>": {"details.verdict": "needs-fix"}}` 表示只有该依赖的结果里这些字段等于给定值时才执行，否则标为 `skipped`（对后续步骤算作已完成）；结果里缺这个字段时步骤会停下，不会猜。`"expect": {"details.verdict": "pass"}` 表示 `done` 报告里没有这些值就改判为 `blocked`。worker 用 `report done '<摘要>' --detail verdict=pass` 写入这类字段。默认执行超时 1800 秒，就绪超时 90 秒（分别对应 `timeoutSeconds` / `readyTimeoutSeconds`）。

合成示例 [examples/smoke.json](examples/smoke.json) 覆盖了 Claude 做规划、Claude/Codex 并行干活、最后由 Codex 汇总这条链路，全程不改项目文件。[examples/mixed.json](examples/mixed.json) 用四种 agent 跑同一张图：Pi 规划，agy 和 Claude 并行，Codex 汇总。

### Agent

`agent` 可以是 `claude`、`codex`、`pi` 或 `agy`。每一步都是各自原生的 TUI，区别在于步骤怎么被约束、结果怎么认人：

| agent | 只读步骤 | 审批 | 谁能交结果 |
|---|---|---|---|
| `claude` | 禁用文件编辑工具；只预先放行本步骤的调度脚本 | Claude 原生审批 | 该 Claude 会话（`claude-…`） |
| `codex` | 项目不在沙箱可写目录里 | `on-request` | 完整的 Codex thread（`codex-<thread id>`） |
| `pi` | 去掉 `edit` 和 `write` 工具；**bash 仍然可用**（Pi 没有逐个工具的审批） | 无 | 该 Pi 会话（`pi-<session id>`），需要装 OCS 的 Pi 扩展（`ocs doctor --fix`） |
| `agy` | 靠指令加 agy 自己的审批 | 每条命令执行前 agy 都会询问，用 `sflow attach` 处理 | 绑定到这一步（`agy-<run>-<step>`）：OCS 里 agy 没有逐会话身份，它交的结果只靠这一步的权限凭证 |

Claude 执行大多数 shell 命令前都会询问。想让 sflow 在本机打开的 Claude 会话都带上 `--dangerously-skip-permissions`，在自己的环境变量里设置（默认关闭；跑在其他机器上的步骤看那台机器的环境变量）：

```sh
export SFLOW_CLAUDE_SKIP_PERMISSIONS=1
```

打开后这些会话执行命令不再询问，只读步骤也一样。这时“只读”只是写在指令里的要求，shell 命令照样能改文件。只在信任的工作流和仓库里用。打开时 `sflow run` 会打印一行提示。

Session Flow 把 agy 作为自己管理的交互式 TUI 启动。这和 OCS 可选的 `ocs agy start` 接收器是两回事：后者用无界面运行服务 `ocs dm agy`，两边不共享对话。Hermes 不支持作为 worker。

## 减少通信量和重复上下文

worker 通过机器可读的 OCS 事件上报"已接受"和唯一一条最终结果，这些事件不会唤醒对方。worker 之间不会来回发确认或例行进度。依赖推进由驱动器负责，调度不靠模型之间协商。

同一次运行中，只读步骤共用一个协议工作目录和同一套工具；获批的协议命令和能力凭证（capability）仍然按步骤隔离。可选的 `prefixWarmupMs`（默认 0，最大 5000）让 agent/模型相同的一组步骤先等第一个 worker 接受任务，或等到超时，再启动其余的兄弟步骤。先实测它对你的工作负载有没有帮助，再决定开不开。这样做让前缀复用成为可能，但能不能命中缓存，仍取决于原生 CLI 和模型提供方。不同模型不会被分到一组，写步骤默认各用各的 worktree。共用的 Claude worker 工作区别名有歧义，如果要给它们发消息，必须用精确的会话 ID 寻址。

新的运行会把完整结果存成不可变、按内容寻址的私有文件。OCS 消息和运行快照里只带状态、摘要和 SHA-256 引用。驱动器在接受完成之前会校验文件和哈希。依赖结果小的直接内联，大的走引用，扇入很宽时只用一份清单。评审者必须看过完整结果和产物才能下结论。`status` 只打印摘要；`result` 按需读取一份经过校验的完整报告。

`stats` 统计消息条数，以及作为任务/依赖上下文转发的字节数。这些是本地通信量的测量值，不是计费 token，也不能证明命中了缓存。运行记录现在是版本 2；版本 1 的运行仍然可读，worker 辅助程序升级后也保持内联报告的语义。旧版 CLI 遇到版本 2 记录会直接拒绝，而不是把引用形式的结果读错。

## 信任、审批与恢复

新开的原生会话可能会弹出目录信任、登录或工具审批的提示，sflow 从不自己替你选。你可以在 `sflow run` 的终端里输入选项编号回答；也可以由驱动这次运行的 agent 在对话里问你，再用 `sflow answer <run-id> <step-id> <prompt-id> <n>` 把你的选择传过去（prompt id 来自 `sflow status`）。两种方式都只在屏幕上仍是你看到的那个提示时才发送按键。`sflow attach` 照样能用。提示还在屏幕上时，就绪超时会继续等（最长到步骤超时），回答后重新计时；如果驱动器已经停了，`sflow resume` 会给仍开着的 worker 一个新的就绪窗口。worker 没按时接单时，错误信息会引用它屏幕上看到的内容（比如后端或登录错误），认不出就写"原因未知"；只有屏幕上真有提示时才会提到提示。

只读的 Claude 步骤统一在 sflow 自己的空目录 `~/.local/state/session-flow/workspaces/claude` 里启动，所以 Claude 每台机器只问一次信任，不再每次运行都问。这次信任只覆盖这个目录，里面没有项目代码；运行文件都按绝对路径传入。写入步骤在新建的 worktree 里启动，所以 Claude 或 Codex 会问这个目录（Codex 会把信任应用到仓库根目录）。每个 worker 有自己可写的 `TMPDIR`，会建临时文件的测试不用再审批；工具把缓存写到 run 之外（比如 `bun install`）时仍会问一次。标准审批保持开启；这个版本不承诺无人值守执行。对 Claude 来说，read-only 禁用文件编辑工具，但 shell 操作仍走原生的权限确认。Pi 的只读步骤不能通过 Pi 的工具编辑或写文件，但仍能执行 shell 命令。agy 每条命令执行前都会询问；给调度脚本选「本次对话内始终允许」，交结果时就不会再问一次。Codex 评审 worker 可以写协议/结果文件和 OCS 消息，被评审的仓库则不在它的沙箱可写目录里。

Ctrl-C 只停掉驱动器，worker 继续保留。记下打印出来的 run ID：

```sh
sflow resume <run-id>
sflow stop <run-id>
```

resume 会先对账 OCS 报告再继续推进。结果不确定的发送或 worker 创建绝不会自动重试。就绪超时后 worker 可能还停在那儿等人处理；处理完提示，再 resume。sflow 不会自己重跑任何步骤。

某一步失败时，先解决原因，再只重跑这一步：

```sh
sflow retry <run-id> <step-id> --note "这次改了什么"
```

前面做完的步骤保留，后面的步骤接着走。旧的那次连同日志和改动都留在磁盘上，`sflow review` 会列出来，`sflow logs` 和 `sflow result` 加 `--attempt n` 可以看。在 worktree 里写代码的步骤会新开一份目录，内容是这一步第一次开始前的样子，不含你之后在项目里新提交的代码；加 `--from last` 则把上次失败时的改动复制过来。用了 `--in-place` 的步骤直接写你的目录，sflow 不会还原它，所以必须加 `--from last`。`node_modules` 这类被忽略的文件不会带过去。

不能确定旧的那次已经结束时，sflow 会拒绝，并告诉你先看什么。`--stop-worker` 用来结束一直没有报告的会话。`--inspected "看到了什么"` 用于结果不明的步骤，而且要 sflow 查到旧会话已经不在才放行；旧的那次可能已经推送或发过请求，重跑可能会再做一次。同一步跑过三次后会停下来由你决定，`--beyond-limit` 每次多放行一次。跑在其他机器上的 agent 步骤暂时不能单独重跑，请新开一次运行。

有步骤重跑过的运行，只有 sflow 0.10.0 及以上能读；旧版会报 `invalid run record`，不会改动它。

只有明确的 `done` 报告才会推进依赖。报告只是 agent 的自述，所以要去看实际的 diff 和检查结果。后续轮次不再需要的已完成会话会被归档并关闭；`logs` 读取保留下来的归档。worktree 留在磁盘上供你检查、手动提交/合并，运行器不会自动提交或合并。

运行记录存放在 `~/.local/state/session-flow/runs/<id>`（可用 `SFLOW_HOME` 覆盖）；每次运行的 OCS 消息走一个 `sflow-<id>` 频道。这些记录可能含有私密的任务文本，别把它们提交进 git。所有 worker 都跑在你的同一个系统账号下；协议防不住同一用户下的恶意进程。

## 等人做的步骤和审批

流程可以停下来等人。这两种步骤不开 agent，不占并发名额，也不会超时。

```json
{ "id": "rotate-key", "agent": "person", "owner": "示例同事", "cwd": ".", "prompt": "更换测试环境的密钥，生效后说一声。" },
{ "id": "approve", "agent": "approval", "cwd": ".", "dependsOn": ["implement"], "prompt": "把这次改动发布给客户吗？" }
```

**审批**会自己打开一个标签（在 Rex 或 tmux 里）。页面上有要批的问题、前面的结果、改动的文件和接下来要执行的内容。批准就输入页面上的 4 位数字再按回车，拒绝就输入 `n`，后面可以写原因，输入 `d` 看完整改动。你在终端里启动的流程，也会直接在那个终端里问。页面开着时内容变了，会自己刷新、换一个新数字并提示，没按回车的输入会清掉。没有标签时用 `sflow view <run-id> <step-id>` 打开。批准只对当时看到的内容有效，下一步开始前文件变了会重新问你。拒绝后，后面的步骤不会执行，`sflow retry <run-id> <step-id> --note "…"` 可以再问一次。一次批准只管执行一次：批准后的步骤已经开始执行、失败了再重跑，会重新问你，并写明上次为什么失败。还没开始就失败的不用再批。

审批只能在终端里给，在 worker 或 agent 的命令行里会被拒绝。这能挡住误操作和顺手越权，**挡不住存心绕过**：agent 和你用的是同一个系统账号，可以自己开终端打字，也可以直接改运行记录。撤不回的操作，要靠 agent 手里没有的东西来拦，比如发布平台自己的审批。

**等人做的步骤**，对方答复后登记：`sflow mark <run-id> <step-id> done|failed --summary "…"`。由 agent 代为登记时必须加 `--source "在哪看到的"`，记录里会写明是代登记的。

只有流程文件里写了审批才会有，预设和模板都不带。含这两种步骤的运行要 sflow 0.11.0 及以上才能读。

## 把步骤交给已经开着的会话

```json
{ "id": "check-logs", "agent": "claude", "session": "claude-1a2b3c4d", "cwd": "/它/工作的/目录", "prompt": "查清楚报错是几点开始的，回报时间。" }
```

`session` 写本机上一个正在运行的 Claude、Codex 或 Pi 会话的 OCS id（用 `ocs who` 查），`agent` 写它是哪一种。轮到这一步时，sflow 先确认会话还在、工作目录就是 `cwd` 或在它下面，再把任务发过去一次，等它回报。会话不在或目录对不上，就停在这一步，不会另开一个顶替。

- 会话还用它自己的目录、模型和权限。sflow 不限制它，不给它建 worktree，不替它答提示，也不会关掉它。`sflow stop` 也不会打断它手上的事。
- 它不占 `concurrency` 的名额，同一个流程一次只给它一步。
- 它在忙的话，可以先做完手上的事。这类步骤的 `timeoutSeconds` 默认是 14400（4 小时），等它接单算一次，接单后重新算一次。
- 消息没能叫醒它，或者不知道送没送到，都不会重发。这一步会停下；它后来还是回报了，流程就接着走。
- 失败的步骤可以用 `sflow retry` 再交给同一个会话。
- 排在审批后面的步骤，你批准之前不会发出去。审批页会写明由哪个会话来做，但前面由这类会话改过的文件，审批页不列出，也不盯着变化。

想看它在做什么，用 `ocs peek <id>`。含这种步骤的运行，只有 sflow 0.13.0 及以上能读；旧版会报 `invalid run record`，不会改动它。

## 流程跑到一半，加步骤或去掉步骤

```sh
sflow add <run-id> more.json                      # 文件是 {"steps": [ … ]}，写法和流程文件一样
sflow drop <run-id> docs announce --reason "这周不做了"
sflow first <run-id> hotfix                      # 下一个空位先给它
```

已有步骤的内容、依赖和结果都不会变。新步骤可以依赖任何已有步骤，做没做完都行，也可以依赖同一份文件里的其他新步骤。要在前面某个写步骤的目录里工作，就得排在所有已经用到这个目录的步骤后面。

`drop` 只能去掉从没开始过的步骤。有别的步骤依赖它，就在同一条命令里一起写上。去掉的步骤名在这次运行里不能再用。

`first` 只改等着的步骤谁先拿到空位，按你写的顺序来。它还在等的前置步骤会一起提前。正在跑的步骤不会被打断，依赖和审批照旧，已经在问的审批也不会重新问。要改一个步骤的依赖，就去掉它，换个名字再加。

一次改动要么全部生效，要么完全不生效。正在推进流程的进程下一次检查时会取走改动，命令会等到有结果才返回。一分钟内没被取走，命令就撤回请求，什么都不改。没有进程在推进时，改动会直接记下来，再用 `sflow resume <run-id>` 接着跑。worker 不能用这几条命令。

流程里有审批时：

- 审批还没给，排在它后面的新步骤会出现在审批页上。如果已经在问你了，会按新内容重新问。
- 审批已经给过，排在它后面的新步骤前面要再加一个审批，可以写在同一份文件里。
- 新步骤要执行命令或改文件，前面又没有审批，照样会跑。`add` 的输出、`status`、`board` 和还没批的审批页都会标明「没有经过审批」。如果命令和某个等审批的步骤完全一样，会被拒绝。

撤不回的操作一定要排在审批后面。sflow 看不出一个步骤要不要紧。

改过步骤的运行要 sflow 0.12.0 及以上才能读。写了 `"host": "any"` 的步骤，也可能用到后加步骤带进来的机器。

## 其他机器

步骤可以跑在你能 ssh 上的其他电脑上。前提：那台机器装了 sflow，并且从发起 run 的这台机器能非交互 ssh 过去（`ssh -o BatchMode=yes <目标> true` 要能成功）。网络怎么通（局域网、VPN、Tailscale、`~/.ssh/config` 里的跳板）由你决定。

```sh
sflow hosts add box --ssh leo@192.168.0.190 --site office
sflow hosts add mini --ssh macmini --site home --slots 1
sflow hosts install box               # 在那台机器上跑发布版安装脚本（--from <二进制> 直接拷过去）
sflow hosts check                     # sflow 版本、工具、负载、剩余磁盘、正在用的槽位
```

然后给步骤加 `"host": "box"`、一组主机名，或 `"any"`。构建和测试用 command 步骤：sflow 自己执行 argv，记录退出码、日志和产物，不经过 agent。

```json
{ "id": "test", "agent": "command", "host": "any", "cwd": ".", "dependsOn": ["implement"],
  "workspace": "implement", "command": ["bun", "test"], "artifacts": ["coverage/summary.txt"] }
```

- `cwd` 是本机路径，必须在一个至少有一次提交的 Git 仓库里；远端不需要有这个路径。`cwd` 是普通目录的 host 步骤或 command 步骤，`validate`、`doctor` 和 `run` 都会直接报错；command 显式设 `input: "none"` 时除外。
- 不依赖代码的环境检查可以用 `{ "id": "env", "agent": "command", "input": "none", "cwd": ".", "host": "box", "command": ["uname", "-a"] }`。`cwd` 仍是本机已有目录，用来归类 run；实际在执行机器的新空目录里运行，结束后清理。不写 `host` 就在本机运行。此模式不复制文件、不支持 `workspace` 和 `artifacts`；结果记录 `input: "none"`，commit/tree/HEAD 为 `null`，另附 argv 摘要、执行机器、退出码和日志证据。空目录不是权限沙箱。这类 run 使用记录版本 5。远程协议保持 3：旧主机仍能执行原有 Git 快照任务；新能力会在派发前检查，缺失时提示升级。
- `doctor workflow.json` 在本机或目标主机查找命令文件，不执行命令，也不要求安装或登录“command CLI”。依赖 workspace 的命令和远端快照里的相对路径命令会明确标为等待对应目录生成后检查。
- 远端拿到的是文件的冻结副本：已跟踪和未跟踪、未被忽略的文件，包括未提交的修改。被忽略的文件不发送；不支持 submodule 和 Git LFS。你仓库的 HEAD、index 和对象库都不会被写入，也不会推到 `origin`。
- 只有每核负载低于 `--max-load`（默认 0.8）、剩余磁盘高于 `--min-free-gb`（默认 5）时才会用这台机器。`--slots`（默认 2）限制那台机器上同时跑几个步骤，所有往这台机器派任务的人共用。
- 带 host 的步骤不会退回本机跑。任务开始后主机失联，步骤记为 `uncertain`，不会重跑，也不会换机器。
- 主机都忙或者槽位满时，步骤会等（`waiting for a host: …`），run 继续跑、过一会儿再试；从第一次被拒算起超过该步骤的 `timeoutSeconds`（默认 1800 秒）还没排上，才标成 blocked 并写明原因。
- agent 步骤也可以带 host。原生会话跑在那台机器上（那边要装好并登录对应的 CLI，还要有 tmux 和 ocs）；`status`、`logs`、`answer`、`attach` 用法不变。写入步骤的改动会以未提交修改的形式回到本机的 worktree，和本地写入步骤一样。`inPlace` 步骤只能在本机；`workspace` 和 `reuseSession` 链必须在同一台机器上。
- run 启动时会把用到的主机配置复制进 run，之后改 `hosts.json` 不影响正在跑或 resume 的 run。
- workflow 的 `concurrency` 同时限制 agent 会话和运行中的 command 步骤，两者合计不超过它。
- 远端写入步骤在每个项目、每个槽位固定的目录里工作，codex 或 claude 每个槽位只问一次信任（默认 2 个槽位），不再每次 run 都问。每个新步骤会把目录重置到 HEAD；之前 run 留下的改动先存成旁边的 `.leftover-….patch`。
- 一行加测试关卡：`sflow init implement-review-fix --task "…" --write --test "bun test" --host implement=box --host review=mini --host test=mini` 会在实现后和每轮修复后跑测试，每轮审查都会读测试结果。测试失败会作为结果交给审查（`allowFailure`），由审查要求修复。
- 模板里也能写 `host` 和 command 步骤；`sflow start --host <步骤>=<主机>[,<主机>…]` 可以为这一次 run 改某个步骤的主机。
- `sflow hosts gc [--days 7]` 清理主机上已结束的 command 任务。

统一升级先看计划：`sflow upgrade --hosts --check`，再执行 `sflow upgrade --hosts`。本机安装核验成功后，由新版本把配置的主机升级到同一个确切版本，不会各自取 latest。只对齐指定主机用 `sflow hosts upgrade box mini --check` / `sflow hosts upgrade box mini`，目标是当前 driver 的版本。本机只看还活着的东西：驱动进程、agent 会话、命令任务还在，或者连不上远程机器、查不清时，才会拦住升级，旧的 blocked / cancelled 记录不拦。远程主机上，未结束的 run、团队会话和已占用槽位仍会阻止替换；更新器不会停止 worker。部分失败会逐台列出并返回非零，先检查再明确重试；升级期间不要同时派发新任务。安装会校验 SHA-256 并原子替换二进制。旧版本没有这些参数时，先执行一次 `sflow upgrade` 获取新命令。


GUI 操作、截图、用你钥匙串签名，以及任何用到本机屏幕或浏览器 profile 的事，都不能给 host。host 步骤也碰不到远端的桌面：它是 SSH 上的终端会话，没有那台机器的录屏和 GUI 权限。

## 团队：可以对话的角色会话

工作流把步骤提前定死，团队不是这样：先起几个带角色的会话，再用消息给它们派活，你也可以随时进到任何一个会话里插手。lead 就是你，或者任意一个 agent 会话（比如你正在用的 Claude Code 会话）。

```sh
sflow team spawn reviewer --agent codex --instructions "审查改动里的竞态和缺失的测试。"
sflow team spawn tester --agent claude --write --instructions-file roles/tester.md
sflow team ls                          # 成员、状态，以及怎么联系每一个
sflow team send reviewer "看一下 src/parser.ts 的改动"
sflow team logs reviewer               # 或者 sflow team attach reviewer
sflow team stop --all; sflow team gc --apply
```

- `spawn` 会等到成员自己报告就绪，然后打印它的 OCS id。就绪只认这份报告，它用只有成员自己的 wrapper 才有的令牌签名。成员屏幕上出现信任或登录提问时，spawn 会把问题打印出来，告诉你用 `team attach` 去回答；不会替你回答，也不会重启成员。
- `team send` 把消息粘贴进成员的会话，末尾带一行 `Reply: ocs dm <你> "…"`，成员就回复给发消息的人（从普通终端发时没有发送方 id，成员在自己的会话里回答）。所有 agent 都能用。Claude 和 Pi 成员也能直接用 `ocs dm <OCS id>` 找到；Codex CLI 会话**不会**被 `ocs dm` 唤醒，所以 Codex 用 `team send`。
- 成员默认只读；加 `--write` 后直接在 `cwd` 里改文件（必须是 Git 仓库；没有 worktree，改动保持未提交）。团队名默认是 `default`，多个团队用 `--team <名字>` 区分。
- 没有完成保证：做没做完由 lead 判断。会话在没执行 `team stop` 的情况下没了，成员显示为 `uncertain`，不会被重启。没有自动过期；`team gc` 列出已关闭的成员，加 `--apply` 才删除。
- 团队只在本机运行（暂不支持 `host`），agent 可选 claude、codex、pi。成员不计入任何 run 的 `concurrency`。长期会话会占内存，用完的及时停掉。

## 开发

```sh
bun test
bun run check
bun run build
```

[DESIGN.md](DESIGN.md) 介绍了职责归属、失败语义、协议和 MVP 的限制。运行时适配器可以替换；本版本实现了 tmux 以及 Claude、Codex、Pi 和 agy 的 TUI。

## 原地修改和保留会话

下面的命令直接修改指定项目，并让修复轮次复用实现者的原生会话：

```sh
sflow init implement-review-fix --task "修复问题" --cwd /path/to/project \
  --write --in-place --reuse-sessions --rounds 2
```

`--in-place` 必须和 `--write` 一起使用；计划会打印实际要改的目录。
目录必须是 Git 工作区根目录。生成的写步骤用 `inPlace: true` 替代
`worktree: true`，后续 `workspace` 修复步骤继承这个目录。工作流里看这个
目录的审查步骤和写步骤必须有先后依赖。也可以用
`sflow start --template dev --write --in-place --task "…"`。
模板即使已写了 `inPlace`，每次 start 仍要带两个开关；已保存的 JSON
工作流里的 `inPlace` 则是 run 的明确写入授权。

运行器不会 reset、stash 或 clean 用户目录。`sflow review` 比较步骤前后
的私有快照，给出新增改动和 patch 路径，不把用户原先的暂存、未暂存或
未跟踪改动算进去。worker 的任务也带 `workspaceObservation`，审查者可以
看同一份基线。HEAD/index 改变、只读审查期间文件变化、步骤之间的外部
改动都会阻止继续。快照不含忽略文件，不支持子模块。写步骤执行期间的
外部改动无法与 worker 改动区分，摘要会明确提示这个限制。

`--reuse-sessions` 在这个 init 预设中保留实现者的 TUI，供后续修复使用。
手写工作流和模板用 `reuseSession: "<祖先步骤>"`。祖先必须明确报告 done，
agent、model、policy 和实际工作目录必须相同，各轮必须有先后依赖。
支持 Claude、Codex 和 Pi；agy 没有原生会话身份，暂不支持复用。
每轮仍有独立 token 和结果。投递结果不确定时，即使 TUI 还在也不会重发。
保留的会话占并发名额；实现者等另一个审查者时，concurrency 至少设为 2。
status 分别记录步骤状态和会话的 active/retained/closed 生命周期。
取消或最终完成会关闭本次运行的会话，保留产物。

用 `sflow answer --all <prompt-id> <n>` 预览本机重复提示。逐项看清目录、问题和选项后，在自己的终端执行输出的确认命令。内容变化时需要重新预览。不会自动回答未来出现的问题。macOS 上 Codex 启动超时时如提示钥匙串，请先检查系统窗口再恢复。

## Codex 启动时等待系统授权

在 macOS 上，本机新启动的 Codex 步骤如果停在空白的 `›` 输入框，同时当前用户的 SecurityAgent 正在运行，进度、看板和步骤视图会提醒你检查钥匙串。系统弹窗也可能属于其他应用，请先确认来源。流程不会代答或重发任务。提示消失后重新计算接单时间，步骤总时限始终有效。

如果步骤不需要某些 MCP 服务，可以在本机按名称停用，例如 `SFLOW_CODEX_DISABLE_MCP=docs,tracker sflow run plan.json`。名称可包含英文字母、数字、短横线和下划线。只影响此次进程新启动的 Codex，不修改配置文件或已有会话，也不会把变量转发给 SSH 主机。

用相同环境变量执行 `sflow doctor --launch codex` 可以单独检查启动。它在临时目录发出一次只读模型请求，最多等待 60 秒，可能产生费用并启动其余 MCP 服务。普通 doctor 不发模型请求。
