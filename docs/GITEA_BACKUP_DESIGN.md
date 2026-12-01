# Gitea 全盘备份：设计方案评估（草案）

> 状态：已实现（P0 + 关键 P1 能力）。目标读者：项目维护者。
> 实现代码：`src/server/gitea/`、`src/server/services/giteaBackupService.ts`、`src/server/routes/gitea.ts`、`src/web/pages/GiteaBackup*.tsx`。
> 本文评估「在现有 git-sync 中新增 Gitea 多仓库全盘备份」的可行性与推荐设计，
> 重点回答：备份什么、怎么识别变化、删除怎么延迟清理、如何避免误删、与现有代码如何集成。

## 0. 实现状态（2026-12）

本文最初是设计评估，现已落地为独立功能，与现有「同步项」完全解耦（同一个仓库可以被两边各自备份）。

已实现：

- 管理员/非管理员 Token、分页枚举、按 repo id 对账、重命名/转移识别。
- `ls-remote` refs 快照 + 仅变化仓库 `remote update --prune`。
- 新增 / 更新 / 删除分支与标签、强制推送、空仓库。
- 删除二次确认 + 连续 N 轮 + 比例安全阀 + 人工确认/忽略。
- 回收站移动、保留天数、到期清理、手动恢复/彻底删除。
- 每日固定时间调度、手动运行、运行记录、完整日志文件、失败/阻塞/恢复邮件。
- Wiki（独立 `wiki.git`）与 Git LFS（需安装 `git-lfs`）可选项。
- `manifest.json`、每仓库 `meta.json`、`by-name` 符号链接索引。
- Web 管理页：列表、概览、仓库、回收站、运行记录。

实现差异：`next_run_at` 没有单独落库，而是由 `last_run_at + daily_at` 实时计算，避免调度字段过期。

## 1. 结论先行

**方案可行，推荐做成独立的新模块，而不是复用「同步项（items）」。**

核心结论：

1. 采用 **拉取式** 架构：本地服务通过 Gitea REST API 枚举仓库，用 `git clone --mirror` /
   `git fetch --prune` 把每个仓库的全部 refs 镜像到本地。云服务器只需提供一个**只读管理员 Token**，
   不需要开放 SSH、不需要在云端装 agent。
2. 仓库身份用 **Gitea 的 repo id**，不要用 `owner/repo` 名称。Gitea 重命名 / 转移仓库时 id 不变、
   `full_name` 变；用 id 才能把「重命名」和「删除 + 新建」区分开，避免重复克隆和误进回收站。
3. 变化检测以 **远端 refs 快照** 为准（`git ls-remote` 对比上次快照），而不是 `updated_at`。
   这样能精确区分新增 / 更新 / 删除的分支和标签，也能识别强制推送（同名 ref、不同 SHA）。
4. 云端删除 → 本地目录 **原子移动到 `trash/`**，记录 `purge_after = deleted_at + retention_days`
   （默认 7 天，可配置，0 = 永不自动清理）；每日任务顺手清理过期回收站。
5. **删除判定必须有安全阀**：完整分页 + 管理员身份校验 + 按 id 二次确认 404 + 连续 N 轮缺失 +
   单轮消失比例阈值。任何一项不满足都只报警、不移动目录。这是本功能最大的风险点。
6. 本地目录建议按 **repo id** 存储，同时写 `manifest.json` 和每仓库旁挂 `meta.json`，
   让「数据库丢了也能靠目录恢复」；不推荐直接用 `owner/repo` 做目录名（重命名要搬目录、
   大小写/长路径/并发都更麻烦）。
7. 如果「全盘」还包括 Issues / PR / 用户 / 附件 / 包 / 配置，**本方案覆盖不了**，需要在云服务器上
   定期 `gitea dump` 并把 dump 文件拉到本地（或做磁盘快照）。建议本功能负责「代码可恢复」，
   `gitea dump` 负责「实例元数据可恢复」，两者互补。

## 2. 「全盘备份」的边界

先把范围说清楚，避免上线后心理落差：

| 数据 | 本方案 | 说明 |
| --- | --- | --- |
| 代码、全部提交历史 | ✅ | bare mirror，`git clone --mirror` |
| 全部分支、标签、notes 等 refs | ✅ | 镜像 refspec `+refs/*:refs/*`，跟随 prune |
| 强制推送前的旧提交 | ⚠️ | 变成不可达对象，`git gc` 后可能被清理；需要取证级保留时关闭自动 gc |
| Wiki | ⚠️ 可选 | Gitea wiki 是独立 git 仓库（`<repo>.wiki.git`），默认关闭，按需开启 |
| Git LFS 对象 | ⚠️ 可选 | 需要镜像里装 `git-lfs` 并执行 `git lfs fetch --all`，默认关闭 |
| Releases 附件、Packages | ❌ | 不在 git 里，需要额外 API/文件同步 |
| Issues、PR、评论、标签、里程碑 | ❌ | 在 Gitea 数据库里，只能 `gitea dump` 或数据库备份 |
| 用户、组织、团队、权限、Webhook、配置 | ❌ | 同上 |
| Actions 日志 / 产物 | ❌ | 一般不纳入备份 |

> 建议在 UI 上把这张表做成「能力说明」，明确告诉用户：**代码不会丢，但项目元数据要靠 dump**。

另外两类仓库不会被本方案覆盖：

- **未纳管仓库（unadopted）**：磁盘上有目录、但没进 Gitea 数据库，API 查不到；需要先在管理后台
  adopt，或直接做文件系统级备份。
