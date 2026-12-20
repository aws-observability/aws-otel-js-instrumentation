// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as assert from 'assert';
import {
  attachAfterStart,
  AttachDeps,
  configurationOf,
  isStartPatched,
  markStartPatched,
  NO_METER_PROVIDER_MESSAGE,
  patchStart,
  unsupportedLayoutMessage,
} from '../src/internal/attach';
import { TRACE_EXPORT_DISABLED_MESSAGE } from '../src/internal/normalize-span-processors';

class FakeSpanMetrics {}

function makeDeps(): AttachDeps & { warnings: string[]; notices: string[]; infos: string[]; bound: unknown[] } {
  const warnings: string[] = [];
  const notices: string[] = [];
  const infos: string[] = [];
  const bound: unknown[] = [];
  return {
    warnings,
    notices,
    infos,
    bound,
    sdkNodeVersion: '9.9.9',
    makeProcessor: () => new FakeSpanMetrics(),
    isSpanMetricsProcessor: p => p instanceof FakeSpanMetrics,
    bindMeterProvider: mp => bound.push(mp),
    warn: m => warnings.push(m),
    notice: m => notices.push(m),
    info: m => infos.push(m),
  };
}

// The two NodeSDK layouts as they look after start(): the tracer provider differs (sdk-trace-base
// 2.x NodeTracerProvider vs sdk-trace TracerProvider), the processor-list path is the same.
function startedSdk(processors: unknown[] | undefined, extra: Record<string, unknown> = {}): Record<string, any> {
  return {
    _tracerProvider: processors === undefined ? undefined : { _activeSpanProcessor: { _spanProcessors: processors } },
    _meterProvider: { name: 'mp' },
    ...extra,
  };
}

describe('attachAfterStart', () => {
  it('appends the processor LAST, binds the MeterProvider and announces active at info', () => {
    const exporter = { name: 'exporter' };
    const userList = [exporter];
    const sdk = startedSdk(userList);
    const deps = makeDeps();
    assert.strictEqual(attachAfterStart(sdk, deps), 'attached');
    const list = sdk._tracerProvider._activeSpanProcessor._spanProcessors;
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list[0], exporter);
    assert.ok(list[1] instanceof FakeSpanMetrics);
    assert.deepStrictEqual(userList, [exporter], 'the original array (possibly user config) is not mutated');
    assert.deepStrictEqual(deps.bound, [sdk._meterProvider]);
    assert.deepStrictEqual(deps.warnings, []);
    assert.ok(deps.infos.some(m => m.includes('active')));
  });

  it('is idempotent on the same provider', () => {
    const sdk = startedSdk([{}]);
    const deps = makeDeps();
    attachAfterStart(sdk, deps);
    assert.strictEqual(attachAfterStart(sdk, deps), 'already-attached');
    const list = sdk._tracerProvider._activeSpanProcessor._spanProcessors;
    assert.strictEqual(list.filter((p: unknown) => p instanceof FakeSpanMetrics).length, 1);
  });

  it('does not add a second processor when the list already has one (e.g. from withSpanMetrics)', () => {
    const existing = new FakeSpanMetrics();
    const sdk = startedSdk([{}, existing]);
    assert.strictEqual(attachAfterStart(sdk, makeDeps()), 'already-attached');
    assert.strictEqual(sdk._tracerProvider._activeSpanProcessor._spanProcessors.length, 2);
  });

  it('stays inert without a tracer provider (trace export disabled); never creates one', () => {
    const sdk = startedSdk(undefined);
    const deps = makeDeps();
    assert.strictEqual(attachAfterStart(sdk, deps), 'trace-export-disabled');
    assert.strictEqual(sdk._tracerProvider, undefined);
    assert.deepStrictEqual(deps.notices, [TRACE_EXPORT_DISABLED_MESSAGE], 'a user choice: diag only');
    assert.deepStrictEqual(deps.warnings, []);
    assert.deepStrictEqual(deps.bound, []);
    assert.deepStrictEqual(deps.infos, []);
  });

  it('stays inert on an empty processor list (older sdk-node builds an unregistered provider)', () => {
    const sdk = startedSdk([]);
    const deps = makeDeps();
    assert.strictEqual(attachAfterStart(sdk, deps), 'trace-export-disabled');
    assert.deepStrictEqual(sdk._tracerProvider._activeSpanProcessor._spanProcessors, []);
    assert.deepStrictEqual(deps.notices, [TRACE_EXPORT_DISABLED_MESSAGE]);
    assert.deepStrictEqual(deps.warnings, []);
  });

  it('warns about an unsupported layout when the processor list is not found, and changes nothing', () => {
    const provider = { _somethingElse: [] };
    const sdk = { _tracerProvider: provider, _meterProvider: {} };
    const deps = makeDeps();
    assert.strictEqual(attachAfterStart(sdk, deps), 'unsupported');
    assert.deepStrictEqual(provider, { _somethingElse: [] });
    assert.deepStrictEqual(deps.warnings, [unsupportedLayoutMessage('9.9.9')]);
    assert.ok(deps.warnings[0].includes('9.9.9') && deps.warnings[0].includes('DISABLED'));
  });

  it('is silent when the SDK is disabled (OTEL_SDK_DISABLED)', () => {
    const deps = makeDeps();
    assert.strictEqual(attachAfterStart({ _disabled: true }, deps), 'sdk-disabled');
    assert.deepStrictEqual(deps.warnings, []);
  });

  describe('no MeterProvider after start()', () => {
    let prev: string | undefined;
    beforeEach(() => (prev = process.env.OTEL_METRICS_EXPORTER));
    afterEach(() => {
      if (prev === undefined) delete process.env.OTEL_METRICS_EXPORTER;
      else process.env.OTEL_METRICS_EXPORTER = prev;
    });

    function attachWithoutMeterProvider(): ReturnType<typeof makeDeps> {
      const sdk = startedSdk([{}], { _meterProvider: undefined });
      const deps = makeDeps();
      assert.strictEqual(attachAfterStart(sdk, deps), 'attached', 'still attaches (a global one may appear later)');
      return deps;
    }

    for (const value of ['none', 'otlp, NONE']) {
      it(`notes it at info level only when OTEL_METRICS_EXPORTER=${value} (the user's choice)`, () => {
        process.env.OTEL_METRICS_EXPORTER = value;
        const deps = attachWithoutMeterProvider();
        assert.deepStrictEqual(deps.infos, [NO_METER_PROVIDER_MESSAGE]);
        assert.deepStrictEqual(deps.notices, []);
        assert.deepStrictEqual(deps.warnings, []);
      });
    }

    for (const value of [undefined, '', 'otlp']) {
      it(`warns with the fix when OTEL_METRICS_EXPORTER is ${JSON.stringify(
        value
      )} (sdk-node 0.203-0.208 default)`, () => {
        if (value === undefined) delete process.env.OTEL_METRICS_EXPORTER;
        else process.env.OTEL_METRICS_EXPORTER = value;
        const deps = attachWithoutMeterProvider();
        assert.deepStrictEqual(deps.warnings, [NO_METER_PROVIDER_MESSAGE]);
        assert.ok(NO_METER_PROVIDER_MESSAGE.includes('OTEL_METRICS_EXPORTER=otlp'));
        assert.deepStrictEqual(deps.notices, []);
        assert.deepStrictEqual(deps.infos, []);
      });
    }
  });

  // A changed layout must not be misreported as a user choice ("export disabled", "no MeterProvider").
  for (const field of ['_tracerProvider', '_meterProvider']) {
    it(`reports an unsupported layout when a started SDK has no own ${field} field`, () => {
      const sdk = startedSdk([{}]);
      delete sdk[field];
      const deps = makeDeps();
      assert.strictEqual(attachAfterStart(sdk, deps), 'unsupported');
      assert.deepStrictEqual(deps.warnings, [unsupportedLayoutMessage('9.9.9')]);
      assert.deepStrictEqual(deps.notices, []);
      assert.deepStrictEqual(deps.bound, []);
    });
  }
});

