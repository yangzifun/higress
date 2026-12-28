#!/usr/bin/env bash
# =============================================================================
# apply-https.sh — Higress standalone HTTPS 强化一键应用(在网关 Docker 宿主机执行)
#
# 对象: higress-all-in-one-custom 容器(默认 higress-ai-gateway), 内嵌 apiserver
#       https://localhost:18443(仅容器内可达, 自动经 docker exec 访问; 若宿主机
#       可直连则直连)。全程 kubectl-free。
#
# 步骤:
#   1. 预检: apiserver 可达 / envoyfilters CRD 已注册 / 默认证书 Secret 存在 /
#      容器内 python3 可用 / run-higress-custom.sh 可定位
#   2. 备份 higress-config(JSON) 与 run 脚本到 $BACKUP_DIR
#   3. python urllib PUT higress-config:
#        mesh.defaultConfig.disableAlpnH2: false   (开启 ALPN h2)
#        mesh.mseIngressGlobalConfig.enableH3: true (开启 HTTP/3)
#        higress.downstream.http2.initialStreamWindowSize: 8388608 (8MiB)
#        higress.downstream.http2.initialConnectionWindowSize: 16777216 (16MiB)
#        (H2 流窗口=缓冲型 L7 过滤器(WAF 响应体检测)的额外缓冲上限;
#         64KiB 默认值会导致 >64KiB 响应 response_payload_too_large 断流)
#      仅文本级修改这两个键, 其余内容原样保留; 带 resourceVersion 乐观并发。
#   4. curl apiserver apply EnvoyFilter(create/replace):
#        hg-tls-default-cert(兜底证书) + hg-tls-ciphers(套件强化)
#      mTLS 模板不在自动应用范围(占位符需人工替换)。
#   5. run 脚本 sed 追加 -p 0.0.0.0:443:8443/udp (QUIC 必需)
#   6. 调用 run-higress-custom.sh 重建容器 → 就绪轮询 → h2/兜底握手门禁
#   7. 任一步失败 → 自动回滚: 恢复 configmap + 删除已应用 EnvoyFilter +
#      恢复 run 脚本 + 再次重建。备份与日志保留在 $BACKUP_DIR。
#
# 用法: bash apply-https.sh          (DRY_RUN=1 仅预检不改任何东西)
# 可覆盖环境变量:
#   CONTAINER NAMESPACE APISERVER SECRET_NAME RUN_SCRIPT BACKUP_DIR
#   READY_TIMEOUT(默认180s) REBUILD_TIMEOUT(默认300s) CURL_TIMEOUT(默认30s)
#   HOST_HTTP_PORT(80) HOST_HTTPS_PORT(443) SKIP_SECRET_CHECK(0) DRY_RUN(0)
# =============================================================================
set -euo pipefail

CONTAINER="${CONTAINER:-higress-ai-gateway}"
NAMESPACE="${NAMESPACE:-higress-system}"
APISERVER="${APISERVER:-https://localhost:18443}"
SECRET_NAME="${SECRET_NAME:-cert-ny5jx0l661p07m6p}"
RUN_SCRIPT="${RUN_SCRIPT:-}"
BACKUP_DIR="${BACKUP_DIR:-https-backup-$(date +%Y%m%d-%H%M%S)}"
READY_TIMEOUT="${READY_TIMEOUT:-180}"
REBUILD_TIMEOUT="${REBUILD_TIMEOUT:-300}"
CURL_TIMEOUT="${CURL_TIMEOUT:-30}"
HOST_HTTP_PORT="${HOST_HTTP_PORT:-80}"
HOST_HTTPS_PORT="${HOST_HTTPS_PORT:-443}"
SKIP_SECRET_CHECK="${SKIP_SECRET_CHECK:-0}"
DRY_RUN="${DRY_RUN:-0}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EF_DEFAULT_CERT="$SCRIPT_DIR/envoyfilter-default-cert.yaml"
EF_CIPHERS="$SCRIPT_DIR/envoyfilter-ciphers.yaml"
EF_BASE_PATH="/apis/networking.istio.io/v1alpha3/namespaces/$NAMESPACE/envoyfilters"
CM_PATH="/api/v1/namespaces/$NAMESPACE/configmaps/higress-config"

