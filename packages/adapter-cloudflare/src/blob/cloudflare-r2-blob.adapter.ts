import {
  BLOB_ENCODINGS,
  GalelightError,
  type BlobEncoding,
  type BlobInfo,
  type BlobKind,
  type BlobRef,
  type BlobStoragePort,
  type BlobWriteOptions,
} from '@galelight/core';
import { errorMessage, upstreamError } from '../shared/errors';
import { isSha256Hex } from '../shared/bytes';

/** R2 error text for a digest or length mismatch. Anything else is treated as an upstream failure. */
const INTEGRITY_ERROR = /checksum|digest|sha256|length|size/i;

/**
 * `BlobStoragePort` over an R2 bucket. Blobs are content-addressed: the key is `kind/sha256`, and R2
 * verifies the SHA-256 digest on write. Writes stream through a `FixedLengthStream`, which R2 needs
 * to know the size up front, so nothing is buffered in the Worker.
 */
export class CloudflareR2BlobStorageAdapter implements BlobStoragePort {
  constructor(private readonly bucket: R2Bucket) {}

  async putBlob(ref: BlobRef, body: ReadableStream<Uint8Array>, options: BlobWriteOptions): Promise<boolean> {
    assertRef(ref);
    assertWriteOptions(options);
    const key = keyFor(ref);

    if ((await this.bucket.head(key)) !== null) {
      await body.cancel();
      return false;
    }

    const fixed = new FixedLengthStream(options.byteLength);
    const piping = body.pipeTo(fixed.writable);
    const writing = this.bucket.put(key, fixed.readable, { sha256: ref.sha256, ...metadataOf(ref, options) });

    const [pipeResult, writeResult] = await Promise.allSettled([piping, writing]);
    if (writeResult.status === 'rejected') throw classifyWriteError(ref, writeResult.reason);
    if (pipeResult.status === 'rejected') throw classifyWriteError(ref, pipeResult.reason);
    return writeResult.value !== null;
  }

  // A blob longer than one request may carry arrives as an R2 multipart upload. R2 checks no whole-object digest then:
  // the caller signs each part and completes only an upload whose digest it has checked as it read it.

  /** Starts an upload of a blob that is not there yet, written with the metadata `putBlob` writes. */
  async startUpload(ref: BlobRef, options: BlobWriteOptions): Promise<string | undefined> {
    assertRef(ref);
    assertWriteOptions(options);
    const key = keyFor(ref);
    if ((await this.bucket.head(key)) !== null) return undefined;
    return (await this.bucket.createMultipartUpload(key, metadataOf(ref, options))).uploadId;
  }

  async uploadPart(ref: BlobRef, uploadId: string, partNumber: number, bytes: ArrayBuffer): Promise<R2UploadedPart> {
    assertRef(ref);
    try {
      return await this.bucket.resumeMultipartUpload(keyFor(ref), uploadId).uploadPart(partNumber, bytes);
    } catch (error: unknown) {
      throw classifyUploadError(ref, error);
    }
  }

  /**
   * Joins the parts, and answers false when the blob is there already, which is then left alone. A blob whose length is
   * not the one declared for it is removed again.
   */
  async completeUpload(ref: BlobRef, uploadId: string, byteLength: number, parts: R2UploadedPart[]): Promise<boolean> {
    assertRef(ref);
    const key = keyFor(ref);
    if ((await this.bucket.head(key)) !== null) {
      await this.abortUpload(ref, uploadId);
      return false;
    }
    let object: R2Object;
    try {
      await this.bucket.resumeMultipartUpload(key, uploadId).complete(parts);
      const written = await this.bucket.head(key);
      if (written === null) throw new Error('the completed object is not there');
      object = written;
    } catch (error: unknown) {
      throw classifyUploadError(ref, error);
    }
    if (object.size !== byteLength || object.customMetadata?.['byteLength'] !== String(byteLength)) {
      await this.bucket.delete(key);
      throw new GalelightError('INVALID_REQUEST', `blob ${ref.sha256} was rejected: its length is not the declared one`);
    }
    return true;
  }

