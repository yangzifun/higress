# Higress All-in-One 单机部署：高可用（HA）限制与演进路线

> 适用环境：单台 Linux 宿主（内网 10.0.1.110）+ Docker all-in-one 定制镜像
> `higress-all-in-one-custom:2.2.8-adc.1`，容器名 `higress-ai-gateway`。
> 运维目录 `/opt/higress-ops`，监控目录 `/opt/higress-monitoring`，
> 数据目录 `/home/zhangmy@sunglowsec.com/higress`（容器内 `/data`），
> 备份目录 `/opt/higress-ops/backup`。
> 配套脚本：`ops/upgrade.sh`（滚动升级闭环）、`ops/backup.sh`、`ops/watchdog.sh`、`ops/guard.sh`。

---

## 1. 现状架构与故障域

all-in-one 镜像把整套控制面 + 数据面塞进**一个容器的多个进程**里：

```
宿主 10.0.1.110 (单机, 无冗余)
├── docker: higress-ai-gateway  (--restart always, bridge 网络)
│   ├── console        :8001            管理控制台
│   ├── controller     (进程内)          配置调谐
│   ├── pilot          :15014           xDS 下发 / metrics
│   ├── envoy 网关     :8080→宿主80, :8443→宿主443
│   │                  :15020 /healthz/ready + /stats/prometheus (仅宿主 loopback)
│   │                  :15000 admin /server_info (仅容器内)
│   └── 内置 apiserver + 存储            配置/状态持久化在 /data
│       └── bind mount: /home/zhangmy@sunglowsec.com/higress → /data
│                       同目录 logs → /var/log/proxy
├── docker: higress-prometheus (host 网络, 172.17.0.1:19090, 保留15d/5GB)
├── docker: higress-cadvisor (:18080) / higress-grafana
└── cron: guard.sh(@reboot+每小时) watchdog.sh(每分钟) backup.sh(每日03:00)
```

**关键事实：所有组件共享同一个故障域。** 容器退出、宿主宕机、磁盘损坏中的任何一个，
都会同时带走网关（南北向流量）、控制台和配置存储。这不是"多副本滚动升级"意义上的
分布式系统，而是"单机多进程 + 进程级自愈"。

## 2. HA 限制（单容器 all-in-one 的天花板）

| 故障场景 | 现有机制能否覆盖 | 影响 |
|---|---|---|
| 单进程崩溃/挂死（envoy、pilot 等） | ✅ `--restart always` + watchdog 双探针 3 次失败重启 | 秒~3 分钟中断 |
| 容器整体退出 | ✅ `--restart always` 自动拉起 | 约 30~60s 中断 |
| envoy OOM / 内存膨胀 | ✅ guard.sh 按宿主内存自适应限额（≥30G→24g，≥14G→12g，否则 4g）+ fail-fast 重启 | 短暂中断，避免宿主 thrashing |
| 宿主重启 | ✅ docker 自启 + `@reboot` cron 兜底 | 约 3~5 分钟中断 |
| **宿主宕机 / 内核 panic / 硬件故障** | ❌ 无任何跨机冗余 | **全站中断，直到人工修复** |
| **/data 磁盘损坏 / 误删配置** | ⚠️ 仅有每日备份可恢复 | RPO 最多 24h，RTO 30~60min |
| 版本升级 | ⚠️ upgrade.sh 闭环 + 自动回滚，但 stop→run→ready 是**硬切换** | 约 30s~3min 中断窗口 |
| 流量超过单机容量 | ❌ 无横向扩展（GATEWAY_CONCURRENCY=8、内存上限固定） | 只能垂直扩容 |

结论：
1. **进程级自愈已闭环，机器级故障无解**——这是单容器架构的固有单点。
2. **升级必然有中断窗口**：all-in-one 无法在同一容器内做新旧版本并行，
   "滚动升级"在这里的含义是"带健康门禁与自动回滚的可控硬切换"，不是零中断。
3. **数据无冗余**：/data 是本地 bind mount，磁盘即单点；备份是唯一兜底。

## 3. 已具备的可靠性能力（L0：单机自愈，现状）

