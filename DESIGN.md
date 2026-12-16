# One Pack — 设计契约（实现必须遵守）

One Pack 是一个 DSH host + web client 插件：把一个 DSH 环境里**可迁移**的东西打包同步到 GitHub 仓库，
在另一台机器/另一个 profile 上一键还原。包名 `dsh-one-pack`，插件条目 id `one-pack`，路由前缀 `/one-pack`，
状态目录 `$DSH_HOME/one-pack`。

只允许 Node 内置模块（`node:fs` `node:path` `node:os` `node:crypto` `node:zlib` `node:http` `node:child_process` 不用）。
**不要** import 任何 `@deepseek-ai/*` 包，**不要**读写/改写 profile 的 `cordis.patch.yml`、`package.json`、`pnpm-lock.yaml`。
所有 host 服务一律通过 `ctx.get(name)` 可选获取，缺失时降级并给出 warning。

## 1. 同步分区（sections）

| section | 默认 | 内容 | 远程路径 | 落地方式（pull） |
|---|---|---|---|---|
| `plugins` | **on** | pluginManager.listBundles() + listPlugins()：已装 bundle 的安装规格（installTarget.spec / name@version）、启停状态；已挂载条目的 enabled | `plugins/bundles.json` | pluginManager.installBundle(spec,{enabled,saveExact:true})；setBundleEnabled / setPluginEnabled |
| `settings` | **on** | configEditor.configuration() 中每个 entry 的 `override`（只导出显式用户覆盖，不导出 inherited 默认值）；敏感字段递归脱敏 | `settings/config.json` | 按 entry.id 匹配后 configEditor.edit(entry, () => override)；缺失条目 warning |
| `skills` | off | `$DSH_HOME/skills/**` 文件树（硬排除 + 体积上限 + 疑似密钥值仅提示） | `skills/<rel>` + `skills/_index.json` | 覆盖写（先备份）；远端为准，不删除本地多余技能；远端删除永不删本机 |
| `sessions` | off | 会话文件 `session.v4.jsonl.zstd`（正在写入的整单元跳过）+ 被引用附件 + 工作区注册信息 + 删除墓碑 | `sessions/<project>/<id>.jsonl.zstd`、`sessions/attachments/<sha>.<ext>`、`sessions/_index.json` | 改 header.cwd → 写入本地 sessions 目录 → workspaceRegistry.resolveByPath/create + attachSession；body 前缀比较，分叉另存 fork |

`$DSH_HOME` = `process.env.DSH_HOME || path.join(os.homedir(), '.dsh')`。
`projectKey(cwd)`：`/ \ :` 连续段折叠为 `-`，非 `[A-Za-z0-9._-]` 码元转 `~XXXX`（4 位大写 hex），两端加 `--`，截断 251（见 `lib/vendor/projectkey.mjs`）。

同步分区固定为 4 项（plugins/settings/skills/sessions，默认开启 plugins/settings）。`files`、`agentInstructions`、`agentPresets` 已整体移除：旧 state 的开关读取时忽略并清理，旧远端 `files/`、`agent-instructions/`、`agent-presets/` 数据不删除但不再读取或参与同步，旧备份里的对应条目恢复时跳过并提示。

## 2. 密钥与状态

- GitHub token：credentials 服务，ref `ONE_PACK_GITHUB_TOKEN`，读不到时回退 `GITHUB_TOKEN`。
  **token 绝不下发给 web client**，接口只返回 `hasToken: boolean`。
- `$DSH_HOME/one-pack/state.json`：
  ```json
  {"schema":2,"device":{"id":"uuid","name":"hostname","platform":"win32"},
   "repo":"owner/repo","branch":"main",
   "sections":{"plugins":true,"settings":true,"skills":false,"sessions":false},
   "schedule":{"enabled":false,"time":"18:00","direction":"push","lastRunAt":null,"lastError":"","lastOk":null,"attempts":0,"nextRetryAt":null,"lastAttemptAt":null},
   "lastSync":{"at":"ISO","commitSha":"...","direction":"push|pull"}|null,
   "remote":{"commitSha":"...","at":"ISO"}|null}
  ```
  - `schedule.direction` 恒为 `'push'`；旧 state 里的 `'pull'` 读取时归一为 `'push'`。`state.autoPull` / `state.remoteStatus` / `state.files` 已移除，旧字段读取时忽略并清理（旧 `files.paths`/`files.patterns` 不再生效）；`sections.agentInstructions` / `sections.agentPresets` 也是已移除分区，读取时忽略并清理落盘；保留 `lastSync`（上次同步信息）与 `remote`（上次同步远端 commit / 时间）。
