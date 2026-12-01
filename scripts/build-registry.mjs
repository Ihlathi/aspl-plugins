import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const registryPath = join(root, 'registry.json');
const pluginsDir = join(root, 'plugins');
const idPattern = /^[a-z0-9][a-z0-9_-]*$/;
const numeric = '(?:0|[1-9][0-9]*)';
const prerelease = `(?:${numeric}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const semver = new RegExp(
  `^${numeric}\\.${numeric}\\.${numeric}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const zipName = ({ id, version }) => `${id}-${version}.zip`;

function options(args) {
  const [mode, ...flags] = args;
  if (['--check', '--write-metadata'].includes(mode) && flags.length === 0) return { mode };
  if (mode === '--write' && flags.length === 6) {
    const values = new Map();
    for (let index = 0; index < flags.length; index += 2) {
      values.set(flags[index], flags[index + 1]);
    }
    const tag = values.get('--tag');
    const repo = values.get('--repo');
    const out = values.get('--out');
    if (tag && !tag.startsWith('-') && !/[\s\x00-\x1f]/.test(tag)
        && /^[\w-]+\/[\w.-]+$/.test(repo ?? '') && out && !out.startsWith('--')) {
      return { mode, tag, repo, out: resolve(out) };
    }
  }
  throw new Error('Usage: build-registry.mjs --check | --write-metadata | --write --tag <tag> --repo <owner/repo> --out <dist-dir>');
}

function loadPlugins() {
  const externalPath = join(root, 'scripts', 'external-dependencies.json');
  const external = existsSync(externalPath) ? readJson(externalPath) : {};
  if (!external || typeof external !== 'object' || Array.isArray(external)
      || Object.entries(external).some(([id, reason]) =>
        !idPattern.test(id) || typeof reason !== 'string' || !reason.trim())) {
    throw new Error('scripts/external-dependencies.json must map plugin IDs to documentation.');
  }

  const folders = existsSync(pluginsDir) ? readdirSync(pluginsDir).sort() : [];
  const plugins = [];
  for (const id of folders) {
    const directory = join(pluginsDir, id);
    const path = join(directory, 'manifest.json');
    if (!lstatSync(directory).isDirectory() || !existsSync(path)) continue;
    try {
      if (!lstatSync(path).isFile()) throw new Error('manifest.json must be a regular file');
      const manifest = readJson(path);
      if (manifest.id !== id || !idPattern.test(id)) throw new Error('invalid id or folder name mismatch');
      if (typeof manifest.name !== 'string' || !manifest.name.trim()) throw new Error('name is required');
      if (typeof manifest.version !== 'string' || manifest.version.trim() !== manifest.version
          || !semver.test(manifest.version)) throw new Error('version must be valid SemVer');
      const dependencies = manifest.dependencies === undefined ? [] : manifest.dependencies;
      if (!Array.isArray(dependencies) || dependencies.some((dependency) =>
        typeof dependency !== 'string' || !idPattern.test(dependency))) {
        throw new Error('dependencies must be an array of plugin IDs');
      }

      const assets = new Set(['manifest.json']);
      for (const field of ['main', 'renderer', 'styles']) {
        if (!Object.hasOwn(manifest, field)) continue;
        const files = field === 'styles' && Array.isArray(manifest[field]) ? manifest[field] : [manifest[field]];
        for (const file of files) {
          if (typeof file !== 'string' || !file.trim() || isAbsolute(file) || file.includes('\\')) {
            throw new Error(`${field} must reference a relative file path`);
          }
          const asset = resolve(directory, file);
          const local = relative(directory, asset);
          if (!local || local === '..' || local.startsWith(`..${sep}`)
              || !existsSync(asset) || !lstatSync(asset).isFile()
              || realpathSync(asset) !== join(realpathSync(directory), local)) {
            throw new Error(`${field} file is missing or outside the plugin: ${file}`);
          }
          assets.add(local);
        }
      }
      plugins.push({ directory, assets, metadata: { id, name: manifest.name, version: manifest.version, dependencies } });
    } catch (error) {
      throw new Error(`plugins/${id}/manifest.json: ${error.message}`, { cause: error });
    }
  }

  const ids = new Set(plugins.map(({ metadata }) => metadata.id));
  for (const { metadata } of plugins) {
    for (const dependency of metadata.dependencies) {
      if (!ids.has(dependency) && !Object.hasOwn(external, dependency)) {
        throw new Error(`plugins/${metadata.id}/manifest.json: unknown dependency ${dependency}`);
      }
    }
  }
  return plugins;
}