| 能力 | 实现 | 说明 |
|---|---|---|
| 进程自愈 | `--restart always` + `watchdog.sh`（cron 每分钟） | 双探针：`15020/healthz/ready` **且** `15000/server_info`；连续 3 次失败才重启，避开插件启用/filter-chain 重建的瞬时抖动 |
| 内存护栏 | `guard.sh`（@reboot + 每小时） | 自适应 cgroup 限额，OOM fail-fast 后由 restart 策略拉起 |
| 每日备份 | `backup.sh`（每日 03:00） | tar 打包 /data 源目录 + /opt/higress-monitoring + 容器 inspect JSON，各保留 7 份 |
| 升级闭环 | `ops/upgrade.sh` | 备份→记录 digest→重建→健康预检→切换→三探针轮询→失败自动回滚→保留一份旧镜像→报告；升级窗口自动暂停 watchdog |
| 监控自愈 | watchdog 兜底拉起 Prometheus；`@reboot` 启动监控栈 | Prometheus `--restart always`，抓取目标固定为宿主 loopback，重启不漂移 |
| 可观测 | Prometheus(15s) + Grafana + cAdvisor | gateway/pilot/cadvisor/prometheus 四个 job，告警规则 rules.yml |

**当前 RPO/RTO 估算（L0）：**

| 场景 | RPO（数据丢失） | RTO（恢复时间） |
|---|---|---|
| 进程/容器故障 | 0（/data 持久化） | ≈1~3min（watchdog 阈值）+ 启动 30~60s |
| 宿主重启 | 0 | ≈3~5min |
| 升级失败 | 0（自动回滚旧镜像） | ≈2~5min（回滚+就绪） |
| 磁盘损坏/灾难重建 | **≤24h**（每日备份） | ≈30~60min（装机+解包+拉起） |

## 4. 方案 A（L1）：keepalived/VIP + 双机冷备 + DRBD（可选，推荐的第一步演进）

目标：**宿主级故障分钟级恢复**，不改变 all-in-one 部署形态，成本 = 一台同规格备机。

```
            VIP 10.0.1.120 (keepalived VRRP 漂移)
                 │
   ┌─────────────┴─────────────┐
主机 A (MASTER)             主机 B (BACKUP, 冷备)
higress-ai-gateway 运行     容器平时不启动(或 stopped)
/data ← DRBD /dev/drbd0     /data ← 同一 DRBD 设备(备节点不挂载)
   └── DRBD 协议C 同步复制 ──┘
backup 每日 rsync 到 B / 对象存储
```

### 4.1 存储复制选型：DRBD 优先，NFS 慎用

- **DRBD（推荐）**：块级同步复制（协议 C），备节点持有逐字节一致的副本。
  **必须单主（Primary/Secondary）**：同一时刻只允许一个节点挂载 /data 读写。
  切换流程 = 旧主降级/隔离 → 新主提升 → 挂载 → 启动容器。
- **NFS（不推荐直接承载 /data）**：内置 apiserver 的存储依赖 POSIX 文件锁
  （flock/fcntl）与 fsync 落盘语义：
  - NFSv3 的 lockd/statd 锁不可靠，服务端重启后锁状态可能丢失或 stale；
  - NFSv4 有锁恢复窗口，恢复期内其它客户端的锁请求会被拒绝/延迟；
  - 客户端缓存（attribute/data cache）会让"锁住了但读到旧数据"成为可能；
  - 一旦两台机器同时挂载读写（脑裂），**文件锁无法阻止双写，存储必然损坏**。
  - NFS 适合的位置：**备份归档存放、只读配置分发**，而不是 apiserver 数据目录。
- 无论哪种复制，**备份目录必须独立于复制链路**（rsync 到备机/对象存储），
  否则"复制了损坏"会同时污染两份数据。

### 4.2 切换自动化（keepalived notify 示例思路）

```bash
# /etc/keepalived/notify_master.sh （在 B 机成为 MASTER 时执行）
# 1) fencing: 确认 A 已隔离(关机/断网/DRBD 连接断开), 否则拒绝提升, 防脑裂
# 2) drbdadm primary higress-data && mount /dev/drbd0 /home/.../higress
# 3) docker start higress-ai-gateway   (镜像与 A 保持一致, 用 upgrade.sh 同步升级)
# 4) 探针轮询: 15020/healthz/ready + 8001/ 200 + 19090/-/ready
# 5) 失败告警; 成功记录切换事件
```

要点：
- keepalived 只解决 **VIP 漂移**，不解决数据一致性；数据一致性交给 DRBD + fencing。
- 备机镜像/配置必须与主机同步：每次 `upgrade.sh` 成功后把新镜像 `docker save`
  同步到备机（或两台都执行同一升级流程，备机先升、主机后升）。
- 脑裂防护：DRBD 配置 fencing/stonith；keepalived 加仲裁（如 ping 第三方网关），
  避免"两边都认为自己是 MASTER"。