- **外部 Wiki / 外部工单系统**：内容不在 Gitea 里，需单独备份。

如果用户能拿到云服务器 SSH，最稳的组合是：

```text
云端：gitea dump（每日）  →  本地：本功能拉取所有仓库镜像
                              + 定时 rsync/rclone 拉取 dump 文件
```

`gitea dump` 可以用 `--repositories=false` 跳过仓库打包（仓库已由本功能镜像），
只保留数据库、配置、附件、头像等元数据，避免重复占用空间；建议在低峰或维护窗口执行，
并确认 dump 文件本身也被异地保存（否则云服务器坏了 dump 也一起没了）。

## 3. 方案选型对比

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| **A. 本方案：API 枚举 + 每仓库 bare mirror** | 增量、可恢复到任意仓库、无需云端权限、可做删除保留 | 仓库多时请求多；不含元数据；实现量中等 | ✅ 推荐 |
| B. 每个仓库自动生成一个现有「同步项」 | 复用现有调度/运行记录/UI | N 个 item 调度抖动；无固定每日时刻；无重命名/删除生命周期；UI 爆炸 | ❌ 不推荐 |
| C. 云端 cron 执行 `gitea dump` + rsync | 真正全量、官方支持、实现最简单 | 需要 SSH/文件系统权限；dump 大、恢复重；无单仓库增量 | ✅ 作为补充，不作为唯一方案 |
| D. Gitea 自带 push mirror | 无需本地服务 | 是「推到另一个 Git 服务」，不是本地裸备份；删除不保留 | ❌ 不适用 |
| E. 调 API 下载 zip 归档 | 简单 | 只有某个 ref 的快照，丢历史/分支/标签 | ❌ 不适用 |

## 4. 总体架构

```text
┌────────────────────────── 本地（本服务） ──────────────────────────┐
│                                                                    │
│  Scheduler（每日 HH:MM / 手动）                                     │
│        │                                                           │
│        ▼                                                           │
│  GiteaBackupService（每个实例串行，一次 run）                        │
│   1. GiteaClient.listAllRepos()  ──────────────┐                   │
│   2. 对账：新增 / 重命名 / 消失 / 元数据变化      │  HTTPS + Token    │
│   3. 逐仓库 ls-remote 对比 refs 快照            │                   │
│   4. 有变化才 fetch --prune                     │                   │
│   5. 消失仓库 → trash/，过期 → 真正删除          │                   │
│        │                                        │                   │
│        ▼                                        ▼                   │
│  $DATA_DIR/gitea/<instanceId>/            ┌──────────────┐          │
│    repos/<repoId>/mirror.git              │ 云端 Gitea    │          │
│    trash/<repoId>-<ts>/mirror.git         │ REST API      │          │
│    logs/<runId>.log                       │ git smart HTTP│          │
│    manifest.json                          └──────────────┘          │
└────────────────────────────────────────────────────────────────────┘
```

设计要点：

- 每次 run 只处理一个 Gitea 实例；同一实例绝不并发跑两轮。
- 仓库级并发（默认 2，可配 1–8），避免把云端和本地带宽打满。
- 只对「refs 有变化」的仓库执行 fetch；无变化的仓库只做一次 `ls-remote`。
- 每个 run 只准备一次 Git 认证材料（同一实例、同一 host 复用 `PreparedGitAuth`），
  避免 N 个仓库创建 N 份临时 askpass/key 目录。
- 所有破坏性动作（移入回收站、彻底删除）都在「扫描完整 + 身份可信」的前提下才执行。

## 5. 仓库身份与变化识别（核心）

### 5.1 为什么用 repo id

Gitea 的 `repository.id` 是数据库主键，**重命名、转移 owner 都不变**；`full_name` 只是可变属性。
因此对账逻辑是：

| 远端情况 | 本地判定 | 动作 |
| --- | --- | --- |
| 新 id | 新增仓库 | 新建记录 + 克隆镜像 |
| 已知 id，`full_name` 变化 | **重命名/转移** | 只更新元数据与索引，**不重新克隆、不进回收站** |
| 已知 id，refs 变化 | 有代码更新 | fetch --prune，记录分支/标签增删改 |
| 已知 id，从列表消失 | 疑似删除 | 二次确认 + 连续 N 轮 + 比例阈值 → 移入回收站 |
| 列表里出现新 id，但名字等于某个已删仓库 | 删除后新建 | 新记录、新目录；旧目录仍在回收站，互不影响 |

> 如果按 `owner/repo` 命名目录，重命名就必须搬目录；一旦「旧名字被新仓库占用」，还要处理冲突。
> id 方案把这些边界全部消掉，代价是目录不直观，用 `manifest.json` + `by-name` 索引弥补。

### 5.2 refs 快照

每个仓库保存一份 `refs_json`（`refname → sha`），外加 `head_sha/head_branch`。

每轮对活跃仓库执行：

```bash
git ls-remote --refs <url>            # 一次请求拿到全部 refs 的 SHA；凭据走 GIT_ASKPASS，不写进 URL
```

与 `refs_json` 做三路 diff：

- **新增 ref**：新分支 / 新标签
- **更新 ref**：同名但 SHA 变了（含强制推送、标签移动）
- **删除 ref**：分支/标签被删

有 diff 才执行（bare mirror）：

```bash
git --git-dir mirror.git remote update --prune
# 或 git fetch --prune origin '+refs/*:refs/*'
```

fetch 后再读一次本地 refs，与远端快照比对：

