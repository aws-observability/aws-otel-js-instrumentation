// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
// Modifications Copyright The OpenTelemetry Authors. Licensed under the Apache License 2.0 License.

if ((process.env.OTEL_AWS_LAMBDA_FAST_START || 'false').toLowerCase() === 'true') {
  const { configureLiteMode } = require('./opentelemetry-lite-sdk');
  configureLiteMode();
  // @ts-expect-error: top-level return is valid in CommonJS (Node wraps modules in a function)
  return;
}

// Short-term workaround to avoid Upsteam OTel emitting logs such as:
// - `OTEL_TRACES_SAMPLER value "xray invalid, defaulting to always_on".`
// OTel dependencies will always load a default Sampler configuration. Although unused, that
// load process will read the `OTEL_TRACES_SAMPLER` value and may emit the above log, which is
// unwanted for `xray` value. Thus we temporarily remove this env var to avoid the unwanted log.
let useXraySampler = false;
if (process.env.OTEL_TRACES_SAMPLER === 'xray') {
  delete process.env.OTEL_TRACES_SAMPLER;
  useXraySampler = true;
}

import { diag, DiagConsoleLogger, DiagLogger, trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { getNodeAutoInstrumentations, InstrumentationConfigMap } from '@opentelemetry/auto-instrumentations-node';
import { getStringFromEnv, diagLogLevelFromString } from '@opentelemetry/core';
import { Instrumentation } from '@opentelemetry/instrumentation';
import { Resource } from '@opentelemetry/resources';
import * as opentelemetry from '@opentelemetry/sdk-node';
import { AwsOpentelemetryConfigurator } from './aws-opentelemetry-configurator';
import { applyApmModeDefaults } from './cloudwatch-apm-mode';
import { bindCloudWatchSpanMetrics } from './cloudwatch-span-metrics-wiring';
import {
  LangChainInstrumentation,
  INSTRUMENTATION_SHORT_NAME as LANGCHAIN_SHORT_NAME,
} from './instrumentation/instrumentation-langchain/instrumentation';
import {
  OpenAIAgentsInstrumentation,
  INSTRUMENTATION_SHORT_NAME as OPENAI_AGENTS_SHORT_NAME,
} from './instrumentation/instrumentation-openai-agents/instrumentation';
import {
  VercelAIInstrumentation,
  INSTRUMENTATION_SHORT_NAME as VERCEL_AI_SHORT_NAME,
} from './instrumentation/instrumentation-vercel-ai/instrumentation';
import { applyInstrumentationPatches, customExtractor } from './patches/instrumentation-patch';
import {
  getAwsDnsSuffix,
  getAwsRegionFromEnvironment,
  isAgentObservabilityEnabled,
  REDACTED_QUERY_PARAMS,
} from './utils';

// Upstream logs an error for every name in OTEL_NODE_{ENABLED,DISABLED}_INSTRUMENTATIONS that
// isn't in its own instrumentation map, which includes our GenAI instrumentations:
// https://github.com/open-telemetry/opentelemetry-js-contrib/blob/4e52a9053029304f271b7dbe1b07e7fb2b987e30/packages/auto-instrumentations-node/src/utils.ts#L226-L232
const UNKNOWN_INSTRUMENTATION_ERRORS = new Set(
  [LANGCHAIN_SHORT_NAME, OPENAI_AGENTS_SHORT_NAME, VERCEL_AI_SHORT_NAME].map(
    name => `Provided instrumentation name "@opentelemetry/instrumentation-${name}" not found`
  )
);

const diagLogger: DiagLogger = new DiagConsoleLogger();
const consoleError = diagLogger.error.bind(diagLogger);
diagLogger.error = (message: string, ...args: unknown[]): void => {
  if (!UNKNOWN_INSTRUMENTATION_ERRORS.has(message)) {
    consoleError(message, ...args);
  }
};

const logLevelEnv = getStringFromEnv('OTEL_LOG_LEVEL');
const logLevel = logLevelEnv ? diagLogLevelFromString(logLevelEnv) : undefined;
diag.setLogger(diagLogger, logLevel);

/*
Sets up default environment variables and apply patches

Set default OTEL_EXPORTER_OTLP_PROTOCOL to be `http/protobuf` to remain consistent with other ADOT languages. This must be run before
`configurator.configure()`, which will use this value to create an OTel Metric Exporter that is used for the customized AWS Span Procesors.
The default value of OTEL_EXPORTER_OTLP_PROTOCOL should be `http/protobuf`:
https://github.com/open-telemetry/opentelemetry-js/blob/34003c9b7ef7e7e95e86986550d1c7fb6c1c56c6/packages/opentelemetry-core/src/utils/environment.ts#L233

Also sets default OTEL_PROPAGATORS to ensure good compatibility with X-Ray and Application Signals.

This file may also be used to apply patches to upstream instrumentation - usually these are stopgap measures until we can contribute
long-term changes to upstream.
*/

export type ServiceEventsBootstrapDecision =
  | { action: 'skip'; reason: 'lambda' | 'bundledOff' | 'explicitOff' }
  | { action: 'skipForceEnabledWithoutEndpoints' }
  | { action: 'init' };

/**
 * Decide whether `register.ts` should initialize ServiceEvents for the given env snapshot.
 *
 * Rules:
 * - Lambda (`AWS_LAMBDA_FUNCTION_NAME` present) always disables ServiceEvents.
 * - Explicit `OTEL_AWS_SERVICE_EVENTS_ENABLED` overrides; unset follows `OTEL_AWS_APPLICATION_SIGNALS_ENABLED`.
 * - When force-enabled (explicit true + App Signals off), both
 *   `OTEL_AWS_OTLP_LOGS_ENDPOINT` and `OTEL_AWS_OTLP_METRICS_ENDPOINT`
 *   must be set; otherwise skip with an error.
 *
 * Exported for unit testing.
 */
export function resolveServiceEventsBootstrap(env: NodeJS.ProcessEnv): ServiceEventsBootstrapDecision {
  if (env.AWS_LAMBDA_FUNCTION_NAME) {
    return { action: 'skip', reason: 'lambda' };
  }
  const raw = env.OTEL_AWS_SERVICE_EVENTS_ENABLED?.trim().toLowerCase();
  const appSignalsEnabled = env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED?.trim().toLowerCase() === 'true';
  if (raw === 'false') {
    return { action: 'skip', reason: 'explicitOff' };
  }
  const explicitOn = raw === 'true';
  if (!explicitOn && !appSignalsEnabled) {
    return { action: 'skip', reason: 'bundledOff' };
  }
  if (explicitOn && !appSignalsEnabled) {
    const logsSet = !!env.OTEL_AWS_OTLP_LOGS_ENDPOINT?.trim();
    const metricsSet = !!env.OTEL_AWS_OTLP_METRICS_ENDPOINT?.trim();
    if (!(logsSet && metricsSet)) {
      return { action: 'skipForceEnabledWithoutEndpoints' };
    }
  }
  return { action: 'init' };
}

export function setAwsDefaultEnvironmentVariables() {
  // The customer's own value, before ADOT's default below: CLOUDWATCH_APM_MODE defaults depend on it.
  const customerOtlpProtocol = process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
  if (!process.env.OTEL_EXPORTER_OTLP_PROTOCOL) {
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/protobuf';
  }
  if (!process.env.OTEL_PROPAGATORS) {
    // Propagators are run in the order they are configured.
    // xray is set after baggage in case xray propagator depends on the result of the baggage header extraction.
    process.env.OTEL_PROPAGATORS = 'baggage,xray,tracecontext';
  }
  if (!process.env.OTEL_NODE_DISABLED_INSTRUMENTATIONS) {
    // Disable the following instrumentations by default
    // This auto-instrumentation for the `fs` module generates many low-value spans. `dns` is similar.
    // https://github.com/open-telemetry/opentelemetry-js-contrib/issues/1344#issuecomment-1618993178
    process.env.OTEL_NODE_DISABLED_INSTRUMENTATIONS = 'fs,dns';
  }

  if (isAgentObservabilityEnabled()) {
    if (!process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS) {
      // Assume users only need aws-sdk, aws-lambda, and our custom GenAI instrumentations,
      // as well as instrumentations that are manually set-up outside of OpenTelemetry.
      process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS = `aws-lambda,aws-sdk,http,undici,${LANGCHAIN_SHORT_NAME},${OPENAI_AGENTS_SHORT_NAME},${VERCEL_AI_SHORT_NAME}`;
    }

    // Set exporter defaults
    if (!process.env.OTEL_TRACES_EXPORTER) {
      process.env.OTEL_TRACES_EXPORTER = 'otlp';
    }
    if (!process.env.OTEL_LOGS_EXPORTER) {
      process.env.OTEL_LOGS_EXPORTER = 'otlp';
    }
    if (!process.env.OTEL_METRICS_EXPORTER) {
      process.env.OTEL_METRICS_EXPORTER = 'awsemf';
    }

    // Set GenAI capture content default
    if (!process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT) {
      process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = 'true';
    }

    // Set sampler default
    if (!process.env.OTEL_TRACES_SAMPLER && !useXraySampler) {
      process.env.OTEL_TRACES_SAMPLER = 'parentbased_always_on';
    }

    // Disable AWS Application Signals by default
    if (!process.env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED) {
      process.env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED = 'false';
    }

    if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
      const region = getAwsRegionFromEnvironment();
      if (region) {
        // The AWS China partition serves these endpoints under a different DNS suffix, so build the
        // default from the region's partition rather than hardcoding amazonaws.com.
        const dnsSuffix = getAwsDnsSuffix(region);

        if (!process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
          process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `https://xray.${region}.${dnsSuffix}/v1/traces`;
        }

        if (!process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT) {
          process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `https://logs.${region}.${dnsSuffix}/v1/logs`;
        }
      } else {
        diag.error(
          'AWS region could not be determined. OTLP endpoints will not be automatically configured. Please set AWS_REGION environment variable or configure OTLP endpoints manually.'
        );
      }
    }

    // No metrics endpoint is defaulted here on purpose. Metrics default to awsemf under agent
    // observability, and pointing OTLP metrics at CloudWatch without being asked would start
    // publishing billable custom metrics to a destination the user never named. Warn instead, so the
    // case where someone opts into OTLP metrics without an endpoint is diagnosable rather than a
    // silent failure loop against upstream's localhost default.
    const metricsExporters = (process.env.OTEL_METRICS_EXPORTER ?? '').split(',').map(exporter => exporter.trim());

    if (
      metricsExporters.includes('otlp') &&
      !process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT &&
      !process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    ) {
      const region = getAwsRegionFromEnvironment();
      const example = region
        ? `https://monitoring.${region}.${getAwsDnsSuffix(region)}/v1/metrics`
        : 'https://monitoring.<region>.amazonaws.com/v1/metrics';

      diag.warn(
        'OTEL_METRICS_EXPORTER includes "otlp" but no metrics endpoint is configured, so metrics will be ' +
          'exported to the default http://localhost:4318/v1/metrics. To send metrics directly to CloudWatch, ' +
          `set OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=${example}`
      );
    }
  }

  // CLOUDWATCH_APM_MODE (Application Signals only): logs the mode and, for dual and v2, defaults the
  // OTLP metrics export (and the v2 traces endpoint) wherever the customer left them unset.
  applyApmModeDefaults(process.env, customerOtlpProtocol);
}
setAwsDefaultEnvironmentVariables();