- `$DSH_HOME/one-pack/history.jsonl`：每次 execute 追加一行 `{at,direction,device,sections,ok,commitSha,backupId?,summary,warnings,error?}`；pull 另含 `sourceDevice`/`ref?`/`baselineRevision`/`failed?`，push 成功生成备份时带 `backupId`。写入与读取时都会过滤掉「已跳过不在同步范围内的插件」「已跳过 N 个已归档会话」这两类只在推送当时提示的 warning，其余 warnings 保留；面板用 `backupId` 关联备份行与历史行（旧 push 历史缺失时按 `commitSha` 短 sha 兜底匹配）。
- `$DSH_HOME/one-pack/baselines.json`：本机基线（schema 2，3 个内容分区：settings/plugins/skills；含 `revision` 单调递增）。冲突判断、脏检查以及推送/拉取校验都基于它；`sessions` 不参与基线。
- `$DSH_HOME/one-pack/backups/<yyyyMMddHHmmss-xxxxxx>/`：`BackupSession`（manifest.json、state.json、baselines.json、settings.json/plugins.json 快照；pull 备份另有 `files/<section>/<rel>` 旧内容）。拉取落地前与推送成功后创建：pull 备份 `reason='pull'`，push 备份 `reason='push'`（label 形如 `push <设备名或短 id> <commit 前 8 位>`，只含 state/baseline/settings/plugins 快照，不含文件副本；无变更或推送失败不创建，创建失败只告警、不判推送失败）。`manifest.status` 记录 `open/ok/failed`，可被面板/工具列出并从任意备份恢复；旧版时间戳备份仍可识别（`legacy`）。旧备份里的 `files`（工作区文件）、`agentInstructions`、`agentPresets` 分区条目恢复时跳过并提示，其余分区照常恢复；历史备份数据不删除。

## 3. 远端仓库布局

```
one-pack.json                 # 根清单：schema,updatedAt,device,sections 摘要,counts
README.md                     # 自动生成（人类可读概览）
plugins/bundles.json
settings/config.json
skills/_index.json
skills/<rel>
sessions/_index.json
sessions/<project>/<sessionId>.jsonl.zstd
sessions/attachments/<sha>.<ext>
sessions/_tombstones.json     # 删除墓碑（参与 push，不参与增量清理）
```

旧仓库里的 `files/`（工作区文件）、`agent-instructions/`、`agent-presets/` 历史数据不再读取或参与同步，也不主动删除（不删历史数据）；新推送不再生成这些目录。

分文件格式（全部 `{schema:1, updatedAt, device:{id,name,platform}}` + 各自字段）：
- `plugins/bundles.json`: `{bundles:[{name,version,spec,enabled,saveExact}], plugins:[{id,enabled}], versionExemptions?:[]}`
- `settings/config.json`: `{entries:{<entryId>:{name, override:{...}}}, redacted:[["path","to","field"],...]}`
- `skills/_index.json`: `{files:{"<rel>":{"sha256":"...","size":123}}}`
- `sessions/_index.json`: `{projects:{"<project>":{"originalCwd":"...","title":"..."}}, sessions:{"<id>":{"project":"<project>","title":"...","bodySha":"<sha256>","bytes":123,"updatedAt":"ISO"}}, attachments:{"<sha>":{"bytes":123,"mediaType":"...","name":"...","ext":".png"}}}`
- `sessions/_tombstones.json`: `{schema:1,updatedAt,items:[{id,project,deletedAt}]}`（≤5000；updatedAt 取最新墓碑时间，保证清单不变时字节一致，不破坏「无变更」判定）
- `sessions/_index.json` 带 `sourceHome`：拉取时用它把导出机目录前缀换成本机 home（`buildHomeRebase` / `rebaseCwd`），命中真实目录才采用。
- `one-pack.json`: `{schema:1,updatedAt,device,sections:{plugins:{...summary},settings:{...},skills:{...},sessions:{...}},files:{"<path>":"<sha256>"}}`
  （`files` 是本次推送全部文件的 sha256 表，orchestrator 用它做新增/变更/不变统计与 pull 跳读）

## 4. 两阶段 preview → execute

- `preview(direction, {sections, force})`：只读，计算计划与摘要，返回 `{token,direction,sections,createdAt,expiresAt,summary,warnings,items?}`；
  token 存在 host 内存 Map（10 分钟过期，一次性）。
