import { createRequire } from 'node:module';
import { HttpException, HttpStatus, StreamableFile } from '@nestjs/common';
import { Client, ID, type Models, type Storage } from 'node-appwrite';
import { InputFile } from 'node-appwrite/file';

/** A file from Nest's `FileInterceptor` (multer), or anything with the same fields. */
export interface UploadedFileLike {
  buffer: Uint8Array;
  originalname?: string;
  mimetype?: string;
  size?: number;
}

export interface UploadOptions {
  /** File ID. Defaults to `ID.unique()`. */
  fileId?: string;
  /** File name to store. Defaults to the uploaded name, cleaned up. */
  filename?: string;
  /** File permissions, for example from `ownerPermissions(userId)`. */
  permissions?: string[];
  onProgress?: (progress: { progress: number; sizeUploaded: number; chunksTotal: number }) => void;
}

export interface DownloadOptions {
  /**
   * Ask the browser to show the file instead of saving it. Only honoured for
   * types that cannot run scripts (images other than SVG, PDF, plain text,
   * audio and video); everything else is still sent as an attachment.
   */
  inline?: boolean;
  /**
   * Largest file to load, in bytes, since the whole file is held in memory.
   * Larger files get `413`. Defaults to 50 MB.
   */
  maxSize?: number;
}

/** Types a browser can display without running scripts from the file. */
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
 * node-appwrite checks uploads with `instanceof InputFile`, and its CommonJS
 * and ESM builds have separate classes. Use the one from the build that the
 * storage's client came from.
 */
function inputFileClassFor(storage: Storage): typeof InputFile {
  if (storage.client instanceof Client) return InputFile;
  cjsInputFile ??= (
    createRequire(import.meta.url)('node-appwrite/file') as { InputFile: typeof InputFile }
  ).InputFile;
  return cjsInputFile;
}

// oxlint-disable-next-line no-control-regex -- stripping control characters is the point
const UNSAFE_NAME_CHARACTERS = /[\x00-\x1f\x7f"]/g;

/** A file name without paths, control characters or quotes, at most 255 characters. */
export function cleanFileName(name: string | undefined, fallback = 'file'): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(UNSAFE_NAME_CHARACTERS, '').trim().slice(0, 255);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

/**
 * Uploads a file from Nest's `FileInterceptor`. Validate size and type with
 * `ParseFilePipe` first; the uploaded name and type come from the client.
 *
 * @example
 * @Post('avatar')
 * @UseInterceptors(FileInterceptor('file'))
 * upload(
 *   @UploadedFile(new ParseFilePipe({ validators: [new MaxFileSizeValidator({ maxSize: 5e6 })] })) file: Express.Multer.File,
 *   @AppwriteSession(Storage) storage: Storage,
 *   @CurrentUser('$id') userId: string,
 * ) {
 *   return uploadFile(storage, 'avatars', file, { permissions: ownerPermissions(userId) });
 * }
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

/** `attachment; filename="..."; filename*=UTF-8''...`, safe for any file name. */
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
 * Downloads a file into a `StreamableFile` to return from a route, with its
 * type, size and name. With a user's `Storage`, Appwrite checks that user's
 * permissions. The whole file is held in memory, so prefer Appwrite's own
 * URLs (or file tokens) for very large files.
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
