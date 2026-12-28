// Official DESIGN.md Hybrid Contract Parser & WCAG Validator (v7.6.4).
//
// Compatible with the open DESIGN.md specification (YAML frontmatter OR
// interleaved ```yaml code blocks + Markdown rationale). Pure Node/TS with
// zero external dependencies:
//   1. Extracts color, rounded, spacing, and component tokens.
//   2. Validates `{colors.*}` / `{rounded.*}` / `{spacing.*}` token references.
//   3. Computes exact WCAG 2.1 contrast ratios (>= 4.5:1) on declared color pairs.
//   4. Feeds `ui-lint.ts` to catch hardcoded hex color drift in TSX/CSS files.

import type { LintIssue } from './schemas.js';

export interface DesignMdContrastCheck {
  pair: string;
  fg: string;
  bg: string;
  ratio: number;
  passesAa: boolean;
}

export interface ParsedDesignMd {
  name: string;
  version: string;
  colors: Record<string, string>;
  paletteHexes: Set<string>;
  rounded: Record<string, string>;
  spacing: Record<string, string>;
  components: Record<string, Record<string, string>>;
}

export interface DesignMdValidationReport {
  ok: boolean;
  file: string;
  name: string;
  colorCount: number;
  brokenReferences: Array<{ component: string; key: string; ref: string }>;
  contrastChecks: DesignMdContrastCheck[];
  issues: LintIssue[];
}

