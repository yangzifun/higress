#!/bin/bash
# =============================================================================
# ops/upgrade.sh — Higress all-in-one 单机滚动升级闭环脚本（在服务器 Linux 上运行）
#
# 闭环流程:
#   1. 备份        调用 /opt/higress-ops/backup.sh, 并校验备份归档非空
#   2. 记录基线    记录当前镜像 Id/RepoDigests, docker inspect 容器规格,
#                  并把旧镜像重新打 tag 为 :rollback (重建会覆盖同名 tag, 必须先固定)
#   3. 重建镜像    调用 hg_full_rebuild.sh (自动探测), 或退化为 docker build
#   4. 健康预检    升级前当前服务必须健康 (gateway ready + console 200 + prometheus ready)
#   5. 切换        docker stop/rm + run 新镜像 (完全复用 run-higress-custom.sh 逻辑:
#                  端口/卷/env/自适应内存 guard/shm/concurrency)
#   6. 就绪轮询    gateway ready + console 200 + prometheus ready, 带超时
#   7. 自动回滚    切换后任何失败 (含中断信号) 自动用 :rollback 旧镜像重建容器并再次轮询
#   8. 清理        成功后清理旧镜像, 保留一份 (:rollback) 供下次回滚
#   9. 报告        输出升级报告到 /opt/higress-ops/upgrade-reports/upgrade-<ts>.log
#
# 用法:
#   bash upgrade.sh                  # 重建并升级到 higress-all-in-one-custom:2.2.8-adc.1
#   bash upgrade.sh --skip-build     # 跳过重建, 直接使用已存在的目标镜像
#   bash upgrade.sh --image REF      # 指定目标镜像 (与 --skip-build 搭配或自动 retag)
#   bash upgrade.sh --force          # 镜像未变化/预检告警/磁盘不足时仍强制升级
#   bash upgrade.sh --dry-run        # 只打印执行计划, 不做任何变更
#
# 环境变量可覆盖: OPS_DIR CONTAINER IMAGE_REPO IMAGE_TAG TARGET_IMAGE DATA_DIR
#   REBUILD_SCRIPT BUILD_TIMEOUT READY_TIMEOUT ROLLBACK_TIMEOUT STOP_TIMEOUT
#   PROBE_INTERVAL CONSOLE_URL PROM_URL KEEP_OLD_IMAGES 等 (见下方默认值)
#
# 退出码: 0=升级成功或镜像无变化; 1=失败但已自动回滚/预检中止; 2=回滚后仍不可用(需人工)
#
# 安全设计: set -Eeuo pipefail; ERR/INT/TERM trap 触发回滚; EXIT trap 恢复 watchdog;
#   flock 防并发; 升级期间暂停 watchdog cron 防止其干扰切换/回滚; 各阶段均有超时。
# 注意: 本脚本只升级镜像, 不会自动恢复 /data 数据; 数据损坏时按 HA.md 手工恢复备份。
# =============================================================================
set -Eeuo pipefail

# ---------------------------- 可配置项 ---------------------------------------
OPS_DIR="${OPS_DIR:-/opt/higress-ops}"
CONTAINER="${CONTAINER:-higress-ai-gateway}"
REPO="${IMAGE_REPO:-higress-all-in-one-custom}"
TAG="${IMAGE_TAG:-2.2.8-adc.1}"
TARGET_IMAGE="${TARGET_IMAGE:-$REPO:$TAG}"
ROLLBACK_TAG="${ROLLBACK_TAG:-$REPO:rollback}"     # 固定保留的上一版镜像 tag
DATA_DIR="${DATA_DIR:-/home/zhangmy@sunglowsec.com/higress}"
BACKUP_SH="${BACKUP_SH:-$OPS_DIR/backup.sh}"
BACKUP_DIR="${BACKUP_DIR:-$OPS_DIR/backup}"
BUILD_DIR="${BUILD_DIR:-$OPS_DIR/build}"
REBUILD_SCRIPT="${REBUILD_SCRIPT:-}"               # 留空则自动探测
BUILD_TIMEOUT="${BUILD_TIMEOUT:-1800}"             # 重建超时(秒)
BACKUP_TIMEOUT="${BACKUP_TIMEOUT:-300}"            # 备份超时(秒)
READY_TIMEOUT="${READY_TIMEOUT:-300}"              # 新镜像就绪超时(秒)
ROLLBACK_TIMEOUT="${ROLLBACK_TIMEOUT:-300}"        # 回滚后就绪超时(秒)
STOP_TIMEOUT="${STOP_TIMEOUT:-30}"                 # docker stop 优雅退出窗口(秒)
PROBE_INTERVAL="${PROBE_INTERVAL:-5}"              # 探针轮询间隔(秒)
CONSOLE_URL="${CONSOLE_URL:-http://127.0.0.1:8001/}"
PROM_URL="${PROM_URL:-http://172.17.0.1:19090/-/ready}"
PROM_URL_FALLBACK="${PROM_URL_FALLBACK:-http://127.0.0.1:19090/-/ready}"
GATEWAY_READY_URL="${GATEWAY_READY_URL:-http://127.0.0.1:15020/healthz/ready}"
KEEP_OLD_IMAGES="${KEEP_OLD_IMAGES:-1}"            # 成功后保留的旧镜像份数(默认 1)
MIN_FREE_KB="${MIN_FREE_KB:-2097152}"              # docker 目录最小剩余空间(默认 2GB)

