# CSC3074 Content Management & Sharing Platform

A web app for uploading, versioning, searching and sharing files, built for CSC3074 Cloud Computing.

- Backend: Node.js 24, Express 4, TypeScript
- Database: PostgreSQL 16 with Prisma (RDS on AWS)
- File storage: S3 with versioning (MinIO on a laptop)
- Frontend: plain HTML, CSS and JavaScript in `public/`

On AWS a request goes through the load balancer, then Nginx on an EC2 instance, then Express on `127.0.0.1:3000`. Deployment is described in [infra/README.md](infra/README.md).

This repository is public. Real passwords, keys, bucket names, addresses and account ids must never be committed. Everything in `<angle brackets>` below is a placeholder.

## Run it locally

You need Node.js 24 and Docker.

1. Install the packages and make your own `.env`, which Git ignores:

   ```bash
   npm ci
   cp .env.example .env
   ```

2. Replace every `change-me` in `.env`:
   - `JWT_SECRET` needs at least 32 characters, for example from `openssl rand -hex 32`.
   - The password in `DATABASE_URL` must be the same as `POSTGRES_PASSWORD`.
   - `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` must be the same as `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`. They are for MinIO only, not for AWS.
   - `S3_BUCKET` can be any valid bucket name. It is only created in MinIO.
   - The command for `MINIO_KMS_SECRET_KEY` is in `.env.example`.

3. Start the database and storage, create the tables and the bucket, then start the app:

   ```bash
   docker compose up -d
   npx prisma generate
   npx prisma migrate deploy
   npm run setup:local
   npm run dev
   ```

Open <http://127.0.0.1:3000>. Use this address and not `localhost`, because it has to match `ALLOWED_ORIGINS` exactly. If you change `PORT`, change `ALLOWED_ORIGINS` too.

| Command | What it does |
|---|---|
| `npm run dev` | Runs the app and restarts on changes |
| `npm run build` | Compiles TypeScript to `dist/` |
| `npm start` | Runs the compiled app |
| `npm run setup:local` | Creates the MinIO bucket and checks that versioning is `Enabled`. Add `-- --scratch` for the badly configured buckets used by test S9 |

`npm start` never runs migrations. On AWS, `prisma migrate deploy` is run by hand from one EC2 instance, once for each new migration. See [infra/README.md](infra/README.md).

## Environment variables

The app checks these at startup. If one is wrong it prints the name, never the value, and stops.

| Variable | Local | On AWS |
|---|---|---|
| `NODE_ENV` | `development` | `production` |
| `PORT` | `3000` | `3000` |
| `DATABASE_URL` | Docker Postgres on port 5433 | RDS, must include `sslmode=require` |
| `JWT_SECRET` | at least 32 characters | at least 32 characters, the same on every instance |
| `S3_BUCKET` | MinIO bucket | `<bucket-name>` |
| `AWS_REGION` | `us-east-1` | `us-east-1` |
| `S3_ENDPOINT` | MinIO address | must be empty |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | MinIO user | must not be set, the EC2 instance role is used |
| `ALLOWED_ORIGINS` | `http://127.0.0.1:3000` | the exact site address, no path and no `/` at the end |
| `COOKIE_SECURE` | `false` | leave unset with HTTPS. See below for HTTP |
| `TRUST_PROXY` | empty | `loopback,10.0.0.0/16` |
| `ALLOW_MISSING_ORIGIN` | `true` | must not be `true` |
| `TEST_SERVED_BY_HEADER` | `false` | `false`, except during test F11 |

`POSTGRES_PASSWORD` and the `MINIO_` variables are only read by Docker Compose.

### While the site is HTTP only

Until the load balancer has HTTPS, set both of these on AWS. App settings are SSM parameters under `/cms/prod/`, and `cms.service` reads them when it starts, so restart it after a change.

```
COOKIE_SECURE=false
ALLOWED_ORIGINS=http://<alb-dns-name>
```

Write the address in lowercase, even if AWS shows capital letters in it. Browsers send it in lowercase, and the app refuses to start otherwise.

