# Conventions

Naming, patterns, and style preferences that are not obvious from the code.

## 在本仓开发时的坑

- **钉版 npx 要在仓外跑。** 在本仓或它的 worktree 里跑 `npx -y @erzhe/harness-kit@<版本> <命令>` 会报 `harness-kit: not found`：npx 先认当前目录里同名的 `@erzhe/harness-kit`，而这份源码的 bin 没有链接。换到仓外目录再跑，并用 `--repo` 指回本仓，例如 `cd "${TMPDIR:-/tmp}" && npx -y @erzhe/harness-kit@<版本> deliver --repo <本仓路径>`。hook runner 也是先 cd 到 `$TMPDIR` 再调 npx。
- **测试依赖 git 自带的模板目录。** 用例里 `git init` 出的临时仓要有 `.git/hooks`、`.git/info`。全局 `init.templateDir` 指向空目录时，这几个老用例会失败，和改动无关。跑测试时指定 git 自带的模板，例如 `GIT_TEMPLATE_DIR=/usr/share/git-core/templates`（路径以本机 git 安装为准）。
- **发版后 npm 要过几分钟才查得到。** tag 触发的 Publish 成功后，`npm view @erzhe/harness-kit@<版本>` 可能有几分钟仍返回 404 / 版本不存在。先看 Publish run 日志里有没有 `+ @erzhe/harness-kit@<版本>`，过几分钟再回读 `dist-tags.latest` 和 `gitHead`。不要因为这个 404 重推 tag 或再发一次。
