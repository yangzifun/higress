#!/bin/bash
set -e
S=/opt/higress-ops/build/src
rm -rf "$S/higress-console/frontend"
tar xzf /tmp/hg-frontend-antd6.tar.gz -C "$S"
echo "frontend replaced"; ls "$S/higress-console/frontend" | head
bash /tmp/hg_rebuild.sh
echo ANTD6_REBUILD_DONE
