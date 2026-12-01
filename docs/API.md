# git-sync HTTP API 契约

Web UI 与后端通过以下 JSON API 交互。所有接口（除特别说明外）都要求已登录的会话
Cookie；未登录返回 `401`。请求/响应均为 `application/json; charset=utf-8`。

- 开发模式：Vite（5173）把 `/api` 代理到后端（8080），因此前端一律使用同源相对路径 `/api/...`。
- 生产模式：后端同时托管前端静态文件，仍为同源。
- 认证 Cookie：`gs_session`，HttpOnly，SameSite=Strict。登录成功后由浏览器自动携带。
- 所有写请求（POST/PUT/DELETE）必须使用 `Content-Type: application/json`，并携带浏览器自动写入的
  `Origin` 头（后端会校验 Origin 与 Host 一致，用于 CSRF 防护）。
- 错误响应统一格式：

```json
{ "error": "validation_error", "message": "间隔不能小于 10 秒", "issues": [{ "path": "intervalSeconds", "message": "..." }] }
```

`message` 为可直接展示的中文文案。常见 `error` 代码：`unauthorized`、`validation_error`、
`not_found`、`conflict`、`already_running`、`smtp_not_configured`、`internal_error`。

分页接口统一返回 `{ total, limit, offset, ... }`。

---

## 认证 Auth

### GET /api/auth/status
无需登录。返回当前是否需要初始化管理员密码、当前请求是否已登录。

```json
{ "needsSetup": false, "authenticated": true, "version": "0.1.0" }
```

### POST /api/auth/setup
仅在 `needsSetup=true` 时可用，设置初始管理员密码并自动登录。密码至少 8 位。

请求：`{ "password": "...", "confirmPassword": "..." }`（confirmPassword 可选，前端校验）
响应 `200`：`{ "ok": true }` + Set-Cookie。已初始化时返回 `409 { "error": "conflict" }`。

### POST /api/auth/login
请求：`{ "password": "..." }`
响应 `200`：`{ "ok": true, "needsSetup": false }` + Set-Cookie
失败 `401`：`{ "error": "invalid_credentials", "message": "密码错误" }`；连续失败会被限流，
返回 `429 { "error": "rate_limited", "message": "尝试次数过多，请稍后再试" }`。

### POST /api/auth/logout
响应 `200`：`{ "ok": true }`，并清除 Cookie。

### POST /api/auth/password
请求：`{ "currentPassword": "...", "newPassword": "..." }`
响应 `200`：`{ "ok": true }`；当前密码错误返回 `401`。

### GET /api/health
无需登录。`{ "ok": true, "status": "ok", "version": "0.1.0", "uptimeSeconds": 123 }`

---

## 同步项 Items

`ItemDto` 字段见 `src/shared/types.ts`，示例：

```json
{
  "id": 1,
  "name": "blog-sync",
  "sourceUrl": "git@github.com:me/blog.git",
  "targetUrl": "git@gitlab.example.com:mirror/blog.git",
  "branches": "*",
  "syncTags": true,
  "intervalSeconds": 300,
  "enabled": true,
  "sourceCredentialId": 2,
  "targetCredentialId": 3,
  "sourceCredentialName": "github-key",
  "targetCredentialName": "gitlab-key",
  "alertEmails": "ops@example.com",
  "lastRunAt": "2026-11-30T06:30:00.000Z",
  "lastStatus": "success",
  "lastMessage": "已同步 3 个分支",
  "lastSuccessAt": "2026-11-30T06:30:00.000Z",
  "nextRunAt": "2026-11-30T06:35:00.000Z",
  "consecutiveFailures": 0,
  "createdAt": "2026-11-30T06:00:00.000Z",
  "updatedAt": "2026-11-30T06:00:00.000Z"
}
```

`lastStatus` 取值：`never | running | success | failed | conflict`。
`nextRunAt`：启用时 = 最近一次运行时间 + 间隔（若已过期则为当前时间附近）；停用时为 `null`。

### GET /api/items
响应：`{ "items": ItemDto[] }`（按 id 升序）

### POST /api/items
请求（`ItemInput`，均校验后返回 400）：
```json
{
  "name": "blog-sync",
  "sourceUrl": "git@github.com:me/blog.git",
  "targetUrl": null,
  "branches": "*",
  "syncTags": true,
  "intervalSeconds": 300,
  "enabled": true,
  "sourceCredentialId": null,
  "targetCredentialId": null,
  "alertEmails": "ops@example.com"
}
```
`targetUrl` 为空/`null` 表示仅备份模式（把源仓库镜像到本地 DATA_DIR）；地址不能包含空白字符
（本地绝对路径除外），否则返回 400。响应 `201`：`{ "item": ItemDto }`。

