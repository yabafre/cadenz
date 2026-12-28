#!/usr/bin/env node
// Deterministic EARS + ASD-STE100 + Placeholder Spec Linter for Cadenz v7.
// Fence-aware markdown parser checking requirement clauses without LLM guesswork.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { LintIssue } from './schemas.js';

const VAGUE_QUALIFIERS = [
  'fast',
  'quickly',
  'seamlessly',
  'seamless',
  'robust',
  'gracefully',
  'user-friendly',
  'intuitive',
  'easily',
  'efficiently',
  'etc.',
  'and so on',
];

const SUBJECTIVE_LOCKED_TERMS = [
  ...VAGUE_QUALIFIERS,
  'fun',
  'nice',
  'good',
  'clean',
  'better',
  'polished',
  'feels right',
  'looks great',
];

const VAGUE_RE = new RegExp(`\\b(${VAGUE_QUALIFIERS.map((w) => w.replace('.', '\\.')).join('|')})\\b`, 'i');
const SUBJECTIVE_LOCKED_RE = new RegExp(
  `\\b(${SUBJECTIVE_LOCKED_TERMS.map((w) => w.replace('.', '\\.')).join('|')})\\b`,
  'i',
);
const PLACEHOLDER_RE = /\b(TODO|TBD|FIXME|XXX|PLACEHOLDER)\b|\[\s*(?:TBD|TODO|INSERT|FILL)\b/i;
const REQ_LINE_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:FR|NFR|REQ|INV|AC)-\d+(?:\.\d+)*(?:\*\*)?[:\s]+(.+)$/;
const EARS_PREFIX_RE = /^(?:\[(?:LOCKED|OPEN)\]\s*)?(?:When\b|While\b|Where\b|If\b|The\s+\S+.*\bshall\b)/i;
const LOCKED_TAG_RE = /\[LOCKED\]/i;
const OPEN_TAG_RE = /\[OPEN\]/i;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;

export interface BoundedSpecStats {
  lockedCount: number;
  openCount: number;
}

export interface SpecLintReport {
  ok: boolean;
  file: string;
  issueCount: number;
  issues: LintIssue[];
  boundedSpecStats: BoundedSpecStats;
}

export const FeatureListItemSchema = z.object({
  id: z.string().min(1),
  category: z.string().min(1).optional(),
  description: z.string().min(1),
  steps: z.array(z.string().min(1)).min(1),
  passes: z.boolean(),
});
export type FeatureListItem = z.infer<typeof FeatureListItemSchema>;

export const FeatureListSchema = z.union([
  z.array(FeatureListItemSchema),
  z.object({ features: z.array(FeatureListItemSchema) }),
]);

export interface FeatureListValidationReport {
  ok: boolean;
  total: number;
  passing: number;
  failing: number;
  duplicateIds: string[];
  errors: string[];
}

export function validateFeatureListJson(rawJson: string): FeatureListValidationReport {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch (err) {
    return {
      ok: false,
      total: 0,
      passing: 0,
      failing: 0,
      duplicateIds: [],
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const parsed = FeatureListSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      total: 0,
      passing: 0,
      failing: 0,
      duplicateIds: [],
      errors: parsed.error.issues.map((iss) => `${iss.path.join('.') || '<root>'}: ${iss.message}`),
    };
  }

  const items = Array.isArray(parsed.data) ? parsed.data : parsed.data.features;
  const seen = new Set<string>();
  const duplicateIds: string[] = [];
  let passing = 0;
  let failing = 0;

  for (const item of items) {
    if (seen.has(item.id)) duplicateIds.push(item.id);
    seen.add(item.id);
    if (item.passes) passing += 1;
    else failing += 1;
  }

  const errors: string[] = [];
  if (items.length === 0) {
    errors.push('feature_list.json must contain at least one feature contract item.');
  }
  if (duplicateIds.length > 0) {
    errors.push(`Duplicate feature ID(s): ${duplicateIds.join(', ')}`);
  }

  return {
    ok: errors.length === 0,
    total: items.length,
    passing,
    failing,
    duplicateIds,
    errors,
  };
}

