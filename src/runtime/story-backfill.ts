// Deterministic Story Backfill Generator (v7.6.5, Fixes #102).
//
// Reconstructs a missing `<outputDir>/stories/<story-key>.md` artifact for an
// already-implemented story by mining:
//   1. `<outputDir>/epics.md` or `<outputDir>/epics/epic-<N>.md` (title, user story, ACs, tasks)
//   2. `<outputDir>/epics-context/epic-<N>-context.md` (locked epic decisions pointer)
//   3. `git show` / `git log` (actual commits and changed files)
//
// Writes `backfilled: true` + `status: review` + `## Dev Agent Record` + a
// pending `## Review Record` slot so `cadenz-review` can audit the implementation
// cleanly without dead-ending on a missing story file.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export interface StoryBackfillOptions {
  projectRoot: string;
  outputDir?: string;
  story: string;
  commit?: string;
  write?: boolean;
  force?: boolean;
}

export interface StoryBackfillResult {
  ok: boolean;
  story: string;
  storyFilePath: string;
  written: boolean;
  matchedInEpics: boolean;
  epicContextPath: string | null;
  commitsFound: string[];
  filesFound: string[];
  markdown: string;
}

interface ParsedEpicStory {
  title: string;
  epicNumber: string | null;
  userStory: string;
  acceptanceCriteria: string[];
  tasks: string[];
}

function parseEpicAndStoryNums(storyKey: string): { epicNum: string | null; storyNum: string | null; slug: string } {
  const m = storyKey.match(/^(\d+)-(\d+)(?:-(.+))?$/);
  if (!m) return { epicNum: null, storyNum: null, slug: storyKey };
  return { epicNum: m[1] ?? null, storyNum: m[2] ?? null, slug: m[3] ?? storyKey };
}

