const {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { r2Client } = require('../config/cloudflare');

const BUCKET = process.env.CF_R2_BUCKET_NAME;

/**
 * Upload a file buffer to R2
 */
async function upload(key, buffer, contentType = 'application/octet-stream') {
  await r2Client.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  }));
  return key;
}

/**
 * Upload a stream to R2
 */
async function uploadStream(key, stream, contentType = 'application/octet-stream') {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const buffer = Buffer.concat(chunks);
  return upload(key, buffer, contentType);
}

/**
 * Download a file from R2 as a Buffer
 */
async function download(key) {
  const res = await r2Client.send(new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
  }));
  const chunks = [];
  for await (const chunk of res.Body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Delete a file from R2
 */
async function remove(key) {
  await r2Client.send(new DeleteObjectCommand({
    Bucket: BUCKET,
    Key: key,
  }));
}

/**
 * Check if a key exists in R2
 */
async function exists(key) {
  try {
    await r2Client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate a presigned URL for temporary access
 */
async function presignedUrl(key, expiresIn = 3600) {
  return getSignedUrl(
    r2Client,
    new GetObjectCommand({ Bucket: BUCKET, Key: key }),
    { expiresIn }
  );
}

/**
 * Generate R2 key for a template
 */
function templateKey(templateId, filename) {
  return `templates/${templateId}/${filename}`;
}

/**
 * Generate R2 key for a document image
 */
function imageKey(documentId, fieldName, ext = 'jpg') {
  return `images/${documentId}/${fieldName}.${ext}`;
}

module.exports = { upload, uploadStream, download, remove, exists, presignedUrl, templateKey, imageKey };