# ---------------------------- 运行状态 ---------------------------------------
TS="$(date +%Y%m%d-%H%M%S)"
STATE_DIR="$OPS_DIR/upgrade-state"
REPORT_DIR="$OPS_DIR/upgrade-reports"
REPORT="$REPORT_DIR/upgrade-$TS.log"
START_SECONDS=$SECONDS
STAGE="init"; SWITCHED=0; ROLLED_BACK=0; ROLLING_BACK=0; REPORT_WRITTEN=0
FORCE=0; SKIP_BUILD=0; DRY_RUN=0
OLD_IMAGE_ID=""; OLD_IMAGE_REF=""; OLD_DIGEST=""; NEW_IMAGE_ID=""; NEW_DIGEST=""
BACKUP_ARCHIVE=""; BUILD_MODE=""; BUILD_SCRIPT_USED=""
BUILD_SECONDS=0; PROBE_SECONDS=0; ROLLBACK_SECONDS=0
PROM_RECOVER_TRIED=0; CRON_SAVED=""; FINAL_STATUS=""

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" | tee -a "$REPORT"; }
die() { log "FATAL: $*"; finish_report "ABORTED"; exit 1; }

usage() { sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; }

# ---------------------------- 参数解析 ---------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-build) SKIP_BUILD=1; shift ;;
    --force)      FORCE=1; shift ;;
    --dry-run)    DRY_RUN=1; shift ;;
    --image)      [ $# -ge 2 ] || { echo "--image 需要参数" >&2; exit 1; }
                  TARGET_IMAGE="$2"; shift 2 ;;
    -h|--help)    usage; exit 0 ;;
    *) echo "未知参数: $1 (见 --help)" >&2; exit 1 ;;
  esac
done

# ---------------------------- 探针 -------------------------------------------
probe_gateway() {
  # 宿主 loopback 优先(端口已发布), 失败则退化为容器内探针; 同时校验 envoy admin
  if ! curl -sf -m 5 "$GATEWAY_READY_URL" >/dev/null 2>&1; then
    docker exec "$CONTAINER" curl -sf -m 3 http://127.0.0.1:15020/healthz/ready >/dev/null 2>&1 || return 1
  fi
  docker exec "$CONTAINER" curl -sf -m 3 http://127.0.0.1:15000/server_info >/dev/null 2>&1
}
probe_console() {
  local code
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$CONSOLE_URL" 2>/dev/null || echo 000)"
  [ "$code" = "200" ]
}
probe_prometheus() {
  if curl -sf -m 5 "$PROM_URL" >/dev/null 2>&1 || curl -sf -m 5 "$PROM_URL_FALLBACK" >/dev/null 2>&1; then
    return 0
  fi
  # 与 watchdog 相同的自愈动作: 升级期间 prometheus 掉了先尝试拉起一次
  if [ "$PROM_RECOVER_TRIED" = 0 ]; then
    PROM_RECOVER_TRIED=1
    log "Prometheus 未就绪, 尝试自愈: docker start/restart higress-prometheus"
    docker start higress-prometheus >/dev/null 2>&1 || docker restart higress-prometheus >/dev/null 2>&1 || true
  fi
  return 1
}
wait_ready() { # $1=超时秒 $2=标签
  local timeout="$1" label="$2" deadline=$((SECONDS + timeout)) g c p
  while [ "$SECONDS" -lt "$deadline" ]; do
    g=FAIL; c=FAIL; p=FAIL
    if probe_gateway;    then g=OK; fi
    if probe_console;    then c=OK; fi
    if probe_prometheus; then p=OK; fi
    log "[$label] 探针 gateway=$g console=$c prometheus=$p (剩余 $((deadline - SECONDS))s)"
    if [ "$g$c$p" = "OKOKOK" ]; then return 0; fi
    sleep "$PROBE_INTERVAL"
  done
  return 1
}