- 监控栈可在两台各跑一份（Prometheus 抓各自 loopback），Grafana 数据源指向 VIP。

### 4.3 收益与取舍

| 项 | 评估 |
|---|---|
| RPO | 协议 C 同步复制 ≈0；若用异步/定时 rsync 则 ≤复制间隔 |
| RTO | ≈2~5min（VIP 漂移秒级 + 容器冷启动与就绪 1~3min） |
| 成本 | 一台同规格备机 + DRBD/keepalived 运维 |
| 局限 | 仍是冷备切换，**不是零中断**；脑裂需要认真设计；备机容量闲置 |

## 5. 方案 B（L2）：迁移 K8s 多副本 Deployment + PVC（彻底解法）

目标：**零中断滚动升级、节点故障自动重调度、横向弹性**。

### 5.1 目标架构

- 用官方 Helm chart 部署 Higress：controller / console / gateway 拆为独立 Deployment；
- **gateway 多副本**（≥2）+ HPA，节点故障由 K8s 重调度，探针保证就绪才接流量；
- 配置存储：PVC（ReadWriteOnce 块存储，如 Ceph RBD/云盘）承载控制面状态，
  或外置 Nacos 作为配置源；**不要**把 apiserver 数据目录放到 NFS 上（同 4.1 的文件锁问题）；
- 入口：云 LB 或 MetalLB/keepalived 提供 Service 外部 IP；
- 定制插件（WAF/AI 代理等 wasm）迁移到镜像仓库分发，替代当前 all-in-one 内置方式。

### 5.2 收益与代价

| 项 | 评估 |
|---|---|
| RTO | 秒级（探针剔除 + 重调度/滚动），升级零中断 |
| RPO | ≈0（存储冗余 + 多副本） |
| 代价 | K8s 集群自身需要 HA（≥3 控制面节点或托管集群）；存储类/LB/证书/镜像仓库全套基础设施；当前定制镜像与构建链（build-fe/build-be + docker build）需要重做；路由/插件/WAF/AI 模型配置需完整回归 |
| 技能 | 团队需要 K8s 运维能力，排障复杂度显著上升 |

### 5.3 迁移路线（建议顺序）

1. 导出现有 /data 中的路由、域名、证书、插件、消费者等配置（控制台 API 或备份解包）；
2. staging 环境用 Helm 安装同版本 Higress，导入配置；
3. 回归测试：AI 代理路由、WAF 策略、TLS、限流、监控指标对齐；
4. 生产双跑：新旧两套并行，DNS/上游按权重灰度切流（1%→10%→50%→100%）；
5. 观察一个完整业务周期（含峰值）后下线单机；
6. 保留单机备份与回切预案至少 2 周。

## 6. 监控 / 告警 / 备份建议（三个层级通用）

### 6.1 告警规则建议（Prometheus rules.yml 补充）

| 告警 | 表达式思路 | 阈值/级别 |
|---|---|---|
| 网关实例消失 | `up{job="higress-gateway"} == 0` | 1min，P1 |
| envoy 存活 | `envoy_server_live == 0` | 1min，P1 |
| 容器频繁重启 | cAdvisor `container_start_time_seconds` 变化率 / watchdog 日志关键字 | 1h 内 ≥3 次，P2 |
| 5xx 比例 | `sum(rate(envoy_cluster_upstream_rq_xx{...,envoy_response_code_class="5"}[5m])) / sum(rate(envoy_cluster_upstream_rq_total[5m]))` | >1% 持续 5min，P1 |
| 内存逼近护栏 | `container_memory_working_set_bytes{name="higress-ai-gateway"} / 限额` | >85% 持续 10min，P2 |
| 磁盘空间 | node_exporter `node_filesystem_avail_bytes` | 剩余 <20%，P2；<10%，P1 |
| **备份新鲜度** | 备份文件 mtime 导出为指标（或 cron 心跳 pushgateway） | >26h 未备份，P1 |
| 探针黑盒 | blackbox_exporter 探测 8001/ 与 VIP 443 | 失败 2min，P1 |
| watchdog 重启事件 | `logger -t higress-watchdog` → 日志采集关键字告警 | 每次重启通知，P2 |

告警通道：Alertmanager → 企业微信/钉钉/邮件，P1 电话升级；
监控栈自身已有 `--restart always` + watchdog 兜底 + `@reboot`，双机方案下两台各跑一份。

