# Higress HTTPS 强化 — EnvoyFilter 模板与应用/验证脚本

适用对象：standalone all-in-one 定制网关 `higress-all-in-one-custom:2.2.8-adc.1`
（容器 `higress-ai-gateway`，宿主 443→8443 / 80→8080）。
内嵌 apiserver `https://localhost:18443` **仅容器内可达**（经 `docker exec` 访问，
匿名 `-k`，与既有 `_tmp/hg_waf_putlabel.sh` 同一模式）；已注册
`networking.istio.io/v1alpha3` **envoyfilters** CRD（destinationrules 未注册，本方案不使用）。

本目录只新增运维模板/脚本：**不改 higress-console 源码、不构建镜像、不提交 git、
不在本地执行服务器操作**。所有脚本在网关 Docker 宿主机上以 `bash <脚本>` 运行。

## 文件清单

| 文件 | 用途 |
|---|---|
| `envoyfilter-default-cert.yaml` | `hg-tls-default-cert`：给 `0.0.0.0_8443` ADD 一条**无 filter_chain_match** 的默认 chain，SDS 引用 `kubernetes://cert-ny5jx0l661p07m6p`，未知/无 SNI 兜底握手成功（兜底路由返回固定 404，可换 RDS，见文件内注释） |
| `envoyfilter-ciphers.yaml` | `hg-tls-ciphers`：MERGE 8443 全部 chain 的 `tls_params`——6 个 ECDHE+AEAD 套件、TLS 最小 1.2 / 最大 1.3；session ticket keys 注释可选 |
| `envoyfilter-mtls-template.yaml` | per-domain mTLS 模板（`server_names=[<domain>]` + `require_client_certificate=true` + CA 占位 `<CA_SECRET>`）。**占位符未替换前禁止 apply**，apply 脚本不会应用它 |
| `apply-https.sh` | 一键应用：预检→备份→python urllib PUT configmap→curl apply EnvoyFilter(create/replace)→run 脚本加 UDP 443→重建容器→就绪轮询+h2 门禁→失败自动回滚 |
| `verify-https.sh` | 验收：h2/ALPN/未知 SNI 兜底/TLS 版本边界/HTTP3/HSTS，输出 PASS/FAIL/WARN/SKIP 报告文件 |
| `README.md` | 本文档 |

## 原理与关键设计

- **applyTo 枚举**：Istio EnvoyFilter 只有 `LISTENER / FILTER_CHAIN / NETWORK_FILTER /
  HTTP_FILTER / ROUTE_CONFIGURATION / VIRTUAL_HOST / HTTP_ROUTE / CLUSTER /
  EXTENSION_CONFIG / BOOTSTRAP` 等，**没有 LISTENER_FILTER_CHAIN**。本方案统一用
  `FILTER_CHAIN` + `match.listener.name: 0.0.0.0_8443`（`context: GATEWAY`），
  兜底/mTLS 用 `ADD`，套件强化用 `MERGE`。
- **兜底 chain**：Envoy 按最具体匹配选 chain，空 `filter_chain_match` 即默认 chain，
  未知 SNI 不再被拒。证书走网关既有 SDS 通道（bootstrap 静态集群 `sds-grpc`，
  istio-agent 读取 higress-system 下 `kubernetes.io/tls` secret 的 `tls.crt/tls.key`）。
  若 SDS 不可用，文件内注释提供 `/etc/certs/cert-chain.pem + key.pem` 文件方案
  （需 run 脚本挂载 secret 目录，轮换需重建，故默认 SDS）。
- **MERGE 语义**：只覆盖 `tls_params`（重复字段整体替换、嵌套消息递归合并），
  不动各 chain 的 SDS 证书/ALPN/validation_context → 现网 SNI 多证书不受影响。
- **priority 顺序**：兜底=10 → mTLS=15 → 套件=20（升序执行），保证套件 MERGE
  覆盖所有已 ADD 的 chain。
