#!/bin/bash
# Monitoring stack HA: stable loopback scrape targets, Prometheus auto-start, firewall, watchdog.
set -e
M=/opt/higress-monitoring
cp "$M/prometheus.yml" "$M/prometheus.yml.bak.$(date +%s)"

cat > "$M/prometheus.yml" <<'YML'
rule_files:
  - /etc/prometheus/rules.yml
global:
  scrape_interval: 15s
  scrape_timeout: 10s
  evaluation_interval: 15s
  external_labels:
    cluster: higress-standalone

scrape_configs:
  - job_name: higress-gateway
    metrics_path: /stats/prometheus
    static_configs:
      - targets: ['127.0.0.1:15020']
        labels:
          higress: higress-system-higress-gateway
          namespace: higress-system
          pod: higress-gateway
          instance: 10.0.1.110
  - job_name: higress-pilot
    metrics_path: /metrics
    static_configs:
      - targets: ['127.0.0.1:15014']
        labels:
          namespace: higress-system
          pod: higress-pilot
          instance: 10.0.1.110
  - job_name: higress-cadvisor
    metrics_path: /metrics
    static_configs:
      - targets: ['127.0.0.1:18080']
        labels:
          namespace: higress-system
    metric_relabel_configs:
      - source_labels: [name]
        regex: higress-ai-gateway
        action: keep
      - source_labels: [name]
        target_label: container
        replacement: higress-gateway
      - source_labels: [name]
        target_label: pod
        replacement: higress-gateway
  - job_name: prometheus
    static_configs:
      - targets: ['172.17.0.1:19090']
YML

# Recreate Prometheus: listen on all interfaces (firewalled) so the bridge-network console can reach it
# via the docker bridge gateway; restart=always so it survives host reboot.
docker stop higress-prometheus 2>/dev/null || true
docker rm higress-prometheus 2>/dev/null || true
docker run -d --name higress-prometheus --restart always --network host \
  -v higress-monitoring_higress-prometheus-data:/prometheus \
  -v "$M/prometheus.yml":/etc/prometheus/prometheus.yml:ro \
  -v "$M/prometheus/rules.yml":/etc/prometheus/rules.yml:ro \
  docker.m.daocloud.io/prom/prometheus:v2.55.1 \
  --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/prometheus \
  --storage.tsdb.retention.time=15d --storage.tsdb.retention.size=5GB \
  --web.listen-address=172.17.0.1:19090
docker update --restart always higress-cadvisor higress-grafana 2>/dev/null || true

# Firewall: restrict 19090 to internal nets + docker bridge.
if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  for net in 10.0.0.0/8 192.168.0.0/16 172.17.0.0/16; do
    firewall-cmd --permanent --add-rich-rule="rule family=ipv4 source address=$net port port=19090 protocol=tcp accept" >/dev/null
  done
  firewall-cmd --reload >/dev/null
  echo "firewall 19090 restricted"
fi

# Watchdog: also recover Prometheus.
cat > /opt/higress-ops/watchdog.sh <<'WD'
#!/bin/bash
F=/var/run/higress-watchdog.fail
ok=0
if docker exec higress-ai-gateway curl -sf -m 3 http://127.0.0.1:15020/healthz/ready >/dev/null 2>&1; then ok=1; fi
if ! docker exec higress-ai-gateway curl -sf -m 3 http://127.0.0.1:15000/server_info >/dev/null 2>&1; then ok=0; fi
if [ "$ok" = "1" ]; then rm -f "$F"; else
  n=$(( $(cat "$F" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$F"
  logger -t higress-watchdog "health check failed ($n/3)"
  if [ "$n" -ge 3 ]; then logger -t higress-watchdog "RESTARTING higress-ai-gateway"; docker restart higress-ai-gateway; rm -f "$F"; fi
fi
if ! curl -sf -m 3 http://172.17.0.1:19090/-/ready >/dev/null 2>&1; then
  logger -t higress-watchdog "prometheus down, starting"
  docker start higress-prometheus >/dev/null 2>&1 || docker restart higress-prometheus >/dev/null 2>&1
fi
exit 0
WD
chmod +x /opt/higress-ops/watchdog.sh

# @reboot belt-and-suspenders for the monitoring stack.
( crontab -l 2>/dev/null | grep -v 'higress-monitoring-boot' ; echo '@reboot sleep 25 && docker start higress-prometheus higress-cadvisor higress-grafana >/dev/null 2>&1 # higress-monitoring-boot' ) | crontab -
echo "monitoring HA applied"
