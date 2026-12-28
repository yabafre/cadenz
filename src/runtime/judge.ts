// Independent Black-Box Judge Engine (v7.6.3).
//
// Enforces:
//   1. Strict Top-N (max 10) Worst-First ranking (`P0` -> `P1` -> `P2` -> `Nit`).
//   2. Anti-Polish Gate: blocks cosmetic `Nit` fixes while any `P0` or `P1` remains open.
//   3. Append-only convergence history in `<outputDir>/events/_judge.jsonl`.
//   4. Playwright tooling probe favoring `playwright-cli` (disk-offloaded YAML
//      snapshots, ~75% fewer tokens than Playwright MCP) when inspecting live UIs.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';

export const JudgeSeveritySchema = z.enum(['P0', 'P1', 'P2', 'Nit']);
export type JudgeSeverity = z.infer<typeof JudgeSeveritySchema>;

export const SEVERITY_RANK: Record<JudgeSeverity, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  Nit: 3,
};

export const JudgeFindingSchema = z.object({
  id: z.string().min(1),
  severity: JudgeSeveritySchema,
  area: z.string().min(1),
  title: z.string().min(1),
  evidence: z.string().min(1),
  repro: z.string().optional(),
  suggested_fix: z.string().optional(),
  status: z.enum(['open', 'resolved']).default('open'),
});
export type JudgeFinding = z.infer<typeof JudgeFindingSchema>;

export const JudgeVerdictSchema = z.enum(['PASS', 'FIX_REQUIRED', 'BLOCKED']);
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

export const JudgeModeSchema = z.enum(['final-pass', 'autonomous-loop', 'ui-review']);
export type JudgeMode = z.infer<typeof JudgeModeSchema>;

export const JudgeToolSchema = z.enum(['playwright-cli', 'playwright-mcp', 'cli', 'api', 'static']);
export type JudgeTool = z.infer<typeof JudgeToolSchema>;

export const JudgeCountsSchema = z.object({
  P0: z.number().int().nonnegative(),
  P1: z.number().int().nonnegative(),
  P2: z.number().int().nonnegative(),
  Nit: z.number().int().nonnegative(),
});
export type JudgeCounts = z.infer<typeof JudgeCountsSchema>;

export const JudgeReportInputSchema = z.object({
  build: z.number().int().positive(),
  story: z.string().min(1).optional(),
  mode: JudgeModeSchema.default('final-pass'),
  verdict: JudgeVerdictSchema.optional(),
  toolUsed: JudgeToolSchema.default('cli'),
  findings: z.array(JudgeFindingSchema).default([]),
  summary: z.string().optional(),
});
export type JudgeReportInput = z.input<typeof JudgeReportInputSchema>;

export const JudgeRecordSchema = z.object({
  id: z.string().min(1),
  ts: z.string().min(1),
  build: z.number().int().positive(),
  story: z.string().optional(),
  mode: JudgeModeSchema,
  verdict: JudgeVerdictSchema,
  toolUsed: JudgeToolSchema,
  totalSubmitted: z.number().int().nonnegative(),
  truncatedCount: z.number().int().nonnegative(),
  maxTop: z.number().int().min(1).max(10),
  counts: JudgeCountsSchema,
  findings: z.array(JudgeFindingSchema).max(10),
  summary: z.string().optional(),
});
export type JudgeRecord = z.infer<typeof JudgeRecordSchema>;

export interface RankedFindingsResult {
  findings: JudgeFinding[];
  totalSubmitted: number;
  truncatedCount: number;
  maxTop: number;
  counts: JudgeCounts;
}

export interface AntiPolishGateResult {
  allowed: boolean;
  openCriticalIds: string[];
  blockedFixIds: string[];
  reason: string;
}

export interface JudgeConvergenceReport {
  ok: boolean;
  buildsCount: number;
  latestBuild: number | null;
  previousBuild: number | null;
  latestVerdict: JudgeVerdict | null;
  openP0: number;
  openP1: number;
  openTotal: number;
  deltaOpenCritical: number | null;
  resolvedSincePrevious: string[];
  newSincePrevious: string[];
  converged: boolean;
  stalled: boolean;
}

export interface PlaywrightToolingReport {
  playwrightCliAvailable: boolean;
  playwrightTestAvailable: boolean;
  recommended: 'playwright-cli' | 'playwright-test' | 'cli';
  hint: string;
}

export const JUDGE_MAX_TOP = 10;

