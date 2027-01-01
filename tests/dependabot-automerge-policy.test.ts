/**
 * Runs the policy script from dependabot-automerge.yml against a stub `gh`,
 * so the merge/hold decision is tested without GitHub.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/dependabot-automerge.yml', 'utf8');

/** The `run: |` block of the policy step (the last step in the file). */
const policy = workflow
  .slice(workflow.indexOf('run: |') + 'run: |'.length)
  .replace(/^ {10}/gm, '');

const STUB = `#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
case "$*" in
  "pr diff"*) printf '%s\\n' $STUB_FILES ;;
  api*) printf '%s\\n' $STUB_AUTHORS ;;
esac
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'automerge-'));
  writeFileSync(join(dir, 'gh'), STUB);
  chmodSync(join(dir, 'gh'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(opts: { ecosystem?: string; type?: string; deps?: string; files?: string; authors?: string } = {}): string {
  const log = join(dir, 'log');
  writeFileSync(log, '');
  execFileSync('bash', ['--norc', '-eo', 'pipefail', '-c', policy], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      GH_LOG: log,
      GH_REPO: 'o/r',
      PR_URL: 'https://example.invalid/pr/1',
      PR_NUMBER: '1',
      UPDATE_TYPE: opts.type ?? 'version-update:semver-minor',
      ECOSYSTEM: opts.ecosystem ?? 'npm_and_yarn',
      DEPENDENCY_NAMES: opts.deps ?? 'uuid',
      STUB_FILES: opts.files ?? 'package.json package-lock.json',
      STUB_AUTHORS: opts.authors ?? 'dependabot[bot]',
    },
  });
  return readFileSync(log, 'utf8');
}

const MERGE = 'pr merge --auto --squash';
const DISARM = 'pr merge --disable-auto';

function expectHeld(log: string): void {
  expect(log).not.toContain(MERGE);
  expect(log).toContain(DISARM);
  expect(log).toContain('--add-label needs-review');
  // needs-human is reserved for "the fixer gave up": dep-watch skips it.
  expect(log).not.toContain('--add-label needs-human');
}

describe('dependabot auto-merge policy', () => {
  it('arms auto-merge for a minor bump', () => {
    const log = run();
    expect(log).toContain(MERGE);
    expect(log).toContain('--remove-label needs-review');
  });

  it('holds a major bump', () => {
    expectHeld(run({ type: 'version-update:semver-major' }));
  });

  it('arms auto-merge for a major GitHub Actions bump', () => {
    const log = run({
      ecosystem: 'github_actions',
      type: 'version-update:semver-major',
      files: '.github/workflows/ci.yml',
    });
    expect(log).toContain(MERGE);
  });

  it('still holds a major Actions bump once someone else has changed a workflow', () => {
    expectHeld(run({
      ecosystem: 'github_actions',
      type: 'version-update:semver-major',
      files: '.github/workflows/ci.yml',
      authors: 'dependabot[bot] owner',
    }));
  });

  it('holds an Electron bump', () => {
    expectHeld(run({ deps: '@electron-forge/cli, electron' }));
  });

  it('holds a change under src/main/', () => {
    expectHeld(run({ files: 'src/main/index.ts' }));
  });

  it('merges a fixer commit that only changes source', () => {
    const log = run({ files: 'package.json src/server/app.ts', authors: 'dependabot[bot] owner' });
    expect(log).toContain(MERGE);
  });

  it.each([
    'tests/api.test.ts',
    'vitest.config.ts',
    'tsconfig.json',
    '.github/workflows/ci.yml',
    'scripts/dep-fix.sh',
    'packages/companion-module-pconair/tsconfig.json',
  ])('holds a fixer commit that changes a check (%s)', (file) => {
    expectHeld(run({ files: `package.json ${file}`, authors: 'dependabot[bot] owner' }));
  });

  it('merges a Dependabot-only workflow bump', () => {
    expect(run({ files: '.github/workflows/ci.yml' })).toContain(MERGE);
  });

  it('runs for every push to a Dependabot PR, including the fixer push', () => {
    expect(workflow).toContain("github.event.pull_request.user.login == 'dependabot[bot]'");
  });
});
