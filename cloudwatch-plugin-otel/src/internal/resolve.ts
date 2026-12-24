// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Locates the OpenTelemetry packages the app actually uses, through public entry points only.
//
// Packages may restrict their `exports` to "." (sdk-node >= 0.300 does), so this module never
// resolves `<pkg>/package.json` or `<pkg>/build/...` subpaths: it resolves the package's main entry
// and finds the manifest by walking up from that file with `fs`.
//
// The app's packages are resolved from several bases (see resolutionBases() and resolveSdkNode()),
// because this package is not always installed in the app's node_modules tree.
//
// `__filename` is read only through ownFile(): an ES-module bundle does not define it.
//
// LOAD SAFETY: imported statically by modules the entry points load, so it must not import any
// OpenTelemetry package at load time, nor a Node built-in (see ./builtins): nothing runs until a
// function is called.
import { fs, path, requireFrom, url } from './builtins';
import type { SamplerLike, SpanExporterLike, SpanProcessorLike } from './trace-types';

export interface ResolvedPackage {
  // Absolute path of the package's CommonJS main entry, as require() resolves it.
  entry: string;
  // Package root (the directory holding its package.json); dirname(entry) if no manifest was found.
  dir: string;
  // `version` from the manifest, or 'unknown' when it cannot be read.
  version: string;
  manifest?: Record<string, any>;
}

const SDK_NODE = '@opentelemetry/sdk-node';
const AUTO_INSTRUMENTATIONS = '@opentelemetry/auto-instrumentations-node';
const ADOT = '@aws/aws-distro-opentelemetry-node-autoinstrumentation';
const OWN_PACKAGE = '@aws/cloudwatch-plugin-otel';
// Packages whose preloaded register starts a NodeSDK in zero-code mode.
const SDK_STARTERS = [AUTO_INSTRUMENTATIONS, ADOT];

// This module's own file, or undefined where the runtime defines no `__filename` (an ES-module
// bundle, where only the bundled literal requires can find anything).
function ownFile(): string | undefined {
  return typeof __filename === 'string' ? __filename : undefined;
}

// Walks up from `file`'s directory and returns the first non-undefined `pick` of a readable
// package.json (with the directory holding it). Never throws.
export function walkManifests<T>(
  file: string,
  pick: (manifest: Record<string, any>, dir: string) => T | undefined
): T | undefined {
  try {
    const p = path();
    let dir = p.dirname(file);
    for (;;) {
      let manifest: unknown;
      try {
        manifest = JSON.parse(fs().readFileSync(p.join(dir, 'package.json'), 'utf8'));
      } catch {
        manifest = undefined; // missing or unreadable: keep walking
      }
      const picked = manifest && typeof manifest === 'object' ? pick(manifest as Record<string, any>, dir) : undefined;
      if (picked !== undefined) {
        return picked;
      }
      const parent = p.dirname(dir);
      if (parent === dir) {
        return undefined;
      }
      dir = parent;
    }
  } catch {
    return undefined;
  }
}

// The nearest package.json above `file` whose `name` is `name`. Never throws.
export function findManifest(file: string, name: string): { dir: string; manifest: Record<string, any> } | undefined {
  return walkManifests(file, (manifest, dir) => (manifest.name === name ? { dir, manifest } : undefined));
}

// Resolves `name`'s main entry from `from` (a file, or a directory ending in a path separator) and
// reads its manifest. Throws what resolution throws (MODULE_NOT_FOUND when the package is absent).
export function resolvePackage(name: string, from: string): ResolvedPackage {
  const entry = requireFrom(from).resolve(name);
  const found = findManifest(entry, name);
  const version = found && typeof found.manifest.version === 'string' ? found.manifest.version : 'unknown';
  return { entry, dir: found ? found.dir : path().dirname(entry), version, manifest: found?.manifest };
}