- 一致 → 落库，记录本次变更明细；
- 不一致（扫描与 fetch 之间又有人 push）→ 重试一次；仍不一致就记为「部分更新，下轮继续」，
  但**不能**把仓库标成失败或删除。

这样即使一天内多次 push，最终状态也会收敛；而且无变化的仓库完全不产生对象传输。

### 5.3 为什么不用 `updated_at`

Gitea 的 `updated_at` 会因为改描述、改设置等元数据操作变化，也可能在极端情况下不反映 tag 推送；
用它做「是否需要 fetch」的快速判断会漏变更。`ls-remote` 的成本很低（一次 ref advertisement），
对每天一次的全盘扫描完全可以接受，**正确性优先**。

### 5.4 空仓库、默认分支、HEAD

- 空仓库 `ls-remote` 无 refs：正常，记录空快照；后续首次 push 会被识别为新增 ref。
- 默认分支变化：`ls-remote --symref` 或 API `default_branch` 变化 → 记为元数据事件，不影响备份内容。
- HEAD 指向不存在的分支（空仓库常见）：不报错，按空仓库处理。

### 5.5 「重命名」能识别到什么程度

| 重命名对象 | 识别方式 | 展示 |
| --- | --- | --- |
| 仓库重命名 / 转移 owner | repo id 不变、`full_name` 变 | **精确**：`old/name → new/name` |
| 分支 / 标签重命名 | git 没有 rename 元数据；表现为「旧 ref 删除 + 新 ref 新增」 | **启发式**：若同命名空间下删除与新增的 SHA 相同，标注「疑似重命名」；SHA 不同则只能显示为「删除 + 新增」 |
| 文件重命名 | git 历史里的 rename 检测（`git log --follow` / `-M`） | 不做逐文件清单；镜像保证内容一致即可 |

补充：

- 分支重命名的启发式只影响**报告文案**，不影响同步动作：`fetch --prune` 本身就会删旧建新。
- 「删除 + 新增同名不同 SHA」的标签属于「标签被移动」，记为 `updated`，不要误标为重命名。
- 文件级变化不需要单独追踪：ref 更新后镜像自然包含全部文件；UI 只展示最新提交信息，
  避免为几千个仓库计算 diff 拖慢任务。

### 5.6 一个「删除 → 保留 → 清理」的时间线

假设 `retention_days=7`、`confirm_scans=2`，且每日 03:00 运行：

```text
第 1 天 03:00  仓库 42 还在；正常同步
第 2 天 03:00  列表里没有 42；GET /repositories/42 → 404；missing_count=1，不移动
第 3 天 03:00  仍然 404；missing_count=2 → 移入 trash/42-20261203T030000Z/
               记录 deleted_at=2026-12-03T03:00Z，purge_after=2026-12-10T03:00Z
第 4~9 天      每轮只维护回收站清单，不重复移动
第 10 天 03:00 purge_after 已过 → 删除目录，state=purged（保留墓碑行）
```

如果第 5 天管理员在 Gitea 里恢复了同名仓库：

- 如果 Gitea 恢复的是**同一个 id**（极少见，比如从数据库恢复）：对账命中 id，把 trash 目录移回，
  `state=active`，继续同步。
- 如果新建的是**新 id**：按新仓库克隆；旧目录仍在回收站，按原计划清理，互不影响。

## 6. 本地目录布局

推荐（id 为目录名，附带人类可读索引）：

```text
$DATA_DIR/gitea/
└── <instanceId>/
    ├── repos/
    │   └── <repoId>/
    │       ├── mirror.git/          # bare 镜像，可直接 git clone
    │       └── meta.json            # 该仓库的 name/full_name/refs 快照（旁挂，不进 git）
    ├── trash/
    │   └── <repoId>-<utcTimestamp>/
    │       ├── mirror.git/
    │       └── meta.json            # 含 deleted_at / purge_after / 原 full_name
    ├── logs/
    │   └── <runId>.log              # 完整日志（DB 里只存摘要与截断日志）
    ├── by-name/                     # 可选：人类可读符号链接树
    │   └── <owner>/<repo>.git -> ../../repos/<repoId>/mirror.git
    └── manifest.json                # 全量清单：id ↔ full_name ↔ 路径 ↔ HEAD ↔ 最后同步时间
```

说明：

- **`mirror.git` 是唯一权威数据**；`meta.json` / `manifest.json` 是灾难恢复时的「说明书」。
  即使 `app.db` 丢了，也能按 manifest 逐个 `git clone` 恢复，甚至重建到一个新 Gitea。
- `by-name` 用符号链接，零额外空间；每次 run 增量维护（改名时删旧链、建新链）。
  如果不喜欢 symlink，可退化为只写 `manifest.json`（UI 里本来就能按名字查）。
- 回收站目录带时间戳，避免「删除 → 恢复 → 再删除」覆盖；也便于人工辨认。
- 恢复单个仓库：`git clone $DATA_DIR/gitea/<id>/repos/<repoId>/mirror.git restored`。
- 不建议把 `mirror.git` 放在 `repos/<owner>/<repo>.git`：Gitea 允许重命名/转移，目录会频繁搬动，
  且要处理大小写、长路径、同名占用等问题。id 布局把这些风险降为零。

## 7. 删除、回收站与清理

### 7.1 状态机

```text
active ──(连续 N 轮缺失 + 404 确认 + 未被安全阀拦截)──▶ trashed
   ▲                                                        │
   │                                                        ├─(到期)──▶ purged（目录删除，保留墓碑行）
   └────────────────(手动恢复 / 仓库重新出现)─────────────────┘
```