- `execute(direction, {token})`：校验 token（方向/分区与 preview 一致），**重新计算计划**后落地；失败返回结构化 error（code/message）。
- push：exclude 未启用分区；若远端 `one-pack.json.updatedAt` 晚于本机 `state.lastSync.at` 且不是本设备 → preview 警告 `remote-ahead`（execute 时要求 `force`，否则返回 code `REMOTE_AHEAD`）。
- pull：总是先在写盘前创建并校验备份（settings/plugins 配置快照 + 即将覆盖/删除的文件）；安装类操作先备份配置快照。push：成功后创建 `reason='push'` 的备份（state/baseline/settings/plugins 快照，不含文件副本），无变更或推送失败不产生备份，备份失败只告警、不判推送失败；execute 结果带 `backupId`。settings/plugins 快照只记录恢复所需的普通字段（entry/override、bundle/plugin），不直接序列化真实 DSH 的配置行/服务对象（其 `toJSON` 代理在无 inject 时访问会抛错）。
- 所有 commit 均为一次 `commitBatch`（一个原子提交），必要时带 base_tree。
- **互斥**：`execute` 走 `runExclusive` 一道闸（面板/工具/定时共用），撞车抛 `SYNC_BUSY`；`startJob` 已有 running 任务时同样拒绝；`tickSchedule` 在 `syncBusy` 时直接让路给下一轮 tick。
- **基线三态**：本设备远端更新 + 本机无 `lastSync` → 收养（warning `BASELINE_ADOPTED`，不要求 force）；本机有 `lastSync` 且落后 → `REMOTE_AHEAD` 要 force；其余放行。
- **大删除护栏**：`planPushDeletes` 汇总每个分区的删除数，删除占比 >30% 且远端基数 >10 → 预览 warning `MASS_DELETION`、执行 `REMOTE_MASS_DELETE`（force 可越）；分区可用 `keepOnPush:[rel]` 声明永不 prune 的路径（sessions 用它保墓碑）。
- **疑似密钥值**：`scanSecretValues/inspectUploadSecrets`（lib/util.mjs）按值形状扫文本文件，命中默认上传并告警，不再拦截或跳过；判定保守（变量引用/占位符/全同/字母表连续段一律放过）。`.env`/`.key` 等密钥文件仍在硬排除清单内。
- **三方基线**：拉取按「本机 / 远端 / 上次同步基线」比较；仅远端改 → 覆盖（先备份）；仅本机改 → 保留；双方都改 → 冲突；首次无基线时以远端为准覆盖本机并给 `NO_BASELINE` 警告（敏感字段仍保留本机）。
- **冲突默认保留本机**：预览展示 `conflicts`（`<section>:<key>`、changedPaths、local/remote short sha）与 `conflictsTotal/Truncated`；execute 可带 `resolutions`（`all-local`/`all-remote` 或 `{$default, "<section>:<key>"}`）；`remote-deleted` 项永远不能选 remote（`INVALID_RESOLUTION`，显式逐项 local 覆盖默认 all-remote 除外），因为本机文件不会被远端删除。
- **远端删除**：永远不删除本机文件；远端删除只保留本机并提示（`REMOTE_DELETED`），即使本机也改过也不构成冲突、不提供远端删除选项；用户手动删除后由下一次同步收敛基线。
- **预览 pin**：每次预览固定远端 commit（pull）或 base commit（push）与本机 `baseline.revision`；执行时远端推进或基线变化返回 `PREVIEW_STALE`（push 为 `REMOTE_CHANGED`），不自动重放；执行显式传不同 `ref` 时覆盖预览 ref 并跳过 pin。
- **失败回滚**：apply 阶段任一 fatal 错误或基线/状态写入失败 → 按逆序回滚本次 touched 分区（文件写回/删除新增、settings 快照回写、plugins 启停恢复），成功抛 `PULL_FAILED_ROLLED_BACK`，不完整抛 `PULL_ROLLBACK_FAILED`（带备份 id 供手动恢复）；备份创建/校验失败为 `BACKUP_FAILED`/`BACKUP_VERIFY_FAILED`，发生在任何写盘之前。
- **拉取只手动**：不存在后台自动拉取、远端定时检查或自动拉取失败退避；`execute('pull')` 只能由面板/工具手动发起的 preview 确认后执行。定时任务只走 push（见第 8 节与第 9 节）。

## 5. Host 模块接口（精确）

### lib/paths.mjs（Lead 已写）
`dshHome() profileName() stateDir() statePath() historyPath() backupsDir() skillsRoot() sessionsRoot() attachmentsRoot() workspaceJsonPath()`

