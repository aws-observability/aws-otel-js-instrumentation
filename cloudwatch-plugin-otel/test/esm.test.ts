// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as assert from 'assert';
import * as fs from 'fs';
import Module = require('module');
import * as os from 'os';
import * as path from 'path';
import { attachEsm, esmTriggered, nodeSupportsRequireEsm, ProcessView, setEsmTarget } from '../src/internal/esm';
import { splitNodeOptions } from '../src/internal/resolve';
import { unsupportedLayoutMessage } from '../src/internal/attach';
import { resetTraceSdkForTest } from '../src/internal/resolve';
import { forgetRegister, REGISTER_PATH } from './test-utils';

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cw-plugin-esm-'));
}

describe('esmTriggered', () => {
  let root: string;
  before(() => {
    root = tmpdir();
    fs.mkdirSync(path.join(root, 'esm-pkg', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'esm-pkg', 'package.json'), JSON.stringify({ type: 'module' }));
    fs.mkdirSync(path.join(root, 'cjs-pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'cjs-pkg', 'package.json'), JSON.stringify({ name: 'app' }));
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  const view = (v: Partial<ProcessView>): ProcessView => ({
    execArgv: [],
    nodeOptions: undefined,
    main: path.join(root, 'cjs-pkg', 'app.js'),
    ...v,
  });

  const auto = '@opentelemetry/auto-instrumentations-node/register';

  it('triggers when auto-instrumentations-node is loaded with --import (argv or NODE_OPTIONS)', () => {
    assert.strictEqual(esmTriggered(view({ execArgv: ['--import', auto] })), true);
    assert.strictEqual(esmTriggered(view({ execArgv: [`--import=${auto}`] })), true);
    assert.strictEqual(esmTriggered(view({ nodeOptions: `--require x  --import ${auto}` })), true);
    assert.strictEqual(esmTriggered(view({ nodeOptions: `--import="${auto}"` })), true);
    assert.strictEqual(
      esmTriggered(view({ nodeOptions: `--import "file:///srv/app/node_modules/${auto}.mjs"` })),
      true
    );
  });

  it('reads a quoted NODE_OPTIONS value with spaces as one argument, as Node does', () => {
    const spaced = `/srv/my app/node_modules/${auto.replace('/register', '')}/build/src/register.mjs`;
    assert.strictEqual(esmTriggered(view({ nodeOptions: `--require plugin --import "${spaced}"` })), true);
    assert.strictEqual(
      esmTriggered(view({ nodeOptions: `--import "/srv/my\\ \\"app\\"/node_modules/${auto}.mjs"` })),
      true
    );
  });

  it("triggers for --import of a local bootstrap file (the app's own ESM SDK setup)", () => {
    for (const bootstrap of ['./otel.mjs', '../setup/otel.mjs', '/srv/app/otel.mjs', 'file:///srv/app/otel.mjs']) {
      assert.strictEqual(esmTriggered(view({ execArgv: ['--import', bootstrap] })), true, bootstrap);
      assert.strictEqual(esmTriggered(view({ nodeOptions: `--import=${bootstrap}` })), true, bootstrap);
    }
  });

  it('does not trigger for an unrelated package --import in a CommonJS app, nor for --require or --loader', () => {
    assert.strictEqual(esmTriggered(view({ execArgv: ['--import', 'tsx'] })), false);
    assert.strictEqual(
      esmTriggered(view({ execArgv: ['--import=dotenv/config'], nodeOptions: '--import tsx/esm' })),
      false
    );
    // A file inside node_modules is a package's, not the app's bootstrap.
    assert.strictEqual(
      esmTriggered(view({ execArgv: ['--import', '/srv/app/node_modules/tsx/dist/esm/index.mjs'] })),
      false
    );
    assert.strictEqual(esmTriggered(view({ execArgv: ['--require', auto] })), false);
    // auto-instrumentations-node has no loader entry; a --loader value never names it.
    assert.strictEqual(esmTriggered(view({ execArgv: ['--experimental-loader', './loader.mjs'] })), false);
    assert.strictEqual(esmTriggered(view({ execArgv: ['--import'] })), false, 'a dangling flag');
  });

  it('triggers when the main entry is an ES module', () => {
    assert.strictEqual(esmTriggered(view({ main: path.join(root, 'cjs-pkg', 'app.mjs') })), true);
    assert.strictEqual(esmTriggered(view({ main: path.join(root, 'cjs-pkg', 'app.mts') })), true);
    assert.strictEqual(esmTriggered(view({ main: path.join(root, 'esm-pkg', 'src', 'app.js') })), true);
    assert.strictEqual(esmTriggered(view({ main: path.join(root, 'esm-pkg', 'src', 'app.ts') })), true);
  });

  it('does not trigger for a CommonJS main entry, or without one (node -e, REPL)', () => {
    assert.strictEqual(esmTriggered(view({})), false);
    assert.strictEqual(esmTriggered(view({ main: path.join(root, 'esm-pkg', 'src', 'app.cjs') })), false);
    assert.strictEqual(esmTriggered(view({ main: path.join(root, 'cjs-pkg', 'app.json') })), false);
    assert.strictEqual(esmTriggered(view({ main: undefined })), false);
  });

  it("on AWS Lambda, decides from the handler module, not the runtime's ES-module bootstrap", () => {
    const runtime = path.join(root, 'runtime', 'index.mjs');
    for (const [dir, file] of [
      ['cjs-pkg', 'h1.js'],
      ['cjs-pkg', 'h2.cjs'],
      ['cjs-pkg', 'h3.mjs'],
      ['esm-pkg', 'h4.js'],
    ]) {
      fs.writeFileSync(path.join(root, dir, file), '');
    }
    const lambda = (dir: string, handler: string) =>
      esmTriggered(view({ main: runtime, env: { LAMBDA_TASK_ROOT: path.join(root, dir), _HANDLER: handler } }));
    assert.strictEqual(lambda('cjs-pkg', 'h1.handler'), false, 'a .js handler in a CommonJS package');
    assert.strictEqual(lambda('cjs-pkg', 'h2.handler'), false, 'a .cjs handler');
    assert.strictEqual(lambda('cjs-pkg', 'h3.handler'), true, 'a .mjs handler');
    assert.strictEqual(lambda('esm-pkg', 'h4.handler'), true, 'a .js handler under "type": "module"');
    assert.strictEqual(esmTriggered(view({ main: runtime })), true, 'outside Lambda the bootstrap itself decides');
  });

  it('follows a symlinked main entry (e.g. node_modules/.bin) to the file Node loads', () => {
    const bin = path.join(root, 'cjs-pkg', 'node_modules', '.bin');
    fs.mkdirSync(bin, { recursive: true });
    const esmTool = path.join(root, 'esm-pkg', 'src', 'cli.js');
    fs.writeFileSync(esmTool, '');
    fs.symlinkSync(esmTool, path.join(bin, 'tool-esm'));
    const cjsTool = path.join(root, 'cjs-pkg', 'cli.js');
    fs.writeFileSync(cjsTool, '');
    fs.symlinkSync(cjsTool, path.join(root, 'esm-pkg', 'tool-cjs.js'));
    assert.strictEqual(esmTriggered(view({ main: path.join(bin, 'tool-esm') })), true);
    assert.strictEqual(esmTriggered(view({ main: path.join(root, 'esm-pkg', 'tool-cjs.js') })), false);
  });
});

describe('nodeSupportsRequireEsm', () => {
  it('is true where require(esm) is on by default, so a disabled one is told apart from an old Node.js', () => {
    const table: Array<[string, boolean]> = [
      ['18.20.8', false],
      ['20.18.0', false],
      ['20.19.0', true],
      ['22.11.0', false],
      ['22.12.0', true],
      ['24.14.1', true],
    ];
    for (const [version, expected] of table) {
      assert.strictEqual(nodeSupportsRequireEsm(version), expected, version);
    }
  });
});

describe('the --import entry in the exports map', () => {
  it('is the ES module only under module-sync; require, and --import on older Node.js, get the CommonJS register', () => {
    // Node.js 18 evaluates --import entries without waiting for each other, and an ES module entry
    // can then lose the race against the SDK's register. Order matters: the first matching key wins.
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
    assert.deepStrictEqual(Object.entries(manifest.exports['./register']), [
      ['require', './build/src/register.js'],
      ['module-sync', './register.mjs'],
      ['default', './build/src/register.js'],
    ]);
  });
});

describe('splitNodeOptions', () => {
  it('splits like Node: spaces separate, double quotes group, backslash escapes inside quotes', () => {
    assert.deepStrictEqual(splitNodeOptions('  --a  b '), ['--a', 'b']);
    assert.deepStrictEqual(splitNodeOptions('--import "/a b/c.mjs" --x'), ['--import', '/a b/c.mjs', '--x']);
    assert.deepStrictEqual(splitNodeOptions('--import="/a b/c.mjs"'), ['--import=/a b/c.mjs']);
    assert.deepStrictEqual(splitNodeOptions('"a\\"b" "c\\\\d"'), ['a"b', 'c\\d']);
    assert.deepStrictEqual(splitNodeOptions("--x 'a b'"), ['--x', "'a", "b'"], 'single quotes are literal');
    assert.deepStrictEqual(splitNodeOptions('a\\ b'), ['a\\', 'b'], 'no escapes outside quotes');
    assert.deepStrictEqual(splitNodeOptions(''), []);
  });
});

// The ESM attach path end to end, against a fake sdk-node that, like >= 0.300, ships separate
// CommonJS and ESM builds (separate module instances, separate NodeSDK classes).
describe('register + a separate ESM build of sdk-node', () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const api = require('@opentelemetry/api');
  const { AlwaysRecordSampler } = require('../src/always-record-sampler');
  const { isSpanMetricsProcessor } = require('../src/span-metrics-processor');
  /* eslint-enable @typescript-eslint/no-var-requires */
  const moduleAny = Module as any;
  let root: string;
  let cjsEntry: string;
  let esmEntry: string;
  let originalResolve: any;
  const logs: string[] = [];

  // Counts constructions: loading the hook must never construct a NodeSDK (that would build
  // env-configured exporters, e.g. bind a Prometheus port, in every process the hook is loaded into).
  const constructed = () => (globalThis as any).__cwPluginFakeSdkConstructed ?? 0;
  const fakeSdk = (exporter: string) => `
    class NodeSDK {
      constructor(config = {}) {
        globalThis.__cwPluginFakeSdkConstructed = (globalThis.__cwPluginFakeSdkConstructed ?? 0) + 1;
        this._configuration = config;
        this._tracerProvider = undefined;
        this._meterProvider = undefined;
      }
      start() {
        this._tracerProvider = { _activeSpanProcessor: { _spanProcessors: ['${exporter}'] } };
        return '${exporter}-started';
      }
    }`;

  before(() => {
    root = tmpdir();
    const dir = path.join(root, 'node_modules', '@opentelemetry', 'sdk-node');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: '@opentelemetry/sdk-node',
        version: '0.300.0',
        main: './index.cjs',
        exports: { '.': { require: './index.cjs', default: './index.mjs' } },
      })
    );
    cjsEntry = path.join(dir, 'index.cjs');
    esmEntry = path.join(dir, 'index.mjs');
    fs.writeFileSync(cjsEntry, `${fakeSdk('cjs-exporter')}\nmodule.exports = { NodeSDK };\n`);
    fs.writeFileSync(esmEntry, `${fakeSdk('esm-exporter')}\nexport { NodeSDK };\n`);

    originalResolve = moduleAny._resolveFilename;
    moduleAny._resolveFilename = function (request: string, ...args: unknown[]) {
      if (request === '@opentelemetry/sdk-node') {
        return cjsEntry;
      }
      if (request === '@opentelemetry/auto-instrumentations-node') {
        const err: NodeJS.ErrnoException = new Error(`Cannot find module '${request}'`);
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return originalResolve.call(this, request, ...args);
    };
    const capture = (...a: unknown[]) => logs.push(a.map(String).join(' '));
    api.diag.setLogger({ error: capture, warn: capture, info: capture, debug: () => {}, verbose: () => {} });
    forgetRegister();
    resetTraceSdkForTest();
    require(REGISTER_PATH);
  });

  after(() => {
    moduleAny._resolveFilename = originalResolve;
    forgetRegister();
    resetTraceSdkForTest();
    setEsmTarget(undefined);
    api.diag.disable();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('loads without constructing a NodeSDK, and leaves the ESM build unloaded in a CommonJS app', () => {
    assert.strictEqual(constructed(), 0, 'no NodeSDK constructed at load');
    // The mocha process has a CommonJS main and no ESM trigger: the register must not have loaded
    // the ESM build (require(esm) would have put it in the module cache).
    const cached = Object.keys(require.cache);
    assert.ok(!cached.includes(fs.realpathSync(esmEntry)) && !cached.includes(esmEntry), 'the ESM build is not loaded');
  });

  it('swaps the CommonJS export and leaves the ESM build alone until something will use it', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cjs = require(cjsEntry);
    const sdk = new cjs.NodeSDK({});
    assert.strictEqual(sdk.start(), 'cjs-exporter-started', 'start() result preserved');
    const list = sdk._tracerProvider._activeSpanProcessor._spanProcessors;
    assert.strictEqual(list[0], 'cjs-exporter');
    assert.ok(isSpanMetricsProcessor(list[1]));
    // The mocha process has a CommonJS main and no ESM auto-instrumentations: nothing triggered.
    assert.ok(!logs.some(m => m.includes('ESM build')), JSON.stringify(logs));
  });

  it('attachEsm() (what register.mjs calls) patches the ESM NodeSDK: sampler wrapped, processor last', function () {
    const before = constructed();
    attachEsm();
    attachEsm(); // at most once
    assert.strictEqual(constructed(), before, 'patching constructs no NodeSDK');
    let esm: any;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      esm = require(esmEntry);
    } catch {
      // No require(esm) on this Node (outside sdk-node >= 0.300's engines): one warning instead.
      const lines = logs.filter(m => m.includes('ESM build'));
      assert.strictEqual(lines.length, 1, JSON.stringify(logs));
      assert.match(lines[0], /cannot load the ESM build of @opentelemetry\/sdk-node 0\.300\.0.*Node\.js >= 22\.15/);
      return;
    }
    assert.notStrictEqual(esm.NodeSDK, require(cjsEntry).NodeSDK, 'a separate class');
    const sdk = new esm.NodeSDK({});
    assert.strictEqual(sdk.start(), 'esm-exporter-started');
    assert.ok(sdk._configuration.sampler instanceof AlwaysRecordSampler, 'sampler wrapped before start');
    const list = sdk._tracerProvider._activeSpanProcessor._spanProcessors;
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0], 'esm-exporter');
    assert.ok(isSpanMetricsProcessor(list[1]));
  });

  it('warns once when the ESM build has no NodeSDK class to patch', () => {
    const entry = path.join(root, 'no-sdk.cjs');
    fs.writeFileSync(entry, 'module.exports = { NotNodeSDK: class {} };\n');
    const errors: unknown[] = [];
    setEsmTarget({
      entry,
      sdkNodeVersion: '0.399.0',
      hooks: { before: () => {}, after: () => {}, onError: e => errors.push(e) },
    });
    logs.length = 0;
    attachEsm();
    attachEsm();
    assert.deepStrictEqual(
      logs.filter(m => m.includes('[span-metrics]')),
      [unsupportedLayoutMessage('0.399.0')]
    );
    assert.deepStrictEqual(errors, []);
  });

  it('names --no-experimental-require-module when require(esm) is off on a Node.js that supports it', () => {
    const entry = path.join(root, 'require-esm-off.cjs');
    fs.writeFileSync(entry, "const e = new Error('require() of ES Module'); e.code = 'ERR_REQUIRE_ESM'; throw e;\n");
    const versions = Object.getOwnPropertyDescriptor(process, 'versions') as PropertyDescriptor;
    const messageOn = (node: string): string[] => {
      Object.defineProperty(process, 'versions', { ...versions, value: { ...process.versions, node } });
      try {
        setEsmTarget({
          entry,
          sdkNodeVersion: '0.302.0',
          hooks: { before: () => {}, after: () => {}, onError: () => {} },
        });
        logs.length = 0;
        attachEsm();
        return logs.filter(m => m.includes('[span-metrics]'));
      } finally {
        Object.defineProperty(process, 'versions', versions);
      }
    };
    const supported = messageOn('22.19.0');
    assert.strictEqual(supported.length, 1, JSON.stringify(supported));
    assert.ok(supported[0].includes('--no-experimental-require-module'), supported[0]);
    assert.ok(!supported[0].includes('22.15'), supported[0]);
    const older = messageOn('18.20.8');
    assert.strictEqual(older.length, 1, JSON.stringify(older));
    assert.ok(older[0].includes('Use Node.js >= 22.15'), older[0]);
    assert.ok(!older[0].includes('--no-experimental-require-module'), older[0]);
  });
});
