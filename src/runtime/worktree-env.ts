// Zero-Queue Parallel Worktree Port & URL Resolver (v7.6.3).
//
// Prefers `portless` (https://github.com/vercel-labs/portless) for named
// `https://<slug>.<app>.localhost` routing when installed, and falls back to
// deterministic SHA-256 hash-allocated localhost ports (avoiding 3000) so
// parallel Claude Code / Codex worktrees never collide on dev-server ports.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export interface PortlessProbe {
  installed: boolean;
  hint: string;
}

export interface WorktreeEnvResolution {
  name: string;
  slug: string;
  app: string;
  port: number;
  portlessAvailable: boolean;
  url: string;
  env: {
    PORT: string;
    CADENZ_WORKTREE_NAME: string;
    CADENZ_WORKTREE_URL: string;
  };
  commandHint: string;
}

export function sanitizeWorktreeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return cleaned || 'worktree';
}

export function computeWorktreePort(
  branchOrName: string,
  basePort: number = 3100,
  range: number = 1000,
): number {
  const safeBase = basePort === 3000 ? 3100 : Math.max(1024, Math.min(60000, Math.floor(basePort)));
  const safeRange = Math.max(10, Math.min(5000, Math.floor(range)));
  const slug = sanitizeWorktreeSlug(branchOrName);
  const digest = createHash('sha256').update(slug).digest();
  const num = digest.readUInt32BE(0);
  const candidate = safeBase + (num % safeRange);
  return candidate === 3000 ? 3100 : candidate;
}

export function detectPortless(): PortlessProbe {
  const probeBin = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(probeBin, ['portless'], { stdio: 'ignore' });
  const installed = res.status === 0;
  return {
    installed,
    hint: installed
      ? 'portless is available — run dev servers via `portless <branch>.<app> <cmd>`.'
      : 'Install portless (`npm i -g portless`) for named `https://<branch>.<app>.localhost` URLs, or use the deterministic PORT fallback.',
  };
}

export function resolveWorktreeEnv(opts: {
  name: string;
  app?: string;
  basePort?: number;
  range?: number;
  portlessAvailable?: boolean;
}): WorktreeEnvResolution {
  const slug = sanitizeWorktreeSlug(opts.name);
  const app = sanitizeWorktreeSlug(opts.app || 'app');
  const port = computeWorktreePort(slug, opts.basePort ?? 3100, opts.range ?? 1000);
  const portlessAvailable = opts.portlessAvailable ?? detectPortless().installed;
  const url = portlessAvailable ? `https://${slug}.${app}.localhost` : `http://localhost:${port}`;
  const commandHint = portlessAvailable
    ? `portless ${slug}.${app} npm run dev`
    : `PORT=${port} npm run dev`;

  return {
    name: opts.name,
    slug,
    app,
    port,
    portlessAvailable,
    url,
    env: {
      PORT: String(port),
      CADENZ_WORKTREE_NAME: slug,
      CADENZ_WORKTREE_URL: url,
    },
    commandHint,
  };
}
