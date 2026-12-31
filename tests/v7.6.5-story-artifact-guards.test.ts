import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  appendStoryEvent,
  computeState,
  hasSubstantiveReviewRecord,
  validateStoryTransition,
} from '../src/runtime/state.js';
import { buildBackfilledStory } from '../src/runtime/story-backfill.js';
import { runFreshContextLoop } from '../src/runtime/loop-runner.js';
import { scripts } from '../src/templates/scripts.js';

const PKG_ROOT = join(import.meta.dirname, '..');
const RT_DIST = join(PKG_ROOT, 'dist', 'runtime', 'cadenz-rt.mjs');
const SKILLS_DIR = join(PKG_ROOT, 'src', 'templates', 'skills');

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'cadenz-v765-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function installBashScript(sandbox: string, name: string): string {
  const all = scripts({ cadenzDir: '.cadenz', outputDir: 'docs/cadenz', cliVersion: '7.6.5' });
  const entry = all.find((s) => s.path === `.cadenz/scripts/${name}`);
  if (!entry) throw new Error(`Script not found: ${name}`);
  const outPath = join(sandbox, '.cadenz', 'scripts', name);
  mkdirSync(join(sandbox, '.cadenz', 'scripts'), { recursive: true });
  writeFileSync(outPath, entry.content, 'utf-8');
  chmodSync(outPath, 0o755);
  return outPath;
}