### GET /api/items/:id
响应：`{ "item": ItemDto }`；不存在 `404`。

### PUT /api/items/:id
请求同 POST（全量字段）。响应：`{ "item": ItemDto }`。

### POST /api/items/:id/toggle
无请求体，切换启用/停用。响应：`{ "item": ItemDto }`。

### DELETE /api/items/:id
删除同步项、其历史运行记录与本地仓库数据。响应：`{ "ok": true }`。

### POST /api/items/:id/run
立即触发一次同步（进入队列，202）。
响应 `202`：`{ "queued": true, "runId": 12, "message": "已加入执行队列" }`
若该同步项正在运行或已在队列中：`409 { "error": "already_running", "message": "该同步项正在运行中" }`。

### GET /api/items/:id/runs?limit=50&offset=0
响应：`{ "total": 12, "limit": 50, "offset": 0, "runs": RunDto[] }`（不含 `log` 字段）

### POST /api/items/test-connection
测试源/目标地址连通性（不需要先保存同步项；使用临时目录，不影响已有数据）。
请求：
```json
{ "sourceUrl": "...", "sourceCredentialId": 2, "targetUrl": "...", "targetCredentialId": 3 }
```
响应：
```json
{
  "source": { "ok": true, "message": "连接成功，发现 3 个分支", "branches": ["main", "dev"] },
  "target": { "ok": false, "message": "认证失败：Permission denied (publickey)" }
}
```

---

## 运行记录 Runs

`RunDto` 见 `src/shared/types.ts`。示例：

```json
{
  "id": 12,
  "itemId": 1,
  "itemName": "blog-sync",
  "trigger": "schedule",
  "status": "success",
  "startedAt": "2026-11-30T06:30:00.000Z",
  "finishedAt": "2026-11-30T06:30:04.000Z",
  "durationMs": 4000,
  "summary": "已推送 2 个分支（main、dev）",
  "error": null,
  "detail": {
    "mode": "sync",
    "sourceChanged": true,
    "branches": [
      { "branch": "main", "action": "fast_forward", "sourceSha": "abc1234", "targetSha": "def5678" }
    ],
    "tags": { "pushed": 0, "total": 0 },
    "conflicts": []
  },
  "alertSent": false
}
```

`status`：`running | success | failed | conflict`。`conflict` 表示部分分支发生合并冲突（其余可正常同步）。
`detail.branches[].action`：`created | fast_forward | up_to_date | merged | target_ahead | conflict | skipped`。

### GET /api/runs?itemId=&status=&limit=50&offset=0
响应：`{ "total": 120, "limit": 50, "offset": 0, "runs": RunDto[] }`（默认按开始时间倒序，不含 `log`）

### GET /api/runs/:id
响应：`{ "run": RunDto }`，包含 `log` 字段（完整 git 输出文本，最多约 200KB）。

---

## 凭据 Credentials

凭据用于私有仓库认证。`type` 两种：
- `ssh_key`：`secret` 为 SSH 私钥内容；`passphrase` 可选。
- `https_token`：`secret` 为 access token 或密码，`username` 为用户名（如 `oauth2` / GitHub 用户名）。

`CredentialDto` 示例（永不返回 secret 明文；SSH 凭据会返回可公开的公钥与指纹，便于复制到远端）：
```json
{ "id": 2, "name": "github-key", "type": "ssh_key", "username": null, "hasSecret": true,
  "publicKey": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA... git-sync", "fingerprint": "SHA256:goyt...",
  "createdAt": "...", "updatedAt": "..." }
```
HTTPS 凭据的 `publicKey` / `fingerprint` 为 `null`。

### GET /api/credentials
响应：`{ "credentials": CredentialDto[] }`

### POST /api/credentials
上传已有私钥或 HTTPS 用户名+密码/令牌。

请求（SSH 私钥）：
```json
{ "name": "github-key", "type": "ssh_key", "username": null,
  "secret": "-----BEGIN OPENSSH PRIVATE KEY-----...", "passphrase": null }
```
请求（HTTPS）：
```json
{ "name": "gitlab-token", "type": "https_token", "username": "oauth2", "secret": "glpat-xxxx" }
```
响应 `201`：
```json
{ "credential": CredentialDto, "publicKeyWarning": null }
```
服务端会尝试从私钥推导公钥与指纹（用于界面展示/复制）；若私钥格式或口令无法解析，
仍会保存凭据，但 `publicKey` 为 `null` 并在 `publicKeyWarning` 中给出原因（界面应提示用户）。

### POST /api/credentials/generate-ssh-key
在服务端生成一对新的 SSH 密钥（ed25519 / rsa），私钥加密保存为新凭据，返回公钥供用户添加到
GitHub/GitLab/Gitee 等远端（Deploy Key，需开启写权限）。这是推荐的新手流程。

