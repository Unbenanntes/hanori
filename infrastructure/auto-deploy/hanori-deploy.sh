#!/usr/bin/env bash
# 让服务器跟随 production 分支。由 systemd timer 定时运行，说明见同目录 README.md。

set -Eeuo pipefail

APP_DIR="${HANORI_DIR:-/opt/hanori}"
STATE_DIR="${HANORI_DEPLOY_STATE:-/var/lib/hanori-deploy}"
REGISTRY="${HANORI_DEPLOY_REGISTRY:-ghcr.io/unbenanntes}"
BRANCH="${HANORI_DEPLOY_BRANCH:-production}"
HEALTH_ATTEMPTS=80
MIGRATIONS="packages/database/drizzle"

# 更新期间保存的旧版本信息；存在即表示上一次更新没有走完。
PREVIOUS_COMMIT_FILE="$STATE_DIR/previous.commit"
PREVIOUS_ENV_FILE="$STATE_DIR/previous.env"
FAILED_FILE="$STATE_DIR/failed.commit"

log() { printf '%s\n' "$*"; }
fail() {
  printf '错误：%s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
用法：
  hanori-deploy           检查 production 分支，有新版本就更新
  hanori-deploy --retry   清除失败记录，重新尝试之前失败的版本
USAGE
}

RETRY=0
case "${1:-}" in
  "") ;;
  --retry) RETRY=1 ;;
  -h | --help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

umask 077
mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -n 9 || { log "另一次更新正在进行，跳过。"; exit 0; }
cd "$APP_DIR"
[[ -f .env ]] || fail "$APP_DIR 里没有 .env。"
[[ "$RETRY" -eq 0 ]] || rm -f "$FAILED_FILE"

git fetch --quiet --no-tags origin "refs/heads/$BRANCH"
TARGET="$(git rev-parse 'FETCH_HEAD^{commit}')"
PENDING=0
CURRENT="$(git rev-parse HEAD)"
if [[ -f "$PREVIOUS_COMMIT_FILE" ]]; then
  PENDING=1
  CURRENT="$(<"$PREVIOUS_COMMIT_FILE")"
fi

if [[ "$PENDING" -eq 0 ]] && git merge-base --is-ancestor "$TARGET" "$CURRENT"; then
  exit 0
fi
if [[ -f "$FAILED_FILE" && "$(<"$FAILED_FILE")" == "$TARGET" ]]; then
  log "$TARGET 之前更新失败，等待新提交或 hanori-deploy --retry。"
  exit 0
fi
git merge-base --is-ancestor "$CURRENT" "$TARGET" ||
  fail "$BRANCH 不是当前版本 $CURRENT 的向前更新，不自动降级。"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] ||
  fail "$APP_DIR 里有被修改的仓库文件，请先处理 git status 显示的内容。"

write_env() {
  {
    grep -vE '^(HANORI_IMAGE_TAG|HANORI_IMAGE_REGISTRY)=' .env
    printf 'HANORI_IMAGE_REGISTRY=%s\nHANORI_IMAGE_TAG=%s\n' "$REGISTRY" "$TARGET"
  } >.env.hanori-deploy || return 1
  mv -f .env.hanori-deploy .env
}

restore_files() {
  git checkout --quiet --detach "$CURRENT" || return 1
  cp "$PREVIOUS_ENV_FILE" .env.hanori-deploy || return 1
  mv -f .env.hanori-deploy .env
}

finish() { rm -f "$PREVIOUS_COMMIT_FILE" "$PREVIOUS_ENV_FILE"; }

# 还没动到正在运行的容器时用：撤回文件，下次定时运行会再试。
abort_untouched() {
  if [[ "$PENDING" -eq 0 ]]; then
    restore_files || fail "$1 而且无法恢复 $APP_DIR 里的文件，请手动检查。"
    finish
  fi
  fail "$1"
}

wait_ready() {
  local version="$1" attempt body
  for ((attempt = 1; attempt <= HEALTH_ATTEMPTS; attempt++)); do
    body="$(docker compose exec -T app wget -qO- http://localhost:3000/api/health/ready 2>/dev/null </dev/null || true)"
    if [[ "$body" == *'"status":"ready"'* && "$body" == *"\"version\":\"$version\""* ]]; then
      return 0
    fi
    sleep 3
  done
  return 1
}

log "更新：$CURRENT -> $TARGET"
if [[ "$PENDING" -eq 0 ]]; then
  cp .env "$PREVIOUS_ENV_FILE"
  printf '%s\n' "$CURRENT" >"$PREVIOUS_COMMIT_FILE.tmp"
  mv -f "$PREVIOUS_COMMIT_FILE.tmp" "$PREVIOUS_COMMIT_FILE"
fi
git checkout --quiet --detach "$TARGET" || abort_untouched "无法切换到 $TARGET。"
write_env || abort_untouched "无法更新 .env。"

# 只拉自己构建的镜像，数据库和 caddy 不会因此顺带升级。
ALL_IMAGES="$(docker compose config --images)" || abort_untouched "新版本的 Compose 配置无效。"
IMAGES="$(grep -F "$REGISTRY/" <<<"$ALL_IMAGES" | sort -u)" || abort_untouched "Compose 配置里没有来自 $REGISTRY 的镜像。"
while IFS= read -r image; do
  docker pull --quiet "$image" </dev/null || abort_untouched "无法拉取 $image。"
done <<<"$IMAGES"

# 先单独备份一次：备份失败时旧版本还在运行，不受影响。
docker compose run --rm -T db-backup </dev/null || abort_untouched "数据库备份失败。"

if docker compose up -d </dev/null && wait_ready "$TARGET"; then
  rm -f "$FAILED_FILE"
  finish
  # 只清理自己构建的旧镜像，保留当前和上一个版本。
  while IFS= read -r image; do
    [[ "$image" =~ ^"$REGISTRY"/[a-z-]+:[0-9a-f]{40}$ ]] || continue
    [[ "$image" == *":$TARGET" || "$image" == *":$CURRENT" ]] || docker image rm "$image" >/dev/null || true
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}')
  log "更新成功：$TARGET"
  exit 0
fi

printf '%s\n' "$TARGET" >"$FAILED_FILE"
docker compose logs --tail=80 app >&2 </dev/null || true
if ! git diff --quiet "$CURRENT" "$TARGET" -- "$MIGRATIONS"; then
  fail "$TARGET 没有通过健康检查。它包含数据库迁移，不自动退回；更新前的备份在 backups 卷里。"
fi
log "$TARGET 没有通过健康检查，退回 $CURRENT。"
restore_files || fail "无法恢复旧版本的文件，请手动检查 $APP_DIR。"
if docker compose up -d </dev/null && wait_ready "$CURRENT"; then
  finish
  fail "$TARGET 更新失败，已退回 $CURRENT。"
fi
fail "$TARGET 更新失败，退回 $CURRENT 后也没有就绪，请手动检查。"
