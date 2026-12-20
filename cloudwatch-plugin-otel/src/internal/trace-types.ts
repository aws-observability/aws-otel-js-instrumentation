// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// The trace SDK shapes this package uses, declared structurally on @opentelemetry/api only. The
// package takes its trace SDK from the app at runtime (@opentelemetry/sdk-trace-base 2.x or
// @opentelemetry/sdk-trace 3.x), so its published types must not name either package. These are
// the subsets the code reads, and both SDKs' own Sampler / SpanProcessor / ReadableSpan types are
// assignable to them (and ours to theirs).
import type {
  Attributes,
  AttributeValue,
  Context,
  HrTime,
  Link,
  SpanKind,
  SpanStatus,
  TraceState,
} from '@opentelemetry/api';

// SamplingDecision values: NOT_RECORD = 0, RECORD = 1, RECORD_AND_SAMPLED = 2 (identical in both SDKs).
export type SamplingDecisionLike = 0 | 1 | 2;

export interface SamplingResultLike {
  decision: SamplingDecisionLike;
  attributes?: Readonly<Attributes>;
  traceState?: TraceState;
}

export interface SamplerLike {
  shouldSample(
    context: Context,
    traceId: string,
    spanName: string,
    spanKind: SpanKind,
    attributes: Attributes,
    links: Link[]
  ): SamplingResultLike;
  toString(): string;
}

// What SpanMetricsProcessor.onStart touches on a started span.
export interface SpanLike {
  setAttribute(key: string, value: AttributeValue): unknown;
}

// What the attribute builder and SpanMetricsProcessor.onEnd read from an ended span.
export interface ReadableSpanLike {
  readonly name: string;
  readonly kind: SpanKind;
  readonly status: SpanStatus;
  readonly attributes: Attributes;
  readonly duration: HrTime;
}

export interface SpanProcessorLike {
  onStart(span: SpanLike, parentContext: Context): void;
  onEnd(span: ReadableSpanLike): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface SpanExporterLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export(spans: any[], resultCallback: (result: any) => void): void;
  shutdown(): Promise<void>;
}
