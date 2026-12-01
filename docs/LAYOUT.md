# 目录与数据布局

本文说明项目的源码结构、构建产物，以及运行时 `DATA_DIR` 中每个文件/目录的用途，
方便部署、备份、迁移与排障。

## 1. 源码目录

```
git_sync/
├── package.json              # 依赖与脚本（dev/build/start/test/typecheck/e2e/test:real/demo:seed）
├── pnpm-lock.yaml            # 依赖锁（Docker 构建使用 frozen lockfile）
├── pnpm-workspace.yaml       # pnpm 构建脚本白名单（esbuild）
├── tsconfig.json             # 服务端类型检查配置
├── tsconfig.web.json         # 前端类型检查配置
├── tsup.config.ts            # 服务端打包（输出 dist/server/index.js）
├── vite.config.ts            # 前端构建（root=src/web，输出 dist/web）
├── vitest.config.ts          # 单元/接口测试配置
├── docker-compose.yml        # 一键部署（命名卷 git-sync-data → /data）
├── .env.example              # 环境变量示例
│
├── docker/
│   └── Dockerfile            # 多阶段构建：build（编译）→ runtime（git/openssh + 生产依赖）
│
├── src/
│   ├── shared/
│   │   └── types.ts          # 前后端共享 DTO、Zod 校验、默认值
│   ├── server/
│   │   ├── index.ts          # 启动入口：初始化目录/DB/密钥、装配服务、优雅退出
│   │   ├── app.ts            # Fastify 实例：安全头、错误处理、路由、静态托管 + SPA fallback
│   │   ├── config.ts         # 环境变量 → AppConfig
│   │   ├── util.ts
│   │   ├── db/               # SQLite：schema/迁移、各实体 Store（items/runs/credentials/sessions/settings）
│   │   ├── security/         # AES-256-GCM SecretBox、scrypt 口令、凭据编解码、SSH 密钥生成/推导
│   │   ├── git/              # 同步引擎：exec（子进程/超时/脱敏）、auth（SSH/HTTPS 材料化）、engine、util
│   │   ├── routes/           # HTTP 路由：auth/items/runs/credentials/settings/health
│   │   ├── plugins/auth.ts   # 会话认证、CSRF Origin 校验、登录限流
│   │   └── services/         # syncService（执行队列+告警）、scheduler（定时/清理）、mailer（SMTP）
│   └── web/                  # React 管理界面（Vite root）
│       ├── index.html
│       ├── main.tsx / App.tsx / auth.tsx / hooks.tsx / utils.ts
│       ├── lib/api.ts        # 类型化 API 客户端
│       ├── pages/            # Dashboard/ItemForm/ItemDetail/Runs/Credentials/Settings/Login/Setup
│       ├── components/       # Layout/Table/Modal/Toast/表单组件等
│       └── styles.css        # 设计系统（纯 CSS，无 UI 框架）
│
├── test/
│   ├── db/                   # 存储层 + v1→v2 迁移测试
│   ├── security/             # 加密/口令/凭据测试
│   ├── git/                  # git 引擎对抗测试（含本地 Basic-Auth smart HTTP）
│   ├── api/                  # Fastify inject 接口/安全/队列测试
│   ├── e2e/                  # 真实进程端到端（真实 git 仓库 + 本地 SMTP）
│   ├── real/gitea/           # 真实环境：Docker 两个独立 Gitea 双实例测试套件
│   └── ui-demo/seed.ts       # 界面演示数据
│
├── docs/
│   ├── DESIGN.md             # 架构、同步算法、数据模型、安全设计
│   ├── API.md                # HTTP API 契约
│   ├── VERIFICATION.md       # 多轮核验报告（问题/修复/测试矩阵）
│   ├── LAYOUT.md             # 本文：目录与数据布局
│   └── screenshots/          # 界面截图
│
├── dist/                     # 构建产物（不入库）
│   ├── server/index.js       # 打包后的服务端（外部依赖从 node_modules 加载）
│   └── web/                  # 前端静态资源（index.html + assets/*）
│
└── data/                     # 本地开发默认数据目录（不入库，可用 DATA_DIR 覆盖）
```

## 2. 构建产物

| 路径 | 说明 |
| --- | --- |
| `dist/server/index.js` | `tsup` 打包后的服务端入口，`node dist/server/index.js` 启动 |
| `dist/web/` | `vite build` 产物；生产模式下由 Fastify 静态托管，并对非 `/api` 的 HTML 请求做 SPA fallback |
| `node_modules/` | 依赖（Docker runtime 镜像中只安装 production 依赖） |

