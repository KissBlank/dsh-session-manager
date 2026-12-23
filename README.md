# dsh-session-manager

为 DSH（DeepSeek Harness）补上会话的「彻底删除」和一份集中管理的控制台。DSH 自带的「归档」只是把会话从列表里藏起来；这个插件把残留一起清掉，并提供一个可以筛选、排序、批量清理的页面。

> Purge DSH Sessions for good — and manage them from one console: filters, search, sort, bulk delete, with explicit guards before anything running gets killed.

![会话管理控制台](assets/screenshot.png)

- 包名 / Package: `@kissblank/dsh-session-manager`
- 兼容 / Requires: `dsh >= 0.2.0-rc.1`（无版本上限；已在 0.3.0-rc.2 与 0.4.0-alpha.1 上实测）
- 许可证 / License: 保留所有权利，个人使用免费，见 [LICENSE](LICENSE) / All rights reserved, free for personal use — see [LICENSE](LICENSE)

---

## 中文

### 它能做什么

**1. 会话菜单里的「彻底删除…」**

点开任一会话行的菜单，最下面一行（垃圾桶图标、红色、上方有分隔线）可以删除**这一个**会话，删除前有确认弹窗。

**2. 侧边栏「会话管理」控制台**

侧边栏图标栏（「插件」「自动化任务」那一列）新增一个「会话管理」入口，点开是大尺寸独立页面：

- 顶部 Tab：**全部会话 / 未归档 / 已归档**，每个 Tab 带实时数量；
- 「全部」里已归档的会话灰化并带「已归档」徽标；
- 常驻搜索框（匹配标题 / 会话 ID / 工作区名）；
- 排序：最近活跃（默认）或创建时间；
- 每行：复选框、标题、状态点（运行中 / 等待交互 / 空闲）、相对时间（悬停显示绝对时间）、工作区；
- 行内悬停按钮：**取消归档**、**彻底删除**；
- 列表虚拟滚动，Tab 与排序会记住；
- 勾选后底部出现吸底栏：`已选 N 个`、**全选当前结果**、**批量彻底删除**；
- 切换 Tab 或改搜索词自动清空选择；
- 不同 Tab / 搜索无结果时有各自空状态文案。

**3. 控制台右上角 `⋯` 的清理菜单**

- **清理无主缓存**：删掉「对应的会话已经不存在」的投影缓存记录，并告诉你清理了几项、释放了多少空间；
- **清理空工作区目录**：删掉已经不包含任何会话的空工作区目录；
- **清理陈旧备份**：宿主写坏的存储备份（`workspace.json.bak-*`）里如果还留着已经删掉的会话 id，把它抹掉——文件保留，只去掉失效的 id；同时把活动记录（`workspace.json` 的归档/置顶集合）里指向已删会话的 id 一并清掉。两项分开计数：重写了几份备份、从活动记录里清掉几个 id，只做了其中一项时也只报那一项。

三者都不会碰活着的会话：缓存清扫逐条比对仍在磁盘和内存里的会话，目录清扫只在目录确实为空时才删，备份清扫只删「宿主已经不认识的 id」。删除单个会话时不会顺带做这三件事——它们由你手动触发。

### 一次删除会删掉什么

