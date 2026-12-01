# 设计说明

本文说明 git-sync 的整体架构、同步算法、数据模型与关键实现决策。

## 1. 目标与范围

- 在 Web 界面维护「同步项」：源仓库地址 + 可选目标仓库地址 + 调度间隔 + 认证凭据 + 告警邮箱。
- 定时检查源仓库是否有新提交：有则拉取并推送到目标仓库。
- 目标地址留空时进入「本地镜像备份」模式，只把源仓库完整镜像到本地数据目录。
- 目标仓库与源仓库分叉时自动合并；合并出现冲突则中止本次合并、保留双方仓库原状，并发送告警邮件。
- 拉取失败、推送失败、合并冲突时通过 SMTP 发送邮件告警（带冷却与恢复通知）。

非目标：多用户/权限体系、双向实时同步、Pull Request 流程、Webhook 触发（当前为固定间隔轮询）。

## 2. 技术选型

| 层 | 选择 | 原因 |
| --- | --- | --- |
| 运行时 | Node.js 24 + TypeScript | 内置 `node:sqlite`，无原生依赖；与前端同语言 |
| HTTP | Fastify 5 | 轻量、插件生态、内置 JSON schema/日志、`inject` 便于测试 |
| 存储 | SQLite（`node:sqlite`，WAL） | 单进程管理型应用，零运维、单文件、易备份 |
| 前端 | React 19 + Vite，纯 CSS | 打包即静态资源，由后端同源托管 |
| Git 操作 | 系统 `git` 命令行 | 支持 SSH/HTTPS/本地路径、凭据助手、合并策略；避免重实现 git 协议 |
| 邮件 | nodemailer | SMTP 兼容性最好 |
| 加密 | AES-256-GCM（`node:crypto`） | 凭据与 SMTP 密码加密落库 |
| 口令 | scrypt | 管理员密码只存哈希 |

## 3. 进程与模块结构

```
src/
├── shared/types.ts          # 前后端共享 DTO / Zod 校验 schema / 默认值
├── server/
│   ├── index.ts             # 启动入口：组装依赖、监听、优雅退出
│   ├── app.ts               # buildApp()：Fastify 实例、认证插件、路由、静态托管
│   ├── config.ts            # 环境变量 → AppConfig
│   ├── util.ts
│   ├── routes/              # auth / items / runs / credentials / settings / health
│   ├── services/
│   │   ├── syncService.ts   # 执行队列 + 单次同步编排 + 告警判定
│   │   ├── giteaBackupService.ts # Gitea 全盘备份（独立队列/回收站/告警）
│   │   ├── scheduler.ts     # 定时扫描到期同步项 + Gitea 每日任务 + 清理
│   │   └── mailer.ts        # SMTP 发送（失败/冲突/恢复/测试）
│   ├── git/
│   │   ├── exec.ts          # git 子进程封装（超时、日志脱敏）
│   │   ├── auth.ts          # SSH key / HTTPS token → git 运行环境
│   │   ├── engine.ts        # createGitEngine()：同步与镜像备份算法
│   │   └── types.ts         # GitEngine 接口契约
│   ├── gitea/               # Gitea 全盘备份：API 客户端 / 镜像 / 对账 / 调度 / manifest
│   ├── db/                  # schema/迁移 + 各实体 Store
│   └── security/            # AES-GCM SecretBox、scrypt、凭据编解码
└── web/                     # React 管理界面（Vite 构建到 dist/web）
```

单进程、单 SQLite 连接；调度器与执行队列均在进程内。重启后：进行中的运行被标记为失败，过期的同步项会立即补跑一次。

Gitea 全盘备份是独立模块（独立表、队列、运行记录与回收站），与同步项互不影响；设计细节见
[GITEA_BACKUP_DESIGN.md](GITEA_BACKUP_DESIGN.md)。

## 4. 同步算法

### 4.1 模式判定

- `targetUrl` 为空 → **backup 模式**：维护 `DATA_DIR/repos/<itemId>/mirror.git` 裸镜像。
- `targetUrl` 非空 → **sync 模式**：维护 `DATA_DIR/repos/<itemId>/work` 普通工作克隆。

### 4.2 backup 模式

