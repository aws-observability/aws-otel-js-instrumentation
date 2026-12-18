// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { diag } from '@opentelemetry/api';

/**
 * CLOUDWATCH_APM_MODE selects which request metrics ADOT emits when Application Signals is enabled
 * (outside AWS Lambda):
 *
 * - `v1` (default, also for an unset or invalid value): the Application Signals metrics only, exactly
 *   as before this setting existed.
 * - `dual`: the Application Signals metrics, plus the OpenTelemetry span metrics
 *   (`traces.span.metrics.*`) of the bundled CloudWatch plugin, exported by the standard OTLP metrics
 *   exporter.
 * - `v2`: only the span metrics. No AwsSpanMetricsProcessor and no Application Signals metrics
 *   exporter. The record-forcing sampler and the aws.* span attributes stay.
 */
export enum CloudWatchApmMode {
  V1 = 'v1',
  DUAL = 'dual',
  V2 = 'v2',
}

export const CLOUDWATCH_APM_MODE_CONFIG = 'CLOUDWATCH_APM_MODE';

// Defaults for dual and v2: the CloudWatch agent's OTLP/HTTP receiver.
export const DEFAULT_SPAN_METRICS_ENDPOINT = 'http://localhost:4318/v1/metrics';
export const DEFAULT_V2_TRACES_ENDPOINT = 'http://localhost:4318/v1/traces';

const HTTP_PROTOBUF = 'http/protobuf';

type Env = Record<string, string | undefined>;

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

// The same test as AwsOpentelemetryConfigurator.isApplicationSignalsEnabled (no trimming), so the mode
// is never applied while the configurator treats Application Signals as off.
function isApplicationSignalsEnabled(env: Env): boolean {
  return (env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED ?? '').toLowerCase() === 'true';
}

function isLambda(env: Env): boolean {
  return env.AWS_LAMBDA_FUNCTION_NAME !== undefined;
}

/** Parses a CLOUDWATCH_APM_MODE value. Unset or blank is v1; an unknown value is undefined. */
export function parseApmMode(value: string | undefined): CloudWatchApmMode | undefined {
  if (!isSet(value)) {
    return CloudWatchApmMode.V1;
  }
  switch (value.trim().toLowerCase()) {
    case CloudWatchApmMode.V1:
      return CloudWatchApmMode.V1;
    case CloudWatchApmMode.DUAL:
      return CloudWatchApmMode.DUAL;
    case CloudWatchApmMode.V2:
      return CloudWatchApmMode.V2;
    default:
      return undefined;
  }
}

/**
 * The mode in effect: v1 unless Application Signals is enabled outside Lambda; an invalid value is
 * v1. Does not log, so it can be called from every place that needs the mode.
 */
export function resolveApmMode(env: Env = process.env): CloudWatchApmMode {
  if (!isApplicationSignalsEnabled(env) || isLambda(env)) {
    return CloudWatchApmMode.V1;
  }
  return parseApmMode(env[CLOUDWATCH_APM_MODE_CONFIG]) ?? CloudWatchApmMode.V1;
}

/** Whether a mode emits the Application Signals metrics (AwsSpanMetricsProcessor). */
export function emitsApplicationSignalsMetrics(mode: CloudWatchApmMode): boolean {
  return mode !== CloudWatchApmMode.V2;
}

/** Whether a mode emits the CloudWatch plugin span metrics. */
export function emitsSpanMetrics(mode: CloudWatchApmMode): boolean {
  return mode !== CloudWatchApmMode.V1;
}

/**
 * Resolves the mode once at startup, logs it, and sets the dual/v2 export defaults. Called by
 * register before anything reads the exporter environment variables.
 *
 * Every default is applied only when the customer left the setting (and, for endpoints, the generic
 * OTEL_EXPORTER_OTLP_ENDPOINT) unset; a blank value counts as unset. `customerOtlpProtocol` is the
 * customer's OTEL_EXPORTER_OTLP_PROTOCOL from before ADOT applied its own `http/protobuf` default.
 */
export function applyApmModeDefaults(env: Env, customerOtlpProtocol: string | undefined): CloudWatchApmMode {
  if (!isApplicationSignalsEnabled(env)) {
    return CloudWatchApmMode.V1;
  }
  const rawMode = env[CLOUDWATCH_APM_MODE_CONFIG];
  if (isLambda(env)) {
    if (isSet(rawMode)) {
      diag.info(`${CLOUDWATCH_APM_MODE_CONFIG} is ignored on AWS Lambda; Lambda behavior is unchanged.`);
    }
    return CloudWatchApmMode.V1;
  }

  let mode = parseApmMode(rawMode);
  if (mode === undefined) {
    diag.warn(`Invalid ${CLOUDWATCH_APM_MODE_CONFIG} value "${rawMode}"; expected v1, dual or v2. Using v1.`);
    mode = CloudWatchApmMode.V1;
  }
  diag.info(`CloudWatch APM mode: ${mode}`);

  if (!emitsSpanMetrics(mode)) {
    return mode;
  }

  const genericEndpointSet = isSet(env.OTEL_EXPORTER_OTLP_ENDPOINT);

  if (!isSet(env.OTEL_METRICS_EXPORTER)) {
    env.OTEL_METRICS_EXPORTER = 'otlp';
  }

  let metricsProtocol = isSet(env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL)
    ? env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL.trim()
    : isSet(customerOtlpProtocol)
    ? customerOtlpProtocol.trim()
    : undefined;
  if (metricsProtocol === undefined) {
    metricsProtocol = HTTP_PROTOBUF;
    env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = metricsProtocol;
  }
  // The :4318 default is an OTLP/HTTP endpoint; with another protocol the exporter's own default
  // endpoint applies instead.
  if (metricsProtocol === HTTP_PROTOBUF && !isSet(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT) && !genericEndpointSet) {
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = DEFAULT_SPAN_METRICS_ENDPOINT;
  }

  if (mode === CloudWatchApmMode.V2) {
    // The same URL is upstream's default for OTLP/HTTP traces; setting it makes the v2 destination
    // explicit. Only for http/protobuf, for the same reason as the metrics endpoint.
    const tracesProtocol = isSet(env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL)
      ? env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL.trim()
      : isSet(customerOtlpProtocol)
      ? customerOtlpProtocol.trim()
      : HTTP_PROTOBUF;
    if (tracesProtocol === HTTP_PROTOBUF && !isSet(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) && !genericEndpointSet) {
      env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = DEFAULT_V2_TRACES_ENDPOINT;
    }
  }
  return mode;
}
