<h1 align="center">Higress ALB/ADC Console（定制版）</h1>

<p align="center">基于 Higress Console v2.2.8 深度改造的企业级 L7 应用负载均衡 / 应用交付控制器（ALB/ADC）控制台。</p>

<p align="center">去 AI 网关 · 安全内建 · 监控原生集成 · 峰巢风格 UI · 单根 main 分支</p>

> 本仓库为**定制修改版**：单根提交、仅 `main` 分支，不保留上游历史。上游基线：`higress-group/higress-console` v2.2.8（commit 96ff697）。远端镜像仓库：`yangzifun/higress`（main=定制版）。

---

## 目录

1. [定位与上游差异](#1-定位与上游差异)
2. [总体架构](#2-总体架构)
3. [组件与端口](#3-组件与端口)
4. [功能详述（控制台页面）](#4-功能详述控制台页面)
5. [后端 API](#5-后端-api)
6. [数据模型与存储](#6-数据模型与存储)
7. [构建](#7-构建)
8. [部署](#8-部署)
9. [监控与告警](#9-监控与告警)
10. [安全](#10-安全)
11. [运维](#11-运维)
12. [已知限制与路线](#12-已知限制与路线)
13. [目录结构](#13-目录结构)
14. [排错](#14-排错)
15. [开发规范](#15-开发规范)

---

## 1. 定位与上游差异

| 维度 | 上游 v2.2.8 | 本定制版 |
|---|---|---|
| 定位 | AI 网关 + 基础路由控制台 | **ALB/ADC**：监听→转发规则→目标组 三层模型 |
| AI | AI 网关菜单/页面/默认跳转 `/ai/route` | **移除**；插件市场隐藏 AI 类 |
| 监控 | iframe 嵌外部 Grafana/ADC | **原生页**（antd6+Ant Design Charts），同源 `/v1/metrics/*` 代理 Prometheus |
| UI | antd4 | **antd6 + pro-components3**；峰巢风格（图标统计卡/图表卡/分段时光范围/侧栏分组不可折叠/玻璃·暗色主题/动效） |
| 安全 | 插件配置页通用 YAML | **专页**：WAF/认证/Bot/访问控制/限流/灰度 + 一键安全基线 |
| 路由 | 转发+权重 | 动作扩展（转发/重定向/固定响应/重写）+ **每服务端口** + 端口预置 |
| 目标组 | 服务来源列表 | 目标组 CRUD + 健康检查/会话保持/慢启动策略（DestinationRule） |
| 可观测 | 无 | 访问日志检索/下载、Tracing 开关、告警规则+Webhook |
| 运维 | 无 | IaC 导出/导入、操作审计、滚动升级/回滚、HA 路线 |

## 2. 总体架构

```
浏览器 ──8001──> Console(SpringBoot, 内嵌前端 build)
                  │  /v1/*  ──> 内嵌 apiserver(文件存储 /data)
                  │                 └─> controller ─> pilot ─> envoy gateway
                  │  /v1/metrics/* ──> Prometheus(172.17.0.1:19090, 仅内部)
                  │  /v1/waf|observability|ops ──> gateway.log / configmap / CR
                  └─ 插件实例 ─> WasmPlugin CR ─> plugin-server(8002) ─> envoy wasm
流量: 客户端 ─80/443─> envoy(8080/8443) ─> 后端服务(服务:端口, 权重)
监控: cadvisor(18080) + envoy stats(15020) + pilot(15014) ─> Prometheus ─> Console/Grafana(3000)
```

- all-in-one 容器内 supervisord 管理：apiserver / controller / pilot / gateway / plugin-server / console。
- console jar 内嵌前端构建产物；定制镜像 = 官方 all-in-one 基座 + 替换 `/app/higress-console.jar`。

## 3. 组件与端口

| 组件 | 端口 | 网络 | 说明 |
|---|---|---|---|
| Console | 8001 | bridge→host | 控制台+API |
| Envoy gateway | 80→8080, 443→8443 | bridge→host | 数据面 |
| 回环指标 | 127.0.0.1:15020/15014 | host loopback | envoy stats/pilot，供 Prometheus |
| plugin-server | 8002(容器内) | 容器内 | wasm 插件分发 |
| Prometheus | 172.17.0.1:19090 | host(仅内部) | 指标存储 |
| cadvisor | 127.0.0.1:18080 | host | 容器指标 |
| Grafana | 3000 | host | 备用看板(可选) |
| 内嵌 apiserver | 18443(容器内) | 容器内 | 配置存储 |

必需外部：Docker 宿主、/data 卷、Prometheus、cadvisor、ops 脚本。可选：Redis(集群限流/响应缓存)、Grafana、OIDC IdP、Webhook 接收端、K8s+DestinationRule CRD。

## 4. 功能详述（控制台页面）

### 概览监控 `/dashboard`
- 统计卡：网关状态(就绪探针)/下游QPS/活跃连接/容器内存/容器CPU/403拦截；大数字+灰单位副注、等高、不换行。
- 图表：下游请求速率(按监听器)/延迟分位P50/P90/P99/协议分布/上游各后端/安全态势(403/404/5xx)/延迟分布/内存占限额/协议占比(中心合计)。
- 分段时光范围 1/6/24h；30s 自动刷新；Prometheus 不可用时 Alert 降级（网关状态仍真）。

### 监听管理 `/listeners`
- 服务启用监听（协议+端口，默认 HTTP:80/HTTPS:443，可增删/启停，localStorage 持久化）。
- 层级：监听 → 域名(SNI/证书) → 转发规则 → 后端(服务:端口:权重)，可展开。
- 域名监听绑定在**域名表单多选**（HTTP:80/HTTPS:443 → enableHttps off/on/force）。
- TLS/协议设置 Modal（min-version/HSTS/HTTP2/mTLS+CA）：本地占位，网关级需部署配置。

### 转发规则 `/route`
- 动作：转发(默认)/重定向(301/302/307/308+url)/固定响应(status+body+headers)/重写(path/host)。
- 条件：host/path/header/method/query；权重和=100 校验（仅 forward）。
- **每服务端口**编辑 + 预置(80/443/8080/8443/自定义)；服务选择器显示多端口。
- 非 forward 允许空 services（后端校验放宽）；redirect/rewrite 落注解；mock 经 custom-response 实例。

### 目标组 `/target-group`
- 按服务来源分组；成员=服务:端口；创建/编辑/删除（=服务来源 CRUD）。
- 策略 Modal：被动离群检测(consecutive5xx/interval/baseEjectionTime/maxEjectionPercent)/会话保持(cookie name/ttl)/慢启动(window/aggression)。
- 真实下发 DestinationRule（outlierDetection/consistentHash.httpCookie/warmupDurationSecs）；standalone 无 CRD → writable=false 本地兜底+提示。

### 资源：域名/证书/消费者
- 域名：监听多选、证书关联、强制HTTPS；证书：有效期/关联域名；消费者：key-auth 凭证(只写)+授权。

### 安全
- **WAF `/waf`**：SecLang 规则编辑(校验 Sec 前缀/引号/id 唯一)、CRS 开关、白名单(path→ctl:ruleEngine=Off / ruleId→SecRuleUpdateActionById)、作用域(全局/域名/路由)、失败策略(FAIL_OPEN/CLOSE)、规则测试探针、拦截明细+一键加白、Top、告警阈值。
- **认证 `/auth`**：jwt/oidc/basic/key/hmac/ext/opa 七插件真实字段+消费者绑定+作用域。
- **Bot `/bot`**：bot-detect allow/deny UA 正则+blocked_code/message。
- **访问控制 `/access`**：ip-restriction allow/deny(IP/CIDR)+geo-ip(ip_protocol/ip_source_type/ip_header_name)+一键安全基线(waf/bot/ip/限流)。
- **限流 `/rate-limit`**：key-rate-limit(本地, header/param+limit_keys QPS, 作用域) + cluster-key-rate-limit(Redis, rule_items/global_threshold)。
- **灰度 `/gray`**：traffic-tag(weightGroups/conditionGroups/defaultTag)+frontend-gray(完整灰度配置)。
- **插件配置 `/plugin`**：通用插件实例 YAML/表单（AI 类隐藏）。

### 可观测
- **访问日志 `/logs`**：过滤(host/path/status/route/limit)+Table+JSON/CSV 下载；403/5xx 红 Tag。
- **链路追踪 `/tracing`**：开关+采样率(0-100)，读写 higress-config tracing；不可写时只读提示。
- **告警规则 `/alerts`**：规则 CRUD(localStorage)+30s 评估(403速率/QPS/P99)+触发 Alert+Webhook 边沿推送+测试。

### 运维
- **缓存压缩 `/cache`**：response-cache(Redis)/cache-control(suffix+expires)。
- **IaC `/iac`**：导出多文档 YAML(McpBridge/WasmPlugin/Secret(仅crt)/Ingress)；导入逐资源 apply+失败明细；私钥不出库。
- **审计 `/audit`**：写操作(POST/PUT/DELETE)拦截器记录(内存环缓冲+audit.log)+查询/过滤。
- **系统设置 `/system`**：higress-config 全局配置 Monaco 编辑。

## 5. 后端 API

| 前缀 | 说明 |
|---|---|
| `/session/*` | 登录/登出/当前用户（失败限流） |
| `/system/*` | 系统信息/初始化/全局配置 |
| `/v1/routes` | 路由 CRUD（动作/端口/权重） |
| `/v1/domains` `/v1/tls-certificates` `/v1/consumers` | 域名/证书/消费者 |
| `/v1/service-sources` `/v1/services` | 服务来源/服务 |
| `/v1/wasm-plugins` `/v1/{global,domains/{d},routes/{r}}/plugin-instances/{name}` | 插件定义/实例(作用域) |
| `/v1/waf/{status,config,toggle,stats,test,logs,top}` | WAF 配置/探针/统计/明细 |
| `/v1/metrics/{query,query_range,health}` | Prometheus 同源代理+网关健康 |
| `/v1/observability/{logs,tracing,audit,notify}` | 日志/Tracing/审计/Webhook 代理 |
| `/v1/ops/{export,import}` | IaC 导出/导入 |
| `/v1/target-groups/{name}/policy` | 目标组策略(DestinationRule) |

统一响应 `{success,message,data}`；前端拦截器解包 `data.data`；错误统一 Modal（静默接口除外）。

## 6. 数据模型与存储

- CR（内嵌 apiserver，/data 文件存储）：Ingress(路由/注解)、McpBridge(服务来源)、WasmPlugin(插件实例)、Secret(证书)、ConfigMap(higress-config/higress-console)。
- 可选 CR：DestinationRule(目标组策略，K8s 有 CRD 时)。
- 注解键：redirect(`higress.io/permanent-redirect(-code)`/`temporal-redirect(-code)`)、rewrite、slow-start 占位等。
- 浏览器 localStorage：`alb-listeners`、`alb-listener-tls`、`alb-tg-policy`(兜底)、`alb-alert-rules`、`alb-alert-webhook`、`hg-theme`。
- 日志：`/var/log/higress/gateway.log`(访问)、`audit.log`(审计)。

## 7. 构建

### 前端
```bash
cd frontend
npm install --registry=https://registry.npmmirror.com   # Node 20
npm run build                                            # -> frontend/build
```
### 后端
```bash
cd backend
mvn -pl console -am package -DskipTests -DskipFrontend=true \
  -Dpmd.skip=true -Dcheckstyle.skip=true -Dmaven.javadoc.skip=true \
  -Dmaven.source.skip=true -Dmaven.gitcommitid.skip=true -Dgpg.sign.skip=true
# -> backend/console/target/higress-console.jar (Java8 目标, 运行 JRE21)
```
### 镜像（服务器 Docker 多阶段）
```
node:20-alpine 构建前端 -> maven:3.9-temurin-21 打包 jar
FROM higress-registry.../all-in-one@sha256:<v2.2.8> + COPY jar /app/higress-console.jar
=> higress-all-in-one-custom:2.2.8-adc.1
```
参考 `deploy/rebuild.sh`、`deploy/rebuild-frontend.sh`。

## 8. 部署

```bash
# 服务器 /opt/higress-ops/
sh run-higress-custom.sh     # 重建容器: 8001/80/443 + 回环15020/15014, /data+logs 卷, 自适应内存(24g/12g/4g)
sh monitoring-fix.sh         # Prometheus 内部绑定+自启+抓取回环+防火墙+watchdog+@reboot
```
- 卷：`/home/<user>/higress:/data`、`.../logs:/var/log/proxy`。
- 内存护栏 guard.sh 按宿主 RAM 自适应；shm 64MB；concurrency 8。
- 回滚：`run-higress-rollback.sh` / 旧镜像 `:rollback`。

## 9. 监控与告警

- 指标源 PromQL：`envoy_http_downstream_rq_total/_time_bucket/_http1/2/3_total`(监听器 8080/8443)、`envoy_cluster_external_upstream_rq(_403/404/5xx)`、`container_memory_usage_bytes/_cpu_usage_seconds_total`、`envoy_server_live`、`container_spec_memory_limit_bytes`。
- 抓取：envoy 15020/stats/prometheus、pilot 15014/metrics、cadvisor 18080（均回环/内部）。
- 告警：规则(指标/比较符/阈值)+30s 评估+Webhook 边沿推送；邮件/钉钉待接入。

## 10. 安全

- 登录限流：form/Basic 独立预算；env `HIGRESS_CONSOLE_LOGIN_FAILURE_LIMIT`(5)/`..._WINDOW_SECONDS`(600)/`..._LOCK_SECONDS`(900)；429+Retry-After。
- 凭证只写：consumers/providers GET 不返回凭证；创建一次性返回；更新省略保留/替换/清空；key-auth `append:true`。
- `server.forward-headers-strategy=none`；受信代理才开 forwarded-header。
- WAF ModSecurity+CRS；认证插件；TLS/证书；IaC 私钥不出库。

## 11. 运维

- **升级** `ops/upgrade.sh`：备份→记录旧镜像→重建→预检→切换→就绪轮询→失败自动回滚→报告；flock/超时/dry-run/--skip-build/--image。
- **自愈** watchdog 双探针 3 次阈值重启；Prometheus 掉线自愈；guard 内存护栏。
- **备份** 每日 /data+监控配置+inspect，保留 7 份。
- **HA** `ops/HA.md`：L0 已具备 / L1 keepalived+DRBD / L2 K8s 多副本；NFS 不宜承载 /data。

## 12. 已知限制与路线

- standalone 无 DestinationRule CRD → 目标组策略本地兜底（K8s 真实下发）。
- 监听 TLS/HTTP2/QUIC/mTLS 编辑本地占位（网关级需部署配置）。
- mock 空 services 的 ingress 后端端到端待完善；slowStart.aggression 注解占位。
- 无 Redis → 集群限流/响应缓存不可用；邮件/钉钉通知待接入。
- static 来源端口由来源注册端口决定（多端口需多来源/DNS）。
- 多副本 HA 需 K8s 迁移（HA.md 路线）。

## 13. 目录结构

```
frontend/            antd6 控制台
  src/pages/         dashboard listeners route target-group domain tls-certificate consumer
                     waf auth bot access rate-limit gray plugin logs tracing alerts cache iac audit system
  src/components/    StatCard ChartCard SegmentedRange ServiceWeightTable ...
  src/services/      request metrics waf alb auth security observability ops ...
  src/locales/       zh-CN en-US
backend/
  console/           SpringBoot controller(Waf/Metrics/Observability/Ops/TargetGroupPolicy/...)
  sdk/               K8s 模型/转换/服务(Route/Domain/ServiceSource/WasmPlugin/...)
ops/                 upgrade.sh HA.md
deploy/              run-higress-custom.sh monitoring-fix.sh rebuild.sh rebuild-frontend.sh
```

## 14. 排错

| 现象 | 排查 |
|---|---|
| 监控无数据/网关"异常" | Prometheus 是否 Up(`172.17.0.1:19090/-/ready`)；抓取回环 15020/15014；watchdog |
| 控制台 400 | 请求体/参数校验；看 console.log |
| 重启后组件未起 | `--restart always`+@reboot+watchdog；docker ps |
| 目标组策略不生效 | standalone 无 CRD→本地兜底；K8s 检查 DestinationRule |
| 集群限流/缓存不生效 | 需 Redis；检查 cluster-key-rate-limit/response-cache 配置 |
| 升级失败 | upgrade.sh 自动回滚；看 upgrade-reports/latest.log |

## 15. 开发规范

- 后端 IntelliJ + `backend/style/higress_formatter.xml`；Java8 语法；license 头。
- 前端 antd6 语义化 API（open/variant/styles/Tabs items）；组件 StatCard/ChartCard/SegmentedRange；i18n zh/en 键对齐；中文页面文案硬编码允许。
- 提交单根 main；不保留其他分支。