describe('configurationOf', () => {
  it('returns the configuration object, or undefined', () => {
    const config = { a: 1 };
    assert.strictEqual(configurationOf({ _configuration: config }), config);
    assert.strictEqual(configurationOf({}), undefined);
    assert.strictEqual(configurationOf(undefined), undefined);
    assert.strictEqual(configurationOf({ _configuration: 'x' }), undefined);
  });
});

describe('patchStart', () => {
  function makeClass() {
    return class {
      calls: string[] = [];
      start(arg?: string): string {
        this.calls.push(`start:${arg}`);
        return 'result';
      }
    };
  }

  it('runs before/after around the original start and preserves its result and arguments', () => {
    const Sdk = makeClass();
    assert.ok(
      patchStart(Sdk, {
        before: sdk => (sdk as any).calls.push('before'),
        after: sdk => (sdk as any).calls.push('after'),
        onError: () => assert.fail('no error expected'),
      })
    );
    const sdk = new Sdk();
    assert.strictEqual(sdk.start('x'), 'result');
    assert.deepStrictEqual(sdk.calls, ['before', 'start:x', 'after']);
    assert.ok(isStartPatched(Sdk));
  });

  it('is branded: never patches the same class twice, nor a subclass of a handled class', () => {
    const Sdk = makeClass();
    const hooks = { before: () => {}, after: () => {}, onError: () => {} };
    assert.strictEqual(patchStart(Sdk, hooks), true);
    const once = Sdk.prototype.start;
    assert.strictEqual(patchStart(Sdk, hooks), false);
    assert.strictEqual(Sdk.prototype.start, once);
    class Sub extends Sdk {}
    assert.strictEqual(patchStart(Sub, hooks), false);

    const Marked = makeClass();
    markStartPatched(Marked);
    assert.strictEqual(patchStart(Marked, hooks), false);
  });

  it('routes hook errors to onError and never breaks start()', () => {
    const Sdk = makeClass();
    const errors: unknown[] = [];
    patchStart(Sdk, {
      before: () => {
        throw new Error('before');
      },
      after: () => {
        throw new Error('after');
      },
      onError: e => errors.push((e as Error).message),
    });
    assert.strictEqual(new Sdk().start(), 'result');
    assert.deepStrictEqual(errors, ['before', 'after']);
  });

  it("propagates the original start()'s exception and skips after()", () => {
    class Throwing {
      start(): void {
        throw new Error('upstream');
      }
    }
    let afterRan = false;
    patchStart(Throwing, { before: () => {}, after: () => (afterRan = true), onError: () => {} });
    assert.throws(() => new Throwing().start(), /upstream/);
    assert.strictEqual(afterRan, false);
  });

  it('ignores values that are not classes with a start()', () => {
    const hooks = { before: () => {}, after: () => {}, onError: () => {} };
    assert.strictEqual(patchStart(undefined, hooks), false);
    assert.strictEqual(patchStart({}, hooks), false);
    assert.strictEqual(patchStart(class {}, hooks), false);
  });
});