### lib/util.mjs（Lead 已写）
`sha256(data) ensureDir(dir) readJson(p,fallback) writeJson(p,v) stamp() nowIso() deepClone(v) redactSecrets(value) -> {value,paths} isSecretPath(segments) safeRelPath(p) -> string|null formatBytes(n)`

### lib/state.mjs（Lead 已写）
`export const SECTIONS`（固定为 `plugins`/`settings`/`skills`/`sessions` 4 项）、`export const REMOVED_SECTIONS`（`files`/`agentInstructions`/`agentPresets`）、`export class StateStore { read() write(s) update(fn) addHistory(e) history(limit=50) }`；读取/写入时规范化 state：丢弃已移除的 `autoPull`/`remoteStatus`/`files` 与 `sections.agentInstructions`/`sections.agentPresets`（旧 `files.paths`/`files.patterns` 忽略并清理落盘），保留 `schedule`/`lastSync`/`remote`，`schedule.direction` 归一为 `'push'`（`normalizeSchedule`）。

### lib/cloud.mjs（owner: host-sync）
```js
export function parseRepo(input) // 'owner/repo' | URL | git@ → {owner,repo,name}; 非法抛错
export class CloudRepo {
  constructor({ token, repo, branch = 'main', userAgent })   // repo: 'owner/repo'
  async state()      // -> { empty, commitSha, treeSha, files: Map<path,{path,sha,size}> }
  async readFile(pathOrEntry, snapshot)  // -> Buffer|null   （按 blob sha 读，带缓存）
  async readText(path, snapshot)         // -> string|null
  async readJson(path, snapshot)         // -> object|null
  async commit({ writes, deletes, message, snapshot })  // writes:[{path,content:string|Buffer}]
                     // -> { commitSha, files, firstCommit }
}
```
基于 `lib/vendor/github.mjs`（从 dsh-github-sync MIT 代码改造，保留版权头 + 仓库根 NOTICE）。
自动建仓（v0.2）：`export const DEFAULT_REPO_NAME = 'dsh-one-pack-sync'`、
`export async function ensureSyncRepo({ token, name?, client? }) -> { repo, login, name, created, private }`
（`GET /user` 取 login → 查 /repos 存在则复用，不存在则 `POST /user/repos` 建私有空仓）；
GitHubClient 新增 `userInfo()` / `repoMetaOrNull(owner,name)` / `createUserRepo({name,isPrivate,description})`。

### section 适配器（owner: host-sync，除 sessions）
`lib/sections/plugins.mjs`、`settings.mjs`、`skills.mjs` 各自默认导出（`agent-instructions.mjs`、`agent-presets.mjs` 与原 `filetree.mjs` 已移除）：
```js
export default {
  name: 'plugins',
  defaultEnabled: true,
  // keepOnPush?: string[]  —— 增量清理时绝不删除的分区相对路径
  // ctx = { state, store, svc, warn(msg), remote? }；svc 可能缺服务；remote 仅 Push 的 export 阶段有（本设备命名空间视图）
  async export(ctx)     // -> { files:[{path,content:string|Buffer}], summary:object, warnings:string[] }
  async planPull(ctx, remote)  // remote = { snapshot, readJson, readText, readFile }；只读
                        // -> { actions:[{kind,title?,detail?}], summary, warnings, context }
  async applyPull(ctx, remote, plan) // -> { warnings, applied:{...}, restartRequired?:bool }
}
```
约定：`export()` 的 path 必须已带 section 前缀（如 `plugins/bundles.json`、`skills/xxx`），根清单由 orchestrator 统一生成。
`planPull()` 不得写本地；`applyPull()` 只落地自己分区。

### lib/sessions.mjs（owner: sessions-sync）
```js
export default {
  name: 'sessions', defaultEnabled: false,
  async export(ctx)          // 见上；扫描 ctx.state 里登记的 workspace（svc.workspaceRegistry.list()）对应 cwd 的会话
  async planPull(ctx, remote),
  async applyPull(ctx, remote, plan),
}
export { readSessionHeader, rewriteSessionCwd, sessionBody, compareSessions } from './vendor/sessionlog.mjs'
```
会话来源：`svc.workspaceRegistry.list()` 每个 workspace 的 `path` → `listSessionsForCwd(cwd)`（vendor/localsessions.mjs）。
导出时只导 `state.sessions.ids` 未指定则导全部非归档会话？—— v1：导出各 workspace 现有全部会话（标题取缓存），附件按 body 引用收集。
apply 后：`svc.workspaceRegistry.resolveByPath(header.cwd)`，无则 `create(header.cwd, title)`（目录必须存在，否则跳过该会话并 warning）再 `attachSession(sessionId)`。