开发模式不依赖 `dist/`：`pnpm dev` 用 `tsx watch` 跑后端、Vite 跑前端（`/api/` 代理到 8080）。

## 3. 运行时数据目录 `DATA_DIR`

默认 `./data`；Docker 中固定为 `/data`（命名卷 `git-sync-data`）。实际运行后的结构：

```
$DATA_DIR/
├── app.db                     # SQLite 主数据库（WAL 模式）
├── app.db-wal                 # WAL 日志（运行中可能较大，属正常）
├── app.db-shm                 # 共享内存索引（SQLite 自动管理）
├── secret.key                 # 自动生成的凭据加密主密钥（0600，44 字节 base64）
│                              #   若设置了 GIT_SYNC_SECRET 则不会生成此文件
│
├── repos/                     # 所有同步项的 git 仓库，按同步项 id 分目录
│   ├── known_hosts            # SSH 主机指纹（accept-new，所有同步项共享）
│   ├── 1/                     # 同步项 #1
│   │   └── work/              # sync 模式（配置了目标地址）的工作仓库
│   │       └── .git/          #   含 source/target 两个 remote、remote-tracking refs、
│   │                          #   merge 提交对象；工作区通常为空（引擎用 refs/plumbing 操作）
│   └── 2/                     # 同步项 #2
│       └── mirror.git/        # backup 模式（目标留空）的裸镜像仓库
│                              #   可直接 git clone 恢复，或 --git-dir 查看
│
└── tmp/                       # 连接测试的临时目录（按需创建）
    ├── test-<timestamp>-<rand>/  # 每次「测试连接」的临时工作目录，调用结束即删除
    └── known_hosts            # 连接测试产生的 SSH 指纹
```

说明：

- **一个同步项一个目录**，名为数据库中的 `items.id`。删除同步项时，其 `repos/<id>` 目录与历史运行记录会一起删除。
- **sync 模式**（配置了目标地址）：`repos/<id>/work/.git`，remote 名为 `source` / `target`；每个分支的结果由
  `refs/remotes/source/*`、`refs/remotes/target/*` 参与快进/合并判断。该仓库不用于日常 `git status` 查看，
  但可以进入其中执行 `git log`、`git remote -v` 排障。
- **backup 模式**（目标留空）：`repos/<id>/mirror.git` 是 `git clone --mirror` 的裸仓库，
  所有分支/标签与源一致（每次 `remote update --prune`）。恢复方式：
  ```bash
  git clone /path/to/data/repos/<id>/mirror.git restored-repo
  # 或：git --git-dir /path/to/data/repos/<id>/mirror.git log --oneline --all
  ```
- **SSH 指纹**：首次连接采用 `StrictHostKeyChecking=accept-new` 记录到 `repos/known_hosts`，之后指纹变化会拒绝连接
  （防止中间人）。可删除该文件让下次重新信任，或手工维护。
- **临时目录**：`tmp/` 仅用于「测试连接」，结束后清理；`tmp/known_hosts` 可能保留。
- 旧版本曾创建 `ssh/`、`keys/` 空目录，现已移除；若从旧数据目录迁移请忽略或删除这两个空目录。

### 3.1 Gitea 全盘备份目录

`Gitea 备份` 功能与同步项完全独立，数据放在 `DATA_DIR/gitea/`：

```
$DATA_DIR/gitea/
├── <instanceId>/
│   ├── repos/
│   │   └── <repoId>/                 # Gitea repository.id，重命名/转移不变
│   │       ├── mirror.git/           # 裸镜像（所有分支/标签；可直接 git clone）
│   │       ├── wiki.git/             # 可选：Wiki 也是独立 git 仓库
│   │       └── meta.json             # 该仓库的 name/full_name/HEAD 快照
│   ├── trash/
│   │   └── <repoId>-<UTC时间戳>/     # 云端删除的仓库，保留期内可恢复
│   ├── logs/
│   │   └── <runId>.log               # 每次运行的完整日志（DB 内只存截断版本）
│   ├── by-name/
│   │   └── <owner>/<repo>.git -> ../../repos/<repoId>/mirror.git
│   ├── manifest.json                 # id ↔ full_name ↔ 路径 ↔ HEAD 清单
│   └── known_hosts                   # 仅 SSH 场景
└── _orphaned/
    └── <instanceId>-<UTC时间戳>/     # 删除实例配置但保留数据时的归档
```