export const isHttpPingRequest = (request: { url?: string }) => request.url === '/ping';
export const isUndiciPingRequest = (request: { path: string }) => request.path === '/ping';

/**
 * Initialize Dynamic Instrumentation (DI), the on-demand snapshot capture feature.
 *
 * DI is opt-in via OTEL_AWS_DYNAMIC_INSTRUMENTATION_ENABLED (default off) and is not
 * supported in Lambda (no CloudWatch Agent proxy). It runs only on the main thread:
 * the DI manager spawns a Worker, and Node re-runs `--require register` inside the
 * worker's isolated context, so the isMainThread guard prevents recursive spawning.
 *
 * Wrapped in try/catch so a DI initialization failure can never break SDK startup —
 * the SAFETY tenet: DI must never take down the user's application. Exported for testing.
 */
export function initializeDynamicInstrumentation(env: NodeJS.ProcessEnv, resource?: Resource): void {
  try {
    const { isMainThread } = require('worker_threads');
    const diEnabled = (env.OTEL_AWS_DYNAMIC_INSTRUMENTATION_ENABLED ?? 'false').trim().toLowerCase() === 'true';
    const isLambda = !!env.AWS_LAMBDA_FUNCTION_NAME;
    if (isMainThread && diEnabled && !isLambda) {
      const { DynamicInstrumentationManager } = require('./dynamic-instrumentation');
      const diManager = DynamicInstrumentationManager.getInstance();

      // Defer startup to ensure OTel SDK is fully initialized (service name, environment resolved)
      setTimeout(() => {
        diManager.initialize(resource);
      }, 100);
    }
  } catch (diError) {
    diag.error('Failed to initialize Dynamic Instrumentation', diError);
  }
}

