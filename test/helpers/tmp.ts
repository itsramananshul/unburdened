// Temp directories for tests live inside the repo's gitignored .test-env/tmp folder.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve, sep } from 'node:path';

export const TEST_ENV_DIR = resolve('.test-env');
export const TEST_TMP_ROOT = resolve(TEST_ENV_DIR, 'tmp');

export function makeTempDir(prefix = 't'): string {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(resolve(TEST_TMP_ROOT, `${prefix}-`));
}

export function cleanupDir(dir: string): void {
  const resolved = resolve(dir);
  if (!resolved.startsWith(TEST_TMP_ROOT + sep)) {
    throw new Error(`refusing to remove directory outside ${TEST_TMP_ROOT}: ${resolved}`);
  }
  rmSync(resolved, { recursive: true, force: true });
}

export function randomSecret(bytes = 18): string {
  return randomBytes(bytes).toString('base64url');
}