export function normalizeHexColor(raw: string): string | null {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  const m3 = cleaned.match(/^#([0-9a-fA-F]{3})$/);
  if (m3 && m3[1]) {
    const [r, g, b] = m3[1].toLowerCase().split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const m6 = cleaned.match(/^#([0-9a-fA-F]{6})$/);
  if (m6 && m6[1]) {
    return `#${m6[1].toLowerCase()}`;
  }
  return null;
}

function relativeLuminance(hex: string): number {
  const norm = normalizeHexColor(hex);
  if (!norm) return 0;
  const r = Number.parseInt(norm.slice(1, 3), 16) / 255;
  const g = Number.parseInt(norm.slice(3, 5), 16) / 255;
  const b = Number.parseInt(norm.slice(5, 7), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function computeContrastRatio(hexA: string, hexB: string): number {
  const lA = relativeLuminance(hexA);
  const lB = relativeLuminance(hexB);
  const lighter = Math.max(lA, lB);
  const darker = Math.min(lA, lB);
  return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
}

function extractYamlBlocks(content: string): string[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const blocks: string[] = [];

  // 1. YAML frontmatter at top of file
  const fm = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (fm && fm[1]) {
    blocks.push(fm[1]);
  }

  // 2. Interleaved ```yaml ... ``` blocks (official DESIGN.md spec alternative)
  const fenceRe = /```ya?ml[ \t]*\n([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(normalized)) !== null) {
    if (m[1]) blocks.push(m[1]);
  }
  return blocks;
}

function stripYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  // Remove inline comment only when preceded by whitespace and not inside a hex color
  return trimmed.replace(/\s+#.*$/, '').trim();
}

export function parseDesignMd(content: string): ParsedDesignMd {
  const colors: Record<string, string> = {};
  const paletteHexes = new Set<string>();
  const rounded: Record<string, string> = {};
  const spacing: Record<string, string> = {};
  const components: Record<string, Record<string, string>> = {};
  let name = '';
  let version = '';

  const blocks = extractYamlBlocks(content);
  for (const block of blocks) {
    let section: '' | 'colors' | 'rounded' | 'spacing' | 'components' | 'other' = '';
    let subGroup = '';

    for (const rawLine of block.split('\n')) {
      if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      const trimmed = rawLine.trim();

      if (indent === 0) {
        subGroup = '';
        const topMatch = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (!topMatch || !topMatch[1]) continue;
        const key = topMatch[1];
        const val = stripYamlScalar(topMatch[2] ?? '');
        if (key === 'name' && val) name = val;
        else if (key === 'version' && val) version = val;
        else if (key === 'colors' || key === 'rounded' || key === 'spacing' || key === 'components') {
          section = key;
        } else {
          section = 'other';
        }
        continue;
      }

      if (section === '' || section === 'other') continue;

      const kv = trimmed.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
      if (!kv || !kv[1]) continue;
      const k = kv[1];
      const v = stripYamlScalar(kv[2] ?? '');

      if (indent <= 2) {
        if (!v) {
          subGroup = k;
          if (section === 'components' && !components[k]) {
            components[k] = {};
          }
        } else {
          subGroup = '';
          if (section === 'colors') {
            colors[k] = v;
            const hex = normalizeHexColor(v);
            if (hex) paletteHexes.add(hex);
          } else if (section === 'rounded') {
            rounded[k] = v;
          } else if (section === 'spacing') {
            spacing[k] = v;
          }
        }
      } else if (subGroup) {
        if (section === 'colors' && v) {
          const fullKey = `${subGroup}.${k}`;
          colors[fullKey] = v;
          const hex = normalizeHexColor(v);
          if (hex) paletteHexes.add(hex);
        } else if (section === 'rounded' && v) {
          rounded[`${subGroup}.${k}`] = v;
        } else if (section === 'spacing' && v) {
          spacing[`${subGroup}.${k}`] = v;
        } else if (section === 'components' && v) {
          const comp = (components[subGroup] ??= {});
          comp[k] = v;
        }
      }
    }
  }

  return { name, version, colors, paletteHexes, rounded, spacing, components };
}

function resolveColorRef(parsed: ParsedDesignMd, raw: string): string | null {
  const refMatch = raw.match(/^\{colors\.([^}]+)\}$/);
  if (refMatch && refMatch[1]) {
    const resolved = parsed.colors[refMatch[1]];
    return resolved ? normalizeHexColor(resolved) : null;
  }
  return normalizeHexColor(raw);
}

export function validateDesignMd(filePath: string, content: string): DesignMdValidationReport {
  const parsed = parseDesignMd(content);
  const issues: LintIssue[] = [];
  const brokenReferences: Array<{ component: string; key: string; ref: string }> = [];
  const contrastChecks: DesignMdContrastCheck[] = [];

  // 1. Validate `{colors.*}` / `{rounded.*}` / `{spacing.*}` references in components
  for (const [compName, props] of Object.entries(parsed.components)) {
    for (const [propKey, propVal] of Object.entries(props)) {
      const refMatch = propVal.match(/^\{(colors|rounded|spacing)\.([^}]+)\}$/);
      if (!refMatch || !refMatch[1] || !refMatch[2]) continue;
      const bucket = refMatch[1] as 'colors' | 'rounded' | 'spacing';
      const tokenKey = refMatch[2];
      if (parsed[bucket][tokenKey] === undefined) {
        brokenReferences.push({ component: compName, key: propKey, ref: propVal });
        issues.push({
          rule: 'design-md-broken-ref',
          severity: 'HIGH',
          file: filePath,
          line: 1,
          message: `Broken DESIGN.md token reference \`${propVal}\` in components.${compName}.${propKey}.`,
          suggestion: `Define \`${tokenKey}\` under \`${bucket}:\` in ${filePath}.`,
        });
      }
    }
  }

  // 2. Check WCAG 2.1 AA contrast (>= 4.5:1) on canonical semantic pairs
  const checkPair = (pairName: string, fgRaw?: string, bgRaw?: string) => {
    if (!fgRaw || !bgRaw) return;
    const fg = resolveColorRef(parsed, fgRaw);
    const bg = resolveColorRef(parsed, bgRaw);
    if (!fg || !bg) return;
    const ratio = computeContrastRatio(fg, bg);
    const passesAa = ratio >= 4.5;
    contrastChecks.push({ pair: pairName, fg, bg, ratio, passesAa });
    if (!passesAa) {
      issues.push({
        rule: 'design-md-contrast-wcag',
        severity: 'HIGH',
        file: filePath,
        line: 1,
        message: `WCAG AA contrast failure for ${pairName} (${fg} on ${bg}): ${ratio}:1 (minimum 4.5:1).`,
        suggestion: 'Darken the foreground or lighten the background until contrast ratio reaches >= 4.5:1.',
      });
    }
  };

  checkPair('colors.on-primary / colors.primary', parsed.colors['on-primary'], parsed.colors['primary']);
  checkPair(
    'colors.ink / colors.canvas',
    parsed.colors['ink'] ?? parsed.colors['foreground'] ?? parsed.colors['text'],
    parsed.colors['canvas'] ?? parsed.colors['background'] ?? parsed.colors['neutral'],
  );

  for (const [compName, props] of Object.entries(parsed.components)) {
    if (props.textColor && props.backgroundColor) {
      checkPair(`components.${compName}`, props.textColor, props.backgroundColor);
    }
  }

  return {
    ok: !issues.some((i) => i.severity === 'HIGH' || i.severity === 'CRITICAL'),
    file: filePath,
    name: parsed.name || 'unnamed',
    colorCount: parsed.paletteHexes.size,
    brokenReferences,
    contrastChecks,
    issues,
  };
}
