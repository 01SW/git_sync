# 核验报告（多轮对抗式验证）

本文件记录对 git-sync 的整体逻辑所做的多轮核验：从静态审查、单元/接口测试、真实进程端到端、
依赖安全审计到容器与浏览器渲染，并列出发现的问题与修复。核验日期：2026-11-30（含真实 Gitea 双实例环境测试）。

## 1. 核验方法与结论

| 轮次 | 方法 | 结果 |
| --- | --- | --- |
| 单元 / 接口 | `pnpm test`（vitest，31 文件） | **210 / 210 通过** |
| 真实端到端 | `pnpm e2e`（真实 server 进程 + 本地 git 仓库 + 本地 SMTP，SIGKILL/重启、双实例） | **37 / 37 通过**（约 21s，连续 3 次稳定） |
| 真实 Gitea 环境 | `pnpm test:real`（Docker 两个独立 Gitea + 本地 SMTP + 真实 HTTPS Token/SSH） | **22 / 22 通过**（见第 6 节） |
| 类型 / 构建 | `pnpm typecheck`、`pnpm build` | 0 错误 |
| 依赖安全 | `pnpm audit`（含 dev）、`pnpm audit --prod` | **均无已知漏洞** |
| 容器 | `docker compose up` / `docker run` | healthy，登录/静态/SPA/接口正常，容器内可生成 SSH 密钥 |
| 浏览器渲染 | Firefox（真实会话走查 + headless + CSP 头存在） | 页面正常渲染，CSP 未阻断资源 |
| 代码审查 | 引擎/队列/调度/认证/凭据/前端逐模块审查 + 三方对抗测试 | 见下方问题清单 |

测试分布：`test/git` 14 文件 74 用例、`test/api` 13 文件 115 用例、`test/db`+`test/security` 3 文件 19 用例；
`test/e2e` 37 个真实场景（同步、合并、冲突、备份、告警、恢复、重启、并发、安全）；
`test/real/gitea` 22 个真实双实例断言（HTTPS Token、SSH 密钥、全分支、标签、合并、冲突、备份、邮件、脱敏、恢复）。

## 2. 发现并修复的问题

### 高

1. **git 超时可能永久挂死**（引擎）：超时只杀直接子进程，`git-remote-http` 孙进程仍持有
   stdout/stderr 管道，Node 的 `close` 永不触发 → `runGit` Promise 永不返回。
   修复：POSIX 下以独立进程组启动，超时对进程组 SIGTERM→SIGKILL，并对管道做最终兜底超时。
   测试覆盖：挂起 HTTP 源 + `timeoutMs=700` 在约 740ms 内返回 failed，错误含「超时」。
2. **同步项引用不存在的凭据 → 500**：SQLite 外键约束异常直接冒泡。
   修复：创建/更新同步项时校验凭据存在，返回 400 中文提示；不落库、不修改原值。
3. **凭据类型切换后密文与类型不一致**：PUT 只改 `type` 不传新 secret 时，旧 SSH 密文被当作
   HTTPS 凭据保存，引擎解析出错误认证材料。修复：未提供新 secret 时拒绝类型切换（400）。

### 中

4. **源地址变更后旧源标签泄漏到目标**：`git fetch --tags` 只增不删，切源后旧标签会被推给新目标。
   修复：源地址变更时清空工作仓库本地标签再 fetch；测试断言目标只收到新源标签。
5. **相对本地路径源不可用**：引擎以工作目录为 cwd，相对路径被错误解析。修复：统一
   `resolveLocalRepoUrl()`（展开 `~`、相对路径按进程 cwd、URL/scp/盘符原样保留）。
6. **缺少安全响应头**：新增 CSP、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、
   `Permissions-Policy`、COOP，API 与静态页面统一生效（CSP 兼容 Vite 产物与内联 SVG favicon）。
7. **CSRF 默认端口误判**：`Origin: http://host:80` 与 `Host: host` 被判不匹配。修复：URL 归一化后比较。
8. **重启后孤儿运行记录**：进程被杀时 `runs` 中 `running` 记录永久显示运行中。
   修复：启动时把遗留 `running` 运行标记 failed 并写「服务重启，运行被中断」；端到端用 SIGKILL 验证。