// On AWS Lambda the main script is the runtime's bootstrap; the app's entry is the handler module,
// `<LAMBDA_TASK_ROOT>/<dir>/<module>.{js,mjs,cjs}` from `_HANDLER` (`<dir>/<module>.<export>`), tried
// in the runtime's order. Undefined outside Lambda or when no such file exists.
export function lambdaHandlerFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = env.LAMBDA_TASK_ROOT;
  const handler = env._HANDLER;
  if (!root || !handler) {
    return undefined;
  }
  try {
    const p = path();
    const base = p.basename(handler);
    const moduleName = base.split('.')[0];
    const stem = p.resolve(root, handler.slice(0, handler.length - base.length), moduleName);
    return ['.js', '.mjs', '.cjs'].map(ext => stem + ext).find(file => fs().existsSync(file));
  } catch {
    return undefined;
  }
}

// The main script's real path (symlinks followed, as Node's loader does), or undefined when there is
// none (node -e, the REPL). On AWS Lambda, the handler module (see lambdaHandlerFile()).
export function mainScript(
  argv1: string | undefined = process.argv[1],
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const entry = lambdaHandlerFile(env) ?? argv1;
  if (!entry) {
    return undefined;
  }
  try {
    const file = path().resolve(entry);
    try {
      return fs().realpathSync(file);
    } catch {
      return file; // e.g. `node app` for app.js: only the directory is used
    }
  } catch {
    return undefined;
  }
}

// Where the app's OpenTelemetry packages are resolved from for withSpanMetrics and the trace SDK,
// most app-specific first: the main script's directory, the working directory, then this package's
// own location. They differ when this package sits outside the app's node_modules tree (a Lambda
// layer on NODE_PATH, a pnpm workspace with hoist=false, Yarn PnP); in a plain npm install they all
// find the same copies.
export function resolutionBases(): string[] {
  return distinct([mainDirBase(), cwdBase(), ownFile()]);
}

// A directory as a resolution base (with a trailing separator), or undefined if it cannot be read.
function dirBase(dir: () => string | undefined): string | undefined {
  try {
    const value = dir();
    return value ? (value.endsWith(path().sep) ? value : value + path().sep) : undefined;
  } catch {
    return undefined; // e.g. the working directory was removed
  }
}

const mainDirBase = (): string | undefined =>
  dirBase(() => {
    const main = mainScript();
    return main === undefined ? undefined : path().dirname(main);
  });
const cwdBase = (): string | undefined => dirBase(() => process.cwd());

function distinct(bases: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const base of bases) {
    if (base !== undefined && !out.includes(base)) {
      out.push(base);
    }
  }
  return out;
}

// NODE_OPTIONS split into arguments the way Node splits it: on spaces, where a double-quoted run
// (quotes removed) is part of one argument and, inside it, a backslash escapes the next character.
// Single quotes are literal.
export function splitNodeOptions(value: string): string[] {
  const args: string[] = [];
  let quoted = false;
  let startNew = true;
  for (let i = 0; i < value.length; i++) {
    let c = value[i];
    if (c === '\\' && quoted) {
      if (i + 1 === value.length) {
        break; // Node rejects this NODE_OPTIONS ("invalid escape")
      }
      c = value[++i];
    } else if (c === ' ' && !quoted) {
      startNew = true;
      continue;
    } else if (c === '"') {
      quoted = !quoted;
      continue;
    }
    if (startNew) {
      args.push(c);
      startNew = false;
    } else {
      args[args.length - 1] += c;
    }
  }
  return args;
}

export interface PreloadView {
  execArgv: string[];
  nodeOptions: string | undefined;
}

const currentPreloadView = (): PreloadView => ({ execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS });

// The values of the given preload flags (`--flag value` or `--flag=value`), from the command line
// and NODE_OPTIONS (which Node applies first).
export function preloadValues(flags: string[], view: PreloadView = currentPreloadView()): string[] {
  const args = [...splitNodeOptions(view.nodeOptions ?? ''), ...view.execArgv];
  const values: string[] = [];
  args.forEach((arg, i) => {
    for (const flag of flags) {
      if (arg === flag && i + 1 < args.length) {
        values.push(args[i + 1]);
      } else if (arg.startsWith(flag + '=')) {
        values.push(arg.slice(flag.length + 1));
      }
    }
  });
  return values;
}