1. 首次：`git clone --mirror <source> mirror.git`。
2. 后续：源地址变更时 `git remote set-url`；`git remote update --prune` 更新全部 refs 与 tags（镜像 refspec `+refs/*:refs/*`）。
3. 通过更新前后 `for-each-ref` 快照比对判断「源是否有变化」，写入运行记录（HEAD、分支数）。
4. 失败（认证/网络/仓库不存在）→ 本次运行 failed + 邮件告警。

镜像目录可用 `git clone mirror.git` 直接恢复任意历史。

### 4.3 sync 模式

每次运行：

1. 初始化/复用工作克隆，`source`、`target` 两个 remote（地址变化时 `remote set-url`）。
2. `git fetch --prune --tags source`、`git fetch --prune target`（只取分支到 remote-tracking refs，不污染工作区）。
3. 按同步项的 `branches` 过滤源分支（默认 `*` 表示源仓库的**全部**分支；每轮重新枚举，
   因此运行期间新建的分支会在下一轮自动同步；也支持 `main,dev,release/*` 逗号列表）。
4. 对每个分支判定：

| 目标状态 | 动作 | 结果 action |
| --- | --- | --- |
| 目标没有该分支 | push 源分支创建 | `created` |
| 源/目标同一提交 | 无操作 | `up_to_date` |
| 目标是源祖先 | 快进 push | `fast_forward` |
| 源是目标祖先 | 不回退（目标更新） | `target_ahead` |
| 双方分叉 | 本地 `merge --no-ff` 后 push 合并提交 | `merged` |
| 合并冲突 | `merge --abort`，记录冲突文件 | `conflict` |

5. 分叉合并的语义：以源分支为第一父提交、目标分支为第二父提交生成合并提交，推送到目标。源仓库本身**不被修改**；目标分支因此获得「源 + 目标双方」的完整历史，后续运行会稳定地判定为无变更（源是目标祖先）。
6. 标签：源标签同步到目标；目标上已存在同名不同 SHA 的标签会跳过并记录（不强制覆盖）。
7. 所有 push 均为非强制（禁止 `--force`）：目标若在两次 fetch 之间被他人推进，push 被拒绝 → 本次运行 failed，下次运行重新合并。

状态优先级：`failed`（拉取/推送/致命错误）> `conflict`（存在冲突分支但无致命错误）> `success`。单个分支冲突不影响其它分支同步。

## 5. 调度与执行队列

- 调度器每 `SCHEDULER_TICK_MS`（默认 5s）扫描启用项：`lastRunAt == null` 或 `now >= lastRunAt + intervalSeconds` 即到期。
- 到期项进入内存队列；同一同步项在排队/运行中不会重复入队。
- 工作器按 `maxConcurrentRuns`（设置项，默认 2）并发执行；每次取设置当前值，动态生效。
- 运行记录：创建 `runs` 行（running）→ 执行 → 写结果/日志/detail；同步项汇总 `lastRunAt/lastStatus/message/consecutiveFailures`。
- 手动「立即同步」与定时任务走同一队列（`trigger=manual`）。
- 每日清理：删除超过 `runRetentionDays` 的运行记录、过期会话。

## 6. 邮件告警

- 收件人：同步项 `alertEmails`，为空回落全局 `defaultAlertEmails`。
- 触发：拉取/克隆失败、推送失败、合并冲突（status failed/conflict）。
- 冷却：同一同步项在 `alertCooldownMinutes` 内不重复发送；冲突也遵守冷却。
- 恢复通知：若上次为失败/冲突且本次成功、且 `recoveryEmailEnabled` 开启，则发送「已恢复」邮件。
- 邮件内容：仓库名/源地址/目标地址/触发方式/时间/错误摘要/冲突分支与文件/日志尾部 40 行。
- 发送失败只记录日志，不改变同步运行状态。

## 7. 数据模型

```
credentials(id, name, type[ssh_key|https_token], username, secret_enc, created_at, updated_at)
items(id, name, source_url, target_url?, branches, sync_tags, interval_seconds, enabled,
      source_credential_id?, target_credential_id?, alert_emails?,
      last_run_at?, last_status, last_message?, last_success_at?, last_alert_at?,
      consecutive_failures, created_at, updated_at)
runs(id, item_id→items, trigger[schedule|manual], status[running|success|failed|conflict],
     started_at, finished_at?, duration_ms?, summary, error?, detail_json?, log, alert_sent, created_at)
sessions(token_hash PK, created_at, expires_at, last_seen_at)
settings(key PK, value JSON, updated_at)
```

