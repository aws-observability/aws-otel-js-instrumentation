// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as assert from 'assert';
import Module = require('module');
import * as path from 'path';
import { resetTraceSdkForTest } from '../src/internal/resolve';
import { forgetRegister, REGISTER_ESM_PATH, REGISTER_PATH } from './test-utils';

// register.ts is loaded via --require, frequently process-wide through NODE_OPTIONS, so a load-time
// exception would abort every Node process on the host — including ones with no OpenTelemetry
// installed at all (none of the OTel packages are regular dependencies of this package, so
// consumers do not necessarily have any of them). The module must degrade to a warning, never a
// crash — whichever package is missing, including @opentelemetry/api itself (which everything else,
// diag included, lives in).
describe('register (load-time fail-safe)', () => {
  // Requires register fresh while hiding every module whose request matches one of `hiddenPrefixes`
  // (resolution throws MODULE_NOT_FOUND, the way a host without those packages behaves).
  function requireRegisterWithHidden(
    hiddenPrefixes: string[],
    entry: string = REGISTER_PATH
  ): { threw: unknown; stderr: string } {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const moduleAny = Module as any;
    const originalResolve = moduleAny._resolveFilename;
    moduleAny._resolveFilename = function (request: string, ...args: unknown[]) {
      if (hiddenPrefixes.some(prefix => request.startsWith(prefix))) {
        const err: NodeJS.ErrnoException = new Error(`Cannot find module '${request}'`);
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return originalResolve.call(this, request, ...args);
    };

    const stderrChunks: string[] = [];
    const originalWrite = process.stderr.write;
    // Capture WITHOUT forwarding: the fail-safe banner from this passing test would otherwise be
    // printed into every suite run and read like a real failure.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.stderr.write = ((chunk: any) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    forgetRegister();
    resetTraceSdkForTest();
    let threw: unknown;
    try {
      require(entry);
    } catch (e) {
      threw = e;
    } finally {
      process.stderr.write = originalWrite;
      moduleAny._resolveFilename = originalResolve;
      forgetRegister();
      resetTraceSdkForTest();
      // The lazy requires inside patch() may have freshly cached local modules under the hook;
      // leave them — they resolve identically without it. Nothing to restore beyond the above.
    }
    return { threw, stderr: stderrChunks.join('') };
  }

  // F8 regression: with trace export disabled (OTEL_TRACES_EXPORTER=none) upstream NodeSDK
  // registers NO tracer provider — spans are non-recording and NO sampled traceparent is injected
  // into outgoing requests. The patched SDK must preserve that exactly: injecting our processor
  // would create a recording provider and flip downstream sampling decisions fleet-wide.
  it('F8: with OTEL_TRACES_EXPORTER=none the patched SDK registers no tracer provider and injects no traceparent', async function () {
    this.timeout(10000);
    /* eslint-disable @typescript-eslint/no-var-requires */
    const api = require('@opentelemetry/api');
    const sdkNode = require('@opentelemetry/sdk-node');
    /* eslint-enable @typescript-eslint/no-var-requires */
    const originalDescriptor = Object.getOwnPropertyDescriptor(sdkNode, 'NodeSDK');
    const prevTraces = process.env.OTEL_TRACES_EXPORTER;
    const prevMetrics = process.env.OTEL_METRICS_EXPORTER;
    process.env.OTEL_TRACES_EXPORTER = 'none';
    process.env.OTEL_METRICS_EXPORTER = 'none';
    forgetRegister();
    let sdk: any;
    try {
      require(REGISTER_PATH); // patches the NodeSDK export in the module cache
      const PatchedNodeSDK = sdkNode.NodeSDK;

      // Capture every diag message: after the DISABLED notice the extension must stay silent — in
      // particular no "[span-metrics] active" info right after the abort.
      const logs: string[] = [];
      const capture = (...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
        return true;
      };
      api.diag.setLogger(
        { error: capture, warn: capture, info: capture, debug: capture, verbose: capture },
        api.DiagLogLevel.ALL
      );

      sdk = new PatchedNodeSDK({});
      sdk.start();

      const spanMetricsLogs = logs.filter(m => m.includes('[span-metrics]'));
      assert.ok(
        spanMetricsLogs.some(m => m.includes('trace export is disabled')),
        `the DISABLED warning must fire; got: ${JSON.stringify(spanMetricsLogs)}`
      );
      assert.ok(
        !spanMetricsLogs.some(m => m.includes('active')),
        `no "active" claim may follow an abort; got: ${JSON.stringify(spanMetricsLogs)}`
      );

      // No global tracer provider: tracers are non-recording, exactly like unpatched upstream.
      const span = api.trace.getTracer('f8-probe').startSpan('probe');
      assert.strictEqual(span.isRecording(), false, 'spans must be non-recording with export disabled');
      span.end();

      // No sampled trace context is injected into carriers (the original finding: a recording
      // provider here caused traceparent headers ending in -01 on every outgoing request).
      const carrier: Record<string, string> = {};
      api.context.with(api.trace.setSpan(api.context.active(), span), () => {
        api.propagation.inject(api.context.active(), carrier);
      });
      assert.ok(
        !('traceparent' in carrier) || !carrier.traceparent.endsWith('-01'),
        `no sampled traceparent may be injected; got ${JSON.stringify(carrier)}`
      );
    } finally {
      if (sdk) {
        await sdk.shutdown().catch(() => {});
      }
      if (originalDescriptor) {
        Object.defineProperty(sdkNode, 'NodeSDK', originalDescriptor);
      }
      forgetRegister();
      if (prevTraces === undefined) delete process.env.OTEL_TRACES_EXPORTER;
      else process.env.OTEL_TRACES_EXPORTER = prevTraces;
      if (prevMetrics === undefined) delete process.env.OTEL_METRICS_EXPORTER;
      else process.env.OTEL_METRICS_EXPORTER = prevMetrics;
      // Reset API globals the SDK may have registered during start().
      api.trace.disable();
      api.context.disable();
      api.propagation.disable();
      api.metrics.disable();
      api.diag.disable();
    }
  });

  it('does not throw when @opentelemetry/sdk-node cannot be resolved, and surfaces a stderr notice', () => {
    const { threw, stderr } = requireRegisterWithHidden([
      '@opentelemetry/sdk-node',
      '@opentelemetry/auto-instrumentations-node',
    ]);
    assert.strictEqual(threw, undefined, `register must never crash the host at load; threw: ${threw}`);
    assert.strictEqual(
      stderr,
      '[span-metrics] OpenTelemetry packages not resolvable (@opentelemetry/sdk-node); span metrics are DISABLED.\n',
      'exactly one visible stderr line (diag is not yet wired at --require time)'
    );
  });

  it('does not throw when even @opentelemetry/api is missing (diag itself unavailable)', () => {
    // F1: the crash guard must also cover its own error reporting — diag lives in the api package,
    // so the catch handler cannot assume it resolves. stderr is the unconditional channel.
    const { threw, stderr } = requireRegisterWithHidden([
      '@opentelemetry/api',
      '@opentelemetry/sdk-node',
      '@opentelemetry/auto-instrumentations-node',
      '@opentelemetry/sdk-trace-base',
      '@opentelemetry/core',
    ]);
    assert.strictEqual(threw, undefined, `register must never crash the host at load; threw: ${threw}`);
    assert.strictEqual(
      stderr,
      '[span-metrics] OpenTelemetry packages not resolvable (@opentelemetry/api); span metrics are DISABLED.\n'
    );
  });

  it('reports "could not attach" (not "not found") when sdk-node is present but no trace SDK is', () => {
    const { threw, stderr } = requireRegisterWithHidden(['@opentelemetry/sdk-trace-base', '@opentelemetry/sdk-trace']);
    assert.strictEqual(threw, undefined, `register must never crash the host at load; threw: ${threw}`);
    assert.match(
      stderr,
      /^\[span-metrics\] could not attach to @opentelemetry\/sdk-node \d+\.\d+\.\d+ \(no OpenTelemetry trace SDK found.*\); span metrics are DISABLED\. Traces continue\.\n$/
    );
    assert.ok(!stderr.includes('installed?'), 'must not blame missing packages');
  });

  it('warns once on stderr when an SDK was started before the hook loaded', () => {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const api = require('@opentelemetry/api');
    const { BasicTracerProvider } = require('@opentelemetry/sdk-trace-base');
    /* eslint-enable @typescript-eslint/no-var-requires */
    const sdkNode = require('@opentelemetry/sdk-node');
    const originalDescriptor = Object.getOwnPropertyDescriptor(sdkNode, 'NodeSDK');
    api.trace.setGlobalTracerProvider(new BasicTracerProvider());
    try {
      const { threw, stderr } = requireRegisterWithHidden([]);
      assert.strictEqual(threw, undefined);
      assert.strictEqual(
        stderr,
        '[span-metrics] an OpenTelemetry SDK was started before @aws/cloudwatch-plugin-otel/register ' +
          'loaded; span metrics are DISABLED for it. Load @aws/cloudwatch-plugin-otel/register before the ' +
          "SDK's register, with the same flag (--require or --import); --require modules always run " +
          'before --import modules.\n'
      );
      assert.notStrictEqual(sdkNode.NodeSDK, originalDescriptor?.value, 'a later SDK is still extended');
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(sdkNode, 'NodeSDK', originalDescriptor);
      }
      api.trace.disable();
    }
  });

  it('also warns when that SDK registered through another @opentelemetry/api copy', () => {
    // A registry entry of an older api minor version, which this package's api copy ignores.
    const key = Symbol.for('opentelemetry.js.api.1');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    const saved = g[key];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sdkNode = require('@opentelemetry/sdk-node');
    const originalDescriptor = Object.getOwnPropertyDescriptor(sdkNode, 'NodeSDK');
    g[key] = { version: '1.0.0', trace: {} };
    try {
      const { threw, stderr } = requireRegisterWithHidden([]);
      assert.strictEqual(threw, undefined);
      assert.ok(stderr.startsWith('[span-metrics] an OpenTelemetry SDK was started before'), stderr);
    } finally {
      g[key] = saved;
      if (originalDescriptor) {
        Object.defineProperty(sdkNode, 'NodeSDK', originalDescriptor);
      }
    }
  });

  it('the register entry is a module (a namespace import of it type-checks, as in 0.1.1)', () => {
    forgetRegister();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    assert.strictEqual(require(REGISTER_PATH).__esModule, true);
    forgetRegister();
  });

  it('the library entry imports with every Node built-in unavailable (built-ins are required on first use)', () => {
    // esbuild --format=esm replaces each unbundled require(), built-ins included, with a throwing shim.
    // This package's modules are loaded fresh, and the cached instances restored afterwards.
    const src = path.join(__dirname, '..', 'src') + path.sep;
    const saved = Object.keys(require.cache).filter(k => k.startsWith(src));
    const entries = saved.map(k => [k, require.cache[k]] as const);
    const drop = () =>
      Object.keys(require.cache)
        .filter(k => k.startsWith(src))
        .forEach(k => delete require.cache[k]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const moduleAny = Module as any;
    const original = moduleAny._resolveFilename;
    drop();
    moduleAny._resolveFilename = function (request: string, ...args: unknown[]) {
      if (['fs', 'path', 'module', 'url'].includes(request) || request.startsWith('node:')) {
        throw new Error(`Dynamic require of "${request}" is not supported`);
      }
      return original.call(this, request, ...args);
    };
    try {
      assert.doesNotThrow(() => require('../src/index'));
    } finally {
      moduleAny._resolveFilename = original;
      drop();
      for (const [k, m] of entries) {
        require.cache[k] = m;
      }
    }
  });

  it('does not throw when every Node built-in require fails (a bundle in ESM format), one line instead', () => {
    // esbuild --format=esm turns each unbundled require(), built-ins included, into a shim that
    // throws "Dynamic require of ... is not supported".
    const { threw, stderr } = requireRegisterWithHidden(['fs', 'path', 'module', 'node:']);
    assert.strictEqual(threw, undefined, `register must never crash the host at load; threw: ${threw}`);
    assert.strictEqual(stderr.split('\n').filter(Boolean).length, 1, stderr);
    assert.match(stderr, /^\[span-metrics\] .*span metrics are DISABLED/);
  });

  it('reports one line when the implementation itself cannot be loaded', () => {
    const { threw, stderr } = requireRegisterWithHidden(['./internal/register-main']);
    assert.strictEqual(threw, undefined);
    assert.strictEqual(
      stderr,
      "[span-metrics] initialization failed (Cannot find module './internal/register-main'); span metrics " +
        'are DISABLED. Traces continue with upstream behavior.\n'
    );
  });

  it('the --import entry (the guard register.mjs loads) never throws either: one line', () => {
    const { threw, stderr } = requireRegisterWithHidden(['../register'], REGISTER_ESM_PATH);
    assert.strictEqual(threw, undefined);
    assert.strictEqual(
      stderr,
      "[span-metrics] initialization failed (Cannot find module '../register'); span metrics are DISABLED. " +
        'Traces continue with upstream behavior.\n'
    );
  });

  it('honors OTEL_LOG_LEVEL=none for its load-time line', () => {
    const prev = process.env.OTEL_LOG_LEVEL;
    process.env.OTEL_LOG_LEVEL = 'none';
    try {
      const { threw, stderr } = requireRegisterWithHidden(['@opentelemetry/api']);
      assert.strictEqual(threw, undefined);
      assert.strictEqual(stderr, '');
    } finally {
      if (prev === undefined) delete process.env.OTEL_LOG_LEVEL;
      else process.env.OTEL_LOG_LEVEL = prev;
    }
  });
});

// The patched SDK end to end, in process, against the sdk-node installed for development: the
// processor is appended after start(), last, exactly once; the sampler is wrapped once. (The ESM
// build path is covered in esm.test.ts.)
describe('register (patched NodeSDK)', () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const api = require('@opentelemetry/api');
  const sdkNode = require('@opentelemetry/sdk-node');
  const { InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');
  const {
    AggregationTemporality,
    InMemoryMetricExporter,
    PeriodicExportingMetricReader,
  } = require('@opentelemetry/sdk-metrics');
  const { SpanMetricsProcessor, isSpanMetricsProcessor } = require('../src/span-metrics-processor');
  const holder = require('../src/internal/open-telemetry-holder');
  const { resolveSdkNode } = require('../src/internal/resolve');
  const { AlwaysRecordSampler } = require('../src/always-record-sampler');
  /* eslint-enable @typescript-eslint/no-var-requires */
  let originalDescriptor: PropertyDescriptor | undefined;
  let prevMetricsExporter: string | undefined;
  const sdks: any[] = [];
  const silent = () => {};

  beforeEach(() => {
    prevMetricsExporter = process.env.OTEL_METRICS_EXPORTER;
    process.env.OTEL_METRICS_EXPORTER = 'none';
    // A (silent) logger routes the extension's warnings to diag instead of the test output.
    api.diag.setLogger({ error: silent, warn: silent, info: silent, debug: silent, verbose: silent });
    originalDescriptor = Object.getOwnPropertyDescriptor(sdkNode, 'NodeSDK');
    forgetRegister();
    resetTraceSdkForTest();
    holder.resetForTest();
    require(REGISTER_PATH);
  });

  afterEach(async () => {
    for (const sdk of sdks.splice(0)) {
      await sdk.shutdown().catch(() => {});
    }
    if (originalDescriptor) {
      Object.defineProperty(sdkNode, 'NodeSDK', originalDescriptor);
    }
    forgetRegister();
    if (prevMetricsExporter === undefined) delete process.env.OTEL_METRICS_EXPORTER;
    else process.env.OTEL_METRICS_EXPORTER = prevMetricsExporter;
    api.trace.disable();
    api.context.disable();
    api.propagation.disable();
    api.metrics.disable();
    api.diag.disable();
  });

  function processorsOf(sdk: any): unknown[] {
    return sdk._tracerProvider._activeSpanProcessor._spanProcessors;
  }

  it('appends exactly one SpanMetricsProcessor, last, without mutating the user array', () => {
    const userProcessors = [new SimpleSpanProcessor(new InMemorySpanExporter())];
    const sdk = new sdkNode.NodeSDK({ spanProcessors: userProcessors });
    sdks.push(sdk);
    sdk.start();
    const list = processorsOf(sdk);
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0], userProcessors[0]);
    assert.ok(list[1] instanceof SpanMetricsProcessor);
    assert.strictEqual(userProcessors.length, 1, 'the user config array is not mutated');
    assert.ok(sdk._configuration.sampler instanceof AlwaysRecordSampler);
  });

  it('does not wrap a sampler that already forces recording, nor add a second processor', () => {
    const sampler = AlwaysRecordSampler.create({ shouldSample: () => ({ decision: 0 }), toString: () => 'x' });
    const ours = new SpanMetricsProcessor();
    const sdk = new sdkNode.NodeSDK({ sampler, spanProcessors: [ours] });
    sdks.push(sdk);
    sdk.start();
    assert.strictEqual(sdk._configuration.sampler, sampler);
    assert.deepStrictEqual(processorsOf(sdk), [ours]);
  });

  it('appends to each provider once when start() is called twice', () => {
    const sdk = new sdkNode.NodeSDK({ spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())] });
    sdks.push(sdk);
    sdk.start();
    const first = processorsOf(sdk);
    try {
      sdk.start();
    } catch {
      // some sdk-node versions refuse a second start(); upstream behavior, unchanged
    }
    for (const list of [first, processorsOf(sdk)]) {
      assert.strictEqual(list.filter(isSpanMetricsProcessor).length, 1);
      assert.ok(isSpanMetricsProcessor(list[list.length - 1]));
    }
  });

  it('recognizes a span-metrics processor from another copy of the plugin (no double count)', () => {
    // A second copy's class fails instanceof; the Symbol.for brand does not.
    const other = { onStart() {}, onEnd() {}, forceFlush: async () => {}, shutdown: async () => {} };
    Object.defineProperty(other, Symbol.for('@aws/cloudwatch-plugin-otel.span-metrics-processor'), { value: true });
    const sdk = new sdkNode.NodeSDK({
      spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter()), other],
    });
    sdks.push(sdk);
    sdk.start();
    assert.strictEqual(processorsOf(sdk).length, 2, 'no second processor appended');
  });

  it('binds the SDK MeterProvider and announces "active" at diag INFO', () => {
    const logs: string[] = [];
    const capture = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    api.diag.setLogger(
      { error: capture, warn: capture, info: capture, debug: () => {}, verbose: () => {} },
      api.DiagLogLevel.INFO
    );
    const reader = new PeriodicExportingMetricReader({
      exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
      exportIntervalMillis: 60000,
    });
    // sdk-node 0.203 knows only the singular option; later versions prefer (or only have) the plural.
    const minor = Number(resolveSdkNode().version.split('.')[1]);
    const metrics = minor >= 219 ? { metricReaders: [reader] } : { metricReader: reader };
    const sdk = new sdkNode.NodeSDK({
      spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())],
      ...metrics,
    });
    sdks.push(sdk);
    sdk.start();
    assert.ok(sdk._meterProvider, 'the SDK built a MeterProvider');
    assert.strictEqual(holder.get(), sdk._meterProvider);
    assert.ok(
      logs.some(m => m.includes('[span-metrics] active')),
      JSON.stringify(logs)
    );
  });

  it('keeps user-chosen states (no MeterProvider) off stderr, even with no diag logger installed', () => {
    api.diag.disable();
    const sdk = new sdkNode.NodeSDK({ spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())] });
    sdks.push(sdk);
    const writes: string[] = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: any) => writes.push(String(chunk)) > 0) as typeof process.stderr.write;
    try {
      sdk.start(); // OTEL_METRICS_EXPORTER=none: NodeSDK builds no MeterProvider
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.deepStrictEqual(
      writes.filter(w => w.includes('[span-metrics]')),
      []
    );
    assert.ok(isSpanMetricsProcessor(processorsOf(sdk)[1]), 'still attached');
  });
});
