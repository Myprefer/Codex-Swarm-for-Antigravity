/**
 * Git worktree isolation helper for Codex Swarm workers.
 *
 * Keeps isolated worktrees under `~/.gemini/antigravity/codex-swarm/worktrees/<swarmId>/<worker>`
 * so the user's main repository checkout stays clean without untracked directories.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DATA_ROOT =
  process.env.CODEX_SWARM_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'codex-swarm');

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function getGitRepoRoot(dir) {
  try {
    return git(['rev-parse', '--show-toplevel'], dir);
  } catch {
    return null;
  }
}

export function createWorkerWorktree(repoDir, swarmId, workerName, dataRoot = DEFAULT_DATA_ROOT) {
  const repoRoot = getGitRepoRoot(repoDir);
  if (!repoRoot) {
    throw new Error(`Directory "${repoDir}" is not inside a Git repository; cannot create worktree.`);
  }
  const safeSwarm = swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'swarm';
  const safeWorker = workerName.replace(/[^a-zA-Z0-9_-]/g, '-');
  const worktreeDir = path.join(dataRoot, 'worktrees', safeSwarm, safeWorker);
  const branch = `codex-swarm/${safeSwarm}/${safeWorker}`;

  mkdirSync(path.dirname(worktreeDir), { recursive: true });
  if (existsSync(worktreeDir)) {
    throw new Error(`Worktree path already exists: ${worktreeDir}`);
  }

  // Create a new branch from current HEAD at the isolated worktree path.
  try {
    git(['worktree', 'add', '-b', branch, worktreeDir, 'HEAD'], repoRoot);
  } catch (err) {
    // If branch already exists from a previous run, attach with a timestamp suffix.
    const uniqueBranch = `${branch}-${Date.now().toString(36).slice(-4)}`;
    git(['worktree', 'add', '-b', uniqueBranch, worktreeDir, 'HEAD'], repoRoot);
    return { repoRoot, worktreePath: worktreeDir, branch: uniqueBranch };
  }
  return { repoRoot, worktreePath: worktreeDir, branch };
}

export function getWorktreeStatus(worktreePath) {
  if (!worktreePath || !existsSync(worktreePath)) return null;
  try {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath);
    const status = git(['status', '--short'], worktreePath);
    const ahead = git(['rev-list', '--count', 'HEAD', '--not', '--remotes'], worktreePath);
    return {
      branch,
      dirty: status.length > 0,
      statusLines: status ? status.split('\n') : [],
      unpushedCommits: Number(ahead) || 0,
    };
  } catch {
    return null;
  }
}

export function removeWorkerWorktree(repoRoot, worktreePath, { force = true, deleteBranch = false, branch = null } = {}) {
  if (!worktreePath) return;
  try {
    if (repoRoot && existsSync(repoRoot)) {
      const args = ['worktree', 'remove'];
      if (force) args.push('--force');
      args.push(worktreePath);
      git(args, repoRoot);
    } else if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
  } catch {
    if (existsSync(worktreePath)) {
      try { rmSync(worktreePath, { recursive: true, force: true }); } catch {}
    }
    if (repoRoot && existsSync(repoRoot)) {
      try { git(['worktree', 'prune'], repoRoot); } catch {}
    }
  }
  if (deleteBranch && branch && repoRoot && existsSync(repoRoot)) {
    try { git(['branch', '-D', branch], repoRoot); } catch {}
  }
}