- 时间统一存 UTC ISO 字符串，前端本地化展示。
- 数据目录（`app.db`、每个同步项的 `work/` 与 `mirror.git/`、`secret.key`、`known_hosts`）的逐项说明、
  容器内路径映射与备份迁移方法见 [LAYOUT.md](LAYOUT.md)。
- 删除同步项级联删除运行记录，并删除该项目的本地仓库目录。
- 删除凭据时 `items` 中的引用自动置 NULL（FK `ON DELETE SET NULL`）。

## 8. 认证与安全

- 单管理员：密码用 scrypt(N=16384) 存哈希；可通过 `ADMIN_PASSWORD` 环境变量预置，或在 Web 首次访问时初始化。
- 会话：随机 32 字节 token 通过 HttpOnly Cookie 传输，服务端只存 SHA-256 哈希，默认 7 天过期；改密后失效全部会话。
- CSRF：写请求校验 `Origin` 与 `Host` 一致（SameSite=Strict 之外的第二层防护）。
- 登录限流：同 IP 5 分钟内失败 10 次即拒绝。
- 凭据加密：SSH 私钥 / HTTPS token / SMTP 密码用 AES-256-GCM 加密后落库；密钥来自 `GIT_SYNC_SECRET` 或自动生成的 `DATA_DIR/secret.key`（0600）。接口永不返回密文或明文。
- SSH 密钥：既支持粘贴已有私钥（服务端用 `ssh-keygen -y` 校验并推导公钥/指纹，失败只警告不阻塞保存），
  也支持在服务端用 `ssh-keygen` 生成 ed25519/RSA 密钥对（私钥直接加密入库，只返回公钥/指纹供用户添加到
  远端 Deploy Keys）。公钥与指纹不是敏感信息，存于 `credentials.public_key / fingerprint` 并在界面展示。
- Git 凭据不落盘到远端 URL：SSH 通过 `GIT_SSH_COMMAND -i <临时key>`，HTTPS 通过 `GIT_ASKPASS` 环境变量，命令日志对 URL userinfo 脱敏。
- SSH 主机校验：`StrictHostKeyChecking=accept-new` + 独立 `known_hosts`（`DATA_DIR/ssh/<itemId>/known_hosts`），首次连接记录指纹，之后变更会失败并告警（防中间人）。
- 响应安全头：CSP（仅同源脚本/样式、禁止 iframe/object）、`nosniff`、`X-Frame-Options: DENY`、
  `Referrer-Policy: no-referrer`、`Permissions-Policy`、COOP；静态页面与 API 统一生效。
- 依赖安全：升级到 `@fastify/static` 11（修复路径穿越公告）与 `nodemailer` 10（修复解析/注入类公告），
  `pnpm audit --prod` 无已知漏洞。
- 部署建议：公网访问时在 Nginx/Caddy 终止 TLS 并设置 `COOKIE_SECURE=true`、`TRUST_PROXY=true`。

## 9. 失败处理与可观测性

- 引擎内部捕获所有异常并转为结构化结果（failed + 可读原因），API 不会因 git 失败返回 500。
- 每次运行保存完整 git 日志（命令、输出、脱敏后），Web 端可展开查看；日志总量限制约 200KB。
- 健康检查：`GET /api/health`（免认证），Docker healthcheck 使用。
- 日志：Fastify/pino 输出到 stdout，Docker json-file 轮转；`LOG_LEVEL` 可调。

## 10. 已知限制与后续方向

- 不支持 Webhook 触发（可后续加 GitHub/GitLab webhook 路由）。
- 不支持多用户与只读角色。
- 分叉合并使用默认 `ort` 策略，不支持自定义合并驱动；冲突需要人工介入（在源或目标仓库解决后下轮自动继续）。
- 目标仓库额外分支与标签不会被删除（不做破坏性 prune），避免误删；镜像备份模式会跟随源端 prune。
- 同步引擎对同一 item 由服务层队列保证串行，不要绕过队列并发调用同一 repoDir。
- 大规模场景（数百同步项）建议提高并发与 SQLite 迁移到 PostgreSQL；当前设计面向个人/小团队自建。