export function lintSpecMarkdown(filePath: string, content: string): SpecLintReport {
  const issues: LintIssue[] = [];
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  let inFrontmatter = false;
  let openSectionLevel: number | null = null;
  let lockedCount = 0;
  let openCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i]!;
    const trimmed = line.trim();

    if (i === 0 && trimmed === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === '---') inFrontmatter = false;
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.startsWith('<!--')) continue;

    // Track section-level [OPEN] delegated design space via Markdown headings
    const headingMatch = trimmed.match(HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const headingText = headingMatch[2]!;
      if (openSectionLevel !== null && level <= openSectionLevel) {
        openSectionLevel = null;
      }
      if (OPEN_TAG_RE.test(headingText)) {
        openSectionLevel = level;
        openCount += 1;
      } else if (LOCKED_TAG_RE.test(headingText)) {
        lockedCount += 1;
      }
      continue;
    }

    const lineHasOpen = OPEN_TAG_RE.test(line);
    const lineHasLocked = LOCKED_TAG_RE.test(line);
    if (lineHasOpen) openCount += 1;
    if (lineHasLocked) lockedCount += 1;

    const inOpenSpace = (openSectionLevel !== null || lineHasOpen) && !lineHasLocked;

    // 1. Unresolved placeholders anywhere outside code fences & [OPEN] design space
    if (!inOpenSpace && PLACEHOLDER_RE.test(line)) {
      issues.push({
        rule: 'spec-no-placeholder',
        severity: 'HIGH',
        file: filePath,
        line: lineNum,
        message: 'Unresolved placeholder (TODO/TBD/FIXME) in specification.',
        snippet: trimmed.slice(0, 120),
      });
    }

    // 1b. Non-REQ [LOCKED] clause with subjective/unverifiable wording
    const reqMatch = line.match(REQ_LINE_RE);
    if (lineHasLocked && !reqMatch) {
      const subj = line.match(SUBJECTIVE_LOCKED_RE);
      if (subj) {
        issues.push({
          rule: 'locked-unverifiable-oracle',
          severity: 'MEDIUM',
          file: filePath,
          line: lineNum,
          message: `[LOCKED] requirement uses subjective term "${subj[1]}" without a verifiable oracle or metric.`,
          snippet: trimmed.slice(0, 120),
        });
      }
      continue;
    }

    // 2. Requirement clauses (FR-*, NFR-*, REQ-*, INV-*, AC-*)
    if (!reqMatch || inOpenSpace) continue;
    const rawBody = reqMatch[1]!.trim();
    const body = rawBody.replace(/^\s*\[(?:LOCKED|OPEN)\]\s*/i, '');

    // EARS pattern check
    if (!EARS_PREFIX_RE.test(rawBody) && /\bshall\b/i.test(body) === false) {
      issues.push({
        rule: 'ears-missing-pattern',
        severity: 'MEDIUM',
        file: filePath,
        line: lineNum,
        message: 'Requirement clause does not follow EARS syntax (When/While/Where/If ... shall ...).',
        snippet: trimmed.slice(0, 120),
      });
    }

    // Multiple `shall` in a single requirement
    const shallMatches = body.match(/\bshall\b/gi);
    if (shallMatches && shallMatches.length > 1) {
      issues.push({
        rule: 'ears-multiple-shall',
        severity: 'MEDIUM',
        file: filePath,
        line: lineNum,
        message: `Requirement contains ${shallMatches.length} "shall" verbs; split into atomic clauses.`,
        snippet: trimmed.slice(0, 120),
      });
    }

    // Passive voice `shall be <past-participle>`
    if (/\bshall\s+be\s+[a-z]+ed\b/i.test(body)) {
      issues.push({
        rule: 'ste-passive-shall',
        severity: 'LOW',
        file: filePath,
        line: lineNum,
        message: 'Passive voice ("shall be <verb>ed"); name the system/actor explicitly.',
        snippet: trimmed.slice(0, 120),
      });
    }

    // Sentence length > 25 words (ASD-STE100)
    const words = body.split(/\s+/).filter(Boolean);
    if (words.length > 25) {
      issues.push({
        rule: 'ste-sentence-length',
        severity: 'LOW',
        file: filePath,
        line: lineNum,
        message: `Requirement clause is ${words.length} words (max recommended: 25 words).`,
        snippet: trimmed.slice(0, 120),
      });
    }

    // Vague / subjective qualifiers without measurable thresholds
    const vague = lineHasLocked ? body.match(SUBJECTIVE_LOCKED_RE) : body.match(VAGUE_RE);
    if (vague) {
      issues.push({
        rule: lineHasLocked ? 'locked-unverifiable-oracle' : 'ste-vague-qualifier',
        severity: 'MEDIUM',
        file: filePath,
        line: lineNum,
        message: lineHasLocked
          ? `[LOCKED] requirement uses subjective term "${vague[1]}" without a verifiable oracle or metric.`
          : `Vague qualifier "${vague[1]}" detected; replace with a verifiable metric or observable condition.`,
        snippet: trimmed.slice(0, 120),
      });
    }
  }

  const hasHigh = issues.some((x) => x.severity === 'HIGH' || x.severity === 'CRITICAL');
  return {
    ok: !hasHigh,
    file: filePath,
    issueCount: issues.length,
    issues,
    boundedSpecStats: { lockedCount, openCount },
  };
}