`gitea_repos.state`：`active | trashed | purged`。
`purged` 只保留一行墓碑（id、full_name、删除时间），防止 id/名字复用导致误判。

### 7.2 判定「真的被删了」

只有在**同时满足**以下条件时才允许把仓库移入回收站：

1. 本轮仓库列表**完整**：分页全部成功、无中途异常；用 `X-Total-Count` 做 sanity check
   （与实际取到的条数不一致时先重试一次，仍不一致则视为「不完整」）。
   **不完整时仍然同步已列出的仓库，但不执行任何删除判定**，并告警提示下一轮重扫。
2. 实例 Token 是**管理员**（`GET /api/v1/user` 的 `is_admin=true`）。
   非管理员 Token 只能看到部分私有仓库，**一律不做自动删除**，只备份 + 提示。
3. 对该 id 单独调用 `GET /api/v1/repositories/{id}`：
   - `404` → 确认不存在；
   - `200` → 说明只是列表漏了，**不删**；
   - `401/403/5xx/网络错误` → **不删**，记为未知。
4. 连续 `confirm_scans` 轮（默认 2）都判定缺失，避免 API 抖动。
5. 本轮「消失数量」没有触发安全阀（见 7.3）。

任何一条不满足：只记录 `last_error` / 告警，**不动目录**。

> 用 `/repositories/{id}` 而不是 `/repos/{owner}/{repo}` 做确认，是因为后者在「仓库刚被重命名」
> 时会 404，造成误判；id 接口不受改名影响。

### 7.3 安全阀：防止一次 API 异常把全盘搬进回收站

这是本功能最需要重视的失败模式：Token 被降权、Gitea 升级后搜索行为变化、反向代理返回空列表，
都可能让「所有仓库都消失」。设计三道闸：

1. **管理员校验**（7.2 第 2 条）：非管理员不做删除。
2. **比例阈值**：本轮消失数 `missing >= max(guard_min, ceil(active_count * guard_percent / 100))`
   （默认 `guard_min=5`、`guard_percent=20`）→ 触发 hold：
   - 不移动任何目录；
   - 实例置 `deletion_hold=1`；
   - run 状态 `blocked`，发告警邮件；
   - UI 顶部横幅：「检测到 N 个仓库消失，已暂停自动清理」，提供两个动作：
     - **确认删除**：人工确认后，把已 404 的仓库移入回收站；
     - **忽略并重扫**：清零缺失计数、解除 hold，下一轮重新判断。
3. **连续 N 轮**（7.2 第 4 条）：单轮异常不会立刻造成目录移动。

> 额外规则：只要本轮**确认消失数 ≥ 当前纳管仓库数**（全库消失），无论 `guard_min` 多大都
> 无条件触发 hold；1–4 个仓库的小实例也不会被自动清空。

### 7.4 移入回收站（幂等）

1. `fs.rename(repos/<id>, trash/<id>-<ts>)` —— 同一数据目录下同一文件系统，原子操作。
2. 成功后更新 DB：`state=trashed, deleted_at, purge_after, trash_path`，写事件。
3. 若进程在第 1、2 步之间崩溃：下一轮对账发现「DB active 但 `repos/<id>` 不存在、trash 里有同 id 目录」
   → 补记为 trashed；反向情况则补做移动。**所有步骤都可重复执行。**

`purge_after` 计算：`deleted_at + retention_days`，其中 `deleted_at` 是**本地移入回收站的时间**
（不是云端删除时间，云端删除时间通常不可知）；`retention_days=0` 表示不自动清理（只允许手动彻底删除）。
修改保留天数时，对现有 `trashed` 行按 `deleted_at + 新天数` 重算（改为 0 则清空 `purge_after`），
让策略变更立即生效。

### 7.5 彻底删除（防手滑）

清理任务只处理 `state=trashed AND purge_after <= now` 的行，删除前校验：

- `path.resolve(trash_path)` 必须位于 `path.resolve(trash_root) + sep` 之下；
- `lstat` 不能是符号链接；
- 目录名必须匹配 `<repoId>-<timestamp>`（防 DB 被污染后误删别的目录）。

删除成功后置 `state=purged`、清空 `trash_path`、保留墓碑行。删除失败（权限/占用）只记录并告警，
下轮重试，不阻塞其它仓库。

### 7.6 恢复

- 单个仓库：`POST /api/gitea/instances/:id/repos/:repoId/restore`，把目录从 trash 移回 `repos/<id>`，
  `state=active`、缺失计数清零；下一轮正常 `ls-remote`。
- 如果云端仓库其实还在，恢复后下一轮会正常同步；如果云端确实没了，连续 N 轮后又会进回收站（符合预期）。
- 全量恢复到新 Gitea：属于 Phase 2（见 §12），先提供 manifest 和手动 `git push --mirror` 文档。

### 7.7 删除 Gitea 实例

删除配置时不能顺手把唯一一份备份删掉：

- `purgeData=false`（默认）：删除 DB 配置，把 `gitea/<instanceId>/` **移动**到
  `gitea/_orphaned/<instanceId>-<timestamp>/`，并在 UI 提示路径；数据仍可人工恢复，
  但不再参与调度。
- `purgeData=true`：二次确认后删除配置并 `rm -rf` 数据目录。
- 两种方式都先停止该实例、等待当前 run 结束；运行中的任务不允许删除实例。

## 8. 调度