describe('Cadenz v7.6.5 (Fixes #102) — Story Artifact Guards, Strict Lifecycle & Story Backfill', () => {
  it('enforces story file existence, no pending->done jump, and completed ## Review Record in cadenz-rt state append', () => {
    const dir = makeTmp();
    const outDir = join(dir, 'docs', 'cadenz');
    const eventsDir = join(outDir, 'events');
    const storiesDir = join(outDir, 'stories');
    mkdirSync(storiesDir, { recursive: true });
    mkdirSync(join(dir, '.cadenz'), { recursive: true });

    // Seed story in pending state
    appendStoryEvent(eventsDir, { story: '14-7-cap', kind: 'created', status: 'pending' });

    // 1. Missing story file blocks review and done
    const missingReview = spawnSync(
      process.execPath,
      [RT_DIST, 'state', 'append', '--root', dir, '--story', '14-7-cap', '--kind', 'status', '--status', 'review'],
      { encoding: 'utf-8' },
    );
    expect(missingReview.status).toBe(1);
    expect(missingReview.stderr).toContain('docs/cadenz/stories/14-7-cap.md');
    expect(missingReview.stderr).toContain('story-backfill');

    // Create story file with pending placeholder Review Record
    const storyPath = join(storiesDir, '14-7-cap.md');
    writeFileSync(
      storyPath,
      '# Story: 14-7-cap\n\n## Dev Agent Record\n- Done\n\n## Review Record\n\n<!-- pending cadenz-review -->\n',
      'utf-8',
    );
    expect(hasSubstantiveReviewRecord(readFileSync(storyPath, 'utf-8'))).toBe(false);

    // 2. Direct pending -> done jump is refused even when story file exists
    const directDone = validateStoryTransition({
      projectRoot: dir,
      outputDir: 'docs/cadenz',
      eventsDir,
      story: '14-7-cap',
      kind: 'done',
      status: 'done',
    });
    expect(directDone.ok).toBe(false);
    expect(directDone.errors.some((e) => e.includes('direct transition'))).toBe(true);
    expect(directDone.errors.some((e) => e.includes('Review Record'))).toBe(true);

    // 3. Progress pending -> in-progress -> review succeeds once story file exists
    const toInProgress = spawnSync(
      process.execPath,
      [RT_DIST, 'state', 'append', '--root', dir, '--story', '14-7-cap', '--kind', 'status', '--status', 'in-progress'],
      { encoding: 'utf-8' },
    );
    expect(toInProgress.status, toInProgress.stderr).toBe(0);

    const toReview = spawnSync(
      process.execPath,
      [RT_DIST, 'state', 'append', '--root', dir, '--story', '14-7-cap', '--kind', 'status', '--status', 'review'],
      { encoding: 'utf-8' },
    );
    expect(toReview.status, toReview.stderr).toBe(0);

    // 4. review -> done still refused while Review Record is only a placeholder comment
    const doneWithoutReview = spawnSync(
      process.execPath,
      [RT_DIST, 'state', 'append', '--root', dir, '--story', '14-7-cap', '--kind', 'done', '--status', 'done'],
      { encoding: 'utf-8' },
    );
    expect(doneWithoutReview.status).toBe(1);
    expect(doneWithoutReview.stderr).toContain('Review Record');

    // 5. Add real Review Record -> done succeeds cleanly!
    writeFileSync(
      storyPath,
      '# Story: 14-7-cap\n\n## Dev Agent Record\n- Tests green\n\n## Review Record\n\n- **Verdict:** PASS (0 Important, 0 Nit)\n',
      'utf-8',
    );
    expect(hasSubstantiveReviewRecord(readFileSync(storyPath, 'utf-8'))).toBe(true);

    const doneValid = spawnSync(
      process.execPath,
      [RT_DIST, 'state', 'append', '--root', dir, '--story', '14-7-cap', '--kind', 'done', '--status', 'done'],
      { encoding: 'utf-8' },
    );
    expect(doneValid.status, doneValid.stderr).toBe(0);
    expect(computeState(eventsDir).stories['14-7-cap']?.status).toBe('done');

    // 6. Explicit --force override works for emergency/migration cases
    const forced = spawnSync(
      process.execPath,
      [RT_DIST, 'state', 'append', '--root', dir, '--story', '99-1-override', '--kind', 'done', '--status', 'done', '--force'],
      { encoding: 'utf-8' },
    );
    expect(forced.status, forced.stderr).toBe(0);
  });

  it('transitions runFreshContextLoop to review without Review Record, done with Review Record, and blocked if story file missing', () => {
    const dir = makeTmp();
    const outDir = join(dir, 'docs', 'cadenz');
    const storiesDir = join(outDir, 'stories');
    mkdirSync(storiesDir, { recursive: true });

    // Case A: stories/ exists but story file missing -> blocked
    const blockedRes = runFreshContextLoop(
      { story: '14-7-missing', cwd: dir, maxIterations: 1 },
      () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    );
    expect(blockedRes.status).toBe('blocked');
    expect(blockedRes.reason).toContain('story-backfill');

    // Case B: story file exists without Review Record -> status transitions to review (not done)
    const reviewStoryPath = join(storiesDir, '14-8-needs-review.md');
    writeFileSync(reviewStoryPath, '# Story 14-8\n\n## Dev Agent Record\n- ok\n', 'utf-8');
    const reviewRes = runFreshContextLoop(
      { story: '14-8-needs-review', cwd: dir, maxIterations: 1 },
      () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    );
    expect(reviewRes.status).toBe('complete');
    expect(computeState(join(outDir, 'events')).stories['14-8-needs-review']?.status).toBe('review');

    // Case C: story file exists WITH substantive Review Record -> status transitions to done
    const doneStoryPath = join(storiesDir, '14-9-reviewed.md');
    writeFileSync(
      doneStoryPath,
      '# Story 14-9\n\n## Dev Agent Record\n- ok\n\n## Review Record\n- Verdict: PASS\n',
      'utf-8',
    );
    const doneRes = runFreshContextLoop(
      { story: '14-9-reviewed', cwd: dir, maxIterations: 1 },
      () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    );
    expect(doneRes.status).toBe('complete');
    expect(computeState(join(outDir, 'events')).stories['14-9-reviewed']?.status).toBe('done');
  });

  it('reconstructs missing story artifacts cleanly via story-backfill from epics.md and git history', () => {
    const dir = makeTmp();
    spawnSync('git', ['init', '-b', 'main'], { cwd: dir });
    spawnSync('git', ['config', 'user.email', 'ci@cadenz.test'], { cwd: dir });
    spawnSync('git', ['config', 'user.name', 'CI'], { cwd: dir });

    const outDir = join(dir, 'docs', 'cadenz');
    mkdirSync(join(outDir, 'epics-context'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });

    writeFileSync(
      join(outDir, 'epics.md'),
      [
        '# Epics',
        '### Epic 14: Public Calculators',
        '#### Story 14.7: Public Cap Calculator',
        '**As a** visitor, **I want** to estimate cap limits, **so that** I can compare plans.',
        '**Acceptance Criteria:**',
        '- Given valid salary input, when submitted, then cap total renders within 100ms.',
        '**Tasks:**',
        '- [ ] Implement cap calculator logic',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(join(outDir, 'epics-context', 'epic-14-context.md'), '# Epic 14 Context\n', 'utf-8');
    writeFileSync(join(dir, 'src', 'cap-calculator.ts'), 'export const calcCap = (n: number) => n * 0.2;\n', 'utf-8');
    spawnSync('git', ['add', '.'], { cwd: dir });
    spawnSync('git', ['commit', '-m', 'feat(14-7-public-cap-calculator): add calculator'], { cwd: dir });
    const sha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf-8' }).stdout.trim();

    const cliRes = spawnSync(
      process.execPath,
      [RT_DIST, 'story-backfill', '--root', dir, '--story', '14-7-public-cap-calculator', '--commit', sha, '--write'],
      { encoding: 'utf-8' },
    );
    expect(cliRes.status, cliRes.stderr).toBe(0);
    const parsed = JSON.parse(cliRes.stdout);
    expect(parsed.written).toBe(true);
    expect(parsed.matchedInEpics).toBe(true);
    expect(parsed.filesFound).toContain('src/cap-calculator.ts');

    const backfilled = readFileSync(join(outDir, 'stories', '14-7-public-cap-calculator.md'), 'utf-8');
    expect(backfilled).toContain('backfilled: true');
    expect(backfilled).toContain('status: "review"');
    expect(backfilled).toContain('Public Cap Calculator');
    expect(backfilled).toContain('Given valid salary input');
    expect(backfilled).toContain('`src/cap-calculator.ts`');
    expect(backfilled).toContain('<!-- pending cadenz-review -->');

    // Refuses overwrite without --force
    expect(() =>
      buildBackfilledStory({ projectRoot: dir, story: '14-7-public-cap-calculator', write: true }),
    ).toThrow(/already exists/);
  });

  it('enforces story artifact guards in sync-state.sh and validate-state.sh', () => {
    const dir = makeTmp();
    const outDir = join(dir, 'docs', 'cadenz');
    const storiesDir = join(outDir, 'stories');
    mkdirSync(storiesDir, { recursive: true });

    const syncScript = installBashScript(dir, 'sync-state.sh');
    const validateScript = installBashScript(dir, 'validate-state.sh');
    const stateYamlPath = join(outDir, 'state.yaml');

    writeFileSync(
      stateYamlPath,
      [
        'schema_version: 4',
        'corrections_pointer: "docs/cadenz/state-corrections.yaml"',
        'corrections_count: 0',
        'pipeline:',
        '  current_phase: "dev"',
        '  phases: {}',
        'sprint:',
        '  active_epic: 14',
        '  umbrella_branch: "sprint/epic-14"',
        '  mode: parallel',
        '  stack_order: []',
        '  stories:',
        '    14-7-cap:',
        '      status: pending',
      ].join('\n') + '\n',
      'utf-8',
    );

    const hasYq = spawnSync('which', ['yq'], { stdio: 'ignore' }).status === 0;

    // 1. set-story-status review fails while stories/14-7-cap.md is missing
    const rMissing = spawnSync('bash', [syncScript], {
      input: 'set-story-status 14-7-cap review\n',
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
      encoding: 'utf-8',
    });
    expect(rMissing.status).toBe(3);
    expect(rMissing.stderr).toContain('stories/14-7-cap.md');

    if (hasYq) {
      // 2. mark-story-done from pending fails direct transition guard
      const rPendingDone = spawnSync('bash', [syncScript], {
        input: 'mark-story-done 14-7-cap\n',
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
        encoding: 'utf-8',
      });
      expect(rPendingDone.status).toBe(3);
      expect(rPendingDone.stderr).toContain('refused direct transition');

      // 3. Create story file without Review Record, advance to review, then mark-story-done fails Review Record guard
      const storyFile = join(storiesDir, '14-7-cap.md');
      writeFileSync(storyFile, '# Story 14-7-cap\n\n## Review Record\n<!-- pending cadenz-review -->\n', 'utf-8');
      const rToReview = spawnSync('bash', [syncScript], {
        input: 'set-story-status 14-7-cap review\n',
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
        encoding: 'utf-8',
      });
      expect(rToReview.status, rToReview.stderr).toBe(0);

      const rNoReviewRec = spawnSync('bash', [syncScript], {
        input: 'mark-story-done 14-7-cap\n',
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
        encoding: 'utf-8',
      });
      expect(rNoReviewRec.status).toBe(3);
      expect(rNoReviewRec.stderr).toContain('Review Record');

      // 4. Add substantive Review Record -> mark-story-done succeeds!
      writeFileSync(storyFile, '# Story 14-7-cap\n\n## Review Record\n- PASS\n', 'utf-8');
      const rDoneOk = spawnSync('bash', [syncScript], {
        input: 'mark-story-done 14-7-cap\n',
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
        encoding: 'utf-8',
      });
      expect(rDoneOk.status, rDoneOk.stderr).toBe(0);

      // 5. validate-state.sh passes while story file exists, exits 5 if story file is removed!
      const vOk = spawnSync('bash', [validateScript], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
        encoding: 'utf-8',
      });
      expect(vOk.status, vOk.stderr).toBe(0);

      rmSync(storyFile);
      const vMissing = spawnSync('bash', [validateScript], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
        encoding: 'utf-8',
      });
      expect(vMissing.status).toBe(5);
      expect(vMissing.stderr).toContain('stories/14-7-cap.md');
    }
  });

  it('enforces Option 2 lifecycle across cadenz-build, cadenz-build-auto, cadenz-dev, cadenz-review & cadenz-story', () => {
    const buildMd = readFileSync(join(SKILLS_DIR, 'cadenz-build', 'SKILL.md.tmpl'), 'utf-8');
    expect(buildMd).toContain('stories/<story-key>.md');
    expect(buildMd).toContain('--status review');
    expect(buildMd).not.toContain('--kind done --status done');

    const buildAutoMd = readFileSync(join(SKILLS_DIR, 'cadenz-build-auto', 'SKILL.md.tmpl'), 'utf-8');
    expect(buildAutoMd).toContain('stories/<story-key>.md');
    expect(buildAutoMd).toContain('## Review Record');
    expect(buildAutoMd).toContain('--kind done --status done');

    const devStep1 = readFileSync(join(SKILLS_DIR, 'cadenz-dev', 'steps', 'step-01-init.md'), 'utf-8');
    expect(devStep1).toContain('stories/{story_key}.md');

    const reviewStep1 = readFileSync(join(SKILLS_DIR, 'cadenz-review', 'steps', 'step-01-setup.md'), 'utf-8');
    expect(reviewStep1).toContain('story-backfill');
    expect(reviewStep1).toContain('feat/...');
  });
});
