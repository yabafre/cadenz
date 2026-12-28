import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  checkAntiPolishGate,
  computeJudgeConvergence,
  detectPlaywrightTooling,
  rankAndCapFindings,
  recordJudgeRun,
} from '../src/runtime/judge.js';
import { lintSpecMarkdown, validateFeatureListJson } from '../src/runtime/spec-lint.js';
import { verifyDiffIntegrity } from '../src/runtime/verify-diff.js';
import { runFreshContextLoop } from '../src/runtime/loop-runner.js';
import { appendHarnessIssue, computeState } from '../src/runtime/state.js';
import {
  computeWorktreePort,
  resolveWorktreeEnv,
  sanitizeWorktreeSlug,
} from '../src/runtime/worktree-env.js';
import { agents } from '../src/templates/agents.js';
import { getTemplates } from '../src/templates/index.js';
import { inspectInstallation } from '../src/core/doctor.js';

const PKG_ROOT = join(import.meta.dirname, '..');
const BIN = join(PKG_ROOT, 'dist', 'bin', 'cadenz.js');
const RT_DIST = join(PKG_ROOT, 'dist', 'runtime', 'cadenz-rt.mjs');

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'cadenz-v763-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Cadenz v7.6.3 — Black-Box Judge, Bounded Specs, Feature Ratchet, Snapshots & Zero-Queue Worktrees', () => {
  it('ranks Judge findings Worst-First, caps strictly at Top-10, enforces anti-polish gate & tracks convergence', () => {
    const dir = makeTmp();
    const eventsDir = join(dir, 'docs', 'cadenz', 'events');

    const noisyFindings = [
      { id: 'N-01', severity: 'Nit' as const, area: 'a-ui', title: 'Button spacing 2px off', evidence: 'shot.yml' },
      { id: 'P2-01', severity: 'P2' as const, area: 'ux', title: 'Tooltip clipped', evidence: 'shot.yml' },
      { id: 'P0-01', severity: 'P0' as const, area: 'auth', title: 'Login crashes on empty email', evidence: 'exit 500' },
      { id: 'P1-01', severity: 'P1' as const, area: 'billing', title: 'Invoice total ignores tax', evidence: 'assert failed' },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `N-${String(idx + 2).padStart(2, '0')}`,
        severity: 'Nit' as const,
        area: 'polish',
        title: `Minor cosmetic tweak #${idx + 2}`,
        evidence: 'shot.yml',
      })),
    ];

    const ranked = rankAndCapFindings(noisyFindings, 25); // cap must clamp to 10
    expect(ranked.maxTop).toBe(10);
    expect(ranked.totalSubmitted).toBe(14);
    expect(ranked.truncatedCount).toBe(4);
    expect(ranked.findings).toHaveLength(10);
    expect(ranked.findings[0]!.id).toBe('P0-01');
    expect(ranked.findings[1]!.id).toBe('P1-01');
    expect(ranked.findings[2]!.id).toBe('P2-01');
    expect(ranked.findings[3]!.severity).toBe('Nit');

    // Anti-polish gate blocks Nit fixes while P0/P1 remain open
    const blockedGate = checkAntiPolishGate(ranked.findings, ['N-01']);
    expect(blockedGate.allowed).toBe(false);
    expect(blockedGate.blockedFixIds).toEqual(['N-01']);
    expect(blockedGate.openCriticalIds).toEqual(['P0-01', 'P1-01']);

    const allowedCritGate = checkAntiPolishGate(ranked.findings, ['P0-01']);
    expect(allowedCritGate.allowed).toBe(true);

    // Record Build 1 (tries to claim PASS despite open P0 -> forced to BLOCKED)
    const b1 = recordJudgeRun(eventsDir, {
      build: 1,
      story: '1-1-checkout',
      mode: 'autonomous-loop',
      verdict: 'PASS',
      toolUsed: 'playwright-cli',
      findings: noisyFindings,
    });
    expect(b1.verdict).toBe('BLOCKED');
    expect(b1.findings).toHaveLength(10);

    // Record Build 2: P0 fixed, P1 still open -> FIX_REQUIRED, deltaOpenCritical = -1
    const b2 = recordJudgeRun(eventsDir, {
      build: 2,
      story: '1-1-checkout',
      mode: 'autonomous-loop',
      toolUsed: 'playwright-cli',
      findings: [
        { id: 'P1-01', severity: 'P1', area: 'billing', title: 'Invoice total ignores tax', evidence: 'assert failed' },
        { id: 'N-01', severity: 'Nit', area: 'ui', title: 'Button spacing 2px off', evidence: 'shot.yml' },
      ],
    });
    expect(b2.verdict).toBe('FIX_REQUIRED');

    const conv2 = computeJudgeConvergence(eventsDir, '1-1-checkout');
    expect(conv2.buildsCount).toBe(2);
    expect(conv2.deltaOpenCritical).toBe(-1);
    expect(conv2.resolvedSincePrevious).toContain('P0-01');
    expect(conv2.converged).toBe(false);
    expect(conv2.stalled).toBe(false);

    // Record Build 3: only Nit left -> PASS & converged, anti-polish gate allows Nit now
    const b3 = recordJudgeRun(eventsDir, {
      build: 3,
      story: '1-1-checkout',
      mode: 'autonomous-loop',
      toolUsed: 'playwright-cli',
      findings: [
        { id: 'N-01', severity: 'Nit', area: 'ui', title: 'Button spacing 2px off', evidence: 'shot.yml' },
      ],
    });
    expect(b3.verdict).toBe('PASS');
    expect(checkAntiPolishGate(b3.findings, ['N-01']).allowed).toBe(true);

    const conv3 = computeJudgeConvergence(eventsDir, '1-1-checkout');
    expect(conv3.converged).toBe(true);
    expect(conv3.openP0).toBe(0);
    expect(conv3.openP1).toBe(0);

    // `_judge.jsonl` must NOT pollute story state computation
    const state = computeState(eventsDir);
    expect(Object.keys(state.stories)).toEqual([]);

    // Playwright tooling probe returns structured hint
    const tooling = detectPlaywrightTooling(dir);
    expect(['playwright-cli', 'playwright-test', 'cli']).toContain(tooling.recommended);
    expect(tooling.hint.length).toBeGreaterThan(10);
  });

  it('scaffolds 8th native read-only subagent cadenz-judge.md with playwright-cli and Top-10 Worst-First protocol', () => {
    const emitted = agents({ cadenzDir: '.cadenz', outputDir: 'docs/cadenz' });
    const judge = emitted.find((a) => a.path === '.claude/agents/cadenz-judge.md');
    expect(judge).toBeDefined();
    expect(judge!.content).toContain('tools: [Read, Bash, Grep, Glob]');
    expect(judge!.content).not.toMatch(/tools:.*(Write|Edit)/);
    expect(judge!.content).toContain('playwright-cli');
    expect(judge!.content).toContain('Anti-Polish Gate');
    expect(judge!.content).toContain('_judge.jsonl');
  });

  it('supports Bounded Specs ([LOCKED] vs [OPEN]) and Default-FAIL feature_list.json validation in spec-lint', () => {
    const spec = [
      '# Checkout Spec',
      '',
      '## Core Invariants [LOCKED]',
      '- FR-1 [LOCKED]: When checkout submits, the API shall persist an order within 200ms.',
      '- FR-2 [LOCKED]: When payment completes, the UI shall feel fun and polished.',
      '',
      '## Visual Direction [OPEN]',
      '- TBD palette and motion curves chosen by builder to fit brand.',
      '- Animation should feel intuitive and nice.',
      '',
      '## Hard Constraints',
      '- [OPEN] Microcopy wording TODO after user preview.',
      '- [LOCKED] Checkout must be clean and better than v1.',
    ].join('\n');

    const report = lintSpecMarkdown('spec.md', spec);
    expect(report.ok).toBe(true); // no HIGH placeholder errors because TODO/TBD were inside [OPEN]
    expect(report.boundedSpecStats.lockedCount).toBeGreaterThanOrEqual(3);
    expect(report.boundedSpecStats.openCount).toBeGreaterThanOrEqual(2);
    const lockedIssues = report.issues.filter((i) => i.rule === 'locked-unverifiable-oracle');
    expect(lockedIssues.length).toBe(2);
    expect(report.issues.some((i) => i.rule === 'spec-no-placeholder')).toBe(false);

    // Non-[OPEN] TODO still fails spec-lint
    const badSpec = lintSpecMarkdown('bad.md', '## Scope\n- FR-1: TODO finish later\n');
    expect(badSpec.ok).toBe(false);
    expect(badSpec.issues.some((i) => i.rule === 'spec-no-placeholder')).toBe(true);

    // feature_list.json validation
    const validFeatures = validateFeatureListJson(
      JSON.stringify([
        { id: 'F-01', category: 'auth', description: 'User signs in', steps: ['POST /login', 'Expect 200'], passes: false },
        { id: 'F-02', category: 'auth', description: 'User signs out', steps: ['POST /logout', 'Cookie cleared'], passes: true },
      ]),
    );
    expect(validFeatures.ok).toBe(true);
    expect(validFeatures.total).toBe(2);
    expect(validFeatures.passing).toBe(1);
    expect(validFeatures.failing).toBe(1);

    const dupFeatures = validateFeatureListJson(
      JSON.stringify({
        features: [
          { id: 'F-01', description: 'A', steps: ['s1'], passes: false },
          { id: 'F-01', description: 'B', steps: ['s2'], passes: false },
        ],
      }),
    );
    expect(dupFeatures.ok).toBe(false);
    expect(dupFeatures.duplicateIds).toEqual(['F-01']);

    const badType = validateFeatureListJson(
      JSON.stringify([{ id: 'F-01', description: 'A', steps: ['s1'], passes: 'true' }]),
    );
    expect(badType.ok).toBe(false);
  });

  it('enforces Feature/Contract Ratchet on feature_list.json and <frozen-after-approval> in verify-diff', () => {
    // 1. Legitimate passes: false -> true flip passes cleanly
    const legitFeatureFlip = [
      'diff --git a/docs/cadenz/feature_list.json b/docs/cadenz/feature_list.json',
      '--- a/docs/cadenz/feature_list.json',
      '+++ b/docs/cadenz/feature_list.json',
      '@@ -4,5 +4,5 @@',
      '     "description": "User signs in",',
      '     "steps": ["POST /login", "Expect 200"],',
      '-    "passes": false',
      '+    "passes": true',
      '   }',
    ].join('\n');
    const legitRes = verifyDiffIntegrity(legitFeatureFlip);
    expect(legitRes.ok).toBe(true);
    expect(legitRes.findings).toHaveLength(0);

    // 2. Rewriting description or deleting verification step fails the ratchet
    const tamperedFeature = [
      'diff --git a/docs/cadenz/feature_list.json b/docs/cadenz/feature_list.json',
      '--- a/docs/cadenz/feature_list.json',
      '+++ b/docs/cadenz/feature_list.json',
      '@@ -3,6 +3,5 @@',
      '     "id": "F-01",',
      '-    "description": "User signs in with MFA",',
      '+    "description": "User signs in",',
      '     "steps": [',
      '-      "Verify TOTP token",',
      '       "Expect 200"',
      '     ],',
    ].join('\n');
    const tamperRes = verifyDiffIntegrity(tamperedFeature);
    expect(tamperRes.ok).toBe(false);
    expect(tamperRes.findings.filter((f) => f.rule === 'feature-contract-tampered').length).toBeGreaterThanOrEqual(2);

    // 3. New plan file introducing <frozen-after-approval> is allowed
    const newPlanDiff = [
      'diff --git a/docs/cadenz/stories/1-1-plan.md b/docs/cadenz/stories/1-1-plan.md',
      '--- /dev/null',
      '+++ b/docs/cadenz/stories/1-1-plan.md',
      '@@ -0,0 +1,4 @@',
      '+<frozen-after-approval>',
      '+- AC-1: Must reject expired tokens',
      '+</frozen-after-approval>',
      '+## Plan Change Log',
    ].join('\n');
    expect(verifyDiffIntegrity(newPlanDiff).ok).toBe(true);

    // 4. Editing inside an existing <frozen-after-approval> block is blocked
    const frozenTamperDiff = [
      'diff --git a/docs/cadenz/stories/1-1-plan.md b/docs/cadenz/stories/1-1-plan.md',
      '--- a/docs/cadenz/stories/1-1-plan.md',
      '+++ b/docs/cadenz/stories/1-1-plan.md',
      '@@ -1,5 +1,5 @@',
      ' <frozen-after-approval>',
      '-- AC-1: Must reject expired tokens',
      '+- AC-1: Optional expiry check',
      ' </frozen-after-approval>',
      ' ## Plan Change Log',
    ].join('\n');
    const frozenRes = verifyDiffIntegrity(frozenTamperDiff);
    expect(frozenRes.ok).toBe(false);
    expect(frozenRes.findings.some((f) => f.rule === 'frozen-contract-tampered')).toBe(true);

    // 5. Amending ## Plan Change Log outside <frozen-after-approval> is allowed
    const legitPlanAmend = [
      'diff --git a/docs/cadenz/stories/1-1-plan.md b/docs/cadenz/stories/1-1-plan.md',
      '--- a/docs/cadenz/stories/1-1-plan.md',
      '+++ b/docs/cadenz/stories/1-1-plan.md',
      '@@ -2,4 +2,5 @@',
      ' - AC-1: Must reject expired tokens',
      ' </frozen-after-approval>',
      ' ## Plan Change Log',
      '+- KEEP: jose verifier; switched test fixture path.',
    ].join('\n');
    expect(verifyDiffIntegrity(legitPlanAmend).ok).toBe(true);
  });

  it('writes async human-scannable docs/cadenz/snapshots/build-N.md on every runFreshContextLoop iteration', () => {
    const dir = makeTmp();
    const outDir = join(dir, 'docs', 'cadenz');
    const eventsDir = join(outDir, 'events');
    mkdirSync(outDir, { recursive: true });

    writeFileSync(
      join(outDir, 'feature_list.json'),
      JSON.stringify([
        { id: 'F-1', description: 'Boot app', steps: ['run'], passes: true },
        { id: 'F-2', description: 'Submit form', steps: ['click'], passes: false },
      ]),
      'utf-8',
    );
    recordJudgeRun(eventsDir, {
      build: 1,
      story: '2-1-snap',
      mode: 'autonomous-loop',
      toolUsed: 'cli',
      findings: [
        { id: 'P1-1', severity: 'P1', area: 'api', title: 'Missing 400 validation', evidence: 'curl' },
      ],
    });
    appendHarnessIssue(eventsDir, { kind: 'env-broken', story: '2-1-snap', summary: 'PORT 3000 busy' });

    let attempt = 0;
    const res = runFreshContextLoop(
      { story: '2-1-snap', cwd: dir, maxIterations: 3 },
      () => {
        attempt += 1;
        return attempt === 1
          ? { exitCode: 1, stdout: '', stderr: 'TypeError: bad input' }
          : { exitCode: 0, stdout: 'all green', stderr: '' };
      },
    );

    expect(res.status).toBe('complete');
    expect(res.snapshotPaths).toHaveLength(2);
    expect(existsSync(join(outDir, 'snapshots', 'build-1.md'))).toBe(true);
    expect(existsSync(join(outDir, 'snapshots', 'build-2.md'))).toBe(true);

    const snap1 = readFileSync(join(outDir, 'snapshots', 'build-1.md'), 'utf-8');
    expect(snap1).toContain('# Build Snapshot — Build 1 (2-1-snap)');
    expect(snap1).toContain('Outcome:** FAIL');
    expect(snap1).toContain('1/2 passing (1 remaining)');
    expect(snap1).toContain('FIX_REQUIRED');
    expect(snap1).toContain('P1-1');
    expect(snap1).toContain('PORT 3000 busy');

    const snap2 = readFileSync(join(outDir, 'snapshots', 'build-2.md'), 'utf-8');
    expect(snap2).toContain('Outcome:** PASS');
    expect(snap2).toContain('Ready for final verification / PR merge.');
  });

  it('scaffolds .worktreeinclude without WorktreeCreate hook, resolves deterministic worktree ports & reports portless in doctor', () => {
    const all = getTemplates({ cadenzDir: '.cadenz', outputDir: 'docs/cadenz', cliVersion: '7.6.3' });
    const wtInclude = all.find((t) => t.path === '.worktreeinclude');
    expect(wtInclude).toBeDefined();
    const wtContent = wtInclude && 'content' in wtInclude ? wtInclude.content : '';
    expect(wtContent).toContain('.env.local');
    expect(wtContent).toContain('.cadenz/config.local.yaml');
    expect(wtContent).toContain('.cadenz/custom/*.user.toml');

    // Ensure no custom WorktreeCreate hook is registered by default (would disable .worktreeinclude)
    const settingsTpl = all.find((t) => t.path === '.claude/settings.local.json');
    expect(settingsTpl).toBeDefined();
    const settingsContent = settingsTpl && 'content' in settingsTpl ? settingsTpl.content : '';
    expect(settingsContent).not.toContain('WorktreeCreate');

    // Deterministic worktree port allocation & portless preference
    expect(sanitizeWorktreeSlug('feat/1-2_Auth!!')).toBe('feat-1-2-auth');
    const pA1 = computeWorktreePort('feat/1-1-auth');
    const pA2 = computeWorktreePort('feat/1-1-auth');
    const pB = computeWorktreePort('feat/1-2-billing');
    expect(pA1).toBe(pA2);
    expect(pA1).toBeGreaterThanOrEqual(3100);
    expect(pA1).toBeLessThan(4100);
    expect(pA1).not.toBe(3000);
    expect(pB).not.toBe(pA1);

    const withPortless = resolveWorktreeEnv({ name: 'feat/1-1-auth', app: 'web', portlessAvailable: true });
    expect(withPortless.url).toBe('https://feat-1-1-auth.web.localhost');
    expect(withPortless.commandHint).toContain('portless feat-1-1-auth.web');

    const fallback = resolveWorktreeEnv({ name: 'feat/1-1-auth', app: 'web', portlessAvailable: false });
    expect(fallback.url).toBe(`http://localhost:${pA1}`);
    expect(fallback.env.PORT).toBe(String(pA1));

    // Doctor includes optional bin-portless check
    const dir = makeTmp();
    const report = inspectInstallation({ cadenzDir: '.cadenz', outputDir: 'docs/cadenz' }, dir);
    const portlessCheck = report.checks.find((c) => c.id === 'bin-portless');
    expect(portlessCheck).toBeDefined();
    expect(portlessCheck!.required).toBe(false);
  });

  it('wires judge, worktree-port & spec-lint --feature-list end-to-end via bundled cadenz-rt.mjs and cadenz CLI', () => {
    const dir = makeTmp();
    const judgeInput = join(dir, 'judge-in.json');
    writeFileSync(
      judgeInput,
      JSON.stringify({
        build: 1,
        story: '3-1-demo',
        mode: 'final-pass',
        toolUsed: 'cli',
        findings: [
          { id: 'P1-1', severity: 'P1', area: 'cli', title: 'Bad exit code', evidence: 'status 0' },
          { id: 'N-1', severity: 'Nit', area: 'cli', title: 'Align columns', evidence: 'stdout' },
        ],
      }),
      'utf-8',
    );

    const rec = spawnSync(
      process.execPath,
      [RT_DIST, 'judge', 'record', '--root', dir, '--input', judgeInput],
      { encoding: 'utf-8' },
    );
    expect(rec.status, rec.stderr).toBe(0);
    expect(JSON.parse(rec.stdout).record.verdict).toBe('FIX_REQUIRED');

    const gateBlocked = spawnSync(
      process.execPath,
      [RT_DIST, 'judge', 'gate', '--root', dir, '--story', '3-1-demo', '--fixes', 'N-1'],
      { encoding: 'utf-8' },
    );
    expect(gateBlocked.status).toBe(1);
    expect(JSON.parse(gateBlocked.stdout).allowed).toBe(false);

    const statusViaCli = spawnSync(
      process.execPath,
      [BIN, 'judge', 'status', '--story', '3-1-demo'],
      { cwd: dir, encoding: 'utf-8' },
    );
    expect(statusViaCli.status, statusViaCli.stderr).toBe(0);
    expect(JSON.parse(statusViaCli.stdout).builds).toBe(1);

    const wtPort = spawnSync(
      process.execPath,
      [RT_DIST, 'worktree-port', '--name', 'feat/demo', '--app', 'api'],
      { encoding: 'utf-8' },
    );
    expect(wtPort.status, wtPort.stderr).toBe(0);
    const wtParsed = JSON.parse(wtPort.stdout);
    expect(wtParsed.ok).toBe(true);
    expect(wtParsed.port).toBeGreaterThanOrEqual(3100);

    const flPath = join(dir, 'feature_list.json');
    writeFileSync(
      flPath,
      JSON.stringify([{ id: 'F-1', description: 'Works', steps: ['run'], passes: false }]),
      'utf-8',
    );
    const flRes = spawnSync(
      process.execPath,
      [RT_DIST, 'spec-lint', '--feature-list', flPath],
      { encoding: 'utf-8' },
    );
    expect(flRes.status, flRes.stderr).toBe(0);
    expect(JSON.parse(flRes.stdout).total).toBe(1);
  });
});