1. **先关准入闸门**：先把该会话加入归档集合（同时通知宿主停止活动），让子代理准入、定时任务和消息投递在文件消失期间都无法再向它派发新工作——已经归档过的会话也会显式再停一次；
2. **连带子会话**：递归找出它的所有子代理会话（含多级），一并按同样步骤处理。fork 出来的分支会话不算子代理，是独立会话，不会被连带删除；
3. **并发停止并等空闲**：整批会话共享一个 3 秒总预算并发中断轮次与后台任务、等待空闲，再按宿主的 `detach` 协议释放内存中的会话条目（正在 announce 或 append 的条目交给宿主延后摘除），随后让宿主 `flush` 落盘写缓冲；
4. **删除日志目录**：优先走宿主的 `sessionPersistence.reserveDeletion`（带跨进程写锁，先把目录原子改名成删除隔离目录再清理）；后端不支持时回落到一次全量扫描 + 先改名隔离再删除，避免 Windows 上「文件仍被占用」导致删一半；
5. **清掉归属与标记（仅限删干净的成员）**：只有文件确实删掉的成员才会从各工作区摘除（用未经过滤的 `accounts()` 判断归属）并清除归档、置顶记录；删失败的成员保持归档门禁和工作区归属不动，它的投影缓存和逐条备份也保留，避免剩余日志与缓存不一致；
6. **删除投影缓存**：删干净成员在 `storages/session_projcache` 下的缓存记录和遗留逐条备份（`<会话 id>.json.bak.<时间戳>`），并做一次延迟复查，防止宿主投影缓存的异步回写在删除之后把记录「复活」。

真遇到删不掉的目录或残留的隔离目录，接口会把实际还留在磁盘上的路径列进 `leftovers` 而不是假装成功。子会话关系读不到时（宿主的两份会话清单互相矛盾），会回落到直接读日志目录；两份都读不到才标记 `descendantsUnresolved`，控制台会把这批算作「有文件未删净」而不是干净删除。日志目录本身读不出来时标记 `directoriesUnresolved`，同样按「有文件未删净」提示。

删除后还会尽力清掉第三方插件写在浅层目录里的会话引用（`<DSH_HOME>/<插件目录>/*.json` 和 `<DSH_HOME>/storages/<子目录>/*.json`，例如 `dsh-claude-style` 的用量记录）。**宿主存储域自己的文件绝不会被绕过服务直接改写**：`storages/*.json` 域文件、`unit/tables` 或 `version/record` 信封格式的文档、以及多层目录下的逐条记录（包括 `dsh-context` 的 `overview-cache.v3/shard-*.json` 这类深度缓存）一律交给它们各自的拥有者处理。清扫只动命名里带 `session` 的键/数组和带明确 `id`/`session.id` 字段的数组元素，写入采用临时文件原子替换并在写前核对文件未被别人改动；如果某个插件把缓存放在别处，那一份需要它自己刷新。

**不会删**：工作区里的代码与文件、其他会话、fork 出来的分支会话、跨会话共享的附件库、任何设置与凭据。

**没有回收站**——删了就是删了。磁盘未分配空间与你自己做的外部备份不在插件控制范围内；宿主自己保留的 `workspace.json.bak-*` 备份里的残留 id，可以用上面「清理陈旧备份」抹掉。

### 防误杀

- 选中项里**有正在运行的会话**时，确认弹窗会红字说明有几个正在运行，并出现复选框「**我确认强制中断这些运行中的任务**」——不勾选，红色确认按钮保持禁用；
- 一次删除超过 **10** 个会话时，还要勾「**我已知晓无法恢复**」；
- 确认后显示「正在停止任务 (i/n)」进度，界面不会假死；进度框提供**取消**按钮，按 Esc 不会在删除途中误关控制台，键盘 Tab 焦点不会跑出弹窗；
- 批量删除会在客户端先并发归档（最多 4 个并发），再按每批最多 100 个 id 打包发给宿主批量接口，请求全程有超时兜底（普通请求 30 秒、单删 90 秒、批量 120 秒），挂起不会把界面永久锁死；
- 单条失败不中断整批，结束后汇总失败条目；已取消的批次只刷新实际删掉的条目，全部完成后统一刷新侧边栏与归档数据。

### 安装

在插件管理器的安装入口填下面任一写法：

- npm 包名：`@kissblank/dsh-session-manager`（可锁版本：`@kissblank/dsh-session-manager@1.1.0`）
- GitHub：`github:KissBlank/dsh-session-manager`（可锁 tag：`github:KissBlank/dsh-session-manager#v1.1.0`）
- 本地：填本仓库的绝对路径

