import { createRequire } from 'node:module';
import { HttpException, HttpStatus, StreamableFile } from '@nestjs/common';
import { Client, ID, type Models, type Storage } from 'node-appwrite';
import { InputFile } from 'node-appwrite/file';

/** The subset of `Express.Multer.File` that uploads need. */
export interface UploadedFileLike {
  buffer: Uint8Array;
  originalname?: string;
  mimetype?: string;
  size?: number;
}

export interface UploadOptions {
  /** Defaults to `ID.unique()`. */
  fileId?: string;
  /** Defaults to the sanitised upload name. */
  filename?: string;
  permissions?: string[];
  onProgress?: (progress: { progress: number; sizeUploaded: number; chunksTotal: number }) => void;
}

export interface DownloadOptions {
  /**
   * Honoured only for types that can't execute script (raster images, PDF,
   * plain text). Anything else, notably HTML and SVG, stays an attachment.
   */
  inline?: boolean;
  /** Bytes. The file is buffered in memory; larger files get 413. Defaults to 50 MB. */
  maxSize?: number;
}

const SAFE_INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'application/pdf',
  'text/plain',
]);

let cjsInputFile: typeof InputFile | undefined;

/**
 * The SDK recognises uploads with `instanceof InputFile`, and its CommonJS and
 * ESM builds each have their own class, so match the build of `storage`.
 */
function inputFileClassFor(storage: Storage): typeof InputFile {
  if (storage.client instanceof Client) return InputFile;
  cjsInputFile ??= (
    createRequire(import.meta.url)('node-appwrite/file') as { InputFile: typeof InputFile }
  ).InputFile;
  return cjsInputFile;
}

// oxlint-disable-next-line no-control-regex -- intentional
const UNSAFE_NAME_CHARACTERS = /[\x00-\x1f\x7f"]/g;

/** Strips directories, control characters and quotes; caps the length at 255. */
export function cleanFileName(name: string | undefined, fallback = 'file'): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(UNSAFE_NAME_CHARACTERS, '').trim().slice(0, 255);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

/**
 * Uploads a file from `FileInterceptor`. Name and type are client-supplied:
 * validate with `ParseFilePipe` first.
 */
export async function uploadFile(
  storage: Storage,
  bucketId: string,
  file: UploadedFileLike,
  options: UploadOptions = {},
): Promise<Models.File> {
  if (!file?.buffer) {
    throw new Error(
      'nestjs-appwrite-sdk: uploadFile() needs a file with a buffer, as FileInterceptor gives.',
    );
  }
  const File = inputFileClassFor(storage);
  return storage.createFile({
    bucketId,
    fileId: options.fileId ?? ID.unique(),
    file: File.fromBuffer(file.buffer, cleanFileName(options.filename ?? file.originalname)),
    permissions: options.permissions,
    onProgress: options.onProgress,
  });
}

/** RFC 6266 header with an ASCII fallback and an RFC 5987 UTF-8 name. */
export function contentDisposition(type: 'inline' | 'attachment', name: string): string {
  const clean = cleanFileName(name);
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/[\\"]/g, '_');
  const encoded = encodeURIComponent(clean).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Returns a file as a `StreamableFile` with type, length and a safe
 * `Content-Disposition`. Permissions are those of `storage`'s client.
 */
export async function downloadFile(
  storage: Storage,
  bucketId: string,
  fileId: string,
  options: DownloadOptions = {},
): Promise<StreamableFile> {
  const file = await storage.getFile({ bucketId, fileId });
  const maxSize = options.maxSize ?? 50 * 1024 * 1024;
  if (file.sizeOriginal > maxSize) {
    throw new HttpException(
      'The file is too large to download through this server.',
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  }
  const data = await storage.getFileDownload({ bucketId, fileId });
  const type = (file.mimeType || 'application/octet-stream').toLowerCase().split(';')[0]!.trim();
  const inline = options.inline === true && SAFE_INLINE_TYPES.has(type);
  const bytes = Buffer.from(data);
  return new StreamableFile(bytes, {
    type,
    disposition: contentDisposition(inline ? 'inline' : 'attachment', file.name),
    length: bytes.length,
  });
}
