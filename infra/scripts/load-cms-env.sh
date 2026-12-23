#!/usr/bin/env bash
set -euo pipefail

# Runtime env file lives in tmpfs (/run) so secrets stay RAM-only and are never
# persisted into EBS snapshots or Golden AMIs.
mkdir -p /run/cms
chmod 750 /run/cms
chown root:ubuntu /run/cms

AWS_REGION="${AWS_REGION:-us-east-1}"
SSM_PREFIX="${SSM_PREFIX:-/cms/prod}"
ENV_FILE="/run/cms/app.env"
TMP_FILE="/run/cms/app.env.tmp"

# Non-secret production defaults
cat > "$TMP_FILE" <<EOF
NODE_ENV=production
PORT=3000
AWS_REGION=${AWS_REGION}
TRUST_PROXY=loopback,10.0.0.0/16
EOF

# Fetch runtime config and SecureString secrets from AWS SSM Parameter Store
# using the attached EC2 instance profile (LabRole via IMDSv2; no static keys).
aws ssm get-parameters-by-path \
  --path "$SSM_PREFIX" \
  --with-decryption \
  --region "$AWS_REGION" \
  --query "Parameters[*].[Name,Value]" \
  --output text | while IFS=$'\t' read -r name value; do
    [ -z "$name" ] && continue
    key="${name##*/}"
    printf '%s=%s\n' "$key" "$value" >> "$TMP_FILE"
done

chmod 640 "$TMP_FILE"
chown root:ubuntu "$TMP_FILE"
mv "$TMP_FILE" "$ENV_FILE"