1.0.0 起仓库名与 npm 包名统一为 `@kissblank/dsh-session-manager`，版本号也从 1.0.0 重新开始（更早的 0.x 版本与试验用的包名均已下线）。

装好（或换过包名）之后**重启 DSH 桌面端**，刷新页面不够——新装的插件要等宿主重新启动才会被加载。之后日常修改本仓库代码时，只改界面刷新页面即可，改到宿主侧逻辑则仍需重启。

### 兼容说明

删除要动的是宿主自己的数据，所以本插件按「公开接口优先、私有形状降级」使用这些接口：`workspaceRegistry` 的 `archiveSession()`/`archivedSessionIds`/`pinnedSessionIds`、公开事件 `workspace/session-stop`（`ctx.parallel`）与 `workspace/session-activity`（`ctx.waterfall`）、`sessionPersistence.reserveDeletion()`/`capabilities()`/`flush()`（后端不支持删除时回落到 `sessionPersistence.root` 下的文件系统改名与删除）、`sessionQuery.listSessions()`，以及少量没有公开替代的私有字段（`sessions.store` 条目的 `detach`/`detachRequested` 协议、`sessionProjectionCache.table` 的 `keys`/`delete`/`get`、`workspace` 实体的 `accounts`/`detachSession`）。这些都按 `dsh 0.3.0-rc.2` 与 `0.4.0-alpha.1` 实测行为实现（0.2.x 可用部分同样兼容），宿主升级后如果某个内部形状变了，对应项会按结果降级报告而不是崩溃（例如缓存清扫返回 `projection-cache-unavailable`）。

### 许可

个人与组织内部使用免费：可以安装、使用、为了自用改源码。**未经作者事先书面许可，不得再分发本插件、也不得发布修改版或 fork**（为提交 PR 而建的 fork 可以，但不能单独对外发布），不得用于付费产品/服务，不得删除署名与版权声明。商业使用或二次发布请先联系作者。完整条款见 [LICENSE](LICENSE)。

---

## English

### What it does

- **Session menu → “Delete permanently…”**: destroys one Session from its row menu, behind a confirmation dialog.
- **Sessions console in the sidebar icon rail**: tabs with live counts (All / Active / Archived), archived rows dimmed and badged, debounced search, sorting by last activity or creation time, a virtualized list, per-row hover actions (unarchive / delete), and a sticky bulk bar with “Select all results”.
- **`⋯` menu in the console**: clear projection-cache records whose Session is gone, remove empty `sessions/<project>/` folders, and scrub dead Session ids out of stale `workspace.json.bak-*` backups and out of the live archive/pin sets. None of the three can touch a live Session — ids are compared against the Sessions still on disk and in memory, a folder is removed only after an empty listing, and every id the Host still knows is kept. The backup sweep counts the two halves separately (files rewritten, ids dropped from the live records) and reports only the half that did work.

### What a deletion touches

Deletion closes the admission gates first: every target Session is archived (with `stopActivity: true`) so sub-agent admission, schedules and message delivery cannot dispatch new work to it while its files disappear — already-archived Sessions are still stopped explicitly. It follows sub-agent Sessions to any depth (forked branches are independent Sessions and are never carried away with their source), stops the whole family concurrently against one shared 3-second settling budget, releases live entries through the Host's own deferred-detach protocol (`detachRequested` while an entry is dispatching or appending), and flushes the Host once before touching files. Logs are removed through `sessionPersistence.reserveDeletion()` (cross-process write lock plus atomic rename to quarantine residue) when the backend supports it, falling back to one root scan plus rename-then-`rm` otherwise.