export function countOpenBySeverity(findings: readonly JudgeFinding[]): JudgeCounts {
  const counts: JudgeCounts = { P0: 0, P1: 0, P2: 0, Nit: 0 };
  for (const f of findings) {
    if (f.status === 'resolved') continue;
    counts[f.severity] += 1;
  }
  return counts;
}

export function rankAndCapFindings(
  rawFindings: readonly z.input<typeof JudgeFindingSchema>[],
  maxTop: number = JUDGE_MAX_TOP,
): RankedFindingsResult {
  const cap = Math.max(1, Math.min(JUDGE_MAX_TOP, Math.floor(maxTop)));
  const parsed = rawFindings.map((f) => JudgeFindingSchema.parse(f));

  const sorted = [...parsed].sort((a, b) => {
    // Open defects always rank ahead of resolved ones
    if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const areaDiff = a.area.localeCompare(b.area);
    if (areaDiff !== 0) return areaDiff;
    return a.id.localeCompare(b.id);
  });

  const capped = sorted.slice(0, cap);
  return {
    findings: capped,
    totalSubmitted: parsed.length,
    truncatedCount: Math.max(0, parsed.length - capped.length),
    maxTop: cap,
    counts: countOpenBySeverity(capped),
  };
}

export function deriveJudgeVerdict(counts: JudgeCounts): JudgeVerdict {
  if (counts.P0 > 0) return 'BLOCKED';
  if (counts.P1 > 0) return 'FIX_REQUIRED';
  return 'PASS';
}

export function checkAntiPolishGate(
  findings: readonly JudgeFinding[],
  attemptedFixIds: readonly string[],
): AntiPolishGateResult {
  const openFindings = findings.filter((f) => f.status !== 'resolved');
  const openCritical = openFindings.filter((f) => f.severity === 'P0' || f.severity === 'P1');
  const openCriticalIds = openCritical.map((f) => f.id);

  if (openCritical.length === 0) {
    return {
      allowed: true,
      openCriticalIds: [],
      blockedFixIds: [],
      reason: 'No open P0/P1 defects — polish and P2/Nit fixes are allowed.',
    };
  }

  const byId = new Map(openFindings.map((f) => [f.id, f]));
  const blockedFixIds: string[] = [];
  for (const id of attemptedFixIds) {
    const match = byId.get(id);
    if (match && match.severity === 'Nit') {
      blockedFixIds.push(id);
    }
  }

  if (blockedFixIds.length > 0) {
    return {
      allowed: false,
      openCriticalIds,
      blockedFixIds,
      reason: `Anti-polish gate blocked cosmetic Nit fix(es) [${blockedFixIds.join(', ')}] while open P0/P1 defect(s) [${openCriticalIds.join(', ')}] remain unresolved.`,
    };
  }

  return {
    allowed: true,
    openCriticalIds,
    blockedFixIds: [],
    reason: 'Attempted fixes target non-Nit defects while P0/P1 items remain open.',
  };
}

export function recordJudgeRun(
  eventsDir: string,
  input: JudgeReportInput,
  maxTop: number = JUDGE_MAX_TOP,
): JudgeRecord {
  const parsed = JudgeReportInputSchema.parse(input);
  const ranked = rankAndCapFindings(parsed.findings, maxTop);
  const derived = deriveJudgeVerdict(ranked.counts);

  // Never allow a weaker verdict than open P0/P1 defects dictate.
  let finalVerdict: JudgeVerdict = derived;
  if (parsed.verdict) {
    const rank: Record<JudgeVerdict, number> = { PASS: 0, FIX_REQUIRED: 1, BLOCKED: 2 };
    finalVerdict = rank[parsed.verdict] >= rank[derived] ? parsed.verdict : derived;
  }

  const record = JudgeRecordSchema.parse({
    id: `jdg_${Date.now()}_${randomBytes(3).toString('hex')}`,
    ts: new Date().toISOString(),
    build: parsed.build,
    ...(parsed.story ? { story: parsed.story } : {}),
    mode: parsed.mode,
    verdict: finalVerdict,
    toolUsed: parsed.toolUsed,
    totalSubmitted: ranked.totalSubmitted,
    truncatedCount: ranked.truncatedCount,
    maxTop: ranked.maxTop,
    counts: ranked.counts,
    findings: ranked.findings,
    ...(parsed.summary ? { summary: parsed.summary } : {}),
  });

  mkdirSync(eventsDir, { recursive: true });
  appendFileSync(join(eventsDir, '_judge.jsonl'), JSON.stringify(record) + '\n', 'utf-8');
  return record;
}