### 6.2 备份策略与 RPO/RTO 目标

现状：每日 03:00 全备（/data + 监控配置 + 容器 inspect），保留 7 份；升级前强制再备一次。

建议演进（3-2-1 原则：3 份副本、2 种介质、1 份异地）：

| 措施 | 效果 |
|---|---|
| 每日全备（已有）+ **每小时 rsync 增量**到备机/对象存储 | RPO 从 24h 降到 ≤1h |
| 升级前强制备份（upgrade.sh 已做） | 变更风险窗口 RPO≈0 |
| 备份异地副本（对象存储/另一机房） | 抵御机房级灾难 |
| 备份校验：`tar -tzf` 完整性 + 每月抽样解包恢复到临时目录 | 防止"备份了但恢复不了" |
| **季度恢复演练**：从备份完整重建一台可用网关 | 验证 RTO 真实值 |

各层级目标汇总：

| 层级 | RPO | RTO | 适用 |
|---|---|---|---|
| L0 单机自愈（现状） | 进程故障 0；灾难 ≤24h（加小时级 rsync 后 ≤1h） | 进程 1~3min；灾难 30~60min | 可容忍分钟级中断 |
| L1 双机冷备 + DRBD + VIP | ≈0（协议 C） | 宿主故障 2~5min | 要求宿主故障快速恢复、预算有限 |
| L2 K8s 多副本 | ≈0 | 秒级，升级零中断 | 核心生产流量、需要弹性 |

## 7. 决策建议与操作 SOP

**决策矩阵**：
- 业务能容忍分钟级中断、暂无备机预算 → **维持 L0**，优先补齐"小时级异地备份 + 备份新鲜度告警 + 恢复演练"（性价比最高）；
- 要求宿主宕机分钟级恢复 → **L1**：DRBD（单主、协议 C、fencing）+ keepalived，NFS 只放备份；
- 核心链路要求零中断/弹性扩缩 → **L2**：按 5.3 路线迁移 K8s，先 staging 全量回归。

**升级 SOP（ops/upgrade.sh）**：
```bash
bash ops/upgrade.sh --dry-run     # 先看计划
bash ops/upgrade.sh               # 备份→重建→预检→切换→探针→(失败自动回滚)→清理→报告
bash ops/upgrade.sh --skip-build  # 镜像已构建好时直接部署
# 报告: /opt/higress-ops/upgrade-reports/upgrade-<ts>.log (latest.log 软链)
# 退出码: 0 成功/无变化; 1 已自动回滚或预检中止; 2 回滚后仍不可用(人工介入)
```

**回滚也失败时的人工恢复（数据可能损坏）**：
```bash
# 0) 隔离: 先停网关, 防止继续写坏数据 (双机方案下先 fencing 旧主)
docker stop higress-ai-gateway
# 1) 取最近备份: /opt/higress-ops/backup/higress-<date>.tar.gz
#    归档内含两个成员: higress/... 与 higress-monitoring/...
# 2) 按成员选择性解包恢复:
tar xzf higress-<date>.tar.gz -C /home/zhangmy@sunglowsec.com higress
tar xzf higress-<date>.tar.gz -C /opt higress-monitoring
# 3) 用上一版镜像重建容器: bash run-higress-custom.sh
# 4) 三探针确认: 15020/healthz/ready、8001/ 200、19090/-/ready
```

## 8. 附录：关键路径 / 端口速查

| 项 | 值 |
|---|---|
| 容器 / 镜像 | `higress-ai-gateway` / `higress-all-in-one-custom:2.2.8-adc.1`（回滚 tag `:rollback`） |
| 数据目录 | `/home/zhangmy@sunglowsec.com/higress` → `/data`；logs → `/var/log/proxy` |
| 运维 / 备份 | `/opt/higress-ops`（backup/、build/、upgrade-reports/、watchdog.sh、guard.sh、backup.sh） |
| 监控 | `/opt/higress-monitoring`；Prometheus `172.17.0.1:19090`（防火墙限内网+docker 桥接段） |
| 端口 | 80→8080(HTTP)、443→8443(HTTPS)、8001(console)、15020/15014(仅 127.0.0.1)、15000(admin,容器内)、18080(cadvisor) |
| 探针 | gateway `127.0.0.1:15020/healthz/ready` + admin `/server_info`；console `127.0.0.1:8001/`=200；prometheus `/-/ready` |
| cron | guard @reboot+每小时；watchdog 每分钟；backup 每日 03:00；监控 @reboot 兜底 |
