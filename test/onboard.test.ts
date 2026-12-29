import "./git-sandbox";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkLoopCmd } from "../src/commands/check-loop";
import { onboardCmd } from "../src/commands/onboard";

function captureStdout(run: () => number): { code: number; out: string } {
  const orig = process.stdout.write;
  const chunks: string[] = [];
  process.stdout.write = ((s: string | Uint8Array): boolean => {
    chunks.push(typeof s === "string" ? s : Buffer.from(s).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  let code: number;
  try {
    code = run();
  } finally {
    process.stdout.write = orig;
  }
  return { code, out: chunks.join("") };
}

test("onboard prints the skill body with a meta header and exits 0", () => {
  const { code, out } = captureStdout(onboardCmd);
  assert.equal(code, 0);
  // meta header (our instructions to the agent)
  assert.match(out, /onboarding the CURRENT repository/);
  // H13: the entry may be @latest, but every later command pins the version that printed the skill.
  const version = (JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version: string })
    .version;
  assert.ok(out.includes(`\`npx -y @erzhe/harness-kit@${version} <cmd>\` — the exact version printing this skill`), out.slice(0, 600));
  assert.match(out, /If the repository\nalready has that lock, use the version it pins instead/);
  assert.doesNotMatch(out, /永远最新|always the latest/);
  // skill body (proves the file was found and appended)
  assert.match(out, /erzhe-harness-init/);
  assert.match(out, /\.agents\/manifest\.yaml/);
});

test("onboard preserves and classifies all legacy repository guidance", () => {
  const { out } = captureStdout(onboardCmd);
  assert.match(out, /每一份现存的 `AGENTS\.md`、`CLAUDE\.md`/);
  assert.match(out, /递归追踪.*显式引用的每一份仓内文档/);
  assert.match(out, /不以 .*文件夹名做白名单/);
  assert.match(out, /不得移动、重命名或复制既有业务文档/);
  assert.match(out, /`root: agents \| repo`/);
  assert.match(out, /`authority: derived \| policy \| review`/);
  assert.match(out, /明确过时的 `derived`.*代码、测试和本地配置证据.*原文件原地更新/);
  assert.match(out, /`policy` 文档约束代码/);
  assert.match(out, /语义歧义时，升级给用户决定/);
});

test("onboard requires lossless snapshots, a preservation ledger, and blind re-audit", () => {
  const { out } = captureStdout(onboardCmd);
  assert.match(out, /legacy entry 的 byte-preserving 快照/);
  assert.match(out, /逐规则 preservation ledger/);
  assert.match(out, /全新、独立的 agent\/context 做 blind audit/);
  assert.match(out, /不给 preservation ledger、迁移结论或预期答案/);
  assert.match(out, /发现明确缺口时.*自动修/);
  assert.match(out, /清晰缺口的修复和复审不找用户代劳/);
  assert.match(out, /语义歧义时才升级给用户/);
  assert.match(out, /普通 .*sync.*拒绝.*未接管/);
  assert.match(out, /prepare-adoption --repo \. --out <external-empty-candidate-dir>/);
  assert.match(out, /bundle.*不会写真实入口/);
  assert.match(out, /record-adoption-audit --repo \. --candidate <candidate-dir> --verdict pass/);
  assert.match(out, /sync --repo \. --adopt-existing --candidate <candidate-dir> --audit <external-receipt>/);
  assert.match(out, /assurance=declared.*independence=unverified/);
  assert.match(out, /不冒充 Agent 身份或语义判断质量/);
  assert.match(out, /没有精确 pass receipt 的裸 `--adopt-existing` 必须失败/);
});

test("onboard requires executable impact coverage without invented globs", () => {
  const { out } = captureStdout(onboardCmd);
  assert.match(
    out,
    /`modules\[\]\.owns`.*`modules\[\]\.tests`.*`modules\[\]\.checks`.*`validation\.required_coverage`/,
  );
  assert.match(out, /正向 glob 写入前都要对仓库文件清单实际求值并确认命中/);
  assert.match(out, /不得套用惯例路径、发明 glob/);
  assert.match(out, /亲自验证可运行的 capability 动词/);
  assert.match(out, /用户可观察.*验证面审计/);
  assert.match(out, /`validation\.gates`.*`modules\[\]\.gates`/);
  assert.match(out, /spec: ai-harness\/v1.*旧 CLI fail closed/);
  assert.match(out, /已有.*E2E.*不能只放在.*routing\.verify.*profile/);
  assert.match(out, /unit test.*不能满足.*acceptance/i);
  assert.match(out, /没有真实.*E2E.*不得发明/);
  assert.match(out, /invariants\[\]\.manual: true.*playbook\/pitfall/);
});

test("onboard separates analysis from sync and installs only required Agent hooks", () => {
  const { out } = captureStdout(onboardCmd);
  assert.match(out, /Agent 在分析之后/);
  assert.match(out, /record-context-review --repo \. --path <knowledge\.path> --reason/);
  assert.match(out, /record-context-review --repo \. --module <module\.name> --reason/);
  assert.match(out, /绝不能替代分析/);
  assert.match(out, /`sync`.*只根据 manifest 重生成确定性文件/);
  assert.match(out, /git rev-parse --absolute-git-dir/);
  assert.match(out, /git rev-parse --path-format=absolute --git-common-dir/);
  assert.match(out, /不能只看.*\.git.*文件.*submodule/);
  assert.match(out, /当前真正使用的客户端.*--agents/);
  assert.match(out, /harness-kit install-hooks --repo \. --stop --agents codex --allow-user-dispatcher/);
  assert.match(out, /未登记的仓库.*不执行/);
  assert.match(out, /Orca.*CODEX_HOME.*生成态运行时.*~\/\.codex/);
  assert.match(out, /不得直接补丁.*运行时.*Orca 管理脚本.*trust hash/);
  assert.match(out, /全新的 Orca Agent 会话.*evidence/);
  assert.match(out, /不让用户选择.*实现方式/);
  assert.match(out, /全新的 Agent 会话/);
  // H14: default thin mode can prove the gate; the criterion matches the evidence fields.
  assert.match(out, /`lifecycle` 记录了这个新会话的 SessionStart（`sessionStartedAt`）和最近一次 Stop（`lifecycle\.stop`）/);
  assert.match(out, /`hookActive: true`：这次 Stop 依据的门禁证据有效/);
  assert.match(out, /不需要为此切换到 execute 模式/);
  assert.match(out, /`reason: clean`）只证明 hook 被调用/);
  assert.match(out, /原生 Git hooks.*可选且仅限确认安全/);
  assert.match(out, /`required \| agent`.*立即完成/);
  assert.match(out, /`required \| human`.*明确授权/);
  assert.match(out, /首次接入.*`recommended`.*逐项判断并尽量完成/);
  assert.match(out, /install-lifecycle-hooks.*repair-lifecycle-hooks.*prove-lifecycle-hooks/);
  assert.match(out, /不要把总 GAP 数量单独抛给用户判断/);

  const installHookCommands = out
    .split("\n")
    .filter((line) => /^harness-kit install-hooks\b/.test(line));
  assert.deepEqual(installHookCommands, [
    "harness-kit install-hooks --repo . --stop --agents codex --allow-user-dispatcher",
  ]);
  const unconditionalCiInstructions = out
    .split("\n")
    .filter((line) => /\bCI\b/.test(line) && !/(?:不要|不得|禁止)/.test(line));
  assert.deepEqual(unconditionalCiInstructions, []);
});

test("check-loop prints deliver as the primary finish gate", () => {
  const { code, out } = captureStdout(checkLoopCmd);
  assert.equal(code, 0);
  assert.match(out, /harness-kit deliver/);
  assert.match(out, /accepted/);
  // A bare harness-kit is usually not on PATH: the skill points at the lock-pinned npx form.
  assert.match(out, /npx -y @erzhe\/harness-kit@<version from \.agents\/harness\.lock\.json> <cmd>/);
  assert.match(out, /npx -y @erzhe\/harness-kit@<lock 里的 version> <cmd>/);
  assert.match(out, /`not-adopted`.*退出码 3.*不要重跑/);
  assert.match(out, /inheritedContext/);
  assert.match(out, /harness-kit task-start/);
  assert.doesNotMatch(out, /task start/);
  assert.match(out, /harness-kit evidence/);
  assert.match(out, /工作区 git diff|worktree/i);
  assert.match(out, /不要求新开会话|不要.*新会话|must not demand a new session/);
  assert.match(out, /validation gate/i);
});

test("onboard audits migrated rules where they landed and settles writing-principle conflicts", () => {
  const { out } = captureStdout(onboardCmd);
  // H15: the bundle carries landing evidence; auditors need no unbound side copies.
  assert.match(out, /落点证据\*\*（`landing\/`/);
  assert.match(out, /不要另附 bundle 之外的“落点副本”/);
  assert.match(out, /逐条在 `generated\/` 或 `landing\/` 里找到落点/);
  assert.match(out, /落点 inventory\/bytes\/mode/);
  // H17: how to judge, record, and escalate conflicts with legacy writing principles.
  assert.match(out, /### 旧入口的写作原则与门禁配置冲突时/);
  assert.match(out, /只有在 `must_know`、`pitfalls`、knowledge 或生成入口里\*\*用文字复述\*\*/);
  assert.match(out, /在 ledger 里记为“改写”\*\*：写清原意.*防漂移机制/);
  assert.match(out, /告诉审计者同一判定标准/);
  assert.match(out, /何时上报负责人\*\*：.*A 接受门禁配置.*B 缩小或去掉该声明/);
});

test("onboard covers unresolved mentions, no-legacy adoption, hot-loaded hooks, and declaration accuracy", () => {
  const { out } = captureStdout(onboardCmd);
  // H18: bare-path mentions that resolve nowhere go to the auditor instead of blocking adoption.
  assert.match(out, /链接和 `@path` 解析不到会 fail closed/);
  assert.match(out, /`candidate\.json` 的 `unresolved` 列出找不到仓内文件的纯路径提及/);
  assert.match(out, /逐条判定 `unresolved`/);
  // H21 / H37: plain sync never writes the first entry; existing repositories never skip the audit.
  assert.match(out, /普通 `harness-kit sync --repo \.` \*\*不会创建首个 `AGENTS\.md`\*\*/);
  assert.match(out, /接入已有仓库\*\*绝不用 `sync --create-entry`\*\*/);
  // H19: the session gate is installed last and delivered immediately.
  assert.match(out, /会话门禁是接入的\*\*最后一个改动\*\*/);
  assert.match(out, /绝不在等待异步盲审时安装/);
  assert.match(out, /热加载进当前会话/);
  // H25 / H27 / H28 / H29 / H32 / H33.
  assert.match(out, /`scope_out` 会渲染成 “Out of scope \(do NOT modify here\)”，只放本仓\*\*不得修改\*\*的东西/);
  assert.match(out, /`breaking_needs` 只在仓库真的给接口发版本号时填写/);
  assert.match(out, /`forbid_pattern` 是不带 flag 的 JS 正则，逐行匹配/);
  assert.match(out, /\*\*文字说明必须与实际覆盖面一致\*\*/);
  assert.match(out, /可选的模块 upstream\/downstream 依赖图没有机器校验/);
  assert.match(out, /`\.agents\/\.harness-state\.json`，必须和其他接入文件一起提交/);
  // H23: incremental-only rules use the injected task diff.
  assert.match(out, /`HARNESS_KIT_BASE`.*`HARNESS_KIT_CHANGED_FILES`/);
});

test("onboard covers the 0.8.0 rollout fixes", () => {
  const { out } = captureStdout(onboardCmd);
  // Other clients' rules are inventoried and bundled.
  assert.match(out, /`\.cursor\/rules\/\*\*`（含 `alwaysApply` 的 `\.mdc`）/);
  // Landing steps happen before prepare, and the auditor starts from INDEX.md.
  assert.match(out, /在这一步就运行 `harness-kit accept-contract --repo \.`/);
  assert.match(out, /从 `INDEX\.md` 读起/);
  assert.match(out, /JSON `preconditions`/);
  // Gate behavior without a deliverable session, and the post-upgrade hook refresh.
  assert.match(out, /同一份改动只拦一次，下一次放行并记为 lifecycle `loop-exit`，之后不再提示。/);
  assert.match(out, /工作区和会话开始时一样的对话不拦也不提示/);
  assert.match(out, /这些放行都\*\*不是\*\*交付证据/);
  // 0.8.1 superseded the post-upgrade install-hooks step; only the linked-worktree Codex dispatcher still needs it.
  assert.match(out, /按输出的 `install-hooks \.\.\. --allow-user-dispatcher` 命令另跑/);
  // No-legacy inventory and narrow binds.
  assert.match(out, /`git log --all` 之外，再用 `git ls-remote` 对照远端分支/);
  assert.match(out, /\*\*只绑定文档真正描述的那几个文件\*\*/);
  assert.match(out, /`identity\.upstream` \/ `downstream` 会原样渲染成根 AGENTS\.md 的 “Dependencies” 一节/);
});

test("onboard covers the 0.8.1 upgrade-round fixes", () => {
  const { out } = captureStdout(onboardCmd);
  assert.match(out, /汉字和假名每个算半个词/);
  assert.match(out, /\*\*免检，不挑选检查\*\*/);
  assert.match(out, /退出码 2 表示“有可用升级”，不是失败/);
  assert.match(out, /原位刷新已安装的项目级 hooks，保留第三方条目，不需要再跑 `install-hooks`/);
  assert.match(out, /在\*\*同一会话\*\*里 deliver 并结束一轮即可/);
  assert.match(out, /doctor 会按“文件:行”列出/);
  assert.match(out, /`sync`（或下一次 `upgrade`）会自动删掉它们在 `\.agents\/\.harness-state\.json` 里的复核记录/);
});

test("onboard and check-loop cover the 0.8.2 fixes", () => {
  const { out } = captureStdout(onboardCmd);
  // A runner that dies after reading the hook input no longer loops, and the let-through says so.
  assert.match(out, /runner 文件缺失或异常退出时，客户端配置里的外层兜底同样每轮只拦一次，放行时提示未验证/);
  const loop = captureStdout(checkLoopCmd).out;
  // evidence's top-level agent names who delivered; the session token is the shared worktree record.
  assert.match(loop, /`evidence` 顶层的 `agent` 写谁跑了最近一次 deliver/);
  assert.match(loop, /`record\.kind: agent-deliver`/);
  assert.doesNotMatch(loop, /顶层的 `agent: manual` 只说明/);
});

test("onboard and check-loop say a stale review is advisory, and which review problems still block", () => {
  const loop = captureStdout(checkLoopCmd).out;
  assert.match(loop, /让原来的复核过期（`content-changed` \/ `sources-changed`）时：这只是提示，`deliver` 照常 `accepted`/);
  assert.match(loop, /JSON `staleContext`/);
  assert.match(loop, /它是 recommended/);
  assert.match(loop, /仍然会让 `deliver` 停在 `needs-work` 的是“复核不成立”的几类/);
  // What it said while a stale review still failed the gate.
  assert.doesNotMatch(loop, /过期仍算本任务的，照常 `needs-work`/);
  const { out } = captureStdout(onboardCmd);
  assert.match(out, /复核过期（知识或绑定源在复核后变了）只是提示，这条命令是 recommended，不影响 verify \/ deliver \/ ci 的结论/);
  assert.match(out, /从没复核过的 `authority`、缺失的绑定源、改过的 `authority` 仍然是 required/);
  // A reviewed document that was deleted blocks too, and the step is not "record the review".
  assert.match(out, /已复核的知识文档被删掉也会失败，下一步是恢复文档或去掉这条登记，不是记录复核/);
  assert.match(loop, /已复核的知识文档本身被删掉了/);
  assert.match(loop, /文档被删掉时不要去记录复核（记不了）：恢复文档，或者从 manifest 里去掉这条登记再 `sync`/);
});

test("onboard states which clients are frozen, what plain install-hooks installs, and how to take the hooks out", () => {
  const { out } = captureStdout(onboardCmd);
  assert.match(out, /支持状态：Claude Code 完整支持；Cursor 和 Codex 已冻结（代码保留、行为不变，只修会坏的和安全相关的问题，不加新功能）/);
  assert.match(out, /不带 `--stop` 的 `install-hooks` 装的是原生 Git hooks，不是会话门禁/);
  assert.match(out, /要卸载时用 `install-hooks --repo \. --remove`：只拿掉 harness-kit 自己装的条目和文件，可以重复执行/);
});

test("onboard and check-loop place the CI gate after the local loop", () => {
  const onboard = captureStdout(onboardCmd).out;
  // Onboarding leaves CI to the team, but says what a CI job runs when asked.
  assert.match(onboard, /接入时不改 CI，也不要指示用户修改 CI/);
  assert.match(onboard, /`npx -y "@erzhe\/harness-kit@<版本>" ci`，版本从 `\.agents\/harness\.lock\.json` 读/);
  assert.match(onboard, /退出码 0 通过 \/ 1 改动没通过 \/ 2 配置或环境错误/);
  // The job's image needs a git ci can use; host URL rewrites stay away from the checks only when asked.
  assert.match(onboard, /Node\.js 18\+ 和 git 2\.24\+（ci 启动时检查）/);
  assert.match(onboard, /有检查不该看到的 URL 改写（`url\.<base>\.insteadOf`）时，加 `--isolate-check-git-config`（git 2\.32\+）/);
  assert.match(onboard, /只限 manifest 里当作 check 用到的 capability；setup、启动器、发布脚本不算/);
  const loop = captureStdout(checkLoopCmd).out;
  assert.match(loop, /合码前的门禁是 MR \/ PR 上的 `harness-kit ci`/);
  assert.match(loop, /本地靠 waiver 放过的缺口在 CI 里仍会失败/);
});

test("onboard and check-loop cover the 0.10.1 fixes", () => {
  const onboard = captureStdout(onboardCmd).out;
  // The starter's whitespace check does not judge code: the test capability does, so it has to be real.
  assert.match(onboard, /`diff_check` 只看空白字符：没命中任何模块的代码改动由 `capabilities\.test` 判定/);
  assert.match(onboard, /没有可自动运行的 `test` 时这类改动不会 ACCEPTED（`no-behavior-check`）/);
  const loop = captureStdout(checkLoopCmd).out;
  // Two results a re-run does not change.
  assert.match(loop, /NEXT 给出 `accept-contract --repo \. --id <id>`，确认是有意变更就执行它，不是就恢复接口/);
  assert.match(loop, /`no-behavior-check` 表示没有任何检查能判定这次改的代码/);
  // An ACCEPTED that no test stood behind is passed on as such.
  assert.match(loop, /`accepted` 但带一行 WARN `\[no-behavior-check\]` 时.*向用户说明这次只做了空白检查、没有跑过测试/);
});