# ---------------------------- watchdog 暂停/恢复 ------------------------------
# 现有 watchdog.sh 每分钟检查, 连续 3 次失败会 docker restart; 切换/回滚窗口内
# 必须暂停以免互相干扰。不修改 watchdog.sh 本体, 只临时注释其 cron 行, 结束恢复。
pause_watchdog() {
  if ! command -v crontab >/dev/null 2>&1; then
    log "WARN: 无 crontab 命令, 无法暂停 watchdog (其 3 次失败阈值约 3 分钟, 通常可容忍)"
    return 0
  fi
  if crontab -l >"$STATE_DIR/crontab.saved" 2>/dev/null; then
    CRON_SAVED="$STATE_DIR/crontab.saved"
    if grep -q 'watchdog\.sh' "$CRON_SAVED"; then
      sed 's|^\(.*watchdog\.sh.*\)$|# upgrade-paused # \1|' "$CRON_SAVED" | crontab -
      log "已暂停 watchdog cron (升级窗口)"
    fi
  else
    log "WARN: 读取 crontab 失败, 跳过 watchdog 暂停"
  fi
}
resume_watchdog() {
  if [ -n "$CRON_SAVED" ] && [ -f "$CRON_SAVED" ]; then
    if crontab "$CRON_SAVED" 2>/dev/null; then
      log "已恢复 watchdog cron"
    else
      log "WARN: 恢复 crontab 失败, 请手工执行: crontab $CRON_SAVED"
    fi
    CRON_SAVED=""
  fi
}

# ---------------------------- 容器操作 ---------------------------------------
stop_rm_container() {
  docker stop -t "$STOP_TIMEOUT" "$CONTAINER" 2>/dev/null || true
  docker rm "$CONTAINER" 2>/dev/null || true
}
run_container() { # $1=镜像; 完全复用 run-higress-custom.sh 的端口/卷/env/内存 guard
  local img="$1" total_kb total_gb mem
  total_kb="$(awk '/MemTotal/{print $2}' /proc/meminfo)"
  total_gb=$((total_kb / 1024 / 1024))
  if [ "$total_gb" -ge 30 ]; then mem=24g
  elif [ "$total_gb" -ge 14 ]; then mem=12g
  else mem=4g; fi
  docker run -d --name "$CONTAINER" --restart always --network bridge \
    -p 0.0.0.0:8001:8001/tcp -p 0.0.0.0:80:8080/tcp -p 0.0.0.0:443:8443/tcp \
    -p 127.0.0.1:15020:15020/tcp -p 127.0.0.1:15014:15014/tcp \
    -v "$DATA_DIR":/data \
    -v "$DATA_DIR/logs":/var/log/proxy \
    -e MODE=full -e CONFIG_TEMPLATE=ai-gateway -e GATEWAY_HTTP_PORT=8080 -e GATEWAY_HTTPS_PORT=8443 \
    -e CONSOLE_PORT=8001 -e PLUGIN_REGISTRY=higress-registry.cn-hangzhou.cr.aliyuncs.com \
    -e 'CLAUDE_EXTRA_CONFIGS=claudeVersion="2023-06-01"' \
    -e 'DASHSCOPE_MODELS=qwen*' -e 'DEEPSEEK_MODELS=deepseek-*' -e 'MOONSHOT_MODELS=moonshot-*,kimi-*' \
    -e 'ZHIPUAI_MODELS=GLM-*,glm-*' -e 'MINIMAX_MODELS=abab-*,MiniMax-*,minimax-*' -e 'AZURE_MODELS=gpt-*,o1-*,o3-*' \
    -e 'BEDROCK_MODELS=*' -e 'VERTEX_MODELS=gemini-*' -e 'OPENAI_MODELS=gpt-*,o1-*,o3-*' -e 'OPENROUTER_MODELS=*' \
    -e 'YI_MODELS=yi-*' -e 'AI360_MODELS=360GPT-*' -e 'BAICHUAN_MODELS=Baichuan*' -e 'BAIDU_MODELS=ERNIE-*' \
    -e 'CLAUDE_MODELS=claude-*' -e 'CLOUDFLARE_MODELS=*' -e 'COHERE_MODELS=command*' -e 'DEEPL_MODELS=*' \
    -e 'DIFY_MODELS=*' -e 'DOUBAO_MODELS=doubao-*' -e 'FIREWORKS_MODELS=*' -e 'GITHUB_MODELS=*' \
    -e 'GEMINI_MODELS=gemini-*' -e 'GROK_MODELS=grok-*' -e 'GROQ_MODELS=*' -e 'MISTRAL_MODELS=mistral-*,open-mistral-*' \
    -e 'OLLAMA_MODELS=llama*,codellama*' -e 'SPARK_MODELS=*' -e 'STEPFUN_MODELS=step-*' -e 'HUNYUAN_MODELS=hunyuan-*' \
    -e 'TOGETHERAI_MODELS=*' \
    --shm-size 67108864 --memory "$mem" --memory-swap "$mem" -e GATEWAY_CONCURRENCY=8 "$img"
  log "容器已启动: image=$img mem=$mem"
}