9. **日志/告警邮件泄漏 URL 内嵌凭据**：若用户把 token 写进 `https://user:token@host` 地址，
   运行日志与告警邮件会原样输出。修复：展示与邮件中脱敏 userinfo（`https://***@host`），
   接口仍返回用户配置的原始地址。
10. **目标地址空白字符未校验**：共享 schema 只校验了源地址。修复：共享 schema + 路由双重校验。

### 低

11. 空源仓库摘要不清晰 → 「源仓库没有分支」；仅有孤儿标签时说明标签数量。
12. 认证失败分类只识别英文 → 补充中文「鉴权失败/认证失败/身份验证失败」。
13. 运行记录 `startedAt` 取的是入队时间，与 `durationMs`（真正执行耗时）不一致：
    执行开始时刷新 `started_at`，保证 `startedAt + duration ≈ finishedAt`（排队等待不再计入执行）。
14. 提高 `maxConcurrentRuns` 后排队任务不会立即开始：设置更新后唤醒队列（无需等待下一次事件）。
15. 「已恢复」邮件在运行详情中显示为「告警邮件已发送」易误导：UI 文案改为「通知邮件」。
16. SMTP 未配置发件人且未配置用户名时 nodemailer 报「No sender」：回退为 `git-sync@localhost`。

### 依赖安全

17. 升级 **@fastify/static 8 → 11**（修复路径穿越/路由守卫绕过等公告）、
    **nodemailer 7 → 10**（修复地址解析、CRLF/TLS 相关公告）、
    **vitest 3 → 5**、**tsup 8 → 9**（修复 tinypool RCE、mocker 路径穿越、esbuild 开发服务器公告）。
    `pnpm audit` 与 `pnpm audit --prod` 均为 **No known vulnerabilities found**。

## 3. 对抗核验覆盖矩阵（全部有自动化用例）

- **引擎**：空源/空目标仓库、无共同历史、源强制推送、目标地址变更（旧 tracking refs 不污染新目标）、
  源变更（旧标签清理）、镜像 prune（删分支/删标签/force-push）、注释标签与同名不同 SHA 跳过、
  分支过滤（空格/通配/不存在/中文分支名）、目标 pre-receive 拒绝、推送被拒后恢复、
  超时、命令/日志/证书材料脱敏、相对路径、HTTPS Basic Auth 真实链路（本地 smart HTTP 服务器：
  正确凭据 fetch+push 成功、错误凭据失败且不泄漏 token、testConnection）。
- **API/安全**：21 条受保护路由未登录矩阵、会话过期/登出/改密失效、初始化流程、IP 限流与 XFF、
  CSRF 全矩阵（不匹配/null/缺省/默认端口/大小写）、安全头全响应、输入校验与 4xx 边界（含 fuzz 矩阵，
  无 5xx）、静态目录穿越、Unicode/XSS 原样 JSON、设置项边界、凭据生成/推导/类型切换。
- **队列/调度**：同 item 去重 409、并发上限 1/2/3 与 FIFO、提高并发唤醒、删除排队/运行中项、
  300KB 日志截断、运行记录保留清理、旧任务补跑且运行期不重复入队、告警冷却/恢复/收件人回落。
- **端到端**：全部分支同步与新增分支、目标领先不回退、分叉合并、冲突中止且目标零改动、
  冲突恢复闭环 + 恢复邮件、备份完整性、分支过滤、标签增量/冲突、幂等、重启恢复、并发上限、
  初始化密码/改密、静态与 404/路径穿越。

## 4. 复验命令

```bash
pnpm install
pnpm typecheck     # 前后端 0 错误
pnpm test          # 206 个单元/接口用例
pnpm build && pnpm e2e   # 37 个真实端到端场景（需 git、ssh-keygen；不联网）
pnpm audit         # 依赖安全
docker compose up -d --build && curl -fsS localhost:8080/api/health
```

