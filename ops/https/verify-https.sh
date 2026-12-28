#!/usr/bin/env bash
# =============================================================================
# verify-https.sh — Higress HTTPS 强化验收(在网关宿主机或可达目标机的客户端执行)
#
# 用法: bash verify-https.sh <域名> [IP] [端口]
#   例: bash verify-https.sh www.example.com 127.0.0.1 443
#   域名也可经 VERIFY_DOMAIN 环境变量提供。
#
# 检查项:
#   1. curl --http2 --resolve 域名:443:IP → http_version=2 (ALPN h2)
#   2. openssl s_client -alpn h2 → "ALPN protocol: h2" + 协商协议/套件
#   3. 未知 SNI(unknown-sni.invalid) 与无 SNI(直接 IP) → 默认证书兜底握手成功
#   4. TLS1.2 可握手 / TLS1.1 被拒(客户端受限时 SKIP)
#   5. curl --http3(客户端支持时) → http_version=3; 依赖 enableH3 + UDP 443 映射
#   6. HSTS 响应头(缺失为 WARN: 需 transformer 插件/路由级配置, 网关不自动添加)
#   7. testssl.sh 深度扫描(可选, 见文末提示)
#
# 输出: 控制台 + 报告文件 verify-https-report-<时间戳>.txt(REPORT 可覆盖)
# 退出码: 0=无 FAIL; 1=存在 FAIL; 2=参数/依赖错误
# =============================================================================
set -uo pipefail

DOMAIN="${1:-${VERIFY_DOMAIN:-}}"
IP="${2:-127.0.0.1}"
PORT="${3:-443}"
MAXTIME="${MAXTIME:-10}"
REPORT="${REPORT:-verify-https-report-$(date +%Y%m%d-%H%M%S).txt}"

if [ -z "$DOMAIN" ]; then
  echo "用法: bash verify-https.sh <域名> [IP] [端口]   例: bash verify-https.sh www.example.com 127.0.0.1 443" >&2
  exit 2
fi

PASS=0; FAIL=0; WARN=0; SKIP=0
log() { printf '%s\n' "$*" | tee -a "$REPORT"; }
record() {
  local s="$1"; shift
  case "$s" in
    PASS) PASS=$((PASS+1));; FAIL) FAIL=$((FAIL+1));;
    WARN) WARN=$((WARN+1));; SKIP) SKIP=$((SKIP+1));;
  esac
  log "[$s] $*"
}
run_to() {
  if command -v timeout >/dev/null 2>&1; then timeout "$MAXTIME" "$@"; else "$@"; fi
}

log "=== Higress HTTPS 验收: domain=$DOMAIN ip=$IP port=$PORT  $(date '+%F %T') ==="

command -v curl >/dev/null 2>&1 || { log "[FAIL] 缺少 curl, 无法验收"; exit 2; }
HAVE_OPENSSL=1
command -v openssl >/dev/null 2>&1 || HAVE_OPENSSL=0

# --- 1. HTTP/2 (curl --http2 + --resolve) -------------------------------------
vercode=$(curl -sk --http2 --resolve "$DOMAIN:$PORT:$IP" --max-time "$MAXTIME" \
  -o /dev/null -w '%{http_version} %{http_code}' "https://$DOMAIN:$PORT/" 2>/dev/null || true)
ver="${vercode%% *}"; code="${vercode##* }"
if [ "$ver" = "2" ]; then
  record PASS "HTTP/2 协商成功 (curl --http2, http_version=$ver, status=$code)"
else
  record FAIL "HTTP/2 未协商 (http_version='${ver:-}' status='${code:-}'); 检查 mesh.defaultConfig.disableAlpnH2=false 是否生效"
fi

# --- 2. openssl ALPN h2 --------------------------------------------------------
if [ "$HAVE_OPENSSL" = "1" ]; then
  out=$(run_to openssl s_client -connect "$IP:$PORT" -servername "$DOMAIN" -alpn h2 </dev/null 2>/dev/null || true)
  if printf '%s' "$out" | grep -q 'ALPN protocol: h2'; then
    record PASS "openssl s_client -alpn h2 → ALPN protocol: h2"
  else
    record FAIL "openssl ALPN 未协商 h2 (输出无 'ALPN protocol: h2')"
  fi
  proto=$(printf '%s\n' "$out" | grep -E 'Protocol[[:space:]]*:' | head -1 | sed 's/.*:[[:space:]]*//')
  cipher=$(printf '%s\n' "$out" | grep -E 'Cipher is|Cipher[[:space:]]*:' | head -1 | sed 's/^[[:space:]]*//')
  log "      协商信息: ${proto:-unknown} | ${cipher:-unknown}"
else
  record SKIP "缺少 openssl, 跳过 ALPN/兜底/TLS 版本检查"
fi

