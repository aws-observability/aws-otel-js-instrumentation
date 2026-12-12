// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as assert from 'assert';
import {
  AlwaysOnSampler,
  InMemorySpanExporter,
  Sampler,
  SamplingDecision,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { AlwaysRecordSampler } from '../src/always-record-sampler';
import { withSpanMetrics } from '../src/span-metrics';
import { SpanMetricsProcessor } from '../src/span-metrics-processor';
import * as index from '../src/index';
import {
  disableAutoConfiguration,
  HOST_AWARE_REGISTER_KEY,
  HOST_MANAGED_KEY,
  isAutoConfigurationDisabled,
  isRecordForcingSampler,
  RECORD_FORCING_SAMPLER_KEY,
  resetHostWiringForTest,
} from '../src/internal/host-wiring';

// A record-forcing sampler from "another package copy": only the shared Symbol.for brand ties it to
// ours, exactly as a host distribution's own sampler or a second copy of this package would.
function foreignRecordForcingSampler(): Sampler {
  return {
    [Symbol.for('aws.otel.sampler.records_all_spans')]: true,
    shouldSample: () => ({ decision: SamplingDecision.RECORD }),
    toString: () => 'HostAlwaysRecordSampler{AlwaysOnSampler}',
  } as unknown as Sampler;
}

describe('host wiring', () => {
  afterEach(() => resetHostWiringForTest());

  it('uses process-global Symbol.for keys, so every package copy sees the same state', () => {
    assert.strictEqual(HOST_MANAGED_KEY, Symbol.for('aws.cloudwatch.plugin.otel.host_managed'));
    assert.strictEqual(RECORD_FORCING_SAMPLER_KEY, Symbol.for('aws.otel.sampler.records_all_spans'));
    assert.strictEqual(HOST_AWARE_REGISTER_KEY, Symbol.for('aws.cloudwatch.plugin.otel.host_aware_register'));
  });

  it('disableAutoConfiguration() sets the global claim; reset clears it', () => {
    assert.strictEqual(isAutoConfigurationDisabled(), false);
    disableAutoConfiguration();
    assert.strictEqual(isAutoConfigurationDisabled(), true);
    assert.strictEqual((globalThis as Record<symbol, unknown>)[HOST_MANAGED_KEY], true);
    resetHostWiringForTest();
    assert.strictEqual(isAutoConfigurationDisabled(), false);
  });

  it('honors a claim made by another copy (only the global key is shared)', () => {
    (globalThis as Record<symbol, unknown>)[Symbol.for('aws.cloudwatch.plugin.otel.host_managed')] = true;
    assert.strictEqual(isAutoConfigurationDisabled(), true);
  });

  it('is exported from the package entry point', () => {
    assert.strictEqual(index.disableAutoConfiguration, disableAutoConfiguration);
    assert.strictEqual(index.isRecordForcingSampler, isRecordForcingSampler);
    assert.strictEqual(index.RECORD_FORCING_SAMPLER_KEY, RECORD_FORCING_SAMPLER_KEY);
    assert.strictEqual(index.HOST_AWARE_REGISTER_KEY, HOST_AWARE_REGISTER_KEY);
  });

  describe('isRecordForcingSampler', () => {
    it('recognizes this package sampler by its brand', () => {
      const sampler = AlwaysRecordSampler.create(new AlwaysOnSampler());
      assert.strictEqual(sampler[RECORD_FORCING_SAMPLER_KEY], true);
      assert.strictEqual(isRecordForcingSampler(sampler), true);
    });

    it('recognizes a branded sampler from another copy', () => {
      assert.strictEqual(isRecordForcingSampler(foreignRecordForcingSampler()), true);
    });

    it('rejects unbranded samplers and non-objects', () => {
      assert.strictEqual(isRecordForcingSampler(new AlwaysOnSampler()), false);
      assert.strictEqual(isRecordForcingSampler({ toString: () => 'AlwaysRecordSampler{x}' }), false);
      assert.strictEqual(isRecordForcingSampler(undefined), false);
      assert.strictEqual(isRecordForcingSampler(null), false);
      assert.strictEqual(isRecordForcingSampler('AlwaysRecordSampler'), false);
    });

    it('treats a throwing brand lookup as not record-forcing', () => {
      const hostile = new Proxy(
        {},
        {
          get() {
            throw new Error('boom');
          },
        }
      );
      assert.strictEqual(isRecordForcingSampler(hostile), false);
    });
  });

  describe('withSpanMetrics', () => {
    it('returns the config unchanged when the host claimed the wiring', () => {
      disableAutoConfiguration();
      const sampler = new AlwaysOnSampler();
      const processor = new SimpleSpanProcessor(new InMemorySpanExporter());
      const config = { sampler, spanProcessors: [processor] };
      const result = withSpanMetrics(config);
      assert.strictEqual(result, config);
      assert.strictEqual(result.sampler, sampler);
      assert.deepStrictEqual(result.spanProcessors, [processor]);
    });

    it('does not wrap a sampler that already records every span', () => {
      const host = foreignRecordForcingSampler();
      const result = withSpanMetrics({
        sampler: host,
        spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())],
      });
      assert.strictEqual(result.sampler, host);
      assert.strictEqual(result.spanProcessors!.filter(p => p instanceof SpanMetricsProcessor).length, 1);
    });

    it('still wraps an ordinary sampler', () => {
      const result = withSpanMetrics({
        sampler: new AlwaysOnSampler(),
        spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())],
      });
      assert.ok(result.sampler instanceof AlwaysRecordSampler);
    });
  });
});
