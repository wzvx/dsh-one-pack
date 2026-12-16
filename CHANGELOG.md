# Changelog

## 0.7.0

- **预览 pin 与过期校验**：拉取预览固定远端 commit 与本机基线 revision（push 固定 base commit）；执行前远端推进或基线变化返回 `PREVIEW_STALE`（push 为 `REMOTE_CHANGED`），不再自动重放计划；显式 `ref` 仍可覆盖预览 ref。
- **三方基线冲突处理**：新增 `lib/baseline.mjs`（本机/远端/上次同步基线），双方都改或无基线时默认保留本机并在预览列出冲突；execute 支持 `resolutions`（`all-local`/`all-remote` 或 `{$default, "<section>:<key>"}`）。settings 敏感字段逐字段脱敏、保留本机值，缺失字段提示手工补录。
- **删除语义**：远端删除永远不会删除本机文件，只保留本机并提示（`REMOTE_DELETED`），需要删除时由用户手动操作；本机也改过时不再进入冲突，冲突选择中也不提供「使用远端」来删除本机。
- **移除镜像删除设置**：删除高级设置里的「镜像删除」开关及 `state.mirrorDelete`；旧 state 中残留的 `mirrorDelete` 字段会被忽略。
- **备份与一键恢复**：新增 `lib/backups.mjs`、`lib/rollback.mjs`；每次拉取前创建并校验 `BackupSession`，支持 `GET /backups`、`POST /backups/restore`、`one_pack_restore` 及面板「最近备份」；应用阶段出错自动回滚（`PULL_FAILED_ROLLED_BACK`/`PULL_ROLLBACK_FAILED`），备份创建/校验失败为 `BACKUP_FAILED`/`BACKUP_VERIFY_FAILED` 且不写本机。
- **推送后备份**：推送成功后创建一条 `reason='push'` 的备份（label 形如 `push <设备> <commit 前 8 位>`），记录 state/baseline/settings/plugins 快照；快照只保留恢复所需的普通字段（entry/override、bundle/plugin），避免真实 DSH 配置行/插件对象上的服务代理在 `JSON.stringify` 时触发 `cannot get property "toJSON" without inject` 导致备份误判失败。无变更或推送失败不产生备份，备份创建失败只告警、不判推送失败（结果 `backupId` 为 `null` 且 warnings 含 `BACKUP_FAILED`）；推送成功时结果带 `backupId`，面板「最近备份」在推送后刷新，备份标签为「拉取前备份 / 推送备份（Push backup）」。
- **记录区左右并排**：最近备份与最近历史从上下排列改为同一记录区 `op-records` 内左右并排（备份左、历史右），≤960px 窄屏时上下堆叠；备份 hint 去掉「不含工作区文件副本」，改为「拉取覆盖前与推送成功后会自动备份，可从任意备份恢复」。
- **备份-历史关联**：推送且已生成备份的历史行显示「已生成备份」chip（英文 `backup created`），推送备份行显示「来自推送 {短 sha}」chip（`from push {sha}`）、拉取备份行显示「来自拉取」chip（`from pull`）；成对行默认不铺底色，悬停任一侧（`data-hover-linked`）或点击任一 chip（`data-linked`）时，只有对应的一对同时高亮，再次点击取消；旧 push 历史没有 `backupId` 时按 commit 短 sha 兜底匹配，拉取备份与拉取历史通过 `backupId` 对应。
- **记录区精简**：历史行把方向与结果合并为单个状态 chip（推送成功 / 拉取成功 / 推送失败 / 拉取失败），设备/来源从 chip 移到副标题，减少标题折行；正常备份不再显示「正常」chip（行首绿点表示状态，异常/旧版才显示状态 chip）。
- **记录区底部对齐**：两列卡片 `align-items:stretch` 等高、底部对齐；`status()` 的 `backups` 上限从 8 提到 10（与最近历史 `limit=10` 一致），面板读取备份也统一为 `backups?limit=10`；备份行与历史行高度统一（副标题间距对齐），两边各 10 条时底部齐平。
- **推送专属 warning 不进入最近历史**：「已跳过不在同步范围内的插件」与「已跳过 N 个已归档会话」两类 warning 只在推送预览/推送结果中提示，不再写入 `history.jsonl` 或显示在最近历史；读取旧 `history.jsonl` 时同样过滤，其他 warning 照常记录并可展开。
- **移除工作区文件同步**：删除 `files` 分区与 `lib/sections/files.mjs`；移除面板「高级设置 → 同步工作区文件」、工作区文件目录登记、`state.files`（`paths`/`patterns`）、`one_pack_setup` / `POST /state` 的 `files` 参数以及远端 `files/`、`files/_index.json` 处理；旧 `state.files` 读取时忽略并清理，传 `files` 参数返回 `INVALID_FILES`；旧远端 `files/` 数据不删除但不再读取或参与同步，旧备份里的 `files` 条目恢复时跳过并提示，其余分区照常恢复。
- **移除代理指令与 Agent 预设同步分区**：删除 `agentInstructions`（`$DSH_HOME/AGENTS.md`）与 `agentPresets`（`$DSH_HOME/.agent-presets/**`）两个同步分区，以及 `lib/sections/agent-instructions.mjs`、`lib/sections/agent-presets.mjs`、`lib/sections/filetree.mjs` 和 `test/new-sections.test.mjs`；orchestrator 中的分区注册、索引路径、apply/restore 顺序、文件根与回滚 handler 一并移除；基线内容分区由 5 个降为 3 个（settings/plugins/skills）；远端不再生成 `agent-instructions/`、`agent-presets/`；旧 `sections.agentInstructions`/`sections.agentPresets` 读取时忽略并清理，旧远端这两个目录的数据不删除但不再读取或参与同步，旧备份里的对应条目恢复时跳过并提示，其余分区照常恢复。最终同步分区固定为 4 项：插件、设置、技能、会话（默认开启插件与设置）。
- **移除远端状态与自动拉取**：删除 `state.autoPull`/`state.remoteStatus`、`POST /remote/check`、面板「远端状态 / 重新检查 / 自动拉取」相关 UI 以及自动拉取失败退避；拉取只能由面板预览确认或 `one_pack_sync` 手动发起。定时任务保留每天自动推送：`schedule.direction` 恒为 `push`，旧 state 的 `'pull'` 读取时归一为 `'push'`，`POST /schedule` 传 `direction:'pull'` 返回 `INVALID_SCHEDULE`；保留 `state.remote`（上次同步远端 commit）与上次同步信息。
- **移除敏感值放行设置**：删除高级设置里的「放行疑似密钥值」开关及 `state.allowSecrets`；技能中的疑似密钥值现在默认上传并仅提示，不再拦截或跳过；`.env`/`.key` 等密钥文件仍在硬排除清单内，settings 敏感字段仍脱敏。
- **状态/错误码/工具扩展**：state schema 2（新增 `schedule`；移除 `autoPull`/`remoteStatus`/`files` 与 `sections.agentInstructions`/`sections.agentPresets`，旧字段读取时忽略并清理）；新增 `one_pack_restore`，`one_pack_sync` 增加 `resolutions`，后台任务错误带 `backupId`/`detail`；`one_pack_setup` 移除 `allowSecrets`、不再接受 `files`（传入返回 `INVALID_FILES`），已移除的 agent 分区开关传入会被忽略；`POST /state` 不再接受 `autoPull` 与 `files`（传 `files` 返回 `INVALID_FILES`），`POST /remote/check` 已移除。
- **测试**：新增 `preview-pin`、`settings-redaction`、`deletion`、`backup`、`baseline`、`pack` 等测试，删除已移除分区对应的 `new-sections`；扩展 `integration`（应用失败回滚、备份根不可写、推送后备份与无变更不备份、推送备份失败降级、真实 DSH 服务代理行/插件的普通字段快照与恢复、旧备份里的已移除分区条目跳过并提示、备份视图携带 `direction`/`commitSha` 与 push 历史 `backupId` 关联）、`client-p0-p1`（记录区并排布局与等高、备份 10 条/历史 10 条上限、备份-历史关联 chip 与悬停/点击双向高亮、成对行默认不铺底色、历史状态 chip 合并与正常备份不再占状态 chip、最近历史过滤两类推送专属 warning、推送备份标签与文案、无远端状态/自动拉取 UI、无工作区目录登记、无代理分区 UI）、`host`（移除 `POST /remote/check`、`/state` 忽略 `autoPull`、传 `files` 返回 `INVALID_FILES`、`POST /schedule` 拒绝 `direction:'pull'`、`/sections` 仅 4 项）、`auto-sync`（不再暴露自动拉取入口，旧 state 字段、已移除分区与 `direction:'pull'` 归一/清理；推送专属 warning 只在推送时提示、不写入最近历史，旧 history 读取也过滤；`status.backups` 保留最近 10 条）、`schedule`（定时只推送）、`structure` 等；`npm test` 共 181/181 通过，`npm pack --dry-run` 校验新模块随 `lib/` 发布且不含已移除分区模块。
- **文档**：README/DESIGN/CHANGELOG/locale 中英同步，补充冲突选择、删除语义、备份恢复（含推送后备份）、记录区并排布局与备份-历史关联、工作区文件与代理分区移除及兼容策略、手动拉取与未同步范围；明确远端删除永不删本机、疑似密钥值默认仅提示；明确不同步 MCP、systemPrompt/planMode、link 插件、plugin data、`cordis.patch.yml`。