# ---------------------------- 回滚 -------------------------------------------
do_rollback() { # $1=原因
  local reason="$1" t0=$SECONDS
  ROLLING_BACK=1; ROLLED_BACK=1
  trap - ERR
  log "================ 触发自动回滚: $reason ================"
  log "回滚目标: $ROLLBACK_TAG ($OLD_IMAGE_ID)"
  stop_rm_container
  if run_container "$ROLLBACK_TAG" && wait_ready "$ROLLBACK_TIMEOUT" "回滚"; then
    ROLLBACK_SECONDS=$((SECONDS - t0))
    FINAL_STATUS="ROLLED_BACK"
    log "回滚成功: 服务已恢复到旧镜像 (耗时 ${ROLLBACK_SECONDS}s)"
    finish_report "ROLLED_BACK"
    return 0
  fi
  ROLLBACK_SECONDS=$((SECONDS - t0))
  FINAL_STATUS="ROLLBACK_FAILED"
  log "CRITICAL: 回滚后就绪探针仍失败, 需要人工介入!"
  log "  1) docker logs --tail 200 $CONTAINER"
  log "  2) 检查数据目录 $DATA_DIR 与备份归档: ${BACKUP_ARCHIVE:-无}"
  log "  3) 必要时按 ops/HA.md 的备份恢复流程手工恢复 /data 后用 run-higress-custom.sh 重建"
  finish_report "ROLLBACK_FAILED"
  return 1
}

# ---------------------------- trap -------------------------------------------
on_error() {
  local rc=$? line="$1"
  trap - ERR
  log "ERROR: 阶段[$STAGE] 第${line}行命令失败 (rc=$rc)"
  if [ "$ROLLING_BACK" = 1 ]; then exit 1; fi
  if [ "$SWITCHED" = 1 ] && [ "$ROLLED_BACK" = 0 ]; then
    if do_rollback "阶段[$STAGE]失败"; then exit 1; else exit 2; fi
  fi
  finish_report "FAILED"
  exit 1
}
on_signal() { log "收到中断信号 (阶段[$STAGE])"; on_error "$LINENO"; }

# ---------------------------- 报告 -------------------------------------------
finish_report() { # $1=最终状态
  local status="$1" dur=$((SECONDS - START_SECONDS))
  [ "$REPORT_WRITTEN" = 0 ] || return 0
  REPORT_WRITTEN=1; FINAL_STATUS="$status"
  {
    echo "==================== 升级报告 ===================="
    echo "状态:          $status"
    echo "主机:          $(hostname 2>/dev/null || echo unknown)"
    echo "开始时间:      $(date -d "@$(( $(date +%s) - dur ))" '+%F %T' 2>/dev/null || date '+%F %T')"
    echo "结束时间:      $(date '+%F %T')"
    echo "总耗时:        ${dur}s (构建 ${BUILD_SECONDS}s / 就绪轮询 ${PROBE_SECONDS}s / 回滚 ${ROLLBACK_SECONDS}s)"
    echo "容器:          $CONTAINER"
    echo "旧镜像:        ${OLD_IMAGE_REF:-?}  id=${OLD_IMAGE_ID:-?}"
    echo "旧镜像digest:  ${OLD_DIGEST:-无(本地构建)}"
    echo "新镜像:        $TARGET_IMAGE  id=${NEW_IMAGE_ID:-?}"
    echo "新镜像digest:  ${NEW_DIGEST:-无(本地构建)}"
    echo "回滚镜像tag:   $ROLLBACK_TAG (保留 ${KEEP_OLD_IMAGES} 份)"
    echo "备份归档:      ${BACKUP_ARCHIVE:-未生成}"
    echo "构建方式:      ${BUILD_MODE:-未执行}  ${BUILD_SCRIPT_USED}"
    echo "数据目录:      $DATA_DIR (升级不改动 /data; 数据恢复见 HA.md)"
    echo "详细日志:      $REPORT"
    echo "=================================================="
  } | tee -a "$REPORT"
}

