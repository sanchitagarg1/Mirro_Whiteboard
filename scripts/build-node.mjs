// Bundles a Node workspace (apps/server or apps/worker) into dist/main.js with esbuild.
// Run from the workspace folder: its package.json "build" script does `node ../../scripts/build-node.mjs`.
//
// Our own TypeScript (including @mirro/* workspace packages) is bundled. Every npm package stays external and is
// loaded from node_modules at runtime, so packages with data files (PGlite's WebAssembly) keep working.
// The build fails if code imports an npm package that no package.json in the chain declares, because a production
// install (`npm ci --omit=dev`, the Docker image) would not have it.

import { cpSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import { repoRoot } from './lib/env-file.mjs';

const workspaceDir = process.cwd();
const readManifest = (dir) => JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
const manifest = readManifest(workspaceDir);

/** Walks dependencies through @mirro/* packages and collects every npm package name they use. */
function collect(dir, external = new Set(), workspaces = new Set()) {
  const pkg = readManifest(dir);
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    if (!name.startsWith('@mirro/')) {
      external.add(name);
    } else if (!workspaces.has(name)) {
      workspaces.add(name);
      collect(realpathSync(path.join(repoRoot, 'node_modules', name)), external, workspaces);
    }
  }
  return { external, workspaces };
}

const { external: declared, workspaces } = collect(workspaceDir);
const undeclared = new Set();

/** `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`. */
const packageName = (specifier) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

const externalizeNpmPackages = {
  name: 'externalize-npm-packages',
  setup(builder) {
    builder.onResolve({ filter: /^[^./]/ }, (args) => {
      // Windows absolute paths (F:\...) also start with a letter; entry points and absolute paths are ours.
      if (args.kind === 'entry-point' || path.isAbsolute(args.path)) return undefined;
      if (args.path.startsWith('@mirro/')) return undefined; // our workspace packages: bundle them
      const name = packageName(args.path);
      if (!args.path.startsWith('node:') && !builtinModules.includes(name) && !declared.has(name)) {
        undeclared.add(`${name} (imported by ${path.relative(repoRoot, args.importer)})`);
      }
      return { path: args.path, external: true };
    });
  },
};

const outdir = path.join(workspaceDir, 'dist');
rmSync(outdir, { recursive: true, force: true });

const usesDatabase = workspaces.has('@mirro/db');
await build({
  entryPoints: [path.join(workspaceDir, 'src', 'main.ts')],
  outfile: path.join(outdir, 'main.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'linked',
  plugins: [externalizeNpmPackages],
  // packages/db finds its SQL migrations next to its own source file. In the bundle that file is dist/main.js, so
  // the migrations are copied to dist/migrations and this constant points there.
  define: usesDatabase ? { __MIRRO_MIGRATIONS_DIR__: JSON.stringify('./migrations/') } : {},
  logLevel: 'warning',
});

if (undeclared.size > 0) {
  const list = [...undeclared].map((entry) => `  ${entry}`).join('\n');
  console.error(`[build] ${manifest.name}: imported but not declared in any package.json:\n${list}`);
  process.exit(1);
}

if (usesDatabase) {
  const migrations = path.join(repoRoot, 'packages', 'db', 'drizzle');
  if (!existsSync(migrations)) throw new Error(`missing ${migrations}`);
  cpSync(migrations, path.join(outdir, 'migrations'), { recursive: true });
}

console.log(
  `[build] ${manifest.name} -> ${path.relative(repoRoot, path.join(outdir, 'main.js'))}` +
    ` (${workspaces.size} workspace packages bundled, npm packages external` +
    `${usesDatabase ? ', migrations copied' : ''})`,
);
