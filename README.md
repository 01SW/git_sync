<p align="center">
  <img src="src/web/public/icon-192.png" width="88" height="88" alt="Git Sync 图标">
</p>

# Git Sync · Git 仓库同步中心

自托管的 Git 远程仓库同步服务：在 Web 界面添加同步项，按固定间隔检查源仓库是否有新提交，
有则拉取并推送到目标仓库；目标仓库留空时把源仓库完整镜像备份到本地；拉取失败、推送失败、
合并冲突时通过邮件告警。

## 功能特性

- **Web 管理界面**：同步项增删改查、运行记录与完整 git 日志、凭据管理、SMTP 与系统设置；
  列表支持搜索 / 筛选 / 分组，浅色与深色主题跟随系统并可一键切换。
- **定时轮询**：每个同步项独立间隔（最小 10 秒），服务启动后自动补跑过期任务。
- **同步模式**：源 → 目标。目标没有的分支自动创建；目标落后则快进推送；目标与源分叉时自动
  生成合并提交再推送；合并冲突时安全中止（不改动双方仓库）并告警。
- **备份模式**：不填目标地址即把源仓库完整镜像（所有分支、标签）到本地数据目录，可随时克隆恢复。
- **Gitea 全盘备份（独立功能）**：每天定时枚举 Gitea 实例的全部仓库，按 repo id 识别新增 / 重命名 / 转移，
  用 refs 快照判断变化并增量镜像；云端删除的仓库先移入回收站，保留 N 天（默认 7）后才彻底删除。
  带管理员校验、连续确认、批量消失安全阀；与「同步项」完全独立，同一个仓库可以被两边各自备份。
- **所有分支与标签**：默认同步源仓库的全部分支（新增分支也会在下一轮自动同步），也可用
  `main,dev,release/*` 精确指定；源标签同步到目标。
- **凭据管理**：SSH 私钥（粘贴或**在 Web 内直接生成** ed25519/RSA 密钥对，复制公钥到远端 Deploy Keys）
  或 HTTPS 用户名 + Token/密码；私钥加密存储、界面不回显；同步项表单里可直接新建并选中凭据。
- **邮件告警**：拉取/推送失败、合并冲突自动发信；带冷却（默认 30 分钟）与「已恢复」通知。
- **单管理员登录**：首次访问设置密码；会话 Cookie + CSRF 防护 + 登录限流。
- **容器化部署**：Docker Compose 一条命令启动，数据单一卷持久化；也支持本地开发模式。

> 架构、同步算法与数据模型详见 [docs/DESIGN.md](docs/DESIGN.md)；HTTP API 契约见 [docs/API.md](docs/API.md)；
> 多轮核验与真实 Gitea 双实例测试结果见 [docs/VERIFICATION.md](docs/VERIFICATION.md)；
> 源码/数据目录布局、备份与容器路径见 [docs/LAYOUT.md](docs/LAYOUT.md)。

## 界面预览

| 仪表盘（统计卡可点击联动筛选、近 7 天趋势与失败原因） | 运行记录与冲突详情（时间范围可筛选） |
| --- | --- |
| ![仪表盘](docs/screenshots/dashboard.png) | ![运行记录](docs/screenshots/runs-log.png) |

| 同步项配置（所有分支 / 标签同步） | 同步项详情（地址 / 配置 / 状态分区） |
| --- | --- |
| ![同步项配置](docs/screenshots/item-form.png) | ![同步项详情](docs/screenshots/item-detail.png) |

| Gitea 备份实例（搜索 / 筛选 / 分组） | 仓库列表（按备份状态与仓库类型筛选） |
| --- | --- |
| ![Gitea 备份](docs/screenshots/gitea-list.png) | ![仓库列表](docs/screenshots/gitea-detail.png) |

| 凭据管理（SSH 公钥 / 指纹） | 新建凭据（生成 / 粘贴私钥 / HTTPS） |
| --- | --- |
| ![凭据管理](docs/screenshots/credentials.png) | ![新建凭据](docs/screenshots/credential-modal.png) |

| 邮件与系统设置（保存栏吸底） | 生成 SSH 密钥 |
| --- | --- |
| ![设置](docs/screenshots/settings.png) | ![生成 SSH 密钥](docs/screenshots/credentials-generate.png) |