TS="$(date +%Y%m%d-%H%M%S)"
API_MODE=""                 # direct | docker
CHANGES_STARTED=0
ROLLED_BACK=0
RUN_SCRIPT_BACKUP=""
CM_BACKUP=""
APPLIED_EFS=()
TMP_DIR="$(mktemp -d)"

mkdir -p "$BACKUP_DIR"
LOG_FILE="$BACKUP_DIR/apply-https-$TS.log"
log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG_FILE"; }
die() { log "ERROR: $*"; exit 1; }

# --- apiserver 访问封装: 直连或 docker exec(容器内 localhost:18443) ----------
api_curl() {
  if [ "$API_MODE" = "direct" ]; then
    curl -sk --max-time "$CURL_TIMEOUT" "$@"
  else
    docker exec -i "$CONTAINER" curl -sk --max-time "$CURL_TIMEOUT" "$@"
  fi
}

# --- configmap 修改: python urllib GET→文本级改键→PUT(容器内/宿主机执行) -----
PY_PATCH=$(cat <<'PY'
import json, re, ssl, sys, urllib.request, urllib.error

base, ns = sys.argv[1], sys.argv[2]
ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE
url = base + "/api/v1/namespaces/" + ns + "/configmaps/higress-config"

def call(method, u, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(u, data=data, method=method,
        headers={"Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        sys.stderr.write("HTTP %s %s: %s\n" % (e.code, u, e.read().decode("utf-8", "replace")[:1500]))
        raise

def set_key(text, section, key, value):
    """在 YAML 文本中就地设置 section.key=value; 保留注释/缩进/其余内容。"""
    lines = text.split("\n")
    sec = re.compile(r"^(\s*)" + re.escape(section) + r":\s*(#.*)?$")
    inline = re.compile(r"^\s*" + re.escape(section) + r":\s*[^#\s]")
    idx, indent = None, ""
    for i, ln in enumerate(lines):
        m = sec.match(ln)
        if m:
            idx, indent = i, m.group(1)
            break
    if idx is None:
        if any(inline.match(ln) for ln in lines):
            raise SystemExit("section %s exists inline; edit manually" % section)
        return text.rstrip("\n") + "\n" + section + ":\n  " + key + ": " + value + "\n"
    end, child_indent = len(lines), None
    for j in range(idx + 1, len(lines)):
        ln = lines[j]
        if not ln.strip() or ln.lstrip().startswith("#"):
            continue
        cur = len(ln) - len(ln.lstrip())
        if cur <= len(indent):
            end = j
            break
        if child_indent is None:
            child_indent = " " * cur
    if child_indent is None:
        child_indent = indent + "  "
    kre = re.compile(r"^(\s*)" + re.escape(key) + r":\s*[^#]*(#.*)?$")
    for j in range(idx + 1, end):
        m = kre.match(lines[j])
        if m and len(m.group(1)) > len(indent):
            tail = ("  " + m.group(2)) if m.group(2) else ""
            lines[j] = m.group(1) + key + ": " + value + tail
            return "\n".join(lines)
    lines.insert(idx + 1, child_indent + key + ": " + value)
    return "\n".join(lines)

cm = call("GET", url)
data = cm.setdefault("data", {})
mesh = data.get("mesh")
if mesh is None:
    raise SystemExit("higress-config has no data.mesh key; check ConfigMap structure")
new = set_key(mesh, "defaultConfig", "disableAlpnH2", "false")
new = set_key(new, "mseIngressGlobalConfig", "enableH3", "true")
hig = data.get("higress")
if hig is None:
    raise SystemExit("higress-config has no data.higress key; check ConfigMap structure")
newh = set_key(hig, "http2", "initialStreamWindowSize", "8388608")
newh = set_key(newh, "http2", "initialConnectionWindowSize", "16777216")
try:
    import yaml  # 有 PyYAML 则顺带做语法校验, 没有也不阻塞
    yaml.safe_load(new)
    yaml.safe_load(newh)
except ImportError:
    pass
if new == mesh and newh == hig:
    print("configmap already in target state; skip PUT")
else:
    data["mesh"] = new
    data["higress"] = newh
    for attempt in range(2):
        try:
            call("PUT", url, cm)
            break
        except urllib.error.HTTPError as e:
            if e.code == 409 and attempt == 0:
                cm = call("GET", url)
                cm.setdefault("data", {})["mesh"] = new
                cm["data"]["higress"] = newh
                continue
            raise
    print("PUT ok")
for ln in new.split("\n"):
    if re.search(r"disableAlpnH2|enableH3", ln):
        print("  " + ln.strip())
for ln in newh.split("\n"):
    if re.search(r"initialStreamWindowSize|initialConnectionWindowSize", ln):
        print("  " + ln.strip())
PY
)

# --- configmap 回滚: 从 stdin 读备份 JSON, 取最新 resourceVersion 后 PUT -----
PY_RESTORE=$(cat <<'PY'
import json, ssl, sys, urllib.request, urllib.error

base, ns = sys.argv[1], sys.argv[2]
ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE
url = base + "/api/v1/namespaces/" + ns + "/configmaps/higress-config"

def call(method, u, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(u, data=data, method=method,
        headers={"Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        sys.stderr.write("HTTP %s %s: %s\n" % (e.code, u, e.read().decode("utf-8", "replace")[:1500]))
        raise

backup = json.load(sys.stdin)
try:
    cur = call("GET", url)
    backup["metadata"]["resourceVersion"] = cur["metadata"]["resourceVersion"]
    call("PUT", url, backup)
except urllib.error.HTTPError as e:
    if e.code == 404:
        backup["metadata"].pop("resourceVersion", None)
        call("POST", base + "/api/v1/namespaces/" + ns + "/configmaps", backup)
    else:
        raise
print("configmap restored from backup")
PY
)

run_py() {  # run_py <program> [args...] — 在 apiserver 可达的一侧执行 python
  if [ "$API_MODE" = "direct" ]; then
    python3 -c "$1" "${@:2}"
  else
    docker exec -i "$CONTAINER" python3 -c "$1" "${@:2}"
  fi
}

# --- YAML→JSON(优先宿主机 PyYAML, 其次容器内; 都没有则回退 application/yaml) --
yaml_to_json() {
  if python3 -c 'import yaml' >/dev/null 2>&1; then
    python3 -c 'import json,sys,yaml; json.dump(yaml.safe_load(open(sys.argv[1], encoding="utf-8")), sys.stdout)' "$1"
  elif docker exec "$CONTAINER" python3 -c 'import yaml' >/dev/null 2>&1; then
    docker exec -i "$CONTAINER" python3 -c 'import json,sys,yaml; json.dump(yaml.safe_load(sys.stdin), sys.stdout)' < "$1"
  else
    return 1
  fi
}

# --- EnvoyFilter create/replace ----------------------------------------------
apply_ef() {  # apply_ef <yaml文件> <资源名>
  local file="$1" name="$2" body="$TMP_DIR/body" ct code rv
  if yaml_to_json "$file" > "$body" 2>/dev/null; then
    ct="application/json"
  else
    cp "$file" "$body"
    ct="application/yaml"
    log "NOTE: 无 PyYAML, 以 application/yaml 原文提交 $name"
  fi
  code=$(api_curl -o "$TMP_DIR/resp" -w '%{http_code}' -X POST \
    -H "Content-Type: $ct" --data-binary @- "$APISERVER$EF_BASE_PATH" < "$body" || true)
  if [ "$code" = "200" ] || [ "$code" = "201" ]; then
    log "EnvoyFilter $name created (HTTP $code)"
  elif [ "$code" = "409" ]; then
    rv=$(api_curl "$APISERVER$EF_BASE_PATH/$name" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["metadata"]["resourceVersion"])')
    if [ "$ct" = "application/json" ]; then
      python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); d["metadata"]["resourceVersion"]=sys.argv[2]; json.dump(d, open(sys.argv[3],"w"))' \
        "$body" "$rv" "$TMP_DIR/put"
    else
      awk -v rv="$rv" '{print} /^metadata:$/ && !done {print "  resourceVersion: \"" rv "\""; done=1}' \
        "$body" > "$TMP_DIR/put"
    fi
    code=$(api_curl -o "$TMP_DIR/resp" -w '%{http_code}' -X PUT \
      -H "Content-Type: $ct" --data-binary @- "$APISERVER$EF_BASE_PATH/$name" < "$TMP_DIR/put" || true)
    if [ "$code" != "200" ]; then
      cat "$TMP_DIR/resp" | tee -a "$LOG_FILE"
      die "replace EnvoyFilter $name failed (HTTP $code)"
    fi
    log "EnvoyFilter $name replaced (resourceVersion=$rv)"
  else
    cat "$TMP_DIR/resp" | tee -a "$LOG_FILE"
    die "create EnvoyFilter $name failed (HTTP $code)"
  fi
  APPLIED_EFS+=("$name")
}

find_run_script() {
  local c
  if [ -n "$RUN_SCRIPT" ]; then
    [ -f "$RUN_SCRIPT" ] && { printf '%s' "$RUN_SCRIPT"; return 0; }
    return 1
  fi
  for c in "./run-higress-custom.sh" "${HOME:-/root}/run-higress-custom.sh" \
           /home/*/higress/run-higress-custom.sh /home/*/run-higress-custom.sh \
           /opt/higress/run-higress-custom.sh; do
    [ -f "$c" ] && { printf '%s' "$c"; return 0; }
  done
  return 1
}

rebuild_container() {
  if command -v timeout >/dev/null 2>&1; then
    timeout "$REBUILD_TIMEOUT" bash "$RUN_SCRIPT" 2>&1 | tee -a "$LOG_FILE"
  else
    bash "$RUN_SCRIPT" 2>&1 | tee -a "$LOG_FILE"
  fi
}

wait_ready() {  # 容器 Running 且宿主 HTTP 端口有任意 HTTP 响应(含404)即视为就绪
  local deadline=$((SECONDS + READY_TIMEOUT)) running code
  while [ "$SECONDS" -lt "$deadline" ]; do
    running=$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 \
      "http://127.0.0.1:$HOST_HTTP_PORT/" 2>/dev/null || true)
    if [ "$running" = "true" ] && [ -n "$code" ] && [ "$code" != "000" ]; then
      log "gateway ready (container running, http://127.0.0.1:$HOST_HTTP_PORT -> HTTP $code)"
      return 0
    fi
    sleep 3
  done
  return 1
}

gate_h2() {  # 无 SNI 直连 https://127.0.0.1 → 兜底证书 + ALPN h2 双重门禁
  local deadline=$((SECONDS + 60)) ver
  while [ "$SECONDS" -lt "$deadline" ]; do
    ver=$(curl -sk --http2 --max-time 5 -o /dev/null -w '%{http_version}' \
      "https://127.0.0.1:$HOST_HTTPS_PORT/" 2>/dev/null || true)
    if [ "$ver" = "2" ]; then
      log "gate OK: 未知/无 SNI 兜底握手成功且 ALPN 协商 h2 (http_version=$ver)"
      return 0
    fi
    sleep 3
  done
  log "gate failed: https://127.0.0.1:$HOST_HTTPS_PORT 未协商 h2 (最后 http_version='${ver:-}')"
  return 1
}

rollback() {
  [ "$ROLLED_BACK" = "0" ] || return 0
  ROLLED_BACK=1
  log "!!! ROLLBACK start"
  local n
  for n in ${APPLIED_EFS[@]+"${APPLIED_EFS[@]}"}; do
    api_curl -o /dev/null -w "rollback delete EnvoyFilter $n: HTTP %{http_code}\n" \
      -X DELETE "$APISERVER$EF_BASE_PATH/$n" 2>&1 | tee -a "$LOG_FILE" || true
  done
  if [ -n "$CM_BACKUP" ] && [ -f "$CM_BACKUP" ]; then
    if run_py "$PY_RESTORE" "$APISERVER" "$NAMESPACE" < "$CM_BACKUP" 2>&1 | tee -a "$LOG_FILE"; then
      log "configmap restored"
    else
      log "WARN: configmap 恢复失败, 请手工恢复: $CM_BACKUP"
    fi
  fi
  if [ -n "$RUN_SCRIPT_BACKUP" ] && [ -f "$RUN_SCRIPT_BACKUP" ] && [ -n "$RUN_SCRIPT" ]; then
    cp "$RUN_SCRIPT_BACKUP" "$RUN_SCRIPT" || log "WARN: run 脚本恢复失败"
  fi
  if [ -n "$RUN_SCRIPT" ] && [ -f "$RUN_SCRIPT" ]; then
    rebuild_container || log "WARN: 回滚重建失败, 请手工执行: bash $RUN_SCRIPT"
    wait_ready || log "WARN: 回滚后就绪超时, 请手工检查容器"
  fi
  log "!!! ROLLBACK done (备份/日志保留在 $BACKUP_DIR)"
}

on_exit() {
  local rc=$?
  trap - EXIT
  if [ "$rc" -ne 0 ] && [ "$CHANGES_STARTED" = "1" ] && [ "$ROLLED_BACK" = "0" ]; then
    rollback || true
  fi
  rm -rf "$TMP_DIR"
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ============================ 1. 预检 ========================================
log "=== apply-https start (container=$CONTAINER ns=$NAMESPACE apiserver=$APISERVER) ==="
command -v curl >/dev/null 2>&1 || die "缺少 curl"
command -v python3 >/dev/null 2>&1 || die "缺少 python3(宿主机)"
command -v docker >/dev/null 2>&1 || die "缺少 docker"
[ -f "$EF_DEFAULT_CERT" ] || die "缺少 $EF_DEFAULT_CERT"
[ -f "$EF_CIPHERS" ] || die "缺少 $EF_CIPHERS"
docker inspect "$CONTAINER" >/dev/null 2>&1 || die "容器 $CONTAINER 不存在"

if curl -sk --max-time 5 "$APISERVER/apis" >/dev/null 2>&1; then
  API_MODE="direct"
elif docker exec "$CONTAINER" curl -sk --max-time 5 "$APISERVER/apis" >/dev/null 2>&1; then
  API_MODE="docker"
else
  die "apiserver 不可达(直连与 docker exec 均失败): $APISERVER"
fi
log "apiserver access mode: $API_MODE"

api_curl "$APISERVER/apis/networking.istio.io/v1alpha3" > "$TMP_DIR/discovery"
grep -q 'envoyfilters' "$TMP_DIR/discovery" \
  || die "envoyfilters CRD 未注册(networking.istio.io/v1alpha3)"
log "envoyfilters CRD registered"

if [ "$API_MODE" = "docker" ]; then
  docker exec "$CONTAINER" python3 -V >/dev/null 2>&1 \
    || die "容器内无 python3, 无法执行 urllib PUT"
fi

secret_code=$(api_curl -o /dev/null -w '%{http_code}' \
  "$APISERVER/api/v1/namespaces/$NAMESPACE/secrets/$SECRET_NAME" || true)
if [ "$secret_code" != "200" ]; then
  if [ "$SKIP_SECRET_CHECK" = "1" ]; then
    log "WARN: secret $SECRET_NAME 检查失败(HTTP $secret_code), SKIP_SECRET_CHECK=1 继续"
  else
    die "默认证书 secret $SECRET_NAME 不存在或不可读(HTTP $secret_code); 可 SKIP_SECRET_CHECK=1 跳过"
  fi
else
  log "default cert secret $SECRET_NAME exists"
fi

RUN_SCRIPT="$(find_run_script)" \
  || die "未找到 run-higress-custom.sh; 请设置 RUN_SCRIPT=/path/to/run-higress-custom.sh"
log "run script: $RUN_SCRIPT"

if [ "$DRY_RUN" = "1" ]; then
  log "DRY_RUN=1: 预检通过。将执行: configmap PUT(disableAlpnH2=false/enableH3=true) + apply ${EF_DEFAULT_CERT##*/} ${EF_CIPHERS##*/} + UDP 443 映射 + 重建容器。未做任何变更。"
  exit 0
fi

# ============================ 2. 备份 ========================================
CHANGES_STARTED=1
CM_BACKUP="$BACKUP_DIR/higress-config.$TS.json"
api_curl "$APISERVER$CM_PATH" > "$CM_BACKUP"
python3 -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$CM_BACKUP" \
  || die "higress-config 备份不是合法 JSON"
log "configmap backed up: $CM_BACKUP"
RUN_SCRIPT_BACKUP="$BACKUP_DIR/run-higress-custom.$TS.sh"
cp "$RUN_SCRIPT" "$RUN_SCRIPT_BACKUP"
log "run script backed up: $RUN_SCRIPT_BACKUP"

# ============================ 3. 修改 configmap ==============================
log "patching higress-config via python urllib PUT (disableAlpnH2=false, enableH3=true, h2 windows 8/16MiB)"
run_py "$PY_PATCH" "$APISERVER" "$NAMESPACE" 2>&1 | tee -a "$LOG_FILE"

# ============================ 4. apply EnvoyFilter ===========================
apply_ef "$EF_DEFAULT_CERT" "hg-tls-default-cert"
apply_ef "$EF_CIPHERS" "hg-tls-ciphers"

# ============================ 5. run 脚本加 UDP 443 ==========================
if grep -q '443:8443/udp' "$RUN_SCRIPT"; then
  log "UDP 443 映射已存在, 跳过"
elif grep -q '443:8443/tcp' "$RUN_SCRIPT"; then
  sed -i 's|443:8443/tcp|443:8443/tcp -p 0.0.0.0:443:8443/udp|' "$RUN_SCRIPT"
  grep -q '443:8443/udp' "$RUN_SCRIPT" || die "sed 追加 UDP 映射失败"
  log "added -p 0.0.0.0:443:8443/udp to $RUN_SCRIPT"
else
  die "$RUN_SCRIPT 未找到 443:8443/tcp 映射; 请手工追加 '-p 0.0.0.0:443:8443/udp' 后重试"
fi

# ============================ 6. 重建 + 就绪 + 门禁 ==========================
log "rebuilding container via $RUN_SCRIPT"
rebuild_container
wait_ready || die "网关 ${READY_TIMEOUT}s 内未就绪"
curl_features=$(curl -V 2>/dev/null || true)
case "$curl_features" in
  *HTTP2*) gate_h2 || die "h2/兜底握手门禁失败";;
  *) log "WARN: 本机 curl 不支持 HTTP/2, 跳过 h2 门禁; 请用 verify-https.sh 在支持的客户端验收";;
esac

log "=== apply-https SUCCESS ==="
log "已生效: ALPN h2 + HTTP/3(需防火墙放行 UDP 443) + 默认证书兜底 + TLS1.2/1.3 套件强化 + H2 流窗口 8MiB(大响应缓冲)"
log "下一步: bash $SCRIPT_DIR/verify-https.sh <域名> 127.0.0.1 443"
log "备份/日志: $BACKUP_DIR ; 回滚见 README.md"
exit 0
