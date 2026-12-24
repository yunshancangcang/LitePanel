#!/usr/bin/env bash
set -euo pipefail
if [[ -n "${RENEWED_LINEAGE:-}" && -f /opt/litepanel/scripts/lp.sh ]]; then
  exec /bin/bash /opt/litepanel/scripts/lp.sh renew
fi
