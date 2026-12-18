// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { diag, MeterProvider, metrics } from '@opentelemetry/api';
import { SpanProcessor } from '@opentelemetry/sdk-trace-base';

/**
 * The only module that loads the bundled CloudWatch plugin for OpenTelemetry
 * (`@aws/cloudwatch-plugin-otel`). It is required lazily, and only when CLOUDWATCH_APM_MODE is dual
 * or v2, so in v1 no plugin code is loaded at all.
 *
 * ADOT owns the wiring: it adds the plugin's SpanMetricsProcessor to its own span processors, keeps
 * its own record-forcing sampler, and binds the plugin to the SDK's MeterProvider after start. It
 * claims the wiring before NodeSDK is constructed, so a standalone copy of the plugin loaded with
 * `--require @aws/cloudwatch-plugin-otel/register` stands down instead of adding a second processor.
 */

export const CLOUDWATCH_PLUGIN_PACKAGE = '@aws/cloudwatch-plugin-otel';

// Process-global keys shared with every copy of the plugin (see the plugin's internal/host-wiring.ts).
const HOST_MANAGED_KEY = Symbol.for('aws.cloudwatch.plugin.otel.host_managed');
const HOST_AWARE_REGISTER_KEY = Symbol.for('aws.cloudwatch.plugin.otel.host_aware_register');

// The class name the plugin's zero-code register gives its NodeSDK subclass. Only used to recognize
// register hooks older than HOST_AWARE_REGISTER_KEY; the plugin's register is never minified.
const PLUGIN_NODE_SDK_CLASS_NAME = 'SpanMetricsNodeSDK';

/** The parts of the plugin's public API that ADOT uses, typed structurally. */
interface CloudWatchPlugin {
  SpanMetricsProcessor: new () => SpanProcessor;
  bind(meterProvider: MeterProvider): void;
  disableAutoConfiguration?: () => void;
}

let wiredPlugin: CloudWatchPlugin | undefined;

// Indirection so tests can substitute the module loader.
export const pluginLoader = {
  load(): CloudWatchPlugin {
    // A literal module name, so bundlers (the Lambda layer uses webpack) can resolve it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('@aws/cloudwatch-plugin-otel');
  },
  nodeSdkClass(): unknown {
    // The same @opentelemetry/sdk-node copy register.ts constructs.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('@opentelemetry/sdk-node').NodeSDK;
  },
};

/**
 * Whether a register hook of a plugin version that predates host wiring patched the NodeSDK that ADOT
 * constructs. That hook would wrap the sampler and add its own span metrics processor regardless.
 */
function isOlderPluginRegisterActive(): boolean {
  try {
    const nodeSdk = pluginLoader.nodeSdkClass();
    if (typeof nodeSdk !== 'function') {
      return false;
    }
    return (
      nodeSdk.name === PLUGIN_NODE_SDK_CLASS_NAME &&
      (nodeSdk as unknown as Record<symbol, unknown>)[HOST_AWARE_REGISTER_KEY] !== true
    );
  } catch {
    return false;
  }
}

/**
 * Loads the plugin, claims the wiring and returns a new SpanMetricsProcessor for ADOT to register, or
 * undefined (with a log line) when span metrics cannot be wired. Must run before NodeSDK is
 * constructed.
 */
export function createCloudWatchSpanMetricsProcessor(): SpanProcessor | undefined {
  if (isOlderPluginRegisterActive()) {
    diag.warn(
      `An older ${CLOUDWATCH_PLUGIN_PACKAGE}/register hook patched the OpenTelemetry NodeSDK and adds its own ` +
        'span metrics processor. ADOT leaves span metrics to it so they are not counted twice. Upgrade ' +
        `${CLOUDWATCH_PLUGIN_PACKAGE} to a release with host wiring (after 0.1.1), or remove ` +
        `--require ${CLOUDWATCH_PLUGIN_PACKAGE}/register: ADOT already includes the plugin.`
    );
    return undefined;
  }
  try {
    const plugin = pluginLoader.load();
    const processor = new plugin.SpanMetricsProcessor();
    // Claim the wiring only once ADOT has a processor, so a failure leaves a standalone register free.
    if (typeof plugin.disableAutoConfiguration === 'function') {
      plugin.disableAutoConfiguration();
    } else {
      (globalThis as Record<symbol, unknown>)[HOST_MANAGED_KEY] = true;
    }
    wiredPlugin = plugin;
    return processor;
  } catch (e) {
    diag.error(`Could not load ${CLOUDWATCH_PLUGIN_PACKAGE}; span metrics are disabled.`, e);
    return undefined;
  }
}

/**
 * After NodeSDK.start(): binds the plugin to the MeterProvider the SDK registered globally. Without a
 * real provider (no metric reader was started) nothing is bound, and the plugin neither records nor
 * marks spans. No-op when ADOT did not wire the plugin.
 */
export function bindCloudWatchSpanMetrics(): void {
  if (wiredPlugin === undefined) {
    return;
  }
  const meterProvider: MeterProvider = metrics.getMeterProvider();
  // The API's no-op provider has no forceFlush; an SDK MeterProvider (any copy or version) has.
  if (typeof (meterProvider as { forceFlush?: unknown }).forceFlush !== 'function') {
    diag.warn(
      'No OpenTelemetry metrics exporter was started, so span metrics (traces.span.metrics.*) are not exported.'
    );
    return;
  }
  try {
    wiredPlugin.bind(meterProvider);
  } catch (e) {
    diag.error('Failed to bind span metrics to the MeterProvider.', e);
  }
}

/** Test-only: forget the wiring and the host claim. */
export function resetCloudWatchSpanMetricsWiringForTest(): void {
  wiredPlugin = undefined;
  delete (globalThis as Record<symbol, unknown>)[HOST_MANAGED_KEY];
}
