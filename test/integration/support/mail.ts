/** Reads what Appwrite sent, from Mailpit. */
const seen = new Set<string>();

export interface Mail {
  subject: string;
  html: string;
  text: string;
}

const read = async <T>(url: string): Promise<T> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Mailpit answered ${response.status} for ${url}`);
  return (await response.json()) as T;
};

export async function waitForMail(
  mailpit: string,
  address: string,
  match: (mail: Mail) => boolean = () => true,
  // Shorter than the test timeout, so that this error is the one reported.
  timeoutMs = 45_000,
): Promise<Mail> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const query = encodeURIComponent(`to:"${address}"`);
    const found = await read<{ messages?: { ID: string }[] }>(
      `${mailpit}/api/v1/search?query=${query}`,
    );
    for (const { ID } of found.messages ?? []) {
      if (seen.has(ID)) continue;
      const body = await read<{ Subject: string; HTML?: string; Text?: string }>(
        `${mailpit}/api/v1/message/${ID}`,
      );
      const mail = { subject: body.Subject, html: body.HTML ?? '', text: body.Text ?? '' };
      if (match(mail)) {
        seen.add(ID);
        return mail;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`no matching mail for ${address} within ${timeoutMs} ms`);
}

export const linkIn = (mail: Mail, path: string): string | undefined =>
  [...`${mail.html}\n${mail.text}`.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)]
    .map(([url]) => url.replaceAll('&amp;', '&'))
    .find((url) => url.includes(path) && url.includes('secret='));

export const codeIn = (mail: Mail): string | undefined => {
  const visible = mail.html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return /(?<![\w#])\d{6}(?!\w)/.exec(visible || mail.text)?.[0];
};