export function readJudgeHistory(eventsDir: string, story?: string): JudgeRecord[] {
  const file = join(eventsDir, '_judge.jsonl');
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, 'utf-8');
  const records: JudgeRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JudgeRecordSchema.parse(JSON.parse(trimmed));
      if (!story || rec.story === story) {
        records.push(rec);
      }
    } catch {
      // Ignore malformed trailing lines
    }
  }
  records.sort((a, b) => a.build - b.build || a.ts.localeCompare(b.ts));
  return records;
}

export function computeJudgeConvergence(
  eventsDir: string,
  story?: string,
): JudgeConvergenceReport {
  const history = readJudgeHistory(eventsDir, story);
  if (history.length === 0) {
    return {
      ok: true,
      buildsCount: 0,
      latestBuild: null,
      previousBuild: null,
      latestVerdict: null,
      openP0: 0,
      openP1: 0,
      openTotal: 0,
      deltaOpenCritical: null,
      resolvedSincePrevious: [],
      newSincePrevious: [],
      converged: false,
      stalled: false,
    };
  }

  const latest = history[history.length - 1]!;
  const previous = history.length >= 2 ? history[history.length - 2]! : null;

  const latestOpenIds = new Set(
    latest.findings.filter((f) => f.status !== 'resolved').map((f) => f.id),
  );
  const prevOpenIds = new Set(
    (previous?.findings ?? []).filter((f) => f.status !== 'resolved').map((f) => f.id),
  );

  const resolvedSincePrevious = previous
    ? [...prevOpenIds].filter((id) => !latestOpenIds.has(id)).sort()
    : [];
  const newSincePrevious = previous
    ? [...latestOpenIds].filter((id) => !prevOpenIds.has(id)).sort()
    : [];

  const latestCrit = latest.counts.P0 + latest.counts.P1;
  const prevCrit = previous ? previous.counts.P0 + previous.counts.P1 : null;
  const deltaOpenCritical = prevCrit !== null ? latestCrit - prevCrit : null;

  const openTotal = latest.counts.P0 + latest.counts.P1 + latest.counts.P2 + latest.counts.Nit;
  const converged = latestCrit === 0 && latest.verdict === 'PASS';
  const stalled =
    previous !== null &&
    latestCrit > 0 &&
    deltaOpenCritical !== null &&
    deltaOpenCritical >= 0 &&
    resolvedSincePrevious.length === 0;

  return {
    ok: converged,
    buildsCount: history.length,
    latestBuild: latest.build,
    previousBuild: previous ? previous.build : null,
    latestVerdict: latest.verdict,
    openP0: latest.counts.P0,
    openP1: latest.counts.P1,
    openTotal,
    deltaOpenCritical,
    resolvedSincePrevious,
    newSincePrevious,
    converged,
    stalled,
  };
}

export function detectPlaywrightTooling(cwd: string = process.cwd()): PlaywrightToolingReport {
  const probeBin = process.platform === 'win32' ? 'where' : 'which';
  const cliAvailable = spawnSync(probeBin, ['playwright-cli'], { stdio: 'ignore' }).status === 0;

  let testAvailable = false;
  const pkgPath = join(cwd, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      testAvailable = Boolean(
        pkg.dependencies?.['@playwright/test'] || pkg.devDependencies?.['@playwright/test'],
      );
    } catch {
      // Ignore unreadable package.json
    }
  }

  if (cliAvailable) {
    return {
      playwrightCliAvailable: true,
      playwrightTestAvailable: testAvailable,
      recommended: 'playwright-cli',
      hint: 'Use `playwright-cli` with disk-offloaded `.playwright-cli/page-*.yml` snapshots (~75% fewer tokens than Playwright MCP).',
    };
  }
  if (testAvailable) {
    return {
      playwrightCliAvailable: false,
      playwrightTestAvailable: true,
      recommended: 'playwright-test',
      hint: 'Run `@playwright/test` E2E specs or install `@playwright/cli` (`npm i -g @playwright/cli`) for low-token interactive browser judging.',
    };
  }
  return {
    playwrightCliAvailable: false,
    playwrightTestAvailable: false,
    recommended: 'cli',
    hint: 'No browser runner detected; judge via real CLI/API execution or install `@playwright/cli` for live UI judging.',
  };
}
