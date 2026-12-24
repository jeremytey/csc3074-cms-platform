#!/bin/bash
set -euo pipefail

# EC2 Launch Template User Data (zero secrets).
# Runtime env vars and secrets are fetched dynamically from SSM Parameter Store
# by cms.service's ExecStartPre (/usr/local/bin/load-cms-env.sh) into tmpfs (/run/cms/app.env).
systemctl restart nginx
systemctl restart cms.service
systemctl restart amazon-cloudwatch-agent || true