# ---------------------------- 清理旧镜像 --------------------------------------
cleanup_old_images() {
  log "--- 清理旧镜像 (保留当前 + ${KEEP_OLD_IMAGES} 份回滚镜像) ---"
  docker image prune -f >/dev/null 2>&1 || true   # 仅悬空镜像, 安全
  local tag id target_tag="${TARGET_IMAGE##*:}" rb_tag="${ROLLBACK_TAG##*:}"
  while read -r tag id; do
    [ -n "$tag" ] || continue
    case "$tag" in "$TAG"|"$target_tag"|"$rb_tag"|"<none>") continue ;; esac
    if [ "$id" = "$NEW_IMAGE_ID" ] || [ "$id" = "$OLD_IMAGE_ID" ]; then continue; fi
    # 不带 -f: 若仍被其它容器引用, docker 会拒绝删除, 不会误伤
    if docker rmi "$REPO:$tag" >>"$REPORT" 2>&1; then
      log "已删除旧镜像 $REPO:$tag"
    else
      log "保留 $REPO:$tag (被占用或删除失败)"
    fi
  done < <(docker images "$REPO" --no-trunc --format '{{.Tag}} {{.ID}}' 2>/dev/null || true)
  if [ "$KEEP_OLD_IMAGES" = 0 ]; then
    docker rmi "$ROLLBACK_TAG" >>"$REPORT" 2>&1 || true
    log "KEEP_OLD_IMAGES=0: 已尝试删除回滚镜像 $ROLLBACK_TAG"
  fi
}

# ---------------------------- dry-run ----------------------------------------
if [ "$DRY_RUN" = 1 ]; then
  echo "[dry-run] 执行计划 (不做任何变更):"
  echo "  容器=$CONTAINER  目标镜像=$TARGET_IMAGE  回滚tag=$ROLLBACK_TAG"
  echo "  数据目录=$DATA_DIR  备份脚本=$BACKUP_SH"
  echo "  重建: SKIP_BUILD=$SKIP_BUILD REBUILD_SCRIPT=${REBUILD_SCRIPT:-自动探测($OPS_DIR/hg_full_rebuild.sh -> /tmp/hg_full_rebuild.sh -> docker build $BUILD_DIR/image)}"
  echo "  超时: 备份=${BACKUP_TIMEOUT}s 构建=${BUILD_TIMEOUT}s 就绪=${READY_TIMEOUT}s 回滚=${ROLLBACK_TIMEOUT}s stop=${STOP_TIMEOUT}s"
  echo "  探针: gateway=$GATEWAY_READY_URL console=$CONSOLE_URL(期望200) prometheus=$PROM_URL"
  echo "  流程: 备份 -> 记录digest/retag rollback -> 重建 -> 健康预检 -> 暂停watchdog -> stop/rm/run -> 就绪轮询 -> (失败回滚) -> 清理旧镜像 -> 报告"
  echo "  报告目录: $REPORT_DIR"
  exit 0
fi

# ---------------------------- 主流程 ------------------------------------------
mkdir -p "$STATE_DIR" "$REPORT_DIR"
ln -sfn "$REPORT" "$REPORT_DIR/latest.log" 2>/dev/null || true
exec 9>"$OPS_DIR/upgrade.lock"
if command -v flock >/dev/null 2>&1; then
  flock -n 9 || { echo "另一个升级正在进行 (锁: $OPS_DIR/upgrade.lock), 退出" >&2; exit 1; }
fi
trap 'on_error $LINENO' ERR
trap 'on_signal' INT TERM
trap 'resume_watchdog' EXIT

