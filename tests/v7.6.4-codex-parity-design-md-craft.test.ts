import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { buildCodexSkillOpenAiYaml } from '../src/templates/codex.js';
import { projectCodexSurface } from '../src/core/codex-manager.js';
import { inspectInstallation } from '../src/core/doctor.js';
import { computeOrphans } from '../src/core/index.js';
import {
  computeContrastRatio,
  parseDesignMd,
  validateDesignMd,
} from '../src/runtime/design-md.js';
import { lintUiPaths } from '../src/runtime/ui-lint.js';
import { runUnhobbleAudit } from '../src/runtime/unhobble-audit.js';
import { agents } from '../src/templates/agents.js';
import { getTemplates } from '../src/templates/index.js';

const PKG_ROOT = join(import.meta.dirname, '..');
const RT_DIST = join(PKG_ROOT, 'dist', 'runtime', 'cadenz-rt.mjs');

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'cadenz-v764-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Cadenz v7.6.4 — Codex openai.yaml parity, DESIGN.md contract enforcement & 2026 craft disciplines', () => {
  it('builds OpenAI Codex agents/openai.yaml mirroring disable-model-invocation: true -> allow_implicit_invocation: false', () => {
    const explicitSkill = [
      '---',
      'name: cadenz-dev',
      'description: \'Use when user says "dev", "implement". Superseded compatibility alias.\'',
      'disable-model-invocation: true',
      '---',
      '# Dev',
    ].join('\n');

    const builtExplicit = buildCodexSkillOpenAiYaml('cadenz-dev', explicitSkill);
    expect(builtExplicit.disableModelInvocation).toBe(true);
    expect(builtExplicit.yaml).toContain('display_name: "Cadenz Dev"');
    expect(builtExplicit.yaml).toContain('short_description: "Superseded compatibility alias."');
    expect(builtExplicit.yaml).toContain('policy:\n  allow_implicit_invocation: false');

    const autoSkill = [
      '---',
      'name: cadenz-ux',
      'description: \'Use when user says "design UX". Product-first UI design workflow.\'',
      '---',
      '# UX',
    ].join('\n');

    const builtAuto = buildCodexSkillOpenAiYaml('cadenz-ux', autoSkill);
    expect(builtAuto.disableModelInvocation).toBe(false);
    expect(builtAuto.yaml).toContain('display_name: "Cadenz UX"');
    expect(builtAuto.yaml).not.toContain('allow_implicit_invocation');
  });

  it('projects agents/openai.yaml in projectCodexSurface, protects from orphan cleanup & checks parity in doctor', () => {
    const dir = makeTmp();
    mkdirSync(join(dir, '.codex'), { recursive: true });
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.local.json'), '{}\n', 'utf-8');

    // Seed two skills under .cadenz: one explicit-only, one model-invoked
    mkdirSync(join(dir, '.cadenz', 'cadenz-dev'), { recursive: true });
    writeFileSync(
      join(dir, '.cadenz', 'cadenz-dev', 'SKILL.md'),
      '---\nname: cadenz-dev\ndescription: Legacy dev alias.\ndisable-model-invocation: true\n---\n',
      'utf-8',
    );
    mkdirSync(join(dir, '.cadenz', 'cadenz-ux'), { recursive: true });
    writeFileSync(
      join(dir, '.cadenz', 'cadenz-ux', 'SKILL.md'),
      '---\nname: cadenz-ux\ndescription: Product UX design.\n---\n',
      'utf-8',
    );

    // Before projection, doctor warns about missing agents/openai.yaml parity
    const beforeDoc = inspectInstallation({ cadenzDir: '.cadenz', outputDir: 'docs/cadenz' }, dir);
    const beforeParity = beforeDoc.checks.find((c) => c.id === 'codex-openai-yaml-parity');
    expect(beforeParity?.status).toBe('warn');

    // Run Codex projection
    const res = projectCodexSurface(
      { cadenzDir: '.cadenz', outputDir: 'docs/cadenz', skillSymlinks: ['.agents/skills'] },
      dir,
    );
    expect(res.openAiYamlWritten).toBe(2);
    expect(res.openAiYamlExplicitOnly).toBe(1);

    const devYamlPath = join(dir, '.cadenz', 'cadenz-dev', 'agents', 'openai.yaml');
    const uxYamlPath = join(dir, '.cadenz', 'cadenz-ux', 'agents', 'openai.yaml');
    expect(existsSync(devYamlPath)).toBe(true);
    expect(existsSync(uxYamlPath)).toBe(true);
    expect(readFileSync(devYamlPath, 'utf-8')).toContain('allow_implicit_invocation: false');
    expect(readFileSync(uxYamlPath, 'utf-8')).not.toContain('allow_implicit_invocation');

    // Doctor passes parity check now
    const afterDoc = inspectInstallation({ cadenzDir: '.cadenz', outputDir: 'docs/cadenz' }, dir);
    const afterParity = afterDoc.checks.find((c) => c.id === 'codex-openai-yaml-parity');
    expect(afterParity?.status).toBe('pass');

    // Orphan cleanup must NEVER delete generated agents/openai.yaml files
    const orphans = computeOrphans({
      cadenzDir: '.cadenz',
      templatedPaths: new Set(),
      filesOnDisk: ['.cadenz/cadenz-dev/agents/openai.yaml'],
    });
    expect(orphans).toEqual([]);
  });

  it('parses official DESIGN.md (frontmatter + interleaved yaml), validates WCAG contrast & catches broken refs', () => {
    expect(computeContrastRatio('#ffffff', '#000000')).toBe(21);
    expect(computeContrastRatio('#777777', '#ffffff')).toBeLessThan(4.5);

    // Starter template emitted by Cadenz must pass DESIGN.md validation cleanly
    const all = getTemplates({ cadenzDir: '.cadenz', outputDir: 'docs/cadenz', cliVersion: '7.6.4' });
    const designTpl = all.find((t) => t.path === '.cadenz/templates/design.md');
    expect(designTpl).toBeDefined();
    const designContent = designTpl && 'content' in designTpl ? designTpl.content : '';
    const tplReport = validateDesignMd('DESIGN.md', designContent);
    expect(tplReport.ok).toBe(true);
    expect(tplReport.colorCount).toBeGreaterThanOrEqual(8);
    expect(tplReport.contrastChecks.every((c) => c.passesAa)).toBe(true);

    // Interleaved ```yaml block with broken ref + failing WCAG contrast
    const brokenDesign = [
      '# My Design',
      '',
      '```yaml',
      'name: BrokenApp',
      'colors:',
      '  primary: "#cccccc"',
      '  on-primary: "#ffffff"',
      '  surface:',
      '    card: "#f5f5f5"',
      'components:',
      '  cta:',
      '    backgroundColor: "{colors.missing-token}"',
      '    textColor: "{colors.on-primary}"',
      '```',
    ].join('\n');

    const parsed = parseDesignMd(brokenDesign);
    expect(parsed.colors['surface.card']).toBe('#f5f5f5');
    expect(parsed.paletteHexes.has('#f5f5f5')).toBe(true);

    const brokenReport = validateDesignMd('DESIGN.md', brokenDesign);
    expect(brokenReport.ok).toBe(false);
    expect(brokenReport.issues.some((i) => i.rule === 'design-md-contrast-wcag')).toBe(true);
    expect(brokenReport.issues.some((i) => i.rule === 'design-md-broken-ref')).toBe(true);
  });

  it('enforces DESIGN.md color tokens against TSX/CSS files in ui-lint (catches hex drift, ignores anchors)', () => {
    const dir = makeTmp();
    writeFileSync(
      join(dir, 'DESIGN.md'),
      [
        '---',
        'version: alpha',
        'name: DriftCheck',
        'colors:',
        '  primary: "#1d4ed8"',
        '  on-primary: "#ffffff"',
        '  canvas: "#fafaf9"',
        '  ink: "#18181b"',
        '---',
        '## Overview',
        'Quiet neutral workspace.',
      ].join('\n'),
      'utf-8',
    );
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'src', 'Clean.tsx'),
      'export const Clean = () => <a href="#abc" className="bg-[#1d4ed8] text-[#ffffff]">Go</a>;\n',
      'utf-8',
    );
    writeFileSync(
      join(dir, 'src', 'Drifted.tsx'),
      'export const Drifted = () => <div className="bg-[#ff00aa] text-[#18181b]">Oops</div>;\n',
      'utf-8',
    );

    const cleanReport = lintUiPaths(['src/Clean.tsx'], dir);
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.issues.filter((i) => i.rule === 'design-token-drift')).toEqual([]);

    const driftReport = lintUiPaths(['src/Drifted.tsx'], dir);
    expect(driftReport.issues.some((i) => i.rule === 'design-token-drift' && i.message.includes('#ff00aa'))).toBe(true);

    // End-to-end bundled CLI check: `cadenz-rt ui-lint DESIGN.md` & `--cwd`
    const cliDesign = spawnSync(
      process.execPath,
      [RT_DIST, 'ui-lint', 'DESIGN.md', '--cwd', dir],
      { encoding: 'utf-8' },
    );
    expect(cliDesign.status, cliDesign.stderr).toBe(0);
    expect(JSON.parse(cliDesign.stdout).designMd.name).toBe('DriftCheck');

    const cliDrift = spawnSync(
      process.execPath,
      [RT_DIST, 'ui-lint', 'src/Drifted.tsx', '--cwd', dir, '--strict'],
      { encoding: 'utf-8' },
    );
    expect(cliDrift.status).toBe(1);
    expect(JSON.parse(cliDrift.stdout).issues.some((i: { rule: string }) => i.rule === 'design-token-drift')).toBe(true);
  });

  it('flags redundant verbose model triggers on disable-model-invocation skills in unhobble-audit and embeds 2026 craft disciplines', () => {
    const dir = makeTmp();
    mkdirSync(join(dir, '.cadenz', 'cadenz-custom-explicit'), { recursive: true });
    writeFileSync(
      join(dir, '.cadenz', 'cadenz-custom-explicit', 'SKILL.md'),
      [
        '---',
        'name: cadenz-custom-explicit',
        `description: 'Use when user says "do a thing", "run thing", "execute thing", "trigger thing", "perform thing", "launch thing", "start thing" or anything related to running the long explicit thing.'`,
        'disable-model-invocation: true',
        '---',
        '# Explicit',
      ].join('\n'),
      'utf-8',
    );

    const audit = runUnhobbleAudit({ projectRoot: dir });
    expect(audit.ok).toBe(true); // INFO finding is advisory, non-blocking
    expect(audit.findings.some((f) => f.id === 'harness-substrate:redundant-user-invoked-triggers')).toBe(true);

    const simplifier = agents({ cadenzDir: '.cadenz', outputDir: 'docs/cadenz' }).find((a) =>
      a.path.endsWith('cadenz-code-simplifier.md'),
    );
    expect(simplifier?.content).toContain('Deletion Test');
  });
});
