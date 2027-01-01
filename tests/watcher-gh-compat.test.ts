/**
 * SkullAi runs Debian's gh 2.46, where `gh pr edit` fails on GitHub's
 * Projects (classic) deprecation. Anything run there must use `gh api`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const files = [
  ...readdirSync('scripts').filter((f) => f.endsWith('.sh')).map((f) => join('scripts', f)),
  ...readdirSync('.opencode/agents').map((f) => join('.opencode/agents', f)),
];

describe('local automation works with the installed gh', () => {
  it.each(files)('%s does not use gh pr edit or gh issue edit', (file) => {
    expect(readFileSync(file, 'utf8')).not.toMatch(/gh (pr|issue) edit/);
  });
});