### lib/orchestrator.mjs（owner: Lead）
```js
export class SyncEngine {
  constructor({ store, svc, cloudFactory?, repoCreator? })  // 后两个仅测试注入
  async status()                       // -> { repo,branch,device,sections,baselineRevision,backups,schedule,hasToken,repoInfo,repoValid,lastSync,remote,pending,activeJob,syncBusy }
  async autoCreateRepo({ name? })      // -> { repo, login, name, created, private }；写回 state.repo
  async preview(direction, opts)       // -> PreviewResult（含 token、pin、baselineRevision、conflicts/deletions/manual/skippedBySource）
  async execute(direction, opts)       // -> ExecuteResult（pull 含 backupId/baselineRevision/rolledBack/manual；push 含 backupId：成功为本次推送备份 id，备份失败为 null 且 warnings 含 BACKUP_FAILED）
  async listBackups({ limit? })        // -> backupView[]
  async restoreBackup({ backupId, dryRun?, force? }) // dryRun -> {changes,conflicts,needsConfirm}；执行 -> {restored,errors,warnings,baselineRevision}
  async updateSchedule(patch)          // -> schedule；保存 {enabled?,time?,direction?,clearError?}，direction 只接受 'push'
  async tickSchedule(now?)             // 定时推送：到点执行/失败重试（60/300/900 秒，最多 3 次）；只执行 push
}
```
`svc` = `{ pluginManager, configEditor, settings, workspaceRegistry, credentials, connection, webServer }`（可能 undefined）。
不再有自动拉取/远端状态相关方法（`updateAutomation`/`checkRemoteStatus`/`tickAutomation`/`autoPullNow`/`localDirty` 等已删除）；拉取只能由 `preview('pull')` + 手动确认后的 `execute('pull')` 触发。push 成功后创建 `reason='push'` 备份并回传 `backupId`（备份失败为 null + `BACKUP_FAILED` warning，不判推送失败）。
分区顺序固定：pull 落地/apply 为 `plugins → settings → skills → sessions`，恢复/回滚逆序为 `sessions → skills → settings → plugins`；已移除的 `agentInstructions`/`agentPresets`/`files` 不参与注册、索引路径、apply/restore 顺序、文件根与回滚 handler。

### lib/baseline.mjs / lib/backups.mjs / lib/rollback.mjs（0.7.0 新增）
- `BaselineStore({file})`：`read()/write()/update(fn)/reset()`；`normalizeBaseline`、`computeFilePlan`、`computeSettingsPlan`（纯函数，返回 `actions/conflicts/deletions/notices/warnings/nextBaseline*`）、`isBaselineDirty`、`verifySectionsComplete`、`nextRevision`、`flattenSettingsLeaves`、`sha256Text`。基线内容分区固定为 3 个（settings/plugins/skills），`sessions` 不参与；`skills` 是唯一文件树分区。
- `BackupSession.create({state,baseline,reason,label})`：`recordFile(rel,abs)/recordFileFromAbsolute({section,path,abs})/recordCreated({section,path})/recordJson(name,value)/finalize({status,result})/markFailed(err)`；`listBackups/readBackup/verifyBackup/getBackupFile/readBackupJson`。
- 备份语义：pull 前 `reason='pull'`（含将被覆盖/删除的文件与 settings/plugins 快照，写盘前校验）；push 成功后 `reason='push'`、`label='push <设备名或短 id> <commit 前 8 位>'`（只记录 state/baseline/settings/plugins 快照，不含文件副本；无变更/失败不创建，创建失败只告警并返回 `BACKUP_FAILED`）。
- `restoreFileSection(backup, section, root, {removeCreated})`、`rollbackTouched({backup,touched,handlers,order})`、`verifyRestorable(backup)`。

### section 适配器扩展（0.7.0）
`planPull` 可读取 `ctx.baseline / ctx.baselineItems / ctx.resolutions`；返回可选 `conflicts/deletions/baseline`。`applyPull` 通过 `ctx.backup` 记录备份/新增（覆盖、删除、冲突副本、新建文件），失败时抛带 `fatal=true` 的错误；当前唯一文件树分区为 skills（见 `lib/sections/skills.mjs` 与 `baseline.mjs` 的 `computeFilePlan`）；`agent-instructions.mjs`、`agent-presets.mjs`、`filetree.mjs` 与 `files.mjs` 均已移除。

