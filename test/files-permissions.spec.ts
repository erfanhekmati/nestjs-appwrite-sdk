import { createRequire } from 'node:module';
import { Client, Storage } from 'node-appwrite';
import { describe, expect, it, vi } from 'vitest';
import {
  cleanFileName,
  contentDisposition,
  downloadFile,
  ownerPermissions,
  publicReadPermissions,
  signedInReadPermissions,
  teamPermissions,
  uploadFile,
} from '../src/index.js';

const require = createRequire(import.meta.url);

/** A storage whose client records what it would send instead of sending it. */
function recordingStorage(ClientClass: typeof Client, StorageClass: typeof Storage) {
  const client = new ClientClass()
    .setEndpoint('http://appwrite.test/v1')
    .setProject('p')
    .setKey('k');
  const call = vi.fn().mockResolvedValue({ $id: 'f1' });
  client.call = call;
  return { storage: new StorageClass(client), call };
}

describe('uploadFile', () => {
  const file = {
    buffer: Buffer.from('hello'),
    originalname: '../../etc/pass"wd\u0000.txt',
    mimetype: 'text/plain',
  };

  it.each([
    ['ESM', Client, Storage],
    ['CommonJS', require('node-appwrite').Client, require('node-appwrite').Storage],
  ])(
    'sends a real file with the %s build of node-appwrite',
    async (_, ClientClass, StorageClass) => {
      const { storage, call } = recordingStorage(ClientClass, StorageClass);
      await uploadFile(storage, 'docs', file, { fileId: 'f1', permissions: ['read("any")'] });
      const payload = call.mock.calls[0]![3] as Record<string, unknown>;
      // The SDK turns a recognised InputFile into a File; an unrecognised one would be sent as JSON.
      expect(payload.file).toBeInstanceOf(Blob);
      expect((payload.file as File).name).toBe('passwd.txt');
      expect(payload).toMatchObject({ fileId: 'f1', permissions: ['read("any")'] });
    },
  );

  it('refuses a file without a buffer', async () => {
    const { storage } = recordingStorage(Client, Storage);
    await expect(uploadFile(storage, 'docs', {} as never)).rejects.toThrow(/buffer/);
  });
});

describe('downloadFile', () => {
  function storageWith(name: string, mimeType: string, sizeOriginal = 4) {
    return {
      getFile: vi.fn().mockResolvedValue({ name, mimeType, sizeOriginal }),
      getFileDownload: vi.fn().mockResolvedValue(new TextEncoder().encode('data').buffer),
    } as unknown as Storage;
  }

  it('sends an attachment with a safe name by default', async () => {
    const file = await downloadFile(storageWith('report "final".pdf', 'application/pdf'), 'b', 'f');
    const headers = file.getHeaders();
    expect(headers.type).toBe('application/pdf');
    expect(headers.length).toBe(4);
    expect(headers.disposition).toBe(
      `attachment; filename="report final.pdf"; filename*=UTF-8''report%20final.pdf`,
    );
  });

  it('refuses files larger than maxSize before downloading them', async () => {
    const storage = storageWith('big.bin', 'application/octet-stream', 60 * 1024 * 1024);
    await expect(downloadFile(storage, 'b', 'f')).rejects.toMatchObject({ status: 413 });
    expect(storage.getFileDownload).not.toHaveBeenCalled();
    await expect(
      downloadFile(storage, 'b', 'f', { maxSize: 100 * 1024 * 1024 }),
    ).resolves.toBeDefined();
  });

  it('shows safe types inline on request, but never HTML or SVG', async () => {
    const png = await downloadFile(storageWith('a.png', 'image/png'), 'b', 'f', { inline: true });
    expect(png.getHeaders().disposition).toMatch(/^inline;/);
    for (const type of ['text/html', 'image/svg+xml', 'application/javascript']) {
      const risky = await downloadFile(storageWith('x', type), 'b', 'f', { inline: true });
      expect(risky.getHeaders().disposition, type).toMatch(/^attachment;/);
    }
  });
});

describe('file names', () => {
  it('drops paths, control characters and quotes', () => {
    expect(cleanFileName('C:\\Users\\me\\a"b\r\n.txt')).toBe('ab.txt');
    expect(cleanFileName('..')).toBe('file');
    expect(cleanFileName(undefined, 'upload')).toBe('upload');
    expect(cleanFileName('x'.repeat(300))).toHaveLength(255);
  });

  it('encodes non-ASCII names for Content-Disposition', () => {
    expect(contentDisposition('attachment', 'résumé.pdf')).toBe(
      `attachment; filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`,
    );
  });
});

describe('permission helpers', () => {
  it('builds owner, team, signed-in and public permissions', () => {
    expect(ownerPermissions('u1')).toEqual([
      'read("user:u1")',
      'update("user:u1")',
      'delete("user:u1")',
    ]);
    expect(ownerPermissions('u1', { write: false })).toEqual(['read("user:u1")']);
    expect(teamPermissions('t1')).toEqual(['read("team:t1")']);
    expect(teamPermissions('t1', { role: 'owner', write: true })).toEqual([
      'read("team:t1/owner")',
      'update("team:t1/owner")',
      'delete("team:t1/owner")',
    ]);
    expect(signedInReadPermissions()).toEqual(['read("users")']);
    expect(publicReadPermissions()).toEqual(['read("any")']);
  });

  it('refuses IDs that could inject other roles', () => {
    expect(() => ownerPermissions('x"), read("any')).toThrow(/user ID/);
    expect(() => teamPermissions('')).toThrow(/team ID/);
    expect(() => teamPermissions('t1', { role: 'a/b' })).toThrow(/role/);
    expect(() => ownerPermissions('a'.repeat(37))).toThrow(/user ID/);
  });
});
