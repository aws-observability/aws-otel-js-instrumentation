// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as assert from 'assert';
import * as fs from 'fs';
import Module = require('module');
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import {
  bspOptionsFromEnv,
  esmEntryOf,
  findManifest,
  lambdaHandlerFile,
  loadTraceSdk,
  mainScript,
  resetTraceSdkForTest,
  resolutionBases,
  resolveAppSdkNode,
  resolvePackage,
  resolveSdkNode,
} from '../src/internal/resolve';
import { expectedTraceSdk } from './test-utils';

// A throwaway project with an exports-restricted package (like sdk-node >= 0.300: only "." is
// exported, so `<pkg>/package.json` cannot be required or resolved).
function makeProject(): { root: string; pkgDir: string; from: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-plugin-resolve-'));
  const pkgDir = path.join(root, 'node_modules', '@fake', 'sdk');
  fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@fake/sdk',
      version: '0.300.1',
      main: './dist/index.cjs',
      exports: {
        '.': {
          require: { types: './dist/index.d.cts', default: './dist/index.cjs' },
          default: { types: './dist/index.d.mts', default: './dist/index.mjs' },
        },
      },
    })
  );
  // A nested manifest without the package name must be skipped by the walk.
  fs.writeFileSync(path.join(pkgDir, 'dist', 'package.json'), JSON.stringify({ type: 'commonjs' }));
  fs.writeFileSync(path.join(pkgDir, 'dist', 'index.cjs'), 'module.exports = { which: "cjs" };');
  fs.writeFileSync(path.join(pkgDir, 'dist', 'index.mjs'), 'export const which = "esm";');
  const from = path.join(root, 'app.js');
  fs.writeFileSync(from, '');
  return { root, pkgDir, from };
}