In production the login cookie is Secure by default, and a browser will not keep a Secure cookie from an HTTP site, so nobody could stay logged in. With `COOKIE_SECURE=false` the app logs a `COOKIE_SECURE_DISABLED` warning at every start. Passwords and cookies are not encrypted on the way to the load balancer in this state, so only use test accounts.

When HTTPS works, remove `COOKIE_SECURE` and change `ALLOWED_ORIGINS` to the `https://` address.

### Database pool settings

Add these to the end of `DATABASE_URL`:

```
?connection_limit=10&pool_timeout=20&sslmode=require
```

Leave out `sslmode=require` locally.

- `connection_limit=10` is the pool size of one instance. It must stay larger than 3, the number of uploads and deletes one instance runs at once, so logins and lists still get a connection.
- `pool_timeout=20` is how many seconds a query waits for a free connection.
- Four instances can open 40 connections, so check that RDS `max_connections` is higher than that.
- Do not set the RDS parameter `idle_in_transaction_session_timeout` below 120 seconds. An upload or delete keeps its transaction open while S3 works. A shorter limit would close the connection and release the file lock too early.

## S3 bucket and permissions

Bucket versioning must be `Enabled`. If it is suspended, was never turned on, or cannot be checked, the app refuses uploads with 503 `STORAGE_NOT_READY`.

The EC2 instance role needs these permissions:

| Permission | Resource | Used for | In the submitted design? |
|---|---|---|---|
| `s3:PutObject` | object ARN `arn:aws:s3:::<bucket-name>/uploads/*` | Uploading files and new versions | Yes |
| `s3:GetObject` | object ARN `arn:aws:s3:::<bucket-name>/uploads/*` | Downloading | Yes |
| `s3:GetObjectVersion` | object ARN `arn:aws:s3:::<bucket-name>/uploads/*` | Downloading a chosen version, and checking that it exists | Yes |
| `s3:DeleteObjectVersion` | object ARN `arn:aws:s3:::<bucket-name>/uploads/*` | Deleting versions and delete markers | Yes |
| `s3:ListBucketVersions` | bucket ARN `arn:aws:s3:::<bucket-name>` | Finding every version, and checking that a delete is complete | **No, added** |
| `s3:GetBucketVersioning` | bucket ARN `arn:aws:s3:::<bucket-name>` | Checking that versioning is `Enabled` | **No, added** |

The last two are additions to the submitted Architecture & Design Document, needed by the implementation. They only work on the bucket ARN. A policy that only lists `/*` does not allow them.

There is no fallback. Without `s3:GetBucketVersioning` uploads are refused, and without `s3:ListBucketVersions` deletes are refused.

## Per-file lock

A first upload, a new version and a delete of the same file never run at the same time, even on different EC2 instances. Without this, a delete could remove the database rows while a new version is still being stored, and leave that version in S3 with nothing pointing to it.

`withFileLock` in `src/services/fileLock.ts` opens one database transaction and takes a PostgreSQL advisory lock for that file. The S3 calls happen while the transaction is open, and PostgreSQL releases the lock when it ends. After getting the lock, new versions and deletes read the file row again, so a new version for a file that was just deleted gets 404.

| Setting | Value |
|---|---|
| Longest wait for the lock | 15 s, then 409 `FILE_BUSY` |
| Transaction timeout | 120 s |
| Time limit for the S3 work | 90 s |
| Uploads and deletes running at once per instance | 3 |
| Waiting in the queue per instance | 20, then 503 `SERVER_BUSY` |

Limits:

- It only protects code that uses `withFileLock`. Changes made in the AWS console or directly in SQL are not protected.
- S3 and RDS still do not share one transaction. The lock stops two operations from mixing, but it cannot undo half of one.
- Every running or waiting operation holds a database connection, also during the S3 calls.
- If the 120 s timeout is ever reached, the lock is released while an S3 call may still be running. The 90 s limit makes this unlikely, but does not prove it cannot happen.
- If an instance dies during an operation, the lock stays until PostgreSQL notices the lost connection. Until then that file returns 409.

## When a delete does not finish