- 新增实例级配置：`daily_at`（`HH:MM`，默认 `03:00`）+ `enabled`。
- 调度器仍在现有 `scheduler.ts` 的 tick 里追加一次 `giteaService.tick(now)`：
  - 下次运行时间由 `last_run_at ?? created_at` + `daily_at` 实时计算（不落库，避免过期字段）；
  - 已到期且该实例不在运行中 → 入队；
  - **tick 只负责入队/返回，不 await 整个 run**，避免拖住现有同步项的调度；
  - run 结束后 `last_run_at` 更新，下次运行自然顺延到下一个本地 HH:MM。
- 时区：先按**服务进程时区**（`TZ` 环境变量，Docker 默认 `Asia/Shanghai`）解释 `daily_at`，
  UI 明确标注「服务器时区」。per-instance 时区留到后续版本（避免引入 Temporal/时区库）。
- 补跑：服务重启后若按 `last_run_at + daily_at` 计算已过期，立即补跑一次（与现有同步项行为一致），
  只补一次，不按错过的天数连跑。
- 互斥：同一实例同时只允许一个 run；手动「立即备份」遇到运行中返回 `409`。
- 超时分层：API 请求 15–30s；`ls-remote` 30–60s（避免单个坏仓库拖住工作线程）；
  `clone/fetch` 使用实例的 `timeout_seconds`（默认 3600s）。整个 run 不设硬超时，
  仓库多时允许跑几十分钟；下一轮不会重复入队。
- 长任务跨天：不重复入队；本轮结束后再排下一次。
- 优雅退出：复用现有模式，boot 时把遗留的 `running` run 标记为 `failed`、实例状态复位。

## 9. 数据模型（SQLite，schema v3）

> 现有 `items/runs` 是「单仓库同步」语义（`runs.item_id NOT NULL`、`RunDetail` 也是同步形状），
> 强行复用会让两边都变脏。Gitea 备份用独立表，共享 `credentials / settings / mailer`。

```sql
gitea_instances(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  token_credential_id INTEGER NOT NULL REFERENCES credentials(id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL DEFAULT 1,
  daily_at TEXT NOT NULL DEFAULT '03:00',
  retention_days INTEGER NOT NULL DEFAULT 7,        -- 0 = 永不自动清理
  concurrency INTEGER NOT NULL DEFAULT 2,
  include_archived INTEGER NOT NULL DEFAULT 1,
  include_forks INTEGER NOT NULL DEFAULT 1,
  include_wikis INTEGER NOT NULL DEFAULT 0,
  fetch_lfs INTEGER NOT NULL DEFAULT 0,
  exclude_pattern TEXT,                             -- 正则，匹配 full_name
  timeout_seconds INTEGER NOT NULL DEFAULT 3600,
  guard_percent INTEGER NOT NULL DEFAULT 20,
  guard_min INTEGER NOT NULL DEFAULT 5,
  confirm_scans INTEGER NOT NULL DEFAULT 2,
  alert_emails TEXT,
  is_admin INTEGER,                                 -- 最近一次 /user 的结果，NULL=未知
  deletion_hold INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT, last_status TEXT NOT NULL DEFAULT 'never', last_message TEXT,
  last_success_at TEXT, last_alert_at TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

gitea_repos(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id INTEGER NOT NULL REFERENCES gitea_instances(id) ON DELETE CASCADE,
  remote_id INTEGER NOT NULL,                       -- Gitea repository.id
  owner TEXT NOT NULL, name TEXT NOT NULL, full_name TEXT NOT NULL,
  clone_url TEXT, default_branch TEXT,
  is_private INTEGER, is_archived INTEGER, is_fork INTEGER, is_empty INTEGER,
  has_wiki INTEGER, size_kb INTEGER,
  state TEXT NOT NULL DEFAULT 'active',             -- active | trashed | purged
  refs_json TEXT, refs_hash TEXT,                   -- 远端 refs 快照
  head_sha TEXT, head_branch TEXT, branch_count INTEGER, tag_count INTEGER,
  last_commit_at TEXT, last_commit_subject TEXT, last_commit_author TEXT,
  last_checked_at TEXT, last_synced_at TEXT, last_change_at TEXT,
  last_status TEXT, last_error TEXT,
  missing_count INTEGER NOT NULL DEFAULT 0, first_missing_at TEXT,
  deleted_at TEXT, purge_after TEXT, trash_path TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(instance_id, remote_id)
);
CREATE INDEX idx_gitea_repos_state ON gitea_repos(instance_id, state);
CREATE INDEX idx_gitea_repos_name  ON gitea_repos(instance_id, full_name);
CREATE INDEX idx_gitea_repos_purge ON gitea_repos(state, purge_after);

gitea_runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id INTEGER NOT NULL REFERENCES gitea_instances(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,                            -- schedule | manual
  status TEXT NOT NULL,                             -- running | success | partial | failed | blocked
  started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER,
  summary TEXT NOT NULL DEFAULT '', error TEXT,
  stats_json TEXT, detail_json TEXT,                -- 计数 + 变化/错误明细（有上限）
  log_path TEXT, log_bytes INTEGER,                 -- 完整日志文件；DB 内只放截断文本
  alert_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_gitea_runs_instance ON gitea_runs(instance_id, started_at DESC);

gitea_events(                                       -- 审计流水，便于 UI 展示「发生了什么」
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id INTEGER NOT NULL REFERENCES gitea_instances(id) ON DELETE CASCADE,
  repo_id INTEGER, run_id INTEGER,
  kind TEXT NOT NULL,                               -- discovered|updated|renamed|missing|trashed|restored|purged|error
  detail_json TEXT, created_at TEXT NOT NULL
);
```

设计说明：