- 恢复单个仓库：`git clone $DATA_DIR/gitea/<instanceId>/repos/<repoId>/mirror.git restored`。
- 即使 `app.db` 丢失，也可以按 `manifest.json` / `meta.json` 逐个克隆；`by-name` 只是方便人查找的
  符号链接，不是权威数据。
- 回收站条目到期后由每日维护任务删除；`retention_days=0` 表示永不自动清理。
- 删除实例时默认把整个实例目录移动到 `_orphaned/`，勾选「彻底删除」才会 `rm -rf`。

## 4. 容器内路径与持久化

| 容器内路径 | 内容 | 是否持久化 |
| --- | --- | --- |
| `/app/dist` | 编译后的服务端与前端静态资源 | 镜像内，随镜像升级 |
| `/app/node_modules` | 生产依赖 | 镜像内 |
| `/data` | 上述全部运行时数据（数据库、仓库、密钥） | **命名卷 `git-sync-data`** |
| `/tmp` | 「测试连接」临时目录可能落在 `/data/tmp`，不依赖 `/tmp` | 否 |

`docker-compose.yml` 中：

```yaml
volumes:
  - git-sync-data:/data
```

- 升级镜像不会影响 `/data`；`docker compose down` 不会删卷，只有 `down -v` 才删除。
- 若改用绑定挂载（如 `./data:/data`），注意容器以 **uid 1000（node）** 运行，
  需要 `chown -R 1000:1000 ./data` 或让目录对 uid 1000 可写。
- 容器内只暴露 `8080`，宿主端口由 `PORT` 环境变量决定映射（默认 `8080:8080`）。

## 5. 备份、恢复与迁移

**需要备份的内容**：整个 `DATA_DIR`（或 Docker 卷 `git-sync-data`）。

推荐步骤（保证 SQLite WAL 一致）：

```bash
# Docker 部署
docker compose stop
docker run --rm -v git-sync-data:/data -v "$PWD:/backup" alpine \
  tar czf /backup/git-sync-data.tar.gz -C /data .
docker compose start
```

裸机部署则先停服务，再 `tar czf` 整个数据目录；或使用 `sqlite3 app.db ".backup backup.db"` 在线备份数据库。

**迁移到新机器**：

1. 停止服务，备份并拷贝 `DATA_DIR`；
2. 拷贝 `GIT_SYNC_SECRET`（若使用）或 `DATA_DIR/secret.key`——**缺少它会无法解密已保存的凭据**；
3. 新机器部署同一版本（或升级后的版本，会自动迁移数据库 schema）；
4. 首次启动会校验并迁移 `app.db`，然后按原同步项继续运行（错过的调度会立即补跑一次）。

## 6. 数据生命周期与磁盘占用

- **运行记录**：默认保留 `runRetentionDays`（30 天），调度器每天清理；单条日志上限约 200KB。
- **本地仓库**：sync 模式保留完整 git 历史（带合并提交）；backup 模式保留镜像，体积约等于源仓库。
  同步项删除后目录立即删除，不会自动回收其他历史数据。
- **Gitea 全盘备份**：`DATA_DIR/gitea` 体积约等于实例所有仓库 git 体积之和；回收站保留期内
  被删仓库会额外占用，建议预留 1.5–2 倍空间。运行记录默认同样保留 30 天，日志文件按运行清理。
- **SQLite**：WAL 会随运行增长，正常 checkpoint 后回落；长期运行可定期备份并观察 `app.db` 大小。
- **估算**：磁盘 ≈ 所有同步项源仓库大小之和（backup 模式）或源仓库 + 必要合并对象（sync 模式），
  再加上数据库（同步项数量 × 运行记录，注意 30 天保留策略）。

## 7. 权限与安全

- `secret.key` 权限 `0600`；数据库文件为普通 `0644`，目录由运行用户持有。
- 凭据（SSH 私钥 / HTTPS token / SMTP 密码）只以 AES-256-GCM 密文存于 `app.db`，不会写到仓库目录。
- SSH 私钥在每次运行时临时写入系统临时目录（`0600`），运行结束立即删除；`known_hosts` 持久化在数据目录。
- Docker 镜像内安装 `git` + `openssh-client`（SSH 密钥生成/校验依赖 `ssh-keygen`）；如启用 LFS 备份，
  还需安装 `git-lfs`（镜像已包含）。