A delete lists every version in S3, removes them, lists again to check that nothing is left, and only then removes the database rows. If something fails on the way, S3 can be partly or fully empty while the database still has all its rows.

| State | Database rows | S3 versions | Answer to the delete |
|---|---|---|---|
| S3 delete failed part way or could not be verified | all kept | some may be gone | 502 `DELETE_INCOMPLETE` |
| S3 is empty but removing the rows failed | all kept | none | 500 `DELETE_INCOMPLETE` |
| Finished | none | none | 200 |

A failed delete never returns 200. The file stays in the lists, and pressing Delete again is safe and continues the job. Downloading a version that is already gone returns 404 `VERSION_UNAVAILABLE`.

The version list shows what the database has. It does not ask S3, so after a failed delete it can show versions that can no longer be downloaded.

## Other known limits

- Rate limits are counted in memory on each instance: 10 signups and logins, and 300 other API requests, per IP address every 15 minutes. With several instances, one client can get up to that many on each of them.
- A download link that was already handed out works for up to 60 seconds after a share is removed.

## Tests

Tests F1 to F11 are the functional tests from the design document. S1 to S11 are extra security and failure tests. The script prints each check, then a table with `PASS`, `FAIL`, `INCONCLUSIVE` or `SKIPPED`.

One full run uses 5 of the 10 signups and logins allowed every 15 minutes. If signup returns 429, wait or restart the app.

### Locally

Create the extra buckets once, then run the tests while the app is running in another terminal:

```bash
npm run setup:local -- --scratch
npm run test:functional
```

To run only some tests, or to use another address:

```bash
npm run test:functional -- F1 F8 S4
BASE_URL=http://127.0.0.1:3001 npm run test:functional
```

F11 needs two instances, so `INCONCLUSIVE` is the expected local result.

`npm run test:concurrency` runs the lock, retry and delete tests on their own. It also needs the app to be running.

### Against the load balancer

From your own computer:

```bash
BASE_URL=http://<alb-dns-name> npm run test:functional
```

- The address must be the one in `ALLOWED_ORIGINS`.
- S8 to S11 are skipped because they need the local MinIO and Postgres.
- F10 only checks the API from here. To check S3 and RDS as well, run it on an EC2 instance as the `ubuntu` user:

  ```bash
  cd /opt/cms
  node --env-file=/run/cms/app.env --import tsx scripts/functional-tests.ts F10
  ```

- S1 sends up to 41 wrong logins, so afterwards your IP address cannot log in for up to 15 minutes. Do not run S1 on the instance itself, because requests from there do not pass the load balancer.
- The test files are deleted at the end, but the test users stay in the database.

### F11, login across instances

F11 has to see which instance answered, so it needs at least two healthy instances and the test header.

1. Set the SSM parameter `/cms/prod/TEST_SERVED_BY_HEADER` to `true`, and restart `cms.service` on every instance.
2. Run it:

   ```bash
   BASE_URL=http://<alb-dns-name> npm run test:functional -- F11
   ```

3. **Turn the header off again.** Set the parameter to `false`, restart `cms.service` on every instance, and check that this prints nothing:

   ```bash
   curl -si http://<alb-dns-name>/health | grep -i x-served-by
   ```

It passes only if all 50 requests return 200 and at least two instances answered. The header is for this test only and must be off in the final deployment.

### AWS integration check, on EC2

This checks RDS, the instance role, S3, and one full upload, download and delete, in 12 steps. It has to run on an EC2 instance where the app is running.

The infrastructure team supplies two values for it. The app does not use them, and they must not be committed:

- `EXPECTED_ROLE_NAME`
- `EXPECTED_AWS_ACCOUNT_ID`

Set both in the shell with `export`, as the `ubuntu` user, then:

```bash
cd /opt/cms
node --env-file=/run/cms/app.env --import tsx scripts/aws-integration-check.ts
```

Every step must say `PASS`. Anything denied, missing or not checked counts as `FAIL`. It fails on a laptop on purpose, because step 2 only accepts the role of the EC2 instance it runs on. The test users and the test file are removed at the end.
