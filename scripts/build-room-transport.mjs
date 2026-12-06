import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = join(root, 'room-transport');
const binaries = join(root, 'src-tauri', 'binaries');
const cache = join(root, '.cache', 'kurocat-room');
const go = process.env.KUROCAT_ROOM_GO || 'go';

const architectures = {
  'x86_64-pc-windows-msvc': ['windows', 'amd64'],
  'aarch64-pc-windows-msvc': ['windows', 'arm64'],
  'x86_64-apple-darwin': ['darwin', 'amd64'],
  'aarch64-apple-darwin': ['darwin', 'arm64'],
  'x86_64-unknown-linux-gnu': ['linux', 'amd64'],
  'aarch64-unknown-linux-gnu': ['linux', 'arm64'],
};
const nativeTarget = Object.entries(architectures).find(([, [os, arch]]) => (
  os === (process.platform === 'win32' ? 'windows' : process.platform) &&
  arch === (process.arch === 'x64' ? 'amd64' : process.arch)
))?.[0];
const cli = process.argv.slice(2);
const tauriBuild = cli[0] === '--tauri';
const tauriArgs = tauriBuild ? cli.slice(1) : [];
const targetFlag = tauriArgs.findIndex((arg) => arg === '--target' || arg.startsWith('--target='));
const tauriTarget = targetFlag < 0 ? undefined
  : tauriArgs[targetFlag].split('=')[1] ?? tauriArgs[targetFlag + 1];
const target = (tauriBuild ? tauriTarget : cli[0]) ?? nativeTarget;
const universal = target === 'universal-apple-darwin';
const win7 = tauriArgs.some((arg, index) => (tauriArgs[index - 1] === '--features' && arg.split(/[, ]+/).includes('win7')) ||
  (arg.startsWith('--features=') && arg.slice('--features='.length).split(/[, ]+/).includes('win7')));
const help = tauriArgs.some((arg) => arg === '--help' || arg === '-h');
const supported = Boolean(target && (universal || Object.hasOwn(architectures, target))) && !win7 && !help;

if (!supported && !tauriBuild) {
  throw new Error('Tailcat builds support Windows, macOS and Linux on x64 or arm64.');
}

function run(command, args, env = process.env, capture = false, cwd = source) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
  return result.stdout?.trim() ?? '';
}

function build(triple) {
  const [os, arch] = architectures[triple];
  const env = { ...process.env, GOOS: os, GOARCH: arch, CGO_ENABLED: '0' };
  const binary = join(binaries, `kurocat-room-${triple}${os === 'windows' ? '.exe' : ''}`);
  const staging = `${binary}.${process.pid}.tmp`;
  try {
    run(go, ['build', '-mod=readonly', '-trimpath', '-ldflags=-s -w', '-o', staging, '.'], env);
    renameSync(staging, binary);
  } finally {
    rmSync(staging, { force: true });
  }
  if (triple === nativeTarget) copyFileSync(binary, join(cache, os === 'windows' ? 'kurocat-room.exe' : 'kurocat-room'));
  return { binary, env };
}

function licenseNotices(results) {
  const modules = new Map();
  for (const { env } of results) {
    const listing = run(go, ['list', '-mod=readonly', '-deps', '-f', '{{with .Module}}{{if not .Main}}{{.Path}}\t{{.Dir}}{{end}}{{end}}', '.'], env, true);
    for (const line of listing.split('\n')) {
      const [name, directory] = line.split('\t');
      if (name && directory) modules.set(name, directory);
    }
  }
  modules.set('Go runtime', run(go, ['env', 'GOROOT'], process.env, true));
  const notices = ['KuroCat room transport third-party notices'];
  for (const [name, directory] of [...modules.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const files = readdirSync(directory, { withFileTypes: true }).filter((file) => file.isFile() &&
      /^(license|licence|copying|notice|patents)(?:$|[._-])/i.test(file.name));
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      notices.push(`${name} / ${file.name}\n\n${readFileSync(resolve(directory, file.name), 'utf8').trim()}`);
    }
  }
  writeFileSync(join(binaries, 'room-transport-notices.txt'), notices.join('\n\n----------------------------------------\n\n') + '\n');
}

if (supported) {
  mkdirSync(binaries, { recursive: true });
  mkdirSync(cache, { recursive: true });
  const results = universal ? [build('x86_64-apple-darwin'), build('aarch64-apple-darwin')] : [build(target)];
  if (universal) {
    run('lipo', ['-create', ...results.map(({ binary }) => binary), '-output', join(binaries, 'kurocat-room-universal-apple-darwin')]);
  }
  licenseNotices(results);
}
if (tauriBuild) {
  const roomConfig = supported ? ['--config', 'src-tauri/tauri.rooms.conf.json'] : [];
  run(process.execPath, ['node_modules/@tauri-apps/cli/tauri.js', 'build', ...roomConfig, ...tauriArgs], process.env, false, root);
}
