// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Every read or write of non-public @opentelemetry/sdk-node / trace SDK internals made by the
// zero-code register lives in this module, so a layout change upstream has one place to fix. Each
// distinct workaround is marked where it is made.
//
// LOAD SAFETY: imported statically by the register entry; dependency-free at load.
import { TRACE_EXPORT_DISABLED_MESSAGE } from './normalize-span-processors';

// Marks a tracer provider that already carries our processor (idempotency, across plugin copies).
const ATTACHED = Symbol.for('@aws/cloudwatch-plugin-otel.span-metrics-attached');
// Marks a NodeSDK prototype whose start() is already handled (patched, or our CJS subclass).
const START_PATCHED = Symbol.for('@aws/cloudwatch-plugin-otel.start-patched');

export type AttachResult = 'attached' | 'already-attached' | 'sdk-disabled' | 'trace-export-disabled' | 'unsupported';

export interface AttachDeps {
  sdkNodeVersion: string;
  makeProcessor: () => unknown;
  isSpanMetricsProcessor: (processor: unknown) => boolean;
  bindMeterProvider: (meterProvider: unknown) => void;
  // A plugin failure (stderr by default) / a state the user chose (diag only) / informational.
  warn: (message: string) => void;
  notice: (message: string) => void;
  info: (message: string) => void;
}

export function unsupportedLayoutMessage(version: string): string {
  return (
    `[span-metrics] unsupported @opentelemetry/sdk-node ${version} internal layout; span metrics ` +
    'are DISABLED. Traces continue with upstream behavior.'
  );
}

export const NO_METER_PROVIDER_MESSAGE =
  '[span-metrics] no MeterProvider after start(); RED metrics will not be exported. Set ' +
  'OTEL_METRICS_EXPORTER=otlp (or configure a metric reader) to export them.';

// Whether the user turned metrics export off (OTEL_METRICS_EXPORTER lists `none`). Then the missing
// MeterProvider is reported at info level: a distribution that installs a console diag logger (as
// ADOT does) prints warn-level diag to stderr. Otherwise it is not a choice: sdk-node 0.203-0.208
// builds none when OTEL_METRICS_EXPORTER is unset.
function metricsExportDisabled(): boolean {
  return (process.env.OTEL_METRICS_EXPORTER ?? '').split(',').some(value => value.trim().toLowerCase() === 'none');
}

// CW-PLUGIN-WORKAROUND(retire-when: @opentelemetry/sdk-node lets an extension wrap the configured sampler)
// The NodeSDK configuration object (the user's config; sdk-node keeps it as `_configuration` in
// every supported version), read before start() so the sampler can be wrapped in place. Undefined
// if absent.
export function configurationOf(sdk: unknown): Record<string, any> | undefined {
  const config = (sdk as Record<string, any> | undefined)?._configuration;
  return config && typeof config === 'object' ? config : undefined;
}

const hasOwn = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

