import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function temporaryPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'survey-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, 'survey.sqlite');
}