// Whether a --require/--import value names a local file (relative, absolute or file: URL) outside
// node_modules: typically the app's own SDK bootstrap.
export function isLocalBootstrap(value: string): boolean {
  const local = /^\.\.?[\\/]/.test(value) || value.startsWith('file:') || path().isAbsolute(value);
  return local && !/[\\/]node_modules[\\/]/.test(value);
}

// The sdk-node found through the first resolvable starter entry from `from`, else the sdk-node
// `from` itself resolves. Undefined when neither is found.
function sdkNodeFrom(from: string, starterEntries: string[]): ResolvedPackage | undefined {
  for (const entry of starterEntries) {
    try {
      return resolvePackage(SDK_NODE, requireFrom(from).resolve(entry));
    } catch {
      // this starter is not reachable from here
    }
  }
  try {
    return resolvePackage(SDK_NODE, from);
  } catch {
    return undefined;
  }
}

// The sdk-node that a preloaded file will load. Each --require/--import value is resolved as Node
// resolves a preload specifier: relative to the working directory, through its node_modules, then
// NODE_PATH.
//   - A preloaded SDK starter (auto-instrumentations-node's or the ADOT register): the sdk-node next
//     to it. If both are named, the first one listed wins.
//   - Otherwise, a preloaded local bootstrap file outside node_modules (the app's own file that
//     starts NodeSDK): the sdk-node that auto-instrumentations-node resolves from it, else the one it
//     resolves itself.
// Undefined when neither is found.
function preloadedSdkNode(view: PreloadView): ResolvedPackage | undefined {
  let req: NodeRequire;
  try {
    req = requireFrom(path().join(process.cwd(), '[preload]'));
  } catch {
    return undefined;
  }
  const bootstraps: string[] = [];
  for (const value of preloadValues(['--require', '-r', '--import'], view)) {
    try {
      const file = req.resolve(value.startsWith('file:') ? url().fileURLToPath(value) : value);
      // The package that owns the file: the nearest manifest with a name.
      const owner = walkManifests(file, manifest => (typeof manifest.name === 'string' ? manifest.name : undefined));
      if (owner !== undefined && SDK_STARTERS.includes(owner)) {
        return resolvePackage(SDK_NODE, file);
      }
      if (owner !== OWN_PACKAGE && isLocalBootstrap(value) && isLocalBootstrap(file)) {
        bootstraps.push(file);
      }
    } catch {
      // not resolvable from here, or not a starter
    }
  }
  for (const file of bootstraps) {
    const found = sdkNodeFrom(file, [AUTO_INSTRUMENTATIONS]);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function notFound(name: string): Error {
  const err: NodeJS.ErrnoException = new Error(`Cannot find module '${name}'`);
  err.code = 'MODULE_NOT_FOUND';
  return err;
}

// The @opentelemetry/sdk-node the zero-code register should patch: the copy that will start. In order:
//   1. the copy a preloaded SDK starter, else a preloaded local bootstrap, loads (see
//      preloadedSdkNode());
//   2. as in 0.1.1, from this package's own location: the copy auto-instrumentations-node uses
//      (possibly a nested one), else the one the ADOT register uses, else the top-level one;
//   3. the same from the working directory, then from the main script's directory (this package
//      installed outside the app's tree, e.g. a Lambda layer).
// Throws MODULE_NOT_FOUND when none is found.
export function resolveSdkNode(view: PreloadView = currentPreloadView()): ResolvedPackage {
  const preloaded = preloadedSdkNode(view);
  if (preloaded !== undefined) {
    return preloaded;
  }
  for (const base of distinct([ownFile(), cwdBase(), mainDirBase()])) {
    // ADOT exports only its subpaths, so its register is the entry to resolve.
    const found = sdkNodeFrom(base, [AUTO_INSTRUMENTATIONS, `${ADOT}/register`]);
    if (found !== undefined) {
      return found;
    }
  }
  throw notFound(SDK_NODE);
}

// The @opentelemetry/sdk-node the app itself imports (for withSpanMetrics), from the first
// resolution base that finds one. Throws MODULE_NOT_FOUND when none does.
export function resolveAppSdkNode(): ResolvedPackage {
  return firstFromBases(base => resolvePackage(SDK_NODE, base));
}

function firstFromBases(find: (base: string) => ResolvedPackage): ResolvedPackage {
  for (const base of resolutionBases()) {
    try {
      return find(base);
    } catch {
      // not from this base
    }
  }
  throw notFound(SDK_NODE);
}

// Picks the target of an `exports` entry for an ESM import, honoring the conditions Node applies
// to `import` (object key order decides, as in Node). Returns undefined if no condition matches.
function exportTarget(spec: unknown, conditions: string[]): string | undefined {
  if (typeof spec === 'string') {
    return spec;
  }
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    for (const [key, value] of Object.entries(spec)) {
      if (conditions.includes(key)) {
        const target = exportTarget(value, conditions);
        if (target !== undefined) {
          return target;
        }
      }
    }
  }
  return undefined;
}

// Absolute path of the module an ESM `import` of this package loads, when that is a DIFFERENT file
// from its CommonJS entry (sdk-node >= 0.300 ships separate dist/index.mjs and dist/index.cjs, which
// are separate module instances with separate NodeSDK classes). Undefined when the package has no
// separate ESM entry (older versions: `import` returns the CommonJS instance) or it cannot be read.
export function esmEntryOf(pkg: ResolvedPackage): string | undefined {
  try {
    const exportsField = pkg.manifest?.exports;
    if (exportsField === undefined) {
      return undefined;
    }
    const root =
      typeof exportsField === 'object' && !Array.isArray(exportsField) && '.' in exportsField
        ? exportsField['.']
        : exportsField;
    const conditions = ['node', 'import', 'default'];
    if ((process as any).features?.require_module) {
      conditions.push('module-sync');
    }
    const target = exportTarget(root, conditions);
    if (target === undefined) {
      return undefined;
    }
    const file = path().resolve(pkg.dir, target);
    return file === pkg.entry ? undefined : file;
  } catch {
    return undefined;
  }
}

// The trace SDK classes this package needs at runtime (env samplers, a BatchSpanProcessor for
// withSpanMetrics), taken from the app's own trace SDK so the plugin never brings a copy:
// @opentelemetry/sdk-trace-base 2.x where sdk-node depends on it (<= 0.22x), else
// @opentelemetry/sdk-trace (sdk-node >= 0.300, sdk-trace 3.x). Same sampler classes in both.
export interface TraceSdk {
  // The package the classes came from.
  name: string;
  AlwaysOnSampler: new () => SamplerLike;
  AlwaysOffSampler: new () => SamplerLike;
  ParentBasedSampler: new (config: { root: SamplerLike }) => SamplerLike;
  TraceIdRatioBasedSampler: new (ratio?: number) => SamplerLike;
  // A BatchSpanProcessor for `exporter`, configured from OTEL_BSP_* like NodeSDK's own.
  batchSpanProcessor: (exporter: SpanExporterLike) => SpanProcessorLike;
}

const TRACE_SDK = '@opentelemetry/sdk-trace';
const TRACE_SDK_BASE = '@opentelemetry/sdk-trace-base';

// BatchSpanProcessor options from OTEL_BSP_*, as NodeSDK builds them: a value that is unset, blank,
// non-numeric, zero or negative is invalid and the spec default applies (a batch size of 0 would
// never drain the queue). The defaults are passed explicitly so sdk-trace-base, which would read
// OTEL_BSP_* itself without that guard, gets the same values.
export function bspOptionsFromEnv(): Record<string, number> {
  const fields: Array<[string, string, number]> = [
    ['maxExportBatchSize', 'OTEL_BSP_MAX_EXPORT_BATCH_SIZE', 512],
    ['maxQueueSize', 'OTEL_BSP_MAX_QUEUE_SIZE', 2048],
    ['scheduledDelayMillis', 'OTEL_BSP_SCHEDULE_DELAY', 5000],
    ['exportTimeoutMillis', 'OTEL_BSP_EXPORT_TIMEOUT', 30000],
  ];
  const options: Record<string, number> = {};
  for (const [field, name, fallback] of fields) {
    const raw = process.env[name];
    const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
    options[field] = value > 0 ? value : fallback;
  }
  return options;
}

let traceSdk: TraceSdk | undefined;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fromModule(name: string, mod: any): TraceSdk | undefined {
  if (!mod || typeof mod.AlwaysOnSampler !== 'function' || typeof mod.BatchSpanProcessor !== 'function') {
    return undefined;
  }
  const BatchSpanProcessor = mod.BatchSpanProcessor;
  return {
    name,
    AlwaysOnSampler: mod.AlwaysOnSampler,
    AlwaysOffSampler: mod.AlwaysOffSampler,
    ParentBasedSampler: mod.ParentBasedSampler,
    TraceIdRatioBasedSampler: mod.TraceIdRatioBasedSampler,
    // sdk-trace-base keeps the (exporter, config) signature; sdk-trace takes one options object.
    batchSpanProcessor:
      name === TRACE_SDK_BASE
        ? exporter => new BatchSpanProcessor(exporter, bspOptionsFromEnv())
        : exporter => new BatchSpanProcessor({ ...bspOptionsFromEnv(), exporter }),
  };
}

function loadFrom(name: string, from: string): TraceSdk | undefined {
  try {
    return fromModule(name, requireFrom(from)(name));
  } catch {
    return undefined;
  }
}

// This package's own resolution, with literal specifiers so a bundler (esbuild, webpack) sees and
// bundles whichever trace SDK is installed. Each is optional: a missing one is a runtime miss.
function loadOwn(): TraceSdk | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const found = fromModule(TRACE_SDK, require('@opentelemetry/sdk-trace'));
    if (found) {
      return found;
    }
  } catch {
    // not installed
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return fromModule(TRACE_SDK_BASE, require('@opentelemetry/sdk-trace-base'));
  } catch {
    return undefined;
  }
}