/**
 * Shutdown Dynamic Instrumentation (main thread only). Guarded so it never blocks SDK
 * shutdown. Exported for testing.
 */
export function shutdownDynamicInstrumentation(): void {
  try {
    const { isMainThread } = require('worker_threads');
    if (isMainThread) {
      const { DynamicInstrumentationManager } = require('./dynamic-instrumentation');
      const diManager = DynamicInstrumentationManager.getInstance();
      diManager.shutdown();
    }
  } catch {
    // Ignore - DI may not have been initialized
  }
}

export const instrumentationConfigs: InstrumentationConfigMap = {
  '@opentelemetry/instrumentation-aws-lambda': {
    eventContextExtractor: customExtractor,
  },
  '@opentelemetry/instrumentation-aws-sdk': {
    suppressInternalInstrumentation: true,
  },
  '@opentelemetry/instrumentation-mongoose': {
    suppressInternalInstrumentation: true,
  },
  '@opentelemetry/instrumentation-http': {
    // Redact AWS SigV4 credentials (and the upstream defaults) from captured URLs. See
    // REDACTED_QUERY_PARAMS for why the full list must be provided here.
    redactedQueryParams: REDACTED_QUERY_PARAMS,
    ...(isAgentObservabilityEnabled() && {
      ignoreIncomingRequestHook: isHttpPingRequest,
    }),
  },
  ...(isAgentObservabilityEnabled() && {
    '@opentelemetry/instrumentation-undici': {
      ignoreRequestHook: isUndiciPingRequest,
    },
  }),
};
export const instrumentations: Instrumentation[] = getNodeAutoInstrumentations(instrumentationConfigs);