// Runs after NodeSDK.start(): appends the span-metrics processor LAST (after the exporter's
// processor) to the built provider and binds the SDK's MeterProvider. Never creates a provider:
//   - no provider, or an empty processor list (trace export disabled, e.g. OTEL_TRACES_EXPORTER=none)
//     -> stay inert, so trace-context propagation is exactly upstream's;
//   - fields or a processor list that cannot be found -> unsupported layout, traces untouched.
export function attachAfterStart(sdk: unknown, deps: AttachDeps): AttachResult {
  const self = sdk as Record<string, any>;
  // CW-PLUGIN-WORKAROUND(retire-when: @opentelemetry/sdk-node exposes whether it is disabled and the providers it built)
  // `_disabled`, `_tracerProvider` and `_meterProvider` are sdk-node private fields.
  if (self._disabled === true) {
    // OTEL_SDK_DISABLED: start() did nothing, and neither do we.
    return 'sdk-disabled';
  }
  // Every supported sdk-node declares both as instance fields (present, possibly undefined, from
  // construction). A missing one is a changed layout, not "export disabled" / "no MeterProvider".
  if (!hasOwn(self, '_tracerProvider') || !hasOwn(self, '_meterProvider')) {
    deps.warn(unsupportedLayoutMessage(deps.sdkNodeVersion));
    return 'unsupported';
  }
  // CW-PLUGIN-WORKAROUND(retire-when: @opentelemetry/sdk-node exposes a public way to add span processors in env-configured mode)
  // NodeSDK builds its span processors inside start() (from config or OTEL_* env) and offers no way
  // to append one. So the span-metrics processor is appended to the built tracer provider's live
  // list, `_tracerProvider._activeSpanProcessor._spanProcessors`. The path is the same with
  // sdk-trace-base 2.x (sdk-node <= 0.219) and sdk-trace 2.x/3.x (>= 0.220), and MultiSpanProcessor
  // reads the field on every call, so spans started afterwards reach the appended processor.
  const provider = self._tracerProvider;
  if (!provider) {
    deps.notice(TRACE_EXPORT_DISABLED_MESSAGE);
    return 'trace-export-disabled';
  }
  const multi = provider._activeSpanProcessor;
  const list = multi ? multi._spanProcessors : undefined;
  if (!Array.isArray(list)) {
    deps.warn(unsupportedLayoutMessage(deps.sdkNodeVersion));
    return 'unsupported';
  }
  if (list.length === 0) {
    // sdk-node 0.203 builds (but does not register) a provider even when export is disabled.
    deps.notice(TRACE_EXPORT_DISABLED_MESSAGE);
    return 'trace-export-disabled';
  }
  if (provider[ATTACHED] === true || list.some(deps.isSpanMetricsProcessor)) {
    return 'already-attached';
  }
  // A new array rather than push(): the list can be the user's own `spanProcessors` config array,
  // which must not be mutated.
  multi._spanProcessors = [...list, deps.makeProcessor()];
  Object.defineProperty(provider, ATTACHED, { value: true, configurable: true });

  // CW-PLUGIN-WORKAROUND(retire-when: @opentelemetry/sdk-node exposes the MeterProvider it built)
  // The SDK's own MeterProvider (carrying the app's resource). It is also registered globally, which
  // the processor falls back to, but binding this one is exact even if the app registers another.
  const meterProvider = self._meterProvider;
  if (meterProvider) {
    deps.bindMeterProvider(meterProvider);
    deps.info('[span-metrics] active; RED metrics reflect 100% of spans');
  } else if (metricsExportDisabled()) {
    deps.info(NO_METER_PROVIDER_MESSAGE);
  } else {
    deps.warn(NO_METER_PROVIDER_MESSAGE);
  }
  return 'attached';
}

export function isStartPatched(NodeSDK: unknown): boolean {
  const proto = (NodeSDK as { prototype?: Record<PropertyKey, unknown> } | undefined)?.prototype;
  return !!proto && proto[START_PATCHED] === true;
}

// Brands a class's prototype as handled; subclasses inherit the brand.
export function markStartPatched(NodeSDK: { prototype: object }): void {
  Object.defineProperty(NodeSDK.prototype, START_PATCHED, { value: true, configurable: true });
}

export interface StartHooks {
  before: (sdk: unknown) => void;
  after: (sdk: unknown) => void;
  onError: (e: unknown) => void;
}

// CW-PLUGIN-WORKAROUND(retire-when: the ESM build of @opentelemetry/sdk-node shares the CommonJS NodeSDK class, or sdk-node offers a start() extension hook)
// Patches NodeSDK.prototype.start on a class whose export cannot be swapped (an ESM namespace
// binding is immutable). `before`/`after` run around the original start() and must not throw out:
// their errors are passed to `onError`, and the original start()'s result/exception is unchanged.
// Returns false (and does nothing) if the class is missing, unrecognized, or already handled.
export function patchStart(NodeSDK: unknown, hooks: StartHooks): boolean {
  const proto = (NodeSDK as { prototype?: Record<string, any> } | undefined)?.prototype;
  if (!proto || typeof proto.start !== 'function' || isStartPatched(NodeSDK)) {
    return false;
  }
  const originalStart = proto.start;
  const start = function (this: unknown, ...args: unknown[]): unknown {
    try {
      hooks.before(this);
    } catch (e) {
      hooks.onError(e);
    }
    const result = originalStart.apply(this, args);
    try {
      hooks.after(this);
    } catch (e) {
      hooks.onError(e);
    }
    return result;
  };
  Object.defineProperty(proto, 'start', { value: start, writable: true, configurable: true });
  markStartPatched(NodeSDK as { prototype: object });
  return true;
}
