---
name: harness-check-loop
description: 在已接入 harness-kit 的仓库里实现需求 / 修 bug 时的「实现 → deliver 验收」闭环。一条 deliver 跑影响面检查 + verify + stamp。
---

# harness-check-loop

目标：**证明这次改动真的交付了**，不是只写完代码。

## 怎么调用 CLI

`harness-kit` 只经 npx 分发，PATH 上通常没有（直接跑会 exit 127）。已接入仓库一律用 `.agents/harness.lock.json` 钉住的版本，与生成的 `AGENTS.md` 里 “Harness CLI” 那一行一致：

```bash
npx -y @erzhe/harness-kit@<lock 里的 version> <cmd>   # 仓库没有 lock 时用 @latest
```

下文的 `harness-kit <cmd>` 都指这条调用；不要为此全局安装。

## 一条命令

```bash
harness-kit deliver --repo .
```

内部固定：解析改动范围 → `run-checks`（影响面 / gates）→ `verify` → 稳定指纹 → **stamp**。

| deliver status | 含义 |
|---|---|
| `accepted` | 可向用户宣布完成 |
| `needs-work` | 按输出修，再跑 deliver |
| `no-change` | 工作区无待验改动（干净） |
| `not-adopted` | 退出码 3：该目录没有 `.agents/manifest.yaml`，harness-kit 不能验收；**不要重跑**，按仓库自身规范验收（NEXT ACTIONS 若列出改动落在的嵌套 target，就对那些 target 逐个 deliver） |

**没有 `accepted`（或干净 `no-change`）就不要说做完了。**

`accepted` 同时打印 `context freshness: ... already stale on task base`（JSON `inheritedContext`）时：这些知识过期在任务 base 上就已存在、本任务没碰它们的输入，所以不阻塞本任务。MAINTENANCE 段给出精确的 `record-context-review` 命令（文档在 base 上就已被删掉的，给的是恢复文档或去掉登记），留给维护者或专门的 Harness 维护任务，不要把刷新塞进业务 diff。本任务改了绑定源或知识文档，让原来的复核过期（`content-changed` / `sources-changed`）时：这只是提示，`deliver` 照常 `accepted`，输出里有一行 `context review: N stale item(s) — advisory ...`（JSON `staleContext`），RECOMMENDED 段给出一条 `record-context-review --path ... --module ...` 命令，列出全部待复核项。它是 recommended：手头的改动确实改变了这些文档或模块卡描述的事实时，对照改动重读、需要时原地修正，再运行它；没有重读就不要运行，留着提示比记一条没做过的复核好。

仍然会让 `deliver` 停在 `needs-work` 的是“复核不成立”的几类：声明了 `authority` 却从没复核过、绑定的源文件不存在、已复核的知识文档本身被删掉了、复核之后改了 `authority`、已复核的 knowledge 被去掉 `binds` / `authority`。文档被删掉时不要去记录复核（记不了）：恢复文档，或者从 manifest 里去掉这条登记再 `sync`。这时 NEXT ACTIONS 给出 required 的动作（记录复核、恢复文档或去掉登记，或先修 manifest 里的声明），照做再重跑。

## 改动范围怎么定

1. `harness-kit task-start` 或 `--base <sha>` → 任务范围（含之后 commit）。task 记录会跨会话保留：deliver 打印它的来源，记录太旧或 base 不在当前分支上时会警告，开始新任务前先 `task-start`
2. SessionStart（若装了 Hook）会自动记录任务 base
3. 都没有 → **降级为当前工作区 git diff（相对 HEAD）**，对这些文件跑测

不要默认拿 origin/main 乱算范围。

## 闭环步骤

1. （推荐）`harness-kit task-start --repo .`
2. 按 routing / modules 实现；生产代码同步补测试 / gate acceptance
3. `harness-kit deliver --repo .`
4. `needs-work` → 修失败与 blocking gap → 再 deliver。两种情况重跑没用，照 NEXT 做：改了登记的对外接口（契约漂移）时，NEXT 给出 `accept-contract --repo . --id <id>`，确认是有意变更就执行它，不是就恢复接口；`no-behavior-check` 表示没有任何检查能判定这次改的代码，按 suggestion 在 manifest 声明仓库真实的测试命令（`capabilities.test`），不要为此造测试。`accepted` 但带一行 WARN `[no-behavior-check]` 时（只改了纯文本或配置，仓库又没有测试命令），向用户说明这次只做了空白检查、没有跑过测试
5. `harness-kit evidence --repo .` 看 stamp；`stale` 则回到 3

## 与 Hook 的关系

- **Stop Hook 默认 thin**：这次对话改了工作区、又没有匹配 stamp 才 block，并提示跑 `deliver`（不要求新开会话）；工作区和会话开始时一样的对话不拦也不提示，同一份改动一个会话只拦一次；`deliver` accepted 之后只是 `git add` / `git commit`、内容没变，不用重跑。每次 Stop 都记进该会话的 lifecycle 证据；放行时绑定它接受的 deliver 戳，所以 `evidence --json` 的 `hookActive` / `lifecycle` 能证明门禁真的执行过
- `HARNESS_KIT_STOP_MODE=execute` 时 Stop 内直接重跑验收（兼容旧行为）
- **没装 Hook 也能闭环**：靠 AGENTS 协议 + deliver。合码前的门禁是 MR / PR 上的 `harness-kit ci`：它在 CI 里按同样的规则重新判一遍，不读本地戳和 waiver，所以本地靠 waiver 放过的缺口在 CI 里仍会失败
- 不要把 `hookActive` 当成交付成功标准：交付看 deliver 的 `accepted`，`hookActive` 只说明 Hook 门禁在这个会话里生效过。`evidence` 顶层的 `agent` 写谁跑了最近一次 deliver：在 Agent 自己的 shell 里跑的是该 Agent（`record.kind: agent-deliver`，`record.hostSessionId` 是那次对话），人工或 CI 跑的是 `manual`；`createdAt` 是这份证据的写入时间，顶层 `session` 是每个 worktree 共用的 deliver 记录 token。Hook 是否生效看 `hookActive` 和 `hookActiveSource`
- Stop 拦截文案里的 `deliver --repo <绝对路径>` 指向被门禁的 target，照抄即可；不要改成 `--repo .`，在嵌套 target 目录里那会验收错 target
- 被拦截后先 deliver。确实交付不了（工具受限、CLI 拿不到）时，改动没变的情况下再结束一次会被放行，记为 `loop-exit`；这**不是**交付成功，回复里要写明“改动未验证”及原因。之后同一份改动不会再拦，也不再提示，所以这句话只有这一次机会说

## 红线

- ❌ 没跑 `deliver` 就说做完了
- ❌ 为消 gap 造假测试或无意义 waiver
- ❌ 用 profile 绕过 validation gate
- ❌ 因「没 SessionStart」去开新会话——那是旧 bug，已修

## 细节命令（通常不必手动拼）

- `plan-checks` — 只算不跑
- `run-checks` — 底层检查（deliver 会调）
- `verify` — 不变量 / 漂移（deliver 会调）