  /** Drops an upload and its parts. One that is gone already is not an error. */
  async abortUpload(ref: BlobRef, uploadId: string): Promise<void> {
    assertRef(ref);
    try {
      await this.bucket.resumeMultipartUpload(keyFor(ref), uploadId).abort();
    } catch {
      // Gone, or left for the bucket's rule that removes unfinished uploads.
    }
  }

  async getBlob(ref: BlobRef): Promise<{ readonly info: BlobInfo; readonly body: ReadableStream<Uint8Array> } | undefined> {
    assertRef(ref);
    const object = await this.bucket.get(keyFor(ref));
    if (object === null || !('body' in object)) return undefined;
    return { info: infoFrom(ref, object.customMetadata), body: object.body };
  }

  /** Removes a blob. One that is not there is not an error. Only for a blob that nothing refers to any more. */
  async deleteBlob(ref: BlobRef): Promise<void> {
    assertRef(ref);
    await this.bucket.delete(keyFor(ref));
  }

  async headBlob(ref: BlobRef): Promise<BlobInfo | undefined> {
    assertRef(ref);
    const object = await this.bucket.head(keyFor(ref));
    if (object === null) return undefined;
    return infoFrom(ref, object.customMetadata);
  }
}

function metadataOf(ref: BlobRef, options: BlobWriteOptions): R2MultipartOptions {
  return {
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: { kind: ref.kind, encoding: options.encoding, byteLength: String(options.byteLength) },
  };
}

/** What R2 says of parts it cannot join or an upload it does not have. A repeat of the same request cannot pass. */
function classifyUploadError(ref: BlobRef, error: unknown): GalelightError {
  const message = errorMessage(error);
  if (/part|multipart|smaller|length/i.test(message)) {
    return new GalelightError('INVALID_REQUEST', `blob ${ref.sha256} was rejected: ${message}`);
  }
  return upstreamError(`uploading blob ${ref.sha256} failed`, error);
}

function keyFor(ref: BlobRef): string {
  return `${ref.kind}/${ref.sha256}`;
}

function assertRef(ref: BlobRef): void {
  if (!isBlobKind(ref.kind)) throw new GalelightError('INVALID_REQUEST', 'blob kind is not supported');
  if (!isSha256Hex(ref.sha256)) throw new GalelightError('INVALID_REQUEST', 'blob sha256 must be lowercase hex');
}

function assertWriteOptions(options: BlobWriteOptions): void {
  if (!Number.isSafeInteger(options.byteLength) || options.byteLength < 0) {
    throw new GalelightError('INVALID_REQUEST', 'byteLength must be a non-negative integer');
  }
  if (!isBlobEncoding(options.encoding)) throw new GalelightError('INVALID_REQUEST', 'encoding is not supported');
}

function infoFrom(ref: BlobRef, metadata: Record<string, string> | undefined): BlobInfo {
  const encoding = metadata?.['encoding'];
  const byteLength = Number(metadata?.['byteLength']);
  if (!isBlobEncoding(encoding) || !Number.isSafeInteger(byteLength)) {
    throw upstreamError(`blob ${ref.sha256} has corrupt metadata`);
  }
  return { kind: ref.kind, sha256: ref.sha256, encoding, byteLength };
}

function classifyWriteError(ref: BlobRef, error: unknown): GalelightError {
  const message = errorMessage(error);
  if (INTEGRITY_ERROR.test(message)) {
    return new GalelightError('INVALID_REQUEST', `blob ${ref.sha256} was rejected: ${message}`);
  }
  return upstreamError(`writing blob ${ref.sha256} failed`, error);
}

function isBlobKind(value: string): value is BlobKind {
  return value === 'packfile' || value === 'lfs-object' || value === 'sandbox-archive';
}

function isBlobEncoding(value: unknown): value is BlobEncoding {
  return typeof value === 'string' && (BLOB_ENCODINGS as readonly string[]).includes(value);
}