// Loads (once) the trace SDK the app's sdk-node uses (`sdkNode`, default: the app's own, see
// resolveAppSdkNode()), so the classes always match the SDK they are handed to. Without a
// resolvable sdk-node (withSpanMetrics with a bare trace SDK, or a bundle), the first trace SDK
// found from the resolution bases, else this package's own (bundler-visible) requires. Throws when
// none can be loaded; callers turn that into a warning.
export function loadTraceSdk(sdkNode?: ResolvedPackage): TraceSdk {
  if (traceSdk !== undefined) {
    return traceSdk;
  }
  let pkg = sdkNode;
  if (pkg === undefined) {
    try {
      pkg = resolveAppSdkNode();
    } catch {
      pkg = undefined;
    }
  }
  let found: TraceSdk | undefined;
  try {
    if (pkg !== undefined) {
      const deps = pkg.manifest?.dependencies ?? {};
      const order = deps[TRACE_SDK_BASE] ? [TRACE_SDK_BASE, TRACE_SDK] : [TRACE_SDK, TRACE_SDK_BASE];
      for (const name of order) {
        found = found ?? loadFrom(name, pkg.entry);
      }
    } else {
      for (const base of resolutionBases()) {
        for (const name of [TRACE_SDK, TRACE_SDK_BASE]) {
          found = found ?? loadFrom(name, base);
        }
      }
    }
  } catch {
    // a lookup that cannot run here (e.g. in a bundle): the literal requires below still can
  }
  found = found ?? loadOwn();
  if (found === undefined) {
    throw new Error(`no OpenTelemetry trace SDK found (${TRACE_SDK} or ${TRACE_SDK_BASE})`);
  }
  traceSdk = found;
  return found;
}

// Test-only: forget the loaded trace SDK.
export function resetTraceSdkForTest(): void {
  traceSdk = undefined;
}
