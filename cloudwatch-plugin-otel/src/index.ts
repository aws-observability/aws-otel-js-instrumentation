// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

export { SpanMetricsProcessor } from './span-metrics-processor';
export { AlwaysRecordSampler } from './always-record-sampler';
export { buildAttributes } from './span-metrics-attributes-builder';
export { bind, withSpanMetrics } from './span-metrics';
export { SCHEMA_VERSION, LIB_VERSION } from './identity';
export {
  disableAutoConfiguration,
  isRecordForcingSampler,
  HOST_AWARE_REGISTER_KEY,
  RECORD_FORCING_SAMPLER_KEY,
} from './internal/host-wiring';