# --- 3. 未知 SNI / 无 SNI 兜底握手 ---------------------------------------------
if [ "$HAVE_OPENSSL" = "1" ]; then
  out=$(run_to openssl s_client -connect "$IP:$PORT" -servername "unknown-sni.invalid" -alpn h2 </dev/null 2>/dev/null || true)
  if printf '%s' "$out" | grep -q 'BEGIN CERTIFICATE' \
     && ! printf '%s' "$out" | grep -qiE 'handshake failure|ssl alert|sslv3 alert'; then
    subj=$(printf '%s\n' "$out" | openssl x509 -noout -subject 2>/dev/null | head -1 || true)
    record PASS "未知 SNI 兜底握手成功 (默认证书: ${subj:-subject unknown})"
  else
    record FAIL "未知 SNI 握手失败; 检查 hg-tls-default-cert 是否生效(config_dump/监听器是否被 NACK)"
  fi
  out=$(run_to openssl s_client -connect "$IP:$PORT" -alpn h2 </dev/null 2>/dev/null || true)
  if printf '%s' "$out" | grep -q 'BEGIN CERTIFICATE' \
     && ! printf '%s' "$out" | grep -qiE 'handshake failure|ssl alert|sslv3 alert'; then
    record PASS "无 SNI(直接 IP)兜底握手成功"
  else
    record FAIL "无 SNI(直接 IP)握手失败; 默认证书兜底未生效"
  fi

  # --- 4. TLS 版本边界: 1.2 应通过, 1.1 应被拒 ----------------------------------
  out=$(run_to openssl s_client -connect "$IP:$PORT" -servername "$DOMAIN" -tls1_2 </dev/null 2>/dev/null || true)
  if printf '%s' "$out" | grep -q 'BEGIN CERTIFICATE'; then
    record PASS "TLSv1.2 握手成功"
  else
    record FAIL "TLSv1.2 握手失败(不应发生)"
  fi
  out=$(run_to openssl s_client -connect "$IP:$PORT" -servername "$DOMAIN" -tls1_1 \
        -cipher 'DEFAULT@SECLEVEL=0' </dev/null 2>&1 || true)
  if printf '%s' "$out" | grep -qiE 'no protocols available|unknown option|unsupported protocol|no cipher'; then
    record SKIP "客户端 openssl 无法发起 TLSv1.1(客户端限制, 非服务端结论); 可用 testssl.sh 复核"
  elif printf '%s' "$out" | grep -q 'BEGIN CERTIFICATE'; then
    record FAIL "TLSv1.1 被接受(应拒绝); 检查 tls_minimum_protocol_version=TLSv1_2"
  else
    record PASS "TLSv1.1 被拒绝"
  fi
fi

# --- 5. HTTP/3 (QUIC, 依赖 UDP 端口映射) ---------------------------------------
curl_features=$(curl -V 2>/dev/null || true)
curl_help=$(curl --help all 2>/dev/null || true)
case "$curl_features" in
*HTTP3*)
  H3FLAG="--http3"
  case "$curl_help" in *--http3-only*) H3FLAG="--http3-only";; esac
  ver=$(curl -sk "$H3FLAG" --resolve "$DOMAIN:$PORT:$IP" --max-time "$MAXTIME" \
    -o /dev/null -w '%{http_version}' "https://$DOMAIN:$PORT/" 2>/dev/null || true)
  if [ "$ver" = "3" ]; then
    record PASS "HTTP/3 (QUIC) 协商成功 (http_version=3)"
  else
    record FAIL "HTTP/3 失败 (http_version='${ver:-}'); 检查 enableH3=true、run 脚本 -p 443:8443/udp、防火墙 UDP $PORT"
  fi
  ;;
*)
  record SKIP "本机 curl 无 HTTP/3 支持; 换用支持 QUIC 的 curl 或 testssl.sh 验收"
  ;;
esac

# --- 6. HSTS 响应头 -------------------------------------------------------------
headers=$(curl -sk --http2 --resolve "$DOMAIN:$PORT:$IP" --max-time "$MAXTIME" \
  -D - -o /dev/null "https://$DOMAIN:$PORT/" 2>/dev/null || true)
hsts=$(printf '%s\n' "$headers" | grep -i '^strict-transport-security:' | head -1 | tr -d '\r')
if [ -n "$hsts" ]; then
  record PASS "HSTS: $hsts"
else
  record WARN "无 HSTS 头; 需经 transformer 插件添加 Strict-Transport-Security: max-age=31536000; includeSubDomains (网关默认不加; 若已配置请对真实路由路径复核)"
fi

# --- 7. 可选深度扫描(手工执行) ---------------------------------------------------
# testssl.sh 全面检查协议/套件/漏洞(需自行安装):
#   testssl.sh --severity HIGH --color 0 "$DOMAIN:$PORT"
#   testssl.sh --ip "$IP" --severity HIGH "$DOMAIN:$PORT"   # 等效 --resolve
log "[INFO] 可选: testssl.sh --severity HIGH $DOMAIN:$PORT (深度协议/套件/漏洞扫描)"

log "=== 汇总: PASS=$PASS FAIL=$FAIL WARN=$WARN SKIP=$SKIP ; 报告: $REPORT ==="
if [ "$FAIL" -gt 0 ]; then exit 1; fi
exit 0
