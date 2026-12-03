#!/usr/bin/env node
/**
 * Installer / Uninstaller for Codex Swarm for Antigravity (plugin name: `codex-swarm`).
 *
 * Usage:
 *   node scripts/install.mjs                  # Install to ~/.gemini/config/plugins/codex-swarm
 *   node scripts/install.mjs --target <dir>   # Install to a custom plugin directory
 *   node scripts/install.mjs --keep-node-cmd  # Keep `"command": "node"` instead of pinning process.execPath
 *   node scripts/install.mjs --uninstall      # Remove the installed plugin
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_TARGET = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-swarm');

const RUNTIME_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'LICENSE',
  'assets',
  'server',
  'sidecars',
  'skills',
];

function parseArgs(argv) {
  const opts = { target: DEFAULT_TARGET, uninstall: false, keepNodeCmd: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--keep-node-cmd') opts.keepNodeCmd = true;
    else if (a === '--target' && argv[i + 1]) opts.target = path.resolve(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log(
        'Usage: node scripts/install.mjs [--target <dir>] [--keep-node-cmd] [--uninstall]'
      );
      process.exit(0);
    }
  }
  return opts;
}

function patchNodeCommand(filePath, nodeBin, transform) {
  if (!existsSync(filePath)) return;
  const obj = JSON.parse(readFileSync(filePath, 'utf8'));
  transform(obj, nodeBin);
  writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function checkCodexCli() {
  try {
    const out = execFileSync('codex', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return { ok: true, version: out };
  } catch {
    return { ok: false, version: null };
  }
}

const opts = parseArgs(process.argv.slice(2));

if (opts.uninstall) {
  if (existsSync(opts.target)) {
    rmSync(opts.target, { recursive: true, force: true });
    console.log(`Removed plugin directory: ${opts.target}`);
  } else {
    console.log(`Plugin not installed at: ${opts.target}`);
  }
  process.exit(0);
}

// Clean copy of runtime plugin bundle
if (existsSync(opts.target)) {
  rmSync(opts.target, { recursive: true, force: true });
}
mkdirSync(opts.target, { recursive: true });

for (const entry of RUNTIME_ENTRIES) {
  const src = path.join(REPO_ROOT, entry);
  if (!existsSync(src)) continue;
  cpSync(src, path.join(opts.target, entry), { recursive: true });
}

// Pin current Node absolute binary path so GUI Desktop Apps launched without
// nvm / fnm / volta / Homebrew in PATH can still spawn the MCP server & sidecar.
if (!opts.keepNodeCmd) {
  const nodeBin = process.execPath;
  patchNodeCommand(path.join(opts.target, 'mcp_config.json'), nodeBin, (cfg, bin) => {
    if (cfg?.mcpServers?.['codex-swarm']) {
      cfg.mcpServers['codex-swarm'].command = bin;
    }
  });
  patchNodeCommand(
    path.join(opts.target, 'sidecars', 'codex_swarm_board', 'sidecar.json'),
    nodeBin,
    (cfg, bin) => {
      cfg.command = bin;
    }
  );
  console.log(`Pinned Node binary for GUI safety: ${nodeBin}`);
}

console.log(`Installed Antigravity plugin "codex-swarm" -> ${opts.target}`);

const codexCheck = checkCodexCli();
if (codexCheck.ok) {
  console.log(`Detected Codex CLI: ${codexCheck.version}`);
} else {
  console.log('Warning: `codex` CLI was not found on PATH. Install and log in to Codex CLI before launching workers.');
}

console.log('\nNext steps:');
console.log('  1. Open Antigravity (the plugin auto-loads as "codex-swarm").');
console.log('  2. Open the "Codex Swarm" side pane from the conversation header "+" menu.');
console.log('  3. Start coordinating, e.g. "Use codex-swarm to run backend and reviewer Codex workers on this repo".');