## 5. 真实 Gitea 双实例测试（2026-11-30）

用 Docker 启动两个互相独立的 Gitea（不同端口/卷/SQLite），创建私有仓库，以编译后的本服务执行真实同步：

- **HTTPS Token 认证**：两个实例各建 admin + scoped API Token，分别作为源/目标凭据；
- **全部分支**：main、dev、release/1.0 以及中文分支 `功能/测试` 4 个分支全部同步，commit 逐一对齐；
- **标签**：annotated `v1.0.0` 与 lightweight `v1.0.1-light` 对象一致；
- **增量**：运行期间在源端新建 `feature/real-test`，下一轮自动同步；
- **分叉合并**：目标直推 + 源新提交 → 自动生成双父合并提交推送到目标，双方文件均存在；
- **镜像备份**：目标留空时本地 mirror refs 与源完全一致（7/7 refs）；
- **SSH 密钥**：服务端生成 ed25519 密钥，公钥添加到两个 Gitea 用户，SSH 双向 fetch+push 成功；
- **冲突**：双方修改 `docs/guide.md` → `conflict` + 冲突文件列表 + 目标零改动 + 告警邮件；
- **失败告警**：错误 token → `failed` + 失败邮件；
- **脱敏**：运行日志与邮件不含 token 明文；
- **恢复闭环**：人工合并解决冲突后再次同步 → success + 恢复邮件。

结果：**22/22 通过**（`bash test/real/gitea/run.sh` 可复现，产物 mail/server 日志见脚本输出）。
期间发现本机 `/etc/ssh/ssh_config.d` 权限异常会让 ssh 直接拒绝启动，因此新增受支持的
`GIT_SYNC_SSH_EXTRA_OPTIONS`（追加额外 ssh 参数，如 `-F /dev/null`）并在真实测试中使用。

## 6. 残余风险（未完全消除）

- 真实 SSH 远端、真实 SMTP TLS/AUTH、GitHub/GitLab 私有仓库未联网实测（凭据链路用本地 smart HTTP +
  askpass 覆盖，SSH 密钥材料化用单元测试覆盖）。
- Windows 下超时只能用子进程兜底杀（进程组 kill 仅 POSIX）。
- 目标端不做破坏性 prune：源删除分支/标签后目标保留（镜像备份模式例外，会跟随 prune）。
- 同一 item 的并发由队列防止；绕过队列直接并发调用引擎同一 repoDir 不受支持（引擎无锁）。
- `redactSecrets` 忽略 <4 字符的极短 secret；建议使用足够长的 token/口令。
- 空目标仓库首次推送后部分平台仍需手动把默认分支设置为已同步分支（README FAQ 已说明）。
- 队列中的运行 `startedAt` 为真实执行开始时间，排队期间 UI 会显示运行中（入队即创建记录）。

## 7. Gitea 全盘备份核验（2026-12-01）

新增功能与「同步项」独立，单独核验：

| 项目 | 结果 |
| --- | --- |
| 单元 / 接口 / 集成测试 | `pnpm test`：**38 文件 / 254 用例全部通过**（新增 `test/gitea` 6 文件） |
| 真实 Git 协议端到端 | `test/gitea/backup.test.ts`：本地 smart-HTTP Git + 假 Gitea API，覆盖克隆、增量 refs、重命名、删除→回收站、到期清理、安全阀、人工确认、非管理员 Token |
| 类型 / 构建 | `pnpm typecheck`、`pnpm build` 0 错误 |
| 真实 Gitea 只读冒烟 | 对 `https://git.ws01.ltd` 执行 `/version`、`/user`、`/repos/search` 与单仓库 `ls-remote`：**147 个仓库、约 7.17 GB、管理员 Token**，耗时约 5.4s，未创建/修改/删除任何远端仓库 |
| 临时 Gitea 全链路 | Docker 启动两个临时 Gitea（真实 API + Git HTTP），用最终构建跑通克隆、增量、分支/标签删除、重命名、删除回收站/恢复/清理、安全阀、非管理员、Wiki、空仓库、调度 |

