import { lookup } from 'node:dns/promises';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { run, safePath } from './system.ts';

export const limits = { files: 12_000, sourceBytes: 64 * 1024 ** 2, packBytes: 96 * 1024 ** 2, blobBytes: 8 * 1024 ** 2 };
export const nodeImage = 'node:22.17.0-bookworm@sha256:2fa6c977460b56d4d8278947ab56faeb312bc4cc6c4cf78920c6de27812f51c5';

export function repositoryRequest(url: string, ref: string) {
  const match = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/(?!\.)([a-z\d_.-]{1,100}?)(?:\.git)?\/?$/i.exec(url);
  if (!match || match[2].endsWith('.') || match[2].includes('..')) {
    throw new Error('Use a public HTTPS GitHub repository URL of the form https://github.com/owner/repo');
  }
  if (!/^[a-z\d][a-z\d._/-]{0,127}$/i.test(ref) || /\.\.|\/\/|\/$|\.$/.test(ref)) {
    throw new Error('Use HEAD, a simple tag or branch, or a full commit SHA');
  }
  const id = match.slice(1).join('/').toLowerCase();
  return { url: 'https://github.com/' + id, id, ref };
}

function publicIPv4(address: string) {
  const [a, b, c] = address.split('.').map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

async function diskBytes(directory: string): Promise<number> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) {
    const file = join(directory, entry.name);
    total += entry.isDirectory() ? await diskBytes(file) : (await stat(file).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

export async function cleanGit(directory: string, args: string[], signal?: AbortSignal, maxOutput = 2 * 1024 ** 2) {
  const empty = join(directory, '.git', 'factory-empty-config');
  const result = await run('git', ['-c', 'safe.directory=' + directory.replaceAll('\\', '/'),
    '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.protectNTFS=true', '-c', 'core.protectHFS=true',
    '-c', 'credential.helper=', '-c', 'http.proxy=', '-c', 'http.sslVerify=true', '-c', 'http.followRedirects=false',
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', ...args], directory, 90_000,
  { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: empty, GIT_TERMINAL_PROMPT: '0', HTTPS_PROXY: '', HTTP_PROXY: '',
    ALL_PROXY: '', NO_PROXY: '*', GIT_LFS_SKIP_SMUDGE: '1' }, { signal, maxOutput });
  if (result.code !== 0) throw new Error('Git ' + args.find(arg => !arg.startsWith('-')) + ': ' +
    (result.stderr || result.stdout || String(result.code)).trim().slice(-1400));
  return result.stdout;
}

export async function fetchPinned(directory: string, request: ReturnType<typeof repositoryRequest>) {
  // Pin the checked DNS answer in libcurl, keep TLS hostname verification and disable redirects.
  const addresses = await Promise.race([
    lookup('github.com', { all: true, family: 4 }),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('GitHub DNS timed out')), 8_000).unref()),
  ]);
  if (!addresses.length || addresses.some(entry => !publicIPv4(entry.address))) {
    throw new Error('GitHub did not resolve exclusively to public IPv4 addresses');
  }
  await mkdir(directory, { recursive: true });
  await cleanGit(directory, ['init', '--quiet', '--template=']);
  await writeFile(join(directory, '.git', 'factory-empty-config'), '');
  const controller = new AbortController();
  let checking = false;
  const check = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (await diskBytes(join(directory, '.git', 'objects')) > limits.packBytes) controller.abort();
    } finally {
      checking = false;
    }
  }, 200);
  try {
    await cleanGit(directory, ['-c', 'http.curloptResolve=github.com:443:' + addresses[0].address,
      '-c', 'transfer.fsckObjects=true', 'fetch', '--depth=1', '--no-tags', '--no-recurse-submodules',
      request.url + '.git', request.ref], controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Repository exceeded the transfer size budget');
    throw error;
  } finally {
    clearInterval(check);
  }
  if (await diskBytes(join(directory, '.git', 'objects')) > limits.packBytes) {
    throw new Error('Repository exceeded the transfer size budget');
  }
  const sha = (await cleanGit(directory, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim();
  if (!/^[a-f\d]{40}$/.test(sha)) throw new Error('The repository did not resolve to a full Git commit SHA');
  const listing = await cleanGit(directory, ['ls-tree', '-r', '-l', '-z', sha], undefined, 4 * 1024 ** 2);
  const entries = listing.split('\0').filter(Boolean);
  let total = 0;
  const portableNames = new Map<string, string>();
  if (!entries.length || entries.length > limits.files || listing.length >= 4 * 1024 ** 2) {
    throw new Error('Repository exceeds the tracked file budget');
  }
  for (const entry of entries) {
    const row = /^(100644|100755) blob [a-f\d]{40}\s+(\d+)\t(.+)$/.exec(entry);
    if (!row) throw new Error('The remote adapter requires regular tracked files. Symlinks and submodules are unsupported.');
    const parts = row[3].split('/');
    if (parts.some(part => /[<>:"\\|?*\x00-\x1f\x7f]/.test(part) || part === '.' || part === '..' ||
        /^(?:\.git|con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
        /[. ]$/.test(part))) {
      throw new Error('Repository contains a path that cannot be safely materialized on this host: ' + row[3].slice(0, 120));
    }
    let prefix = '';
    for (const part of parts) {
      prefix += '/' + part;
      const key = prefix.normalize('NFC').toLowerCase();
      const prior = portableNames.get(key);
      if (prior && prior !== prefix) throw new Error('Repository has a case or Unicode-normalization path collision: ' + prefix.slice(1, 120));
      portableNames.set(key, prefix);
    }
    const size = Number(row[2]);
    total += size;
    if (size > limits.blobBytes || total > limits.sourceBytes) throw new Error('Repository exceeds the checkout size budget');
  }
  await cleanGit(directory, ['checkout', '--quiet', '--detach', sha]);
  if ((await cleanGit(directory, ['rev-parse', 'HEAD'])).trim() !== sha) throw new Error('Pinned checkout differs from the resolved commit');
  return { sha, files: entries.map(entry => entry.slice(entry.indexOf('\t') + 1)), bytes: total };
}

type Package = {
  type?: string; packageManager?: string; workspaces?: unknown; license?: string; engines?: { node?: string };
  scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string>;
  overrides?: unknown; bundleDependencies?: unknown; bundledDependencies?: unknown;
};
export type NodeProfile = {
  language: 'JavaScript' | 'TypeScript'; manager: 'npm'; runner: 'mocha' | 'vitest'; module: 'esm' | 'commonjs';
  install: string; build: string | null; baseline: string; sourceRoots: string[]; testFiles: string[];
  license: string; image: string; engines: string | null; structure: 'single-package'; compile: string | null;
  baselineScope: string;
};
const install = 'npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org';
const sourceExtension = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

export async function detectNode(directory: string, files: string[]): Promise<NodeProfile> {
  if (!files.includes('package.json')) throw new Error('Unsupported repository: expected a root Node.js package.json');
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as Package;
  if (pkg.workspaces || files.includes('pnpm-workspace.yaml')) throw new Error('Unsupported repository: the remote adapter currently requires a single Node package');
  const lockNames = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].filter(file => files.includes(file));
  if (lockNames.length !== 1 || lockNames[0] !== 'package-lock.json' || (pkg.packageManager && !/^npm@\d+\.\d+\.\d+$/.test(pkg.packageManager))) {
    throw new Error('Unsupported package manager: the remote adapter requires one committed npm package-lock.json. Detected ' +
      (pkg.packageManager || lockNames.join(', ') || 'no lockfile'));
  }
  if (files.some(file => file.split('/').some(part => part === 'node_modules') || file === 'npm-shrinkwrap.json')) {
    throw new Error('Unsupported repository: tracked dependencies or a competing npm shrinkwrap');
  }
  const lock = JSON.parse(await readFile(join(directory, 'package-lock.json'), 'utf8'));
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages?.['']) throw new Error('Unsupported npm lockfile format: use lockfile version 2 or 3');
  if (Object.keys(lock.packages).length > 4_000 || pkg.overrides || pkg.bundleDependencies || pkg.bundledDependencies) {
    throw new Error('Unsupported npm graph: overrides and bundled dependencies are excluded, and the lockfile must contain at most 4,000 packages');
  }
  const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
  const validSpec = (value: unknown) => typeof value === 'string' && /^[\d.^~<>=*xX |+-][\w.^~<>=* |+-]*$/.test(value);
  if (Object.values({ ...dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })
    .some(value => !validSpec(value))) throw new Error('Only npm registry semver dependency specifications are supported');
  for (const [path, dependency] of Object.entries(lock.packages) as [string, {
    resolved?: string; integrity?: string; link?: boolean; inBundle?: boolean; dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string>;
  }][]) {
    if ([dependency.dependencies, dependency.optionalDependencies, dependency.peerDependencies]
      .some(deps => Object.values(deps ?? {}).some(value => !validSpec(value) && value !== 'latest'))) {
      throw new Error('Unsupported dependency specification in the lockfile: ' + (path || '<root>'));
    }
    if (!path) continue;
    if (!path.startsWith('node_modules/') || !safePath(path) || dependency.link || dependency.inBundle ||
        !/^https:\/\/registry\.npmjs\.org\/[a-z\d@._%/-]+\.tgz$/i.test(dependency.resolved ?? '') ||
        /\.\.|%2e|%2f|%5c/i.test(dependency.resolved ?? '') ||
        !/^sha(?:512|384|256|1)-[\w+/]+=*$/.test(dependency.integrity ?? '')) {
      throw new Error('Unsupported dependency source: expected integrity-pinned registry.npmjs.org archives at ' + path);
    }
  }
  const scripts = pkg.scripts ?? {};
  const runners = (['mocha', 'vitest'] as const).filter(name => dependencies[name]);
  const candidates = ['test:unit', 'test:mocha', 'test:vitest', 'test'];
  const script = candidates.find(name => typeof scripts[name] === 'string' &&
    !/\b(?:karma|playwright|cypress|puppeteer|jest)\b/i.test(scripts[name]) &&
    runners.some(runner => new RegExp('\\b' + runner + '\\b').test(scripts[name])));
  if (!script) throw new Error('Unsupported test configuration: expected a Node-only Mocha or Vitest test script');
  const active = runners.filter(runner => new RegExp('\\b' + runner + '\\b').test(scripts[script]));
  if (active.length !== 1) throw new Error('The baseline script must identify one supported framework');
  const sourceRoots = ['src', 'lib'].filter(root => files.some(file => file.startsWith(root + '/') && sourceExtension.test(file)));
  if (!sourceRoots.length) throw new Error('Unsupported repository structure: expected production sources under src/ or lib/');
  let testFiles = files.filter(file => safePath(file) && sourceExtension.test(file) && (active[0] === 'mocha'
    ? /^(?:test|tests)\//.test(file) && !/\/(?:fixtures?|support|helpers?|acceptance)\//.test(file)
    : /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(posix.basename(file))));
  if (!testFiles.length) throw new Error('No tracked ' + active[0] + ' regression files were discovered');
  const language = files.some(file => sourceRoots.some(root => file.startsWith(root + '/')) && /(?<!\.d)\.[cm]?tsx?$/.test(file))
    ? 'TypeScript' : 'JavaScript';
  if (language === 'TypeScript' && active[0] === 'mocha' && !testFiles.some(file => /\.[cm]?js$/.test(file))) {
    throw new Error('Mocha TypeScript-loader setups are outside the supported profile. Use built JavaScript Mocha tests or Vitest.');
  }
  const build = typeof scripts.build === 'string' ? 'npm --ignore-scripts run build' : null;
  const compile = language === 'TypeScript' && files.includes('tsconfig.json') && dependencies.typescript
    ? 'node node_modules/typescript/bin/tsc --noEmit' : null;
  if (language === 'TypeScript' && !build && !compile) throw new Error('Cannot detect a TypeScript build or local compiler configuration');
  if (!pkg.license || !/^[\w .()+-]{1,80}$/.test(pkg.license) || pkg.license === 'UNLICENSED') {
    throw new Error('Unsupported repository: expected explicit package license metadata');
  }
  let baseline = 'npm --ignore-scripts run ' + script;
  let baselineScope = 'Declared Node test script: ' + script;
  if (active[0] === 'mocha') {
    const directHttp = /\b(?:get|post|fetch|request)\(\s*['"]https?:\/\/(?!localhost\b|127\.0\.0\.1\b)/;
    const usesPublicNetwork = (await Promise.all(testFiles.map(async file =>
      directHttp.test(await readFile(join(directory, file), 'utf8'))))).some(Boolean);
    if (usesPublicNetwork) {
      const coreTests = testFiles.filter(file => /^(?:test|tests)\/(?:unit\/)?core\/[^/]+\.[cm]?js$/.test(file));
      if (!coreTests.length) throw new Error('Declared Mocha tests call public HTTP services and no supported offline core suite was found');
      testFiles = coreTests;
      baseline = 'node node_modules/mocha/bin/mocha.js --no-config --no-package --timeout 5000 ' + coreTests.join(' ');
      baselineScope = 'Tracked offline core suite. The declared test inventory includes tests that call public HTTP services.';
    }
  }
  return { language, manager: 'npm', runner: active[0], module: pkg.type === 'module' ? 'esm' : 'commonjs',
    install, build, compile, baseline, baselineScope, sourceRoots, testFiles,
    image: nodeImage, engines: pkg.engines?.node ?? null, license: pkg.license, structure: 'single-package' };
}
