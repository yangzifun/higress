<h1 align="center">
  Higress ALB/ADC Console（定制版）
</h1>

<p align="center">基于 Higress Console v2.2.8 改造的企业级 L7 应用负载均衡（ALB/ADC）控制台：去 AI 网关、安全内建、监控原生集成、峰巢风格 UI。</p>

> 本仓库为**定制修改版**（单根提交，仅 `main` 分支），不保留上游历史/分支。上游参考：higress-group/higress-console v2.2.8。

---

## 1. 版本定位

- **ALB/ADC**：监听管理 → 转发规则 → 目标组 三层模型；域名(SNI)/证书/消费者/安全/可观测/运维一体化。
- **去 AI**：移除 AI 网关菜单/页面/默认跳转；插件市场隐藏 AI 类。
- **安全内建**：WAF(ModSecurity+CRS)、Bot、IP/Geo、限流(本地+集群)、认证(JWT/OIDC/Basic/Key/HMAC/Ext/OPA)、灰度。
- **监控原生**：内置监控页（antd6 + Ant Design Charts），同源 `/v1/metrics/*` 代理 Prometheus，不依赖外部容器/iframe。
- **UI**：antd 6 + pro-components 3；峰巢风格（图标统计卡/图表卡/分段时光范围/圆角侧栏分组不可折叠/玻璃·暗色主题/动效）。

## 2. 功能清单（控制台页面）

| 分组 | 页面 | 说明 |
|---|---|---|
| 概览 | 概览监控 `/dashboard` | 统计卡(状态/QPS/连接/内存/CPU/403)+趋势/延迟/协议/上游/安全/延迟分布/资源；分段时光范围 |
| 流量 | 监听管理 `/listeners` | 服务启用监听(协议+端口,多选域名绑定)→域名(SNI/证书)→转发规则→后端(端口/权重)；TLS/协议设置(占位) |
| 流量 | 转发规则 `/route` | 动作:转发/重定向/固定响应/重写；条件 host/path/header/method/query；每服务端口+权重 |
| 流量 | 目标组 `/target-group` | 按来源分组+成员(服务:端口)+创建/编辑/删除；健康检查/会话/慢启动策略(DestinationRule,无 CRD 时本地兜底) |
| 资源 | 域名/证书/消费者 | 域名监听多选(HTTP:80/HTTPS:443)、证书、消费者授权 |
| 安全 | WAF 防护 `/waf` | 规则编辑(SecLang)/CRS/白名单/作用域/失败策略/规则测试/拦截明细+加白/Top/告警阈值 |
| 安全 | 认证 `/auth`、Bot `/bot`、访问控制 `/access`、限流 `/rate-limit`、灰度 `/gray`、插件配置 `/plugin` | 插件实例化配置(全局/域名/路由) |
| 可观测 | 访问日志 `/logs`、链路追踪 `/tracing`、告警规则 `/alerts` | 日志检索+下载；Tracing 开关/采样；告警规则+Webhook 通知 |
| 运维 | 缓存压缩 `/cache`、IaC `/iac`、审计 `/audit`、系统设置 `/system` | 配置导出/导入；操作审计；全局配置 |

## 3. 架构与部署

- 形态：Docker all-in-one 定制镜像 `higress-all-in-one-custom:2.2.8-adc.1`（衍生自官方 all-in-one，仅替换 console jar）。
- 端口：控制台 `8001`；网关 `80→8080`、`443→8443`；回环指标 `127.0.0.1:15020/15014`；Prometheus `172.17.0.1:19090`(仅内部)。
- 监控栈：Prometheus + cadvisor + Grafana（host 网络），`--restart always` + watchdog 自愈 + @reboot 兜底。
- 数据：`/data`(配置) 与 `/var/log/proxy`  bind-mount；每日备份保留 7 份。

## 4. 构建

### 前端（frontend/）
- Node 20（ice.js 3 + React 18 + antd 6 + pro-components 3）。
```bash
cd frontend && npm install --registry=https://registry.npmmirror.com && npm run build   # 产出 frontend/build
```
### 后端（backend/）
- Java 8 目标（运行 JRE 21）、SpringBoot 2.7、Maven 3.8+。
```bash
cd backend && mvn -pl console -am package -DskipTests -DskipFrontend=true \
  -Dpmd.skip=true -Dcheckstyle.skip=true -Dmaven.javadoc.skip=true -Dmaven.gitcommitid.skip=true
```
### 镜像（服务器 Docker 多阶段）
- node:20-alpine 构建前端 → maven:3.9-temurin-21 打包 jar → `FROM 官方 all-in-one + COPY jar`。
- 参考脚本：`/opt/higress-ops/`（run-higress-custom.sh / hg_full_rebuild.sh / upgrade.sh / watchdog.sh / backup.sh / monitoring-fix.sh）。

## 5. 运维

- **滚动升级**：`ops/upgrade.sh`（备份→重建→预检→切换→就绪轮询→失败自动回滚→报告；flock/超时/dry-run）。
- **自愈**：watchdog 双探针(gateway ready+admin) 3 次阈值重启；Prometheus 掉线自愈；内存护栏 guard。
- **HA**：见 `ops/HA.md`（L0 已具备 / L1 keepalived+DRBD / L2 K8s 多副本路线；NFS 不宜承载 /data）。
- **回滚**：保留旧镜像 `:rollback`；配置备份 `/opt/higress-ops/backup/`。

## 6. 安全与认证（保留上游机制）

- 登录失败限流：form/Basic 独立预算，默认 5 次/10 分钟、锁 15 分钟；`HIGRESS_CONSOLE_LOGIN_FAILURE_LIMIT` / `..._WINDOW_SECONDS` / `..._LOCK_SECONDS`。
- 凭证只写：`GET /v1/consumers`、`/v1/ai/providers` 不返回凭证；创建响应一次性返回；更新省略保留/显式替换/空值清除；key-auth 支持 `append:true`。
- `server.forward-headers-strategy=none`；受信代理才开启 forwarded-header。

## 7. 已知限制

- standalone(all-in-one) 无 istio DestinationRule CRD → 目标组健康/会话/慢启动策略本地兜底（K8s 有 CRD 真实下发）。
- 监听 TLS/HTTP2/QUIC/mTLS 编辑为本地占位（网关级需部署配置）。
- mock 固定响应经 custom-response 实例落盘；空 services 的 ingress 后端端到端待完善。
- slowStart.aggression、邮件/钉钉通知待接入；多副本 HA 需 K8s 迁移（路线见 HA.md）。
- static 来源实际端口由来源注册端口决定（多端口需多来源/DNS）。

## 8. 目录

```
frontend/   antd6 控制台（pages/ components/ services/ locales/）
backend/    console(SpringBoot) + sdk(K8s 模型/转换)
ops/        upgrade.sh / HA.md（运维闭环）
```

## 9. 开发规范

- 后端 IntelliJ + Eclipse Formatter 模板 `backend/style/higress_formatter.xml`。
- 前端 antd6 语义化 API（open/variant/styles）、组件 StatCard/ChartCard/SegmentedRange；i18n zh/en 对齐。
