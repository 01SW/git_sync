# 部署指南

本文覆盖 Git Sync 的三种部署方式：**Docker Compose（从 Docker Hub 拉取）**、**docker run（从 Docker Hub 拉取）**
和**从源码构建**。NAS 用户优先看前两种，仓库里也提供了可直接使用的编排文件。

## 镜像信息

| 项目 | 值 |
| --- | --- |
| 镜像地址 | `ws01/git-sync:latest`（[Docker Hub](https://hub.docker.com/r/ws01/git-sync)） |
| 架构 | `linux/amd64`（**仅 x86_64**，ARM NAS 无法直接运行） |
| 大小 | 约 786 MB（含 git / git-lfs / openssh-client） |
| 可见性 | 公开仓库，拉取无需登录 |
| 运行用户 | `node`，uid/gid = `1000:1000`（非 root） |
| 监听端口 | 容器内固定 `8080` |
| 数据目录 | `/data`（已声明为 `VOLUME`） |
| 健康检查 | 镜像内置，每 30s 请求 `/api/health` |

## 选择哪种方式

| 场景 | 推荐方式 |
| --- | --- |
| 群晖 / 威联通 NAS、家用服务器 | **Docker Compose**，用 `docker-compose.hub.yml` |
| 想用一条命令起容器、或已有编排系统 | **docker run** |
| 改了代码、要自己出镜像 | 从源码构建 |

三种方式的数据目录、环境变量、健康检查完全一致，可以随时互换。

---

## 方式一：Docker Compose（从 Docker Hub 拉取）

仓库根目录的 `docker-compose.hub.yml` 只拉镜像、不构建。把它和 `.env.example` 拷到部署机同一目录：

```bash
mkdir -p /volume1/docker/git-sync && cd /volume1/docker/git-sync
# 把 docker-compose.hub.yml 和 .env.example 放进来后：
cp .env.example .env          # 可选：设置 PORT / TZ / ADMIN_PASSWORD
vim .env

docker compose -f docker-compose.hub.yml up -d
docker compose -f docker-compose.hub.yml ps      # 显示 healthy 即就绪
docker compose -f docker-compose.hub.yml logs -f # 跟踪日志
```

浏览器打开 `http://<部署机IP>:8080`，首次访问按提示设置管理员密码。

想省掉每次输入 `-f`，把文件重命名为 `docker-compose.yml` 即可。

**常用操作**

```bash
docker compose -f docker-compose.hub.yml restart           # 重启
docker compose -f docker-compose.hub.yml down              # 停止并删除容器（保留数据卷）
docker compose -f docker-compose.hub.yml pull && \
  docker compose -f docker-compose.hub.yml up -d           # 升级到最新镜像
docker compose -f docker-compose.hub.yml down -v           # ⚠️ 连数据卷一起删除，不可恢复
```

---

## 方式二：docker run（从 Docker Hub 拉取）

### 最简启动

```bash
docker run -d \
  --name git-sync \
  --restart unless-stopped \
  -p 8080:8080 \
  -e TZ=Asia/Shanghai \
  -v git-sync-data:/data \
  ws01/git-sync:latest
```

启动后打开 `http://<部署机IP>:8080`，首次访问会要求创建管理员密码。
`-v git-sync-data:/data` 用的是命名卷，Docker 会自动创建，**不需要手动 `docker volume create`**。

### 预置管理员密码 + 完整参数

```bash
docker run -d \
  --name git-sync \
  --restart unless-stopped \
  -p 8080:8080 \
  -e TZ=Asia/Shanghai \
  -e ADMIN_PASSWORD='换成你的强密码' \
  -e LOG_LEVEL=info \
  -e SESSION_TTL_HOURS=168 \
  -v git-sync-data:/data \
  ws01/git-sync:latest
```

参数说明：

| 参数 | 作用 |
| --- | --- |
| `-d` | 后台运行 |
| `--name git-sync` | 容器名，后续 `logs` / `restart` / `exec` 都用它 |
| `--restart unless-stopped` | 随 Docker 开机自启，手动 stop 后不自动拉起 |
| `-p 8080:8080` | 宿主端口:容器端口。宿主 8080 被占用就改成 `-p 8090:8080` |
| `-e TZ=Asia/Shanghai` | 时区，影响界面时间、邮件时间和 Gitea 每日调度 |
| `-e ADMIN_PASSWORD=...` | 预置管理员密码（每次启动覆盖）；不设则首次访问在网页里设置 |
| `-v git-sync-data:/data` | 持久化数据，**不加这行重建容器就丢数据** |
| `ws01/git-sync:latest` | 镜像名 |

### 用 env-file 传入变量

把变量写进文件，避免命令行越来越长：

```bash
cat > git-sync.env <<'EOF'
TZ=Asia/Shanghai
ADMIN_PASSWORD=换成你的强密码
LOG_LEVEL=info
DATA_DIR=/data
EOF

docker run -d \
  --name git-sync \
  --restart unless-stopped \
  -p 8080:8080 \
  --env-file git-sync.env \
  -v git-sync-data:/data \
  ws01/git-sync:latest
```

> ⚠️ **不要直接 `--env-file .env.example`**。`.env.example` 里的 `DATA_DIR=./data` 是给本地开发用的，
> 在容器里会指向只读的 `/app/data`，启动即失败：
> `[fatal] 服务启动失败：EACCES: permission denied, mkdir '/app/data'`。
> 用 `--env-file` 时务必写上 `DATA_DIR=/data`（或用上文的 heredoc 模板）。
>
> 用 `docker-compose.hub.yml` 则不受影响：编排文件里已固定 `DATA_DIR: /data`，优先于 `.env`。

### 用绑定挂载代替命名卷

想把数据直接放在 NAS 的共享目录里（便于快照、直接看文件）：

```bash
mkdir -p /volume1/docker/git-sync/data
sudo chown -R 1000:1000 /volume1/docker/git-sync/data   # 关键：容器内是 uid 1000

docker run -d \
  --name git-sync \
  --restart unless-stopped \
  -p 8080:8080 \
  -e TZ=Asia/Shanghai \
  -v /volume1/docker/git-sync/data:/data \
  ws01/git-sync:latest
```

目录属主不是 `1000` 时会报 `EACCES` / `SQLITE_CANTOPEN`，用上面的 `chown` 修正即可。

### 日常运维命令

```bash
docker ps --filter name=git-sync                     # 看状态，STATUS 里应出现 (healthy)
curl -fsS http://127.0.0.1:8080/api/health           # 健康检查
docker logs -f --tail 100 git-sync                   # 日志
docker restart git-sync                              # 重启
docker stop git-sync && docker rm git-sync           # 停止并删除容器（数据卷保留）

# 升级
docker pull ws01/git-sync:latest
docker stop git-sync && docker rm git-sync
docker run -d --name git-sync --restart unless-stopped \
  -p 8080:8080 -e TZ=Asia/Shanghai -v git-sync-data:/data \
  ws01/git-sync:latest
```

---

## 方式三：从源码构建

需要源码和 Docker ≥ 24；构建阶段会访问 npm registry 安装依赖。

```bash
git clone <仓库地址> && cd git_sync

# Compose 方式（本地构建）
docker compose up -d --build

# 或 docker run 方式
docker build -f docker/Dockerfile -t ws01/git-sync:latest .
docker run -d --name git-sync --restart unless-stopped \
  -p 8080:8080 -e TZ=Asia/Shanghai -v git-sync-data:/data \
  ws01/git-sync:latest
```

构建产物与 Hub 镜像一致：多阶段构建，编译在 build 阶段完成，运行时镜像只保留 `dist/`、生产依赖和 git/openssh。

**发布到 Docker Hub（维护者）**

```bash
docker login                       # 用户名 ws01
docker build -f docker/Dockerfile -t ws01/git-sync:latest .
docker push ws01/git-sync:latest
```

建议同时打版本标签便于回滚：`-t ws01/git-sync:0.1.0` 后一并 `push`。

---

## 环境变量

全部可选，未设置时使用默认值。容器内 `DATA_DIR=/data`、`PORT=8080`、`HOST=0.0.0.0` 已固定，
一般**不需要**在 `docker run` 里再传。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `8080` | 容器内监听端口（映射宿主端口请在 `-p` 上改） |
| `DATA_DIR` | `/data` | 数据目录：SQLite、仓库克隆、SSH key、密钥 |
| `ADMIN_PASSWORD` | 空 | 预置管理员密码（每次启动覆盖）；为空则首次访问在 Web 设置 |
| `GIT_SYNC_SECRET` | 空 | 凭据加密主密钥（建议 32+ 字符）；为空自动生成 `DATA_DIR/secret.key` |
| `SESSION_TTL_HOURS` | `168` | 登录会话有效期（小时） |
| `COOKIE_SECURE` | `false` | 反向代理 HTTPS 后设为 `true` |
| `TRUST_PROXY` | `false` | 位于可信反代后设为 `true`（正确识别客户端 IP） |
| `SCHEDULER_TICK_MS` | `5000` | 调度扫描间隔（毫秒） |
| `GIT_SYNC_SSH_EXTRA_OPTIONS` | 空 | 追加到 ssh 命令的额外参数，如 `-F /dev/null`、`-o ProxyJump=...` |
| `LOG_LEVEL` | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `trace` |
| `TZ` | `Asia/Shanghai` | 时区（IANA 名称） |

> `ADMIN_PASSWORD` 每次容器启动都会覆盖数据库里的密码。想让改密码只发生在网页里，就不要设置它。

---

## 数据持久化

所有运行时数据都在 `/data`：

```
/data
├── app.db                  # SQLite（同步项、凭据、运行记录、设置）
├── secret.key              # 自动生成的凭据加密密钥（0600；设了 GIT_SYNC_SECRET 时不生成）
├── ssh/                    # 生成的 SSH 密钥与 known_hosts
├── repos/<id>/             # 备份模式下的裸镜像仓库
└── gitea/<id>/repos/       # Gitea 全盘备份的镜像仓库
```

- **命名卷**（默认）：`docker volume inspect git-sync-data` 可查宿主真实路径，一般无需关心。
- **绑定挂载**：目录属主必须是 uid `1000`，见上文示例。

**备份**

```bash
# 先停容器，保证 SQLite WAL 一致
docker stop git-sync
docker run --rm -v git-sync-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/git-sync-data-$(date +%F).tar.gz -C /data .
docker start git-sync
```

**迁移到新机器**：备份包 + `GIT_SYNC_SECRET`（或 `secret.key`）一起搬过去，否则已存凭据无法解密。

---

## 反向代理与 HTTPS

公网或内网 HTTPS 建议用 Nginx / Caddy 终止 TLS，容器只监听内网。

Nginx：

```nginx
server {
    listen 443 ssl;
    server_name git-sync.example.com;

    ssl_certificate     /etc/letsencrypt/live/git-sync.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/git-sync.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;          # 首次同步大仓库可能较久
    }
}
```

Caddy：

```
git-sync.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

此时容器要加 `-e COOKIE_SECURE=true -e TRUST_PROXY=true`，否则登录 Cookie 不会带 Secure 标记、
限流也拿不到真实客户端 IP。

---

## NAS 专项

### 群晖（DSM 7 / Container Manager）

1. **Container Manager → 项目 → 新增**，来源选“上传 docker-compose.yml”，把 `docker-compose.hub.yml`
   重命名为 `docker-compose.yml` 后上传；或选“创建项目 → 使用现有文件”放到 `/volume1/docker/git-sync`。
2. 端口默认 `8080`，群晖自身可能占用，映射到 `8090` 等空闲端口。
3. 数据默认落在命名卷；想放共享目录就改绑定挂载并 `chown 1000:1000`。
4. 本镜像仅 `linux/amd64`：群晖 ARM 机型（如 DS223）虽然也能装 Container Manager，但拉取运行会报
   `exec format error`，需要自行构建 arm64 镜像。

### 威联通（Container Station）

支持直接导入 Compose 文件，或“创建容器”时填 `ws01/git-sync:latest` 并按上文 `docker run` 的参数逐项填写
（端口 8080、环境变量、`/data` 卷）。

### 通用注意

- 首次拉取 786 MB，NAS 网络慢时耐心等待，或先在 PC 上 `docker pull` 后 `docker save` / `docker load`。
- 不要把 `.env`（含密码）提交进版本库或放进共享目录的公开位置。

---

## 排障

| 现象 | 原因与处理 |
| --- | --- |
| `port is already allocated` | 宿主端口被占用，换 `-p 8090:8080`，或 `ss -tlnp \| grep 8080` 找出占用者 |
| 容器状态 `unhealthy` | `docker logs git-sync` 看启动错误；常见是 `/data` 权限或端口被改 |
| `EACCES` / `SQLITE_CANTOPEN` | 绑定挂载目录属主不是 1000，`sudo chown -R 1000:1000 <目录>` |
| 启动即退出，日志 `EACCES ... mkdir '/app/data'` | `--env-file` 里带了 `.env.example` 的 `DATA_DIR=./data`，改成 `DATA_DIR=/data` |
| `exec format error` | 在 ARM 机器上跑 amd64 镜像，需构建 arm64 版本 |
| 拉取镜像超时 / TLS EOF | 网络问题，重试或在能访问 Docker Hub 的机器上 `docker save` 后导入 |
| 登录后立刻掉线 | 用了 HTTPS 但没设 `COOKIE_SECURE=true`，或反代没传 `X-Forwarded-Proto` |
| 时间不对 | 设 `-e TZ=Asia/Shanghai` |
| 忘记管理员密码 | 删掉容器重建并带上 `-e ADMIN_PASSWORD='新密码'`（数据卷保留，密码会被覆盖） |

更多运行期问题见 [README 常见问题](../README.md#常见问题)。
