import {
  Controller,
  Get,
  type INestApplication,
  MaxFileSizeValidator,
  Param,
  ParseFilePipe,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  AppwriteSession,
  CurrentUser,
  type UploadedFileLike,
  downloadFile,
  ownerPermissions,
  uploadFile,
} from '../../src/index.js';
import { Storage } from 'node-appwrite';
import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adminClient,
  bootApp,
  createUser,
  deleteCreatedUsers,
  type Person,
  sessionFor,
} from './support/app.js';
import { BUCKET } from './support/env.js';

@Controller('files')
class FilesController {
  @Post()
  @UseInterceptors(FileInterceptor('file'))
  upload(
    @UploadedFile(
      new ParseFilePipe({ validators: [new MaxFileSizeValidator({ maxSize: 20_000_000 })] }),
    )
    file: UploadedFileLike,
    @AppwriteSession(Storage) storage: Storage,
    @CurrentUser('$id') userId: string,
  ) {
    return uploadFile(storage, BUCKET, file, { permissions: ownerPermissions(userId) });
  }

  @Get(':id')
  download(
    @AppwriteSession(Storage) storage: Storage,
    @Param('id') id: string,
    @Query('inline') inline?: string,
    @Query('max') max?: string,
  ) {
    return downloadFile(storage, BUCKET, id, {
      inline: inline === '1',
      maxSize: max ? Number(max) : undefined,
    });
  }
}

let app: INestApplication;
let ana: Person & { secret: string };
let ben: Person & { secret: string };
const files: string[] = [];
const http = () => request(app.getHttpServer());
const header = (who: { secret: string }) => ({ 'X-Appwrite-Session': who.secret });

// 1x1 PNG
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWMLZgAAAABJRU5ErkJggg==',
  'base64',
);

const upload = async (data: Buffer, name: string, type: string, who = ana) => {
  const res = await http()
    .post('/files')
    .set(header(who))
    .attach('file', data, { filename: name, contentType: type });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  files.push(res.body.$id);
  return res.body;
};
const binary = (test: request.Test) =>
  test.buffer(true).parse((res, done) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });

beforeAll(async () => {
  app = await bootApp({ controllers: [FilesController] });
  const first = await createUser();
  const second = await createUser();
  ana = { ...first, secret: await sessionFor(first) };
  ben = { ...second, secret: await sessionFor(second) };
});

afterAll(async () => {
  const storage = new Storage(adminClient());
  for (const fileId of files) {
    await storage.deleteFile({ bucketId: BUCKET, fileId }).catch(() => {});
  }
  await deleteCreatedUsers();
  await app?.close();
});

describe('file storage', () => {
  it('uploads and downloads the same bytes as an attachment', async () => {
    const file = await upload(Buffer.from('hello appwrite'), 'note.txt', 'text/plain');
    expect(file.name).toBe('note.txt');
    const res = await binary(http().get(`/files/${file.$id}`).set(header(ana))).expect(200);
    expect(res.body.toString()).toBe('hello appwrite');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="note.txt"/);
    expect(res.headers['content-length']).toBe('14');
  });

  it('shows a PNG inline when asked', async () => {
    const file = await upload(png, 'dot.png', 'image/png');
    const res = await binary(http().get(`/files/${file.$id}?inline=1`).set(header(ana))).expect(
      200,
    );
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toMatch(/^inline/);
    expect(res.body.equals(png)).toBe(true);
  });

  it.each([
    ['page.html', 'text/html', '<!doctype html><script>alert(1)</script>'],
    [
      'image.svg',
      'image/svg+xml',
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script/></svg>',
    ],
  ])('never shows %s inline', async (name, type, content) => {
    const file = await upload(Buffer.from(content), name, type);
    const res = await binary(http().get(`/files/${file.$id}?inline=1`).set(header(ana))).expect(
      200,
    );
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('cleans the file name', async () => {
    const file = await upload(Buffer.from('x'), '../../etc/passwd', 'text/plain');
    expect(file.name).toBe('passwd');
  });

  it('keeps a non-ASCII name', async () => {
    const file = await upload(Buffer.from('x'), 'ok.txt', 'text/plain');
    const named = await uploadFile(
      new Storage(adminClient()),
      BUCKET,
      { buffer: Buffer.from('x') },
      { filename: 'résumé 履歴.txt', permissions: ownerPermissions(ana.id) },
    );
    files.push(named.$id);
    expect(file.name).toBe('ok.txt');
    expect(named.name).toBe('résumé 履歴.txt');
    const res = await binary(http().get(`/files/${named.$id}`).set(header(ana))).expect(200);
    expect(res.headers['content-disposition']).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9");
  });

  it('uploads a file larger than one chunk and reports progress', async () => {
    const big = randomBytes(12 * 1024 * 1024);
    const progress: number[] = [];
    const file = await uploadFile(
      new Storage(adminClient()),
      BUCKET,
      { buffer: big, originalname: 'big.bin' },
      { permissions: ownerPermissions(ana.id), onProgress: (p) => progress.push(p.progress) },
    );
    files.push(file.$id);
    expect(file.sizeOriginal).toBe(big.length);
    expect(progress.at(-1)).toBe(100);
    const res = await binary(http().get(`/files/${file.$id}`).set(header(ana))).expect(200);
    const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
    expect(hash(res.body)).toBe(hash(big));
  });

  it('answers 413 above maxSize', async () => {
    const file = await upload(Buffer.from('0123456789'), 'ten.txt', 'text/plain');
    await http().get(`/files/${file.$id}?max=5`).set(header(ana)).expect(413);
  });

  it("refuses another user's file", async () => {
    const file = await upload(Buffer.from('secret'), 'secret.txt', 'text/plain');
    const res = await http().get(`/files/${file.$id}`).set(header(ben));
    expect([401, 404], JSON.stringify(res.body)).toContain(res.status);
  });
});