- **configmap 开关位置**（higress-config 的 `mesh` 键，YAML 文本）：
  `defaultConfig.disableAlpnH2: false`（ALPN h2）、
  `mseIngressGlobalConfig.enableH3: true`（HTTP/3）。脚本用 python 文本级就地改键，
  保留注释与其余内容，带 resourceVersion 乐观并发，409 自动重试。

## 启用顺序

1. **预检**（可先 `DRY_RUN=1 bash apply-https.sh` 只做预检）：
   - 容器运行、apiserver 可达、envoyfilters CRD 已注册；
   - secret `cert-ny5jx0l661p07m6p` 存在（`SKIP_SECRET_CHECK=1` 可跳过）；
   - 8443 现有 chain 均带 SNI 匹配、无空 match chain（否则兜底 ADD 会重复）：
     `docker exec higress-ai-gateway curl -s localhost:15000/config_dump | grep -B2 -A6 filter_chain_match`；
   - 定位 run 脚本（默认自动搜索，找不到时 `RUN_SCRIPT=/path/to/run-higress-custom.sh`）。
2. **应用**：`bash apply-https.sh`
   内部顺序：备份 configmap+run 脚本 → PUT configmap → apply 两个 EnvoyFilter →
   sed 追加 `-p 0.0.0.0:443:8443/udp` → 调 run-higress-custom.sh 重建 →
   就绪轮询（HTTP 80 有响应）→ 门禁（`curl --http2 https://127.0.0.1/` 须 ver=2，
   同时验证兜底握手与 ALPN）。任一步失败自动回滚。
3. **验收**：`bash verify-https.sh <域名> 127.0.0.1 443`
   预期：h2 PASS、ALPN h2 PASS、未知/无 SNI 兜底 PASS、TLS1.2 PASS、TLS1.1 拒、
   HTTP3 PASS（客户端支持时）、HSTS 视配置 PASS/WARN。报告落盘
   `verify-https-report-<时间戳>.txt`。
4. **HSTS**（verify 中为 WARN 时）：经 transformer 插件（全局/域名实例）添加响应头
   `Strict-Transport-Security: max-age=31536000; includeSubDomains`，不在本目录脚本范围。
5. **mTLS 按需**（见下节）。

常用覆盖变量：`CONTAINER NAMESPACE APISERVER SECRET_NAME RUN_SCRIPT BACKUP_DIR
READY_TIMEOUT REBUILD_TIMEOUT CURL_TIMEOUT HOST_HTTP_PORT HOST_HTTPS_PORT
SKIP_SECRET_CHECK DRY_RUN`。

## 回滚

- **自动**：apply 脚本 `set -euo pipefail` + `trap EXIT/INT/TERM`，变更后任一步失败
  即回滚：删除已应用的 EnvoyFilter → 用备份 PUT 恢复 configmap（取最新
  resourceVersion）→ 恢复 run 脚本 → 再次重建并轮询就绪。备份与日志保留在
  `https-backup-<时间戳>/`。
- **手工**（与自动等价）：
  ```bash
  C=higress-ai-gateway; B=https-backup-<时间戳>
  docker exec $C curl -sk -X DELETE https://localhost:18443/apis/networking.istio.io/v1alpha3/namespaces/higress-system/envoyfilters/hg-tls-default-cert
  docker exec $C curl -sk -X DELETE https://localhost:18443/apis/networking.istio.io/v1alpha3/namespaces/higress-system/envoyfilters/hg-tls-ciphers
  # configmap：取备份 JSON，GET 最新 resourceVersion 写回后 PUT（参照脚本 PY_RESTORE）
  cp $B/run-higress-custom.*.sh /path/to/run-higress-custom.sh   # 去掉 UDP 映射
  bash /path/to/run-higress-custom.sh                            # 重建
  ```
