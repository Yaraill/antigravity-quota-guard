import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-package-'));
const windows = process.platform === 'win32';
const expectedBins = {
  'agy-guard': 'bin/agy-guard.mjs',
  'antigravity-quota-guard': 'bin/agy-guard.mjs',
};

function run(executable, args, cwd, env) {
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', shell: false });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable} ${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

function findNpmCliJs() {
  if (process.env.npm_execpath && process.env.npm_execpath.endsWith('.js') && fs.existsSync(process.env.npm_execpath)) {
    return process.env.npm_execpath;
  }
  const bundled = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return fs.existsSync(bundled) ? bundled : null;
}

function npm(args, cwd, env) {
  if (!windows) return run('npm', args, cwd, env);
  const npmCli = findNpmCliJs();
  if (npmCli) return run(process.execPath, [npmCli].concat(args), cwd, env);
  return run(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npm.cmd'].concat(args), cwd, env);
}

function readJson(dir, file) {
  return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
}

try {
  const archiveDir = path.join(temp, 'archive');
  const installDir = path.join(temp, 'install');
  fs.mkdirSync(archiveDir);
  fs.mkdirSync(installDir);
  const env = {
    ...process.env,
    HOME: temp,
    USERPROFILE: temp,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    npm_config_cache: path.join(temp, 'npm-cache'),
    npm_config_userconfig: path.join(temp, 'user.npmrc'),
    npm_config_globalconfig: path.join(temp, 'global.npmrc'),
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
  };
  const [manifest] = JSON.parse(npm(
    ['pack', '--json', '--offline', '--ignore-scripts', '--pack-destination', archiveDir], root, env
  ));
  const files = new Set(manifest.files.map((entry) => entry.path));
  const required = ['LICENSE', 'README.md', 'package.json', 'plugin.json', 'hooks.json',
    'bin/agy-guard.mjs', 'rules/AGENTS.md'];
  for (const dir of ['hooks', 'lib']) {
    for (const file of fs.readdirSync(path.join(root, dir))) {
      if (file.endsWith('.mjs')) required.push(`${dir}/${file}`);
    }
  }
  for (const skill of fs.readdirSync(path.join(root, 'skills'), { withFileTypes: true })) {
    if (skill.isDirectory()) required.push(`skills/${skill.name}/SKILL.md`);
  }
  for (const file of required) assert.ok(files.has(file), `Missing from tarball: ${file}`);
  for (const file of files) {
    assert.doesNotMatch(
      file,
      /^(?:examples|test|scripts|\.github)\/|(?:^|\/)(?:CONTRIBUTING|SECURITY)\.md$|(?:^|\/)[^/]*\.(?:tmp|tgz)(?:\/|$)/
    );
  }

  assert.match(manifest.filename, /^antigravity-quota-guard-\d+\.\d+\.\d+(?:-[\w.-]+)?\.tgz$/);
  const tgz = path.join(archiveDir, manifest.filename);
  assert.ok(fs.statSync(tgz).isFile());
  npm(['install', '--prefix', '.', '--offline', '--no-audit', '--no-fund', '--ignore-scripts',
    `../archive/${manifest.filename}`], installDir, env);

  const modules = path.join(installDir, 'node_modules');
  const installed = path.join(modules, 'antigravity-quota-guard');
  const pkg = readJson(installed, 'package.json');
  assert.equal(pkg.version, manifest.version);
  assert.equal(pkg.version, readJson(root, 'package.json').version);
  assert.equal(pkg.version, readJson(installed, 'plugin.json').version);
  assert.deepEqual(pkg.bin, expectedBins);
  assert.match(fs.readFileSync(path.join(installed, 'README.md'), 'utf8').split(/\r?\n/, 1)[0],
    /^<img .+356306a5-ad13-46c4-8159-d59d938f3bee/);

  const binDir = path.join(modules, '.bin');
  for (const name of Object.keys(expectedBins)) {
    const execute = (flag) => windows
      ? run(process.env.ComSpec || 'cmd.exe', ['/d', '/c', `.\\${name}.cmd`, flag], binDir, env)
      : run(path.join(binDir, name), [flag], binDir, env);
    assert.equal(execute('--version').trim(), pkg.version);
    assert.match(execute('--help'), /Usage:[\s\S]+agy-guard autopsy/);
  }
  console.log(`Verified ${manifest.filename} and both installed CLI aliases.`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