## 6. HTTP API（owner: Lead 接线，host-sync 不写路由）

前缀 `/one-pack/api`，全部先过 `svc.connection?.requestRejection(req)`（401/403 直接返回），JSON 响应
`{ok:true,result}` / `{ok:false,error:{code,message}}`。端点：
- `GET  /status` → `engine.status()`（`backups` 保留最近 10 条，与最近历史上限一致）
- `POST /state` `{repo?,branch?,sections?}` → 保存（不触发同步；`sections` 只接受当前 4 项，传入已移除的 `agentInstructions`/`agentPresets` 会被忽略且不回显；传 `autoPull` 会被忽略且不回显；传 `files` 返回 `INVALID_FILES`（工作区文件同步已移除））；返回最新 `{repo,branch,sections,device}`；错误码 `INVALID_REPO` / `INVALID_BRANCH` / `INVALID_SECTIONS` / `INVALID_FILES` / `BAD_JSON`（400）
- `POST /token` `{token}` → `credentials.set('ONE_PACK_GITHUB_TOKEN', token)`；`DELETE /token` → unset
- `POST /repo/auto` `{name?}` → `engine.autoCreateRepo()`：用已保存 token 在所属账号下创建（或复用）私有同步仓库，写回 `state.repo`；
  错误码 `NO_TOKEN` / `INVALID_REPO_NAME` / `GITHUB_UNAUTHORIZED` / `GITHUB_FORBIDDEN` / `REPO_CREATE_FAILED`
- `POST /sync` `{direction:'push'|'pull', phase:'preview'|'execute', sections?, force?, token?, ref?, resolutions?}` → preview/execute 结果（resolutions 仅 pull execute；`sections` 只接受当前 4 项）
- `POST /schedule` `{enabled?, time?, direction?, clearError?}` → `engine.updateSchedule()`，保存每天定时推送设置（`time` 为 `HH:MM` 本地时间）；定时任务只支持推送：`direction` 只接受 `'push'`，传 `'pull'` 或其它值返回 `INVALID_SCHEDULE`（400）；旧 state 中的 `direction:'pull'` 在读取时归一为 `'push'`；`clearError:true` 仅清除 `lastError` 提醒（保留 `lastRunAt`，避免当天重推）；
  错误码 `INVALID_SCHEDULE`。`GET /status` 额外返回 `schedule:{enabled,time,direction:'push',lastRunAt,lastOk,lastError}`（不再返回 `autoPull`/`remoteStatus`）
- `POST /sync/start` `{direction:'push'|'pull', token, force?, resolutions?}` → 202 `{job}`：后台执行一次 execute（消费 preview token），立即返回任务 id；失败时 `job.error` 带 `{code,message,backupId?,detail?}`
- `GET  /sync/job?id=<jobId>` → `{job:{id,direction,status:'running'|'done'|'failed',startedAt,finishedAt,result,error}}`；未知 id → `JOB_NOT_FOUND`
- `POST /sync/discard` `{token?}` → 丢弃未执行的预览（不带 token 清空全部），返回 `{discarded}`
- `POST /restart` → 200 `{mode:'reload'}`：客户端收到后刷新页面（One Pack 不做进程级重启）
- `GET  /history?limit=20` → 历史
- `GET  /history/remote?device=&limit=` → 远端本设备备份的提交列表（按历史版本恢复用）
- `GET  /backups?limit=20` → `{backups:[backupView]}`（id/createdAt/reason/label/device/status/legacy/corrupt/restorable/entries/snapshots/baselineRevision/result/direction/commitSha/error；推送备份 reason 为 `push`、label 形如 `push <设备名或短 id> <commit 前 8 位>`，`commitSha` 用于与推送历史行关联）
- `POST /backups/restore` `{backupId,dryRun?,force?}` → 恢复预览/执行；会覆盖本机改动且未带 force → 409 `RESTORE_CONFLICT`（detail 含 conflicts）
- 已移除 `POST /remote/check`（不再有远端状态检查/自动拉取端点；请求返回 404 `NOT_FOUND`）
- `POST /sync` / `POST /sync/start` 额外接受 `ref`（commit sha，仅 pull 生效）与 `resolutions`（仅 pull execute）
- `GET  /sections` → 分区元信息（当前 4 项：name/defaultEnabled/已启用）

## 7. Agent 工具（Lead 接线）

