#!/usr/bin/env bash
# Create a deterministic two-instance Gitea environment for real-environment tests.
#
#   gitea-a  http://127.0.0.1:13001  ssh://git@127.0.0.1:13011
#   gitea-b  http://127.0.0.1:13002  ssh://git@127.0.0.1:13012
#
# Both are private instances with an admin user + API token, two source repos
# seeded with branches/tags and three empty target repos. Writes ./state.env.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
USER=gsadmin
PASS='GsAdminPass123!'
GITEA_IMAGE=${GITEA_IMAGE:-gitea/gitea:latest}
STATE="$ROOT/state.env"

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing command: $1" >&2; exit 1; }; }
need docker; need curl; need git; need python3

docker network inspect gs-real-net >/dev/null 2>&1 || docker network create gs-real-net >/dev/null
for x in a b; do
  docker rm -f "gitea-$x" >/dev/null 2>&1 || true
  docker volume rm "gitea-$x-data" >/dev/null 2>&1 || true
done
rm -rf "$ROOT/data" "$ROOT/mails.jsonl" "$ROOT/work"

run_gitea() {
  local name=$1 hp=$2 sp=$3 vol=$4
  docker volume create "$vol" >/dev/null
  docker run -d --name "$name" --network gs-real-net \
    -p "$hp":3000 -p "$sp":2222 \
    -e USER_UID=1000 -e USER_GID=1000 \
    -e GITEA__database__DB_TYPE=sqlite3 \
    -e GITEA__server__DOMAIN=127.0.0.1 \
    -e GITEA__server__SSH_DOMAIN=127.0.0.1 \
    -e GITEA__server__ROOT_URL="http://127.0.0.1:$hp/" \
    -e GITEA__server__SSH_PORT="$sp" \
    -e GITEA__server__START_SSH_SERVER=true \
    -e GITEA__server__SSH_LISTEN_PORT=2222 \
    -e GITEA__security__INSTALL_LOCK=true \
    -e GITEA__service__DISABLE_REGISTRATION=true \
    -e GITEA__mailer__ENABLED=false \
    -e GITEA__service__ENABLE_NOTIFY_MAIL=false \
    -v "$vol":/data "$GITEA_IMAGE" >/dev/null
}
run_gitea gitea-a 13001 13011 gitea-a-data
run_gitea gitea-b 13002 13012 gitea-b-data

wait_health() {
  local url=$1
  for _ in $(seq 1 90); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url/api/healthz" 2>/dev/null)" = "200" ] && return 0
    sleep 2
  done
  echo "gitea not healthy: $url (check: docker logs gitea-a)" >&2
  return 1
}
wait_health http://127.0.0.1:13001
wait_health http://127.0.0.1:13002

for x in a b; do
  docker exec -u git "gitea-$x" gitea admin user create --username "$USER" --password "$PASS" \
    --email "gsadmin@$x.test" --admin --must-change-password=false >/dev/null
done

token() {
  curl -s -u "$USER:$PASS" -X POST -H 'Content-Type: application/json' \
    -d '{"name":"git-sync-token","scopes":["all"]}' "http://127.0.0.1:$1/api/v1/users/$USER/tokens" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["sha1"])'
}
TA=$(token 13001); TB=$(token 13002)

create_repo() {
  curl -s -H "Authorization: token $1" -X POST -H 'Content-Type: application/json' \
    -d "{\"name\":\"$2\",\"private\":true,\"auto_init\":false,\"default_branch\":\"main\"}" \
    "http://127.0.0.1:$3/api/v1/user/repos" >/dev/null
}
for repo in app-source app-source2; do create_repo "$TA" "$repo" 13001; done
for repo in app-mirror app-ssh-mirror app-conflict-mirror; do create_repo "$TB" "$repo" 13002; done

# --- seed repository (branches incl. a Chinese branch, annotated + lightweight tag)
SEED="$ROOT/seed"
if [ ! -d "$SEED/.git" ]; then
  rm -rf "$SEED"; mkdir -p "$SEED"
  git -C "$SEED" init -q -b main
  git -C "$SEED" config user.name 'Gitea Tester'
  git -C "$SEED" config user.email 'tester@local.test'

  cat > "$SEED/README.md" <<'DOC'
# 真实环境测试仓库

用于验证 git-sync 与两个独立 Gitea 实例之间的同步。
DOC
  mkdir -p "$SEED/src" "$SEED/docs"
  echo 'console.log("hello from gitea-a");' > "$SEED/src/app.js"
  printf '# Guide\n\nline one\nline two\n' > "$SEED/docs/guide.md"
  git -C "$SEED" add -A && git -C "$SEED" commit -q -m 'init: project skeleton'

  git -C "$SEED" checkout -q -b dev
  echo 'dev branch' > "$SEED/dev.txt"
  git -C "$SEED" add -A && git -C "$SEED" commit -q -m 'dev: add file'
  git -C "$SEED" checkout -q main

  git -C "$SEED" checkout -q -b 'release/1.0'
  echo 'release 1.0' > "$SEED/release.txt"
  git -C "$SEED" add -A && git -C "$SEED" commit -q -m 'release: 1.0'
  git -C "$SEED" checkout -q main

  git -C "$SEED" checkout -q -b '功能/测试'
  echo '中文分支' > "$SEED/unicode.txt"
  git -C "$SEED" add -A && git -C "$SEED" commit -q -m 'test: unicode branch'
  git -C "$SEED" checkout -q main

  git -C "$SEED" tag -a v1.0.0 -m 'release 1.0.0'
  git -C "$SEED" tag v1.0.1-light
fi

for repo in app-source app-source2; do
  git -C "$SEED" push -q "http://$USER:$TA@127.0.0.1:13001/$USER/$repo.git" \
    'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'
done

cat > "$STATE" <<STATE
TOKEN_A=$TA
TOKEN_B=$TB
GITEA_A=http://127.0.0.1:13001
GITEA_B=http://127.0.0.1:13002
SSH_A=13011
SSH_B=13012
USER_A=$USER
USER_B=$USER
PASS=$PASS
STATE

echo "Gitea A: http://127.0.0.1:13001  (ssh port 13011)"
echo "Gitea B: http://127.0.0.1:13002  (ssh port 13012)"
