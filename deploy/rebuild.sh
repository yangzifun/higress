#!/bin/bash
set -e
S=/opt/higress-ops/build/src
rm -rf "$S/higress-console/backend"
tar xzf /tmp/hg-backend.tar.gz -C "$S"
echo "backend replaced"
bash /tmp/hg_antd6_rebuild.sh
echo FULL_REBUILD_DONE
