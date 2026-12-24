# AWS Infrastructure Runtime (`infra/`)

Reproducible EC2 runtime configurations for deploying the CSC3074 CMS Platform on AWS (tested on **Ubuntu 24.04 LTS**, **Node.js 24**, and **AWS Academy Learner Lab** in `us-east-1`).

> **Security notice:** This directory contains **zero secrets, credentials, live resource IDs, or AWS Account IDs**. All runtime secrets are stored in AWS Systems Manager Parameter Store (`SecureString`) and fetched into RAM-only `tmpfs` (`/run/cms/app.env`) at service startup via the attached EC2 IAM instance profile (`LabInstanceProfile` / `LabRole` with IMDSv2 enforced).

---

## Architecture Summary

```text
Internet -> ALB (ALB-SG: 80/443, X-Forwarded-For: Append)
         -> EC2 Auto Scaling Group across 2 AZs (EC2-SG: 80 from ALB-SG only, no SSH)
            -> Nginx (:80, 11m body limit, X-Forwarded-Proto preserved)
            -> Node.js Express (127.0.0.1:3000 via systemd cms.service)
               -> RDS PostgreSQL 16 (RDS-SG: 5432 from EC2-SG only, private subnets, SSL on)
               -> S3 Bucket (private, Versioning Enabled, SSE-S3, via LabRole)
               -> CloudWatch Logs (/cms/app via journald, 7-day retention)
```

## Directory Contents

| Path | Purpose |
| :--- | :--- |
| `nginx/cms.conf` | Reverse proxy from `:80` to `127.0.0.1:3000` with `client_max_body_size 11m`, `X-Forwarded-For`, `X-Forwarded-Proto $http_x_forwarded_proto`, and `120s` timeouts. |
| `systemd/cms.service` | Runs `/usr/bin/node /opt/cms/dist/server.js` as unprivileged `ubuntu`, executes `load-cms-env.sh` as root via `ExecStartPre=+`, reads `EnvironmentFile=-/run/cms/app.env`, and emits JSON logs to `journald`. |
| `scripts/load-cms-env.sh` | Fetches `/cms/prod/*` parameters from SSM Parameter Store (`--with-decryption`) into RAM-only `/run/cms/app.env` (`chmod 640`, owned by `root:ubuntu`). |
| `scripts/bootstrap-ec2.sh` | Reproducible Golden AMI setup script (1 GB swap, Node 24, Nginx, AWS CLI v2, SSM Agent, CloudWatch Agent, Prisma generate, TypeScript build). |
| `scripts/user-data.sh` | Zero-secret EC2 Launch Template User Data that ensures Nginx, `cms.service`, and CloudWatch Agent start cleanly on Auto Scaling launches. |
| `cloudwatch/amazon-cloudwatch-agent.json` | Collects `cms.service` structured JSON logs from `journald` into CloudWatch log group `/cms/app` with `7`-day retention. |

---

## Required SSM Parameters (`/cms/prod/*` in `us-east-1`)

Set these in AWS Systems Manager Parameter Store before starting `cms.service`:

| Parameter Name | Type | Example / Format |
| :--- | :--- | :--- |
| `/cms/prod/DATABASE_URL` | `SecureString` | `postgresql://<DB_USER>:<DB_PASSWORD>@<RDS_ENDPOINT>:5432/cms?connection_limit=10&pool_timeout=20&sslmode=require` |
| `/cms/prod/JWT_SECRET` | `SecureString` | Random 64-hex-char string (`openssl rand -hex 32`) |
| `/cms/prod/S3_BUCKET` | `String` | `<YOUR_S3_BUCKET_NAME>` |
| `/cms/prod/ALLOWED_ORIGINS` | `String` | `https://cms.<yourdomain>.me` *(exact origin, no trailing slash)* |

Static defaults (`NODE_ENV=production`, `PORT=3000`, `AWS_REGION=us-east-1`, `TRUST_PROXY=loopback,10.0.0.0/16`) are written by `load-cms-env.sh`. Leave `COOKIE_SECURE` unset in HTTPS production (defaults to `true`). Never set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_ENDPOINT`, or `ALLOW_MISSING_ORIGIN=true`.

---

## Golden AMI Sanitization Checklist (Before Creating AMI)

Before creating an AMI from the staging instance, remove all temporary runtime files and command history so no secrets are captured in EBS snapshots:

```bash
sudo systemctl stop cms.service
sudo rm -rf /run/cms/app.env /opt/cms/.env
sudo apt-get clean
npm cache clean --force
history -c && rm -f ~/.bash_history
sudo rm -f /root/.bash_history
```

---

## Manual One-Time Database Migration (via SSM Session Manager)

Migrations never run automatically on boot. Connect to a single running EC2 instance via **AWS Systems Manager Session Manager** (no SSH port 22 required) and run:

```bash
sudo su - ubuntu
cd /opt/cms
# Extract DATABASE_URL safely (avoid `source`, because '&' in query params splits bash jobs)
export DATABASE_URL="$(grep '^DATABASE_URL=' /run/cms/app.env | cut -d'=' -f2-)"
./node_modules/.bin/prisma migrate deploy
./node_modules/.bin/prisma migrate status
```

---

## Updating the Application (Zero-Downtime Golden AMI Rollout)

1. Launch a staging `t3.micro` from the latest Golden AMI (public subnet, `EC2-SG`, `LabInstanceProfile`, IMDSv2 required).
2. Connect via Session Manager, update and rebuild `/opt/cms`:
   ```bash
   sudo su - ubuntu
   cd /opt/cms
   git pull origin main
   npm ci
   ./node_modules/.bin/prisma generate
   npm run build
   sudo systemctl restart cms.service
   curl -i http://127.0.0.1/health
   ```
3. Run the Golden AMI sanitization checklist above, bake a new AMI version, and terminate the staging instance.
4. Create a new Launch Template version pointing to the new AMI (set as Default), then run an **Auto Scaling Group Instance Refresh** (`Min healthy percentage: 50%`).
