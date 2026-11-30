# 真实环境测试：两个独立 Gitea 实例

用 Docker 启动两个互相独立的 Gitea（不同端口、不同 SQLite 数据库/卷），在其中创建私有仓库，
再用本项目（本地编译产物）执行真实同步测试。这是最接近实际使用的验证方式，覆盖：

| 场景 | 说明 |
| --- | --- |
| HTTPS Token 认证 | Gitea API Token 作为 HTTPS 凭据拉取/推送到两个实例 |
| 全部分支同步 | main / dev / release/1.0 / 中文分支 `功能/测试` 全部同步，commit 逐一对齐 |
| 标签同步 | annotated `v1.0.0` 与 lightweight `v1.0.1-light` 一致 |
| 新增分支 | 源仓库运行期间新建分支，下一轮自动同步到目标 |
| 分叉自动合并 | 目标直推提交 + 源新提交 → 自动合并提交（双父）推送到目标，双方文件都在 |
| 本地镜像备份 | 目标留空时 mirror refs 与源完全一致 |
| SSH 密钥 | 容器内 Gitea SSH（13011/13012）+ 本服务生成的 ed25519 密钥，双向 fetch/push |
| 冲突检测 | 双方改同一文件 → 运行状态 `conflict`、列出冲突文件、目标零改动 |
| 邮件告警 | 冲突/失败告警、人工解决冲突后的「已恢复」邮件（本地 SMTP 捕获） |
| 错误凭据 | 错误 token → 运行失败 + 失败告警邮件 |
| 凭据脱敏 | 运行日志与邮件不包含 token 明文 |
| 恢复闭环 | 人工解决冲突后再次同步 → success + 恢复邮件 |

## 运行

```bash
pnpm build                      # 需要 dist/server/index.js
bash test/real/gitea/run.sh
```

首次运行会拉取 `gitea/gitea:latest` 镜像（约几百 MB）。脚本自动：

1. 启动两个 Gitea 容器（`13001/13011`、`13002/13012`），创建管理员、API token、私有仓库；
2. 启动本地 SMTP 捕获器（2525）与 git-sync 服务（18090）；
3. 运行 `drive.py`（仅 Python 标准库）逐项断言并输出 PASS/FAIL；
4. 退出时清理容器/卷/临时数据（`KEEP=1` 可保留现场）。

产物：`mails.jsonl`（捕获邮件）、`server.log`、`smtp.log`。

> 说明：脚本默认给 git-sync 服务传 `GIT_SYNC_SSH_EXTRA_OPTIONS="-F /dev/null"`，
> 避免某些宿主机 `/etc/ssh/ssh_config.d` 权限异常导致 ssh 拒绝启动；可按需覆盖该变量。

## 手动操作（可选）

```bash
bash test/real/gitea/setup.sh          # 仅准备 Gitea 环境（生成 state.env）
# 启动服务后：
GS_URL=http://127.0.0.1:18090 GS_PASSWORD=gitea-test-pass python3 test/real/gitea/drive.py
```
