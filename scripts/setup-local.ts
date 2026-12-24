import dotenv from "dotenv";
import { CreateBucketCommand, GetBucketVersioningCommand, PutBucketVersioningCommand } from "@aws-sdk/client-s3";
import type { S3Client } from "@aws-sdk/client-s3";
import { createS3Client } from "../src/s3";

dotenv.config({ quiet: true });

const bucket = (process.env.S3_BUCKET ?? "").trim();
const endpoint = (process.env.S3_ENDPOINT ?? "").trim();
const region = (process.env.AWS_REGION ?? "").trim();
const withScratch = process.argv.includes("--scratch");

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

async function createBucket(client: S3Client, name: string): Promise<void> {
  try {
    await client.send(new CreateBucketCommand({ Bucket: name }));
    console.log(`created bucket ${name}`);
  } catch (err) {
    const errName = (err as { name?: string }).name;
    if (errName !== "BucketAlreadyOwnedByYou" && errName !== "BucketAlreadyExists") throw err;
    console.log(`bucket ${name} already exists`);
  }
}

async function readStatus(client: S3Client, name: string): Promise<string> {
  const out = await client.send(new GetBucketVersioningCommand({ Bucket: name }));
  return out.Status ?? "";
}

async function setVersioning(client: S3Client, name: string, status: "Enabled" | "Suspended"): Promise<void> {
  await client.send(new PutBucketVersioningCommand({ Bucket: name, VersioningConfiguration: { Status: status } }));
}

async function main(): Promise<void> {
  if (bucket === "" || region === "") fail("S3_BUCKET and AWS_REGION must be set in .env");
  // never point this script at real AWS
  if (endpoint === "") fail("S3_ENDPOINT is empty. This script is for local MinIO only.");

  const client = createS3Client({ awsRegion: region, s3Endpoint: endpoint });

  await createBucket(client, bucket);
  await setVersioning(client, bucket, "Enabled");
  const status = await readStatus(client, bucket);
  if (status !== "Enabled") fail(`bucket ${bucket} versioning is "${status}", expected "Enabled"`);
  console.log(`OK: ${bucket} versioning is Enabled`);

  if (!withScratch) return;

  const suspended = `${bucket}-suspended`;
  await createBucket(client, suspended);
  await setVersioning(client, suspended, "Enabled");
  await setVersioning(client, suspended, "Suspended");
  const suspendedStatus = await readStatus(client, suspended);
  if (suspendedStatus !== "Suspended") fail(`${suspended} versioning is "${suspendedStatus}", expected "Suspended"`);
  console.log(`OK: ${suspended} versioning is Suspended`);

  const neverEnabled = `${bucket}-unversioned`;
  await createBucket(client, neverEnabled);
  const neverStatus = await readStatus(client, neverEnabled);
  if (neverStatus !== "") fail(`${neverEnabled} versioning is "${neverStatus}", expected never enabled. Remove the bucket and run again.`);
  console.log(`OK: ${neverEnabled} versioning was never enabled`);
}

main().catch((err: unknown) => {
  fail(`could not reach local S3 (${String((err as { name?: unknown }).name)})`);
});
