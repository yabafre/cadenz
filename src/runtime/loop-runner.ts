// Fresh-context autonomous iteration loop runner (v7.1.0+, Ralph Wiggum pattern).
// Drives bounded headless iterations via `claude -p` or `codex exec`, verifies
// each iteration with an objective command, trips a circuit breaker after N
// consecutive identical failures (default 3 → escalate to cadenz-debug), and
// appends conflict-free JSONL events via state.ts.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import {
  appendRunMetric,
  appendStoryEvent,
  hasSubstantiveReviewRecord,
  readHarnessIssues,
} from './state.js';
import { computeJudgeConvergence, readJudgeHistory } from './judge.js';
import { validateFeatureListJson } from './spec-lint.js';

export const LoopRunnerOptionsSchema = z.object({
  story: z.string().min(1),
  cwd: z.string().min(1),
  outputDir: z.string().default('docs/cadenz'),
  cadenzDir: z.string().default('.cadenz'),
  runner: z.enum(['claude', 'codex']).default('claude'),
  maxIterations: z.number().int().min(1).max(20).default(5),
  circuitBreakerLimit: z.number().int().min(1).max(10).default(3),
  verifyCmd: z.string().optional(),
  permissionMode: z.enum(['auto', 'acceptEdits', 'bypassPermissions']).optional(),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  model: z.string().optional(),
  maxTurns: z.number().int().min(1).max(200).optional(),
  dryRun: z.boolean().default(false),
});

export type LoopRunnerOptions = z.infer<typeof LoopRunnerOptionsSchema>;

export interface IterationOutcome {
  iteration: number;
  runnerExitCode: number;
  verifyExitCode: number | null;
  passed: boolean;
  failureSignature: string | null;
  summary: string;
}

export interface LoopRunnerResult {
  story: string;
  runner: 'claude' | 'codex';
  status: 'complete' | 'blocked' | 'dry-run';
  reason: string;
  iterations: IterationOutcome[];
  snapshotPaths: string[];
  commandPreview: { bin: string; args: string[] };
}

export interface BuildSnapshotInput {
  cwd: string;
  outputDir: string;
  story: string;
  runner: 'claude' | 'codex';
  iteration: number;
  maxIterations: number;
  outcome: IterationOutcome;
  durationMs: number;
  circuitBreakerTripped?: boolean;
}