function extractFromEpicsMarkdown(content: string, storyKey: string): ParsedEpicStory | null {
  const { epicNum, storyNum, slug } = parseEpicAndStoryNums(storyKey);
  const lines = content.replace(/\r\n/g, '\n').split('\n');

  const keyVariants = [storyKey.toLowerCase()];
  if (epicNum && storyNum) {
    keyVariants.push(`story ${epicNum}.${storyNum}`);
    keyVariants.push(`story ${epicNum}-${storyNum}`);
  }
  const slugWords = slug.replace(/-/g, ' ').toLowerCase();

  let startIdx = -1;
  let headingLevel = 0;
  let headingTitle = storyKey;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const hm = line.match(/^(#{2,5})\s+(.+)$/);
    if (!hm || !hm[1] || !hm[2]) continue;
    const text = hm[2].trim();
    const lower = text.toLowerCase();
    const matches =
      keyVariants.some((v) => lower.includes(v)) ||
      (epicNum && storyNum && lower.includes(`${epicNum}.${storyNum}`) && slugWords.length > 3 && lower.includes(slugWords.slice(0, 12)));
    if (matches) {
      startIdx = i;
      headingLevel = hm[1].length;
      headingTitle = text.replace(/^Story\s+\d+[.-]\d+\s*[:—-]\s*/i, '').trim() || text;
      break;
    }
  }

  if (startIdx === -1) return null;

  const blockLines: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const hm = line.match(/^(#{1,6})\s+/);
    if (hm && hm[1] && hm[1].length <= headingLevel) break;
    blockLines.push(line);
  }

  let userStory = '';
  const acceptanceCriteria: string[] = [];
  const tasks: string[] = [];
  let section: 'none' | 'ac' | 'tasks' = 'none';

  for (const raw of blockLines) {
    const t = raw.trim();
    if (!t) continue;
    if (/^\*\*As a\*\*/i.test(t) || /^As a\b/i.test(t)) {
      userStory = t;
      continue;
    }
    if (/^(?:\*\*|#{2,6}\s*)Acceptance Criteria/i.test(t)) {
      section = 'ac';
      continue;
    }
    if (/^(?:\*\*|#{2,6}\s*)Tasks/i.test(t)) {
      section = 'tasks';
      continue;
    }
    if (/^(?:\*\*|#{2,6}\s*)(?:Dev Notes|Dependencies|Notes)/i.test(t)) {
      section = 'none';
      continue;
    }
    if (section === 'ac' && /^[-*]\s+/.test(t)) {
      acceptanceCriteria.push(t);
    } else if (section === 'tasks' && /^[-*]\s+/.test(t)) {
      tasks.push(t);
    }
  }

  return {
    title: headingTitle,
    epicNumber: epicNum,
    userStory,
    acceptanceCriteria,
    tasks,
  };
}

function collectGitArtifacts(
  projectRoot: string,
  storyKey: string,
  commit?: string,
): { commits: string[]; files: string[] } {
  const commits: string[] = [];
  const files = new Set<string>();

  if (commit) {
    const show = spawnSync('git', ['show', '--name-status', '--format=%h %s', commit], {
      cwd: projectRoot,
      encoding: 'utf-8',
      timeout: 5000,
    });
    if (show.status === 0 && show.stdout) {
      const lines = show.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines[0]) commits.push(lines[0]);
      for (const l of lines.slice(1)) {
        const fm = l.match(/^[AMDRC]\d*\t(.+)$/);
        if (fm && fm[1]) files.add(fm[1]);
      }
    }
    return { commits, files: [...files].sort() };
  }

  const log = spawnSync(
    'git',
    ['log', '-n', '5', `--grep=${storyKey}`, '--name-status', '--format=COMMIT:%h %s'],
    { cwd: projectRoot, encoding: 'utf-8', timeout: 5000 },
  );
  if (log.status === 0 && log.stdout) {
    for (const raw of log.stdout.split('\n')) {
      const l = raw.trim();
      if (!l) continue;
      if (l.startsWith('COMMIT:')) {
        commits.push(l.slice('COMMIT:'.length));
      } else {
        const fm = l.match(/^[AMDRC]\d*\t(.+)$/);
        if (fm && fm[1]) files.add(fm[1]);
      }
    }
  }

  return { commits, files: [...files].sort() };
}

export function buildBackfilledStory(opts: StoryBackfillOptions): StoryBackfillResult {
  const outputDir = opts.outputDir ?? 'docs/cadenz';
  const storiesDir = join(opts.projectRoot, outputDir, 'stories');
  const storyFilePath = join(storiesDir, `${opts.story}.md`);

  if (opts.write && existsSync(storyFilePath) && !opts.force) {
    throw new Error(
      `Story file "${storyFilePath}" already exists. Pass --force to overwrite an existing story file.`,
    );
  }

  const { epicNum, slug } = parseEpicAndStoryNums(opts.story);
  const candidateEpicFiles: string[] = [];
  if (epicNum) {
    candidateEpicFiles.push(join(opts.projectRoot, outputDir, 'epics', `epic-${epicNum}.md`));
  }
  candidateEpicFiles.push(join(opts.projectRoot, outputDir, 'epics.md'));

  let parsedEpic: ParsedEpicStory | null = null;
  for (const ef of candidateEpicFiles) {
    if (!existsSync(ef)) continue;
    parsedEpic = extractFromEpicsMarkdown(readFileSync(ef, 'utf-8'), opts.story);
    if (parsedEpic) break;
  }

  const epicContextCandidate = epicNum
    ? join(opts.projectRoot, outputDir, 'epics-context', `epic-${epicNum}-context.md`)
    : null;
  const epicContextPath =
    epicContextCandidate && existsSync(epicContextCandidate)
      ? `${outputDir}/epics-context/epic-${epicNum}-context.md`
      : null;

  const gitInfo = collectGitArtifacts(opts.projectRoot, opts.story, opts.commit);
  const nowIso = new Date().toISOString();
  const displayTitle =
    parsedEpic?.title ||
    slug
      .split('-')
      .filter(Boolean)
      .map((w) => w[0]!.toUpperCase() + w.slice(1))
      .join(' ');

  const lines: string[] = [
    '---',
    `story_key: "${opts.story}"`,
    'status: "review"',
    'backfilled: true',
    `backfilled_at: "${nowIso}"`,
    ...(gitInfo.commits.length > 0
      ? [`source_commits: [${gitInfo.commits.map((c) => JSON.stringify(c.split(' ')[0])).join(', ')}]`]
      : []),
    '---',
    '',
    `# Story: ${opts.story} — ${displayTitle}`,
    '',
    `**Epic:** ${epicNum ? `Epic ${epicNum}` : 'Unassigned'}`,
    '**Status:** review _(backfilled from implementation & epics)_',
    ...(epicContextPath ? [`**Epic Context:** \`${epicContextPath}\``] : []),
    '',
    '## User Story',
    '',
    parsedEpic?.userStory || `Backfilled story for \`${opts.story}\` (see \`${outputDir}/epics.md\`).`,
    '',
    '## Acceptance Criteria',
    '',
    ...(parsedEpic && parsedEpic.acceptanceCriteria.length > 0
      ? parsedEpic.acceptanceCriteria
      : [`- Verify implemented behavior for \`${opts.story}\` against \`${outputDir}/epics.md\`.`]),
    '',
    '## Tasks',
    '',
    ...(parsedEpic && parsedEpic.tasks.length > 0
      ? parsedEpic.tasks
      : ['- [x] Implementation reconstructed from git history (verify during `cadenz-review`).']),
    '',
    '## Dev Agent Record',
    '',
    `- **Backfilled At:** ${nowIso}`,
    ...(gitInfo.commits.length > 0
      ? [`- **Source Commits:** ${gitInfo.commits.map((c) => `\`${c}\``).join(', ')}`]
      : ['- **Source Commits:** _(none matched automatically — pass `--commit <sha>` to attach)_']),
    '',
    '### File List',
    '',
    ...(gitInfo.files.length > 0
      ? gitInfo.files.map((f) => `- \`${f}\``)
      : ['- _(populate changed files from git diff before review)_']),
    '',
    '## Review Record',
    '',
    '<!-- pending cadenz-review -->',
    '',
  ];

  const markdown = lines.join('\n');
  let written = false;
  if (opts.write) {
    mkdirSync(storiesDir, { recursive: true });
    writeFileSync(storyFilePath, markdown, 'utf-8');
    written = true;
  }

  return {
    ok: true,
    story: opts.story,
    storyFilePath,
    written,
    matchedInEpics: parsedEpic !== null,
    epicContextPath,
    commitsFound: gitInfo.commits,
    filesFound: gitInfo.files,
    markdown,
  };
}