describe('resolve', () => {
  let project: { root: string; pkgDir: string; from: string };
  before(() => (project = makeProject()));
  after(() => fs.rmSync(project.root, { recursive: true, force: true }));

  it('cannot use the package.json subpath of an exports-restricted package (the original bug)', () => {
    assert.throws(() => require.resolve('@fake/sdk/package.json', { paths: [project.from] }));
  });

  it('resolves the main entry and reads the version by walking up to the named manifest', () => {
    const pkg = resolvePackage('@fake/sdk', project.from);
    assert.strictEqual(pkg.entry, fs.realpathSync(path.join(project.pkgDir, 'dist', 'index.cjs')));
    assert.strictEqual(pkg.version, '0.300.1');
    assert.strictEqual(pkg.dir, path.dirname(path.dirname(pkg.entry)));
  });

  it("reports version 'unknown' (never throws) when the manifest cannot be read", () => {
    const orphan = path.join(project.root, 'orphan', 'index.js');
    fs.mkdirSync(path.dirname(orphan), { recursive: true });
    fs.writeFileSync(orphan, '');
    assert.strictEqual(findManifest(orphan, '@fake/none'), undefined);

    const versionless = path.join(project.root, 'node_modules', 'versionless');
    fs.mkdirSync(versionless, { recursive: true });
    fs.writeFileSync(path.join(versionless, 'package.json'), JSON.stringify({ name: 'versionless' }));
    fs.writeFileSync(path.join(versionless, 'index.js'), '');
    assert.strictEqual(resolvePackage('versionless', project.from).version, 'unknown');
  });

  it('throws MODULE_NOT_FOUND for an absent package (the caller reports "not found")', () => {
    assert.throws(
      () => resolvePackage('@fake/absent', project.from),
      (e: NodeJS.ErrnoException) => e.code === 'MODULE_NOT_FOUND'
    );
  });

  describe('esmEntryOf', () => {
    const base = { entry: '/p/dist/index.cjs', dir: '/p', version: '1' };

    it('finds the separate ESM entry an import would load', () => {
      const pkg = resolvePackage('@fake/sdk', project.from);
      assert.strictEqual(esmEntryOf(pkg), path.join(pkg.dir, 'dist', 'index.mjs'));
    });

    it('is undefined when import loads the CommonJS entry itself (older packages)', () => {
      assert.strictEqual(esmEntryOf({ ...base, manifest: { main: 'dist/index.cjs' } }), undefined);
      assert.strictEqual(esmEntryOf({ ...base, manifest: { exports: './dist/index.cjs' } }), undefined);
      assert.strictEqual(esmEntryOf({ ...base, manifest: undefined }), undefined);
    });

    it('honors condition order and nesting; ignores require-only targets', () => {
      assert.strictEqual(
        esmEntryOf({ ...base, manifest: { exports: { '.': { import: './a.mjs', require: './dist/index.cjs' } } } }),
        path.resolve('/p', 'a.mjs')
      );
      assert.strictEqual(
        esmEntryOf({ ...base, manifest: { exports: { node: { import: './n.mjs' }, default: './d.mjs' } } }),
        path.resolve('/p', 'n.mjs')
      );
      assert.strictEqual(esmEntryOf({ ...base, manifest: { exports: { '.': { require: './x.cjs' } } } }), undefined);
    });
  });

  describe('loadTraceSdk', () => {
    afterEach(() => resetTraceSdkForTest());

    it("loads the trace SDK of the app's sdk-node and builds working samplers", () => {
      const sdk = loadTraceSdk();
      assert.strictEqual(new sdk.AlwaysOnSampler().toString(), 'AlwaysOnSampler');
      assert.strictEqual(new sdk.TraceIdRatioBasedSampler(0.5).toString(), 'TraceIdRatioBased{0.5}');
      assert.strictEqual(loadTraceSdk(), sdk, 'loaded once');
    });

    // An ES-module bundle (esbuild --format=esm, Vite SSR noExternal) defines no __filename, and its
    // lookups may throw: the bundled literal requires must still be tried.
    it('works where __filename is not defined (an ES-module bundle)', () => {
      const file = path.join(__dirname, '..', 'src', 'internal', 'resolve.ts');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const ts = require('typescript');
      const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
      }).outputText;
      assert.strictEqual(typeof (globalThis as any).__filename, 'undefined');
      const mod = { exports: {} as any };
      vm.runInThisContext(`(function (exports, require, module) {${js}\n})`, { filename: file + '.bundled.js' })(
        mod.exports,
        Module.createRequire(file),
        mod
      );
      assert.doesNotThrow(() => mod.exports.resolutionBases());
      assert.ok(!mod.exports.resolutionBases().includes(undefined));
      assert.strictEqual(mod.exports.loadTraceSdk().name, expectedTraceSdk().name);
    });

    it('tries the bundled literal requires when the lookup from sdk-node throws', () => {
      const throwing = Object.defineProperty({ ...resolveAppSdkNode() }, 'manifest', {
        get() {
          throw new ReferenceError('__filename is not defined');
        },
      });
      assert.ok(['@opentelemetry/sdk-trace', '@opentelemetry/sdk-trace-base'].includes(loadTraceSdk(throwing).name));
    });

    // sdk-trace (>= 2.10) takes one options object; sdk-trace-base keeps (exporter, config). Both
    // must yield a processor that exports through the user's exporter, configured from OTEL_BSP_*.
    for (const flavor of ['@opentelemetry/sdk-trace-base', '@opentelemetry/sdk-trace']) {
      describe(`with ${flavor}`, () => {
        let sdkNode: ReturnType<typeof resolveSdkNode>;
        let resolved: string;
        before(function () {
          sdkNode = resolveSdkNode();
          try {
            resolved = require.resolve(flavor, { paths: [sdkNode.entry] });
          } catch {
            this.skip(); // e.g. @opentelemetry/sdk-trace first shipped with 2.9 (not on the 0.203 stack)
          }
        });
        const load = () => loadTraceSdk({ ...sdkNode, manifest: { dependencies: { [flavor]: '*' } } });

        it('loads that package and builds a BatchSpanProcessor that exports through the exporter', async () => {
          const traceSdk = load();
          assert.strictEqual(traceSdk.name, flavor);
          /* eslint-disable @typescript-eslint/no-var-requires */
          const { InMemorySpanExporter, BasicTracerProvider } = require('@opentelemetry/sdk-trace-base');
          const exporter = new InMemorySpanExporter();
          const processor = traceSdk.batchSpanProcessor(exporter);
          assert.strictEqual(processor.constructor, require(resolved).BatchSpanProcessor);
          /* eslint-enable @typescript-eslint/no-var-requires */
          const provider = new BasicTracerProvider({ spanProcessors: [processor] });
          provider.getTracer('t').startSpan('s').end();
          await provider.forceFlush();
          assert.strictEqual(exporter.getFinishedSpans().length, 1);
          await provider.shutdown();
        });

        it('honors a valid OTEL_BSP_* value and replaces 0 with the default (as NodeSDK does)', () => {
          const saved = { ...process.env };
          process.env.OTEL_BSP_SCHEDULE_DELAY = '123';
          process.env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE = '0';
          try {
            const processor: any = load().batchSpanProcessor({ export: () => {}, shutdown: async () => {} });
            assert.strictEqual(processor._scheduledDelayMillis, 123);
            assert.strictEqual(processor._maxExportBatchSize, 512, 'a batch size of 0 would never drain');
            processor.shutdown();
          } finally {
            for (const name of ['OTEL_BSP_SCHEDULE_DELAY', 'OTEL_BSP_MAX_EXPORT_BATCH_SIZE']) {
              if (saved[name] === undefined) delete process.env[name];
              else process.env[name] = saved[name];
            }
          }
        });
      });
    }

    it('falls back to its own (bundler-visible) resolution when sdk-node is not reachable', () => {
      const orphan = { entry: path.join(project.root, 'app.js'), dir: project.root, version: 'x', manifest: {} };
      const traceSdk = loadTraceSdk(orphan);
      assert.ok(['@opentelemetry/sdk-trace', '@opentelemetry/sdk-trace-base'].includes(traceSdk.name));
      assert.strictEqual(new traceSdk.AlwaysOnSampler().toString(), 'AlwaysOnSampler');
    });
  });

  describe('bspOptionsFromEnv', () => {
    const NAMES = [
      'OTEL_BSP_MAX_EXPORT_BATCH_SIZE',
      'OTEL_BSP_MAX_QUEUE_SIZE',
      'OTEL_BSP_SCHEDULE_DELAY',
      'OTEL_BSP_EXPORT_TIMEOUT',
    ];
    let saved: Record<string, string | undefined>;
    beforeEach(() => (saved = Object.fromEntries(NAMES.map(n => [n, process.env[n]]))));
    afterEach(() => {
      for (const n of NAMES) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
    });

    it('uses positive values and the spec defaults for unset, blank, non-numeric, zero or negative ones', () => {
      process.env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE = '0';
      process.env.OTEL_BSP_MAX_QUEUE_SIZE = '-5';
      process.env.OTEL_BSP_SCHEDULE_DELAY = ' ';
      process.env.OTEL_BSP_EXPORT_TIMEOUT = 'abc';
      assert.deepStrictEqual(bspOptionsFromEnv(), {
        maxExportBatchSize: 512,
        maxQueueSize: 2048,
        scheduledDelayMillis: 5000,
        exportTimeoutMillis: 30000,
      });
      process.env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE = '10';
      process.env.OTEL_BSP_MAX_QUEUE_SIZE = '20';
      process.env.OTEL_BSP_SCHEDULE_DELAY = '30';
      process.env.OTEL_BSP_EXPORT_TIMEOUT = '40';
      assert.deepStrictEqual(bspOptionsFromEnv(), {
        maxExportBatchSize: 10,
        maxQueueSize: 20,
        scheduledDelayMillis: 30,
        exportTimeoutMillis: 40,
      });
    });
  });

  // The app's packages may live outside this package's node_modules tree: a Lambda layer on
  // NODE_PATH, a pnpm workspace with hoist=false, a global install. They are found from the main
  // script's directory and the working directory first.
  describe('resolution bases', () => {
    let app: string;
    let savedArgv1: string | undefined;
    let savedCwd: string;
    const fakeTraceSdk = `
      class AlwaysOnSampler { shouldSample() { return { decision: 1 }; } toString() { return 'AlwaysOnSampler'; } }
      class BatchSpanProcessor { constructor(options) { this.options = options; } }
      module.exports = { AlwaysOnSampler, AlwaysOffSampler: AlwaysOnSampler, ParentBasedSampler: class {},
        TraceIdRatioBasedSampler: class {}, BatchSpanProcessor, app: true };`;

    function writePackage(dir: string, manifest: object, index: string): void {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
      fs.writeFileSync(path.join(dir, 'index.js'), index);
    }

    before(() => {
      // An app tree unrelated to this package's: its own sdk-node 0.300.9 and trace SDK.
      app = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-plugin-app-')));
      const scope = path.join(app, 'node_modules', '@opentelemetry');
      writePackage(
        path.join(scope, 'sdk-node'),
        { name: '@opentelemetry/sdk-node', version: '0.300.9', dependencies: { '@opentelemetry/sdk-trace': '*' } },
        'module.exports = {};'
      );
      writePackage(path.join(scope, 'sdk-trace'), { name: '@opentelemetry/sdk-trace', version: '3.9.9' }, fakeTraceSdk);
      fs.mkdirSync(path.join(app, 'src'));
      fs.writeFileSync(path.join(app, 'src', 'main.js'), '');
    });
    after(() => fs.rmSync(app, { recursive: true, force: true }));

    beforeEach(() => {
      savedArgv1 = process.argv[1];
      savedCwd = process.cwd();
      resetTraceSdkForTest();
    });
    afterEach(() => {
      process.argv[1] = savedArgv1 as string;
      process.chdir(savedCwd);
      resetTraceSdkForTest();
    });

    it("are the main script's directory, the working directory, then this package (deduplicated)", () => {
      process.argv[1] = path.join(app, 'src', 'main.js');
      process.chdir(app);
      const bases = resolutionBases();
      assert.deepStrictEqual(bases.slice(0, 2), [path.join(app, 'src') + path.sep, app + path.sep]);
      assert.strictEqual(bases.length, 3);
      assert.strictEqual(path.basename(bases[2]).replace(/\.ts$/, '.js'), 'resolve.js');
      process.chdir(path.join(app, 'src'));
      assert.strictEqual(resolutionBases().length, 2, 'the main directory and cwd coincide');
    });

    it('follows a symlinked main script, and tolerates a missing one (node -e)', () => {
      const link = path.join(app, 'main-link.js');
      fs.symlinkSync(path.join(app, 'src', 'main.js'), link);
      assert.strictEqual(mainScript(link), path.join(app, 'src', 'main.js'));
      assert.strictEqual(mainScript(path.join(app, 'src', 'main')), path.join(app, 'src', 'main'));
      assert.strictEqual(mainScript(''), undefined, 'no main script');
    });

    it("finds the app's sdk-node and its trace SDK from the main script's directory", () => {
      process.argv[1] = path.join(app, 'src', 'main.js');
      assert.strictEqual(resolveAppSdkNode().version, '0.300.9');
      const traceSdk = loadTraceSdk();
      assert.strictEqual(traceSdk.name, '@opentelemetry/sdk-trace');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const appTraceSdk = require(path.join(app, 'node_modules', '@opentelemetry', 'sdk-trace'));
      assert.strictEqual(traceSdk.AlwaysOnSampler, appTraceSdk.AlwaysOnSampler, "the app's copy, not this package's");
      const processor = traceSdk.batchSpanProcessor({ export: () => {}, shutdown: async () => {} });
      assert.ok(processor instanceof appTraceSdk.BatchSpanProcessor);
    });

    it('finds them from the working directory (e.g. a Lambda task root) when the main script is elsewhere', () => {
      process.argv[1] = path.join(os.tmpdir(), 'runtime', 'index.mjs');
      process.chdir(app);
      assert.strictEqual(resolveAppSdkNode().version, '0.300.9');
      assert.strictEqual((loadTraceSdk() as any).AlwaysOnSampler.name, 'AlwaysOnSampler');
      assert.strictEqual(loadTraceSdk().name, '@opentelemetry/sdk-trace');
    });

    it("falls back to this package's own resolution when neither base has one", () => {
      process.argv[1] = path.join(os.tmpdir(), 'runtime', 'index.mjs');
      process.chdir(os.tmpdir());
      assert.notStrictEqual(resolveAppSdkNode().version, '0.300.9');
    });
  });

  // On AWS Lambda the main script is the runtime's bootstrap; the handler module stands for it.
  describe('Lambda handler as the main script', () => {
    let root: string;
    before(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-plugin-task-')));
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src', 'app.mjs'), '');
      fs.writeFileSync(path.join(root, 'index.js'), '');
    });
    after(() => fs.rmSync(root, { recursive: true, force: true }));

    it('is <LAMBDA_TASK_ROOT>/<dir>/<module> from _HANDLER, with the first existing extension', () => {
      const runtime = path.join(os.tmpdir(), 'runtime', 'index.mjs');
      const env = (handler: string) => ({ LAMBDA_TASK_ROOT: root, _HANDLER: handler });
      assert.strictEqual(lambdaHandlerFile(env('src/app.handler')), path.join(root, 'src', 'app.mjs'));
      assert.strictEqual(lambdaHandlerFile(env('index.handlers.main')), path.join(root, 'index.js'));
      assert.strictEqual(lambdaHandlerFile(env('missing.handler')), undefined);
      assert.strictEqual(lambdaHandlerFile({ _HANDLER: 'index.handler' }), undefined, 'not on Lambda');
      assert.strictEqual(mainScript(runtime, env('index.handler')), path.join(root, 'index.js'));
      assert.strictEqual(mainScript(runtime, env('missing.handler')), runtime, 'no handler file: argv[1]');
    });
  });

  // The zero-code register patches the sdk-node that will start: the copy a preloaded
  // auto-instrumentations-node (or ADOT) register loads, else 0.1.1's order (this package's own
  // location), then the working directory and the main script's directory.
  describe('zero-code sdk-node selection', () => {
    let root: string;
    let savedArgv1: string | undefined;
    let savedCwd: string;
    let savedNodePath: string | undefined;
    const AUTO_REGISTER = '@opentelemetry/auto-instrumentations-node/register';

    function writePackage(dir: string, manifest: object, files: Record<string, string> = {}): void {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = {};');
      for (const [name, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), body);
      }
    }
    // A tree with sdk-node `version`, and auto-instrumentations-node when `withAuto`.
    function tree(name: string, version: string, withAuto: boolean): string {
      const dir = path.join(root, name);
      const scope = path.join(dir, 'node_modules', '@opentelemetry');
      writePackage(path.join(scope, 'sdk-node'), { name: '@opentelemetry/sdk-node', version });
      if (withAuto) {
        writePackage(
          path.join(scope, 'auto-instrumentations-node'),
          { name: '@opentelemetry/auto-instrumentations-node', version: '0.0.1' },
          {
            'register.js': '',
            'build/src/register.js': '',
            'node_modules/nested/package.json': '{"name":"nested"}',
            'node_modules/nested/index.js': '',
          }
        );
      }
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'main.js'), '');
      return dir;
    }
    const view = (...execArgv: string[]) => ({ execArgv, nodeOptions: undefined });

    before(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-plugin-zerocode-')));
      tree('agent', '0.221.7', true);
      tree('app', '0.219.7', false);
      tree('app2', '0.221.8', true);
      tree('layer', '0.219.9', true);
      tree('task', '0.302.9', true);
    });
    after(() => fs.rmSync(root, { recursive: true, force: true }));
    beforeEach(() => {
      savedArgv1 = process.argv[1];
      savedCwd = process.cwd();
      savedNodePath = process.env.NODE_PATH;
    });
    afterEach(() => {
      process.argv[1] = savedArgv1 as string;
      process.chdir(savedCwd);
      if (savedNodePath === undefined) delete process.env.NODE_PATH;
      else process.env.NODE_PATH = savedNodePath;
      (Module as any)._initPaths();
    });

    it("injected agent (absolute --require), app with its own sdk-node: the agent's copy", () => {
      const agentRegister = path.join(
        root,
        'agent',
        'node_modules',
        '@opentelemetry',
        'auto-instrumentations-node',
        'build',
        'src',
        'register.js'
      );
      for (const app of ['app', 'app2']) {
        process.chdir(path.join(root, app));
        process.argv[1] = path.join(root, app, 'src', 'main.js');
        assert.strictEqual(resolveSdkNode(view('--require', agentRegister)).version, '0.221.7', app);
        assert.strictEqual(
          resolveSdkNode({ execArgv: [], nodeOptions: `--require "${agentRegister}"` }).version,
          '0.221.7'
        );
        assert.strictEqual(resolveSdkNode(view(`--import=file://${agentRegister}`)).version, '0.221.7');
      }
    });

    it("main script's tree has sdk-node but no auto-instrumentations, the working directory has both: cwd's copy", () => {
      process.chdir(path.join(root, 'app2'));
      process.argv[1] = path.join(root, 'app', 'src', 'main.js');
      assert.strictEqual(resolveSdkNode(view('-r', AUTO_REGISTER)).version, '0.221.8');
      assert.strictEqual(resolveSdkNode(view('--import', AUTO_REGISTER)).version, '0.221.8');
    });

    it('Lambda layer with its own sdk-node on NODE_PATH ahead of the task: the copy Node preloads from the task', () => {
      process.env.NODE_PATH = [path.join(root, 'layer', 'node_modules'), path.join(root, 'task')].join(path.delimiter);
      (Module as any)._initPaths();
      process.chdir(path.join(root, 'task'));
      process.argv[1] = path.join(os.tmpdir(), 'runtime', 'index.mjs');
      assert.strictEqual(
        resolveSdkNode({ execArgv: [], nodeOptions: `--require ${AUTO_REGISTER}` }).version,
        '0.302.9'
      );
      // Without auto-instrumentations-node in the task, Node preloads the layer's: so does the lookup.
      process.chdir(path.join(root, 'app'));
      assert.strictEqual(resolveSdkNode(view('--require', AUTO_REGISTER)).version, '0.219.9');
    });

    it("without a preloaded starter: this package's own copy first, as in 0.1.1", () => {
      process.chdir(path.join(root, 'task'));
      process.argv[1] = path.join(root, 'task', 'src', 'main.js');
      const own = resolveSdkNode(view()).dir;
      assert.ok(!own.startsWith(root), own);
      // A preload that is not a starter (or a package nested inside one) does not count.
      const nested = path.join(
        root,
        'task',
        'node_modules',
        '@opentelemetry',
        'auto-instrumentations-node',
        'node_modules',
        'nested',
        'index.js'
      );
      assert.strictEqual(resolveSdkNode(view('-r', nested)).dir, own);
    });

    it("the app's own bootstrap preloaded as a local file, no starter named: the copy it resolves", () => {
      // e.g. a pnpm workspace with two sdk-node versions, where this package's own location reaches
      // the hoisted one: `--require ./otel.cjs` (a plain NodeSDK) loads the app's copy.
      process.chdir(path.join(root, 'app'));
      process.argv[1] = path.join(root, 'app', 'src', 'main.js');
      const bootstrap = path.join(root, 'app', 'src', 'main.js');
      assert.strictEqual(resolveSdkNode(view('--require', './src/main.js')).version, '0.219.7');
      assert.strictEqual(resolveSdkNode(view(`--import=file://${bootstrap}`)).version, '0.219.7');
      assert.strictEqual(resolveSdkNode({ execArgv: [], nodeOptions: `-r ${bootstrap}` }).version, '0.219.7');
      // auto-instrumentations-node reachable from the bootstrap: its copy.
      process.chdir(path.join(root, 'app2'));
      assert.strictEqual(resolveSdkNode(view('--require', './src/main.js')).version, '0.221.8');
      // A named starter wins over a local bootstrap, whatever the order.
      const agentAuto = path.join(
        root,
        'agent',
        'node_modules',
        '@opentelemetry',
        'auto-instrumentations-node',
        'register.js'
      );
      assert.strictEqual(resolveSdkNode(view('--require', './src/main.js', '--require', agentAuto)).version, '0.221.7');
    });
  });
});
