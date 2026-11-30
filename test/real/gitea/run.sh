#!/usr/bin/env bash
# Run the real-environment test: two Dockerized Gitea instances + local git-sync
# server + local SMTP catcher. Requires Docker, Node, git, python3.
#
#   pnpm build                 # build dist/server + dist/web
#   bash test/real/gitea/run.sh
#
# Environment overrides:
#   KEEP=1                     keep containers/volumes afterwards for debugging
#   GIT_SYNC_SSH_EXTRA_OPTIONS extra ssh args for the git-sync server
#                              (default "-F /dev/null" so the test is immune to
#                               a broken system ssh_config on the host)
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$DIR/../../.." && pwd)"
PORT=${GS_PORT:-18090}
SMTP_PORT=${SMTP_PORT:-2525}
GS_PID=''
SMTP_PID=''

cleanup() {
  [ -n "$GS_PID" ] && kill "$GS_PID" >/dev/null 2>&1 || true
  [ -n "$SMTP_PID" ] && kill "$SMTP_PID" >/dev/null 2>&1 || true
  if [ "${KEEP:-0}" != "1" ]; then
    for x in a b; do docker rm -f "gitea-$x" >/dev/null 2>&1 || true; docker volume rm "gitea-$x-data" >/dev/null 2>&1 || true; done
    docker network rm gs-real-net >/dev/null 2>&1 || true
    rm -rf "$DIR/data" "$DIR/work"
  fi
}
trap cleanup EXIT

cd "$PROJECT_ROOT"
[ -f dist/server/index.js ] || { echo "dist/server/index.js missing; run: pnpm build" >&2; exit 1; }

echo "== 1/4 准备两个 Gitea 实例 =="
bash "$DIR/setup.sh"

echo "== 2/4 启动本地 SMTP 捕获器与 git-sync 服务 =="
SMTP_PORT=$SMTP_PORT SMTP_OUT="$DIR/mails.jsonl" node "$DIR/smtp-catcher.mjs" >"$DIR/smtp.log" 2>&1 &
SMTP_PID=$!
rm -rf "$DIR/data"
DATA_DIR="$DIR/data" ADMIN_PASSWORD=gitea-test-pass PORT="$PORT" HOST=127.0.0.1 \
  LOG_LEVEL=warn TZ=Asia/Shanghai \
  GIT_SYNC_SSH_EXTRA_OPTIONS="${GIT_SYNC_SSH_EXTRA_OPTIONS:--F /dev/null}" \
  node dist/server/index.js >"$DIR/server.log" 2>&1 &
GS_PID=$!

for _ in $(seq 1 60); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null)" = "200" ] && break
  sleep 0.5
done
if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null)" != "200" ]; then
  echo "git-sync server failed to start; see $DIR/server.log" >&2
  exit 1
fi

echo "== 3/4 执行真实场景 =="
set +e
GS_URL="http://127.0.0.1:$PORT" GS_PASSWORD=gitea-test-pass python3 "$DIR/drive.py"
RC=$?
set -e
echo "== 4/4 结果: exit=$RC（邮件: $DIR/mails.jsonl，服务日志: $DIR/server.log）"
exit "$RC"
