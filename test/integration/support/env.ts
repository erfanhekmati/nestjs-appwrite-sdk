/** Which server the integration tests run against, and what they make there. */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Variables already set in the environment win over the file.
const file = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(file)) process.loadEnvFile(file);

const required = (key: string): string => {
  const value = process.env[key];
  if (!value) {
    throw new Error(
      `Set ${key}, in the environment or in ${file}. See test/integration/.env.example.`,
    );
  }
  return value;
};

export const env = {
  endpoint: required('APPWRITE_ENDPOINT'),
  projectId: required('APPWRITE_PROJECT_ID'),
  apiKey: required('APPWRITE_API_KEY'),
  mailpit: process.env.MAILPIT_URL || 'http://localhost:8025',
  webhooks: Boolean(process.env.APPWRITE_WEBHOOKS),
};

// The suite empties these tables, so they have names a real project is unlikely to use.
export const DATABASE = 'sdk-integration';
export const BUCKET = 'sdk-integration';
