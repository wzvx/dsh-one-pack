// dsh-one-pack — Web (client) half.
/**
 * One Pack panel: package a DSH environment into a GitHub repository and
 * restore it on another machine / profile.
 *
 * The plugin registers a sidebar entry plus its keyed main panel. The panel is
 * a thin HTTP client over /one-pack/api/* (see DESIGN.md §6): it shows sync
 * status, edits repo/branch/token, toggles the four sync sections, runs the
 * two-phase preview -> execute flow (Push / Pull) and lists recent history.
 * No host internals are touched here and only `react` is required.
 */

// A client bundle may execute more than once in one page. The module loader
// keys factories by id and throws on a duplicate registration — but it also
// invalidates the factory before an HMR reload re-executes the bundle at a new
// revision URL. A page-level flag would swallow that re-execution too (the
// loader then reports "loaded without registering" and drops the panel from the
// live page), so only the duplicate-registration error itself is tolerated.
try {
window.__ModuleLoader__.load({
  id: 'dsh-one-pack',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const NS = 'dsh-one-pack'
    const API_BASE = '/one-pack/api/'
    const TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=repo&description=One%20Pack%20sync'
    // Author / feedback links shown at the foot of the panel.
    const REPO_URL = 'https://github.com/wzvx/dsh-one-pack'
    const ISSUES_URL = REPO_URL + '/issues'
    const AUTHOR_NAME = 'wzvx'
    const AUTHOR_URL = 'https://github.com/' + AUTHOR_NAME

    function openTokenPage() {
      window.open(TOKEN_URL, '_blank', 'noopener,noreferrer')
    }

    /* ------------------------------------------------------------------ */
    /* Sections                                                            */
    /* ------------------------------------------------------------------ */

    // 分区顺序与后端 lib/state.mjs 的 SECTIONS 保持一致。
    const SECTION_ORDER = ['plugins', 'settings', 'skills', 'sessions']
    const DEFAULT_SECTIONS = {
      plugins: true,
      settings: true,
      skills: false,
      sessions: false,
    }
    const SEC_META = [
      { name: 'plugins', label: 'secPlugins', desc: 'secPluginsDesc' },
      { name: 'settings', label: 'secSettings', desc: 'secSettingsDesc' },
      { name: 'skills', label: 'secSkills', desc: 'secSkillsDesc' },
      { name: 'sessions', label: 'secSessions', desc: 'secSessionsDesc' },
    ]
    // 后端会随错误返回的错误码 → 本地化文案 key（优先于服务端 message）。
    const ERROR_MESSAGE_KEYS = {
      BACKUP_FAILED: 'errorBackupFailed',
      BACKUP_VERIFY_FAILED: 'errorBackupVerifyFailed',
      PULL_FAILED_ROLLED_BACK: 'errorPullFailedRolledBack',
      PULL_ROLLBACK_FAILED: 'errorPullRollbackFailed',
      PREVIEW_STALE: 'errorPreviewStale',
      REMOTE_CHANGED: 'errorRemoteChanged',
      PIN_STALE: 'errorRemoteChanged',
      RESTORE_FAILED: 'errorRestoreFailed',
      RESTORE_CONFLICT: 'errorRestoreConflict',
      INVALID_RESOLUTION: 'errorInvalidResolution',
      REMOTE_AHEAD: 'errorRemoteAhead',
    }

    /* ------------------------------------------------------------------ */
    /* i18n — flat dictionaries, zh fallback                               */
    /* ------------------------------------------------------------------ */

    const ZH = {
      nav: 'One Pack',
      title: 'One Pack',
      subtitle: '把插件、设置、技能、会话打包同步到 GitHub；每台设备独立备份，换机可任选来源一键还原。',
      refresh: '刷新',
      refreshBusy: '刷新中…',
      retry: '重试',
      panelError: '面板渲染出错：{message}',
      loading: '加载中…',
      loadFailed: '加载失败',
      save: '保存',
      saving: '保存中…',
      cancel: '取消',
      close: '关闭',
      dismiss: '关闭',
      ok: '成功',
      failed: '失败',
      never: '从未同步',
      notConfigured: '未配置',
      saved: '已保存',

      statusTitle: '状态',
      statusPending: '有未执行的计划',
      statusPendingHint: '点击丢弃这份未执行的预览计划（不会改动远端）',
      pendingDiscarded: '已丢弃未执行的计划',
      statusRepo: '仓库',
      statusBranch: '分支',
      statusDevice: '设备',
      statusToken: 'Token',
      statusLastSync: '最近同步',
      statusRemote: '远端',
      statusNoDevice: '未知设备',
      statusRepoInvalid: '仓库格式无效，请填写 owner/repo 或仓库地址。',
      statusTokenSet: '已保存',
      statusTokenUnset: '未设置',
      statusRemoteCommit: '远端提交 {sha}',
      repoEmpty: '未设置仓库',

      configTitle: '仓库与凭据',
      configHint: 'Token 只保存在 Host，面板不会回显明文。',
      repoLabel: '仓库',
      repoPlaceholder: 'owner/repo 或 GitHub 仓库地址',
      branchLabel: '分支',
      branchPlaceholder: 'main',
      configSave: '保存配置',
      repoRequired: '请先填写仓库。',
      repoSaved: '仓库配置已保存',
      configSaveFailed: '保存配置失败',
      tokenLabel: 'GitHub Token',
      tokenPlaceholder: 'ghp_… / github_pat_…',
      tokenSave: '保存 Token',
      tokenEdit: '更换 Token',
      tokenDelete: '移除 Token',
      tokenDeleteConfirm: '确认移除',
      tokenRemoveHint: '移除后需要重新填写才能同步。',
      tokenRequired: '请先填写 Token。',
      tokenSaved: 'Token 已保存',
      tokenRemoved: 'Token 已移除',
      tokenSaveFailed: 'Token 操作失败',
      tokenHint: '需要仓库读写权限；仅在访问私有仓库时需要。',
      tokenGenerate: '生成 Token ↗',
      tokenGenerateNew: '生成新 Token ↗',
      tokenInvalid: 'Token 无效或已过期，请重新生成后保存。',
      repoAutoCreate: '自动创建私有仓库',
      repoAutoCreating: '创建中…',
      repoAutoHint: '保存 Token 后可一键在该账号下创建私有同步仓库，无需手动建仓。',
      repoAutoCreated: '已创建私有仓库 {repo} 并设为同步仓库',
      repoAutoExisting: '已使用现有私有仓库 {repo}',
      repoAutoFailed: '自动创建仓库失败',
      connTitle: '连接',
      connSyncTitle: '同步',
      connHintFirst: '只需填写一次 GitHub Token；保存后会自动创建私有同步仓库。',
      connSave: '保存并创建仓库',
      connConnected: '已连接',
      connDisconnected: '未连接',
      connSavedRepo: '已保存的仓库 {repo}，填写 Token 后自动重连。',
      connNoRepo: '尚未创建同步仓库',
      connCreateRepo: '创建私有仓库',
      connCreating: '创建中…',
      connAdvanced: '手动填写仓库',
      connAdvancedClose: '收起',
      connAdvancedHint: '仅在需要指定已有仓库时使用，一般无需修改。',
      connOpenRepo: '在 GitHub 打开',
      connLastSync: '上次同步',
      connReady: '已就绪，可以推送或拉取。',
      scheduleLabel: '自动推送',
      scheduleHint: '每天 {time} 自动推送一次（DSH 运行时生效）。',
      scheduleError: '定时设置保存失败',
      scheduleDismiss: '消除提醒',
      bgRunning: '后台同步中…',
      bgPushing: '推送中…',
      bgPulling: '拉取中…',
      bgStarted: '已在后台开始{action}，可以继续使用 DSH，完成后会在这里提示。',
      bgFailed: '后台同步失败',
      actionPush: '推送',
      actionPull: '拉取',
      importedSessions: '已导入 {count} 个会话到工作区',
      restartTitle: '需要重启才能生效',
      restartBody: '本次同步改动了插件、设置或会话。点「立即重启」会重新加载界面；若仍有内容（比如新会话）没出现，请关闭并重新打开 DSH。',
      restartNow: '立即重启',
      restartLater: '好的',
      feedback: '反馈问题',
      developedBy: 'Developed by',
      connDevice: '设备 {device}',
      connTokenStored: 'Token 已保存，明文只存放在 Host。',

      sectionsTitle: '同步分区',
      sectionsHint: '打开的分区会被打包上传；关闭的分区不会出现在包里。',
      sectionsEnabled: '已启用 {on}/{total}',
      sectionsLoadFailed: '分区信息读取失败',
      sectionUpdateFailed: '分区开关保存失败',
      sectionDefault: '默认',
      secPlugins: '插件',
      secPluginsDesc: '已安装插件与启停状态',
      secSettings: '设置',
      secSettingsDesc: '显式覆盖的配置项（敏感值已脱敏）',
      secSkills: '技能',
      secSkillsDesc: 'DSH_HOME/skills 下的技能文件',
      secSessions: '会话',
      secSessionsDesc: '会话记录与引用附件',

      syncTitle: '同步',
      syncPush: '推送',
      syncPull: '拉取',
      syncPushDesc: '把本机打包内容提交到远端仓库',
      syncPullDesc: '从远端仓库还原到本机，覆盖前会先备份',
      syncPullRestartNote: '拉取会话后需刷新界面或重启 DSH 才会显示新会话',
      syncPreviewing: '正在生成计划…',
      syncPreviewFailed: '生成同步计划失败',
      syncNeedConfig: '先配置仓库和 Token 才能同步。',
      syncPreviewRetry: '重新生成计划',

      previewTitlePush: '推送计划',
      previewTitlePull: '拉取计划',
      previewItems: '明细',
      previewItemsEmpty: '计划中没有明细项',
      previewAdded: '新增',
      previewUpdated: '更新',
      previewDeleted: '删除',
      previewSkipped: '跳过',
      previewItemsCount: '明细项',
      previewWarnings: '警告',
      previewWarningsNone: '没有警告',
      previewBytes: '总大小',
      previewSummary: '摘要',
      previewExpires: '计划有效至 {time}',
      previewForce: '强制执行（忽略远端领先警告）',
      previewConfirmPush: '确认推送',
      previewConfirmPull: '确认拉取',
      previewCancel: '取消',
      previewTokenMissing: '计划凭据缺失，请重新生成计划。',
      previewRunning: '执行中…',
      previewFailed: '执行失败',
      previewOk: '同步成功',
      previewCommit: '提交 {sha}',
      previewExpiredHint: '计划可能已过期，必要时重新生成。',
      remoteAheadHint: '远端比本机更新，已按强制模式重新生成计划，请确认后再次执行。',
      restartRequired: '部分更改（如拉取的会话）需刷新界面或重启 DSH 才会生效。',
      previewEmptyPlan: '这次没有需要同步的内容。',
      previewNothingToPull: '本机与拉取来源内容一致，无需拉取。',
      previewSkippedHint: '另有 {n} 项内容一致，已跳过。',

      historyTitle: '最近历史',
      historyHint: '最多显示最近 10 条',
      historyEmpty: '还没有同步记录',
      historyFailed: '历史读取失败',
      historyWarnings: '{n} 条警告',
      historySections: '分区：{list}',
      listSep: '、',
      historyCommit: '提交 {sha}',
      historyBackupLink: '已生成备份',
      historyBackupLinkTitle: '本次同步已生成备份 {id}；点击与备份行联动高亮',
      historyPushOk: '推送成功',
      historyPullOk: '拉取成功',
      historyPushFail: '推送失败',
      historyPullFail: '拉取失败',
      historyDirectionPush: '推送',
      historyDirectionPull: '拉取',
      historyError: '错误',
      pullSourceLabel: '拉取来源',
      pullSourceSelf: '本设备',
      pullSourceSelfNamed: '本设备（{name}）',
      pullSourceLatest: '最新备份（所有设备）',
      pullVersionLabel: '备份版本',
      pullVersionLatest: '最新（默认）',
      historyDeviceName: '设备 {name}',
      historySourceName: '来源 {name}',

      previewConflicts: '冲突',
      previewConflictsHint: '默认保留本机；可逐项选择保留本机或使用远端。',
      previewConflictKeepLocal: '保留本机',
      previewConflictUseRemote: '使用远端',
      previewConflictAllLocal: '全部保留本机',
      previewConflictAllRemote: '全部使用远端',
      previewConflictSideLocal: '本机',
      previewConflictSideRemote: '远端',
      previewConflictBothChanged: '双方都改过',
      previewConflictLocalChanged: '仅本机改过',
      previewConflictRemoteDeleted: '远端已删除',
      previewConflictLocalDeleted: '本机已删除',
      previewConflictOther: '内容不同',
      previewConflictTruncated: '仅显示前 {shown} 项，共 {total} 项冲突',
      previewConflictRemoteBlocked: '远端已删除，不能选择使用远端',
      previewConflictMirrorOffHint: '本机文件不会自动删除；请保留本机或手动删除。',
      previewConflictDeletedSide: '已删除',
      previewConflictChangedSide: '已改动',
      previewPinCommit: '远端锚点 {sha}',
      previewPinBase: '基线锚点 {sha}',
      previewBaselineRevision: '基线版本 {rev}',
      previewManual: '需手动处理',
      previewManualHint: '以下项不会自动写入，仅列出名称/路径。',
      previewManualMissing: '远端有、本机缺少（{n}）',
      previewManualPreserved: '本机保留、远端没有（{n}）',
      previewManualEmpty: '无',
      previewSkippedBySource: '按来源跳过',
      previewSkippedBySourceHint: '共跳过 {n} 项；以下仅列出路径与原因。',
      previewSkippedBySourceEmpty: '无',
      previewDeletions: '远端已删除（本机保留）',
      previewDeletionsHint: '共 {n} 项；本机文件不会自动删除，如需删除请手动操作。',
      previewDeletionsEmpty: '无远端删除',
      previewReasonRemoteDeleted: '远端已删除',
      previewReasonLocalChanged: '本机已修改',
      previewReasonBothChanged: '双方都修改',
      previewReasonSecrets: '疑似密钥值',
      previewReasonProtected: '受保护或已排除',

      backupsTitle: '最近备份',
      backupsHint: '拉取覆盖前与推送成功后会自动备份，可从任意备份恢复',
      backupsRefresh: '刷新备份',
      backupsEmpty: '还没有备份',
      backupsLoadFailed: '备份读取失败',
      backupsLoading: '读取备份中…',
      backupRestore: '恢复',
      backupRestoreAria: '从备份 {id} 恢复',
      backupDevice: '设备 {name}',
      backupFiles: '{n} 个文件',
      backupHasSettings: '含设置',
      backupHasPlugins: '含插件',
      backupFailed: '异常',
      backupOk: '正常',
      backupLegacy: '旧版备份',
      backupCorrupt: '已损坏',
      backupNotRestorable: '该备份不可恢复（旧格式或已损坏）',
      backupReasonPrePull: '拉取前备份',
      backupReasonPrePush: '推送备份',
      backupReasonPreRestore: '恢复前备份',
      backupReasonManual: '手动备份',
      backupHistoryLinkPush: '来自推送 {sha}',
      backupHistoryLinkPull: '来自拉取',
      backupHistoryLink: '关联历史',
      backupHistoryLinkTitle: '备份 {id} 已关联到同步记录；点击与历史行联动高亮',

      restoreTitleUndo: '撤销本次拉取',
      restoreTitleBackup: '从备份恢复',
      restoreConfirmBody: '将使用备份 {id} 恢复本机文件；恢复前会再次备份当前状态。',
      restoreConfirmBodyUndo: '将把本机恢复到拉取前的备份 {id}；拉取后新增或改动的文件可能被覆盖。',
      restoreConfirm: '确认恢复',
      restorePreviewing: '正在检查恢复内容…',
      restoreRunning: '恢复中…',
      restoreForce: '强制恢复（覆盖本机改动）',
      restoreForceHint: '备份中有文件与本机当前内容不同；确认后会覆盖本机这些文件。',
      restoreDone: '已从备份 {id} 恢复：{restored} 项，跳过 {skipped} 项',
      restoreDoneShort: '已恢复备份 {id}',
      restorePreviewCounts: '将恢复 {restored} 项，跳过 {skipped} 项',
      restoreConflictsTitle: '将覆盖的本机改动（{n}）',
      restoreErrors: '恢复时有 {n} 项未完成',
      restoreWarnings: '警告：',
      restoreFailed: '恢复备份失败',
      undoPullAction: '撤销本次拉取',
      undoPullActionAria: '撤销本次拉取（备份 {id}）',
      pullBackupInfo: '覆盖前备份：{id}',
      pullResultSuccess: '拉取完成，备份 ID：{id}',
      pullResultFailed: '拉取失败，可用备份 {id} 恢复',
      pullResultRolledBack: '拉取失败，已自动回滚到拉取前状态。',
      pullResultDismiss: '关闭',
      errorBackupFailed: '备份失败',
      errorBackupVerifyFailed: '备份校验失败',
      errorPullFailedRolledBack: '拉取失败，已自动回滚',
      errorPullRollbackFailed: '拉取失败且回滚失败，请从备份恢复',
      errorPreviewStale: '计划已过期，请重新生成计划',
      errorRemoteChanged: '远端已变化，请重新生成计划',
      errorRestoreFailed: '恢复备份失败',
      errorRestoreConflict: '本机文件与备份不一致，需要确认强制恢复',
      errorInvalidResolution: '冲突处理方式无效，请重新选择',
      errorRemoteAhead: '远端比本机更新，请重新生成计划',
      remoteAheadRePreview: '远端比本机更新，已停止执行；请重新生成计划并确认后再执行。',
      previewStaleRePreview: '计划已过期或远端已变化，请重新生成计划后再执行。',

      kindAdd: '新增',
      kindUpdate: '更新',
      kindDelete: '删除',
      kindSkip: '跳过',
      kindImport: '补挂',
      kindOther: '条目',

      errBadResponse: '响应格式不正确',
      errRequestFailed: '请求失败',
      errNetwork: '网络请求失败',
      errUnauthorized: '连接被拒绝（401/403）',
      errStatusLoad: '状态读取失败',

      justNow: '刚刚',
      minutesAgo: '{n} 分钟前',
      hoursAgo: '{n} 小时前',
      daysAgo: '{n} 天前',
      unknownTime: '未知时间',

      metricAdds: '新增',
      metricUpdates: '更新',
      metricDeletes: '删除',
      metricFiles: '文件',
      metricBytes: '大小',
      metricBundles: '插件包',
      metricPlugins: '插件',
      metricEntries: '配置项',
      metricSkills: '技能文件',
      metricSessions: '会话',
      metricAttachments: '附件',
      metricItems: '条目',
      metricCount: '数量',
      metricTotal: '合计',
      metricSkipped: '跳过',
      metricUnchanged: '未变化',
      metricActions: '操作',

      a11yDialog: '同步计划',
      a11yClose: '关闭对话框',
      a11yRefresh: '刷新',
      a11ySwitch: '切换分区',
    }

    const EN = {
      nav: 'One Pack',
      title: 'One Pack',
      subtitle: 'Pack plugins, settings, skills and sessions into GitHub; every device keeps its own backup, restore from any source.',
      refresh: 'Refresh',
      refreshBusy: 'Refreshing…',
      retry: 'Retry',
      panelError: 'Panel render error: {message}',
      loading: 'Loading…',
      loadFailed: 'Failed to load',
      save: 'Save',
      saving: 'Saving…',
      cancel: 'Cancel',
      close: 'Close',
      dismiss: 'Dismiss',
      ok: 'OK',
      failed: 'Failed',
      never: 'Never synced',
      notConfigured: 'Not configured',
      saved: 'Saved',

      statusTitle: 'Status',
      statusPending: 'A plan is waiting',
      statusPendingHint: 'Click to discard this unexecuted preview plan (the remote is untouched)',
      pendingDiscarded: 'Discarded the waiting plan',
      statusRepo: 'Repository',
      statusBranch: 'Branch',
      statusDevice: 'Device',
      statusToken: 'Token',
      statusLastSync: 'Last sync',
      statusRemote: 'Remote',
      statusNoDevice: 'Unknown device',
      statusRepoInvalid: 'Invalid repository, use owner/repo or a GitHub URL.',
      statusTokenSet: 'Stored',
      statusTokenUnset: 'Not set',
      statusRemoteCommit: 'Remote commit {sha}',
      repoEmpty: 'No repository yet',

      configTitle: 'Repository and credentials',
      configHint: 'The token lives on the Host only; this panel never echoes it back.',
      repoLabel: 'Repository',
      repoPlaceholder: 'owner/repo or a GitHub repository URL',
      branchLabel: 'Branch',
      branchPlaceholder: 'main',
      configSave: 'Save settings',
      repoRequired: 'Enter a repository first.',
      repoSaved: 'Repository settings saved',
      configSaveFailed: 'Failed to save settings',
      tokenLabel: 'GitHub Token',
      tokenPlaceholder: 'ghp_… / github_pat_…',
      tokenSave: 'Save token',
      tokenEdit: 'Replace token',
      tokenDelete: 'Remove token',
      tokenDeleteConfirm: 'Confirm removal',
      tokenRemoveHint: 'Sync stops working until a new token is stored.',
      tokenRequired: 'Enter a token first.',
      tokenSaved: 'Token saved',
      tokenRemoved: 'Token removed',
      tokenSaveFailed: 'Token operation failed',
      tokenHint: 'Needs repository read/write access; only private repositories require it.',
      tokenGenerate: 'Generate token ↗',
      tokenGenerateNew: 'Generate new token ↗',
      tokenInvalid: 'The token is invalid or expired. Please generate a new one.',
      repoAutoCreate: 'Create private repo',
      repoAutoCreating: 'Creating…',
      repoAutoHint: 'After saving a token you can create the private sync repository in one click — no manual GitHub setup.',
      repoAutoCreated: 'Created private repository {repo} and set it as the sync target',
      repoAutoExisting: 'Using existing private repository {repo}',
      repoAutoFailed: 'Failed to create the repository automatically',
      connTitle: 'Connection',
      connSyncTitle: 'Sync',
      connHintFirst: 'One GitHub token is all you need — the private sync repository is created automatically after saving.',
      connSave: 'Save and create repository',
      connConnected: 'Connected',
      connDisconnected: 'Not connected',
      connSavedRepo: 'Saved repository {repo} — save a token to reconnect.',
      connNoRepo: 'No sync repository yet',
      connCreateRepo: 'Create private repository',
      connCreating: 'Creating…',
      connAdvanced: 'Set repository manually',
      connAdvancedClose: 'Hide',
      connAdvancedHint: 'Only needed when pointing at an existing repository.',
      connOpenRepo: 'Open on GitHub',
      connLastSync: 'Last sync',
      connReady: 'Ready to push or pull.',
      scheduleLabel: 'Auto push',
      scheduleHint: 'Pushes once a day at {time} while DSH is running.',
      scheduleError: 'Could not save schedule',
      scheduleDismiss: 'Dismiss',
      bgRunning: 'Syncing in background…',
      bgPushing: 'Pushing…',
      bgPulling: 'Pulling…',
      bgStarted: 'Started {action} in the background — you can keep using DSH; you will be notified here when it finishes.',
      bgFailed: 'Background sync failed',
      actionPush: 'push',
      actionPull: 'pull',
      importedSessions: 'Imported {count} session(s) into the workspace',
      restartTitle: 'Restart needed to apply changes',
      restartBody: 'This sync changed plugins, settings, or sessions. “Restart now” reloads the interface; if something (e.g. new sessions) still does not appear, close and reopen DSH.',
      restartNow: 'Restart now',
      restartLater: 'OK',
      feedback: 'Feedback',
      developedBy: 'Developed by',
      connDevice: 'Device {device}',
      connTokenStored: 'Token stored; plaintext stays on the Host.',

      sectionsTitle: 'Sync sections',
      sectionsHint: 'Enabled sections are packed and uploaded; disabled sections stay out of the package.',
      sectionsEnabled: 'Enabled {on}/{total}',
      sectionsLoadFailed: 'Failed to load sections',
      sectionUpdateFailed: 'Failed to save section toggles',
      sectionDefault: 'Default',
      secPlugins: 'Plugins',
      secPluginsDesc: 'Installed plugins and enabled state',
      secSettings: 'Settings',
      secSettingsDesc: 'Explicit config overrides (secrets redacted)',
      secSkills: 'Skills',
      secSkillsDesc: 'Skill files under DSH_HOME/skills',
      secSessions: 'Sessions',
      secSessionsDesc: 'Session logs and referenced attachments',

      syncTitle: 'Sync',
      syncPush: 'Push',
      syncPull: 'Pull',
      syncPushDesc: 'Commit the packed local state to the remote repository',
      syncPullDesc: 'Restore the remote state locally, backing up before overwrite',
      syncPullRestartNote: 'Pulled sessions appear after a UI reload or DSH restart',
      syncPreviewing: 'Building plan…',
      syncPreviewFailed: 'Failed to build the sync plan',
      syncNeedConfig: 'Configure a repository and token before syncing.',
      syncPreviewRetry: 'Rebuild plan',

      previewTitlePush: 'Push plan',
      previewTitlePull: 'Pull plan',
      previewItems: 'Details',
      previewItemsEmpty: 'The plan has no detail items',
      previewAdded: 'Added',
      previewUpdated: 'Updated',
      previewDeleted: 'Deleted',
      previewSkipped: 'Skipped',
      previewItemsCount: 'Items',
      previewWarnings: 'Warnings',
      previewWarningsNone: 'No warnings',
      previewBytes: 'Total size',
      previewSummary: 'Summary',
      previewExpires: 'Plan valid until {time}',
      previewForce: 'Force execute (ignore remote-ahead warning)',
      previewConfirmPush: 'Confirm push',
      previewConfirmPull: 'Confirm pull',
      previewCancel: 'Cancel',
      previewTokenMissing: 'The plan token is missing; rebuild the plan.',
      previewRunning: 'Executing…',
      previewFailed: 'Execution failed',
      previewOk: 'Sync completed',
      previewCommit: 'commit {sha}',
      previewExpiredHint: 'The plan may have expired; rebuild it if execution fails.',
      remoteAheadHint: 'The remote is ahead; the plan was rebuilt in force mode, please confirm and execute again.',
      restartRequired: 'Some changes (e.g. pulled sessions) take effect after reloading the UI or restarting DSH.',
      previewEmptyPlan: 'Nothing needs to be synced this time.',
      previewNothingToPull: 'Local content already matches the pull source; nothing to pull.',
      previewSkippedHint: '{n} unchanged item(s) were skipped.',

      historyTitle: 'Recent history',
      historyHint: 'Latest 10 runs',
      historyEmpty: 'No sync runs yet',
      historyFailed: 'Failed to load history',
      historyWarnings: '{n} warnings',
      historySections: 'Sections: {list}',
      listSep: ', ',
      historyCommit: 'commit {sha}',
      historyBackupLink: 'backup created',
      historyBackupLinkTitle: 'This sync created backup {id}; click to highlight the matching backup row',
      historyPushOk: 'Push OK',
      historyPullOk: 'Pull OK',
      historyPushFail: 'Push failed',
      historyPullFail: 'Pull failed',
      historyDirectionPush: 'Push',
      historyDirectionPull: 'Pull',
      historyError: 'Error',
      pullSourceLabel: 'Pull source',
      pullSourceSelf: 'This device',
      pullSourceSelfNamed: 'This device ({name})',
      pullSourceLatest: 'Latest backup (any device)',
      pullVersionLabel: 'Backup revision',
      pullVersionLatest: 'Latest (default)',
      historyDeviceName: 'device {name}',
      historySourceName: 'from {name}',

      previewConflicts: 'Conflicts',
      previewConflictsHint: 'Local is kept by default; choose local or remote per item.',
      previewConflictKeepLocal: 'Keep local',
      previewConflictUseRemote: 'Use remote',
      previewConflictAllLocal: 'Keep all local',
      previewConflictAllRemote: 'Use all remote',
      previewConflictSideLocal: 'Local',
      previewConflictSideRemote: 'Remote',
      previewConflictBothChanged: 'Changed on both sides',
      previewConflictLocalChanged: 'Changed locally only',
      previewConflictRemoteDeleted: 'Deleted on remote',
      previewConflictLocalDeleted: 'Deleted locally',
      previewConflictOther: 'Content differs',
      previewConflictTruncated: 'Showing {shown} of {total} conflicts',
      previewConflictRemoteBlocked: 'Deleted on remote, so using the remote version is unavailable',
      previewConflictMirrorOffHint: 'Local files are never deleted automatically; keep the local copy or delete it manually.',
      previewConflictDeletedSide: 'deleted',
      previewConflictChangedSide: 'changed',
      previewPinCommit: 'remote pin {sha}',
      previewPinBase: 'baseline pin {sha}',
      previewBaselineRevision: 'Baseline revision {rev}',
      previewManual: 'Needs manual handling',
      previewManualHint: 'These items are not written automatically; only names/paths are listed.',
      previewManualMissing: 'On remote, missing locally ({n})',
      previewManualPreserved: 'Kept locally, absent on remote ({n})',
      previewManualEmpty: 'None',
      previewSkippedBySource: 'Skipped by source',
      previewSkippedBySourceHint: '{n} skipped in total; only paths and reasons are listed.',
      previewSkippedBySourceEmpty: 'None',
      previewDeletions: 'Deleted on remote (local kept)',
      previewDeletionsHint: '{n} item(s); local files are never deleted automatically — delete them manually if needed.',
      previewDeletionsEmpty: 'No remote deletions',
      previewReasonRemoteDeleted: 'Deleted on remote',
      previewReasonLocalChanged: 'Changed locally',
      previewReasonBothChanged: 'Changed on both sides',
      previewReasonSecrets: 'Suspected secret',
      previewReasonProtected: 'Protected or excluded',

      backupsTitle: 'Recent backups',
      backupsHint: 'Backed up automatically before a pull overwrites files and after a successful push; restore from any backup',
      backupsRefresh: 'Refresh backups',
      backupsEmpty: 'No backups yet',
      backupsLoadFailed: 'Failed to load backups',
      backupsLoading: 'Loading backups…',
      backupRestore: 'Restore',
      backupRestoreAria: 'Restore from backup {id}',
      backupDevice: 'device {name}',
      backupFiles: '{n} file(s)',
      backupHasSettings: 'settings',
      backupHasPlugins: 'plugins',
      backupFailed: 'failed',
      backupOk: 'ok',
      backupLegacy: 'Legacy backup',
      backupCorrupt: 'Corrupted',
      backupNotRestorable: 'This backup cannot be restored (legacy or corrupted)',
      backupReasonPrePull: 'before pull',
      backupReasonPrePush: 'Push backup',
      backupReasonPreRestore: 'before restore',
      backupReasonManual: 'manual backup',
      backupHistoryLinkPush: 'from push {sha}',
      backupHistoryLinkPull: 'from pull',
      backupHistoryLink: 'linked history',
      backupHistoryLinkTitle: 'Backup {id} is linked to a sync run; click to highlight the matching history row',

      restoreTitleUndo: 'Undo this pull',
      restoreTitleBackup: 'Restore from backup',
      restoreConfirmBody: 'Backup {id} will restore local files; the current state is backed up again before restoring.',
      restoreConfirmBodyUndo: 'Local files will be restored to backup {id} from before the pull; files added or changed since then may be overwritten.',
      restoreConfirm: 'Confirm restore',
      restorePreviewing: 'Checking restore contents…',
      restoreRunning: 'Restoring…',
      restoreForce: 'Force restore (overwrite local changes)',
      restoreForceHint: 'Some files in the backup differ from the local versions; confirming overwrites those local files.',
      restoreDone: 'Restored from backup {id}: {restored} restored, {skipped} skipped',
      restoreDoneShort: 'Restored backup {id}',
      restorePreviewCounts: 'Will restore {restored} item(s), skip {skipped}',
      restoreConflictsTitle: 'Local changes that will be overwritten ({n})',
      restoreErrors: '{n} item(s) failed to restore',
      restoreWarnings: 'Warnings: ',
      restoreFailed: 'Failed to restore the backup',
      undoPullAction: 'Undo this pull',
      undoPullActionAria: 'Undo this pull (backup {id})',
      pullBackupInfo: 'Pre-overwrite backup: {id}',
      pullResultSuccess: 'Pull completed, backup ID: {id}',
      pullResultFailed: 'Pull failed; backup {id} can restore local files',
      pullResultRolledBack: 'Pull failed and rolled back to the pre-pull state.',
      pullResultDismiss: 'Dismiss',
      errorBackupFailed: 'Backup failed',
      errorBackupVerifyFailed: 'Backup verification failed',
      errorPullFailedRolledBack: 'Pull failed and rolled back',
      errorPullRollbackFailed: 'Pull failed and rollback failed; restore from a backup',
      errorPreviewStale: 'The plan expired; rebuild it',
      errorRemoteChanged: 'The remote changed; rebuild the plan',
      errorRestoreFailed: 'Failed to restore the backup',
      errorRestoreConflict: 'Local files differ from the backup; confirm a force restore',
      errorInvalidResolution: 'Invalid conflict resolution; choose again',
      errorRemoteAhead: 'Remote is ahead; rebuild the plan',
      remoteAheadRePreview: 'The remote is ahead, so execution stopped. Rebuild the plan and confirm again.',
      previewStaleRePreview: 'The plan expired or the remote changed. Rebuild the plan before executing.',

      kindAdd: 'Added',
      kindUpdate: 'Updated',
      kindDelete: 'Deleted',
      kindSkip: 'Skipped',
      kindImport: 'Attach',
      kindOther: 'Item',

      errBadResponse: 'Unexpected response format',
      errRequestFailed: 'Request failed',
      errNetwork: 'Network request failed',
      errUnauthorized: 'Connection refused (401/403)',
      errStatusLoad: 'Failed to load status',

      justNow: 'just now',
      minutesAgo: '{n} min ago',
      hoursAgo: '{n} h ago',
      daysAgo: '{n} d ago',
      unknownTime: 'Unknown time',

      metricAdds: 'Added',
      metricUpdates: 'Updated',
      metricDeletes: 'Deleted',
      metricFiles: 'Files',
      metricBytes: 'Size',
      metricBundles: 'Bundles',
      metricPlugins: 'Plugins',
      metricEntries: 'Entries',
      metricSkills: 'Skill files',
      metricSessions: 'Sessions',
      metricAttachments: 'Attachments',
      metricItems: 'Items',
      metricCount: 'Count',
      metricTotal: 'Total',
      metricSkipped: 'Skipped',
      metricUnchanged: 'Unchanged',
      metricActions: 'Actions',

      a11yDialog: 'Sync plan',
      a11yClose: 'Close dialog',
      a11yRefresh: 'Refresh',
      a11ySwitch: 'Toggle section',
    }

    function interpolate(value, params) {
      let text = typeof value === 'string' ? value : String(value == null ? '' : value)
      if (!params) return text
      const keys = Object.keys(params)
      for (let i = 0; i < keys.length; i += 1) {
        text = text.split('{' + keys[i] + '}').join(String(params[keys[i]]))
      }
      return text
    }

    /** Active UI language, preferring the host locale service over the browser. */
    function activeLocale(locale) {
      try {
        if (locale && typeof locale.getLocale === 'function') {
          const current = locale.getLocale()
          if (typeof current === 'string' && current) return current
          if (current && typeof current === 'object') {
            if (current.active) return String(current.active)
            if (current.current) return String(current.current)
          }
        }
      } catch (error) {
        /* locale service is optional */
      }
      try {
        if (typeof navigator !== 'undefined' && navigator.language) return String(navigator.language)
      } catch (error) {
        /* ignore */
      }
      return 'zh'
    }

    function makeT(locale) {
      return function translate(key, params) {
        const table = activeLocale(locale).toLowerCase().indexOf('en') === 0 ? EN : ZH
        let value = table[key]
        if (value === undefined) value = ZH[key]
        if (value === undefined) value = key
        return interpolate(value, params)
      }
    }

    const fallbackT = makeT(null)

    /**
     * Panels receive the slot-injected `t`. Keep it when it really translates,
     * otherwise fall back to the built-in dictionaries so the UI never renders
     * raw keys if the locale service is missing or uses another signature.
     */
    function pickT(injected) {
      if (typeof injected === 'function') {
        let sample = null
        try {
          sample = injected('nav')
        } catch (error) {
          sample = null
        }
        if (typeof sample === 'string' && sample !== '' && sample !== 'nav') {
          return function translate(key, params) {
            return interpolate(injected(key), params)
          }
        }
      }
      return fallbackT
    }

    function registerDictionary(locale) {
      if (!locale || typeof locale.register !== 'function') return
      // Older clients take the whole { zh, en } dictionary in one call…
      try {
        locale.register(NS, { zh: ZH, en: EN })
        return
      } catch (error) {
        /* try the per-language signature below */
      }
      // …newer clients take (namespace, language, dictionary).
      try {
        locale.register(NS, 'zh', ZH)
        locale.register(NS, 'en', EN)
      } catch (error) {
        /* translations are optional; the built-in dictionaries are the fallback */
      }
    }

    /* ------------------------------------------------------------------ */
    /* Styles — only --dsw-alias-* color tokens, every class prefixed op-  */
    /* ------------------------------------------------------------------ */

    const CSS = `
.op-root{box-sizing:border-box;height:100%;overflow:auto;padding:20px 22px 48px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13.5px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC","Microsoft YaHei",sans-serif}
.op-root *{box-sizing:border-box}
.op-shell{max-width:1120px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.op-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.op-brand{display:flex;align-items:center;gap:11px;min-width:240px}
.op-mark{flex:none;width:38px;height:38px;border-radius:10px;display:flex;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-brand-primary)}
.op-h1{margin:0;font-size:17px;font-weight:650;letter-spacing:.2px}
.op-sub{margin:1px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}
.op-head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.op-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px;align-items:start}
.op-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px 16px;min-width:0;display:flex;flex-direction:column;gap:10px}
.op-records{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px;align-items:stretch}
.op-records .op-card-note{white-space:normal;text-align:right;line-height:1.35;overflow-wrap:anywhere}
.op-card-head{display:flex;align-items:center;gap:8px;min-width:0}
.op-card-title{margin:0;font-size:13px;font-weight:650;letter-spacing:.2px;flex:1 1 auto;min-width:0}
.op-card-note{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.op-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;white-space:nowrap;text-decoration:none;transition:border-color .12s ease,color .12s ease,transform .08s ease}
.op-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.op-btn:active:not(:disabled){transform:scale(.985)}
.op-btn:focus{outline:none}
.op-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}
.op-btn:disabled{opacity:.5;cursor:not-allowed}
.op-btn[data-primary="1"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.op-btn[data-danger="1"]:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.op-btn[data-small="1"]{height:24px;padding:0 8px;font-size:11.5px}
.op-iconbtn{width:30px;height:30px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.op-iconbtn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.op-iconbtn:disabled{opacity:.5;cursor:not-allowed}
.op-rows{display:flex;flex-direction:column;gap:0}
.op-row{display:flex;align-items:baseline;gap:10px;padding:5px 0;border-bottom:1px dashed var(--dsw-alias-border-l2);min-width:0}
.op-row:last-child{border-bottom:0}
.op-row-k{flex:none;width:84px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.op-row-v{flex:1 1 auto;min-width:0;font-size:12.5px;word-break:break-word;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.op-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.op-muted{color:var(--dsw-alias-label-secondary)}
.op-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.op-chip[data-tone="success"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.op-chip[data-tone="error"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.op-chip[data-tone="warn"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.op-chip[data-tone="brand"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.op-chip[data-tone="idle"]{border-color:var(--dsw-alias-state-idle-primary);color:var(--dsw-alias-state-idle-primary)}
.op-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.op-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.op-input{width:100%;height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;outline:none;transition:border-color .12s ease}
      .op-select{width:100%;height:32px;padding:0 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;outline:none;cursor:pointer;}
.op-input::placeholder{color:var(--dsw-alias-label-secondary)}
.op-input:focus{border-color:var(--dsw-alias-brand-primary)}
.op-input:disabled{opacity:.6}
.op-formrow{display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap}
.op-formrow>.op-field{flex:1 1 150px}
.op-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.op-hint{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.op-hint[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary)}
.op-schedule-error{display:flex;align-items:flex-start;gap:6px;min-width:0}
.op-schedule-error>.op-hint{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.op-dismiss-x{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:14px;line-height:1;cursor:pointer}
.op-dismiss-x:hover{color:var(--dsw-alias-label-primary)}
.op-dismiss-x:disabled{opacity:.5;cursor:default}
.op-hint[data-tone="error"]{color:var(--dsw-alias-state-error-primary)}
.op-divider{height:1px;background:var(--dsw-alias-border-l2);margin:2px 0}
.op-toggle-row{display:flex;align-items:center;gap:10px;padding:7px 0;border-bottom:1px dashed var(--dsw-alias-border-l2)}
.op-toggle-row:last-child{border-bottom:0}
.op-switch{position:relative;width:34px;height:20px;flex:none;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);cursor:pointer;padding:0;transition:background-color .14s ease,border-color .14s ease}
.op-switch::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .14s ease,background-color .14s ease}
.op-switch[aria-checked="true"]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-1)}
.op-switch[aria-checked="true"]::after{transform:translateX(14px);background:var(--dsw-alias-brand-primary)}
.op-switch:disabled{opacity:.55;cursor:not-allowed}
.op-switch:focus{outline:none}
.op-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.op-toggle-body{flex:1 1 auto;min-width:0}
.op-toggle-name{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;flex-wrap:wrap}
.op-toggle-desc{font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary)}
.op-sync-actions{display:flex;gap:10px;flex-wrap:wrap}
.op-sync-btn{flex:1 1 160px;display:flex;flex-direction:column;align-items:flex-start;gap:2px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;text-align:left;transition:border-color .12s ease,transform .08s ease;min-width:0}
.op-sync-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
.op-sync-btn:active:not(:disabled){transform:scale(.99)}
.op-sync-btn:disabled{opacity:.5;cursor:not-allowed}
.op-sync-btn-top{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:650;flex-wrap:wrap}
.op-sync-btn[data-dir="push"] .op-sync-btn-top{color:var(--dsw-alias-brand-primary)}
.op-sync-btn[data-dir="pull"] .op-sync-btn-top{color:var(--dsw-alias-state-success-primary)}
.op-sync-btn-desc{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.45}
.op-sync-btn-note{display:block;font-size:11px;line-height:1.45;color:var(--dsw-alias-state-warn-primary)}
.op-history{display:flex;flex-direction:column;gap:0}
.op-hist-row{display:flex;align-items:flex-start;gap:8px;padding:7px 0;border-bottom:1px dashed var(--dsw-alias-border-l2);min-width:0}
.op-hist-row:last-child{border-bottom:0}
.op-hist-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px}
.op-hist-title{display:flex;align-items:center;gap:6px;font-size:12.5px;flex-wrap:wrap}
.op-hist-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary);word-break:break-word}
.op-empty{display:flex;flex-direction:column;align-items:center;gap:6px;padding:22px 10px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12.5px}
.op-loading{display:flex;align-items:center;justify-content:center;gap:8px;padding:28px 10px;color:var(--dsw-alias-label-secondary);font-size:12.5px}
.op-spinner{width:14px;height:14px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:op-spin .8s linear infinite;flex:none}
@keyframes op-spin{to{transform:rotate(360deg)}}
.op-banner{display:flex;align-items:flex-start;gap:8px;padding:9px 11px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);font-size:12.5px;line-height:1.5;min-width:0}
.op-banner[data-tone="error"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.op-banner[data-tone="warn"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.op-banner[data-tone="success"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.op-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-overlay);animation:op-fade .14s ease-out}
.op-dialog{width:min(680px,100%);max-height:min(78vh,760px);display:flex;flex-direction:column;border-radius:14px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 18px 48px var(--dsw-alias-bg-overlay);animation:op-rise .16s cubic-bezier(.2,.8,.2,1);min-height:0;outline:none}
@keyframes op-fade{from{opacity:0}to{opacity:1}}
@keyframes op-rise{from{opacity:0;transform:translateY(8px) scale(.99)}to{opacity:1;transform:none}}
.op-dialog-head{display:flex;align-items:flex-start;gap:10px;padding:14px 16px 10px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l1)}
.op-dialog-title{margin:0;font-size:15px;font-weight:650;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.op-dialog-body{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 16px 4px;display:flex;flex-direction:column;gap:12px}
.op-dialog-foot{flex:none;display:flex;align-items:center;gap:8px;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap}
.op-grow{flex:1 1 auto;min-width:0}
.op-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px}
.op-metric{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-2);padding:7px 9px;display:flex;flex-direction:column;gap:1px;min-width:0}
.op-metric-v{font-size:15px;font-weight:650;font-variant-numeric:tabular-nums;word-break:break-word}
.op-metric-k{font-size:11px;color:var(--dsw-alias-label-secondary)}
.op-list{display:flex;flex-direction:column;gap:0;max-height:230px;overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;padding:2px 10px;background:var(--dsw-alias-bg-base)}
.op-list-row{display:flex;align-items:baseline;gap:8px;padding:5px 0;border-bottom:1px dashed var(--dsw-alias-border-l2);min-width:0;flex-wrap:wrap}
.op-list-row:last-child{border-bottom:0}
.op-list-path{flex:1 1 220px;min-width:0;font-size:12px;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.op-list-detail{flex:1 1 auto;min-width:0;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:normal;overflow-wrap:anywhere;text-align:right}
.op-warn-list{border:1px solid var(--dsw-alias-state-warn-primary);border-radius:9px;padding:7px 10px;display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-warn-primary);word-break:break-word}
.op-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer;user-select:none}
.op-check input{width:14px;height:14px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer;margin:0}
.op-toasts{position:fixed;right:20px;bottom:20px;z-index:70;display:flex;flex-direction:column;gap:8px;max-width:min(380px,calc(100vw - 40px))}
.op-toast{display:flex;align-items:flex-start;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.5;box-shadow:0 8px 24px var(--dsw-alias-bg-overlay);animation:op-rise .16s ease-out}
.op-toast[data-tone="success"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.op-toast[data-tone="error"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.op-toast-msg{flex:1 1 auto;min-width:0;word-break:break-word}
.op-toast-close{flex:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:13px;line-height:1;padding:2px}
.op-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary);margin-top:7px}
.op-dot[data-tone="success"]{background:var(--dsw-alias-state-success-primary)}
.op-dot[data-tone="error"]{background:var(--dsw-alias-state-error-primary)}
.op-dot[data-tone="warn"]{background:var(--dsw-alias-state-warn-primary)}
.op-dot[data-tone="brand"]{background:var(--dsw-alias-brand-primary)}
.op-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.op-hero{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr);gap:20px;padding:16px 18px;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1)}
.op-hero-col{display:flex;flex-direction:column;gap:10px;min-width:0}
.op-hero-title{margin:0;font-size:11px;font-weight:650;letter-spacing:.7px;text-transform:uppercase;color:var(--dsw-alias-label-secondary)}
.op-conn{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding:2px 0}
.op-conn-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:none}
.op-conn-dot[data-tone="idle"]{background:var(--dsw-alias-state-idle-primary)}
.op-conn-text{font-size:13.5px;font-weight:650}
.op-conn-repo{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;color:var(--dsw-alias-label-primary);word-break:break-all}
.op-linkbtn{border:0;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-size:12px;cursor:pointer;padding:2px 0;display:inline-flex;align-items:center;gap:4px;border-radius:4px}
.op-linkbtn:hover:not(:disabled){text-decoration:underline}
.op-linkbtn:disabled{opacity:.5;cursor:not-allowed}
.op-linkbtn:focus{outline:none}
.op-linkbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.op-linkbtn[data-muted="1"]{color:var(--dsw-alias-label-secondary)}
.op-chip.op-linkbtn{border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-brand-primary);padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.6;cursor:pointer}
.op-chip.op-linkbtn:hover:not(:disabled){text-decoration:underline;background:var(--dsw-alias-bg-layer-1)}
.op-chip.op-linkbtn:focus{outline:none}
.op-chip.op-linkbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.op-chip.op-linkbtn[aria-pressed="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-weight:600}
.op-token-row{display:flex;gap:8px;align-items:center;min-width:0;flex-wrap:wrap}
.op-token-row>.op-input{flex:1 1 240px;min-width:0}
.op-btn-lg{height:34px;padding:0 14px}
.op-sync-stack{display:flex;flex-direction:column;gap:8px}
.op-status-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);min-width:0}
.op-section-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 22px;flex:1 1 auto;grid-auto-rows:1fr}
.op-section-grid .op-toggle-row{padding:8px 0}
.op-sync-stack .op-sync-btn{flex:0 0 auto}
.op-sections-block{display:flex;flex:1 1 auto;flex-direction:column;gap:8px;margin-top:4px;padding-top:12px;border-top:1px dashed var(--dsw-alias-border-l2)}
.op-hero>.op-sections-block{grid-column:1/-1}
.op-sections-block .op-section-grid .op-toggle-row{padding:6px 0}
.op-section-grid .op-toggle-row:last-child{border-bottom:1px dashed var(--dsw-alias-border-l2)}
.op-warnbtn{font:inherit;font-size:11px;line-height:1.6;cursor:pointer}
.op-hist-warn{display:flex;flex-direction:column;gap:2px;margin-top:4px;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-state-warn-primary);word-break:break-word}
.op-schedule{display:flex;flex-direction:column;gap:6px;margin-top:2px}
.op-schedule-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.op-schedule-label{font-size:12.5px;font-weight:600}
.op-time{height:30px;padding:0 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none}
.op-time:focus{border-color:var(--dsw-alias-brand-primary)}
.op-time::-webkit-calendar-picker-indicator{opacity:.6;cursor:pointer;filter:invert(.6)}
.op-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 2px 0;border-top:1px solid var(--dsw-alias-border-l1);font-size:12px;color:var(--dsw-alias-label-secondary)}
.op-foot-link{display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary);text-decoration:none;padding:1px 0;border-radius:4px}
.op-foot-link:hover,.op-foot-link:focus-visible{color:var(--dsw-alias-brand-primary);text-decoration:underline;text-underline-offset:3px;outline:none}
.op-foot-dev{display:inline-flex;align-items:center;gap:5px;margin-left:auto;font-size:12px;color:var(--dsw-alias-label-secondary)}
.op-foot-dev-label{font-style:italic}
.op-foot-avatar{width:16px;height:16px;border-radius:50%;object-fit:cover;background:var(--dsw-alias-bg-layer-2);flex:none}
.op-foot-name{color:var(--dsw-alias-label-secondary);text-decoration:none}
.op-foot-name:hover,.op-foot-name:focus-visible{color:var(--dsw-alias-brand-primary);text-decoration:underline;text-underline-offset:3px;outline:none}
.op-conflict-list{display:flex;flex-direction:column;gap:0;max-height:280px;overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;padding:2px 10px;background:var(--dsw-alias-bg-base)}
.op-conflict-row{display:flex;align-items:flex-start;gap:8px;padding:7px 0;border-bottom:1px dashed var(--dsw-alias-border-l2);min-width:0;flex-wrap:wrap}
.op-conflict-row:last-child{border-bottom:0}
.op-conflict-main{flex:1 1 200px;min-width:0;display:flex;flex-direction:column;gap:3px}
.op-conflict-key{font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all;color:var(--dsw-alias-label-primary)}
.op-conflict-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.op-conflict-hint{font-size:11px;line-height:1.45;color:var(--dsw-alias-state-warn-primary)}
.op-conflict-side{font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.op-choice-group{display:inline-flex;gap:0;flex:none;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-2)}
.op-choice{padding:4px 8px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer;line-height:1.4}
.op-choice+.op-choice{border-left:1px solid var(--dsw-alias-border-l1)}
.op-choice[data-active="true"]{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-weight:600}
.op-choice:disabled{opacity:.45;cursor:not-allowed}
.op-choice:focus{outline:none}
.op-choice:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.op-backups{display:flex;flex-direction:column;gap:0}
.op-backup-row{display:flex;align-items:flex-start;gap:8px;padding:7px 0;border-bottom:1px dashed var(--dsw-alias-border-l2);min-width:0;flex-wrap:wrap}
.op-backup-row:last-child{border-bottom:0}
.op-hist-row[data-linked="1"],.op-backup-row[data-linked="1"],.op-hist-row[data-hover-linked="1"],.op-backup-row[data-hover-linked="1"]{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary);border-radius:8px;padding-left:8px;padding-right:8px;margin-left:-8px;margin-right:-8px}
.op-backup-main{flex:1 1 200px;min-width:0;display:flex;flex-direction:column;gap:1px}
.op-backup-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12.5px}
.op-backup-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary);word-break:break-word}
.op-pull-result{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-state-success-primary);background:var(--dsw-alias-bg-layer-2);font-size:12.5px;min-width:0}
.op-pull-result[data-tone="error"]{border-color:var(--dsw-alias-state-error-primary)}
.op-pull-result-msg{flex:1 1 200px;min-width:0;line-height:1.45;overflow-wrap:anywhere}
.op-restore-body{display:flex;flex-direction:column;gap:10px;font-size:12.5px;line-height:1.6}
.op-restore-body p{margin:0}
@media (max-width:960px){.op-records{grid-template-columns:1fr}}
@media (max-width:820px){.op-hero{grid-template-columns:1fr}.op-section-grid{grid-template-columns:1fr}}
@media (prefers-reduced-motion:reduce){.op-overlay,.op-dialog,.op-toast,.op-btn,.op-sync-btn,.op-linkbtn,.op-spinner{animation:none;transition:none}}
`

    /** The whole page gets exactly one stylesheet; the effect cleanup removes it. */
    function ensureStyles() {
      if (typeof document === 'undefined') return () => {}
      const existing = document.querySelector('style[data-plugin-css="dsh-one-pack"]')
      if (existing !== null) {
        // HMR re-runs apply() without removing the previous stylesheet; keep the
        // page-level sheet in sync with the latest bundle instead of returning stale CSS.
        if (existing.textContent !== CSS) existing.textContent = CSS
        return () => {}
      }
      const el = document.createElement('style')
      el.setAttribute('data-plugin-css', 'dsh-one-pack')
      el.textContent = CSS
      document.head.appendChild(el)
      return () => { el.remove() }
    }

    /* ------------------------------------------------------------------ */
    /* Icons                                                               */
    /* ------------------------------------------------------------------ */

    function svg(size, body) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: 'false',
      }, body)
    }

    function OnePackIcon({ size } = {}) {
      const s = size || 16
      return svg(s, [
        h('path', { key: 'box', d: 'M12 3.6 18.9 7.4v7.6L12 18.8 5.1 15V7.4Z' }),
        h('path', { key: 'lid', d: 'M5.1 7.4 12 11.2l6.9-3.8' }),
        h('path', { key: 'seam', d: 'M12 11.2v7.6' }),
        h('path', { key: 'sync-a', d: 'M16.2 3.2a6.8 6.8 0 0 1 4.1 5.5' }),
        h('path', { key: 'sync-b', d: 'M20.5 5.2 20.3 8.8l-3.6-.5' }),
      ])
    }

    function PushIcon({ size } = {}) {
      const s = size || 14
      return svg(s, [
        h('path', { key: 'a', d: 'M12 19V6' }),
        h('path', { key: 'b', d: 'm6.8 11.2 5.2-5.2 5.2 5.2' }),
        h('path', { key: 'c', d: 'M5.5 20.4h13' }),
      ])
    }

    function PullIcon({ size } = {}) {
      const s = size || 14
      return svg(s, [
        h('path', { key: 'a', d: 'M12 5v13' }),
        h('path', { key: 'b', d: 'm6.8 12.8 5.2 5.2 5.2-5.2' }),
        h('path', { key: 'c', d: 'M5.5 3.6h13' }),
      ])
    }

    function RefreshIcon({ size } = {}) {
      const s = size || 14
      return svg(s, [
        h('path', { key: 'a', d: 'M20 12a8 8 0 1 1-2.4-5.7' }),
        h('path', { key: 'b', d: 'M20.4 4.2v4.3h-4.3' }),
      ])
    }

    function CheckIcon({ size } = {}) {
      const s = size || 14
      return svg(s, [h('path', { key: 'a', d: 'm5.2 12.6 4.3 4.3 9.3-9.6' })])
    }

    function WarnIcon({ size } = {}) {
      const s = size || 14
      return svg(s, [
        h('path', { key: 'a', d: 'M12 4.2 21 19.4H3Z' }),
        h('path', { key: 'b', d: 'M12 9.4v4.2' }),
        h('path', { key: 'c', d: 'M12 16.6h.01' }),
      ])
    }

    function FeedbackIcon({ size } = {}) {
      const s = size || 14
      // The bubble path is authored on a 16-unit canvas (x 2.9–13.2, y 3.5–13.2).
      // The shared svg() helper hardcodes viewBox '0 0 24 24', which leaves the
      // glyph filling only half the box and renders it as a tiny dot beside the
      // 12px footer text — so this icon builds its own <svg> with a 16-unit box.
      return h('svg', {
        width: s, height: s, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: 'false',
      }, [
        h('path', { key: 'a', d: 'M13.2 8c0 2.5-2.3 4.5-5.2 4.5-.7 0-1.3-.1-1.9-.3l-2.9 1 .9-2.4c-.7-.7-1.2-1.7-1.2-2.8 0-2.5 2.3-4.5 5.1-4.5s5.2 2 5.2 4.5Z' }),
      ])
    }

    function CloseIcon({ size } = {}) {
      const s = size || 14
      return svg(s, [
        h('path', { key: 'a', d: 'm6 6 12 12' }),
        h('path', { key: 'b', d: 'm18 6-12 12' }),
      ])
    }

    function HistoryIcon({ size } = {}) {
      const s = size || 20
      return svg(s, [
        h('path', { key: 'a', d: 'M3.6 12a8.4 8.4 0 1 0 2.6-6.1' }),
        h('path', { key: 'b', d: 'M3.4 3.8v4.5h4.5' }),
        h('path', { key: 'c', d: 'M12 8.2V12l2.6 1.6' }),
      ])
    }

    /* ------------------------------------------------------------------ */
    /* Small value helpers                                                 */
    /* ------------------------------------------------------------------ */

    function asText(value) {
      return typeof value === 'string' ? value : ''
    }

    function shortSha(value) {
      const text = asText(value)
      return text.length > 10 ? text.slice(0, 7) : text
    }

    // 备份 label 里的 commit 用 8 位短 sha（shortId）；关联 chip 与历史 commit 统一显示 8 位，
    // 让「提交 38d9ff0a」与「来自推送 38d9ff0a」一眼能对上（旧数据 8 位 label / 完整 sha 都兼容）。
    function linkShortSha(value) {
      const text = asText(value)
      return text.length > 8 ? text.slice(0, 8) : text
    }

    function formatBytes(value) {
      const n = Number(value)
      if (!isFinite(n) || n < 0) return String(value)
      if (n < 1024) return String(Math.round(n)) + ' B'
      const units = ['KB', 'MB', 'GB', 'TB']
      let v = n / 1024
      let i = 0
      while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
      return (v >= 10 ? String(Math.round(v)) : v.toFixed(1)) + ' ' + units[i]
    }

    function formatDateTime(value) {
      const text = asText(value)
      if (!text) return ''
      const date = new Date(text)
      if (isNaN(date.getTime())) return text
      try {
        return date.toLocaleString()
      } catch (error) {
        return text
      }
    }

    function relativeTime(t, value) {
      const text = asText(value)
      if (!text) return t('never')
      const date = new Date(text)
      if (isNaN(date.getTime())) return text
      const diff = Date.now() - date.getTime()
      if (diff < 0) return formatDateTime(text)
      if (diff < 60 * 1000) return t('justNow')
      if (diff < 3600 * 1000) return t('minutesAgo', { n: Math.max(1, Math.floor(diff / 60000)) })
      if (diff < 86400 * 1000) return t('hoursAgo', { n: Math.floor(diff / 3600000) })
      if (diff < 7 * 86400 * 1000) return t('daysAgo', { n: Math.floor(diff / 86400000) })
      return formatDateTime(text)
    }

    function errorMessage(t, error, fallbackKey) {
      // 已知错误码优先用本地化文案，保证 ZH/EN 一致；未知错误回退到服务端 message。
      if (error && typeof error.code === 'string' && error.code && ERROR_MESSAGE_KEYS[error.code]) {
        return t(ERROR_MESSAGE_KEYS[error.code])
      }
      if (error && typeof error.message === 'string' && error.message) return error.message
      if (error && typeof error.code === 'string' && error.code) return error.code
      return t(fallbackKey || 'errRequestFailed')
    }

    function sectionShort(t, name) {
      for (let i = 0; i < SEC_META.length; i += 1) {
        if (SEC_META[i].name === name) return t(SEC_META[i].label)
      }
      return name
    }

    function humanizeKey(key) {
      return String(key)
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
    }

    const METRIC_KEYS = {
      add: 'metricAdds', adds: 'metricAdds', added: 'metricAdds', new: 'metricAdds', created: 'metricAdds', create: 'metricAdds',
      update: 'metricUpdates', updates: 'metricUpdates', updated: 'metricUpdates', modified: 'metricUpdates', write: 'metricUpdates', writes: 'metricUpdates',
      delete: 'metricDeletes', deletes: 'metricDeletes', deleted: 'metricDeletes', remove: 'metricDeletes', removed: 'metricDeletes',
      file: 'metricFiles', files: 'metricFiles',
      bytes: 'metricBytes', size: 'metricBytes', totalbytes: 'metricBytes',
      bundle: 'metricBundles', bundles: 'metricBundles', plugin: 'metricPlugins', plugins: 'metricPlugins',
      entry: 'metricEntries', entries: 'metricEntries', skill: 'metricSkills', skills: 'metricSkills',
      session: 'metricSessions', sessions: 'metricSessions', attachment: 'metricAttachments', attachments: 'metricAttachments',
      item: 'metricItems', items: 'metricItems', count: 'metricCount', total: 'metricTotal',
      skipped: 'metricSkipped', unchanged: 'metricUnchanged', action: 'metricActions', actions: 'metricActions',
    }

    function metricLabel(t, key, path) {
      const labelKey = METRIC_KEYS[String(key).toLowerCase()]
      const base = labelKey ? t(labelKey) : humanizeKey(key)
      const prefix = path && path.length > 0 ? path[0] : ''
      if (prefix && SECTION_ORDER.indexOf(prefix) >= 0) return sectionShort(t, prefix) + ' · ' + base
      return base
    }

    /** Flatten a host summary object into a bounded list of {key,label,value} tiles. */
    function flattenSummary(summary, t) {
      const out = []
      if (!summary || typeof summary !== 'object') return out
      const skip = /^(schema|updatedat|updated|device|at|ok|error|warnings|items|sections|redacted|token|direction|createdat|expiresat)$/i
      function walk(node, path, depth) {
        if (out.length >= 12 || depth > 2) return
        const keys = Object.keys(node)
        for (let i = 0; i < keys.length; i += 1) {
          if (out.length >= 12) return
          const key = keys[i]
          if (skip.test(key)) continue
          const value = node[key]
          if (value == null) continue
          if (typeof value === 'number' && isFinite(value)) {
            out.push({
              key: path.concat([key]).join('.'),
              label: metricLabel(t, key, path),
              value: /byte|size/i.test(key) ? formatBytes(value) : String(value),
            })
          } else if (typeof value === 'string' && /^\d+$/.test(value) && value.length <= 12) {
            out.push({ key: path.concat([key]).join('.'), label: metricLabel(t, key, path), value: value })
          } else if (typeof value === 'object' && !Array.isArray(value)) {
            walk(value, path.concat([key]), depth + 1)
          }
        }
      }
      walk(summary, [], 0)
      return out
    }

    function countKinds(items) {
      const counts = { add: 0, update: 0, delete: 0, skip: 0 }
      for (let i = 0; i < items.length; i += 1) {
        const kind = items[i].kind
        if (counts[kind] !== undefined) counts[kind] += 1
      }
      return counts
    }

    function kindLabel(t, kind) {
      if (kind === 'add') return t('kindAdd')
      if (kind === 'update') return t('kindUpdate')
      if (kind === 'delete') return t('kindDelete')
      if (kind === 'skip') return t('kindSkip')
      if (kind === 'import') return t('kindImport')
      return t('kindOther')
    }

    function kindTone(kind) {
      if (kind === 'add') return 'success'
      if (kind === 'delete') return 'error'
      if (kind === 'update') return 'brand'
      if (kind === 'skip') return 'idle'
      if (kind === 'import') return 'brand'
      return ''
    }

    /* ------------------------------------------------------------------ */
    /* Response normalizers (host may evolve; never crash on odd shapes)   */
    /* ------------------------------------------------------------------ */

    function normalizeWarnings(raw) {
      if (!Array.isArray(raw)) return []
      const out = []
      for (let i = 0; i < raw.length; i += 1) {
        const entry = raw[i]
        if (entry == null) continue
        if (typeof entry === 'string') {
          out.push({ code: '', message: entry })
        } else if (typeof entry === 'object') {
          out.push({
            code: asText(entry.code),
            message: asText(entry.message) || asText(entry.detail) || asText(entry.reason) || JSON.stringify(entry),
          })
        } else {
          out.push({ code: '', message: String(entry) })
        }
      }
      return out
    }

    // 这两类 warning 只在推送预览/推送当时提示，不进入最近历史（后端也会过滤，前端兜底一次）。
    function isPushOnlyHistoryWarning(warning) {
      const message = asText(warning && warning.message)
      return /^已跳过不在同步范围内的插件/.test(message) || /^已跳过 \d+ 个已归档会话/.test(message)
    }

    function mapKind(raw) {
      const value = String(raw == null ? '' : raw).toLowerCase()
      if (/add|create|new/.test(value)) return 'add'
      if (/delete|remove|unlink/.test(value)) return 'delete'
      if (/update|modif|edit|overwrite|write|change/.test(value)) return 'update'
      if (/skip|unchanged|noop|no-op/.test(value)) return 'skip'
      if (/import|attach|mount/.test(value)) return 'import'
      return ''
    }

    function normalizeItems(raw) {
      if (!Array.isArray(raw)) return []
      const out = []
      for (let i = 0; i < raw.length && out.length < 500; i += 1) {
        const entry = raw[i]
        if (entry == null) continue
        if (typeof entry === 'string') {
          out.push({ kind: '', path: entry, detail: '' })
          continue
        }
        if (typeof entry !== 'object') {
          out.push({ kind: '', path: String(entry), detail: '' })
          continue
        }
        const path = entry.path || entry.file || entry.rel || entry.title || entry.name || entry.id || entry.detail || ''
        let detail = ''
        const size = entry.size != null ? entry.size : (entry.bytes != null ? entry.bytes : null)
        if (size != null && isFinite(Number(size))) detail = formatBytes(Number(size))
        else if (entry.detail) detail = String(entry.detail)
        else if (entry.reason) detail = String(entry.reason)
        const kind = mapKind(entry.kind || entry.action || entry.op || entry.type || entry.operation)
        // 内容一致的 skip 行不进明细（后端已过滤；这里兜底旧版服务）
        if (kind === 'skip') continue
        out.push({
          kind: kind,
          path: String(path),
          detail: detail,
        })
      }
      return out
    }

    function normalizeSectionsMeta(raw) {
      const out = {}
      if (Array.isArray(raw)) {
        for (let i = 0; i < raw.length; i += 1) {
          const entry = raw[i]
          if (typeof entry === 'string') {
            out[entry] = { enabled: DEFAULT_SECTIONS[entry] === true, defaultEnabled: DEFAULT_SECTIONS[entry] === true }
            continue
          }
          if (!entry || typeof entry !== 'object') continue
          const name = asText(entry.name || entry.id || entry.section)
          if (!name) continue
          out[name] = {
            enabled: entry.enabled != null ? !!entry.enabled : !!entry.defaultEnabled,
            defaultEnabled: entry.defaultEnabled != null ? !!entry.defaultEnabled : !!entry.enabled,
          }
        }
      } else if (raw && typeof raw === 'object') {
        const names = Object.keys(raw)
        for (let i = 0; i < names.length; i += 1) {
          const name = names[i]
          const value = raw[name]
          if (typeof value === 'boolean') {
            out[name] = { enabled: value, defaultEnabled: DEFAULT_SECTIONS[name] === true }
          } else if (value && typeof value === 'object') {
            out[name] = {
              enabled: value.enabled != null ? !!value.enabled : !!value.defaultEnabled,
              defaultEnabled: value.defaultEnabled != null ? !!value.defaultEnabled : !!value.enabled,
            }
          } else if (typeof value === 'string') {
            const on = value === 'on' || value === 'enabled' || value === 'true'
            out[name] = { enabled: on, defaultEnabled: DEFAULT_SECTIONS[name] === true }
          }
        }
      }
      return out
    }

    function normalizeSections(rawStatusSections, meta) {
      const present = normalizeSectionsMeta(rawStatusSections)
      const out = {}
      for (let i = 0; i < SECTION_ORDER.length; i += 1) {
        const name = SECTION_ORDER[i]
        const fallback = DEFAULT_SECTIONS[name] === true
        const p = present[name]
        const m = meta && meta[name]
        out[name] = {
          name: name,
          enabled: p ? p.enabled : (m ? m.enabled : fallback),
          defaultEnabled: m ? m.defaultEnabled : (p ? p.defaultEnabled : fallback),
        }
      }
      return out
    }

    function normalizeSyncPoint(raw) {
      if (raw == null) return null
      if (typeof raw === 'string') return { at: raw, commitSha: '', direction: '' }
      if (typeof raw !== 'object') return null
      return {
        at: asText(raw.at || raw.time || raw.date),
        commitSha: asText(raw.commitSha || raw.sha || raw.commit),
        direction: asText(raw.direction || raw.dir),
      }
    }

    function normalizeRevision(value) {
      if (value == null) return ''
      if (typeof value === 'string') return value
      if (typeof value === 'number' && isFinite(value)) return String(value)
      if (typeof value === 'object') {
        return asText(value.revision || value.rev || value.id || value.sha)
      }
      return ''
    }

    function normalizeBackup(entry) {
      if (!entry || typeof entry !== 'object') return null
      const id = asText(entry.id || entry.backupId || entry.stamp)
      if (!id) return null
      const deviceRaw = entry.device
      const device = typeof deviceRaw === 'string'
        ? { id: '', name: deviceRaw }
        : deviceRaw && typeof deviceRaw === 'object'
          ? { id: asText(deviceRaw.id), name: asText(deviceRaw.name || deviceRaw.id) }
          : null
      const numberOr = (value) => (isFinite(Number(value)) ? Number(value) : 0)
      const statusText = asText(entry.status)
      const corrupt = entry.corrupt === true || statusText.toLowerCase() === 'corrupt'
      const legacy = entry.legacy === true
      const error = asText(entry.error && typeof entry.error === 'object' ? entry.error.message : entry.error)
      let ok
      if (entry.ok != null) ok = !!entry.ok
      else if (statusText && statusText.toLowerCase() !== 'unknown') ok = !corrupt && !error && statusText.toLowerCase() !== 'failed'
      else ok = !corrupt && !error
      const restorable = entry.restorable != null ? entry.restorable === true : (!corrupt && !legacy)
      const entries = numberOr(entry.entries != null ? entry.entries : entry.files)
      const resultRaw = entry.result && typeof entry.result === 'object' ? entry.result : null
      const labelText = asText(entry.label || entry.title || entry.description)
      const parsedLabel = parseBackupLabel(labelText)
      const entryDirection = asText(entry.direction || entry.dir).toLowerCase()
      const resultDirection = resultRaw ? asText(resultRaw.direction || resultRaw.dir).toLowerCase() : ''
      const direction = (entryDirection === 'push' || entryDirection === 'pull')
        ? entryDirection
        : ((resultDirection === 'push' || resultDirection === 'pull') ? resultDirection : parsedLabel.direction)
      const entrySha = asText(entry.commitSha || entry.sha || entry.commit)
      const resultSha = resultRaw ? asText(resultRaw.commitSha || resultRaw.sha || resultRaw.commit) : ''
      const commitSha = entrySha || resultSha || parsedLabel.commitSha
      return {
        id: id,
        createdAt: asText(entry.createdAt || entry.at || entry.time),
        reason: asText(entry.reason || entry.kind),
        label: labelText,
        direction: direction,
        commitSha: commitSha,
        device: device,
        ok: ok,
        status: statusText,
        legacy: legacy,
        corrupt: corrupt,
        restorable: restorable,
        error: error,
        files: numberOr(entry.files != null ? entry.files : entries),
        entries: entries,
        bytes: numberOr(entry.bytes != null ? entry.bytes : entry.size),
        hasSettings: entry.hasSettings === true,
        hasPlugins: entry.hasPlugins === true,
        schema: entry.schema != null ? entry.schema : null,
      }
    }

    function normalizeBackupList(raw) {
      let list = []
      if (Array.isArray(raw)) list = raw
      else if (raw && typeof raw === 'object') {
        if (Array.isArray(raw.backups)) list = raw.backups
        else if (Array.isArray(raw.items)) list = raw.items
        else if (Array.isArray(raw.entries)) list = raw.entries
      }
      const out = []
      for (let i = 0; i < list.length && out.length < 50; i += 1) {
        const entry = normalizeBackup(list[i])
        if (entry) out.push(entry)
      }
      return out
    }

    function normalizeManualEntry(entry) {
      if (entry == null) return null
      if (typeof entry === 'string') {
        const path = entry.trim()
        return path ? { entry: '', path: path } : null
      }
      if (typeof entry !== 'object') {
        const path = String(entry)
        return path ? { entry: '', path: path } : null
      }
      // 只保留名称/路径；绝不携带配置值。
      const entryName = asText(entry.entry || entry.name || entry.id || entry.key)
      const path = asText(entry.path || entry.rel || entry.file || entry.label || entry.detail)
      if (!entryName && !path) return null
      return { entry: entryName, path: path }
    }

    function normalizeManual(raw) {
      const value = raw && typeof raw === 'object' ? raw : {}
      const pick = (list) => {
        const out = []
        if (!Array.isArray(list)) return out
        for (let i = 0; i < list.length && out.length < 200; i += 1) {
          const item = normalizeManualEntry(list[i])
          if (item) out.push(item)
        }
        return out
      }
      return { missing: pick(value.missing), preserved: pick(value.preserved) }
    }

    function normalizeSkippedBySource(raw) {
      const out = []
      const push = (entry, sourceHint) => {
        if (entry == null) return
        if (typeof entry === 'string') {
          const path = entry.trim()
          if (path || sourceHint) out.push({ source: sourceHint || '', path: path, reason: '', count: 1 })
          return
        }
        if (typeof entry !== 'object') return
        const path = asText(entry.path || entry.file || entry.rel || entry.key || entry.name || entry.label)
        const reason = asText(entry.reason || entry.code || entry.message)
        const source = asText(entry.source || entry.section || sourceHint)
        const count = isFinite(Number(entry.count)) && Number(entry.count) > 0 ? Number(entry.count) : 1
        if (!path && !reason && !source) return
        out.push({ source: source, path: path, reason: reason, count: count })
      }
      if (Array.isArray(raw)) {
        for (let i = 0; i < raw.length && out.length < 300; i += 1) push(raw[i], '')
      } else if (raw && typeof raw === 'object') {
        const keys = Object.keys(raw)
        for (let i = 0; i < keys.length && out.length < 300; i += 1) {
          const key = keys[i]
          const value = raw[key]
          if (typeof value === 'number') {
            out.push({ source: key, path: '', reason: '', count: value })
          } else if (Array.isArray(value)) {
            if (value.length === 0) out.push({ source: key, path: '', reason: '', count: 0 })
            for (let j = 0; j < value.length && out.length < 300; j += 1) push(value[j], key)
          } else if (value && typeof value === 'object') {
            if (Array.isArray(value.items)) {
              if (value.items.length === 0) push({ source: key, reason: asText(value.reason) }, key)
              for (let j = 0; j < value.items.length && out.length < 300; j += 1) push(value.items[j], key)
            } else {
              push(Object.assign({ source: key }, value), key)
            }
          } else if (typeof value === 'string') {
            push({ path: value, source: key }, key)
          }
        }
      }
      return out
    }

    function normalizeConflict(entry) {
      if (!entry || typeof entry !== 'object') return null
      const section = asText(entry.section || entry.sec) || 'settings'
      const key = asText(entry.key || entry.path || entry.rel || entry.name || entry.label)
      if (!key && !entry.label && !entry.localDeleted && !entry.remoteDeleted) return null
      const rawKind = String(entry.kind || entry.reason || entry.type || '').toLowerCase()
      let kind = rawKind
      if (!kind) {
        if (entry.remoteDeleted === true) kind = 'remote-deleted'
        else if (entry.localDeleted === true) kind = 'local-deleted'
        else kind = 'both-changed'
      }
      // 后端可能用 reason 表达语义，这里归一化成四种展示类别。
      if (/remote[-_]deleted/.test(kind) || entry.remoteDeleted === true) kind = 'remote-deleted'
      else if (/local[-_]deleted/.test(kind) || entry.localDeleted === true) kind = 'local-deleted'
      else if (/both/.test(kind)) kind = 'both-changed'
      return {
        section: section,
        key: key,
        id: section + ':' + key,
        label: asText(entry.label || entry.title || entry.name),
        kind: kind,
        localDeleted: entry.localDeleted === true || kind === 'local-deleted',
        remoteDeleted: entry.remoteDeleted === true || kind === 'remote-deleted',
        local: entry.local,
        remote: entry.remote,
        changedPaths: Array.isArray(entry.changedPaths)
          ? entry.changedPaths.filter((item) => typeof item === 'string' && item.trim()).slice(0, 20)
          : [],
      }
    }

    function normalizeConflicts(raw) {
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.conflicts) ? raw.conflicts : [])
      const out = []
      for (let i = 0; i < list.length && out.length < 500; i += 1) {
        const conflict = normalizeConflict(list[i])
        if (conflict) out.push(conflict)
      }
      return out
    }

    function normalizeDeletions(raw) {
      if (raw == null) return { items: [], count: 0 }
      if (typeof raw === 'number') return { items: [], count: isFinite(raw) && raw > 0 ? raw : 0 }
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : [])
      const items = []
      for (let i = 0; i < list.length && items.length < 300; i += 1) {
        const entry = list[i]
        if (entry == null) continue
        if (typeof entry === 'string') {
          items.push({ section: '', key: entry, path: entry, reason: '', conflict: false, applied: false })
          continue
        }
        if (typeof entry !== 'object') continue
        const path = asText(entry.path || entry.key || entry.rel || entry.name || entry.label)
        if (!path && !entry.section) continue
        items.push({
          section: asText(entry.section || entry.sec),
          key: asText(entry.key || path),
          path: path || asText(entry.key),
          reason: asText(entry.reason || entry.kind),
          conflict: entry.conflict === true,
          applied: entry.applied !== false,
        })
      }
      const declared = isFinite(Number(raw && raw.count)) ? Number(raw.count) : items.length
      return { items: items, count: Math.max(items.length, declared || 0) }
    }


    function normalizeStatus(raw) {
      const data = raw && typeof raw === 'object' ? raw : {}
      const st = data.state && typeof data.state === 'object' ? data.state : data
      const device = st.device && typeof st.device === 'object' ? st.device : null
      const remote = st.remote || data.remote
      const repoInfo = st.repoInfo || data.repoInfo
      const pending = data.pending != null ? data.pending : st.pending
      const pick = (key) => (data[key] !== undefined ? data[key] : st[key])
      const backupsRaw = pick('backups')
      return {
        repo: asText(st.repo || data.repo),
        branch: asText(st.branch || data.branch),
        device: device ? { id: asText(device.id), name: asText(device.name), platform: asText(device.platform) } : null,
        hasToken: !!(data.hasToken != null ? data.hasToken : st.hasToken),
        repoValid: (data.repoValid != null
          ? data.repoValid
          : repoInfo && typeof repoInfo === 'object'
            ? repoInfo.valid
            : undefined) !== false,
        pending: Array.isArray(pending) ? pending.length > 0 : !!pending,
        lastSync: normalizeSyncPoint(st.lastSync || data.lastSync),
        remote: remote && typeof remote === 'object'
          ? { commitSha: asText(remote.commitSha || remote.sha || remote.commit), at: asText(remote.at || remote.time) }
          : null,
        sectionsRaw: st.sections !== undefined ? st.sections : data.sections,
        baselineRevision: normalizeRevision(pick('baselineRevision')),
        backups: normalizeBackupList(backupsRaw),
        syncBusy: !!pick('syncBusy'),
        schedule: st.schedule || data.schedule || null,
        activeJob: st.activeJob || data.activeJob || null,
        raw: data,
      }
    }

    function normalizeSectionNames(raw) {
      const names = []
      if (Array.isArray(raw)) {
        for (let i = 0; i < raw.length; i += 1) {
          const entry = raw[i]
          if (typeof entry === 'string') names.push(entry)
          else if (entry && typeof entry === 'object' && asText(entry.name)) names.push(asText(entry.name))
        }
      } else if (raw && typeof raw === 'object') {
        const keys = Object.keys(raw)
        for (let i = 0; i < keys.length; i += 1) {
          const value = raw[keys[i]]
          if (value === true) names.push(keys[i])
          else if (value && typeof value === 'object' && value.enabled !== false) names.push(keys[i])
        }
      }
      return names
    }

    function normalizePreview(raw, direction) {
      const data = raw && typeof raw === 'object' ? raw : {}
      const src = data.preview && typeof data.preview === 'object' ? data.preview : data
      const conflicts = normalizeConflicts(src.conflicts !== undefined ? src.conflicts : data.conflicts)
      const conflictsTotalRaw = src.conflictsTotal !== undefined ? src.conflictsTotal : data.conflictsTotal
      const conflictsTotal = isFinite(Number(conflictsTotalRaw))
        ? Math.max(Number(conflictsTotalRaw) || 0, conflicts.length)
        : conflicts.length
      const conflictsTruncated = !!(src.conflictsTruncated != null ? src.conflictsTruncated : data.conflictsTruncated)
      const deletions = normalizeDeletions(src.deletions !== undefined ? src.deletions : data.deletions)
      const deletionsTotalRaw = src.deletionsTotal !== undefined ? src.deletionsTotal : data.deletionsTotal
      if (isFinite(Number(deletionsTotalRaw))) {
        const deletionsTotal = Math.max(Number(deletionsTotalRaw) || 0, deletions.items.length)
        if (deletionsTotal > deletions.count) deletions.count = deletionsTotal
      }
      const skippedBySource = normalizeSkippedBySource(src.skippedBySource !== undefined ? src.skippedBySource : data.skippedBySource)
      const skippedTotalRaw = src.skippedTotal !== undefined ? src.skippedTotal : data.skippedTotal
      let skippedSum = 0
      for (let i = 0; i < skippedBySource.length; i += 1) skippedSum += Number(skippedBySource[i].count) || 0
      const skippedTotal = isFinite(Number(skippedTotalRaw)) ? Number(skippedTotalRaw) : skippedSum
      const pinRaw = src.pin && typeof src.pin === 'object'
        ? src.pin
        : (data.pin && typeof data.pin === 'object' ? data.pin : null)
      const pin = pinRaw
        ? {
            kind: asText(pinRaw.kind),
            commitSha: asText(pinRaw.commitSha || pinRaw.sha || pinRaw.commit),
            shortSha: asText(pinRaw.shortSha || shortSha(pinRaw.commitSha || pinRaw.sha || pinRaw.commit)),
          }
        : null
      const summary = src.summary && typeof src.summary === 'object' ? src.summary : null
      return {
        token: asText(src.token || data.token || data.previewToken),
        direction: asText(src.direction || data.direction) || direction,
        sections: normalizeSectionNames(src.sections || data.sections),
        force: src.force === true || data.force === true,
        createdAt: asText(src.createdAt || data.createdAt),
        expiresAt: asText(src.expiresAt || data.expiresAt),
        summary: summary,
        warnings: normalizeWarnings(src.warnings || data.warnings),
        items: normalizeItems(src.items || data.items),
        sourceDeviceId: asText(src.sourceDeviceId || data.sourceDeviceId),
        ref: asText(src.ref || data.ref || (summary && summary.ref)),
        versions: Array.isArray(src.versions) ? src.versions : [],
        pin: pin,
        baselineRevision: normalizeRevision(src.baselineRevision !== undefined ? src.baselineRevision : data.baselineRevision),
        conflicts: conflicts,
        conflictsTotal: conflictsTotal,
        conflictsTruncated: conflictsTruncated,
        deletions: deletions,
        manual: normalizeManual(src.manual || data.manual),
        skippedBySource: skippedBySource,
        skippedTotal: skippedTotal,
      }
    }

    function normalizeOutcome(raw) {
      const data = raw && typeof raw === 'object' ? raw : {}
      const src = data.result && typeof data.result === 'object' ? data.result : data
      const applied = src.applied && typeof src.applied === 'object' ? src.applied : null
      const errorRaw = src.error
      const errorObj = errorRaw && typeof errorRaw === 'object' ? errorRaw : null
      const errorText = asText(typeof errorRaw === 'string' ? errorRaw : (errorObj && errorObj.message))
      const detailObj = errorObj && errorObj.detail && typeof errorObj.detail === 'object'
        ? errorObj.detail
        : (data.detail && typeof data.detail === 'object' ? data.detail : null)
      // 失败错误里可能没有结构化 backupId：从错误消息中的备份 ID（yyyyMMddHHmmss-xxxxxx）兜底提取。
      const backupFromMessage = (errorText.match(/[0-9]{14}-[a-f0-9]{6}/) || [])[0] || ''
      const backupId = asText(
        src.backupId
        || data.backupId
        || (applied && applied.backupId)
        || (errorObj && errorObj.backupId)
        || (detailObj && detailObj.backupId)
        || (data.job && data.job.backupId)
        || backupFromMessage,
      )
      return {
        commitSha: asText(src.commitSha || src.sha || src.commit),
        direction: asText(src.direction),
        summary: src.summary && typeof src.summary === 'object' ? src.summary : null,
        warnings: normalizeWarnings(src.warnings || data.warnings),
        applied: applied,
        ok: src.ok === false ? false : true,
        backupId: backupId,
        rolledBack: src.rolledBack === true || !!(applied && applied.rolledBack === true),
        restartRequired: src.restartRequired === true
          || !!(applied && (applied.restartRequired === true || applied.restart === true)),
        error: errorText,
        errorCode: asText(errorObj && errorObj.code) || asText(src.errorCode),
      }
    }

    function normalizeHistoryEntry(entry) {
      if (!entry || typeof entry !== 'object') return null
      const ok = entry.ok != null ? !!entry.ok : !entry.error
      return {
        at: asText(entry.at || entry.time || entry.date),
        direction: asText(entry.direction || entry.dir) || 'push',
        ok: ok,
        commitSha: asText(entry.commitSha || entry.sha || entry.commit),
        backupId: asText(entry.backupId),
        summary: entry.summary && typeof entry.summary === 'object' ? entry.summary : null,
        sections: normalizeSectionNames(entry.sections),
        warnings: normalizeWarnings(entry.warnings).filter((warning) => !isPushOnlyHistoryWarning(warning)),
        error: asText(entry.error && typeof entry.error === 'object' ? entry.error.message : entry.error),
        device: entry.device && typeof entry.device === 'object' ? { id: asText(entry.device.id), name: asText(entry.device.name) } : null,
        sourceDevice: entry.sourceDevice && typeof entry.sourceDevice === 'object' ? { id: asText(entry.sourceDevice.id), name: asText(entry.sourceDevice.name) } : null,
      }
    }

    function normalizeHistory(raw) {
      let list = []
      if (Array.isArray(raw)) {
        list = raw
      } else if (raw && typeof raw === 'object') {
        if (Array.isArray(raw.items)) list = raw.items
        else if (Array.isArray(raw.history)) list = raw.history
        else if (Array.isArray(raw.entries)) list = raw.entries
      }
      const out = []
      for (let i = 0; i < list.length; i += 1) {
        const entry = normalizeHistoryEntry(list[i])
        if (entry) out.push(entry)
      }
      out.sort((a, b) => String(b.at).localeCompare(String(a.at)))
      return out.slice(0, 10)
    }

    /// 备份标签形如 'push <device> <shortSha>' / 'pull <source> <shortSha>'，仅在缺少结构化字段时兜底解析。
    function parseBackupLabel(rawLabel) {
      const label = asText(rawLabel).trim()
      const out = { direction: '', commitSha: '' }
      if (!label) return out
      const lower = label.toLowerCase()
      if (/^push\b/.test(lower)) out.direction = 'push'
      else if (/^pull\b/.test(lower)) out.direction = 'pull'
      const tokens = label.split(/\s+/)
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        if (/^[0-9a-f]{7,40}$/i.test(tokens[i])) {
          out.commitSha = tokens[i]
          break
        }
      }
      return out
    }

    function shortBackupToken(id) {
      const text = asText(id)
      if (!text) return ''
      const parts = text.split(/[-_]/)
      return parts.length > 1 ? parts[parts.length - 1] : text
    }

    // 备份的 commitSha：优先顶层字段，其次 result，最后从 label 解析。
    function backupCommitSha(backup) {
      if (!backup || typeof backup !== 'object') return ''
      const direct = asText(backup.commitSha || backup.sha || backup.commit)
      if (direct) return direct
      const result = backup.result && typeof backup.result === 'object' ? backup.result : null
      if (result) {
        const fromResult = asText(result.commitSha || result.sha || result.commit)
        if (fromResult) return fromResult
      }
      return parseBackupLabel(backup.label).commitSha
    }

    // 备份的方向：优先顶层字段，其次 result，其次 label，最后 reason（旧数据兼容）。
    function backupDirection(backup) {
      if (!backup || typeof backup !== 'object') return ''
      const direct = asText(backup.direction || backup.dir).toLowerCase()
      if (direct === 'push' || direct === 'pull') return direct
      const result = backup.result && typeof backup.result === 'object' ? backup.result : null
      if (result) {
        const fromResult = asText(result.direction || result.dir).toLowerCase()
        if (fromResult === 'push' || fromResult === 'pull') return fromResult
      }
      const fromLabel = parseBackupLabel(backup.label).direction
      if (fromLabel) return fromLabel
      const reason = asText(backup.reason).toLowerCase()
      if (/push/.test(reason)) return 'push'
      if (/pull|auto/.test(reason)) return 'pull'
      return ''
    }

    // 短 sha 互相兼容：完整 40 位与 7/8 位短 sha 都按前缀匹配。
    function sameCommitSha(leftRaw, rightRaw) {
      const left = asText(leftRaw).trim().toLowerCase()
      const right = asText(rightRaw).trim().toLowerCase()
      if (!left || !right) return false
      if (left === right) return true
      const shortLeft = shortSha(left)
      const shortRight = shortSha(right)
      return shortLeft === shortRight || left.startsWith(shortRight) || right.startsWith(shortLeft)
    }

    // 历史行 → 备份：backupId 精确匹配优先；旧历史缺 backupId 时，push 历史按 commitSha 短 sha 匹配 push 备份。
    function findBackupForHistory(entry, backups) {
      if (!entry || !Array.isArray(backups)) return null
      const backupId = asText(entry.backupId)
      if (backupId) {
        for (let i = 0; i < backups.length; i += 1) {
          const backup = backups[i]
          if (backup && asText(backup.id) === backupId) return backup
        }
      }
      if (asText(entry.direction).toLowerCase() !== 'push') return null
      const sha = asText(entry.commitSha)
      if (!sha) return null
      for (let i = 0; i < backups.length; i += 1) {
        const backup = backups[i]
        if (!backup || backupDirection(backup) !== 'push') continue
        if (sameCommitSha(sha, backupCommitSha(backup))) return backup
      }
      return null
    }

    // 备份行 → 历史：backupId 精确匹配优先；旧历史缺 backupId 时，push 备份按 commitSha 短 sha 匹配 push 成功历史。
    function findHistoryForBackup(backup, historyItems) {
      if (!backup || !Array.isArray(historyItems)) return null
      const backupId = asText(backup.id)
      if (backupId) {
        for (let i = 0; i < historyItems.length; i += 1) {
          const entry = historyItems[i]
          if (entry && asText(entry.backupId) === backupId) return entry
        }
      }
      if (backupDirection(backup) !== 'push') return null
      const sha = backupCommitSha(backup)
      if (!sha) return null
      for (let i = 0; i < historyItems.length; i += 1) {
        const entry = historyItems[i]
        if (!entry || asText(entry.direction).toLowerCase() !== 'push') continue
        const ok = entry.ok != null ? !!entry.ok : !entry.error
        if (!ok) continue
        if (sameCommitSha(sha, entry.commitSha)) return entry
      }
      return null
    }

    function buildHistorySummary(t, summary) {
      const tiles = flattenSummary(summary, t)
      return tiles.slice(0, 3).map((tile) => tile.label + ' ' + tile.value).join(' · ')
    }

    function buildPreviewTiles(t, preview) {
      const items = Array.isArray(preview.items) ? preview.items : []
      const warnings = Array.isArray(preview.warnings) ? preview.warnings : []
      const tiles = []
      const seen = {}
      const summaryTiles = flattenSummary(preview.summary, t)
      for (let i = 0; i < summaryTiles.length && tiles.length < 6; i += 1) {
        if (seen[summaryTiles[i].label]) continue
        seen[summaryTiles[i].label] = true
        tiles.push(summaryTiles[i])
      }
      const kinds = countKinds(items)
      const derived = [
        { key: 'k-add', label: t('previewAdded'), count: kinds.add },
        { key: 'k-update', label: t('previewUpdated'), count: kinds.update },
        { key: 'k-delete', label: t('previewDeleted'), count: kinds.delete },
      ]
      for (let i = 0; i < derived.length && tiles.length < 7; i += 1) {
        const entry = derived[i]
        if (entry.count <= 0 || seen[entry.label]) continue
        seen[entry.label] = true
        tiles.push({ key: entry.key, label: entry.label, value: String(entry.count) })
      }
      const conflictsCount = Number(preview.conflictsTotal) || (Array.isArray(preview.conflicts) ? preview.conflicts.length : 0)
      if (conflictsCount > 0 && tiles.length < 8 && !seen[t('previewConflicts')]) {
        seen[t('previewConflicts')] = true
        tiles.push({ key: 'k-conflicts', label: t('previewConflicts'), value: String(conflictsCount) })
      }
      const deletionsCount = preview.deletions && Number(preview.deletions.count) > 0 ? Number(preview.deletions.count) : 0
      if (deletionsCount > 0 && tiles.length < 8 && !seen[t('previewDeletions')]) {
        seen[t('previewDeletions')] = true
        tiles.push({ key: 'k-deletions', label: t('previewDeletions'), value: String(deletionsCount) })
      }
      if (items.length > 0 && tiles.length < 8 && !seen[t('previewItemsCount')]) {
        seen[t('previewItemsCount')] = true
        tiles.push({ key: 'k-items', label: t('previewItemsCount'), value: String(items.length) })
      }
      if (!seen[t('previewWarnings')]) {
        tiles.push({ key: 'k-warnings', label: t('previewWarnings'), value: String(warnings.length) })
      }
      return tiles.slice(0, 8)
    }

    function buildSuccessText(t, outcome) {
      let text = t('previewOk')
      if (outcome.commitSha) text += ' · ' + t('previewCommit', { sha: shortSha(outcome.commitSha) })
      if (outcome.summary && outcome.summary.source && outcome.summary.source.name) text += ' · ' + t('historySourceName', { name: outcome.summary.source.name })
      if (outcome.warnings.length > 0) text += ' · ' + t('historyWarnings', { n: outcome.warnings.length })
      const applied = outcome.applied
      if (applied && (applied.restartRequired === true || applied.restart === true)) {
        text += ' · ' + t('restartRequired')
      }
      return text
    }

    function conflictKindLabel(t, kind) {
      const key = String(kind || '').toLowerCase()
      if (/remote[-_]deleted/.test(key)) return t('previewConflictRemoteDeleted')
      if (/local[-_]deleted/.test(key)) return t('previewConflictLocalDeleted')
      if (/local[-_]changed/.test(key)) return t('previewConflictLocalChanged')
      if (/both/.test(key)) return t('previewConflictBothChanged')
      return t('previewConflictOther')
    }

    function conflictReasonLabel(t, reason) {
      const key = String(reason || '').toLowerCase()
      if (!key) return ''
      if (/remote[-_]deleted/.test(key)) return t('previewReasonRemoteDeleted')
      if (/local[-_]changed/.test(key)) return t('previewReasonLocalChanged')
      if (/both/.test(key)) return t('previewReasonBothChanged')
      if (/secret/.test(key)) return t('previewReasonSecrets')
      if (/protected|exclud|hard/.test(key)) return t('previewReasonProtected')
      return key
    }

    function backupReasonLabel(t, backup) {
      const reason = String((backup && backup.reason) || '').toLowerCase()
      if (/restore/.test(reason)) return t('backupReasonPreRestore')
      // 旧版 auto-pull 备份归入「拉取前备份」，不再显示原始 reason。
      if (/auto/.test(reason)) return t('backupReasonPrePull')
      if (/push/.test(reason)) return t('backupReasonPrePush')
      if (/pull/.test(reason)) return t('backupReasonPrePull')
      if (/manual/.test(reason)) return t('backupReasonManual')
      const label = backup && backup.label ? asText(backup.label) : ''
      if (label) return label
      return reason ? humanizeKey(reason) : t('backupReasonManual')
    }

    function isRemoteDeletedConflict(conflict) {
      if (!conflict) return false
      return conflict.remoteDeleted === true || /remote[-_]deleted/.test(String(conflict.kind || '').toLowerCase())
    }

    // 远端已删除的冲突永远不允许选择「使用远端」：本机文件不会自动删除，只能手动删除。
    function isRemoteConflictBlocked(conflict) {
      return isRemoteDeletedConflict(conflict)
    }

    function conflictEffectiveChoice(resolutions, conflict) {
      if (isRemoteConflictBlocked(conflict)) return 'local'
      const res = resolutions && typeof resolutions === 'object' ? resolutions : {}
      const choices = res.choices && typeof res.choices === 'object' ? res.choices : {}
      const raw = conflict ? choices[conflict.id] : ''
      if (raw === 'remote' || raw === 'local') return raw
      return res.defaultMode === 'remote' ? 'remote' : 'local'
    }

    // 把选择状态转成后端要求的 resolutions 形态：
    // 'all-local' | 'all-remote' | {$default:'all-local'|'all-remote', '<section>:<key>':'local'|'remote'}。
    function buildResolutionsPayload(preview, resolutions) {
      const conflicts = preview && Array.isArray(preview.conflicts) ? preview.conflicts : []
      if (conflicts.length === 0) return undefined
      const res = resolutions && typeof resolutions === 'object' ? resolutions : {}
      const defaultMode = res.defaultMode === 'remote' ? 'remote' : 'local'
      const out = {}
      let overrides = 0
      let blockedCount = 0
      for (let i = 0; i < conflicts.length; i += 1) {
        const conflict = conflicts[i]
        if (!conflict || !conflict.id) continue
        if (defaultMode === 'remote' && isRemoteConflictBlocked(conflict)) blockedCount += 1
        const choice = conflictEffectiveChoice(res, conflict)
        if (choice !== defaultMode) {
          out[conflict.id] = choice
          overrides += 1
        }
      }
      // 后端校验：$default=all-remote 时，只要存在远端已删除的冲突就整体拒绝，
      // 即使逐项写了 local 也不行；冲突列表被截断时也可能有未展示的此类冲突。
      // 因此这种情况下改成显式列出每个冲突的选择（默认 all-local），语义等价且总能通过校验。
      const truncated = !!(preview && (preview.conflictsTruncated === true
        || (isFinite(Number(preview.conflictsTotal)) && Number(preview.conflictsTotal) > conflicts.length)))
      if (defaultMode === 'remote' && (blockedCount > 0 || truncated)) {
        const payload = { $default: 'all-local' }
        let remoteCount = 0
        for (let i = 0; i < conflicts.length; i += 1) {
          const conflict = conflicts[i]
          if (!conflict || !conflict.id) continue
          if (conflictEffectiveChoice(res, conflict) === 'remote') {
            payload[conflict.id] = 'remote'
            remoteCount += 1
          }
        }
        return remoteCount > 0 ? payload : 'all-local'
      }
      if (overrides === 0) return defaultMode === 'remote' ? 'all-remote' : 'all-local'
      const payload = { $default: defaultMode === 'remote' ? 'all-remote' : 'all-local' }
      const ids = Object.keys(out)
      for (let i = 0; i < ids.length; i += 1) payload[ids[i]] = out[ids[i]]
      return payload
    }

    // 冲突侧的展示文本：只显示状态/短 sha/大小等安全描述，绝不输出配置值或疑似密钥。
    function conflictSideSummary(t, value, deleted) {
      if (deleted === true) return t('previewConflictDeletedSide')
      if (value == null) return ''
      if (typeof value === 'boolean') return value ? t('previewConflictChangedSide') : ''
      if (typeof value === 'string') {
        const text = value.trim()
        if (!text || text.length > 64) return ''
        if (/sk-|ghp_|github_pat_|AKIA|Bearer\s|PRIVATE KEY|password|passwd|secret|token/i.test(text)) return ''
        if (/^[0-9a-f]{40}$/i.test(text)) return shortSha(text)
        if (/^(changed|modified|present|exists|new|added)$/i.test(text)) return t('previewConflictChangedSide')
        if (/^(deleted|missing|absent|removed)$/i.test(text)) return t('previewConflictDeletedSide')
        return text
      }
      if (typeof value === 'object') {
        const bits = []
        if (value.deleted === true) bits.push(t('previewConflictDeletedSide'))
        else if (value.changed === true || value.modified === true) bits.push(t('previewConflictChangedSide'))
        const sha = asText(value.sha || value.commitSha || value.hash)
        if (sha) bits.push(shortSha(sha))
        const state = asText(value.state || value.status || value.kind)
        if (state && bits.length === 0 && state.length <= 24) {
          if (/(change|modif|both)/i.test(state)) bits.push(t('previewConflictChangedSide'))
          else if (/delet|miss|absent/i.test(state)) bits.push(t('previewConflictDeletedSide'))
        }
        const size = value.size != null ? value.size : value.bytes
        if (size != null && isFinite(Number(size))) bits.push(formatBytes(Number(size)))
        return bits.join(' · ')
      }
      return ''
    }

    function manualItemText(item) {
      if (!item) return ''
      const entry = asText(item.entry)
      const path = asText(item.path)
      if (entry && path && entry !== path) return entry + ' · ' + path
      return path || entry
    }

    function conflictKeyText(conflict) {
      if (!conflict) return ''
      // 只展示名称/路径；后端约定不携带配置值。
      if (conflict.label) return conflict.label
      return conflict.key || ''
    }

    function normalizeRestoreResult(raw) {
      const data = raw && typeof raw === 'object' ? raw : {}
      const src = data.result && typeof data.result === 'object' ? data.result : data
      const warnings = normalizeWarnings(src.warnings !== undefined ? src.warnings : data.warnings)
      const errors = normalizeWarnings(src.errors !== undefined ? src.errors : data.errors)
      const changes = Array.isArray(src.changes) ? src.changes : (Array.isArray(data.changes) ? data.changes : [])
      const conflictsRaw = Array.isArray(src.conflicts) ? src.conflicts : (Array.isArray(data.conflicts) ? data.conflicts : [])
      const conflicts = []
      for (let i = 0; i < conflictsRaw.length && conflicts.length < 100; i += 1) {
        const item = conflictsRaw[i]
        if (!item || typeof item !== 'object') continue
        conflicts.push({
          section: asText(item.section),
          path: asText(item.path || item.key || item.name),
          reason: asText(item.reason || item.detail),
        })
      }
      // 兼容两种返回形态：{restored:number, skipped:number} 与 dryRun 的 {changes, conflicts}。
      const countValue = (value) => {
        if (Array.isArray(value)) return value.length
        const n = Number(value)
        return Number.isFinite(n) && n >= 0 ? n : null
      }
      let restored = countValue(src.restored)
      if (restored == null) restored = changes.filter((item) => item && item.action && item.action !== 'skip').length
      let skipped = countValue(src.skipped)
      if (skipped == null) skipped = changes.filter((item) => item && item.action === 'skip').length
      const needsConfirm = src.needsConfirm === true || src.conflict === true || data.needsConfirm === true || data.conflict === true || conflicts.length > 0
      return {
        restored: restored,
        skipped: skipped,
        backupId: asText(src.backupId || data.backupId),
        dryRun: src.dryRun === true || data.dryRun === true,
        warnings: warnings,
        errors: errors,
        changes: changes,
        conflicts: conflicts,
        needsConfirm: needsConfirm,
      }
    }

    /* ------------------------------------------------------------------ */
    /* HTTP client                                                         */
    /* ------------------------------------------------------------------ */

    function makeApiError(code, message, extra) {
      const error = new Error(message)
      error.code = code || 'request-failed'
      if (extra && typeof extra === 'object') {
        if (extra.detail !== undefined) error.detail = extra.detail
        if (extra.status !== undefined) error.status = extra.status
      }
      return error
    }

    async function api(path, options, t) {
      const opts = options || {}
      const init = { method: opts.method || 'GET' }
      if (opts.body !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(opts.body)
      }
      let response
      try {
        response = await fetch(API_BASE + String(path).replace(/^\//, ''), init)
      } catch (networkError) {
        throw makeApiError('network-error', t('errNetwork'))
      }
      let payload = null
      try {
        payload = await response.json()
      } catch (parseError) {
        payload = null
      }
      if (!payload || typeof payload !== 'object') {
        if (response.status === 401 || response.status === 403) throw makeApiError('unauthorized', t('errUnauthorized'))
        throw makeApiError('bad-response', t('errBadResponse'))
      }
      if (payload.ok !== true) {
        const detail = payload.error && typeof payload.error === 'object' ? payload.error : {}
        const errorDetail = detail.detail !== undefined ? detail.detail : (payload.detail !== undefined ? payload.detail : detail)
        throw makeApiError(
          asText(detail.code) || 'http-' + response.status,
          asText(detail.message) || t('errRequestFailed'),
          { detail: errorDetail, status: response.status },
        )
      }
      return payload.result
    }

    /* ------------------------------------------------------------------ */
    /* Shared bits                                                         */
    /* ------------------------------------------------------------------ */

    function Spinner() {
      return h('span', { className: 'op-spinner', 'aria-hidden': true })
    }

    /* ------------------------------------------------------------------ */
    /* Hero card — token setup and sync, one card                          */
    /* ------------------------------------------------------------------ */

    function HeroCard(props) {
      const t = props.t
      const data = props.data
      const canSync = props.canSync
      const sections = props.sections || {}
      const [token, setToken] = useState('')
      const [tokenBusy, setTokenBusy] = useState(false)
      const [tokenEdit, setTokenEdit] = useState(false)
      const [tokenConfirm, setTokenConfirm] = useState(false)
      const [tokenError, setTokenError] = useState(null)
      const [autoBusy, setAutoBusy] = useState(false)
      const [autoError, setAutoError] = useState(null)
      const [scheduleBusy, setScheduleBusy] = useState(false)
      const [scheduleError, setScheduleError] = useState(null)
      const confirmTimer = useRef(null)

      useEffect(() => () => {
        if (confirmTimer.current !== null) window.clearTimeout(confirmTimer.current)
      }, [])

      async function createRepoAutomatically() {
        if (autoBusy) return
        setAutoBusy(true)
        setAutoError(null)
        try {
          const result = await api('repo/auto', { method: 'POST', body: {} }, t)
          const repoValue = result && typeof result.repo === 'string' ? result.repo : ''
          if (!repoValue) throw makeApiError('repo-create-failed', t('repoAutoFailed'))
          props.pushToast(
            'success',
            result.created
              ? t('repoAutoCreated', { repo: repoValue })
              : t('repoAutoExisting', { repo: repoValue }),
          )
          props.onChanged()
        } catch (err) {
          setAutoError(errorMessage(t, err, 'repoAutoFailed'))
        } finally {
          setAutoBusy(false)
        }
      }

      async function saveToken() {
        const value = token.trim()
        if (value === '') {
          setTokenError(t('tokenRequired'))
          return
        }
        setTokenBusy(true)
        setTokenError(null)
        setAutoError(null)
        try {
          await api('token', { method: 'POST', body: { token: value } }, t)
          setToken('')
          setTokenEdit(false)
          props.pushToast('success', t('tokenSaved'))
          props.onChanged()
          // A single action: after the first token is saved, create the private
          // sync repository automatically so the user never has to configure one.
          if (!(data && data.repo)) await createRepoAutomatically()
        } catch (err) {
          setTokenError(errorMessage(t, err, 'tokenSaveFailed'))
        } finally {
          setTokenBusy(false)
        }
      }

      async function removeToken() {
        if (!tokenConfirm) {
          setTokenConfirm(true)
          if (confirmTimer.current !== null) window.clearTimeout(confirmTimer.current)
          confirmTimer.current = window.setTimeout(() => {
            confirmTimer.current = null
            setTokenConfirm(false)
          }, 4000)
          return
        }
        if (confirmTimer.current !== null) {
          window.clearTimeout(confirmTimer.current)
          confirmTimer.current = null
        }
        setTokenConfirm(false)
        setTokenBusy(true)
        setTokenError(null)
        try {
          await api('token', { method: 'DELETE' }, t)
          setToken('')
          setTokenEdit(false)
          props.pushToast('success', t('tokenRemoved'))
          props.onChanged()
          if (props.onTokenRemoved) props.onTokenRemoved()
        } catch (err) {
          setTokenError(errorMessage(t, err, 'tokenSaveFailed'))
        } finally {
          setTokenBusy(false)
        }
      }

      // Daily auto-sync: the host only needs to know enabled + local HH:MM.
      async function saveSchedule(patch) {
        if (scheduleBusy) return
        setScheduleBusy(true)
        setScheduleError(null)
        try {
          await api('schedule', { method: 'POST', body: patch }, t)
          props.onChanged()
        } catch (err) {
          setScheduleError(errorMessage(t, err, 'scheduleError'))
        } finally {
          setScheduleBusy(false)
        }
      }

      const hasToken = !!(data && data.hasToken)
      const repoValue = data ? data.repo || '' : ''
      const repoValid = !data || data.repoValid !== false
      const lastSync = data ? data.lastSync : null
      const remotePoint = data && data.remote ? data.remote : null
      const lastSyncSha = asText(lastSync && lastSync.commitSha) || asText(remotePoint && remotePoint.commitSha)
      const deviceText = data && data.device ? data.device.name || data.device.id || '' : ''

      const tokenInput = h('input', {
        className: 'op-input',
        type: 'password',
        value: token,
        placeholder: t('tokenPlaceholder'),
        autoComplete: 'off',
        spellCheck: false,
        disabled: tokenBusy,
        onChange: (event) => setToken(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            void saveToken()
          }
        },
      })

      const connectParts = []
      if (!hasToken) {
        const savedRepo = props.data && typeof props.data.repo === 'string' ? props.data.repo : ''
        connectParts.push(h('div', { className: 'op-conn' },
          h('span', { className: 'op-conn-dot', 'data-tone': 'idle' }),
          h('span', { className: 'op-conn-text' }, t('connDisconnected')),
          savedRepo ? h('span', { className: 'op-muted' }, t('connSavedRepo', { repo: savedRepo })) : null))
        connectParts.push(h('p', { className: 'op-hint', style: { margin: 0 } }, t('connHintFirst')))
        connectParts.push(h('div', { className: 'op-token-row' },
          tokenInput,
          h('button', {
            className: 'op-btn op-btn-lg',
            'data-primary': '1',
            type: 'button',
            disabled: tokenBusy,
            onClick: () => { void saveToken() },
          }, tokenBusy ? Spinner() : null, tokenBusy ? t('saving') : t('connSave'))))
        connectParts.push(h('div', { className: 'op-inline' },
          h('button', { className: 'op-linkbtn', type: 'button', onClick: openTokenPage }, t('tokenGenerate')),
          h('span', { className: 'op-hint' }, t('tokenHint'))))
        if (tokenError) connectParts.push(h('div', { className: 'op-hint', 'data-tone': 'error' }, tokenError))
      } else if (tokenEdit) {
        connectParts.push(h('div', { className: 'op-token-row' },
          tokenInput,
          h('button', { className: 'op-linkbtn', type: 'button', disabled: tokenBusy, onClick: openTokenPage }, t('tokenGenerateNew')),
          h('button', {
            className: 'op-btn',
            'data-primary': '1',
            type: 'button',
            disabled: tokenBusy,
            onClick: () => { void saveToken() },
          }, tokenBusy ? Spinner() : null, tokenBusy ? t('saving') : t('save')),
          h('button', {
            className: 'op-btn',
            type: 'button',
            disabled: tokenBusy,
            onClick: () => { setTokenEdit(false); setToken(''); setTokenError(null) },
          }, t('cancel'))))
        if (tokenError) connectParts.push(h('div', { className: 'op-hint', 'data-tone': 'error' }, tokenError))
      } else {
        connectParts.push(h('div', { className: 'op-conn' },
          h('span', { className: 'op-conn-dot' }),
          h('span', { className: 'op-conn-text' }, t('connConnected')),
          repoValue
            ? h('span', { className: 'op-conn-repo' }, repoValue)
            : h('span', { className: 'op-muted' }, t('connNoRepo'))))
        connectParts.push(h('div', { className: 'op-status-line' },
          deviceText ? h('span', null, t('connDevice', { device: deviceText })) : null,
          h('span', { className: 'op-muted' }, t('connTokenStored'))))
        if (!repoValid) connectParts.push(h('div', { className: 'op-hint', 'data-tone': 'warn' }, t('statusRepoInvalid')))

        const actions = []
        if (!repoValue) {
          actions.push(h('button', {
            key: 'create',
            className: 'op-btn op-btn-lg',
            'data-primary': '1',
            type: 'button',
            disabled: autoBusy || tokenBusy,
            onClick: () => { void createRepoAutomatically() },
          }, autoBusy ? Spinner() : null, autoBusy ? t('connCreating') : t('connCreateRepo')))
        }
        actions.push(h('button', {
          key: 'edit',
          className: 'op-linkbtn',
          type: 'button',
          disabled: tokenBusy,
          onClick: () => { setTokenEdit(true); setTokenError(null); setAutoError(null) },
        }, t('tokenEdit')))
        actions.push(h('button', {
          key: 'remove',
          className: 'op-linkbtn',
          type: 'button',
          disabled: tokenBusy,
          onClick: () => { void removeToken() },
        }, tokenConfirm ? t('tokenDeleteConfirm') : t('tokenDelete')))
        connectParts.push(h('div', { className: 'op-inline' }, actions))

        if (tokenConfirm) connectParts.push(h('div', { className: 'op-hint', 'data-tone': 'warn' }, t('tokenRemoveHint')))
        if (autoError) connectParts.push(h('div', { className: 'op-hint', 'data-tone': 'error' }, autoError))
        if (tokenError) connectParts.push(h('div', { className: 'op-hint', 'data-tone': 'error' }, tokenError))
      }

      // Section toggles live under the connection block so the panel stays a
      // single decision surface: connect once, choose what to carry, sync.
      let enabledCount = 0
      const sectionRows = []
      for (let i = 0; i < SEC_META.length; i += 1) {
        const meta = SEC_META[i]
        const item = sections[meta.name] || { enabled: false, defaultEnabled: false }
        if (item.enabled) enabledCount += 1
        const busy = props.sectionBusy === meta.name
        sectionRows.push(h('div', { className: 'op-toggle-row', key: meta.name },
          h('button', {
            type: 'button',
            className: 'op-switch',
            role: 'switch',
            'aria-checked': item.enabled ? 'true' : 'false',
            'aria-label': t(meta.label),
            title: t('a11ySwitch'),
            disabled: !!props.sectionBusy,
            onClick: () => props.onToggleSection(meta.name),
          }),
          h('div', { className: 'op-toggle-body' },
            h('div', { className: 'op-toggle-name' },
              t(meta.label),
              item.defaultEnabled ? h('span', { className: 'op-chip' }, t('sectionDefault')) : null,
              busy ? Spinner() : null),
            meta.desc ? h('div', { className: 'op-toggle-desc' }, t(meta.desc)) : null)))
      }

      const sectionsBlock = h('div', { className: 'op-sections-block' },
        h('div', { className: 'op-inline', style: { justifyContent: 'space-between' } },
          h('h2', { className: 'op-hero-title' }, t('sectionsTitle')),
          h('span', { className: 'op-chip', 'data-tone': 'brand' }, t('sectionsEnabled', { on: enabledCount, total: SECTION_ORDER.length }))),
        h('div', { className: 'op-section-grid' }, sectionRows),
        )

      function syncButton(direction) {
        const isPush = direction === 'push'
        const running = props.busyDirection === direction
        return h('button', {
          className: 'op-sync-btn',
          'data-dir': direction,
          type: 'button',
          disabled: !canSync || !!props.busyDirection,
          onClick: () => props.onPreview(direction),
        },
        h('span', { className: 'op-sync-btn-top' },
          running ? Spinner() : (isPush ? h(PushIcon, { size: 16 }) : h(PullIcon, { size: 16 })),
          isPush ? t('syncPush') : t('syncPull')),
        h('span', { className: 'op-sync-btn-desc' },
          running ? t('syncPreviewing') : (isPush ? t('syncPushDesc') : t('syncPullDesc'))),
        isPush ? null : h('span', { className: 'op-sync-btn-note' }, t('syncPullRestartNote')))
      }

      const syncParts = []
      if (lastSync) {
        syncParts.push(h('div', { className: 'op-status-line' },
          h('span', { className: 'op-muted' }, t('connLastSync')),
          h('span', {
            className: 'op-chip',
            'data-tone': lastSync.direction === 'push' ? 'brand' : 'success',
          }, lastSync.direction === 'push' ? t('syncPush') : t('syncPull')),
          h('span', { className: 'op-muted' }, relativeTime(t, lastSync.at)),
          lastSyncSha ? h('span', { className: 'op-chip op-mono' }, shortSha(lastSyncSha)) : null))
      } else {
        syncParts.push(h('div', { className: 'op-status-line' }, h('span', { className: 'op-muted' }, t('never'))))
      }
      // No "ready" line: the buttons are the signal. Only warn when the panel
      // cannot sync yet.
      if (!canSync) {
        syncParts.push(h('p', { className: 'op-hint', 'data-tone': 'warn', style: { margin: 0 } }, t('syncNeedConfig')))
      }
      if (props.error) {
        syncParts.push(h('div', { className: 'op-banner', 'data-tone': 'error' },
          h('span', { style: { flex: '1 1 auto' } },
            props.error.message,
            props.error.code ? ' (' + props.error.code + ')' : ''),
          props.error.backupId && typeof props.onRestoreBackup === 'function' ? h('button', {
            className: 'op-btn',
            'data-small': '1',
            type: 'button',
            onClick: () => props.onRestoreBackup(props.error.backupId),
          }, t('undoPullAction')) : null,
          h('button', {
            className: 'op-btn',
            'data-small': '1',
            type: 'button',
            onClick: () => props.onPreview(props.error.direction || 'push'),
          }, t('syncPreviewRetry'))))
      }

      const scheduleState = (props.schedule || (data && data.schedule)) || {}
      const scheduleEnabled = scheduleState.enabled === true
      const scheduleTime = typeof scheduleState.time === 'string' ? scheduleState.time : '18:00'

      const scheduleBlock = h('div', { className: 'op-schedule' },
        h('div', { className: 'op-schedule-row' },
          h('button', {
            type: 'button',
            className: 'op-switch',
            role: 'switch',
            'aria-checked': scheduleEnabled ? 'true' : 'false',
            'aria-label': t('scheduleLabel'),
            title: t('scheduleLabel'),
            disabled: scheduleBusy || !hasToken,
            onClick: () => { void saveSchedule({ enabled: !scheduleEnabled }) },
          }),
          h('span', { className: 'op-schedule-label' }, t('scheduleLabel')),
          scheduleEnabled
            ? h('input', {
                type: 'time',
                className: 'op-time',
                value: scheduleTime,
                disabled: scheduleBusy,
                'aria-label': t('scheduleLabel'),
                onChange: (event) => {
                  const value = event.target.value
                  if (value && value !== scheduleTime) void saveSchedule({ time: value })
                },
              })
            : null),
        scheduleEnabled
          ? h('p', { className: 'op-hint', style: { margin: 0 } }, t('scheduleHint', { time: scheduleTime }))
          : null,
        scheduleState.lastError
          ? h('div', { className: 'op-schedule-error' },
              h('p', { className: 'op-hint', 'data-tone': 'warn', style: { margin: 0 } }, scheduleState.lastError),
              h('button', {
                type: 'button',
                className: 'op-dismiss-x',
                title: t('scheduleDismiss'),
                'aria-label': t('scheduleDismiss'),
                disabled: scheduleBusy,
                onClick: () => { void saveSchedule({ clearError: true }) },
              }, '×'))
          : null,
        scheduleError
          ? h('p', { className: 'op-hint', 'data-tone': 'error', style: { margin: 0 } }, scheduleError)
          : null)

      return h('section', { className: 'op-hero' },
        h('div', { key: 'connect', className: 'op-hero-col' },
          h('h2', { className: 'op-hero-title' }, t('connTitle')),
          ...connectParts,
          sectionsBlock),
        h('div', { key: 'sync', className: 'op-hero-col' },
          h('h2', { className: 'op-hero-title' }, t('connSyncTitle')),
          h('div', { className: 'op-sync-stack' }, syncButton('push'), syncButton('pull')),
          ...syncParts,
          scheduleBlock))
    }

    /* ------------------------------------------------------------------ */
    /* History card                                                        */
    /* ------------------------------------------------------------------ */

    function HistoryCard({ t, history, backups, historyItems, linkedBackupId, hoveredBackupId, onToggleLink, onHoverLink, onRefresh }) {
      const [openWarn, setOpenWarn] = useState(-1)
      const backupList = Array.isArray(backups) ? backups : []
      const items = Array.isArray(historyItems) ? historyItems : (Array.isArray(history.items) ? history.items : [])
      let body
      if (history.error) {
        body = h('div', { className: 'op-banner', 'data-tone': 'error' },
          h('span', { style: { flex: '1 1 auto' } }, history.error),
          h('button', { className: 'op-btn', 'data-small': '1', type: 'button', onClick: onRefresh }, t('retry')))
      } else if (history.loading && items.length === 0) {
        body = h('div', { className: 'op-loading' }, Spinner(), t('loading'))
      } else if (items.length === 0) {
        body = h('div', { className: 'op-empty' }, h(HistoryIcon, { size: 20 }), t('historyEmpty'))
      } else {
        body = h('div', { className: 'op-history' }, items.map((entry, index) => {
          const isPush = entry.direction === 'push'
          const linkedBackup = findBackupForHistory(entry, backupList)
          const isLinked = !!(linkedBackup && linkedBackupId === linkedBackup.id)
          const isHoverLinked = !!(linkedBackup && hoveredBackupId === linkedBackup.id)
          const sectionLabels = entry.sections.map((name) => sectionShort(t, name))
          const meta = []
          // 设备/来源从 chip 移到副标题：历史标题只保留状态、时间、commit、关联与警告，避免折行。
          const place = isPush
            ? (entry.device && entry.device.name ? t('historyDeviceName', { name: entry.device.name }) : '')
            : (entry.sourceDevice && entry.sourceDevice.name
                ? t('historySourceName', { name: entry.sourceDevice.name })
                : (entry.device && entry.device.name ? t('historyDeviceName', { name: entry.device.name }) : ''))
          if (place) meta.push(place)
          if (sectionLabels.length > 0) meta.push(t('historySections', { list: sectionLabels.join(t('listSep')) }))
          else {
            const summaryText = buildHistorySummary(t, entry.summary)
            if (summaryText) meta.push(summaryText)
          }
          if (entry.error) meta.push(entry.error)
          const warnOpen = openWarn === index
          const statusKey = isPush ? (entry.ok ? 'historyPushOk' : 'historyPushFail') : (entry.ok ? 'historyPullOk' : 'historyPullFail')
          const statusTone = entry.ok ? (isPush ? 'brand' : 'success') : 'error'
          return h('div', {
            className: 'op-hist-row',
            key: entry.at + '-' + index,
            'data-paired': linkedBackup ? '1' : undefined,
            'data-linked': isLinked ? '1' : undefined,
            'data-hover-linked': isHoverLinked ? '1' : undefined,
            onMouseEnter: linkedBackup && typeof onHoverLink === 'function' ? () => onHoverLink(linkedBackup.id) : undefined,
            onMouseLeave: linkedBackup && typeof onHoverLink === 'function' ? () => onHoverLink('') : undefined,
          },
            h('span', { className: 'op-dot', 'data-tone': entry.ok ? 'success' : 'error' }),
            h('div', { className: 'op-hist-main' },
              h('div', { className: 'op-hist-title' },
                h('span', { className: 'op-chip', 'data-tone': statusTone }, t(statusKey)),
                h('span', { className: 'op-muted' }, relativeTime(t, entry.at)),
                entry.commitSha ? h('span', { className: 'op-chip op-mono' }, t('historyCommit', { sha: linkShortSha(entry.commitSha) })) : null,
                linkedBackup ? h('button', {
                  className: 'op-chip op-linkbtn',
                  type: 'button',
                  'aria-pressed': isLinked ? 'true' : 'false',
                  title: t('historyBackupLinkTitle', { id: linkedBackup.id }),
                  onClick: () => { if (typeof onToggleLink === 'function') onToggleLink(linkedBackup.id) },
                }, t('historyBackupLink')) : null,
                entry.warnings.length > 0
                  ? h('button', {
                      className: 'op-chip op-warnbtn',
                      'data-tone': 'warn',
                      type: 'button',
                      'aria-expanded': warnOpen ? 'true' : 'false',
                      title: entry.warnings.map((warn) => warn.message).join('\n'),
                      onClick: () => setOpenWarn(warnOpen ? -1 : index),
                    }, t('historyWarnings', { n: entry.warnings.length }), warnOpen ? ' ▴' : ' ▾')
                  : null),
              meta.join(' · ') ? h('div', { className: 'op-hist-meta' }, meta.join(' · ')) : null,
              warnOpen && entry.warnings.length > 0
                ? h('div', { className: 'op-hist-warn' }, entry.warnings.map((warn, warnIndex) => h('span', { key: warnIndex }, (warn.code ? warn.code + ': ' : '') + warn.message)))
                : null))
        }))
      }
      return h('section', { className: 'op-card' },
        h('div', { className: 'op-card-head' },
          h('h2', { className: 'op-card-title' }, t('historyTitle')),
          h('span', { className: 'op-card-note' }, t('historyHint')),
          h('button', {
            className: 'op-iconbtn',
            type: 'button',
            'aria-label': t('a11yRefresh'),
            title: t('refresh'),
            disabled: history.loading,
            onClick: onRefresh,
          }, history.loading ? Spinner() : h(RefreshIcon, { size: 14 }))),
        body)
    }

    /* ------------------------------------------------------------------ */
    /* Footer                                                              */
    /* ------------------------------------------------------------------ */

    function PanelFooter({ t }) {
      return h('footer', { className: 'op-foot' },
        h('a', {
          className: 'op-foot-link',
          href: ISSUES_URL,
          target: '_blank',
          rel: 'noreferrer noopener',
          title: t('feedback') + ' · ' + ISSUES_URL,
          'aria-label': t('feedback') + ' · ' + ISSUES_URL,
        }, h(FeedbackIcon, { size: 14 }), t('feedback')),
        h('span', { className: 'op-foot-dev' },
          h('span', { className: 'op-foot-dev-label' }, t('developedBy')),
          h('img', {
            className: 'op-foot-avatar',
            src: 'https://github.com/' + AUTHOR_NAME + '.png?size=32',
            alt: '',
            width: 16,
            height: 16,
            loading: 'lazy',
            draggable: false,
            onError: (event) => { event.currentTarget.style.display = 'none' },
          }),
          h('a', {
            className: 'op-foot-name',
            href: AUTHOR_URL,
            target: '_blank',
            rel: 'noreferrer noopener',
            title: AUTHOR_NAME + ' · ' + AUTHOR_URL,
            'aria-label': AUTHOR_NAME + ' · ' + AUTHOR_URL,
          }, AUTHOR_NAME)))
    }

    /* ------------------------------------------------------------------ */
    /* Preview dialog                                                      */
    /* ------------------------------------------------------------------ */

    function PreviewDialog(props) {
      const t = props.t
      const state = props.state
      const preview = state.preview
      const isPush = state.direction === 'push'
      const items = preview.items
      const warnings = preview.warnings
      const skippedCount = Number(preview.summary && preview.summary.totals && preview.summary.totals.skipped) || 0
      const tiles = buildPreviewTiles(t, preview)
      // 强制覆盖只对 push（覆盖远端已被其他设备更新的备份）有意义；拉取永远不提供这个选项。
      const showForce = isPush && (warnings.length > 0 || state.errorCode === 'REMOTE_AHEAD' || !!state.force)
      const dialogRef = useRef(null)

      useEffect(() => {
        if (dialogRef.current) {
          try {
            dialogRef.current.focus()
          } catch (error) {
            /* ignore */
          }
        }
      }, [])

      useEffect(() => {
        function onKey(event) {
          if (event.key === 'Escape' && !state.busy) props.onClose()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [state.busy, props.onClose])

      const sectionText = preview.sections.length > 0
        ? preview.sections.map((name) => sectionShort(t, name)).join(' · ')
        : ''

      const itemRows = items.length > 0
        ? h('div', { className: 'op-list' }, items.map((item, index) => h('div', { className: 'op-list-row', key: index },
            item.kind ? h('span', { className: 'op-chip', 'data-tone': kindTone(item.kind) }, kindLabel(t, item.kind)) : null,
            h('span', { className: 'op-list-path' }, item.path || '—'),
            item.detail ? h('span', { className: 'op-list-detail' }, item.detail) : null)))
        : h('div', { className: 'op-hint' }, t('previewItemsEmpty'))

      const warnBlock = warnings.length > 0
        ? h('div', { className: 'op-warn-list' }, warnings.map((warning, index) =>
            h('div', { key: index }, (warning.code ? warning.code + ': ' : '') + warning.message)))
        : h('div', { className: 'op-hint' }, t('previewWarningsNone'))

      const errorBlock = state.error
        ? h('div', { className: 'op-banner', 'data-tone': state.tone === 'warn' ? 'warn' : 'error' },
            h('span', { style: { flex: '1 1 auto' } }, state.error),
            state.errorCode ? h('span', { className: 'op-chip', 'data-tone': state.tone === 'warn' ? 'warn' : 'error' }, state.errorCode) : null)
        : null

      const tokenBlock = !preview.token
        ? h('div', { className: 'op-banner', 'data-tone': 'warn' }, t('previewTokenMissing'))
        : null

      const sourceDevices = preview.summary && Array.isArray(preview.summary.devices) ? preview.summary.devices : []
      // 「本设备」与远端设备列表里的本机条目是同一来源：合并成一项，避免重复显示
      const selfId = props.selfDevice && props.selfDevice.id ? String(props.selfDevice.id) : ''
      const selfRemote = selfId ? sourceDevices.find((device) => device && device.id === selfId) : null
      const otherDevices = selfId ? sourceDevices.filter((device) => !device || device.id !== selfId) : sourceDevices
      const selfName = (selfRemote && selfRemote.name)
        || (props.selfDevice && (props.selfDevice.name || props.selfDevice.id))
        || ''
      let selfLabel = selfName ? t('pullSourceSelfNamed', { name: selfName }) : t('pullSourceSelf')
      if (selfRemote && selfRemote.updatedAt) selfLabel += ' · ' + relativeTime(t, selfRemote.updatedAt)
      // 服务端会把 'self' 解析成真实设备 id 回传；这里归一化为 'self'，让合并后的本机项保持选中
      const selectedSource = preview.sourceDeviceId && preview.sourceDeviceId !== selfId ? preview.sourceDeviceId : 'self'
      const sourceBlock = !isPush && sourceDevices.length > 0 && typeof props.onSelectSource === 'function'
        ? h('div', { className: 'op-field' },
            h('span', { className: 'op-label' }, t('pullSourceLabel')),
            h('select', {
              className: 'op-select',
              value: selectedSource,
              disabled: state.busy,
              onChange: (event) => props.onSelectSource(event.currentTarget.value),
            },
              h('option', { value: 'self' }, selfLabel),
              otherDevices.length > 0 ? h('option', { value: 'latest' }, t('pullSourceLatest')) : null,
              otherDevices.map((device, index) => h('option', { key: device.id || String(index), value: device.id },
                (device.name || String(device.id || '').slice(0, 8)) + ' · ' + relativeTime(t, device.updatedAt)))))
        : null

      // 备份版本：拿到两个以上历史提交才给选择器；选中后按该 commit 重新预览（token 已记住 ref）
      const versions = Array.isArray(preview.versions) ? preview.versions : []
      const versionBlock = !isPush && versions.length > 1 && typeof props.onSelectVersion === 'function'
        ? h('div', { className: 'op-field' },
            h('span', { className: 'op-label' }, t('pullVersionLabel')),
            h('select', {
              className: 'op-select',
              value: preview.ref || 'latest',
              disabled: state.busy,
              onChange: (event) => props.onSelectVersion(event.currentTarget.value),
            },
              h('option', { value: 'latest' }, t('pullVersionLatest')),
              versions.map((version, index) => h('option', {
                key: version.sha || String(index),
                value: version.sha,
              }, String(version.shortSha || version.sha || '').slice(0, 7) + ' · ' + relativeTime(t, version.at))))
        )
        : null

      const expiryBlock = preview.expiresAt
        ? h('div', { className: 'op-hint' }, t('previewExpires', { time: formatDateTime(preview.expiresAt) }))
        : h('div', { className: 'op-hint' }, t('previewExpiredHint'))

      const conflicts = Array.isArray(preview.conflicts) ? preview.conflicts : []
      const conflictsTotal = Number(preview.conflictsTotal) || conflicts.length
      const conflictsTruncated = preview.conflictsTruncated === true || conflictsTotal > conflicts.length
      const resolutions = state.resolutions && typeof state.resolutions === 'object'
        ? state.resolutions
        : { defaultMode: 'local', choices: {} }
      const conflictRows = conflicts.map((conflict, index) => {
        const blocked = isRemoteConflictBlocked(conflict)
        const choice = conflictEffectiveChoice(resolutions, conflict)
        const keyText = conflictKeyText(conflict)
        const localSide = conflictSideSummary(t, conflict.local, conflict.localDeleted)
        const remoteSide = conflictSideSummary(t, conflict.remote, conflict.remoteDeleted)
        const keyId = conflict.id || String(index)
        return h('div', { className: 'op-conflict-row', key: keyId },
          h('div', { className: 'op-conflict-main' },
            h('div', { className: 'op-conflict-meta' },
              h('span', { className: 'op-chip' }, sectionShort(t, conflict.section || 'settings')),
              h('span', { className: 'op-chip', 'data-tone': 'warn' }, conflictKindLabel(t, conflict.kind)),
              conflict.localDeleted ? h('span', { className: 'op-chip', 'data-tone': 'error' }, t('previewConflictLocalDeleted')) : null,
              conflict.remoteDeleted ? h('span', { className: 'op-chip', 'data-tone': 'warn' }, t('previewConflictRemoteDeleted')) : null),
            h('div', { className: 'op-conflict-key' }, keyText || '—'),
            conflict.changedPaths && conflict.changedPaths.length > 0
              ? h('div', { className: 'op-conflict-side' }, conflict.changedPaths.join(' · '))
              : null,
            localSide || remoteSide
              ? h('div', { className: 'op-conflict-side' },
                  t('previewConflictSideLocal') + ': ' + (localSide || '—') + ' · ' + t('previewConflictSideRemote') + ': ' + (remoteSide || '—'))
              : null,
            blocked
              ? h('div', { className: 'op-conflict-hint' }, t('previewConflictRemoteBlocked') + ' · ' + t('previewConflictMirrorOffHint'))
              : null),
          h('div', { className: 'op-choice-group', role: 'group', 'aria-label': keyText || t('previewConflicts') },
            h('button', {
              type: 'button',
              className: 'op-choice',
              'data-active': choice === 'local' ? 'true' : 'false',
              'aria-pressed': choice === 'local' ? 'true' : 'false',
              disabled: state.busy,
              onClick: () => props.onSetResolution(conflict.id, 'local'),
            }, t('previewConflictKeepLocal')),
            h('button', {
              type: 'button',
              className: 'op-choice',
              'data-active': choice === 'remote' ? 'true' : 'false',
              'aria-pressed': choice === 'remote' ? 'true' : 'false',
              disabled: state.busy || blocked,
              title: blocked ? t('previewConflictRemoteBlocked') : undefined,
              onClick: () => props.onSetResolution(conflict.id, 'remote'),
            }, t('previewConflictUseRemote'))))
      })
      const conflictBlock = (conflicts.length > 0 || conflictsTotal > 0 || conflictsTruncated)
        ? h('div', { className: 'op-field' },
            h('div', { className: 'op-inline', style: { justifyContent: 'space-between' } },
              h('span', { className: 'op-label' }, t('previewConflicts') + ' · ' + conflictsTotal),
              h('div', { className: 'op-inline' },
                h('button', {
                  className: 'op-btn',
                  'data-small': '1',
                  type: 'button',
                  disabled: state.busy,
                  onClick: () => props.onSetAllResolutions('local'),
                }, t('previewConflictAllLocal')),
                h('button', {
                  className: 'op-btn',
                  'data-small': '1',
                  type: 'button',
                  disabled: state.busy,
                  onClick: () => props.onSetAllResolutions('remote'),
                }, t('previewConflictAllRemote')))),
            h('div', { className: 'op-hint' }, t('previewConflictsHint')),
            h('div', { className: 'op-conflict-list' }, conflictRows),
            conflictsTruncated
              ? h('div', { className: 'op-hint', 'data-tone': 'warn' }, t('previewConflictTruncated', { shown: conflicts.length, total: conflictsTotal }))
              : null)
        : null

      const pinSha = preview.pin ? (preview.pin.shortSha || shortSha(preview.pin.commitSha)) : ''
      const pinBlock = (pinSha || preview.baselineRevision)
        ? h('div', { className: 'op-inline' },
            pinSha
              ? h('span', {
                  className: 'op-chip op-mono',
                  title: preview.pin.commitSha || pinSha,
                }, t(preview.pin.kind === 'base' ? 'previewPinBase' : 'previewPinCommit', { sha: pinSha }))
              : null,
            preview.baselineRevision
              ? h('span', { className: 'op-chip' }, t('previewBaselineRevision', { rev: preview.baselineRevision }))
              : null)
        : null

      const manual = preview.manual || { missing: [], preserved: [] }
      const manualRows = []
      function pushManualGroup(key, label, list) {
        if (!Array.isArray(list) || list.length === 0) return
        manualRows.push(h('div', { className: 'op-field', key: key },
          h('span', { className: 'op-label' }, label),
          h('div', { className: 'op-list' }, list.map((item, index) =>
            h('div', { className: 'op-list-row', key: index },
              h('span', { className: 'op-list-path' }, manualItemText(item) || '—'))))))
      }
      pushManualGroup('missing', t('previewManualMissing', { n: manual.missing.length }), manual.missing)
      pushManualGroup('preserved', t('previewManualPreserved', { n: manual.preserved.length }), manual.preserved)
      const manualBlock = manualRows.length > 0
        ? h('div', { className: 'op-field' },
            h('span', { className: 'op-label' }, t('previewManual')),
            h('div', { className: 'op-hint' }, t('previewManualHint')),
            manualRows)
        : null

      const skippedBySource = Array.isArray(preview.skippedBySource) ? preview.skippedBySource : []
      let skippedSum = 0
      for (let i = 0; i < skippedBySource.length; i += 1) skippedSum += Number(skippedBySource[i].count) || 0
      const skippedTotal = Number(preview.skippedTotal) || skippedSum
      const skippedBlock = skippedBySource.length > 0
        ? h('div', { className: 'op-field' },
            h('span', { className: 'op-label' }, t('previewSkippedBySource') + (skippedTotal > 0 ? ' · ' + skippedTotal : '')),
            h('div', { className: 'op-hint' }, t('previewSkippedBySourceHint', { n: skippedTotal })),
            h('div', { className: 'op-list' }, skippedBySource.slice(0, 100).map((item, index) =>
              h('div', { className: 'op-list-row', key: index },
                h('span', { className: 'op-list-path' }, item.path || item.source || '—'),
                item.reason ? h('span', { className: 'op-list-detail' }, conflictReasonLabel(t, item.reason) || item.reason) : null,
                item.count > 1 ? h('span', { className: 'op-chip' }, '×' + item.count) : null))))
        : null

      const deletions = preview.deletions || { items: [], count: 0 }
      const deletionBlock = deletions.count > 0
        ? h('div', { className: 'op-field' },
            h('span', { className: 'op-label' }, t('previewDeletions') + ' · ' + deletions.count),
            h('div', { className: 'op-hint' }, t('previewDeletionsHint', { n: deletions.count })),
            deletions.items.length > 0
              ? h('div', { className: 'op-list' }, deletions.items.slice(0, 100).map((item, index) =>
                  h('div', { className: 'op-list-row', key: index },
                    item.section ? h('span', { className: 'op-chip' }, sectionShort(t, item.section)) : null,
                    h('span', { className: 'op-list-path' }, item.path || item.key || '—'),
                    item.reason ? h('span', { className: 'op-list-detail' }, conflictReasonLabel(t, item.reason) || item.reason) : null)))
              : null)
        : null

      return h('div', {
        className: 'op-overlay',
        onMouseDown: (event) => {
          if (event.target === event.currentTarget && !state.busy) props.onClose()
        },
      },
      h('div', {
        className: 'op-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('a11yDialog'),
        tabIndex: -1,
        ref: dialogRef,
      },
      h('div', { className: 'op-dialog-head' },
        h('div', { className: 'op-mark' }, isPush ? h(PushIcon, { size: 18 }) : h(PullIcon, { size: 18 })),
        h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
          h('h2', { className: 'op-dialog-title' },
            isPush ? t('previewTitlePush') : t('previewTitlePull'),
            h('span', { className: 'op-chip', 'data-tone': 'brand' }, isPush ? t('syncPush') : t('syncPull')),
            sectionText ? h('span', { className: 'op-card-note' }, sectionText) : null),
          preview.createdAt ? h('p', { className: 'op-sub', style: { margin: '2px 0 0' } }, relativeTime(t, preview.createdAt)) : null),
        h('button', {
          className: 'op-iconbtn',
          type: 'button',
          'aria-label': t('a11yClose'),
          disabled: state.busy,
          onClick: props.onClose,
        }, h(CloseIcon, { size: 14 }))),
      h('div', { className: 'op-dialog-body' },
        tiles.length > 0 ? h('div', { className: 'op-metrics' }, tiles.map((tile) =>
          h('div', { className: 'op-metric', key: tile.key },
            h('span', { className: 'op-metric-v' }, tile.value),
            h('span', { className: 'op-metric-k' }, tile.label)))) : null,
        tokenBlock,
        sourceBlock,
        versionBlock,
        pinBlock,
        conflictBlock,
        h('div', { className: 'op-field' },
          h('span', { className: 'op-label' }, t('previewItems') + (items.length > 0 ? ' · ' + items.length : '')),
          itemRows),
        skippedCount > 0 ? h('div', { className: 'op-hint' }, t('previewSkippedHint', { n: skippedCount })) : null,
        manualBlock,
        skippedBlock,
        deletionBlock,
        warnBlock,
        errorBlock,
        expiryBlock),
      h('div', { className: 'op-dialog-foot' },
        showForce ? h('label', { className: 'op-check' },
          h('input', {
            type: 'checkbox',
            checked: !!state.force,
            disabled: state.busy,
            onChange: (event) => props.onToggleForce(event.target.checked),
          }),
          t('previewForce')) : null,
        state.error && !state.busy && typeof props.onRebuild === 'function' ? h('button', {
          className: 'op-btn',
          'data-small': '1',
          type: 'button',
          onClick: props.onRebuild,
        }, h(RefreshIcon, { size: 12 }), t('syncPreviewRetry')) : null,
        h('span', { className: 'op-grow' }),
        h('button', {
          className: 'op-btn',
          type: 'button',
          disabled: state.busy,
          onClick: props.onClose,
        }, t('previewCancel')),
        h('button', {
          className: 'op-btn',
          'data-primary': '1',
          type: 'button',
          disabled: state.busy || !preview.token || Boolean(preview.summary && preview.summary.noData),
          onClick: props.onConfirm,
        },
        state.busy ? Spinner() : (isPush ? h(PushIcon, { size: 14 }) : h(PullIcon, { size: 14 })),
        state.busy ? t('previewRunning') : (isPush ? t('previewConfirmPush') : t('previewConfirmPull'))))))
    }

    /* ------------------------------------------------------------------ */
    /* Toasts                                                              */
    /* ------------------------------------------------------------------ */

    function ToastStack({ t, toasts, onDismiss }) {
      if (toasts.length === 0) return null
      return h('div', { className: 'op-toasts', role: 'status', 'aria-live': 'polite' },
        toasts.map((toast) => h('div', { className: 'op-toast', 'data-tone': toast.tone, key: toast.id },
          toast.tone === 'success' ? h(CheckIcon, { size: 14 }) : h(WarnIcon, { size: 14 }),
          h('span', { className: 'op-toast-msg' }, toast.text),
          h('button', {
            className: 'op-toast-close',
            type: 'button',
            'aria-label': t('dismiss'),
            onClick: () => onDismiss(toast.id),
          }, '×'))))
    }

    /* ------------------------------------------------------------------ */
    /* Panel                                                               */
    /* ------------------------------------------------------------------ */

    function RestartDialog({ t, onNow, onLater }) {
      return h('div', {
        className: 'op-overlay',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('restartTitle'),
        onClick: onLater,
      },
        h('div', { className: 'op-dialog', style: { maxWidth: '440px' }, onClick: (event) => { event.stopPropagation() } },
          h('div', { className: 'op-dialog-head' },
            h('h2', { className: 'op-dialog-title' }, t('restartTitle'))),
          h('div', { className: 'op-dialog-body' },
            h('p', { style: { margin: 0, lineHeight: 1.6 } }, t('restartBody'))),
          h('div', { className: 'op-dialog-foot' },
            h('button', { className: 'op-btn', type: 'button', onClick: onLater }, t('restartLater')),
            h('button', { className: 'op-btn', type: 'button', 'data-primary': 'true', onClick: onNow }, t('restartNow')))))
    }

    function PullResultCard({ t, result, onUndo, onDismiss }) {
      if (!result) return null
      const tone = result.ok && !result.rolledBack ? 'success' : 'error'
      return h('div', { className: 'op-pull-result', 'data-tone': tone },
        h('span', { className: 'op-pull-result-msg' }, result.message || t('previewOk')),
        result.backupId && typeof onUndo === 'function' ? h('button', {
          className: 'op-btn',
          'data-small': '1',
          type: 'button',
          'aria-label': t('undoPullActionAria', { id: result.backupId }),
          onClick: () => onUndo(result.backupId),
        }, t('undoPullAction')) : null,
        h('button', {
          className: 'op-btn',
          'data-small': '1',
          type: 'button',
          onClick: onDismiss,
        }, t('pullResultDismiss')))
    }

    function BackupsCard(props) {
      const t = props.t
      const backups = Array.isArray(props.backups) ? props.backups : []
      const historyItems = Array.isArray(props.historyItems) ? props.historyItems : []
      const linkedBackupId = props.linkedBackupId || null
      let body
      if (props.error) {
        body = h('div', { className: 'op-banner', 'data-tone': 'error' },
          h('span', { style: { flex: '1 1 auto' } }, props.error),
          h('button', { className: 'op-btn', 'data-small': '1', type: 'button', onClick: props.onRefresh }, t('retry')))
      } else if (props.loading && backups.length === 0) {
        body = h('div', { className: 'op-loading' }, Spinner(), t('backupsLoading'))
      } else if (backups.length === 0) {
        body = h('div', { className: 'op-empty' }, t('backupsEmpty'))
      } else {
        body = h('div', { className: 'op-backups' }, backups.map((backup) => {
          const corrupt = backup.corrupt === true
          const legacy = backup.legacy === true
          const ok = backup.ok !== false
          const restorable = backup.restorable !== false && !corrupt && !legacy
          const linkedHistory = findHistoryForBackup(backup, historyItems)
          const isLinked = !!(linkedHistory && linkedBackupId === backup.id)
          const isHoverLinked = !!(linkedHistory && props.hoveredBackupId === backup.id)
          const linkedDirection = linkedHistory ? asText(linkedHistory.direction).toLowerCase() : ''
          const linkedSha = linkShortSha(backupCommitSha(backup) || (linkedHistory ? linkedHistory.commitSha : ''))
          const meta = []
          if (backup.createdAt) meta.push(relativeTime(t, backup.createdAt))
          if (backup.device && backup.device.name) meta.push(t('backupDevice', { name: backup.device.name }))
          const fileCount = backup.files > 0 ? backup.files : backup.entries
          if (fileCount > 0) meta.push(t('backupFiles', { n: fileCount }))
          if (backup.bytes > 0) meta.push(formatBytes(backup.bytes))
          if (backup.hasSettings) meta.push(t('backupHasSettings'))
          if (backup.hasPlugins) meta.push(t('backupHasPlugins'))
          // push 备份已关联历史时，sha 已由关联 chip 展示，不再重复原始 label。
          if (backup.label && !(linkedHistory && linkedDirection === 'push')) meta.push(backup.label)
          // 正常备份只靠行首绿点表示状态，不再占一个「正常」chip；异常/旧版才显示状态 chip。
          const showStatus = legacy || corrupt || !ok
          const statusLabel = legacy ? t('backupLegacy') : (corrupt ? t('backupCorrupt') : (ok ? t('backupOk') : t('backupFailed')))
          const statusTone = legacy ? 'idle' : ((corrupt || !ok) ? 'error' : 'success')
          let linkText = ''
          if (linkedHistory) {
            if (linkedDirection === 'push' && linkedSha) linkText = t('backupHistoryLinkPush', { sha: linkedSha })
            else if (linkedDirection === 'pull') linkText = t('backupHistoryLinkPull')
            else linkText = t('backupHistoryLink')
          }
          return h('div', {
            className: 'op-backup-row',
            key: backup.id,
            'data-paired': linkedHistory ? '1' : undefined,
            'data-linked': isLinked ? '1' : undefined,
            'data-hover-linked': isHoverLinked ? '1' : undefined,
            onMouseEnter: linkedHistory && typeof props.onHoverLink === 'function' ? () => props.onHoverLink(backup.id) : undefined,
            onMouseLeave: linkedHistory && typeof props.onHoverLink === 'function' ? () => props.onHoverLink('') : undefined,
          },
            h('span', { className: 'op-dot', 'data-tone': statusTone }),
            h('div', { className: 'op-backup-main' },
              h('div', { className: 'op-backup-title' },
                h('span', { className: 'op-chip op-mono' }, backup.id),
                showStatus ? h('span', { className: 'op-chip', 'data-tone': statusTone }, statusLabel) : null,
                h('span', { className: 'op-chip' }, backupReasonLabel(t, backup)),
                linkedHistory ? h('button', {
                  className: 'op-chip op-linkbtn',
                  type: 'button',
                  'aria-pressed': isLinked ? 'true' : 'false',
                  title: t('backupHistoryLinkTitle', { id: backup.id }),
                  onClick: () => { if (typeof props.onToggleLink === 'function') props.onToggleLink(backup.id) },
                }, linkText) : null),
              meta.length > 0 ? h('div', { className: 'op-backup-meta' }, meta.join(' · ')) : null,
              backup.error ? h('div', { className: 'op-hint', 'data-tone': 'error' }, backup.error) : null,
              !restorable ? h('div', { className: 'op-hint' }, t('backupNotRestorable')) : null),
            h('button', {
              className: 'op-btn',
              'data-small': '1',
              type: 'button',
              disabled: !!props.busy || !restorable,
              title: !restorable ? t('backupNotRestorable') : t('backupRestoreAria', { id: backup.id }),
              'aria-label': t('backupRestoreAria', { id: backup.id }),
              onClick: () => props.onRestore(backup.id),
            }, props.busy && props.busyId === backup.id ? Spinner() : t('backupRestore')))
        }))
      }
      return h('section', { className: 'op-card' },
        h('div', { className: 'op-card-head' },
          h('h2', { className: 'op-card-title' }, t('backupsTitle')),
          h('span', { className: 'op-card-note' }, t('backupsHint')),
          h('button', {
            className: 'op-iconbtn',
            type: 'button',
            'aria-label': t('backupsRefresh'),
            title: t('backupsRefresh'),
            disabled: props.loading,
            onClick: props.onRefresh,
          }, props.loading ? Spinner() : h(RefreshIcon, { size: 14 }))),
        body)
    }

    function RestoreDialog(props) {
      const t = props.t
      const state = props.state || {}
      const backupId = state.backupId || ''
      const phase = state.phase || 'confirm'
      const busy = phase === 'previewing' || phase === 'busy'
      const titleKey = state.purpose === 'undo' ? 'restoreTitleUndo' : 'restoreTitleBackup'
      const bodyKey = state.purpose === 'undo' ? 'restoreConfirmBodyUndo' : 'restoreConfirmBody'
      const preview = state.preview && typeof state.preview === 'object' ? state.preview : null
      const conflictPhase = phase === 'conflict' || state.conflict === true
      const bodyParts = []
      if (phase === 'previewing') {
        bodyParts.push(h('p', { key: 'p' }, t('restorePreviewing')))
      } else if (phase === 'busy') {
        bodyParts.push(h('p', { key: 'p' }, Spinner(), ' ', t('restoreRunning')))
      } else if (conflictPhase) {
        bodyParts.push(h('div', { key: 'err', className: 'op-banner', 'data-tone': 'warn' },
          h('span', { style: { flex: '1 1 auto' } },
            state.error || t('errorRestoreConflict'),
            state.errorCode ? ' (' + state.errorCode + ')' : '')))
        bodyParts.push(h('p', { key: 'hint' }, t('restoreForceHint')))
      } else if (phase === 'error') {
        bodyParts.push(h('div', { key: 'err', className: 'op-banner', 'data-tone': 'error' },
          h('span', { style: { flex: '1 1 auto' } },
            state.error || t('restoreFailed'),
            state.errorCode ? ' (' + state.errorCode + ')' : '')))
      } else {
        bodyParts.push(h('p', { key: 'p' }, t(bodyKey, { id: backupId })))
      }
      if (preview && (phase === 'confirm' || conflictPhase)) {
        const restored = Number(preview.restored) || 0
        const skipped = Number(preview.skipped) || 0
        if (restored > 0 || skipped > 0 || conflictPhase) {
          bodyParts.push(h('p', { key: 'counts', className: 'op-hint' }, t('restorePreviewCounts', { restored: restored, skipped: skipped })))
        }
        const conflictList = Array.isArray(preview.conflicts) ? preview.conflicts : []
        if (conflictList.length > 0) {
          bodyParts.push(h('div', { key: 'conflicts', className: 'op-warn-list' },
            h('div', { className: 'op-hint' }, t('restoreConflictsTitle', { n: conflictList.length })),
            conflictList.slice(0, 20).map((item, index) => h('div', { key: 'c' + index },
              (item.section ? item.section + '/' : '') + (item.path || '') + (item.reason ? ' — ' + item.reason : '')))))
        }
        const errList = normalizeWarnings(preview.errors)
        if (errList.length > 0) {
          bodyParts.push(h('div', { key: 'perr', className: 'op-warn-list' },
            h('div', { className: 'op-hint', 'data-tone': 'error' }, t('restoreErrors', { n: errList.length })),
            errList.map((item, index) => h('div', { key: 'e' + index }, item.message))))
        }
        const warnList = normalizeWarnings(preview.warnings)
        if (warnList.length > 0) {
          bodyParts.push(h('div', { key: 'warn', className: 'op-warn-list' },
            h('div', { className: 'op-hint' }, t('restoreWarnings')),
            warnList.map((warning, index) => h('div', { key: index }, (warning.code ? warning.code + ': ' : '') + warning.message))))
        }
      }
      let actions
      if (conflictPhase) {
        actions = [
          h('button', { key: 'cancel', className: 'op-btn', type: 'button', disabled: busy, onClick: props.onCancel }, t('cancel')),
          h('button', { key: 'force', className: 'op-btn', 'data-primary': '1', type: 'button', disabled: busy, onClick: props.onForce }, busy ? Spinner() : t('restoreForce')),
        ]
      } else if (phase === 'error') {
        actions = [
          h('button', { key: 'cancel', className: 'op-btn', type: 'button', disabled: busy, onClick: props.onCancel }, t('cancel')),
          h('button', { key: 'retry', className: 'op-btn', 'data-primary': '1', type: 'button', disabled: busy, onClick: props.onRetry }, t('retry')),
        ]
      } else {
        actions = [
          h('button', { key: 'cancel', className: 'op-btn', type: 'button', disabled: busy, onClick: props.onCancel }, t('cancel')),
          h('button', { key: 'confirm', className: 'op-btn', 'data-primary': '1', type: 'button', disabled: busy, onClick: props.onConfirm }, busy ? Spinner() : t('restoreConfirm')),
        ]
      }
      return h('div', {
        className: 'op-overlay',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t(titleKey),
        onMouseDown: (event) => {
          if (event.target === event.currentTarget && !busy) props.onCancel()
        },
      },
        h('div', { className: 'op-dialog', style: { maxWidth: '520px' }, onClick: (event) => { event.stopPropagation() } },
          h('div', { className: 'op-dialog-head' },
            h('h2', { className: 'op-dialog-title' }, t(titleKey),
              backupId ? h('span', { className: 'op-chip op-mono' }, backupId) : null)),
          h('div', { className: 'op-dialog-body' },
            h('div', { className: 'op-restore-body' }, bodyParts)),
          h('div', { className: 'op-dialog-foot' }, actions)))
    }


    function OnePackPanel(rawProps) {
      const props = rawProps || {}
      const t = pickT(props.t)

      const [status, setStatus] = useState({ loading: true, error: null, data: null })
      const [sectionsOverride, setSectionsOverride] = useState(null)
      const [sectionBusy, setSectionBusy] = useState(null)
      const [history, setHistory] = useState({ loading: true, error: null, items: [] })
      const [refreshing, setRefreshing] = useState(false)
      const [previewBusy, setPreviewBusy] = useState(null)
      const [syncError, setSyncError] = useState(null)
      const [dialog, setDialog] = useState(null)
      const [bgJob, setBgJob] = useState(null)
      const [restartPrompt, setRestartPrompt] = useState(false)
      const [toasts, setToasts] = useState([])
      const [pullResult, setPullResult] = useState(null)
      const [restoreDialog, setRestoreDialog] = useState(null)
      const [backupsBusy, setBackupsBusy] = useState(false)
      const [backupsError, setBackupsError] = useState(null)
      const [linkedBackupId, setLinkedBackupId] = useState(null)
      const [hoveredBackupId, setHoveredBackupId] = useState(null)

      const tRef = useRef(t)
      tRef.current = t
      const statusSeq = useRef(0)
      const historySeq = useRef(0)
      const toastTimers = useRef([])

      const pushToast = useCallback((tone, text) => {
        const id = 'op-toast-' + Date.now() + '-' + Math.random().toString(16).slice(2)
        setToasts((prev) => prev.concat([{ id: id, tone: tone, text: text }]))
        const timer = window.setTimeout(() => {
          setToasts((prev) => prev.filter((item) => item.id !== id))
        }, 4500)
        toastTimers.current.push(timer)
      }, [])

      const dismissToast = useCallback((id) => {
        setToasts((prev) => prev.filter((item) => item.id !== id))
      }, [])

      // 备份 ↔ 历史联动：再次点击同一备份取消选中。
      const toggleLinkBackup = useCallback((id) => {
        const target = asText(id)
        if (!target) return
        if (linkedBackupId === target) {
          // 取消时顺手清掉悬停高亮：指针还停在行上，否则会看起来像没取消。
          setLinkedBackupId(null)
          setHoveredBackupId(null)
        } else {
          setLinkedBackupId(target)
        }
      }, [linkedBackupId])

      // 悬停任一侧的成对记录时临时高亮这一对；离开即取消，不影响点击固定的联动。
      const hoverLinkBackup = useCallback((id) => {
        setHoveredBackupId(asText(id) || null)
      }, [])

      useEffect(() => () => {
        for (let i = 0; i < toastTimers.current.length; i += 1) window.clearTimeout(toastTimers.current[i])
      }, [])

      // 切到别的页面再回来时，面板状态会重建；这里根据 status.activeJob 恢复
      // 「推送中/拉取中」提示并继续轮询，避免用户误以为任务没在跑。
      const resumedJobRef = useRef('')
      useEffect(() => {
        const current = status.data
        const job = current && current.activeJob
        if (!job || !job.id) return
        if (resumedJobRef.current === job.id) return
        resumedJobRef.current = job.id
        setBgJob({ id: job.id, direction: job.direction === 'pull' ? 'pull' : 'push' })
        void pollJob(job.id, job.direction === 'pull' ? 'pull' : 'push')
      }, [status.data])

      const loadStatus = useCallback(async (initial) => {
        const seq = ++statusSeq.current
        if (initial) {
          setStatus((prev) => ({ loading: true, error: prev.data ? prev.error : null, data: prev.data }))
        }
        try {
          const tCurrent = tRef.current
          let rawSections = null
          try {
            rawSections = await api('sections', {}, tCurrent)
          } catch (sectionsError) {
            rawSections = null
          }
          const raw = await api('status', {}, tCurrent)
          if (seq !== statusSeq.current) return
          const data = normalizeStatus(raw)
          data.sections = normalizeSections(data.sectionsRaw, normalizeSectionsMeta(rawSections))
          // 兼容：旧后端 /status 不带 backups 时，退回 GET /backups?limit=10；失败不影响主流程。
          const hasBackupsField = !!(raw && typeof raw === 'object'
            && (raw.backups !== undefined || (raw.state && raw.state.backups !== undefined)))
          if (!hasBackupsField) {
            try {
              const backupsRaw = await api('backups?limit=10', {}, tCurrent)
              if (seq !== statusSeq.current) return
              data.backups = normalizeBackupList(backupsRaw)
            } catch (backupsError) {
              data.backups = []
            }
          }
          setStatus({ loading: false, error: null, data: data })
          setSectionsOverride(null)
          setMirrorOverride(null)
          setAllowOverride(null)
          setBackupsError(null)
        } catch (error) {
          if (seq !== statusSeq.current) return
          const message = errorMessage(tRef.current, error, 'errStatusLoad')
          setStatus((prev) => ({ loading: false, error: message, data: prev.data }))
        }
      }, [])

      const loadHistory = useCallback(async (initial) => {
        const seq = ++historySeq.current
        if (initial) {
          setHistory((prev) => ({ loading: true, error: prev.items.length ? prev.error : null, items: prev.items }))
        }
        try {
          const raw = await api('history?limit=10', {}, tRef.current)
          if (seq !== historySeq.current) return
          setHistory({ loading: false, error: null, items: normalizeHistory(raw) })
        } catch (error) {
          if (seq !== historySeq.current) return
          const message = errorMessage(tRef.current, error, 'historyFailed')
          setHistory((prev) => ({ loading: false, error: message, items: prev.items }))
        }
      }, [])

      useEffect(() => {
        void loadStatus(true)
        void loadHistory(true)
      }, [loadStatus, loadHistory])

      useEffect(() => { ensureStyles() }, [])

      const data = status.data
      const sections = sectionsOverride || (data && data.sections) || normalizeSections(null, null)
      const backups = data && Array.isArray(data.backups) ? data.backups : []
      const canSync = !!(data && data.repo && data.hasToken && data.repoValid !== false)

      // 预览计划约 10 分钟过期；等到期后自动刷新一次状态，避免顶部遗留「有未执行的计划」。
      useEffect(() => {
        if (!data || !data.pending) return undefined
        const timer = window.setTimeout(() => { void loadStatus(false) }, 30 * 1000)
        return () => window.clearTimeout(timer)
      }, [data && data.pending, loadStatus])

      async function refreshAll() {
        setRefreshing(true)
        try {
          await Promise.all([loadStatus(false), loadHistory(false)])
        } finally {
          setRefreshing(false)
        }
      }

      async function toggleSection(name) {
        if (sectionBusy) return
        const current = sections
        const next = Object.assign({}, current)
        next[name] = Object.assign({}, current[name], { enabled: !current[name].enabled })
        const payload = {}
        for (let i = 0; i < SECTION_ORDER.length; i += 1) payload[SECTION_ORDER[i]] = !!next[SECTION_ORDER[i]].enabled
        setSectionBusy(name)
        setSectionsOverride(next)
        try {
          await api('state', { method: 'POST', body: { sections: payload } }, t)
          pushToast('success', t('saved'))
        } catch (error) {
          setSectionsOverride(current)
          pushToast('error', errorMessage(t, error, 'sectionUpdateFailed'))
        } finally {
          setSectionBusy(null)
        }
      }

      const loadBackups = useCallback(async () => {
        setBackupsBusy(true)
        setBackupsError(null)
        try {
          const raw = await api('backups?limit=10', {}, tRef.current)
          const list = normalizeBackupList(raw)
          setStatus((prev) => (prev.data ? Object.assign({}, prev, { data: Object.assign({}, prev.data, { backups: list }) }) : prev))
        } catch (error) {
          setBackupsError(errorMessage(tRef.current, error, 'backupsLoadFailed'))
        } finally {
          setBackupsBusy(false)
        }
      }, [])

      function setRestoreFailure(current, error) {
        const code = error && error.code ? error.code : ''
        if (code === 'RESTORE_CONFLICT') {
          setRestoreDialog((prev) => (prev ? Object.assign({}, prev, {
            phase: 'conflict',
            conflict: true,
            busy: false,
            error: errorMessage(tRef.current, error, 'errorRestoreConflict'),
            errorCode: code,
          }) : prev))
          return
        }
        setRestoreDialog((prev) => (prev ? Object.assign({}, prev, {
          phase: 'error',
          busy: false,
          error: errorMessage(tRef.current, error, 'restoreFailed'),
          errorCode: code,
        }) : prev))
      }

      async function beginRestore(backupId, purpose) {
        if (!backupId) return
        setRestoreDialog({
          backupId: backupId,
          purpose: purpose === 'undo' ? 'undo' : 'backup',
          phase: 'previewing',
          busy: true,
          preview: null,
          conflict: false,
          error: null,
          errorCode: null,
        })
        try {
          // 先 dryRun 预览恢复内容；有冲突时再进入确认/强制恢复流程。
          const raw = await api('backups/restore', { method: 'POST', body: { backupId: backupId, dryRun: true } }, tRef.current)
          const res = normalizeRestoreResult(raw)
          setRestoreDialog((prev) => (prev ? Object.assign({}, prev, {
            phase: res.needsConfirm ? 'conflict' : 'confirm',
            conflict: res.needsConfirm,
            busy: false,
            preview: res,
            error: res.needsConfirm ? tRef.current('errorRestoreConflict') : null,
            errorCode: res.needsConfirm ? 'RESTORE_CONFLICT' : null,
          }) : prev))
        } catch (error) {
          setRestoreFailure(null, error)
        }
      }

      async function executeRestore(force) {
        const current = restoreDialog
        if (!current || !current.backupId) return
        const backupId = current.backupId
        setRestoreDialog((prev) => (prev ? Object.assign({}, prev, { phase: 'busy', busy: true, error: null, errorCode: null }) : prev))
        try {
          const body = { backupId: backupId }
          if (force) body.force = true
          const raw = await api('backups/restore', { method: 'POST', body: body }, tRef.current)
          const res = normalizeRestoreResult(raw)
          if (!force && res.needsConfirm) {
            setRestoreDialog((prev) => (prev ? Object.assign({}, prev, {
              phase: 'conflict',
              conflict: true,
              busy: false,
              preview: res,
              error: tRef.current('errorRestoreConflict'),
              errorCode: 'RESTORE_CONFLICT',
            }) : prev))
            return
          }
          const tCurrent = tRef.current
          const baseDone = (res.restored || res.skipped)
            ? tCurrent('restoreDone', { id: backupId, restored: res.restored, skipped: res.skipped })
            : tCurrent('restoreDoneShort', { id: backupId })
          const issues = []
          for (let i = 0; i < res.errors.length; i += 1) issues.push(res.errors[i].message)
          for (let i = 0; i < res.warnings.length; i += 1) issues.push(res.warnings[i].message)
          if (res.errors.length > 0) {
            // 恢复过程中有失败项：留在弹窗里展示明细，允许重试；同时刷新状态。
            setRestoreDialog((prev) => (prev ? Object.assign({}, prev, {
              phase: 'error',
              busy: false,
              error: tCurrent('restoreErrors', { n: res.errors.length }) + '：' + res.errors.map((item) => item.message).join('；'),
              errorCode: 'RESTORE_FAILED',
            }) : prev))
            pushToast('error', baseDone + (issues.length > 0 ? ' · ' + issues.join('；') : ''))
            await loadStatus(false)
            await loadHistory(false)
            return
          }
          pushToast('success', issues.length > 0 ? baseDone + ' · ' + issues.join('；') : baseDone)
          setRestoreDialog(null)
          setPullResult((prev) => (prev && prev.backupId === backupId ? null : prev))
          await loadStatus(false)
          await loadHistory(false)
        } catch (error) {
          setRestoreFailure(current, error)
        }
      }

      function closeRestoreDialog() {
        setRestoreDialog(null)
      }

      function setResolution(id, choice) {
        if (!id) return
        setDialog((current) => {
          if (!current) return current
          const prev = current.resolutions && typeof current.resolutions === 'object'
            ? current.resolutions
            : { defaultMode: 'local', choices: {} }
          const choices = Object.assign({}, prev.choices && typeof prev.choices === 'object' ? prev.choices : {})
          if (choice === 'remote' || choice === 'local') choices[id] = choice
          return Object.assign({}, current, {
            resolutions: { defaultMode: prev.defaultMode === 'remote' ? 'remote' : 'local', choices: choices },
          })
        })
      }

      function setAllResolutions(mode) {
        const defaultMode = mode === 'remote' ? 'remote' : 'local'
        setDialog((current) => (current ? Object.assign({}, current, {
          resolutions: { defaultMode: defaultMode, choices: {} },
        }) : current))
      }

      async function runPreview(direction, sourceDevice, ref) {
        if (previewBusy) return
        setPreviewBusy(direction)
        setSyncError(null)
        try {
          const previewBody = { direction: direction, phase: 'preview' }
          if (typeof sourceDevice === 'string' && sourceDevice) previewBody.sourceDevice = sourceDevice
          if (direction === 'pull' && typeof ref === 'string' && ref) previewBody.ref = ref
          const raw = await api('sync', { method: 'POST', body: previewBody }, t)
          const preview = normalizePreview(raw, direction)
          // 备份版本列表：误同步时可以从任意一次历史备份拉回；取不到不影响主流程。
          preview.versions = []
          if (direction === 'pull') {
            try {
              const remote = await api('history/remote?limit=20', { method: 'GET' }, t)
              preview.versions = remote && Array.isArray(remote.versions) ? remote.versions : []
            } catch (versionError) {
              preview.versions = []
            }
          }
          const summary = preview.summary || {}
          const hasItems = Array.isArray(preview.items) && preview.items.length > 0
          const hasWarnings = Array.isArray(preview.warnings) && preview.warnings.length > 0
          const hasConflicts = Array.isArray(preview.conflicts) && preview.conflicts.length > 0
          const hasDeletions = !!(preview.deletions && Number(preview.deletions.count) > 0)
          const manual = preview.manual || { missing: [], preserved: [] }
          const hasManual = (Array.isArray(manual.missing) && manual.missing.length > 0)
            || (Array.isArray(manual.preserved) && manual.preserved.length > 0)
          const hasSkippedList = Array.isArray(preview.skippedBySource) && preview.skippedBySource.length > 0
          // 拉取计划里没有任何可执行动作（全是内容一致的跳过项，且没有手工/跳过明细）：直接丢弃计划，只提示。
          if (direction === 'pull' && !hasItems && !hasWarnings && !hasConflicts && !hasDeletions && !hasManual && !hasSkippedList && summary.noData !== true) {
            await discardPendingPreview(preview.token)
            const skipped = Number(summary.totals && summary.totals.skipped) || 0
            let text = t('previewNothingToPull')
            if (skipped > 0) text += ' · ' + t('previewSkippedHint', { n: skipped })
            pushToast('success', text)
            return
          }
          setDialog({
            direction: direction,
            preview: preview,
            force: false,
            busy: false,
            error: null,
            errorCode: null,
            tone: 'error',
            resolutions: { defaultMode: 'local', choices: {} },
          })
        } catch (error) {
          setSyncError({
            message: errorMessage(t, error, 'syncPreviewFailed'),
            code: error && error.code ? error.code : '',
            direction: direction,
          })
        } finally {
          setPreviewBusy(null)
        }
      }

      async function discardPendingPreview(token) {
        try {
          await api('sync/discard', { method: 'POST', body: token ? { token: token } : {} }, tRef.current)
        } catch (error) {
          /* 丢弃失败不影响界面；过期的计划会自行消失 */
        }
      }

      async function discardWaitingPlan() {
        await discardPendingPreview('')
        pushToast('success', t('pendingDiscarded'))
        await loadStatus(false)
      }

      function closeDialog() {
        if (dialog && dialog.busy) return
        const token = dialog && dialog.preview && dialog.preview.token ? dialog.preview.token : ''
        setDialog(null)
        if (token) void discardPendingPreview(token)
        if (token) void loadStatus(false)
      }

      function toggleForce(value) {
        setDialog((current) => (current ? Object.assign({}, current, { force: value }) : current))
      }

      async function confirmExecute() {
        if (!dialog || dialog.busy) return
        const direction = dialog.direction
        const previewToken = dialog.preview.token
        if (!previewToken) {
          setDialog((current) => (current ? Object.assign({}, current, { error: t('previewTokenMissing'), errorCode: 'preview-token-missing' }) : current))
          return
        }
        const force = !!dialog.force
        setDialog((current) => (current ? Object.assign({}, current, { busy: true, error: null, errorCode: null }) : current))
        try {
          // 执行放到宿主后台任务：界面立即恢复可用，通过轮询拿结果。
          const body = { direction: direction, token: previewToken }
          if (force && direction === 'push') body.force = true
          if (direction === 'pull') {
            // 冲突处理方式：默认保留本机；逐项/全部选择转成后端 resolutions 形态。
            const resolutions = buildResolutionsPayload(dialog.preview, dialog.resolutions)
            if (resolutions !== undefined) body.resolutions = resolutions
          }
          const started = await api('sync/start', { method: 'POST', body: body }, t)
          const startedJob = started && started.job ? started.job : started
          const jobId = startedJob && startedJob.id ? startedJob.id : ''
          setDialog(null)
          if (!jobId) throw Object.assign(new Error(t('bgFailed')), { code: 'JOB_START_FAILED' })
          pushToast('warn', interpolate(t('bgStarted'), {
            action: direction === 'push' ? t('actionPush') : t('actionPull'),
          }))
          void pollJob(jobId, direction)
        } catch (error) {
          const code = error && error.code ? error.code : ''
          if (code === 'REMOTE_AHEAD' && direction === 'push') {
            // 不再自动强制重放计划：单次计划 token 已失效，明确提示用户重新生成计划并确认。
            setDialog((current) => (current ? Object.assign({}, current, {
              busy: false,
              error: t('remoteAheadRePreview'),
              errorCode: code,
              tone: 'warn',
              force: false,
            }) : current))
            pushToast('error', t('remoteAheadRePreview'))
            return
          }
          if (code === 'PREVIEW_STALE' || code === 'REMOTE_CHANGED' || code === 'PIN_STALE') {
            setDialog((current) => (current ? Object.assign({}, current, {
              busy: false,
              error: t('previewStaleRePreview'),
              errorCode: code,
              tone: 'error',
            }) : current))
            return
          }
          setDialog((current) => (current
            ? Object.assign({}, current, {
                busy: false,
                error: errorMessage(t, error, 'previewFailed'),
                errorCode: code,
                tone: 'error',
              })
            : current))
        }
      }

      function handleOutcome(raw, direction) {
        const outcome = normalizeOutcome(raw)
        setSyncError(null)
        const failed = outcome.rolledBack || !!outcome.error || outcome.ok === false
        if (failed) {
          // 拉取失败/部分失败/已回滚：若带 backupId 提供「撤销本次拉取」恢复入口。
          const firstWarning = outcome.warnings.length > 0 ? outcome.warnings[0].message : ''
          const message = outcome.error || firstWarning || (outcome.rolledBack ? t('pullResultRolledBack') : t('bgFailed'))
          const code = outcome.errorCode || (outcome.rolledBack ? 'PULL_FAILED_ROLLED_BACK' : '')
          pushToast('error', message)
          setSyncError({ message: message, code: code, direction: direction, backupId: outcome.backupId || '' })
          if (outcome.backupId) {
            let extra = ''
            if (outcome.rolledBack) extra = ' · ' + t('pullResultRolledBack')
            setPullResult({
              ok: false,
              backupId: outcome.backupId,
              rolledBack: outcome.rolledBack,
              message: t('pullResultFailed', { id: outcome.backupId }) + extra,
              at: new Date().toISOString(),
            })
          }
        } else {
          pushToast('success', buildSuccessText(t, outcome))
          if (direction === 'pull' && outcome.backupId) {
            pushToast('success', t('pullResultSuccess', { id: outcome.backupId }))
            setPullResult({
              ok: true,
              backupId: outcome.backupId,
              commitSha: outcome.commitSha,
              message: t('pullResultSuccess', { id: outcome.backupId }),
              at: new Date().toISOString(),
            })
          } else if (direction === 'pull') {
            setPullResult(null)
          }
        }
        const imported = outcome.applied && outcome.applied.sessions && Number(outcome.applied.sessions.imported)
        if (Number.isFinite(imported) && imported > 0) {
          pushToast('success', interpolate(t('importedSessions'), { count: imported }))
        }
        if (outcome.restartRequired || (outcome.applied && outcome.applied.restartRequired === true)) setRestartPrompt(true)
        void loadStatus(false)
        void loadHistory(false)
        void direction
      }

      async function pollJob(jobId, direction) {
        setBgJob({ id: jobId, direction: direction })
        const deadline = Date.now() + 15 * 60 * 1000
        let delay = 900
        try {
          while (Date.now() < deadline) {
            await new Promise((resolve) => window.setTimeout(resolve, delay))
            delay = Math.min(delay + 400, 3000)
            let job = null
            try {
              const raw = await api('sync/job?id=' + encodeURIComponent(jobId), {}, tRef.current)
              const payload = raw && raw.job ? raw.job : raw
              job = payload && typeof payload === 'object' ? payload : null
            } catch (error) {
              if (error && error.code === 'JOB_NOT_FOUND') {
                pushToast('error', tRef.current('bgFailed'))
                return
              }
              continue
            }
            if (!job) continue
            if (job.status === 'done') {
              handleOutcome(job.result, direction)
              return
            }
            if (job.status === 'failed') {
              const errObj = job.error && typeof job.error === 'object' ? job.error : {}
              const resultObj = job.result && typeof job.result === 'object' ? job.result : {}
              const resultErr = resultObj.error && typeof resultObj.error === 'object' ? resultObj.error : {}
              const errDetail = errObj.detail && typeof errObj.detail === 'object' ? errObj.detail : (resultErr.detail && typeof resultErr.detail === 'object' ? resultErr.detail : null)
              const code = asText(errObj.code || resultErr.code || job.errorCode || resultObj.errorCode)
              const rawMessage = asText(errObj.message || resultErr.message || (typeof job.error === 'string' ? job.error : '') || job.message)
              // 错误响应里若没有结构化 backupId，则从消息中的备份 ID 兜底提取（用于失败后恢复入口）。
              const backupId = asText(errObj.backupId || resultErr.backupId || (errDetail && errDetail.backupId) || job.backupId || resultObj.backupId || (rawMessage.match(/[0-9]{14}-[a-f0-9]{6}/) || [])[0])
              const message = code ? errorMessage(tRef.current, { code: code, message: rawMessage }, 'bgFailed') : (rawMessage || tRef.current('bgFailed'))
              const rolledBack = code === 'PULL_FAILED_ROLLED_BACK' || resultObj.rolledBack === true
              setSyncError({ message: message, code: code || '', direction: direction, backupId: backupId })
              if (backupId && direction === 'pull') {
                setPullResult({
                  ok: false,
                  backupId: backupId,
                  rolledBack: rolledBack,
                  message: tRef.current('pullResultFailed', { id: backupId }) + (rolledBack ? ' · ' + tRef.current('pullResultRolledBack') : ''),
                  at: new Date().toISOString(),
                })
              }
              pushToast('error', message)
              return
            }
          }
          pushToast('error', tRef.current('bgFailed'))
        } finally {
          setBgJob(null)
        }
      }

      async function applyRestart() {
        setRestartPrompt(false)
        try {
          await api('restart', { method: 'POST', body: {} }, t)
        } catch (error) {
          /* 即使宿主没接受，也继续刷新页面 */
        }
        window.setTimeout(() => {
          try { window.location.reload() } catch (error) { /* ignore */ }
        }, 300)
      }

      let content
      if (!data && status.loading) {
        content = h('div', { className: 'op-card' }, h('div', { className: 'op-loading' }, Spinner(), t('loading')))
      } else if (!data && status.error) {
        content = h('div', { className: 'op-card' },
          h('div', { className: 'op-banner', 'data-tone': 'error' }, h('span', { style: { flex: '1 1 auto' } }, status.error)),
          h('div', { className: 'op-inline' },
            h('button', {
              className: 'op-btn',
              type: 'button',
              onClick: () => { void loadStatus(true) },
            }, t('retry'))))
      } else {
        content = h(React.Fragment, null,
          h(HeroCard, {
            t: t,
            data: data,
            canSync: canSync,
            busyDirection: previewBusy || (data && data.syncBusy ? 'sync' : null),
            error: syncError,
            schedule: data ? data.schedule : null,
            sections: sections,
            sectionBusy: sectionBusy,
            onToggleSection: (name) => { void toggleSection(name) },
            onPreview: (direction) => { void runPreview(direction) },
            onRestoreBackup: (backupId) => { void beginRestore(backupId, 'undo') },
            pushToast: pushToast,
            onChanged: () => { void loadStatus(false) },
            onTokenRemoved: () => { setSyncError(null); void loadStatus(false) },
          }),
          h(PullResultCard, {
            t: t,
            result: pullResult,
            onUndo: (backupId) => { void beginRestore(backupId, 'undo') },
            onDismiss: () => setPullResult(null),
          }),
          h('div', { className: 'op-records' },
            h(BackupsCard, {
              t: t,
              backups: backups,
              historyItems: history.items,
              linkedBackupId: linkedBackupId,
              hoveredBackupId: hoveredBackupId,
              onToggleLink: toggleLinkBackup,
              onHoverLink: hoverLinkBackup,
              loading: backupsBusy,
              error: backupsError,
              busy: !!(restoreDialog && (restoreDialog.phase === 'previewing' || restoreDialog.phase === 'busy')),
              busyId: restoreDialog && restoreDialog.backupId ? restoreDialog.backupId : '',
              onRefresh: () => { void loadBackups() },
              onRestore: (backupId) => { void beginRestore(backupId, 'backup') },
            }),
            h(HistoryCard, {
              t: t,
              history: history,
              backups: backups,
              historyItems: history.items,
              linkedBackupId: linkedBackupId,
              hoveredBackupId: hoveredBackupId,
              onToggleLink: toggleLinkBackup,
              onHoverLink: hoverLinkBackup,
              onRefresh: () => { void loadHistory(false) },
            })))
      }

      return h(React.Fragment, null,
        h('div', { className: 'op-root' },
          h('div', { className: 'op-shell' },
            h('header', { className: 'op-head' },
              h('div', { className: 'op-brand' },
                h('div', { className: 'op-mark' }, h(OnePackIcon, { size: 20 })),
                h('div', null,
                  h('h1', { className: 'op-h1' }, t('title')),
                  h('p', { className: 'op-sub' }, t('subtitle')))),
              h('div', { className: 'op-head-actions' },
                data && data.pending ? h('button', {
                  className: 'op-chip op-warnbtn',
                  type: 'button',
                  'data-tone': 'warn',
                  title: t('statusPendingHint'),
                  onClick: () => { void discardWaitingPlan() },
                }, t('statusPending')) : null,
                bgJob ? h('span', {
                  className: 'op-chip',
                  'data-tone': 'brand',
                  title: t('bgRunning'),
                }, Spinner(), t(bgJob.direction === 'pull' ? 'bgPulling' : bgJob.direction === 'push' ? 'bgPushing' : 'bgRunning')) : null,
                h('button', {
                  className: 'op-btn',
                  type: 'button',
                  'aria-label': t('a11yRefresh'),
                  disabled: refreshing,
                  onClick: () => { void refreshAll() },
                }, refreshing ? Spinner() : h(RefreshIcon, { size: 14 }), refreshing ? t('refreshBusy') : t('refresh')))),
            content,
            h(PanelFooter, { t: t }))),
        dialog ? h(PreviewDialog, {
          t: t,
          state: dialog,
          selfDevice: data && data.device ? data.device : null,
          onClose: closeDialog,
          onToggleForce: toggleForce,
          onConfirm: () => { void confirmExecute() },
          onSetResolution: setResolution,
          onSetAllResolutions: setAllResolutions,
          onSelectSource: (value) => { void runPreview('pull', value) },
          onSelectVersion: (value) => {
            const keepSource = dialog.preview && dialog.preview.sourceDeviceId ? dialog.preview.sourceDeviceId : ''
            void runPreview('pull', keepSource, value === 'latest' ? '' : value)
          },
          onRebuild: () => {
            const direction = dialog.direction
            const previous = dialog.preview || {}
            const selfId = data && data.device && data.device.id ? String(data.device.id) : ''
            let source = ''
            if (direction === 'pull' && previous.sourceDeviceId) {
              source = String(previous.sourceDeviceId) === selfId ? 'self' : previous.sourceDeviceId
            }
            const ref = direction === 'pull' ? (previous.ref || '') : ''
            setDialog(null)
            void runPreview(direction, source, ref)
          },
        }) : null,
        restoreDialog ? h(RestoreDialog, {
          t: t,
          state: restoreDialog,
          onCancel: closeRestoreDialog,
          onConfirm: () => { void executeRestore(false) },
          onForce: () => { void executeRestore(true) },
          onRetry: () => {
            const current = restoreDialog
            if (current && current.backupId) void beginRestore(current.backupId, current.purpose)
          },
        }) : null,
        restartPrompt ? h(RestartDialog, {
          t: t,
          onNow: () => { void applyRestart() },
          onLater: () => setRestartPrompt(false),
        }) : null,
        h(ToastStack, { t: t, toasts: toasts, onDismiss: dismissToast }))
    }

    /* ------------------------------------------------------------------ */
    /* Error boundary                                                      */
    /* ------------------------------------------------------------------ */

    // React.Component exists in the real client runtime; the publish gate's
    // stub does not, so fall back to a minimal base instead of throwing while
    // the module factory is being evaluated.
    const BoundaryBase = (React && React.Component) || class {
      constructor(props) { this.props = props || {} }
      setState(next) {
        this.state = Object.assign({}, this.state, typeof next === 'function' ? next(this.state, this.props) : next)
      }
    }

    class PanelBoundary extends BoundaryBase {
      constructor(props) {
        super(props)
        this.state = { error: null }
        this.reset = this.reset.bind(this)
      }

      static getDerivedStateFromError(error) {
        return { error: (error && error.message) || String(error) }
      }

      reset() {
        this.setState({ error: null })
      }

      render() {
        if (this.state.error) {
          const t = this.props.t
          return h('section', { className: 'op-card' },
            h('div', { className: 'op-banner', 'data-tone': 'error' },
              h('span', { style: { flex: '1 1 auto' } }, t('panelError', { message: this.state.error })),
              h('button', { className: 'op-btn', type: 'button', onClick: this.reset }, t('retry'))))
        }
        return this.props.children
      }
    }

    function PanelWithBoundary(props) {
      return h(PanelBoundary, { t: props.t }, h(OnePackPanel, props))
    }

    /* ------------------------------------------------------------------ */
    /* Plugin                                                              */
    /* ------------------------------------------------------------------ */

    return {
      // The client loader resolves injected services before apply(); listing
      // `locale` means ctx.locale is there when the dictionaries register.
      // (ctx.get('locale') is undeclared by definition and can be undefined
      // this early, so the service is injected instead.)
      inject: ['slots', 'locale'],
      /** Exposed for bundle smoke tests: every UI label exists in both languages. */
      dictionaries: { zh: ZH, en: EN },
      /** Exposed for bundle smoke tests: pure backup/history linkage helpers. */
      linkHelpers: { parseBackupLabel, shortBackupToken, backupCommitSha, backupDirection, findBackupForHistory, findHistoryForBackup },
      apply(ctx) {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => ensureStyles(), 'dsh-one-pack: styles')
        }
        let locale = null
        try {
          locale = ctx.locale ?? null
        } catch (error) {
          locale = null
        }
        if (locale) registerDictionary(locale)
        const t = makeT(locale)

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'one-pack',
          order: 30,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({ t }),
        }, OnePackIcon))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'one-pack',
          locale: NS,
          inject: () => ({ t }),
        }, PanelWithBoundary))
      },
    }
  },
})
} catch (error) {
  // A second evaluation without an invalidate (the bundle reached the page
  // twice) is harmless: the factory is already registered. Any other error
  // must keep propagating so real load failures stay visible.
  if (!/duplicate factory registration/i.test(String((error && error.message) || error))) throw error
}