export function writeBuildSnapshot(input: BuildSnapshotInput): { path: string; markdown: string } {
  const snapshotsDir = join(input.cwd, input.outputDir, 'snapshots');
  mkdirSync(snapshotsDir, { recursive: true });
  const eventsDir = join(input.cwd, input.outputDir, 'events');

  // Optional feature_list.json progress
  let featureSummary = 'n/a (no feature_list.json)';
  const candidateFeaturePaths = [
    join(input.cwd, input.outputDir, 'feature_list.json'),
    join(input.cwd, 'feature_list.json'),
  ];
  for (const fp of candidateFeaturePaths) {
    if (!existsSync(fp)) continue;
    const report = validateFeatureListJson(readFileSync(fp, 'utf-8'));
    featureSummary = report.ok
      ? `${report.passing}/${report.total} passing (${report.failing} remaining)`
      : `invalid schema (${report.errors[0] ?? 'check feature_list.json'})`;
    break;
  }

  // Optional Judge convergence telemetry
  const judgeHistory = readJudgeHistory(eventsDir, input.story);
  const convergence = computeJudgeConvergence(eventsDir, input.story);
  const latestJudge = judgeHistory.length > 0 ? judgeHistory[judgeHistory.length - 1]! : null;
  const judgeLine = latestJudge
    ? `${latestJudge.verdict} (Build #${latestJudge.build}: P0=${latestJudge.counts.P0}, P1=${latestJudge.counts.P1}, P2=${latestJudge.counts.P2}, Nit=${latestJudge.counts.Nit}${convergence.deltaOpenCritical !== null ? `, deltaP0+P1=${convergence.deltaOpenCritical >= 0 ? '+' : ''}${convergence.deltaOpenCritical}` : ''})`
    : 'not run yet';

  // Open harness issues recorded for this story
  const storyIssues = readHarnessIssues(eventsDir).filter(
    (iss) => !iss.story || iss.story === input.story,
  );

  const nextAction = input.outcome.passed
    ? 'Ready for final verification / PR merge.'
    : input.circuitBreakerTripped
      ? 'Circuit breaker tripped — escalate to `cadenz-debug` before resuming.'
      : input.iteration >= input.maxIterations
        ? 'Max iterations reached — inspect failure signature and steer manually.'
        : 'Continue to next fresh-context iteration.';

  const lines: string[] = [
    `# Build Snapshot — Build ${input.iteration} (${input.story})`,
    '',
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Story:** \`${input.story}\``,
    `- **Runner:** \`${input.runner}\` (iteration ${input.iteration}/${input.maxIterations})`,
    `- **Outcome:** ${input.outcome.passed ? 'PASS' : 'FAIL'} (runner exit=${input.outcome.runnerExitCode}, verify exit=${input.outcome.verifyExitCode ?? 'n/a'})`,
    `- **Elapsed:** ${input.durationMs} ms`,
    ...(input.outcome.failureSignature
      ? [`- **Failure Signature:** \`${input.outcome.failureSignature}\``]
      : []),
    `- **Feature Contract:** ${featureSummary}`,
    `- **Judge Status:** ${judgeLine}`,
    `- **Harness Issues:** ${storyIssues.length}`,
    `- **Next Action:** ${nextAction}`,
    '',
    '## Iteration Summary',
    '',
    input.outcome.summary || '(no output)',
  ];

  if (latestJudge && latestJudge.findings.length > 0) {
    lines.push('', '## Judge Top-N Findings (Worst-First)', '');
    for (const f of latestJudge.findings.slice(0, 10)) {
      lines.push(`- **[${f.severity}]** \`${f.id}\` (${f.area}) — ${f.title} _(${f.status})_`);
    }
  }

  if (storyIssues.length > 0) {
    lines.push('', '## Recent Harness Issues', '');
    for (const iss of storyIssues.slice(-5)) {
      lines.push(`- \`[${iss.kind}]\` ${iss.summary}`);
    }
  }

  const markdown = lines.join('\n') + '\n';
  const outPath = join(snapshotsDir, `build-${input.iteration}.md`);
  writeFileSync(outPath, markdown, 'utf-8');
  return { path: outPath, markdown };
}

export type CommandExecutor = (
  bin: string,
  args: string[],
  cwd: string,
) => { exitCode: number; stdout: string; stderr: string };

export function normalizeFailureSignature(raw: string): string {
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\b\d+(\.\d+)?(ms|s)\b/g, '<t>')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<ts>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
  return createHash('sha256').update(cleaned).digest('hex').slice(0, 12);
}

export function buildRunnerCommand(
  runner: 'claude' | 'codex',
  story: string,
  iteration: number,
  maxIterations: number,
  lastFailure?: string,
  extra?: {
    cadenzDir?: string;
    permissionMode?: 'auto' | 'acceptEdits' | 'bypassPermissions';
    effort?: 'low' | 'medium' | 'high';
    model?: string;
    maxTurns?: number;
  },
): { bin: string; args: string[] } {
  const cadenzDir = extra?.cadenzDir ?? '.cadenz';
  const feedback = lastFailure
    ? ` Previous iteration failed with: ${lastFailure.slice(0, 300)}.`
    : '';
  const prompt =
    `Run cadenz-build-auto for story ${story} (fresh-context iteration ${iteration}/${maxIterations}).` +
    feedback +
    ' Follow TDD Confirmed RED, verify with tests, and stop cleanly.' +
    ` If you hit an environment, missing-file, credential, or tool defect, report it via \`node ${cadenzDir}/scripts/cadenz-rt.mjs report-issue --story ${story} --kind <kind> --summary "<reason>"\`.`;

  if (runner === 'codex') {
    return { bin: 'codex', args: ['exec', prompt] };
  }
  const args: string[] = ['-p', prompt];
  if (extra?.permissionMode) args.push('--permission-mode', extra.permissionMode);
  if (extra?.effort) args.push('--effort', extra.effort);
  if (extra?.model) args.push('--model', extra.model);
  if (extra?.maxTurns) args.push('--max-turns', String(extra.maxTurns));
  return { bin: 'claude', args };
}

