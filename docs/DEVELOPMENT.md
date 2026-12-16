# One Pack 开发交接

> 给下一个开发 session 的「项目记忆」。发版或收工时更新；新 session 开场先读这份文档，再读
> `CHANGELOG.md` 与 `git log --oneline -10`。最后更新：0.7.0 发布（三方基线冲突、预览 pin、备份恢复、记录区并排/底部对齐、移除工作区文件与代理分区；npm + GitHub tag + 市场描述更新）。

## 1. 当前状态

| 项 | 值 |
|---|---|
| 仓库 | `C:\Users\Administrator\Documents\one-pack`（git：https://github.com/wzvx/dsh-one-pack） |
| npm | `dsh-one-pack`，最新已发布 **0.7.0** |
| git | `main` 与 tag `v0.7.0` 已推送（发布提交 `2f51804`），工作区干净 |
| GitHub Release | [v0.7.0](https://github.com/wzvx/dsh-one-pack/releases/tag/v0.7.0) |
| 本地 DSH | 以 `link:` 方式安装在 `desktop` profile，改完代码用 `plugin_manager set_bundle` 关再开即可重载 |
| 测试 | `npm test` → 181/181 通过（纯离线，`node --test test/*.test.mjs` 同） |
| 发布门禁 | 发布提交 `2f51804` 上 `publish_gate` 0 error（仅 `unscoped-name` info）；npm 0.7.0 shasum `6e667fe…`、626 kB、33 files，与本地一致；发布后 HEAD 前移（docs 提交），重跑门禁报 `version-taken` / `git-tag-elsewhere` 属已发布后的预期结果 |
| 插件市场 | 已收录（`wzvx/dsh-one-pack`，category: tools）；本次描述更新 PR [#23576](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/23576)（open，待合并），不新增条目 |

## 2. 架构地图

Host 半边与 client 半边都只用 Node/浏览器内置能力，不 import `@deepseek-ai/*`。

| 文件 | 职责 |
|---|---|
| `index.js` | Cordis host 入口：注册 `/one-pack/api` 路由、5 个工具（`one_pack_status` / `one_pack_setup` / `one_pack_sync` / `one_pack_history` / `one_pack_restore`）、30s 定时器（在 `ctx.effect` 内，门禁探针不会留计时器；只驱动定时推送） |
| `lib/orchestrator.mjs` | 核心 `SyncEngine`：preview（pin commit/baseline）→ previewToken → 后台 job（`startJob/getJob/listJobs`）、push/pull 编排、冲突 resolutions 校验、拉取前备份/推送后备份/回滚、`restoreBackup`、`updateSchedule/tickSchedule`（仅定时推送）、token 解析与 `clearToken()`；不再有自动拉取/远端状态/失败退避，拉取只手动发起 |
| `lib/cloud.mjs` | `CloudRepo`（GitHub Git Data API 提交、空仓库种子）、`parseRepo`、`ensureSyncRepo`（自动建私有仓库） |
| `lib/sections/{plugins,settings,skills}.mjs` | 各分区 export / planPull / applyPull 适配器（同步分区固定 4 项：plugins/settings/skills/sessions，sessions 见下）；`files.mjs`、`agent-instructions.mjs`、`agent-presets.mjs` 与原 `filetree.mjs` 均已移除 |
| `lib/sessions.mjs` | sessions 分区：导出、计划、落盘、挂工作区、附件；`planPull` 有本地 body sha256 快速路径 |
| `lib/backups.mjs` / `lib/baseline.mjs` / `lib/rollback.mjs` | 备份会话（创建/记录/校验/列举/读取）、三方基线（纯函数计划与存储）、逆向回滚与恢复辅助 |
| `lib/schedule.mjs` | 定时推送的纯函数（`isValidTime/isScheduleDue/normalizeSchedule/nextRunAt`）；定时任务只支持 push，旧 state 的 `direction:'pull'` 归一为 `'push'`，失败重试 60/300/900 秒最多 3 次 |
| `lib/state.mjs` | `$DSH_HOME/one-pack/state.json` 的读写与规范化（分区默认 plugins/settings 开） |
| `lib/vendor/` | 从 dsh-github-sync 改造复用（MIT，见 NOTICE）：github/zstdframe/sessionlog/sessiondir/localsessions/attachments/guard/folders/projectkey |
| `client.js` | Web 面板：连接与同步、4 个同步分区开关（插件/设置/技能/会话）、自动推送、最近备份与最近历史左右并排的记录区（`op-records`，`align-items:stretch` 两列等高、底部对齐，两边各最近 10 条，≤960px 窄屏上下堆叠）、备份-历史关联 chip（「已生成备份」/「来自推送 <短 sha>」/「来自拉取」，悬停 `data-hover-linked` 或点击 `data-linked` 只高亮对应的一对，默认不铺底色；旧 push 历史无 `backupId` 时按 commit 短 sha 兜底）、历史状态合并 chip 与设备/来源移入副标题、预览弹窗、后台任务轮询、重启提醒、备份列表与推送/拉取备份标签、错误边界、页脚；无工作区目录登记、无代理分区 UI、无远端状态栏/自动拉取 UI |
| `test/` | structure / host-sync / host / sessions / repo / schedule / integration + backup / baseline / preview-pin / settings-redaction / deletion / auto-sync / pack / client-p0-p1 等（已移除 `test/new-sections.test.mjs`）；全量 181 项通过；integration 用内存 fake GitHub 走完整 A push → B pull |

数据目录：`$DSH_HOME/one-pack/{state.json,history.jsonl,baselines.json,backups/}`。远端仓库结构见 README。

## 3. 常用命令

```bash
# 静态检查与测试
node --check index.js client.js
node --test test/*.test.mjs

# client 侧自检（工作区里的临时脚本）
node ../.tmp/check-client-keys.mjs     # i18n 键一致 + JSX 用到的 class 都有样式
node ../.tmp/client-smoke.mjs          # 模拟 __ModuleLoader__ 求值，验证注册与 HMR 重复加载

# 发布门禁
node ..\_gate_run.mjs "<本目录绝对路径>" ..\_gate_report.json

# 本地重载插件（在 DSH 会话里）
plugin_manager set_bundle dsh-one-pack enabled=false
plugin_manager set_bundle dsh-one-pack enabled=true
```

## 4. 发布流程（简版）

完整流程见技能 `dsh-plugin-publish`。要点：

1. `npm view dsh-one-pack version` 确认线上版本；`git status` 干净。
2. 改 `package.json` 版本 + `CHANGELOG.md`；跑测试与门禁；`npm pack --dry-run` 记下 shasum。
3. `git commit` → `git tag v<ver>` → `git push origin main` → `git push origin v<ver>`。
4. `npm publish --access public`；首次/新版会 staged 审核，`npm view` 先看不到属正常，轮询 registry
   直到 `dist-tags.latest` 更新，并比对 `npm view dsh-one-pack@<ver> dist.shasum` 与本地 shasum。
5. `gh release create v<ver>`。
6. 发版后更新本文件的「当前状态」与「下一步」，并提交。

## 5. 关键设计与坑（改代码前先看）

- **client.js 顶层不要加页面级 guard**：HMR 会以新 rev 重新执行 bundle，跳过 `load()` 会被 loader 判为
  `loaded without registering`，面板从运行页面消失。现在的写法是 `try { load(...) } catch (e) { 只吞 duplicate factory registration }`。
- **发布门禁的 React stub 没有 `Component`**：错误边界用 `BoundaryBase = (React && React.Component) || class {...}` 回退，不要直接 `extends React.Component`。
- **manifest 的 `files` 是 sha256，不是 git blob sha**：push 变化检测只与 `one-pack.json` 里记录的 sha256 比较；
  和 Git tree 的 SHA-1 比会永远「有变更」，产生空提交。
- **分区 payload 不能带导出时间戳**：曾因 `updatedAt: nowIso()` 导致每次预览都有「变更」；sessions 索引顶层的
  `updatedAt` 已删，只有每行基于 mtime 的时间保留。
- **会话比较只比 body**：头帧 `cwd` 跨机不同，比整个文件会把全部会话判成分叉；写入时只重压头帧、尾部字节保留。
- **会话拉取要「导入」**：只写文件不会出现在工作区；`applyPull` 对 `skip`/`fork` 且本地存在的会话也会补 `attachSession`。
- **已归档会话不同步**：导出与规划都读 `$DSH_HOME/storages/workspace.json` 的 `global.archivedSessionIds` 跳过。
- **token 有两个引用**：`ONE_PACK_GITHUB_TOKEN` 与兼容旧版的 `GITHUB_TOKEN`；移除时必须都清（`clearToken()`），
  否则回退到旧 token 会出现「已连接但推送 404」。
- **不可复现的 bundle 要跳过**：`link:`/`file:`/`workspace:` 安装与 One Pack 自身不导出、不拉取，只给 warning。
- **两类推送专属 warning 不进最近历史**：「已跳过不在同步范围内的插件」与「已跳过 N 个已归档会话」只在推送预览/推送结果中提示；写 `history.jsonl` 时过滤，`StateStore.history()` 读取旧记录时也过滤，其他 warning 保留（`lib/util.mjs` 的 `isPushOnlyWarning` / `filterPushOnlyWarnings`，前端 `normalizeHistoryEntry` 兜底）。
- **「立即重启」= 页面重载**：DSH 桌面端没有可靠的进程重启 API；弹窗文案与实际行为要保持一致。
- **已移除工作区文件同步与代理分区（`files`/`agentInstructions`/`agentPresets`）**：面板「高级设置 → 同步工作区文件」与目录登记、代理指令/Agent 预设分区开关均已删除；不再有 `lib/sections/files.mjs`、`agent-instructions.mjs`、`agent-presets.mjs`、`filetree.mjs`、`state.files`（`paths`/`patterns`）、`sections.agentInstructions`/`sections.agentPresets`、`one_pack_setup files` 或 `POST /state files`；传 `files` 参数返回 `INVALID_FILES`，传入已移除的 agent 分区开关被忽略。旧 `state.files` 与旧 `sections.agentInstructions`/`sections.agentPresets` 读取时忽略并清理；旧远端 `files/`、`agent-instructions/`、`agent-presets/` 数据不删除也不再读取或参与同步；旧备份里的对应条目恢复时跳过并提示，其余分区照常恢复。同步分区固定为 4 项（plugins/settings/skills/sessions，默认开启 plugins/settings），不要再引入已移除分区；基线内容分区为 3 个（settings/plugins/skills）。
- **备份-历史关联**：记录区 `op-records` 内，推送且已生成备份的历史行显示「已生成备份」chip（英文 `backup created`），推送备份行显示「来自推送 {短 sha}」chip（`from push {sha}`）、拉取备份行显示「来自拉取」chip（`from pull`）；成对行默认不铺底色（避免多推几次后两边最近几行整片有底色），悬停任一侧（`data-hover-linked`）或点击任一 chip（`data-linked`）时只有对应的一对同时高亮，再次点击取消；旧 push 历史没有 `backupId` 时按 commit 短 sha 兜底匹配，拉取备份与拉取历史通过 `backupId` 对应。历史标题把方向与结果合并为单个状态 chip（推送成功/拉取成功/推送失败/拉取失败），设备/来源移入副标题，避免标题折行；正常备份只在行首用绿点表示状态，不再占「正常」chip。
- **记录区底部对齐**：`op-records` 用 `align-items:stretch` 让两列卡片等高、底部对齐；`status()` 的 `backups` 上限为 10（原 8），与历史 `limit=10` 一致，面板 `/backups` 也取 `limit=10`；`op-backup-main` 与 `op-hist-main` 的副标题间距统一为 1px，行高一致。
- **拉取只有手动入口**：不要重新引入后台自动拉取、远端定时检查或失败退避；定时任务只做 push（`schedule.direction` 恒为 `push`，`POST /schedule` 传 `'pull'` 返回 `INVALID_SCHEDULE`，旧 state 的 `'pull'` 读取时归一为 `'push'`）。
- **推送备份不含文件副本**：push 成功后创建 `reason='push'` 的备份（label 形如 `push <设备> <commit 前 8 位>`），只记录 state/baseline/settings/plugins 快照；无变更或推送失败不产生备份，备份失败只告警、不判推送失败（结果 `backupId` 为 `null` 且 warnings 含 `BACKUP_FAILED`），推送成功时结果带 `backupId`。settings/plugins 快照只写入恢复所需的普通字段（entry/override、bundle/plugin），不要直接 `JSON.stringify` 真实 DSH 的配置行或服务对象——它们可能带访问即抛错的 `toJSON` 代理（`cannot get property "toJSON" without inject`），会让备份被误判失败。
- **测试要用真实形状的 fake**：integration 的 fake cloud 的 `state().files` 用 `sha1`，曾因 fixture 与真实 Git 形状不符漏掉空提交 bug。

## 6. 已知限制与下一步候选

- [ ] 提交 awesome-dsh-plugin 市场 PR（需仓库满 24h，见第 1 节）。
- [x] 已移除工作区文件同步（`files` 分区与目录登记），保留旧 state/远端/备份的兼容策略（空/跳过并提示，见第 5 节）。
- [x] 已移除代理指令（`agentInstructions`）与 Agent 预设（`agentPresets`）同步分区及相关模块/注册/顺序，旧 state/远端/备份按兼容策略跳过并提示（见第 5 节）。
- [x] 最近备份与最近历史建立 chip 关联与悬停/点击双向高亮，默认不铺底色（含旧 push 历史短 sha 兜底匹配、拉取备份-历史对应）；历史行合并状态 chip、设备/来源移入副标题避免折行。
- [ ] link 安装插件的跨机开发：曾讨论三档（git 管源码 / 打包插件目录 + pull 后自动 link / 不做），未拍板。
- [ ] README 英文版（当前只有中文；banner 与正文里的中文对英文用户不友好）。
- [ ] 面板在窄屏 / 高缩放的进一步适配；错误边界的「重试」目前只重新渲染。
- [ ] PR 流程与 CI：目前没有 GitHub Actions，测试靠本地跑。

## 7. 新 session 开场清单

1. 读本文件 + `CHANGELOG.md` 最近两条 + `git log --oneline -10`。
2. 跑 `npm test`（或 `node --test test/*.test.mjs`），确认 181/181 全量测试通过。
3. 确认当前版本与线上版本：`grep '"version"' package.json`、`npm view dsh-one-pack version`。
4. 确认本地安装：`plugin_manager list_bundles` 里 `dsh-one-pack` 为 link、enabled。
5. 明确本次任务属于哪个阶段（修 bug / 新功能 / 文档 / 发布），完成后更新第 1 节与第 6 节。