- 仅回滚协议开关（保留兜底证书）：把 `mesh.defaultConfig.disableAlpnH2` 改回 `true`、
  `mseIngressGlobalConfig.enableH3` 改回 `false` 即可，无需删 EnvoyFilter。

## mTLS（按需 per-domain）

1. 准备客户端 CA secret：higress-system 下 **Opaque** 类型、键 **`ca.crt`**（PEM）。
   kubectl-free 时经 apiserver `POST /api/v1/namespaces/higress-system/secrets`。
2. 复制 `envoyfilter-mtls-template.yaml` 为 `envoyfilter-mtls-<domain-slug>.yaml`，
   替换 `<domain-slug>`、`<domain>`、`<CA_SECRET>`、`<ROUTE_CONFIG_NAME>`
   （路由名查询：`docker exec higress-ai-gateway curl -s localhost:15000/config_dump |
   grep -o '"route_config_name": *"[^"]*"' | sort -u`）。
3. 经 apiserver apply（参照 apply-https.sh 的 `apply_ef`），先灰度验证：
   无客户端证书应被拒、带证书应通。
4. **风险**：`require_client_certificate=true` 拒绝所有无证客户端；若该域名已有
   Ingress TLS 生成的同 SNI chain，再 ADD 相同 `server_names` 会造成重复匹配，
   可能导致整个 listener 被 Envoy 拒绝（全站 HTTPS 中断）。启用前必须用
   config_dump 确认该 SNI 无现有 chain，或先移除该域名 Ingress 的 TLS 配置。

## QUIC / HTTP3 的 UDP 依赖

- `enableH3: true` 只让网关生成 QUIC listener；**外部可达必须**有
  `-p 0.0.0.0:443:8443/udp` 端口映射（apply 脚本自动 sed 追加）+ 防火墙放行
  UDP 443（内网/按需公网）。
- 客户端需支持 HTTP/3（`curl -V` 含 HTTP3）；浏览器经 Alt-Svc 协商，失败自动回退 TCP。
- 已知兼容性：个别版本 WAF 插件对 QUIC 请求误判 403
  （[higress#3850](https://github.com/higress-group/higress/issues/3850)）。
  若 H3 请求被 WAF 拦截而 TCP 正常，先核对插件版本/临时对该域名关 WAF 验证。

## 故障排查

| 现象 | 排查 |
|---|---|
| 兜底握手仍失败 | EnvoyFilter 是否被 pilot 接受：`docker exec higress-ai-gateway curl -s localhost:15000/config_dump | grep hg-default-fallback`；secret 名/命名空间/类型是否正确；listener 是否因重复 chain 被 NACK（看 gateway 日志） |
| h2 未协商 | configmap `mesh.defaultConfig.disableAlpnH2` 是否已 false 且容器已重建；`openssl s_client -alpn h2` 看 ALPN 输出 |
| HTTP3 失败 | UDP 映射/防火墙；`curl -V` 是否支持 HTTP3；enableH3 是否生效 |
| apiserver 拒绝 YAML | apply 脚本优先转 JSON（宿主机或容器内 PyYAML）；都没有时以 application/yaml 提交，被拒则安装 PyYAML 后重试 |
| TLS1.1 检查 SKIP | 客户端 openssl 3.x 默认禁用低版本协议，属客户端限制；用 testssl.sh 复核 |

## 参考

- Higress 全局配置（higress-config/mesh）：https://higress.cn/docs/latest/user/configmap/
- Higress 运维参数（global.disableAlpnH2 / global.enableH3）：https://higress.ai/docs/latest/user/configurations/
- Helm configmap 模板（开关渲染位置）：https://github.com/higress-group/higress/blob/main/helm/core/templates/configmap.yaml
- Istio EnvoyFilter API（applyTo/operation 枚举）：https://istio.io/latest/docs/reference/config/networking/envoy-filter/
- HTTP/3 支持说明：https://github.com/higress-group/higress/issues/63 ；QUIC+WAF 兼容性：https://github.com/higress-group/higress/issues/3850