- **Token 复用现有 `credentials`（type=`https_token`）**：加密、脱敏、UI 创建/选择全部现成；
  实例只存 `token_credential_id`。删除凭据时用 `ON DELETE RESTRICT` + 路由层 409 提示，
  避免实例静默失去 Token。
- `is_admin` 每次 run 更新；非管理员实例在 UI 标「受限」（不做删除判定）。
- `detail_json` 只放「有变化的仓库 + 错误仓库」；全量状态在 `gitea_repos` 行里，
  避免 1000 个仓库时把一条 run 记录写成几 MB。完整日志写文件（默认上限 50MB，按 run 轮转）。
- 运行记录保留沿用全局 `runRetentionDays`；清理时同时删日志文件。

## 10. HTTP API 草案

```text
GET    /api/gitea/instances                       列表（含统计：仓库数/回收站数/待清理数/磁盘估算）
POST   /api/gitea/instances                       新建
GET    /api/gitea/instances/:id                   详情
PUT    /api/gitea/instances/:id                   修改（daily_at/retention/...）
DELETE /api/gitea/instances/:id?purgeData=true    删除实例（默认保留数据，需显式 purgeData）
POST   /api/gitea/instances/:id/toggle            启停
POST   /api/gitea/instances/:id/test              连通性 + 版本 + is_admin + 仓库数 + 抽样 ls-remote
POST   /api/gitea/instances/:id/run               立即备份（202 / 409）
POST   /api/gitea/instances/:id/scan              仅扫描不 fetch（dry-run，可选）
GET    /api/gitea/instances/:id/repos             分页 + state/keyword 过滤
GET    /api/gitea/instances/:id/repos/:repoId     单仓库详情（refs、最近变更、错误）
POST   /api/gitea/instances/:id/repos/:repoId/run 单仓库立即同步（可选）
POST   /api/gitea/instances/:id/repos/:repoId/restore  从回收站恢复
DELETE /api/gitea/instances/:id/repos/:repoId     立即彻底删除（仅 trashed 状态）
GET    /api/gitea/instances/:id/trash             回收站列表（含 purge_after 倒计时）
GET    /api/gitea/instances/:id/runs              运行记录
GET    /api/gitea/runs/:id                        运行详情（stats + 变化/错误明细）
GET    /api/gitea/runs/:id/log                    下载完整日志（text/plain）
POST   /api/gitea/instances/:id/deletion-hold     { action: 'confirm' | 'dismiss' } 处理安全阀
```

校验（zod，放进 `src/shared/types.ts`）：

- `baseUrl`：`http(s)://`、无 userinfo/query/hash、长度上限；允许子路径（`https://host/gitea`）。
- `dailyAt`：`^([01]\d|2[0-3]):[0-5]\d$`。
- `retentionDays`：0–3650（0 = 永不自动清理）。
- `concurrency`：1–8；`timeoutSeconds`：60–86400；`guardPercent`：0–100；`guardMin`：0–1000；
  `confirmScans`：1–5。
- `excludePattern`：服务端编译校验，非法正则 400。
- `tokenCredentialId`：必须存在且 type=`https_token`；建议 username 填 Gitea 登录名（Token 作为密码）。
- 告警邮箱复用 `normaliseEmailList`。

TLS：默认严格校验证书；自签名/私有 CA 请通过 `NODE_EXTRA_CA_CERTS` 挂载 CA，
**不提供「忽略证书错误」开关**（否则 Token 与代码都可能被中间人截获）。

## 11. UI 草案

**导航新增「Gitea 备份」**，列表页 + 详情页；沿用现有组件（Table/Modal/Toast/StatusBadge/Form）。

列表页：实例卡片/表格，显示名称、Base URL、调度（每天 03:00）、启用状态、最近运行、仓库数、
今日变化数、回收站待清理数、磁盘估算、下次运行；操作：立即备份 / 启停 / 编辑 / 删除。

详情页四个 Tab：

1. **概览**：统计卡片（仓库/分支/标签/变化/错误/回收站）、最近变化列表、安全阀横幅（若有）。
2. **仓库**：服务端分页表格；列：仓库（外链 Gitea）、状态、分支/标签数、HEAD、最近变更、
   最近同步、大小、最近错误；支持搜索、状态筛选；行内「立即同步」。
3. **回收站**：仓库名、删除时间、清理倒计时、大小；操作「恢复」「彻底删除」；顶部说明保留策略。
4. **运行记录**：列表 + 详情（变化/重命名/删除/错误分组展示、完整日志下载）。

表单要点：

- Base URL + Token（下拉选现有 HTTPS 凭据，或内联新建；提示需要**管理员 Token**）。
- 「测试连接」显示 Gitea 版本、是否管理员、可见仓库数、抽样 `ls-remote` 结果。
- 调度：每天 `HH:MM`（服务器时区）；保留天数；并发；超时。
- 范围：包含归档 / Fork / Wiki / LFS；排除正则。
- 安全：消失比例阈值、连续确认轮数（高级选项，默认折叠）。
- 删除实例：默认只删配置保留数据；勾选「同时删除本地备份」才 purge，并做危险操作二次确认。

仪表盘可加一张 Gitea 备份摘要卡（最近状态、仓库数、待清理数）。

## 12. 与现有代码的集成 / 改造清单