const captureMessageContent = process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT !== 'false';
instrumentations.push(new LangChainInstrumentation({ captureMessageContent }));
instrumentations.push(new OpenAIAgentsInstrumentation({ captureMessageContent }));
instrumentations.push(new VercelAIInstrumentation({ captureMessageContent }));

// Apply instrumentation patches
applyInstrumentationPatches(instrumentations);

const configurator: AwsOpentelemetryConfigurator = new AwsOpentelemetryConfigurator(instrumentations, useXraySampler);
const configuration: Partial<opentelemetry.NodeSDKConfiguration> = configurator.configure();

const sdk: opentelemetry.NodeSDK = new opentelemetry.NodeSDK(configuration);

// The OpenTelemetry Authors code
// We need to copy OpenTelemetry's register.ts file in order to provide the configuration
// created by AwsOpentelemetryConfigurator, which cannot be done by otherwise. In the long term,
// we wish to make contributions to upstream to improve customizability of the Node auto-instrumentation.
try {
  sdk.start();

  // CLOUDWATCH_APM_MODE dual/v2: bind the bundled CloudWatch plugin to the MeterProvider the SDK just
  // registered. No-op in v1.
  bindCloudWatchSpanMetrics();

  diag.info('Setting TraceProvider for instrumentations at the end of initialization');
  for (const instrumentation of instrumentations) {
    instrumentation.setTracerProvider(trace.getTracerProvider());
    // The meter provider is deliberately not set here. `NodeSDK.start()` already binds it to every
    // instrumentation in this same list as its workaround for
    // https://github.com/open-telemetry/opentelemetry-js/issues/3609, and binding it a second time
    // re-runs `_updateMetricInstruments()`, which registers a duplicate observable callback on
    // instruments that are never unregistered. For stateful collectors that is not idempotent:
    // instrumentation-runtime-node's `nodejs.eventloop.utilization` always reported 1, because the
    // second callback measured a zero-length window right after the first one consumed the interval.
    // See https://github.com/aws-observability/aws-otel-js-instrumentation/issues/605.
    if (instrumentation.setLoggerProvider) {
      instrumentation.setLoggerProvider(logs.getLoggerProvider());
    }
  }

  diag.debug(`Environment variable OTEL_PROPAGATORS is set to '${process.env.OTEL_PROPAGATORS}'`);
  diag.debug(`Environment variable OTEL_EXPORTER_OTLP_PROTOCOL is set to '${process.env.OTEL_EXPORTER_OTLP_PROTOCOL}'`);
  diag.info('AWS Distro of OpenTelemetry automatic instrumentation started successfully');

  // Pass the configured SDK Resource so DI can evaluate AttributeFilters against
  // the application's real resource attributes (service.name, deployment.environment,
  // and detector-contributed attributes such as cloud.region, host.name, etc.).
  initializeDynamicInstrumentation(process.env, configuration.resource);

  // Initialize ServiceEvents deep observability instrumentation (main thread only).
  // When the DI manager spawns a Worker, Node re-runs `--require register` inside
  // the worker's isolated V8 context, which would otherwise create a second
  // ServiceEventsInstrumentation + emitter. Python uses threading.Thread (shared
  // module namespace) so this isn't needed there. Keep behaviour aligned.
  try {
    const { isMainThread: serviceeventsIsMainThread } = require('worker_threads');
    const decision = resolveServiceEventsBootstrap(process.env);
    if (serviceeventsIsMainThread && decision.action === 'skipForceEnabledWithoutEndpoints') {
      diag.error(
        'ServiceEvents force-enabled (OTEL_AWS_SERVICE_EVENTS_ENABLED=true) without Application Signals, ' +
          'but OTEL_AWS_OTLP_LOGS_ENDPOINT / OTEL_AWS_OTLP_METRICS_ENDPOINT are unset ' +
          'or empty. Both are required in this mode. Skipping ServiceEvents initialization.'
      );
    } else if (serviceeventsIsMainThread && decision.action === 'init') {
      const { createServiceEventsConfigFromEnv, getServiceEventsInstrumentation } = require('./serviceevents');
      // config.enabled mirrors OTEL_AWS_SERVICE_EVENTS_ENABLED directly; the outer
      // bundling gate above has already decided ServiceEvents should run, so flip
      // the inner flag on regardless of whether the env var was set.
      const serviceeventsConfig = { ...createServiceEventsConfigFromEnv(), enabled: true };
      const serviceevents = getServiceEventsInstrumentation(serviceeventsConfig);
      if (serviceevents) {
        serviceevents.initialize();
      }
    }
  } catch (serviceeventsError) {
    diag.error('Failed to initialize ServiceEvents instrumentation', serviceeventsError);
  }
} catch (error) {
  diag.error(
    'Error initializing AWS Distro of OpenTelemetry SDK. Your application is not instrumented and will not produce telemetry',
    error
  );
}