- `one_pack_status`（只读）：仓库、device、分区开关（4 项：plugins/settings/skills/sessions）、基线 revision、最近备份、最近同步、定时推送、待执行 preview；不再返回自动拉取/远端状态，也不再返回工作区目录或已移除的 agent 分区开关。
- `one_pack_sync` `{direction, phase, sections?, force?, previewToken?, ref?, resolutions?}`（ref、resolutions 仅 pull；resolutions 仅 execute；`sections` 只接受当前 4 项）。
- `one_pack_history` `{device?, limit?}`（只读）：列出该设备在远端的备份提交。
- `one_pack_restore` `{backupId, dryRun?, force?}`：从本地备份恢复；先 dryRun 预览，冲突需 force。
- `one_pack_setup` `{repo?,token?,branch?,sections?,createRepo?}`：写配置/凭据；`sections` 只接受当前 4 项（已移除的 `agentInstructions`/`agentPresets` 开关会被忽略）；不再接受 `files`（传入返回 `INVALID_FILES`，工作区文件同步已移除）；`createRepo=true` 时保存 token 后自动建私有仓库。
- 拉取只能由面板或 `one_pack_sync` 手动发起，不存在自动拉取/远端检查工具；定时任务只支持推送。

## 8. Web UI（owner: client-ui）

侧栏 `sidebar.panellist`（id `one-pack`, order 30, label 来自 locale）+ `main` 面板（key `one-pack`）。
面板（0.3.0 起）：
- 顶部 hero 卡：左列连接区（未保存 token 时只有一个 Token 输入框 +「保存并创建仓库」，保存后自动建私有仓库；已连接时只显示仓库名、设备，以及「更换 Token / 移除 Token」文字操作，未建仓时显示「创建私有仓库」），连接操作下方是 4 个同步分区开关（插件/设置/技能/会话；默认开启插件与设置）；无工作区文件/代理分区开关，也无目录登记 UI；右列同步区（推送/拉取两个紧凑主按钮 + 上次同步 + 定时推送开关与时间 + 连接就绪/需配置提示）。没有远端状态栏、重新检查或自动拉取开关。
- hero 卡底部：`PanelFooter` 页脚——左侧「反馈问题」链接（GitHub issues），右侧「Developed by wzvx」+ GitHub 头像（加载失败自动隐藏）。
- 下方记录区 `op-records`：最近备份与最近历史左右并排（备份左、历史右），≤960px 窄屏时上下堆叠；两列卡片 `align-items:stretch` 等高、底部对齐，两边各显示最近 10 条（`status.backups` 上限 10，历史 `limit=10`），备份行与历史行高度一致；历史每条显示合并后的状态 chip（推送成功/拉取成功/推送失败/拉取失败）、时间、commit，副标题显示设备（push）或来源（pull）与本次同步的分区列表，告警数量可点击展开全文（「已跳过不在同步范围内的插件」「已跳过 N 个已归档会话」只在推送预览/推送结果提示，不进入历史）；推送且已生成备份的历史行显示「已生成备份」chip（英文 `backup created`），旧 push 历史没有 `backupId` 时按 commit 短 sha 兜底匹配对应备份。
- 拉取预览弹窗：pin（commit 短 sha + 基线 revision）、冲突逐项「保留本机/使用远端」与全部选择（远端已删除项不能选远端）、远端删除清单（明确本机保留、需手动删除）、手工补录/保留字段、来源跳过明细、可执行 items 与 warnings；确认后走 POST /sync/start 并带 resolutions。
- 备份与撤销：预览/结果中的 backupId 可打开恢复对话框；POST /backups/restore 先 dryRun，冲突走强制确认。备份卡片禁用 legacy/corrupt 备份，展示 status/entries/snapshots 与原因标签（拉取前备份 / 推送备份 Push backup；旧 auto-pull 备份归入拉取前备份）；旧备份里的 `files`/`agentInstructions`/`agentPresets` 分区条目恢复时跳过并提示；推送成功后刷新备份列表，推送备份不含文件副本。备份提示文案为「拉取覆盖前与推送成功后会自动备份，可从任意备份恢复」；备份列表位于记录区左侧。
- 备份-历史关联：推送备份行显示「来自推送 {短 sha}」chip（英文 `from push {sha}`），拉取备份行显示「来自拉取」chip（英文 `from pull`）；成对行默认不铺底色，悬停任一侧（`data-hover-linked`）或点击历史行的「已生成备份」或备份行的「来自推送/来自拉取」chip（`data-linked`）时，只有对应的一对同时高亮（`box-shadow` 左侧品牌色竖条 + 浅底色），再次点击取消；拉取备份与拉取历史同样通过 `backupId` 对应，旧 push 历史无 `backupId` 时按 commit 短 sha 兜底匹配。
- preview 摘要对话框保留（items/warnings + 确认执行）；确认后改走 `POST /sync/start`，面板不阻塞，顶部显示「后台同步中」chip，`pollJob` 轮询 `GET /sync/job`，完成后 toast + 刷新状态/历史。
- 拉取结果 `applied.restartRequired` 为 true 时弹 `RestartDialog`（立即重启 / 好的）；「立即重启」先 `POST /restart` 再 `location.reload()`。拉取结果含会话导入时额外提示「已导入 N 个会话到工作区」。
- 会话是宿主启动时扫盘登记的：拉取实际改动/挂载过会话（write/import/fork 任一 >0）时 `sessions.applyPull` 返回 `restartRequired:true`，弹对话框刷新界面即可；拉取按钮副标题带同样的刷新提示（`syncPullRestartNote`）。定时失败告警行右侧「×」调 `saveSchedule({clearError:true})` 只清提醒文本。
- 全部文案走 locale（zh/en），颜色只用 `var(--dsw-alias-*)`。
- 错误边界 `PanelBoundary` 包住整个面板，渲染异常只显示错误卡片 + 重试，不再黑屏。
client.js 只需 fetch `/one-pack/api/*`，不碰 host 内部。

