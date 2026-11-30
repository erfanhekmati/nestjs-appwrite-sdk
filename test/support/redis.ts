import { type Socket, connect } from 'node:net';

/** The URL of a real Redis or Valkey. Tests that need one are skipped without it. */
export const redisUrl = process.env.TEST_REDIS_URL;

type Reply = string | number | null | Error | Reply[];

/** Just enough of a Redis client to run scripts, so that the tests need no package. */
export class TestRedis {
  private readonly waiting: { resolve(reply: Reply): void; reject(error: unknown): void }[] = [];
  private received = '';

  private constructor(private readonly socket: Socket) {
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => {
      this.received += String(chunk);
      for (let read = parse(this.received, 0); read; read = parse(this.received, 0)) {
        this.received = this.received.slice(read.end);
        const waiting = this.waiting.shift();
        if (read.reply instanceof Error) waiting?.reject(read.reply);
        else waiting?.resolve(read.reply);
      }
    });
    socket.on('error', (error) => this.waiting.splice(0).forEach(({ reject }) => reject(error)));
  }

  static connect(url: string): Promise<TestRedis> {
    const { hostname, port } = new URL(url);
    return new Promise((resolve, reject) => {
      const socket = connect(Number(port || 6379), hostname, () => resolve(new TestRedis(socket)));
      socket.once('error', reject);
    });
  }

  call(...args: (string | number)[]): Promise<Reply> {
    const parts = args.map((arg) => `$${Buffer.byteLength(String(arg))}\r\n${arg}\r\n`);
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.socket.write(`*${args.length}\r\n${parts.join('')}`);
    });
  }

  /** As ioredis does it. */
  eval(script: string, numberOfKeys: number, ...rest: (string | number)[]): Promise<Reply> {
    return this.call('EVAL', script, numberOfKeys, ...rest);
  }

  close(): void {
    this.socket.destroy();
  }
}

/** `undefined` while the reply hasn't arrived in full. */
function parse(text: string, start: number): { reply: Reply; end: number } | undefined {
  const lineEnd = text.indexOf('\r\n', start);
  if (lineEnd < 0) return undefined;
  const line = text.slice(start + 1, lineEnd);
  let end = lineEnd + 2;
  switch (text[start]) {
    case '+':
      return { reply: line, end };
    case '-':
      return { reply: new Error(line), end };
    case ':':
      return { reply: Number(line), end };
    case '$': {
      const length = Number(line);
      if (length < 0) return { reply: null, end };
      if (text.length < end + length + 2) return undefined;
      return { reply: text.slice(end, end + length), end: end + length + 2 };
    }
    default: {
      const items: Reply[] = [];
      for (let i = 0; i < Number(line); i++) {
        const item = parse(text, end);
        if (!item) return undefined;
        items.push(item.reply);
        end = item.end;
      }
      return { reply: items, end };
    }
  }
}