process.on('SIGTERM', () => {
  // Shut down Dynamic Instrumentation first. It is synchronous (it posts a shutdown
  // message to the worker and returns immediately), so it does not block the
  // ServiceEvents flush or the SDK teardown below.
  shutdownDynamicInstrumentation();

  // Shutdown ServiceEvents (main thread only — matches init-side guard).
  // shutdown() is async (it force-flushes buffered telemetry); await it before
  // tearing down the core SDK so the final window of ServiceEvents data is not
  // dropped on container stop. Failures are swallowed inside shutdown().
  let serviceeventsShutdown: Promise<void> = Promise.resolve();
  try {
    const { isMainThread: isMainServiceEvents } = require('worker_threads');
    if (isMainServiceEvents) {
      const { getServiceEventsInstrumentation } = require('./serviceevents');
      const serviceevents = getServiceEventsInstrumentation();
      if (serviceevents) {
        serviceeventsShutdown = serviceevents.shutdown();
      }
    }
  } catch {
    // Ignore - ServiceEvents may not have been initialized
  }

  void serviceeventsShutdown
    .catch(() => {
      // shutdown() already swallows errors; this is defensive only.
    })
    .then(() =>
      sdk
        .shutdown()
        .then(() => diag.debug('AWS Distro of OpenTelemetry SDK terminated'))
        .catch(error => diag.error('Error terminating AWS Distro of OpenTelemetry SDK', error))
    );
});

// END The OpenTelemetry Authors code

// Respect original `OTEL_TRACES_SAMPLER` as we previously deleted it temporarily for value `xray`
if (useXraySampler) {
  process.env.OTEL_TRACES_SAMPLER = 'xray';
}
