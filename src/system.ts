import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const repository = 'https://github.com/colinhacks/zod';
export const upstreamUrl = repository + '.git';

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export async function run(
  command: string, args: string[], cwd: string, timeoutMs = 120_000, overrides: Record<string, string> = {},
  controls?: { signal?: AbortSignal; maxOutput?: number },
): Promise<CommandResult> {
  const started = Date.now();
  const env = Object.fromEntries(Object.entries(process.env).filter(
    ([key]) => !/^(FACTORY_MODEL|OPENAI_|ANTHROPIC_|GIT_)/i.test(key) &&
      !Object.keys(overrides).some(override => override.toUpperCase() === key.toUpperCase()),
  ));
  Object.assign(env, { CI: 'true', HUSKY: '0', GIT_TERMINAL_PROMPT: '0' }, overrides);
  const windowsCorepack = process.platform === 'win32' && command === 'corepack';
  // Corepack ships a .cmd launcher on Windows. Only fixed internal arguments use it.
  if (windowsCorepack && args.some(arg => !/^[\w.-]+$/.test(arg))) {
    throw new Error('Unexpected Corepack argument');
  }
  return await new Promise(resolve => {
    const child = spawn(command, args, {
      cwd, env, shell: windowsCorepack, windowsHide: true, signal: controls?.signal,
      stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-(controls?.maxOutput ?? Infinity)); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-(controls?.maxOutput ?? Infinity)); });
    child.on('error', error => { stderr += error.message; });
    child.on('close', code => resolve({ code, stdout, stderr, durationMs: Date.now() - started }));
  });
}

export async function checked(command: string, args: string[], cwd: string, timeout?: number) {
  const result = await run(command, args, cwd, timeout);
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(' ')} (exit ${result.code}): ${(result.stderr || result.stdout).slice(-2000).trim()}`);
  }
  return result.stdout;
}

const trustDirectory = (dir: string) => 'safe.directory=' + dir.replaceAll('\\', '/');
export const git = (cwd: string, ...args: string[]) =>
  checked('git', ['-c', trustDirectory(cwd), '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], cwd);

export async function checkout(directory: string, clone: string, sha: string) {
  await mkdir(directory, { recursive: true });
  await git(directory, 'init', '--quiet');
  await git(directory, '-c', trustDirectory(clone), 'fetch', '--quiet', '--depth=1', '--no-tags',
    '--no-write-fetch-head', pathToFileURL(clone).href, sha);
  await git(directory, 'checkout', '--quiet', '--detach', sha);
  if ((await git(directory, 'rev-parse', 'HEAD')).trim() !== sha) throw new Error('Checkout SHA mismatch');
}

export async function write(path: string, contents: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents.replaceAll('\r\n', '\n'));
}

export const json = (path: string, value: unknown) => write(path, JSON.stringify(value, null, 2) + '\n');

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}

export function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected nonempty text');
  return value;
}

export function strings(value: unknown, min = 1, max = 20): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error('Invalid list length');
  const entries = value.map(string);
  if (new Set(entries).size !== entries.length) throw new Error('Duplicate list entries');
  return entries;
}

export function safePath(path: string) {
  return /^[\w@.-]+(?:\/[\w@.-]+)*$/.test(path) &&
    path.split('/').every(part => !part.startsWith('.') && !part.endsWith('.') &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