Only members whose files are actually gone are detached from Workspaces (via unfiltered `accounts()`), unarchived/unpinned and purged from the projection cache and per-record backups (`<id>.json.bak.<stamp>`), followed by a delayed projection-cache recheck so a late cache write cannot resurrect a deleted row. A member that failed to delete stays archived and gated, and keeps its projection cache consistent with its remaining files; actual remaining paths (including quarantine residue left after a failed `rm`) are listed in `leftovers` instead of being counted as clean. When the child lookup cannot answer — the Host's live and persisted corpora disagree about one Session — the raw persistence listing is used instead; only if both fail is the family marked `descendantsUnresolved`, and the console counts that batch as leaving files behind. A sessions root that cannot be listed is marked `directoriesUnresolved` and treated the same way. After removal, best-effort scrubbing only touches shallow third-party caches (`<DSH_HOME>/<plugin>/*.json` and `<DSH_HOME>/storages/<subdir>/*.json`) via temp+rename writes after re-checking mtime/size; Host-owned storage-domain files (`storages/*.json`, `{unit,global|tables}` / `{version,record}` envelopes) and deeper per-record or shard files (such as `dsh-context` overview shards) are never rewritten behind their owning service.

Workspace files, other Sessions, forked branches, the shared attachment store, settings and credentials are **not** touched. There is no trash: deletion is final, and stale ids left in Host-owned `workspace.json.bak-*` backups or in the live archive/pin sets can be scrubbed from the same `⋯` menu.

### Guards

If any selected Session is running, the dialog says how many, and its red confirm button stays disabled until you tick “I understand these running tasks will be interrupted”. More than 10 selections additionally require “I understand this cannot be undone”. The progress dialog reports (“Stopping tasks (i/n)”) and includes a **Cancel** button; Esc will not close the console mid-purge and Tab focus is trapped inside the dialog. The client archives concurrently (up to 4 at a time) and sends batched `sessionIds` requests (up to 100 ids each) with timeouts on every fetch (30 s general, 90 s single purge, 120 s batch). Failures are collected instead of aborting the batch, a cancelled batch still refreshes the Host's Session list once, and the sidebar refreshes at the end.

### Install

Install through the plugin manager with any of these specs: `@kissblank/dsh-session-manager` (pin with `@1.1.0`), `github:KissBlank/dsh-session-manager` (pin with `#v1.1.0`), or a local absolute path. Then **restart the DSH desktop app** — a page reload is not enough, because the Host decides which plugins the browser loads when it starts. Afterwards, while working on this repository, UI changes come alive on a page reload and Host-side changes need a restart.

### Compatibility

Deleting touches the Host's own data, so this plugin prefers public interfaces and only falls back to internal shapes when there is no public equivalent: `workspaceRegistry.archiveSession()`/`archivedSessionIds`/`pinnedSessionIds`, the public `workspace/session-stop` (`ctx.parallel`) and `workspace/session-activity` (`ctx.waterfall`) events, `sessionPersistence.reserveDeletion()`/`capabilities()`/`flush()` (with `sessionPersistence.root` filesystem fallback when deletion is unsupported), `sessionQuery.listSessions()`, plus the internals without public alternatives (`detach`/`detachRequested` on `sessions.store` entries, `keys`/`delete`/`get` on `sessionProjectionCache.table`, `accounts`/`detachSession` on Workspace entities). All of it is implemented against `dsh 0.3.0-rc.2` and `0.4.0-alpha.1` as measured (0.2.x works for the supported surface too); if a later Host changes an internal shape, the plugin degrades instead of crashing (a cache sweep reports `projection-cache-unavailable`).

### License

Free for personal and internal use: install it, use it, modify it for yourself. **You may not redistribute the plugin, or publish a modified version or fork, without the Author's prior written permission** (a fork opened to send a pull request is fine, but must not be published on its own); you may not use it in a paid product or service, and you may not strip the attribution or copyright notice. Contact the Author first for commercial use or redistribution. The full terms are in [LICENSE](LICENSE).

© 2026 Kiss_Blank — all rights reserved, see [LICENSE](LICENSE)