| 文件 | 改动 |
| --- | --- |
| `src/shared/types.ts` | 新增 DTO、zod schema、默认值、状态枚举 |
| `src/server/db/schema.ts` | `SCHEMA_VERSION=3`，新增 4 张表与索引（事务内迁移） |
| `src/server/db/types.ts` / `stores.ts` | 新增 `GiteaInstanceStore` / `GiteaRepoStore` / `GiteaRunStore` / `GiteaEventStore` |
| `src/server/gitea/api.ts`（新） | GiteaClient：分页、`/user` 管理员校验、`/repositories/{id}` 确认、429/5xx 重试、超时、UA |
| `src/server/gitea/mirror.ts`（新） | 从 `git/engine.ts` 抽取 `cloneMirror / updateMirror / listRemoteRefs / readLocalRefs / gc`，供两边复用 |
| `src/server/git/engine.ts` | backup 分支改为调用 `mirror.ts`（行为不变，现有测试回归） |
| `src/server/gitea/reconcile.ts`（新） | 纯函数：列表 + 旧状态 → 新增/改名/缺失/待回收；便于单测 |
| `src/server/gitea/schedule.ts`（新） | 每日 HH:MM 计算、保留到期计算 |
| `src/server/gitea/log.ts`（新） | DB 截断日志 + 完整文件日志 |
| `src/server/gitea/manifest.ts` / `paths.ts`（新） | manifest、meta、by-name 索引、路径安全 |
| `src/server/services/giteaBackupService.ts`（新） | 队列、run 编排、并发池、回收站清理、日志文件、告警 |
| `src/server/services/scheduler.ts` | tick 中追加 `await giteaService.tick(now)`；Gitea 服务内部每日维护回收站与运行记录 |
| `src/server/routes/gitea.ts`（新） + `app.ts` | 路由注册 |
| `src/server/services/context.ts` / `index.ts` | 装配新服务；shutdown 等待其 idle；boot 恢复 running 状态 |
| `src/server/routes/credentials.ts` | 删除凭据时检查是否被 Gitea 实例引用（409） |
| `src/web/App.tsx` / `Layout.tsx` / `lib/api.ts` | 路由、导航、API 客户端 |
| `src/web/pages/GiteaBackup*.tsx`（新） | 列表/详情/表单/回收站/运行记录 |
| `docs/DESIGN.md` / `API.md` / `LAYOUT.md` / `README.md` | 补充新模块、接口、目录、使用说明 |
| `docker/Dockerfile` | 可选：`git-lfs`（仅当开启 LFS 备份） |

## 13. 失败模式与对策

| 风险 | 严重度 | 对策 |
| --- | --- | --- |
| **误判删除，批量搬进回收站** | 高 | 管理员校验 + 完整分页 + 按 id 404 确认 + 连续 N 轮 + 比例阈值 + hold 人工确认 |
| Token 被降权 / 撤销 | 高 | 每轮 `/user` 校验；401/403 直接失败且不做破坏性动作；告警 |
| 磁盘写满 | 高 | 运行前 `statfs` 剩余空间阈值；ENOSPC 时中止本轮、保留已完成仓库、告警；回收站到期清理 |
| Token 泄漏 | 高 | 复用 AES-GCM 加密；日志/URL 脱敏；不把 Token 写进 remote URL（GIT_ASKPASS）；建议只读 Token |
| 重命名被误判为删+建 | 中 | 以 repo id 为身份；409/404 时用 id 重新取详情再判定 |
| 扫描与 fetch 之间又 push | 中 | fetch 后二次比对；不一致重试一次，否则下轮收敛 |
| 仓库过大 / 克隆超时 | 中 | 每仓库超时；fetch 可断点续传；标记错误继续其它仓库；不删目录 |
| Gitea API 版本差异 | 中 | `/version` 探测；对字段容错；集成测试跑最新版；旧版实测后写兼容说明 |
| 长任务跨天 / 重复入队 | 低 | 实例级互斥 + active 检查；结束后按 last_run_at 顺延 |
| 进程崩溃在移动目录中途 | 低 | 幂等对账；启动时修复 active/trashed 不一致 |
| 恢复时元数据缺失 | 中 | manifest + 每仓库 meta.json；文档给出 `git clone` / `git push --mirror` 步骤 |
| 全量元数据（Issue/PR）丢失 | 高（若用户预期是全实例） | 明确边界；建议配合 `gitea dump`；UI 提示 |
| LFS 指针无实体 | 中（若使用 LFS） | 可选项 `fetch_lfs`；镜像加 `git-lfs`；测试覆盖 |
| 子模块内容缺失 | 低 | 子模块指向的仓库若也在本实例，会被单独备份；外部子模块需额外处理（文档说明） |
| 本地备份盘损坏 / 误删 / 勒索 | 高 | 备份本身也要有副本：定期把 `$DATA_DIR/gitea` rsync 到另一块盘/NAS/对象存储；遵循 3-2-1 |

> 注意：本功能把云端代码拉到**本地**，但本地磁盘故障同样会丢备份。建议在文档和 UI 中明确
> 「备份目录也需要异地副本」，不要把唯一副本放在跑服务的同一块盘上。

## 14. 性能与容量

- **API 枚举**：`/repos/search?limit=50&page=N&sort=id&order=asc&private=true`，
  1000 个仓库约 20 次请求；`X-Total-Count` 用于完整性校验。
- **变化检测**：每仓库一次 `ls-remote`。1000 个仓库、并发 2–4，约 1–3 分钟（受 RTT 影响）。
- **传输**：只 fetch 有变化的仓库；日常增量通常很小。
- **磁盘**：镜像总量 ≈ Gitea 各仓库 git 体积之和；回收站期间被删仓库会额外占用保留天数。
  建议预留 **1.5–2 倍** 空间；UI 显示按 API `size` 估算的总量。
