// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { Context, Link, SpanAttributes, SpanKind } from '@opentelemetry/api';
import { info } from './internal/report';
import type { SamplerLike as Sampler, SamplingResultLike as SamplingResult } from './internal/trace-types';

// SamplingDecision values (NOT_RECORD = 0, RECORD = 1), fixed by the OpenTelemetry SDK contract and
// identical in sdk-trace-base 2.x and sdk-trace 3.x. Local constants, so no trace SDK is loaded here.
const NOT_RECORD = 0;
const RECORD = 1;

/**
 * Wraps the configured sampler and turns NOT_RECORD (DROP) decisions into RECORD (RECORD_ONLY).
 * Spans the delegate would drop are still recorded, so {@link SpanMetricsProcessor.onEnd} sees them,
 * but they are not exported, so trace volume still honors the configured sampling rate.
 *
 * Behavior is frozen by the OpenTelemetry spec (AlwaysRecord). It is defined here, against the
 * structural Sampler shape, rather than imported (`createAlwaysRecordSampler` exists only in
 * `@opentelemetry/sdk-trace`), so it works with whichever trace SDK the app uses.
 */
export class AlwaysRecordSampler implements Sampler {
  private readonly rootSampler: Sampler;

  static create(rootSampler: Sampler): AlwaysRecordSampler {
    info(
      `Span metrics: sampler wrapped (${rootSampler.toString()}); metrics reflect 100% of spans ` +
        'while span export honors the configured sampling rate'
    );
    return new AlwaysRecordSampler(rootSampler);
  }

  private constructor(rootSampler: Sampler) {
    if (rootSampler == null) {
      throw new Error('rootSampler is null/undefined. It must be provided');
    }
    this.rootSampler = rootSampler;
  }

  shouldSample(
    context: Context,
    traceId: string,
    spanName: string,
    spanKind: SpanKind,
    attributes: SpanAttributes,
    links: Link[]
  ): SamplingResult {
    const result: SamplingResult = this.rootSampler.shouldSample(
      context,
      traceId,
      spanName,
      spanKind,
      attributes,
      links
    );
    if (result.decision === NOT_RECORD) {
      return {
        decision: RECORD,
        attributes: result.attributes,
        traceState: result.traceState,
      };
    }
    return result;
  }

  toString(): string {
    return `AlwaysRecordSampler{${this.rootSampler.toString()}}`;
  }
}