请求：
```json
{ "name": "gitlab-deploy-key", "keyType": "ed25519", "bits": 4096,
  "passphrase": null, "comment": "git-sync@server" }
```
- `keyType`：`ed25519`（默认）或 `rsa`；`bits` 仅对 rsa 生效，默认 4096。
- `passphrase`：可选，私钥口令；`comment`：公钥末尾备注。

响应 `201`：
```json
{
  "credential": CredentialDto,
  "publicKey": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA... git-sync@server",
  "fingerprint": "SHA256:goyt421XMIErxvzy7+m8YvNmctuP2zQNbvOMvi0htQU",
  "keyType": "ed25519"
}
```

### PUT /api/credentials/:id
请求字段均可选：`{ name?, type?, username?, secret?, passphrase? }`；不传 `secret` 表示保留原值
（若同时不传 `passphrase`，保留原口令）。仅传 `passphrase` 时用已保存私钥重新加密更新口令。
重新上传 SSH 私钥时服务端会重新推导公钥/指纹，推导失败会清空 publicKey 并返回 warning。
响应：`{ "credential": CredentialDto, "publicKeyWarning": null }`

> 私有仓库的拉取/推送都会使用同步项绑定的凭据：SSH 地址走 SSH 密钥，HTTPS 地址走用户名 + Token/密码。
> 同步项表单里可以内联新建凭据，创建后自动选中。

### DELETE /api/credentials/:id
删除凭据，引用它的同步项会自动解除引用（`sourceCredentialId` 置为 null）。响应 `{ "ok": true, "unlinkedItems": 1 }`。

---

## 设置 Settings

### GET /api/settings
响应 `SettingsDto`：
```json
{
  "smtp": { "host": "smtp.example.com", "port": 465, "secure": true, "user": "alert@example.com", "from": "git-sync <alert@example.com>", "hasPassword": true },
  "defaultAlertEmails": "ops@example.com",
  "alertCooldownMinutes": 30,
  "recoveryEmailEnabled": true,
  "maxConcurrentRuns": 2,
  "runRetentionDays": 30,
  "gitTimeoutSeconds": 600,
  "dataDir": "/data",
  "version": "0.1.0",
  "uptimeSeconds": 3600,
  "schedulerRunning": true,
  "queueSize": 0,
  "runningCount": 1
}
```
运行时字段（`dataDir/version/uptimeSeconds/schedulerRunning/queueSize/runningCount`）只读。

### PUT /api/settings
请求（全部可选，只更新传入字段）：
```json
{
  "smtp": { "host": "smtp.example.com", "port": 465, "secure": true, "user": "alert@example.com", "from": "git-sync <alert@example.com>", "password": "smtp-pass", "clearPassword": false },
  "defaultAlertEmails": "ops@example.com",
  "alertCooldownMinutes": 30,
  "recoveryEmailEnabled": true,
  "maxConcurrentRuns": 2,
  "runRetentionDays": 30,
  "gitTimeoutSeconds": 600
}
```
`password` 不传表示保留原 SMTP 密码；`clearPassword: true` 表示清除。响应：更新后的 `SettingsDto`。

### POST /api/settings/test-email
请求：`{ "to": "ops@example.com" }`（可选，缺省使用 `defaultAlertEmails` 的第一个地址）
响应 `200`：`{ "ok": true, "message": "测试邮件已发送至 ..." }`
SMTP 未配置：`400 { "error": "smtp_not_configured", "message": "请先配置 SMTP 服务器" }`
发送失败：`502 { "error": "smtp_send_failed", "message": "..." }`

---

## Gitea 全盘备份

该功能与「同步项」完全独立：同一个仓库可以同时被同步项和 Gitea 备份各自处理，互不影响。
所有接口都要求登录；实例配置中的 `tokenCredentialId` 必须指向 `type=https_token` 的凭据。

### GET /api/gitea/instances
返回所有实例（含仓库计数、回收站、下次运行时间等统计）。

```json
{ "instances": [{ "id": 1, "name": "生产 Gitea", "baseUrl": "https://git.example.com", "enabled": true,
  "dailyAt": "03:00", "retentionDays": 7, "repoCount": 147, "activeCount": 146,
  "trashedCount": 1, "pendingPurgeCount": 1, "lastStatus": "success", "nextRunAt": "..." }] }
```

### POST /api/gitea/instances
请求（除前三项外均可省略，使用默认值）：

```json
{ "name": "生产 Gitea", "baseUrl": "https://git.example.com", "tokenCredentialId": 1,
  "enabled": true, "dailyAt": "03:00", "retentionDays": 7, "concurrency": 2,
  "includeArchived": true, "includeForks": true, "includeWikis": false, "fetchLfs": false,
  "excludePattern": "^scratch/", "timeoutSeconds": 3600,
  "guardPercent": 20, "guardMin": 5, "confirmScans": 2, "alertEmails": null }
```

