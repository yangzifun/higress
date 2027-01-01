#!/bin/bash
# Recreate the Higress gateway from the custom image, publishing envoy metrics to host loopback
# so Prometheus scrape targets never drift across restarts.
set -e
IMG=higress-all-in-one-custom:2.2.8-adc.1
# Adaptive memory guard (same logic as guard.sh): avoid envoy OOM with geo-ip/waf plugins.
TOTAL_KB=$(awk '/MemTotal/{print $2}' /proc/meminfo)
TOTAL_GB=$((TOTAL_KB/1024/1024))
if [ "$TOTAL_GB" -ge 30 ]; then MEM=24g
elif [ "$TOTAL_GB" -ge 14 ]; then MEM=12g
else MEM=4g; fi
docker stop higress-ai-gateway 2>/dev/null || true
docker rm higress-ai-gateway 2>/dev/null || true
docker run -d --name higress-ai-gateway --restart always --network bridge \
  -p 0.0.0.0:8001:8001/tcp -p 0.0.0.0:80:8080/tcp -p 0.0.0.0:443:8443/tcp \
  -p 127.0.0.1:15020:15020/tcp -p 127.0.0.1:15014:15014/tcp \
  -v /home/zhangmy@sunglowsec.com/higress:/data \
  -v /home/zhangmy@sunglowsec.com/higress/logs:/var/log/proxy \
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
  -p 53:5353/udp -p 53:5353/tcp \
  -e HIGRESS_MONITOR_PG_HOST=172.17.0.1 -e HIGRESS_MONITOR_PG_PORT=5432 \
  -e HIGRESS_MONITOR_PG_DB=higress_monitor -e HIGRESS_MONITOR_PG_USER=higress \
  -e HIGRESS_MONITOR_PG_PASSWORD="$(cat /opt/higress-ops/.pgpass 2>/dev/null)" \
  -e JAVA_TOOL_OPTIONS="-Djava.net.preferIPv4Stack=true" \
  --shm-size 67108864 --memory "$MEM" --memory-swap "$MEM" -e GATEWAY_CONCURRENCY=8 "$IMG"
echo "gateway recreated from $IMG (mem=$MEM)"
