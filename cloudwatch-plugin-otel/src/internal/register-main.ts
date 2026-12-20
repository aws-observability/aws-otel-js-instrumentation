// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The zero-code register (Mode 1), loaded by the guard in ../register (`--require`) or through
 * register.mjs (`--import`), BEFORE @opentelemetry/auto-instrumentations-node/register. It swaps the
 * NodeSDK export of the CommonJS sdk-node instance for a subclass that wraps the sampler at
 * construction and, after start(), appends the span-metrics processor and binds the MeterProvider.
 *
 * sdk-node >= 0.300 also ships a separate ESM instance (a different NodeSDK class, used by
 * auto-instrumentations-node's `--import` register and by ESM apps). Its export cannot be swapped,
 * so its start() is patched with the same two hooks, wrapSampler() and afterStart() (see ./esm for
 * when).
 *
 * The non-public sdk-node internals this relies on are confined to ./attach. If they are not found
 * after start(), the extension warns and leaves telemetry on upstream behavior.
 *
 * LOAD SAFETY: this module is loaded via --require/--import, often process-wide through
 * NODE_OPTIONS, so it must never crash a host that lacks OpenTelemetry. The entry guard catches
 * anything thrown while loading it; beyond that, everything that touches an OpenTelemetry package —
 * including our own modules that import one at load time — is required LAZILY inside patch(), so a
 * missing package is reported as such ("not resolvable") rather than as a load failure. Only
 * dependency-free modules may be imported statically here.
 */
import { registeredGlobal } from './api-global';
import { attachAfterStart, configurationOf, markStartPatched, StartHooks } from './attach';
import { requireFrom } from './builtins';
import { attachEsm, esmTriggered, setEsmTarget } from './esm';
import { describeError, info, notice, warn } from './report';
import { esmEntryOf, loadTraceSdk, resolveSdkNode, ResolvedPackage } from './resolve';

// A required OpenTelemetry package cannot be resolved (as opposed to: resolved, but not attachable).
class MissingPackageError extends Error {}

let sdkNodeVersion = 'unknown';

function reportAttachFailure(e: unknown): void {
  warn(
    `[span-metrics] could not attach to @opentelemetry/sdk-node ${sdkNodeVersion} (${describeError(e)}); ` +
      'span metrics are DISABLED. Traces continue.'
  );
}

const SDK_STARTED_FIRST_MESSAGE =
  '[span-metrics] an OpenTelemetry SDK was started before @aws/cloudwatch-plugin-otel/register ' +
  'loaded; span metrics are DISABLED for it. Load @aws/cloudwatch-plugin-otel/register before the ' +
  "SDK's register, with the same flag (--require or --import); --require modules always run " +
  'before --import modules.';

// The global tracer provider is registered on start(). Read from the api registry, so an SDK whose
// api copy differs from ours is seen too.
function tracerProviderRegistered(): boolean {
  return registeredGlobal('trace') !== undefined;
}

function patch(): void {
  // Resolve first, so "cannot be resolved" is told apart from "resolved but could not attach".
  try {
    require.resolve('@opentelemetry/api');
  } catch {
    throw new MissingPackageError('@opentelemetry/api');
  }
  let sdkNode: ResolvedPackage;
  try {
    sdkNode = resolveSdkNode();
  } catch {
    throw new MissingPackageError('@opentelemetry/sdk-node');
  }
  sdkNodeVersion = sdkNode.version;

  // Lazy requires (see LOAD SAFETY above).
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { AlwaysRecordSampler } = require('../always-record-sampler');
  const { SpanMetricsProcessor, isSpanMetricsProcessor } = require('../span-metrics-processor');
  const holder = require('./open-telemetry-holder');
  const { resolveEnvSamplerOrDefault } = require('./env-sampler');
  // Load the trace SDK sdk-node uses now, so a missing one disables cleanly here, not at start().
  loadTraceSdk(sdkNode);
  const sdkNodeModule = requireFrom(sdkNode.entry)(sdkNode.entry);
  /* eslint-enable @typescript-eslint/no-var-requires */
  const OriginalNodeSDK = sdkNodeModule.NodeSDK;
  if (typeof OriginalNodeSDK !== 'function') {
    throw new Error('no NodeSDK export');
  }
  // Load order: an SDK that already started is not extended. Patch anyway (a later SDK still is).
  if (tracerProviderRegistered()) {
    warn(SDK_STARTED_FIRST_MESSAGE);
  }

  // A sampler that already forces recording (e.g. from withSpanMetrics) is not wrapped again.
  function isRecordForcing(sampler: unknown): boolean {
    return sampler instanceof AlwaysRecordSampler;
  }

  // Hook 1 of 2, run before the SDK builds its tracer provider (tracers capture the sampler at
  // creation). Programmatic users pass config.sampler; zero-code users configure
  // OTEL_TRACES_SAMPLER(+_ARG). Resolve the env sampler when neither is set, falling back to the
  // SDK's own default (ParentBased(AlwaysOn)), so record-forcing applies in all cases.
  function wrapSampler(config: Record<string, any> | undefined): void {
    if (!config || isRecordForcing(config.sampler)) {
      return;
    }
    try {
      config.sampler = AlwaysRecordSampler.create(config.sampler ?? resolveEnvSamplerOrDefault());
    } catch (e) {
      warn(`[span-metrics] failed to wrap the sampler (${describeError(e)}); continuing without record-forcing.`);
    }
  }

  // Hook 2 of 2, run after start(): append the processor and bind the MeterProvider.
  const attachDeps = {
    sdkNodeVersion,
    makeProcessor: () => new SpanMetricsProcessor(),
    isSpanMetricsProcessor,
    bindMeterProvider: (mp: unknown) => holder.set(mp),
    warn,
    notice,
    info,
  };
  function afterStart(sdk: unknown): void {
    try {
      attachAfterStart(sdk, attachDeps);
    } catch (e) {
      reportAttachFailure(e);
    }
  }

  class SpanMetricsNodeSDK extends OriginalNodeSDK {
    constructor(config: Record<string, any> = {}) {
      wrapSampler(config);
      super(config);
    }

    start(): unknown {
      const result = super.start();
      afterStart(this);
      return result;
    }
  }
  markStartPatched(SpanMetricsNodeSDK);

  // CW-PLUGIN-WORKAROUND(retire-when: @opentelemetry/sdk-node accepts a sampler wrapper and span processors from an extension in env-configured mode)
  // Replaces the module's NodeSDK export, so auto-instrumentations-node (and any app code requiring
  // sdk-node afterwards) constructs the subclass.
  Object.defineProperty(sdkNodeModule, 'NodeSDK', {
    enumerable: true,
    configurable: true,
    get: () => SpanMetricsNodeSDK,
  });
  info(`[span-metrics] NodeSDK patched (@opentelemetry/sdk-node ${sdkNodeVersion})`);

  // The ESM instance (sdk-node >= 0.300), through the same two hooks.
  const esmEntry = esmEntryOf(sdkNode);
  if (esmEntry !== undefined) {
    const esmHooks: StartHooks = {
      before: sdk => wrapSampler(configurationOf(sdk)),
      after: afterStart,
      onError: reportAttachFailure,
    };
    setEsmTarget({ entry: esmEntry, sdkNodeVersion, hooks: esmHooks });
    if (esmTriggered()) {
      attachEsm();
    }
  }
}

// A telemetry add-on must never crash the host. An escaping exception here — e.g. MODULE_NOT_FOUND
// when @opentelemetry/sdk-node or even @opentelemetry/api is absent — would abort EVERY Node process
// started with this hook (NODE_OPTIONS), including ones unrelated to telemetry. Degrade to a no-op
// with one visible line instead.
// Run by each evaluation of ../register, so a fresh load (its require.cache entry deleted) patches
// again, as a single-file register did.
export function register(): void {
  try {
    patch();
  } catch (e) {
    if (e instanceof MissingPackageError) {
      warn(`[span-metrics] OpenTelemetry packages not resolvable (${e.message}); span metrics are DISABLED.`);
    } else {
      reportAttachFailure(e);
    }
  }
}