const defaultExecutor: CommandExecutor = (bin, args, cwd) => {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 });
  return {
    exitCode: r.status ?? 1,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  };
};

export function runFreshContextLoop(
  rawOpts: Partial<LoopRunnerOptions> & { story: string; cwd: string },
  executor: CommandExecutor = defaultExecutor,
): LoopRunnerResult {
  const opts = LoopRunnerOptionsSchema.parse(rawOpts);
  const cmdExtra = {
    cadenzDir: opts.cadenzDir,
    permissionMode: opts.permissionMode,
    effort: opts.effort,
    model: opts.model,
    maxTurns: opts.maxTurns,
  };
  const preview = buildRunnerCommand(opts.runner, opts.story, 1, opts.maxIterations, undefined, cmdExtra);

  if (opts.dryRun) {
    return {
      story: opts.story,
      runner: opts.runner,
      status: 'dry-run',
      reason: `Dry run: would execute up to ${opts.maxIterations} fresh-context iteration(s) via ${opts.runner}.`,
      iterations: [],
      snapshotPaths: [],
      commandPreview: preview,
    };
  }

  const startedMs = Date.now();
  const eventsDir = join(opts.cwd, opts.outputDir, 'events');
  const iterations: IterationOutcome[] = [];
  const snapshotPaths: string[] = [];
  let consecutiveSameFailure = 0;
  let lastSig: string | null = null;
  let lastFailureText = '';

  appendStoryEvent(eventsDir, {
    story: opts.story,
    kind: 'status',
    status: 'in-progress',
    note: `Started fresh-context loop (runner=${opts.runner}, max=${opts.maxIterations})`,
  });

  for (let i = 1; i <= opts.maxIterations; i++) {
    const cmd = buildRunnerCommand(opts.runner, opts.story, i, opts.maxIterations, lastFailureText || undefined, cmdExtra);
    const runRes = executor(cmd.bin, cmd.args, opts.cwd);

    let verifyExitCode: number | null = null;
    let verifyOutput = '';
    if (runRes.exitCode === 0 && opts.verifyCmd) {
      const vRes = executor('sh', ['-c', opts.verifyCmd], opts.cwd);
      verifyExitCode = vRes.exitCode;
      verifyOutput = `${vRes.stderr}\n${vRes.stdout}`.trim();
    }

    const passed = runRes.exitCode === 0 && (verifyExitCode === null || verifyExitCode === 0);
    if (passed) {
      const passOutcome: IterationOutcome = {
        iteration: i,
        runnerExitCode: runRes.exitCode,
        verifyExitCode,
        passed: true,
        failureSignature: null,
        summary: 'Iteration passed verification.',
      };
      iterations.push(passOutcome);
      const snap = writeBuildSnapshot({
        cwd: opts.cwd,
        outputDir: opts.outputDir,
        story: opts.story,
        runner: opts.runner,
        iteration: i,
        maxIterations: opts.maxIterations,
        outcome: passOutcome,
        durationMs: Date.now() - startedMs,
      });
      snapshotPaths.push(snap.path);
      const storiesDir = join(opts.cwd, opts.outputDir, 'stories');
      const storyFilePath = join(storiesDir, `${opts.story}.md`);
      const storiesDirExists = existsSync(storiesDir);
      const storyFileExists = existsSync(storyFilePath);

      if (storiesDirExists && !storyFileExists) {
        const missingReason = `Story file "${storyFilePath}" is missing after passing iteration ${i}/${opts.maxIterations}. Reconstruct via \`cadenz-rt story-backfill --story ${opts.story} --write\`.`;
        appendStoryEvent(eventsDir, {
          story: opts.story,
          kind: 'blocked',
          status: 'blocked',
          note: missingReason,
        });
        appendRunMetric(eventsDir, {
          story: opts.story,
          runner: opts.runner,
          status: 'blocked',
          iterations: i,
          duration_ms: Date.now() - startedMs,
          failure_signature: 'missing-story-file',
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(opts.model ? { model: opts.model } : {}),
        });
        return {
          story: opts.story,
          runner: opts.runner,
          status: 'blocked',
          reason: missingReason,
          iterations,
          snapshotPaths,
          commandPreview: preview,
        };
      }

      const hasReviewRecord = storyFileExists
        ? hasSubstantiveReviewRecord(readFileSync(storyFilePath, 'utf-8'))
        : !storiesDirExists;

      if (hasReviewRecord) {
        appendStoryEvent(eventsDir, {
          story: opts.story,
          kind: 'done',
          status: 'done',
          note: `Completed in ${i}/${opts.maxIterations} iteration(s) via ${opts.runner}`,
        });
      } else {
        appendStoryEvent(eventsDir, {
          story: opts.story,
          kind: 'status',
          status: 'review',
          note: `Passed verification in ${i}/${opts.maxIterations} iteration(s) via ${opts.runner} — awaiting ## Review Record via cadenz-review before done`,
        });
      }
      appendRunMetric(eventsDir, {
        story: opts.story,
        runner: opts.runner,
        status: 'complete',
        iterations: i,
        duration_ms: Date.now() - startedMs,
        failure_signature: null,
        ...(opts.effort ? { effort: opts.effort } : {}),
        ...(opts.model ? { model: opts.model } : {}),
      });
      return {
        story: opts.story,
        runner: opts.runner,
        status: 'complete',
        reason: hasReviewRecord
          ? `Story ${opts.story} passed on iteration ${i}/${opts.maxIterations}.`
          : `Story ${opts.story} passed on iteration ${i}/${opts.maxIterations} and transitioned to review (awaiting ## Review Record).`,
        iterations,
        snapshotPaths,
        commandPreview: preview,
      };
    }

    const rawErr =
      verifyExitCode !== null && verifyExitCode !== 0
        ? verifyOutput
        : `${runRes.stderr}\n${runRes.stdout}`.trim() || `exit ${runRes.exitCode}`;
    const sig = normalizeFailureSignature(rawErr);
    if (sig === lastSig) {
      consecutiveSameFailure += 1;
    } else {
      lastSig = sig;
      consecutiveSameFailure = 1;
    }
    lastFailureText = rawErr;

    const failOutcome: IterationOutcome = {
      iteration: i,
      runnerExitCode: runRes.exitCode,
      verifyExitCode,
      passed: false,
      failureSignature: sig,
      summary: rawErr.slice(0, 200),
    };
    iterations.push(failOutcome);

    const tripped = consecutiveSameFailure >= opts.circuitBreakerLimit;
    const snap = writeBuildSnapshot({
      cwd: opts.cwd,
      outputDir: opts.outputDir,
      story: opts.story,
      runner: opts.runner,
      iteration: i,
      maxIterations: opts.maxIterations,
      outcome: failOutcome,
      durationMs: Date.now() - startedMs,
      circuitBreakerTripped: tripped,
    });
    snapshotPaths.push(snap.path);

    if (tripped) {
      const reason = `Circuit breaker tripped after ${consecutiveSameFailure} identical failures (sig=${sig}). Escalate to cadenz-debug.`;
      appendStoryEvent(eventsDir, {
        story: opts.story,
        kind: 'blocked',
        status: 'blocked',
        note: reason,
      });
      appendRunMetric(eventsDir, {
        story: opts.story,
        runner: opts.runner,
        status: 'blocked',
        iterations: i,
        duration_ms: Date.now() - startedMs,
        failure_signature: sig,
        ...(opts.effort ? { effort: opts.effort } : {}),
        ...(opts.model ? { model: opts.model } : {}),
      });
      return {
        story: opts.story,
        runner: opts.runner,
        status: 'blocked',
        reason,
        iterations,
        snapshotPaths,
        commandPreview: preview,
      };
    }
  }

  const reason = `Reached max iterations (${opts.maxIterations}) without passing verification.`;
  appendStoryEvent(eventsDir, {
    story: opts.story,
    kind: 'blocked',
    status: 'blocked',
    note: reason,
  });
  appendRunMetric(eventsDir, {
    story: opts.story,
    runner: opts.runner,
    status: 'blocked',
    iterations: opts.maxIterations,
    duration_ms: Date.now() - startedMs,
    failure_signature: lastSig,
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(opts.model ? { model: opts.model } : {}),
  });
  return {
    story: opts.story,
    runner: opts.runner,
    status: 'blocked',
    reason,
    iterations,
    snapshotPaths,
    commandPreview: preview,
  };
}