function isDevFile(name) {
  return /^(?:\.|src$|node_modules$|coverage$|tests?$|__tests__$|package.*\.json$|npm-shrinkwrap\.json$|(?:build|gulpfile|Gruntfile)(?:\.[^.]+)?$|.*\.config\.[^.]+$|(?:ts|js)config.*\.json$|.*\.(?:test|spec)\.[^.]+$|.*\.(?:map|ts|tsx|jsx)$)/i.test(name);
}

function pack({ directory, assets, metadata }, out) {
  const staging = mkdtempSync(join(tmpdir(), 'aspl-plugin-'));
  const files = new Set(assets);
  function collect(folder = '') {
    for (const entry of readdirSync(join(directory, folder), { withFileTypes: true })) {
      if (isDevFile(entry.name)) continue;
      const file = join(folder, entry.name);
      if (entry.isDirectory()) collect(file);
      if (entry.isFile()) files.add(file);
    }
  }

  try {
    collect();
    for (const file of files) {
      if (/[\r\n]/.test(file)) throw new Error(`Invalid archive path: ${file}`);
      const target = join(staging, file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(directory, file), target);
      chmodSync(target, lstatSync(join(directory, file)).mode & 0o111 ? 0o755 : 0o644);
      utimesSync(target, 946684800, 946684800);
    }
    const archive = join(out, zipName(metadata));
    const stagedArchive = join(staging, '.plugin.zip');
    const result = spawnSync('zip', ['-q', '-X', stagedArchive, '-@'], {
      cwd: staging,
      input: [...files].sort().map((file) => `./${file}\n`).join(''),
      encoding: 'utf8',
      env: { ...process.env, TZ: 'UTC' },
    });
    if (result.error || result.status !== 0) {
      throw result.error ?? new Error(`zip failed for ${metadata.id}: ${(result.stderr || result.stdout).trim()}`);
    }
    const bytes = readFileSync(stagedArchive);
    writeFileSync(archive, bytes);
    return createHash('sha256').update(bytes).digest('hex');
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function sameMetadata(entry, metadata) {
  return entry && Object.keys(metadata).every((key) => isDeepStrictEqual(entry[key], metadata[key]));
}

function releaseFields(entry, metadata) {
  if (!sameMetadata(entry, metadata) || !/^[0-9a-f]{64}$/.test(entry.sha256 ?? '')
      || typeof entry.downloadUrl !== 'string') return {};
  try {
    const url = new URL(entry.downloadUrl);
    const parts = url.pathname.split('/');
    if (url.origin === 'https://github.com' && !url.username && !url.password && !url.search && !url.hash
        && parts.length === 7 && parts[1] && parts[2] && parts[3] === 'releases' && parts[4] === 'download'
        && parts[5] && decodeURIComponent(parts[6]) === zipName(metadata)) {
      return { downloadUrl: entry.downloadUrl, sha256: entry.sha256 };
    }
  } catch {
    // Invalid release URLs are discarded when refreshing the metadata.
  }
  return {};
}

function run() {
  const { mode, tag, repo, out } = options(process.argv.slice(2));
  const plugins = loadPlugins();
  const previous = existsSync(registryPath) ? readJson(registryPath) : {};
  const entries = new Map((Array.isArray(previous?.plugins) ? previous.plugins : [])
    .map((entry) => [entry?.id, entry]));
  if (mode === '--write') {
    for (const { directory } of plugins) {
      const fromPlugin = relative(directory, out);
      if (!fromPlugin || (!isAbsolute(fromPlugin) && fromPlugin !== '..' && !fromPlugin.startsWith(`..${sep}`))) {
        throw new Error('--out must be outside plugin directories');
      }
    }
    mkdirSync(out, { recursive: true });
  }

  const updatedAt = typeof previous?.updatedAt === 'string' && Number.isFinite(Date.parse(previous.updatedAt))
    ? previous.updatedAt : null;
  const next = {
    schemaVersion: 1,
    updatedAt,
    plugins: plugins.map((plugin) => {
      const { metadata } = plugin;
      if (mode !== '--write') return { ...metadata, ...releaseFields(entries.get(metadata.id), metadata) };
      return {
        ...metadata,
        downloadUrl: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(zipName(metadata))}`,
        sha256: pack(plugin, out),
      };
    }),
  };
  if (updatedAt && isDeepStrictEqual(previous, next)) {
    console.log(`Registry is up to date (${plugins.length} plugins).`);
    return;
  }
  if (mode === '--check') throw new Error('registry.json is out of date. Run node scripts/build-registry.mjs --write-metadata.');
  next.updatedAt = new Date().toISOString();
  writeFileSync(registryPath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Updated registry.json (${plugins.length} plugins).`);
}

try {
  run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