深色模式（默认跟随系统，也可在顶栏一键切换）：

| 仪表盘 | 同步项详情 |
| --- | --- |
| ![仪表盘·深色](docs/screenshots/dashboard-dark.png) | ![同步项详情·深色](docs/screenshots/item-detail-dark.png) |

登录页：![登录](docs/screenshots/login.png)

## 快速开始（Docker Compose）

前置要求：Docker ≥ 24 与 Docker Compose 插件；构建时会从 npm registry 安装依赖（需要网络），
运行时只依赖镜像内的 `git` / `openssh-client`。

```bash
cp .env.example .env          # 可选：设置 ADMIN_PASSWORD / PORT / TZ 等
vim .env
docker compose up -d --build  # 构建镜像并后台启动
docker compose ps             # 查看状态（healthy 即就绪）
docker compose logs -f        # 跟踪日志
```

打开 `http://<服务器地址>:<PORT>`（默认 8080），首次访问会要求设置管理员密码
（或通过 `.env` 的 `ADMIN_PASSWORD` 预置）。数据（SQLite、克隆的仓库、加密凭据、密钥）
都保存在命名卷 `git-sync-data` 中，重建容器不会丢失。

常用操作：

```bash
docker compose down                 # 停止并删除容器（保留数据卷）
docker compose up -d                # 再次启动
docker compose restart              # 重启
docker compose pull && docker compose up -d --build   # 升级（重新构建镜像）
docker compose down -v              # ⚠️ 删除容器同时删除数据卷（数据不可恢复）
```

> 宿主 8080 被占用时，在 `.env` 里改 `PORT=8090` 即可（容器内始终监听 8080，仅映射宿主端口变化）。

### 从 Docker Hub 部署（NAS / 免构建）