核验要点：

- 删除判定只在「管理员 Token + 列表完整 + 按 repo id 404 确认 + 连续 N 轮」同时成立时执行；
- 单轮批量消失触发安全阀 → run 状态 `blocked`，目录零移动，UI 可人工确认或忽略；
- 回收站移动/清理/恢复均做路径包含与符号链接校验；
- 真实冒烟使用的 Token 未写入仓库文件、日志或测试夹具。


### 7.1 临时 Gitea 全链路测试（2026-12-01）

使用 `test/real/gitea/setup.sh` 启动两个隔离的 Gitea 容器（真实 REST API + smart HTTP Git），
本服务指向临时实例，执行了以下场景：

- 首次备份 2 个仓库（含中文分支 `功能/测试`、annotated/lightweight 标签）→ 镜像 refs 与远端一致；
- 新增提交、分支、标签 → 下一轮只 fetch 变化仓库，镜像 refs 正确；
- 删除远端分支/标签 → 镜像跟随 prune；
- 仓库重命名（id 不变）→ 不重新克隆，`origin` 更新为新 URL，旧名字被新仓库复用后不会串仓；
- 删除仓库 → 第 1 轮标记 `missing`（不再误报失败），第 2 轮移入 `trash/`，保留 7 天；
- 回收站恢复、手动彻底删除、自动到期清理（回填 `purge_after` 后重启触发维护）均正常；
- 安全阀：批量消失 → `blocked` + 零移动；人工确认后移入回收站；
- 非管理员 Token：可见仓库正常备份，不可见/已删仓库只跳过，不删除本地数据；
- Wiki：真实创建 Wiki 页面后镜像 `wiki.git`；未初始化 Wiki 视为正常空 Wiki；
- 空仓库、归档仓库（`includeArchived=false` 时跳过）、每日调度触发均正常；
- LFS：在带 `git-lfs` 的临时容器中验证 `git clone --mirror` 后的裸仓库执行 `git lfs fetch --all origin` 能拉取对象（宿主机未安装 git-lfs，Docker 镜像已加入）。

期间发现并修复的问题：

1. 仓库重命名但 refs 未变时，镜像 `origin` 仍指向旧 URL → 在无变化路径补 `ensureOrigin`；
2. 删除宽限期内，缺失仓库被同步循环重试，误报为 `failed/partial` → 缺失仓库不参与同步，状态改为 `missing`；
3. 非管理员 Token 看不到的旧仓库每轮尝试 `ls-remote` 失败 → 非管理员模式跳过不可见仓库；
4. 未初始化 Wiki 被当作失败导致 `partial` → 识别 404/未找到并作为正常空 Wiki；
5. 删除候选必须以本轮 404 确认为前提 → 增加 `confirmedMissingIds`，确认失败时绝不移动数据。

### 7.2 第二轮审查补充（同日）

在独立只读审查后又做了第二轮修正，并补了回归测试：

- 分页改为**只有空页才结束**，短页不再提前终止；`complete` 必须有可信的 `X-Total-Count`，否则禁用删除；
- 本地 `for-each-ref` 失败时不再把远端快照写成已同步，避免下一轮误判 `unchanged`；
- 无变化路径也校验本地 refs；`mirror.git` 缺 `refs/` 视为损坏并重新克隆；
- restore / purge / delete / maintenance 统一加每实例互斥锁，避免与运行或彼此并发；
- restore/purge 支持崩溃后幂等恢复，并会识别 `trash_path=null` 的历史回收站条目；
- 自动 revive 前校验 `trash_path`，拒绝回收站之外的目录；
- 小实例“全库消失”无条件触发人工确认；
- LFS/Wiki/manifest/清理失败等 warning-only `partial` 也会发告警；
- 连接测试遇到不完整列表返回失败而不是绿色成功；
- 默认分支变化时同步修正镜像 `HEAD`；
- 人类可读 `by-name` 索引不再为缺失镜像创建断链。