## 0.6.1

- **拉取不再有「强制覆盖」选项**：`force` 只服务于 push 对远端的保护（远端比上次同步新、大删除护栏）。拉取本来就不做强制覆盖，预览却会因为随便一条告警就显示「强制执行（忽略远端领先警告）」勾选项——勾了也不生效。现在 pull 的预览/执行一律忽略 `force`，面板只在 push 时显示该勾选项、也不再向服务端发送 `force`；`one_pack_sync` 的参数说明注明「仅 push 生效，pull 忽略」。
- 测试：`integration.test.mjs` 断言 pull 预览传 `force` 仍按非强制计划生成、执行同样忽略；`structure.test.mjs` 静态锁定拉取对话框不出现强制覆盖选项。

## 0.6.0

从 [xiajiajun516/dsh-config-manager](https://github.com/xiajiajun516/dsh-config-manager) 对标借来的六道数据完整性与可恢复性护栏；远端布局向后兼容，旧版本 One Pack 拉新备份不受影响。

- **会话撕裂保护**：导出会话日志时二次核对大小/修改时间，正在被宿主追加写入的会话整单元跳过并告警（`summary.skippedUnstable`）。此前拷走半帧会让两台机器各自以为同步成功、尾部消息却永久消失。
- **删除墓碑**：新增远端 `devices/<设备ID>/sessions/_tombstones.json`。本机删掉的会话不会再被别的设备备份「复活」；会话重新出现则自动撤碑（上限 5000 条）。该文件参与 push 但不参与增量清理。
- **同步互斥**：面板、agent 工具、定时推送共用一道闸，撞车时返回 `SYNC_BUSY`（不再是两个任务互相踩远端提交）；定时任务遇到手动同步在跑会自动让路。`GET /status` 新增 `syncBusy`。
- **大删除护栏**：一次推送若会删掉本设备远端备份里超过 30%（且基数 >10 个）的文件，预览给出 `MASS_DELETION` 告警、执行需要 `force`，否则报 `REMOTE_MASS_DELETE`。防的是「本机目录暂时不可达导致枚举为空 → 把云端备份清空」。
- **基线收养自愈**：本机没有同步记录（重装、换 profile 目录、state.json 丢失）而远端已有本设备备份时，直接收养为基线继续推送并记 `BASELINE_ADOPTED`，不再永久要求 force；确实存在本机基线却落后远端时仍要求 force。
- **敏感值形状扫描**：除了原来的字段名脱敏，技能与工作区文件现在会按「值的形状」扫 `sk-…` / `ghp_…` / `github_pat_…` / `AKIA…` / JWT / PEM 私钥 / `Bearer …`，命中的文件默认**不上传**并告警；确认安全可用 `one_pack_setup {allowSecrets:{skills,files}}` 放行。判定刻意保守：`${VAR}`、`<your-token>`、`***`、`sk-xxxx`、连续字母表等占位符不误报。
- **跨机路径重定基**：清单里记下导出机的 `sourceHome`，还原时把项目目录前缀换成本机 home（命中真实目录才采用），不再退回「随便挑一个可用工作区」。
- **按历史版本恢复**：可以列出本设备在远端的提交历史（`GET /api/history/remote`）并从中任意一次备份拉回（`pull` 传 `ref`），误同步不再只能靠本地 backups 兜底。
- 测试：新增 `test/guard.test.mjs`（撕裂/墓碑/并发/大删除/收养/keepOnPush）、`test/secret-scan.test.mjs`（七类规则命中 + 占位符豁免 + 分区接入）、`test/rebase.test.mjs`（跨机重定基）。

## 0.5.3（未单独发布，随 0.6.0 一起上线）

- 拉取计划「拉取来源」下拉去重：远端设备列表里的本机条目与「本设备」是同一来源，现在合并为一项「本设备（设备名） · 备份时间」，其他设备各自成项；远端只有本机备份时「最新备份（所有设备）」同样隐藏（latest≡self）。服务端把 `self` 解析成真实设备 id 回传时，选择框仍正确选中合并后的本机项
- 主界面明确「多设备」亮点：副标题改为「每台设备独立备份，换机可任选来源一键还原」（zh/en 同步）；亮点文案只放副标题，不在同步列另加提示行，避免右列拉高、左列分区开关被拉散
- 测试：`structure.test.mjs` 新增静态断言，锁定下拉去重逻辑与 zh/en 文案键的存在

## 0.5.2（未单独发布，随 0.6.0 一起上线）

- 自动推送失败提醒可点击消除：定时开关下方的橙色告警右侧新增「×」，点击只清除提醒文本（保留 `lastRunAt`/lastOk，不会当天立即重推）；`POST /schedule` 新增 `{clearError:true}` 白名单字段
- 拉取会话后不再需要盲目重启：拉取真正改动/挂载过会话时 `applied.restartRequired` 为 true，面板弹出「立即重启」对话框（实际是刷新界面即可显示新会话；attach 走宿主 workspaceRegistry 实时挂载）；拉取按钮副标题同步加上「拉取会话后需刷新界面或重启 DSH 才会显示新会话」
- 重启对话框与结果文案更新：说明点「立即重启」重新加载界面通常即可，若仍无效再关闭重开 DSH（zh/en 同步）

## 0.5.1

GitHub 账号改名 `Zhang-Eli` → `wzvx`，把署名与仓库链接全部跟上（无功能改动）。

- 面板页脚：`Developed by wzvx`，头像与主页链接改为 `https://github.com/wzvx`，「反馈问题」指向 `wzvx/dsh-one-pack/issues`
- `package.json` 的 repository / homepage / bugs 三处 URL、README 的 clone 地址与 License 署名、DESIGN 与 docs/DEVELOPMENT 的仓库行同步更新
- `git remote origin` 改指 `https://github.com/wzvx/dsh-one-pack.git`；旧地址 GitHub 侧 301 跳转，历史 clone 仍可用
- CHANGELOG 历史条目里的旧 handle 作为发布记录保留原文

## 0.5.0

多设备同步：仓库按设备命名空间隔离，换机不再互相覆盖。

- 远端布局升级为 `devices/<设备ID>/` 命名空间（根目录保留设备索引 `one-pack.json` schema 2 与 README）；每台设备只写自己的命名空间，其他设备的数据不受影响
- 拉取可选择来源设备（工具参数 / 面板下拉）：`self`（默认，只看本设备备份，无备份时预览为空数据而不是误拉别人的）、`latest`（所有设备中最新一次备份）、或指定设备 id；执行结果与历史记录都写明来源设备
- Push 冲突判定只看本设备命名空间：其他设备更新不再阻塞本机推送；本设备远端备份比本机记录新时才要求 force
- 首次多设备 Push 自动迁移旧版单设备布局：旧数据一次性复制进其原设备命名空间并删除根目录旧文件，README 设备表列出全部设备
- 面板：拉取预览出现「拉取来源」选择器；最近历史条目带设备/来源标签；无数据的拉取预览禁用确认按钮
- 测试：A↔B 双设备往返 + 互不覆盖、旧布局迁移后回拉、空远端/仅他人备份的预览与执行行为

## 0.4.8

- 文档版本：README 改为面向使用者的 7 章结构（它是什么 / 效果预览 / 快速开始 / 设计取舍 / 卸载与回滚 / 常见问题 / License），
  使用新 banner 与最新面板截图，移除开发者向章节与页脚链接
- 同步到 npm 页面（npm 展示发布时打包的 README）
- 无代码变更

## 0.4.7

- 默认统一使用 classic token：Token 区说明精简为一行「需要仓库读写权限；仅在访问私有仓库时需要」，不再介绍 fine-grained token 的勾选方式
- README 的生成步骤改为 classic token（生成页已预填 `repo`）一步到位
- `one_pack_setup` 工具说明同步改为 classic token / `repo` 权限

## 0.4.6

- 移除 Token 时同时清理所有 token 别名（`ONE_PACK_GITHUB_TOKEN` 与旧的 `GITHUB_TOKEN`），避免回退到权限不足的旧 token 导致「已连接」却推送 404
- 移除后面板明确显示「未连接」，并保留已保存的仓库名提示「填写 Token 后自动重连」；推送/拉取按钮与自动推送开关在无 token 时不可用
- 移除成功后立即清掉上次同步的错误提示，并刷新状态
- 测试：新增 DELETE /token 清理全部别名、`clearToken()` 清空回退引用的用例

## 0.4.5

- 后台同步在右上角有明确提示：推送中… / 拉取中…（带 spinner），不再是笼统的「后台同步中」
- 切到其它页面再回到 One Pack 时，会从 `status.activeJob` 恢复提示并继续轮询；任务完成后照常刷新最近历史、弹出结果
- 最近历史仍在同步完成后才写入（两段式 preview → 后台执行，执行完成才有记录）
- 测试：host status 断言 `activeJob` 字段

## 0.4.4

- 插件条目跨机匹配更准确：同步时除了 entryId，还会记录并比对 `moduleName`；升级/重装后 entryId 变化不再误报「本地没有插件条目」
- 只有在本机确实找不到（entryId 与 moduleName 都不匹配）时才提示一次，并说明「安装/更新对应插件后一般会自动出现」
- 拉取预览明细里超长说明会正常换行，不再把左侧标题挤成竖排
- 测试：新增 entryId 变化但 moduleName 一致时的匹配/启停用例

## 0.4.3

拉取预览明显更快：内容没变的会话不再下载。

- `planPull` 增加本地快速路径：先算本地会话 body 的 sha256，与远端索引 `sessions/_index.json` 里的 `bodySha` 一致（只是头帧 cwd 不同）时直接判定「跳过」，完全不请求远端 blob
- 之前每个远端会话都要串行发一次 GitHub blob GET，20+ 个会话就是 20+ 次往返；现在正常情况下拉取预览只需读一次索引
- 附件计划在快速路径下改为从本地会话引用收集（body 相同，引用也相同）
- 测试：新增「body 一致时不读取远端会话」用例

## 0.4.2

已归档的会话不再参与同步。

- Push 导出时跳过 `workspace.json` 里 `global.archivedSessionIds` 记录的所有会话（索引里的 sessions/projects 与远端文件都不再包含它们），并提示「已跳过 N 个已归档会话」
- Pull 规划时同样跳过本机已归档的会话：本机归档过的会话不会被远端版本重新拉回来
- 已归档会话的附件也不会再被导出（附件按导出会话的引用收集）
- 测试：新增归档会话的 export 跳过 / pull 跳过用例

## 0.4.1

丢弃未执行的预览计划，不再留下「有未执行的计划」小黄条。

- 右上角的「有未执行的计划」提示现在可以点击：点击即丢弃这份预览（不会改动远端），并立即刷新状态
- 关闭预览对话框（取消 / Esc / 点遮罩）时自动丢弃对应预览 token，不再把计划留在 host 内存里
- 面板发现存在未执行计划时，每 30 秒刷新一次状态；10 分钟过期后提示自动消失
- 新增 `POST /sync/discard`（可带 `token` 只丢一条，不带则清空）与 `engine.discardPreview()`

## 0.4.0

拉取会话后自动导入工作区、同步改为后台任务、需要时提示重启。

- 会话导入：Pull 不再只是把 `session.v4.jsonl.zstd` 落盘，还会把会话挂到对应工作区；内容已一致而被 skip 的会话也会补挂，修复「拉取后工作区里看不到新会话」的问题。拉取结果会提示「已导入 N 个会话到工作区」
- 后台同步：确认执行后立即返回并继续在后台跑，面板顶部显示「后台同步中」chip，可以正常使用 DSH；完成/失败后用 toast 提示，不再整个界面卡在「推送中/拉取中」
- 重启提醒：Pull 落地内容需要重启才生效时弹窗（立即重启 / 好的）；「立即重启」会重新加载页面，仍不生效时请从应用菜单重启 DSH
- 新增路由 `POST /sync/start`、`GET /sync/job?id=`、`POST /restart`；host 内存任务表保留最近 20 个任务
- host 侧新增 `engine.startJob()/getJob()/listJobs()`；sessions 分区新增 `import` 计数与补挂逻辑
- 测试：新增后台任务、重启路由、skip 会话补挂用例

## 0.3.3

统一同步分区的分隔线，补齐卡片空白。

- 修复最后一行「会话」下方缺少虚线的问题：现在四行都有相同的分隔线
- 左侧同步分区会撑满卡片高度，不再在「会话」下方留出一片空白
- 自动推送区域去掉多余的分隔线，右侧层级更干净

## 0.3.2

暂时隐藏「工作区文件」分区。

- 面板的同步分区只显示 插件 / 设置 / 技能 / 会话 四项（计数也改为 x/4），工作区文件不再出现在界面上
- host 侧实现完整保留：`files` 分区、`state.files` 字段、`POST /state` 的 files 参数、`files/_index.json` 同步逻辑与相关测试都不动，之后调整交互时可直接放出
- 已开启该分区的旧配置仍保存在 state 里，恢复显示后继续生效

## 0.3.1

修复定时推送开关点了没反应的问题。

- 根因：`normalizeStatus` 只挑选已知字段返回，漏掉了 `schedule`，所以后端已保存 `enabled:true`，面板每次刷新仍按关闭渲染。现在 status 会带上 `schedule`，开关状态与时间框即时生效
- 切换开关/修改时间后仍会重新拉取 status，失败时在开关下方显示错误原因

## 0.3.0

按反馈继续精简面板，并加入每天定时自动推送。

- 去掉「已就绪，可以推送或拉取」提示行（按钮本身就是信号），只在尚未连好时显示警告
- 5 个同步分区从卡片底部整行移到左侧「连接」列、换 Token 操作下方，右侧只保留推送/拉取按钮，两侧高度更均衡
- 新增**定时推送**：默认每天 18:00 自动推送一次，可在同步区开关并调整时间（本地时间，DSH 运行时每 30 秒检查；当天已跑过不重复，过点后启动会补跑一次）
- 定时同步结果写入 state（`schedule.lastRunAt/lastOk/lastError`）并在面板显示失败原因；没有变更的定时推送不产生提交
- 面板底部新增「反馈问题」链接与「Developed by Zhang-Eli」署名（头像来自 GitHub，加载失败自动隐藏）
- 新增 `POST /one-pack/api/schedule`；`GET status` 返回 `schedule`；工具 `one_pack_status` 文本包含定时同步状态
- 新增 5 个 i18n 键，zh/en 各 185 键保持一致；新增 `lib/schedule.mjs` 与 7 个定时相关测试

## 0.2.5

修复点击「历史告警」后面板整片黑屏、无法返回的问题。

- 根因：告警在数据层是 `{ code, message }` 对象，历史展开块把对象直接交给 React 渲染，触发 `Objects are not valid as a React child`，整棵面板树被卸载，右侧只剩黑底。现在按 `code: message` 文本渲染，悬停提示也用 message
- 新增面板级错误边界：即使某个组件渲染出错，也只显示一张带错误信息和「重试」按钮的卡片，不再拖垮整个应用
- 新增 i18n 键 `panelError`，zh/en 各 180 键保持一致

## 0.2.4

按使用反馈收紧面板，只保留实际会用的操作。

- 连接区去掉「在 GitHub 打开」与「手动填写仓库」；已连接时只剩仓库名、设备与「更换 Token / 移除 Token」（未建仓时显示「创建私有仓库」）
- 「更换 Token」展开后是一行输入框 + 「生成新 Token ↗」直达 GitHub 生成页，不再显示长说明
- 修复推送/拉取按钮在纵向布局里被 flex 撑到 160px 高的问题，现在按内容高度紧凑排列，两侧不再出现大片空白
- 同步分区并入 hero 卡底部的整行区域，去掉独立卡框与每项说明小字，只留开关、名称与默认标记
- 最近历史的告警数量改为可点击按钮：点击展开该次同步的完整告警文本，悬停也有提示
- 历史每条摘要从「文件 N / 删除 N」改为本次同步涉及的分区列表（如「分区：插件、设置」）
- 新增 3 个 i18n 键，zh/en 各 179 键保持一致

## 0.2.3

面板重设计：主界面只保留「连接 + 同步」「同步内容」「最近历史」，去掉重复的状态卡和仓库/分支表单。

- 顶部一张 hero 卡：左侧是连接状态（已连接时只显示仓库名和「更换 Token / 移除 / 手动填写仓库」等文字操作），右侧是推送/拉取两个主按钮与上次同步信息
- 首次使用只有一个输入框：保存一次 Token 后自动创建私有同步仓库；分支、仓库、保存配置等字段默认隐藏，收进「手动填写仓库」
- 独立状态卡与同步卡合并，不再重复展示仓库/分支/设备；分区开关改为两列紧凑网格
- 新增连接区 i18n 文案，zh/en 各 176 键保持一致

## 0.2.2

真机同步复核时发现的三个问题：重复推送会产生空提交、链接安装的插件会被带到别的机器、会话分区 index 带时间戳。

- Push 现在按内容哈希对比远端，只上传真正变化的文件；没有任何变化时直接抛 `NOTHING_TO_SYNC`，不再产生空提交。比较基准是 One Pack 自己写在 `one-pack.json` 里的 sha256（Git 树的 blob sha 是 SHA-1，直接比较会把每个文件都误判成已变更）
- 各分区 payload 移除 `updatedAt` 等易变时间戳（会话条目仍保留基于 mtime 的时间），同样的本机状态总是得到同样的字节，preview 能正确显示「不变」
- plugins 分区不再导出无法在其它机器复现的 bundle：`link:` / `file:` / `workspace:` 安装的包，以及 One Pack 自身（未发布前无法从 npm 装回）。导出的包只保留可复现的 npm 规格，其余以 warning 列出
- pull 端对远端遗留的链接安装条目同样跳过并给出 warning，而不是尝试安装一个本机不存在的路径
- 集成测试新增「二次推送幂等」与「不可复现 bundle 被过滤」断言
- 真机验证：`Zhang-Eli/dsh-one-pack-sync` 首次 push/pull 成功（commit `aa6eb79`），修复后同一状态再次 preview push 显示 0 变更

## 0.2.1

修复 0.2.0 刷新/热更新后侧栏入口消失的问题。

- client 半边不再使用页面级 `__DSH_ONE_PACK_CLIENT_LOADED__` 标志。该标志会让模块加载器在 HMR 失效重载（invalidated，随后以新 revision URL 重新执行）时认为「脚本已执行但未注册」，从而把面板从运行中的页面移除
- 改为只忽略 `duplicate factory registration` 这一种重复注册错误（双份插入时避免拖垮 web boot），其它加载错误继续抛出
- 新增回归断言：client.js 不得出现页面级标志、必须容忍重复注册错误；离线冒烟覆盖「重复求值」与「HMR 重注册」两条路径

## 0.2.0

配置更省事：不用再手动去 GitHub 建仓、填 owner/repo。

- 面板 Token 区新增「生成 Token ↗」按钮，直达 GitHub 预填 `repo` scope 的 token 生成页
- 保存 token 后若尚未配置仓库，自动在 token 所属账号下创建（或复用）私有同步仓库 `dsh-one-pack-sync`，并写回仓库配置
- 仓库行新增「自动创建私有仓库」按钮，可随时手动触发
- 新增 `POST /one-pack/api/repo/auto` 与 `ensureSyncRepo()`；`one_pack_setup` 新增 `createRepo` 参数
- 自动建仓遇到 401/403 时返回可操作的权限提示（classic 需要 `repo`，fine-grained 需要 `Administration: write`）
- 新增 `test/repo.test.mjs`（建仓/复用/权限/写回 state）共 7 项，测试总数 42

## 0.1.0

首个版本。

- 五个可独立开关的同步分区：`plugins`、`settings`、`skills`、`sessions`、`files`
- GitHub 仓库作为同步后端：Git Data API 一次同步一个原子 commit；空仓库自动种子提交
- 两段式 preview → execute，preview token 10 分钟有效、一次性
- Pull 前自动备份到 `$DSH_HOME/one-pack/backups/`
- settings 分区只导出显式用户覆盖，敏感字段递归脱敏
- sessions 分区支持 zstd 多帧会话、跨机 cwd 重写、body 前缀比较、分叉另存、附件内容寻址还原
- Web UI：侧栏入口 + 主面板（仓库/token/分区开关/预览确认/历史）
- Agent 工具：`one_pack_status`、`one_pack_sync`、`one_pack_setup`