## 9. 未同步范围与边界（0.7.0）

- **明确不同步**：MCP 服务器配置、systemPrompt/planMode 等会话级设置、`link:`/`file:` 本地安装插件（仅提示）、plugin data/缓存目录、DSH profile 的 `cordis.patch.yml`/`package.json`/锁文件；工作区文件（`files`）、代理指令（`agentInstructions`）与 Agent 预设（`agentPresets`）分区已整体移除，不再登记或同步。
- **设置敏感值**：只导出显式 override 的非敏感叶子；敏感路径写成 `***` 并逐字段记录，拉取时保留本机值；本机缺失的敏感字段进入 `manual.missing` 提示手工补录，不会凭空写入或清空。
- **已移除分区兼容（files/agentInstructions/agentPresets）**：旧 `state.files` 与 `sections.agentInstructions`/`sections.agentPresets` 读取时忽略并清理；旧远端 `files/`、`agent-instructions/`、`agent-presets/` 数据不删除也不再读取或参与同步；旧备份中的对应条目恢复时跳过并提示（其余分区照常恢复）；传 `files` 参数返回 `INVALID_FILES`，传入已移除的 agent 分区开关被忽略。
- **远端删除**：任何分区的远端删除都永不删除本机文件，仅保留本机并提示 `REMOTE_DELETED`；需要删除时由用户手动操作，下一次同步收敛基线。
- **疑似密钥值**：skills 命中疑似密钥形状时默认上传并告警，不再因 `allowSecrets` 拦截或跳过；`.env`/`.key` 等密钥文件仍硬排除，settings 敏感字段仍脱敏。
- **基线完整性**：基线仅覆盖 3 个内容分区（settings/plugins/skills），`sessions` 不参与基线；拉取只手动触发，不再有自动拉取资格检查、`AUTO_PULL_BLOCKED` 或自动拉取失败退避；推送/预览仍基于基线做冲突与脏检查。
- **恢复边界**：`restoreBackup` 只恢复备份覆盖的 managed 分区与状态字段，不触碰仓库/设备/分区开关；备份 manifest 为 `open` 时不可恢复；legacy 备份可列出但不可一键恢复；plugins 无卸载/安装逆操作，缺失 bundle 只告警提示手工确认。
- **数据保留**：`backups/` 只增不减，由用户手动清理；恢复不删除备份；卸载插件不删除 `$DSH_HOME/one-pack/`。
host 侧 `lib/schedule.mjs` 提供 `normalizeSchedule` / `isScheduleDue` / `nextRunAt`；`index.js` 用 `ctx.effect` 内的 30s 定时器 + 启动 8s 预热调用 `engine.tickSchedule()`，只执行定时推送（失败按 60/300/900 秒重试最多 3 次）；gate 探针不执行 effect 回调，因此门禁子进程不会遗留计时器。不再有自动拉取退避或远端定时检查。
- **测试口径**：测试文件职责与数量以 `docs/DEVELOPMENT.md` 与 `npm test` 实际结果为准；本文件不固定数量，最终由 lead 在收尾时核对。
