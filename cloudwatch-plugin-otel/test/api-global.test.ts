// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as assert from 'assert';
import { diag, metrics } from '@opentelemetry/api';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { registeredGlobal } from '../src/internal/api-global';
import * as holder from '../src/internal/open-telemetry-holder';
import { warn } from '../src/internal/report';
import { withSpanMetrics } from '../src/span-metrics';
import { resolveEnvSampler } from '../src/internal/env-sampler';
import { AlwaysRecordSampler } from '../src/always-record-sampler';

// The SDK can register its globals through another copy of @opentelemetry/api than the one this
// package resolves (a Lambda layer next to the function's own node_modules). That copy is simulated
// by a registry entry with an older minor version: this package's api then ignores it.
const API_GLOBAL = Symbol.for('opentelemetry.js.api.1');

function withOlderApiRegistry(entries: Record<string, unknown>, fn: () => void): void {
  const g = globalThis as any;
  const saved = g[API_GLOBAL];
  g[API_GLOBAL] = Object.assign({ version: '1.0.0' }, entries);
  try {
    fn();
  } finally {
    g[API_GLOBAL] = saved;
  }
}

function captureStderr(fn: () => void): string[] {
  const writes: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: any) => writes.push(String(chunk)) > 0) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return writes;
}

describe('globals registered through another @opentelemetry/api copy', () => {
  afterEach(() => {
    holder.resetForTest();
    metrics.disable();
    diag.disable();
  });

  it('reads nothing when no registry exists', () => {
    withOlderApiRegistry({}, () => {
      assert.strictEqual(registeredGlobal('metrics'), undefined);
    });
  });

  it('meters into the MeterProvider that the other copy registered', () => {
    const provider = new MeterProvider();
    withOlderApiRegistry({ metrics: provider }, () => {
      // Precondition: this package's own api does not see it.
      assert.notStrictEqual(metrics.getMeterProvider(), provider);
      assert.strictEqual(holder.get(), provider);
      assert.strictEqual(holder.hasProvider(), true);
    });
  });

  it("treats the other copy's no-op MeterProvider as unusable", () => {
    // The api's no-op instruments, as another copy defines them: a distinct class of the same name.
    class NoopCounterMetric {
      add(): void {}
    }
    const otherNoop = { getMeter: () => ({ createCounter: () => new NoopCounterMetric() }) };
    withOlderApiRegistry({ metrics: otherNoop }, () => {
      assert.strictEqual(holder.hasProvider(), false);
    });
  });

  it("sends warnings to the other copy's diag logger, without a stderr line", () => {
    const seen: string[] = [];
    const logger = { warn: (m: string) => seen.push(m), info: () => {} };
    withOlderApiRegistry({ diag: logger }, () => {
      assert.deepStrictEqual(
        captureStderr(() => warn('[span-metrics] hello')),
        []
      );
    });
    assert.deepStrictEqual(seen, ['[span-metrics] hello']);
  });

  it("sends every module's diag-only messages to the other copy's diag logger", () => {
    const seen: string[] = [];
    const logger = { warn: (m: string) => seen.push(`warn ${m}`), info: (m: string) => seen.push(`info ${m}`) };
    const prev = [process.env.OTEL_TRACES_SAMPLER, process.env.OTEL_TRACES_SAMPLER_ARG];
    process.env.OTEL_TRACES_SAMPLER = 'traceidratio';
    process.env.OTEL_TRACES_SAMPLER_ARG = '7';
    try {
      withOlderApiRegistry({ diag: logger }, () => {
        withSpanMetrics({}); // no trace output: span-metrics.ts
        AlwaysRecordSampler.create(resolveEnvSampler()!); // env-sampler.ts, always-record-sampler.ts
      });
    } finally {
      [process.env.OTEL_TRACES_SAMPLER, process.env.OTEL_TRACES_SAMPLER_ARG] = prev;
      if (prev[0] === undefined) delete process.env.OTEL_TRACES_SAMPLER;
      if (prev[1] === undefined) delete process.env.OTEL_TRACES_SAMPLER_ARG;
    }
    assert.ok(seen[0].startsWith('warn [span-metrics] no traceExporter/spanProcessors'), seen[0]);
    assert.ok(seen[1].startsWith('warn [span-metrics] OTEL_TRACES_SAMPLER_ARG=7 is out of range'), seen[1]);
    assert.ok(seen[2].startsWith('info Span metrics: sampler wrapped'), seen[2]);
  });
});
