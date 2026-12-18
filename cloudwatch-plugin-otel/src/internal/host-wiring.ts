// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Coordination with a host distribution (for example the AWS Distro for OpenTelemetry JavaScript,
// which bundles this package and wires the span processor itself).
//
// The state lives on globalThis under Symbol.for() keys, not in module variables: a host's bundled
// copy and a standalone copy loaded with --require are different module instances (they may even be
// different versions in different node_modules trees), and both must see the same decision.
//
// LOAD SAFETY: this module has no dependencies, so register.ts may import it statically.

/** Set by a host distribution that registers the span metrics processor itself. */
export const HOST_MANAGED_KEY: unique symbol = Symbol.for('aws.cloudwatch.plugin.otel.host_managed');

/**
 * Brand of a sampler that already turns DROP into RECORD_ONLY, so every span is recorded. Shared by
 * this package's AlwaysRecordSampler and the host's own record-forcing sampler. A brand rather than
 * an instanceof or class-name check: it works across package copies and survives minification.
 */
export const RECORD_FORCING_SAMPLER_KEY: unique symbol = Symbol.for('aws.otel.sampler.records_all_spans');

/**
 * Marks the NodeSDK subclass the zero-code register installs, so a host can tell this version
 * (which honors {@link HOST_MANAGED_KEY}) from older ones (which do not).
 */
export const HOST_AWARE_REGISTER_KEY: unique symbol = Symbol.for('aws.cloudwatch.plugin.otel.host_aware_register');

type GlobalWithFlags = typeof globalThis & { [HOST_MANAGED_KEY]?: boolean };

/**
 * Called by a host distribution that registers {@link SpanMetricsProcessor} itself. After this, the
 * zero-code register hook and withSpanMetrics() of every copy of this package leave the SDK alone,
 * so there is exactly one span metrics processor and one record-forcing sampler. Call it before the
 * host constructs its NodeSDK.
 */
export function disableAutoConfiguration(): void {
  (globalThis as GlobalWithFlags)[HOST_MANAGED_KEY] = true;
}

/** Whether a host distribution has taken over the wiring (see {@link disableAutoConfiguration}). */
export function isAutoConfigurationDisabled(): boolean {
  return (globalThis as GlobalWithFlags)[HOST_MANAGED_KEY] === true;
}

/** Whether a sampler already records every span (carries {@link RECORD_FORCING_SAMPLER_KEY}). */
export function isRecordForcingSampler(sampler: unknown): boolean {
  if (sampler === null || (typeof sampler !== 'object' && typeof sampler !== 'function')) {
    return false;
  }
  try {
    return (sampler as Record<symbol, unknown>)[RECORD_FORCING_SAMPLER_KEY] === true;
  } catch {
    return false;
  }
}

/** Log line for a hook that stands down because the host owns the wiring. */
export const HOST_MANAGED_MESSAGE =
  'Span metrics: wired by the host distribution; this copy of @aws/cloudwatch-plugin-otel adds no ' +
  'span processor and does not wrap the sampler';

/** Test-only: forget a host's claim. */
export function resetHostWiringForTest(): void {
  delete (globalThis as GlobalWithFlags)[HOST_MANAGED_KEY];
}