镜像已发布到 Docker Hub：**[`ws01/git-sync:latest`](https://hub.docker.com/r/ws01/git-sync)**（仅 `linux/amd64`，
约 786 MB）。仓库提供 `docker-compose.hub.yml`，在 NAS 上直接拉取运行，不需要 Node/pnpm 或源码编译：

```bash
# 把 docker-compose.hub.yml 和 .env.example 拷到 NAS 的同一目录
cp .env.example .env                        # 可选：设置 PORT / TZ / ADMIN_PASSWORD
docker compose -f docker-compose.hub.yml up -d
docker compose -f docker-compose.hub.yml ps  # 状态显示 healthy 即就绪
```

浏览器打开 `http://<NAS-IP>:8080`，首次访问按提示设置管理员密码。

NAS 部署常见问题：

- **端口冲突**：群晖等设备的 8080 常被占用，在 `.env` 里设 `PORT=8090` 后重新 `up -d`。
- **数据持久化**：默认用命名卷 `git-sync-data`，无需处理权限。若改成绑定挂载
  （`- ./data:/data`），宿主目录必须属于 uid `1000`（容器内 `node` 用户），否则写入失败：
  `sudo chown -R 1000:1000 ./data`。
- **更新镜像**：`docker compose -f docker-compose.hub.yml pull && docker compose -f docker-compose.hub.yml up -d`。
- **HTTPS 反代**：用 Nginx/Caddy 终止 TLS 时设置 `COOKIE_SECURE=true`、`TRUST_PROXY=true`。
- **仅 amd64**：ARM 架构 NAS 无法直接运行该镜像，需自行构建 arm64 版本（见下文“发布镜像”）。

不想用 Compose 也可以直接 `docker run`，见下一节；完整部署说明（备份、反向代理、NAS 专项、排障）
见 **[docs/DEPLOY.md](docs/DEPLOY.md)**。

#### 发布镜像（维护者）

```bash
docker login                                   # 用户名 ws01
docker build -f docker/Dockerfile -t ws01/git-sync:latest .
docker push ws01/git-sync:latest
```

如需固定版本便于回滚，可额外打版本标签（`-t ws01/git-sync:0.1.0`）并一并推送。

### 使用 docker run 部署（不使用 Compose）

从 Docker Hub 直接拉取运行，一条命令即可（命名卷会自动创建，无需手动 `docker volume create`）：

```bash
docker run -d \
  --name git-sync \
  --restart unless-stopped \
  -p 8080:8080 \
  -e TZ=Asia/Shanghai \
  -v git-sync-data:/data \
  ws01/git-sync:latest

curl -fsS http://127.0.0.1:8080/api/health   # 健康检查，返回 {"ok":true,...}
docker logs -f git-sync                       # 日志
```

预置管理员密码（不设则首次访问在网页里设置）：

```bash
docker run -d --name git-sync --restart unless-stopped \
  -p 8080:8080 \
  -e TZ=Asia/Shanghai \
  -e ADMIN_PASSWORD='换成你的强密码' \
  -v git-sync-data:/data \
  ws01/git-sync:latest
```

> ⚠️ 变量多时可用 `--env-file`，但**不要直接传 `.env.example`**：其中的 `DATA_DIR=./data` 会让容器
> 启动失败（`EACCES ... mkdir '/app/data'`）。自定义 env 文件里要写 `DATA_DIR=/data`，详见
> [docs/DEPLOY.md](docs/DEPLOY.md#用-env-file-传入变量)。

绑定挂载到 NAS 共享目录时，宿主目录属主必须是 uid `1000`（容器内 `node` 用户）：

```bash
mkdir -p /volume1/docker/git-sync/data
sudo chown -R 1000:1000 /volume1/docker/git-sync/data
docker run -d --name git-sync --restart unless-stopped -p 8080:8080 \
  -e TZ=Asia/Shanghai \
  -v /volume1/docker/git-sync/data:/data \
  ws01/git-sync:latest
```

升级（数据卷保留，不受影响）：

```bash
docker pull ws01/git-sync:latest
docker stop git-sync && docker rm git-sync
# 再执行上面的 docker run 命令
```

从源码构建后运行：

```bash
docker build -f docker/Dockerfile -t ws01/git-sync:latest .
docker run -d --name git-sync --restart unless-stopped \
  -p 8080:8080 -e TZ=Asia/Shanghai -v git-sync-data:/data \
  ws01/git-sync:latest
```

> 完整的部署方式、数据备份、反向代理、NAS 专项与故障排查见 **[docs/DEPLOY.md](docs/DEPLOY.md)**。

## 本地开发

需要 Node.js ≥ 22.5（推荐 24）、pnpm、系统 `git`。

```bash
pnpm install
cp .env.example .env          # 修改 DATA_DIR 等（可选）
pnpm dev                      # 后端 :8080 + Vite 前端 :5173，访问 http://127.0.0.1:5173
```

生产模式本地运行：

```bash
pnpm build                    # 编译后端 dist/server + 前端 dist/web
ADMIN_PASSWORD=your-password DATA_DIR=./data pnpm start   # 访问 http://127.0.0.1:8080
```

## 配置项（环境变量）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `8080` | 监听端口（容器内固定 8080） |
| `DATA_DIR` | `./data` | 数据目录：SQLite、仓库克隆、SSH key 临时文件、密钥 |
| `ADMIN_PASSWORD` | 空 | 预置管理员密码（每次启动覆盖）；为空则首次访问时在 Web 设置 |
| `GIT_SYNC_SECRET` | 空 | 凭据加密主密钥（建议 32+ 字符）；为空自动生成 `DATA_DIR/secret.key` |
| `SESSION_TTL_HOURS` | `168` | 登录会话有效期（小时） |
| `COOKIE_SECURE` | `false` | 反向代理 HTTPS 后设为 `true` |
| `TRUST_PROXY` | `false` | 位于可信反代后设为 `true`（正确取客户端 IP） |
| `SCHEDULER_TICK_MS` | `5000` | 调度扫描间隔（毫秒） |
| `GIT_SYNC_SSH_EXTRA_OPTIONS` | 空 | 追加到引擎 ssh 命令的额外参数（空格分隔），如 `-F /dev/null` 或 `-o ProxyJump=...` |
| `LOG_LEVEL` | `info` | 日志级别 |
| `TZ` | `Asia/Shanghai` | 时区（邮件、界面时间与 Gitea 每日调度） |

## 使用指南

1. **初始化**：首次打开 Web 设置管理员密码。
2. **（可选）添加凭据**：`凭据管理` → `生成 SSH 密钥` / `添加已有凭据`，也可以在同步项表单里直接点「新建」。
   - **生成 SSH 密钥（推荐）**：选择 ed25519（默认）或 RSA，可选口令 → 生成后页面展示**公钥**与指纹，
     点「复制公钥」，到 GitHub/GitLab/Gitee 仓库的 *Deploy Keys / SSH Keys* 添加上去并勾选写权限；
     私钥由服务端加密保存，不再展示。
   - **粘贴已有私钥**：粘贴 `-----BEGIN OPENSSH PRIVATE KEY-----` 全文（有口令就填口令），
     服务端会校验并推导出公钥/指纹，便于核对。
   - **HTTPS 用户名 + 密码/Token**：如 GitHub 用 `x-access-token` 或任意用户名 + PAT，
     GitLab 用 `oauth2` + `glpat-...`。
3. **添加同步项**：`仪表盘` → `新建同步项`，填写名称、源地址、目标地址、分支、间隔、凭据、告警邮箱；
   保存前可用「测试连接」验证源/目标连通性。分支默认 `全部分支（*）`，即同步所有分支（含以后新建的）；
   也可切换「仅主分支」或自定义 `main,dev,release/*`。
   - 源/目标支持 `git@host:path.git`、`ssh://...`、`https://...`、本地绝对路径或 `file://` 路径；
     相对路径按服务进程工作目录解析（生产部署建议一律使用绝对路径或远程地址）。
   - **目标地址留空 = 仅本地备份**：源仓库所有分支/标签镜像到 `DATA_DIR/repos/<id>/mirror.git`，
     可用 `git clone $DATA_DIR/repos/<id>/mirror.git` 恢复。
4. **查看运行**：仪表盘每 10 秒刷新；点开同步项查看运行记录、分支动作与完整 git 日志。
5. **配置邮件告警**：`设置` → 填写 SMTP（host/port/加密/账号/密码/发件人）、默认告警邮箱、冷却分钟，
   点击「发送测试邮件」验证。同步项自己的告警邮箱优先于全局默认。
6. **（可选）Gitea 全盘备份**：`Gitea 备份` → `新建备份实例`，填写实例地址和 **HTTPS Token 凭据**
   （建议管理员只读 Token），设置每天运行时间、回收站保留天数与并发；保存后可「测试连接」。
   首次「立即备份」会把全部仓库镜像到 `DATA_DIR/gitea/<id>/repos/<repoId>/mirror.git`；
   云端删除的仓库先进入 `trash/`，到期后自动清理，也可在「回收站」页手动恢复/彻底删除。
   > 该功能只备份代码、历史、分支、标签（可选 Wiki/LFS）；Issues/PR/用户/附件等元数据请使用 `gitea dump`。

### 同步行为说明

- 每次运行先 fetch 源；如果源没有新提交，只记录一次「无变更」运行，不推送。
- 目标分支落后 → 快进推送；目标分支领先（例如目标仓库有独占提交）→ 不回退，仅记录。
- 双方分叉 → 生成合并提交（源为第一父、目标为第二父）推送到目标；源仓库不被修改。
- 合并冲突 → `git merge --abort`，不推送、不留下半成品；发送冲突告警邮件；解决冲突后
  （在源侧合并目标，或把目标分支对上）下一轮自动继续。
- 所有推送均为非强制推送，绝不覆盖目标仓库历史。
- **不做破坏性清理**：源端删除分支/标签，或强制推送改写历史后，目标端不会删除对应分支/标签，
  已有分支只做快进或合并（标签同名不同 SHA 会跳过）。镜像备份模式例外：镜像会跟随源端 prune。

### 冲突告警处理建议

1. 打开告警邮件查看冲突分支与文件。
2. 在目标仓库或源仓库人工解决（推荐把目标侧改动合入源仓库，保持「源为准」模型）。
3. 等待下一轮定时同步，或点「立即同步」验证恢复。

## 数据与备份

运行时数据全部在 `DATA_DIR`（Docker 中为 `/data`，命名卷 `git-sync-data`）：

```
$DATA_DIR/
├── app.db                  # SQLite（同步项、Gitea 备份、运行记录、设置、会话）
├── app.db-wal / -shm       # SQLite WAL 文件（运行中正常存在）
├── secret.key              # 自动生成的凭据加密密钥（0600；设置 GIT_SYNC_SECRET 时不再生成）
├── repos/                  # 每个同步项一个目录，目录名为 items.id
│   ├── known_hosts         # SSH 主机指纹（accept-new，共享）
│   ├── <id>/work/          # sync 模式：工作仓库（含 source/target remote 与历史）
│   └── <id>/mirror.git/    # backup 模式：裸镜像仓库（可直接 git clone 恢复）
├── gitea/                  # Gitea 全盘备份（与同步项独立）
│   ├── <instanceId>/
│   │   ├── repos/<repoId>/             # mirror.git + meta.json（可选 wiki.git）
│   │   ├── trash/<repoId>-<ts>/        # 云端已删除，保留期内可恢复
│   │   ├── logs/<runId>.log            # 每次运行的完整日志
│   │   ├── by-name/<owner>/<repo>.git  # 人类可读的符号链接索引
│   │   └── manifest.json               # id ↔ full_name ↔ 路径 清单
│   └── _orphaned/          # 删除实例但保留数据时的归档目录
└── tmp/                    # 「测试连接」/ 探测临时目录（调用结束清理）
```

更完整的逐文件说明、权限、容器内路径映射与磁盘占用估算见 **[docs/LAYOUT.md](docs/LAYOUT.md)**。

- 完整备份建议先 `docker compose stop` 再打包数据卷（保证 SQLite WAL 一致）；也支持
  `sqlite3 app.db ".backup backup.db"` 在线备份数据库。
- 迁移服务器时连同 `GIT_SYNC_SECRET`（或 `secret.key`）一起迁移，否则已存凭据无法解密。
- 删除同步项会同时删除其 `repos/<id>` 目录与历史运行记录；运行记录默认保留 30 天（可配置）。

## 安全建议

- 公网部署务必用 Nginx/Caddy 反向代理并启用 HTTPS，设置 `COOKIE_SECURE=true`、`TRUST_PROXY=true`。
- 所有响应带安全头（CSP、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、
  `Referrer-Policy`、`Permissions-Policy`、COOP）；写请求校验 Origin、登录按 IP 限流。
- 依赖安全：生产依赖 `pnpm audit --prod` 无已知漏洞（提交时校验）；建议定期升级基础镜像与依赖。
- 凭据用 AES-256-GCM 加密存储；接口不会返回密钥/令牌明文。
- SSH 首次连接采用 `accept-new` 记录主机指纹，之后指纹变化会连接失败并告警（防中间人）。
- 建议用专用只读源凭据 + 目标仓库写权限凭据，遵循最小权限。
- 定期升级基础镜像（含 git、openssh）并备份数据卷。

## 开发脚本

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 同时启动后端（tsx watch）与 Vite 前端 |
| `pnpm build` | 构建后端与前端产物到 `dist/` |
| `pnpm start` | 运行生产构建（需先 `pnpm build`） |
| `pnpm typecheck` | 前后端 TypeScript 类型检查 |
| `pnpm test` | 单元测试（存储层、安全、git 引擎、API） |
| `pnpm e2e` | 端到端验证：真实 git 仓库同步/合并/冲突/邮件 + HTTP API（需先 `pnpm build`） |
| `pnpm demo:seed` | 向已启动的服务写入演示数据（真实 git 仓库 + 成功/失败/冲突/备份四类同步项），便于界面走查 |
| `pnpm test:real` | 真实环境测试：Docker 启动两个独立 Gitea 实例 + 本地 SMTP，覆盖 HTTPS Token / SSH 密钥 / 全分支 / 合并 / 冲突 / 备份 / 邮件告警（需 Docker） |
| `pnpm test` 中的 `test/gitea/` | Gitea 全盘备份：API 客户端、对账、镜像、回收站、安全阀与真实 smart-HTTP Git 端到端测试 |

## 目录结构

```
src/shared/        前后端共享类型与 Zod 校验
src/server/        Fastify 后端：routes / services（队列·调度·邮件）/ git（引擎）/ db / security
src/web/           React 管理界面（Vite root，构建到 dist/web）
src/web/public/    站点图标（favicon.svg / favicon.ico / apple-touch-icon.png / icon-192·512.png）、
                   PWA manifest、首屏主题脚本，构建时原样复制到 dist/web
test/              单元/接口/端到端/真实双 Gitea 测试
docs/              设计、API、目录布局、核验报告、界面截图、部署指南
docker/Dockerfile  多阶段构建（编译 → 运行时 git/openssh + 生产依赖）
docker-compose.yml 一键部署（本地构建，命名卷 git-sync-data → /data）
docker-compose.hub.yml 从 Docker Hub 拉取部署（NAS 免构建，镜像 ws01/git-sync:latest）
dist/              构建产物（server/index.js + web/），不入库
data/              本地开发默认数据目录，不入库（可用 DATA_DIR 覆盖）
```

源码、构建产物、运行时数据目录（含每个同步项的 `work/` 与 `mirror.git/`）的完整逐项说明见
**[docs/LAYOUT.md](docs/LAYOUT.md)**。

## 常见问题

- **SSH 认证失败（Permission denied）**：确认私钥为 OpenSSH 格式、凭据绑定的用户名与仓库地址匹配
  （`git@` 一般表示用户 `git`，地址里的用户名优先）；口令私钥必须填口令。
- **用生成的 SSH 密钥仍然 403/无权限**：确认把**公钥**（不是指纹）添加到了对应仓库的 Deploy Key 并
  勾选写权限，且该 Key 未被标记为只读；GitLab 需在 *Settings → Repository → Deploy keys* 中启用写权限。
- **HTTPS 认证失败**：确认使用 Token 而非账号密码（GitHub/GitLab 已禁用密码）；用户名按服务商要求
  （GitHub 可用 `x-access-token` 或任意非空用户名 + PAT）。
- **目标仓库为空**：可以直接使用空仓库，首次同步会创建分支；若目标平台对空仓库有默认分支要求，
  建议先初始化一个提交。
- **空目标仓库首次推送后 clone 提示 HEAD 无效**：部分 Git 服务在空仓库上仍把 HEAD 指向未创建的默认分支；
  首次推送后到目标平台把默认分支设置为已同步的分支（如 `main`）即可，后续同步不受影响。
- **合并冲突一直存在**：工具不会自动解决冲突；按上文人工处理后等待下一轮。
- **收不到告警邮件**：先点「发送测试邮件」；确认 SMTP 端口/加密方式（465 SSL、587 STARTTLS）、
  发件人是否被允许；检查告警邮箱是否为空（空则回落全局默认）。
- **服务重启后任务立即执行**：属于预期行为（错过的调度立即补跑）。
- **Gitea 全盘备份提示「非管理员 Token」**：Token 对应用户不是管理员时只能看到可访问仓库，且不会自动删除；
  如需备份全部私有仓库，请用管理员账号创建一个只读 Token。
- **Gitea 备份占多少磁盘**：约等于实例所有仓库 git 体积之和；回收站保留期内被删仓库会额外占用。
  建议预留 1.5–2 倍空间，并定期把 `DATA_DIR/gitea` 再备份到异地。
- **Docker 启动失败提示端口被占用**：修改 `.env` 的 `PORT`（如 `PORT=8090`）后
  `docker compose up -d`，访问对应新端口即可；容器内部端口固定为 8080。
- **升级后数据是否兼容**：镜像升级只替换代码，`/data` 卷保留；数据库 schema 会在启动时自动迁移，
  升级前建议先备份数据卷。
- **Docker 数据卷权限**：默认使用命名卷 `git-sync-data` 即可；若改成绑定挂载宿主机目录，
  容器内以 uid 1000（node）运行，需要 `chown -R 1000:1000 ./data` 或保持目录可写。
- **首次访问 404 / 页面空白**：确认已执行 `pnpm build`（生产模式需要 `dist/web`）；开发模式请访问
  Vite 的 `http://127.0.0.1:5173` 而不是 8080。