STAGE="preflight"
log "================ 升级开始: $CONTAINER -> $TARGET_IMAGE ================"
for c in docker curl tar awk timeout sed; do
  command -v "$c" >/dev/null 2>&1 || die "缺少必需命令: $c"
done
docker info >/dev/null 2>&1 || die "docker daemon 不可用"
docker inspect "$CONTAINER" >/dev/null 2>&1 || die "容器 $CONTAINER 不存在; 本脚本用于在役升级, 全新部署请用 run-higress-custom.sh"
[ -d "$DATA_DIR" ] || die "数据目录不存在: $DATA_DIR"
[ -f "$BACKUP_SH" ] || die "备份脚本不存在: $BACKUP_SH"

# 解析重建方式
if [ "$SKIP_BUILD" = 1 ]; then
  BUILD_MODE="skip-build(使用已有镜像)"
  docker image inspect "$TARGET_IMAGE" >/dev/null 2>&1 || die "--skip-build 但目标镜像不存在: $TARGET_IMAGE"
else
  if [ -z "$REBUILD_SCRIPT" ]; then
    for cand in "$OPS_DIR/hg_full_rebuild.sh" "/tmp/hg_full_rebuild.sh" "$OPS_DIR/build/hg_full_rebuild.sh"; do
      if [ -f "$cand" ]; then REBUILD_SCRIPT="$cand"; break; fi
    done
  fi
  if [ -n "$REBUILD_SCRIPT" ]; then
    [ -f "$REBUILD_SCRIPT" ] || die "REBUILD_SCRIPT 不存在: $REBUILD_SCRIPT"
    BUILD_MODE="rebuild-script"; BUILD_SCRIPT_USED="$REBUILD_SCRIPT"
    # hg_full_rebuild.sh 依赖 /tmp 下的前后端源码包, 提前失败优于构建中途失败
    if grep -q 'hg-backend.tar.gz' "$REBUILD_SCRIPT" 2>/dev/null && [ ! -f /tmp/hg-backend.tar.gz ]; then
      die "缺少 /tmp/hg-backend.tar.gz (hg_full_rebuild.sh 需要); 可先上传源码包, 或改用 --skip-build / docker build 模式"
    fi
    if grep -q 'hg-frontend-antd6.tar.gz' "$REBUILD_SCRIPT" 2>/dev/null && [ ! -f /tmp/hg-frontend-antd6.tar.gz ]; then
      die "缺少 /tmp/hg-frontend-antd6.tar.gz (hg_full_rebuild.sh 需要)"
    fi
  else
    [ -f "$BUILD_DIR/image/Dockerfile" ] || die "未找到重建脚本且 $BUILD_DIR/image/Dockerfile 不存在, 无法构建"
    BUILD_MODE="docker-build"; BUILD_SCRIPT_USED="$BUILD_DIR/image"
  fi
fi
log "预检通过: 构建方式=$BUILD_MODE ${BUILD_SCRIPT_USED}"

STAGE="backup"
pause_watchdog
log "--- 1/8 备份 (backup.sh) ---"
timeout "$BACKUP_TIMEOUT" bash "$BACKUP_SH" || die "备份脚本执行失败/超时"
BACKUP_ARCHIVE="$(ls -t "$BACKUP_DIR"/higress-*.tar.gz 2>/dev/null | head -1 || true)"
[ -n "$BACKUP_ARCHIVE" ] && [ -s "$BACKUP_ARCHIVE" ] || die "未找到有效备份归档 ($BACKUP_DIR/higress-*.tar.gz)"
log "备份归档: $BACKUP_ARCHIVE ($(du -h "$BACKUP_ARCHIVE" | awk '{print $1}'))"
docker inspect "$CONTAINER" > "$STATE_DIR/inspect-pre-$TS.json"

STAGE="record"
log "--- 2/8 记录当前镜像 digest 并固定回滚镜像 ---"
OLD_IMAGE_ID="$(docker inspect --format '{{.Image}}' "$CONTAINER")"
OLD_IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' "$CONTAINER")"
OLD_DIGEST="$(docker image inspect --format '{{join .RepoDigests ","}}' "$OLD_IMAGE_ID" 2>/dev/null || true)"
docker tag "$OLD_IMAGE_ID" "$ROLLBACK_TAG"
log "旧镜像: ref=$OLD_IMAGE_REF id=$OLD_IMAGE_ID digest=${OLD_DIGEST:-无(本地构建)}"
log "已固定回滚镜像: $ROLLBACK_TAG -> $OLD_IMAGE_ID"