响应 `201`：`{ "instance": GiteaInstanceDto }`。

- `dailyAt`：`HH:MM`，按服务器时区解释。
- `retentionDays`：0–3650，0 表示永不自动清理回收站。
- `guardPercent` / `guardMin` / `confirmScans`：删除安全阀（见设计文档 §7）。
- `excludePattern`：匹配 `owner/repo` 的正则，非法正则返回 400。

### GET /api/gitea/instances/:id
单个实例详情（`GiteaInstanceDto`）。

### PUT /api/gitea/instances/:id
与 POST 相同的完整请求体；运行中的实例返回 `409`。修改 `retentionDays` 会重算回收站到期时间。

### DELETE /api/gitea/instances/:id?purgeData=true
- 默认（`purgeData` 缺省/false）：删除配置，数据目录移动到 `DATA_DIR/gitea/_orphaned/`，返回
  `{ "ok": true, "orphanedTo": "/data/gitea/_orphaned/1-..." }`。
- `purgeData=true`：同时彻底删除本地镜像与回收站。
- 运行中返回 `409`。

### POST /api/gitea/instances/:id/toggle
启用/停用定时备份，返回 `{ "instance": ... }`。

### POST /api/gitea/instances/:id/test
只读探测：`/version`、`/user`、仓库总数、总大小，并对第一个仓库执行一次 `git ls-remote --heads`。
不会克隆、创建或删除任何远端仓库。

```json
{ "ok": true, "message": "连接成功：147 个仓库（管理员）", "version": "1.22.0",
  "user": "admin", "isAdmin": true, "repoCount": 147, "totalSizeKb": 7171975,
  "gitProbe": "Git 访问成功（owner/repo：3 个分支）" }
```

### POST /api/gitea/instances/:id/run
请求体可选：`{ "forceDeletion": false }`。`forceDeletion=true` 仅用于人工确认安全阀后执行删除。
响应 `202 { "queued": true, "runId": 1, "message": "已加入备份队列" }`；运行中返回 `409`。

### POST /api/gitea/instances/:id/deletion-hold
请求：`{ "action": "confirm" | "dismiss" }`。
- `confirm`：入队一次 `forceDeletion` 运行，把已确认 404 的仓库移入回收站，返回 `202`。
- `dismiss`：解除暂停、清零缺失计数，返回 `200`。

### GET /api/gitea/instances/:id/repos?state=&q=&limit=50&offset=0
分页返回仓库列表（`GiteaRepoDto`）。`state` 可选 `active|trashed|purged`，`q` 搜索 `full_name`。

### GET /api/gitea/instances/:id/repos/:repoId
单仓库详情，额外返回 `refs`（`refname → sha`）快照。

### GET /api/gitea/instances/:id/trash
回收站列表（等价于 `state=trashed`），包含 `deletedAt` / `purgeAfter`。

### POST /api/gitea/instances/:id/repos/:repoId/restore
从回收站恢复；目标目录已存在或实例运行中返回 `409`。

### DELETE /api/gitea/instances/:id/repos/:repoId
立即彻底删除回收站中的仓库；仅 `state=trashed` 可用。

### GET /api/gitea/instances/:id/runs?limit=20&offset=0
运行记录分页，返回 `GiteaRunDto`（含 `stats` / `detail` / `logPath`）。

### GET /api/gitea/runs/:id
单次运行详情；`detail.changes` 为变更/错误明细（有上限）。

### GET /api/gitea/runs/:id/log
下载完整运行日志（`text/plain`，`Content-Disposition: attachment`）。

### GET /api/gitea/instances/:id/events?limit=50
最近事件流水（新增/重命名/缺失/回收站/清理/错误）。

### 运行状态与安全阀
- 运行状态：`running | success | partial | failed | blocked`。
- `blocked` 表示本轮检测到批量仓库消失，已暂停自动清理；UI 显示横幅，需人工 `confirm` 或 `dismiss`。
- 非管理员 Token：只备份可见仓库，**不会**执行自动删除，状态里会带 `isAdmin=false` 提示。

---

## 邮件告警行为（后端内部，供 UI 文案参考）

- 触发条件：拉取/克隆失败、推送失败、合并冲突。
- 收件人：同步项 `alertEmails`，为空则使用设置中的 `defaultAlertEmails`。
- 冷却：同一同步项在 `alertCooldownMinutes` 内不重复发送同类告警。
- 恢复通知：若之前发送过失败告警，恢复成功后（`recoveryEmailEnabled=true`）发送一封恢复邮件。