- **数据库**：1 万仓库 × 1 行 + refs JSON（通常 1–5KB）= 几十 MB 量级，SQLite 足够。
- **日志**：DB 内截断（约 200KB），完整文件按 run 存；保留天数与 run 记录一致。
- **规模上限**：单实例 1 万仓库以内按上述设计可用；再大建议改为「按 updated_at 快速过滤 +
  分区调度」，或直接上 `gitea dump` + 存储快照。

## 15. 测试计划

单元 / 接口：

- GiteaClient：分页、`X-Total-Count` 不一致、401/403/404/429/5xx、超时、子路径 base URL、字段缺失。
- reconcile：新增、改名、转移、删除后同名新建、空仓库、archived/fork 过滤、缺失计数、阈值触发。
- 回收站：`purge_after` 计算、0 天语义、到期清理、路径逃逸/符号链接防护、崩溃后幂等恢复。
- 调度：`daily_at` 计算、跨天、补跑、互斥、时区边界。
- API：CRUD 校验、409、凭据引用保护、安全阀 confirm/dismiss。

集成 / 真实环境（扩展 `test/real/gitea`）：

- 启动 Gitea → 建 3 个仓库（含中文分支/标签）→ 实例备份 → 断言 mirror refs 与远端一致。
- 新增提交 / 新建分支 / 删标签 → 下一轮只 fetch 变化仓库，事件正确。
- 重命名仓库 / 转移 owner → 不重新克隆、目录不搬、`full_name` 更新。
- 删除仓库 → 第一轮标 missing、第二轮进 trash；目录仍在、`purge_after` 正确；假时钟到期后 purged。
- 删除后同名新建 → 旧的在 trash、新的重新克隆，互不影响。
- 非管理员 Token → 禁止自动删除、UI/告警提示。
- 模拟列表只返回部分仓库（mock 或中间层）→ 安全阀触发、目录零移动。
- Token 错误 / Gitea 停机 → run failed、无破坏性动作、告警邮件。

前端：至少覆盖列表加载、表单校验、回收站恢复/删除确认、运行详情展示。

## 16. 分期与工作量（单人估算）

> 以下是最初的估算。P0 与关键 P1 能力已经实现，P2 仍为后续方向。

| 阶段 | 内容 | 估算 |
| --- | --- | --- |
| P0 MVP | schema/stores、GiteaClient、mirror 抽取、对账 + 增量 fetch、回收站 + 清理、每日调度、运行记录/日志、失败告警、基础 API、列表/详情/表单 UI | 8–10 人日 |
| P1 完善 | 安全阀 confirm/dismiss UI、恢复/彻底删除、单仓库同步、摘要邮件、排除规则、磁盘阈值、Wiki/LFS、多实例完善 | 4–6 人日 |
| P2 进阶 | `gitea dump` 集成（SSH/rsync）、恢复到新 Gitea 的工具、`git fsck` 校验、指标/监控 | 5–8 人日 |
| 测试/文档 | 单测 + 真实 Gitea 场景 + 文档/截图 | 3–4 人日（已含在上面的主要估算外，建议单列） |

**建议先做 P0 + 关键测试**，上线观察一段时间，再决定 P1/P2。

## 17. 需要拍板的决策（附推荐值）

| # | 决策 | 推荐 | 备选/影响 |
| --- | --- | --- | --- |
| 1 | 「全盘」范围 | **代码 + 全部分支/标签**；Wiki/LFS 可选；元数据另行 `gitea dump` | 若要 Issues/PR/附件，需要服务器 SSH + dump，工作量另算 |
| 2 | 目录命名 | **repo id + manifest/by-name 索引** | 若坚持 `owner/repo` 目录，需要处理改名搬目录与同名冲突 |
| 3 | Token 权限 | **管理员只读 Token**（较新版本用 `read:user` + `read:repository`，旧版用 `all`；以实例版本 UI 为准） | 非管理员只能备份、不能自动删除 |
| 4 | 删除保留 | **7 天**，可配 0–3650，0=永不自动清理 | 保留期内磁盘占用翻倍（仅被删仓库） |
| 5 | 删除判定 | **连续 2 轮 + 404 确认 + 20%/至少 5 个阈值** | 更保守可设 3 轮 / 10%；更激进可 1 轮 |
| 6 | 调度 | **每天 03:00（服务器时区）**，重启补跑一次 | 需要 per-instance 时区或 cron 表达式可后续加 |
| 7 | 包含范围 | 默认含归档、Fork；默认不含 Wiki/LFS | 排除规则按 `full_name` 正则 |
| 8 | 实例数量 | 表结构支持多实例，UI 先按多实例做 | 单实例可先隐藏「新建」 |
| 9 | 恢复工具 | P0 提供 manifest + `git clone` 文档；P2 做「一键恢复到新 Gitea」 | 若灾备要求高，建议提前到 P1 |
| 10 | 是否同时做 `gitea dump` 拉取 | **建议做**（P2），本功能无法替代元数据备份 | 需要云端 SSH/rsync 权限，涉及另一套凭据管理 |

## 18. 一句话总结

> 用「管理员只读 Token + repo id 身份 + refs 快照 + 有变化才 fetch + 删除进回收站延迟清理 +
> 多重安全阀」实现 Gitea 代码级全盘增量备份；元数据（Issue/PR/用户/附件）用 `gitea dump` 补位。
> 该方案与现有 git-sync 的调度、凭据、邮件、Web UI 自然衔接，但应作为独立模块实现，
> 不建议塞进现有 `items` 模型。