STAGE="build"
log "--- 3/8 重建镜像 (超时 ${BUILD_TIMEOUT}s) ---"
t0=$SECONDS
if [ "$SKIP_BUILD" = 1 ]; then
  log "跳过重建, 使用已有镜像 $TARGET_IMAGE"
else
  if [ "$BUILD_MODE" = "rebuild-script" ]; then
    timeout --kill-after=30 "$BUILD_TIMEOUT" bash "$REBUILD_SCRIPT"
  else
    timeout --kill-after=30 "$BUILD_TIMEOUT" docker build -t "$REPO:$TAG" "$BUILD_DIR/image"
  fi
  # 重建脚本固定产出 $REPO:$TAG; 若目标镜像不同则 retag 对齐
  if [ "$TARGET_IMAGE" != "$REPO:$TAG" ]; then
    docker tag "$REPO:$TAG" "$TARGET_IMAGE"
    log "已将 $REPO:$TAG retag 为 $TARGET_IMAGE"
  fi
fi
BUILD_SECONDS=$((SECONDS - t0))
docker image inspect "$TARGET_IMAGE" >/dev/null 2>&1 || die "构建后目标镜像不存在: $TARGET_IMAGE"
NEW_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$TARGET_IMAGE")"
NEW_DIGEST="$(docker image inspect --format '{{join .RepoDigests ","}}' "$TARGET_IMAGE" 2>/dev/null || true)"
log "新镜像: id=$NEW_IMAGE_ID digest=${NEW_DIGEST:-无(本地构建)} (构建耗时 ${BUILD_SECONDS}s)"
if [ "$NEW_IMAGE_ID" = "$OLD_IMAGE_ID" ] && [ "$FORCE" != 1 ]; then
  log "镜像未变化 (新旧 Id 相同), 无需升级; 如需强制重部署请加 --force"
  finish_report "NO_CHANGE"
  exit 0
fi

STAGE="precheck"
log "--- 4/8 健康预检 (升级前当前服务必须健康) ---"
precheck_fail=0
if ! probe_gateway;    then log "WARN: 预检 gateway 未就绪";    precheck_fail=1; fi
if ! probe_console;    then log "WARN: 预检 console 非 200";    precheck_fail=1; fi
if ! probe_prometheus; then log "WARN: 预检 prometheus 未就绪"; precheck_fail=1; fi
avail_kb="$(df -Pk /var/lib/docker 2>/dev/null | awk 'NR==2{print $4}' || true)"
if [ -n "$avail_kb" ] && [ "$avail_kb" -lt "$MIN_FREE_KB" ]; then
  log "WARN: /var/lib/docker 剩余空间不足 2GB (${avail_kb}KB)"; precheck_fail=1
fi
if [ "$precheck_fail" = 1 ] && [ "$FORCE" != 1 ]; then
  die "健康预检未通过, 中止升级 (先修复当前服务, 或 --force 跳过)"
fi
log "健康预检通过"

STAGE="cutover"
log "--- 5/8 切换: stop/rm + run 新镜像 ---"
SWITCHED=1
stop_rm_container
run_container "$TARGET_IMAGE"

STAGE="probe"
log "--- 6/8 就绪探针轮询 (超时 ${READY_TIMEOUT}s, 间隔 ${PROBE_INTERVAL}s) ---"
t0=$SECONDS
if ! wait_ready "$READY_TIMEOUT" "新版本"; then
  PROBE_SECONDS=$((SECONDS - t0))
  do_rollback "新镜像就绪探针超时/失败" || true   # 结果由 FINAL_STATUS 区分, 避免 set -e 提前退出
  if [ "$FINAL_STATUS" = "ROLLED_BACK" ]; then exit 1; else exit 2; fi
fi
PROBE_SECONDS=$((SECONDS - t0))
log "新版本就绪 (轮询耗时 ${PROBE_SECONDS}s)"
docker inspect "$CONTAINER" > "$STATE_DIR/inspect-post-$TS.json" 2>/dev/null || true

STAGE="cleanup"
log "--- 7/8 清理旧镜像 ---"
cleanup_old_images

STAGE="done"
log "--- 8/8 输出升级报告 ---"
finish_report "SUCCESS"
log "升级成功: $CONTAINER 现运行 $TARGET_IMAGE ($NEW_IMAGE_ID)"
exit 0
