#!/usr/bin/env bash
set -euo pipefail

# Reproducible Ubuntu 24.04 LTS Golden AMI bootstrap script for CSC3074 CMS Platform.
# Run on a temporary staging t3.micro EC2 instance with LabInstanceProfile (IMDSv2 required).
# Zero secrets are written to disk or baked into the resulting AMI.

REPO_URL="${REPO_URL:-https://github.com/jeremytey/csc3074-cms-platform.git}"
APP_DIR="/opt/cms"

echo "[1/7] Configuring 1 GB swap file (prevents OOM during npm/TypeScript builds on t3.micro)..."
if ! swapon --show | grep -q "/swapfile"; then
  sudo fallocate -l 1G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab > /dev/null
fi

echo "[2/7] Installing base OS packages..."
sudo apt-get update -y
sudo apt-get install -y curl git nginx postgresql-client stress-ng unzip jq ca-certificates

echo "[3/7] Installing Node.js 24 LTS..."
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v24.* ]]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node -v
npm -v

echo "[4/7] Installing AWS CLI v2, SSM Agent, and Amazon CloudWatch Agent..."
if ! command -v aws >/dev/null 2>&1; then
  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip
  unzip -q /tmp/awscliv2.zip -d /tmp
  sudo /tmp/aws/install
  rm -rf /tmp/aws /tmp/awscliv2.zip
fi
aws --version

sudo snap list amazon-ssm-agent >/dev/null 2>&1 || sudo snap install amazon-ssm-agent --classic

if ! dpkg -s amazon-cloudwatch-agent >/dev/null 2>&1; then
  wget -q https://amazoncloudwatch-agent.s3.amazonaws.com/ubuntu/amd64/latest/amazon-cloudwatch-agent.deb -O /tmp/cw-agent.deb
  sudo dpkg -i /tmp/cw-agent.deb
  rm -f /tmp/cw-agent.deb
fi

echo "[5/7] Cloning and building CMS application in ${APP_DIR}..."
if [ ! -d "${APP_DIR}/.git" ]; then
  sudo mkdir -p "$APP_DIR"
  sudo chown ubuntu:ubuntu "$APP_DIR"
  git clone "$REPO_URL" "$APP_DIR"
else
  git -C "$APP_DIR" pull origin main
fi

cd "$APP_DIR"
npm ci
./node_modules/.bin/prisma generate
npm run build
test -f dist/server.js

echo "[6/7] Installing Nginx, systemd unit, SSM loader, and CloudWatch Agent configs..."
sudo cp "${APP_DIR}/infra/nginx/cms.conf" /etc/nginx/sites-available/cms
sudo rm -f /etc/nginx/sites-enabled/default
sudo ln -sf /etc/nginx/sites-available/cms /etc/nginx/sites-enabled/cms
sudo nginx -t
sudo systemctl enable nginx
sudo systemctl restart nginx

sudo cp "${APP_DIR}/infra/scripts/load-cms-env.sh" /usr/local/bin/load-cms-env.sh
sudo chmod 750 /usr/local/bin/load-cms-env.sh

sudo cp "${APP_DIR}/infra/systemd/cms.service" /etc/systemd/system/cms.service
sudo systemctl daemon-reload
sudo systemctl enable cms.service

sudo cp "${APP_DIR}/infra/cloudwatch/amazon-cloudwatch-agent.json" \
  /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config -m ec2 -s \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json
sudo systemctl enable amazon-cloudwatch-agent

echo "[7/7] Bootstrap complete."
echo "Next: verify /health locally, then sanitize (/run/cms/app.env, apt/npm cache, bash history) before creating the Golden AMI."
