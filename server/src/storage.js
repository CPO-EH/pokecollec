// Stockage des photos : S3 (MinIO, Cloudflare R2, OVH…) ou dossier local.
import fs from 'node:fs/promises';
import path from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { config } from './config.js';

const safeKey = (key) => {
  if (!/^[A-Za-z0-9/_.-]{1,200}$/.test(key) || key.includes('..')) throw new Error('Clé de photo invalide');
  return key;
};

function fsDriver(dir) {
  const file = (key) => path.join(dir, safeKey(key));
  return {
    async init() { await fs.mkdir(dir, { recursive: true }); },
    async put(key, body) {
      const f = file(key);
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, body);
    },
    async get(key) {
      try { return { body: await fs.readFile(file(key)) }; } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    },
    async del(key) { await fs.rm(file(key), { force: true }); },
  };
}

function s3Driver(o) {
  const client = new S3Client({
    endpoint: o.endpoint || undefined,
    region: o.region,
    forcePathStyle: o.forcePathStyle,
    credentials: o.accessKeyId ? { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey } : undefined,
  });
  return {
    async init() {
      try {
        await client.send(new HeadBucketCommand({ Bucket: o.bucket }));
      } catch (err) {
        if (err.$metadata?.httpStatusCode === 404) await client.send(new CreateBucketCommand({ Bucket: o.bucket }));
        else throw new Error(`Stockage S3 injoignable (${err.name}) : vérifie S3_ENDPOINT et les clés`);
      }
    },
    async put(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket: o.bucket, Key: safeKey(key), Body: body, ContentType: contentType }));
    },
    async get(key) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: o.bucket, Key: safeKey(key) }));
        return { body: Buffer.from(await r.Body.transformToByteArray()), contentType: r.ContentType };
      } catch (err) {
        if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },
    async del(key) { await client.send(new DeleteObjectCommand({ Bucket: o.bucket, Key: safeKey(key) })); },
  };
}

export const storage = config.storage.driver === 'fs' ? fsDriver(config.storage.dir) : s3Driver(config.storage.s3);
