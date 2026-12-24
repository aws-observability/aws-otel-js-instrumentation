// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { diag, DiagLogLevel } from '@opentelemetry/api';
import * as assert from 'assert';
import { describeError, diagLoggerInstalled, info, notice, warn } from '../src/internal/report';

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

describe('report', () => {
  afterEach(() => diag.disable());

  it('writes warnings to stderr when no diag logger is installed (preload)', () => {
    diag.disable();
    assert.strictEqual(diagLoggerInstalled(), false);
    assert.deepStrictEqual(
      captureStderr(() => warn('[span-metrics] hello')),
      ['[span-metrics] hello\n']
    );
  });

  it('routes warnings to diag, without a duplicate stderr line, once a logger is installed', () => {
    const seen: string[] = [];
    const noop = () => {};
    diag.setLogger(
      { error: noop, warn: (m: string) => seen.push(m), info: noop, debug: noop, verbose: noop },
      DiagLogLevel.WARN
    );
    assert.strictEqual(diagLoggerInstalled(), true);
    assert.deepStrictEqual(
      captureStderr(() => warn('[span-metrics] hello')),
      []
    );
    assert.deepStrictEqual(seen, ['[span-metrics] hello']);
  });

  for (const level of ['error', 'none', ' NONE ']) {
    it(`keeps the stderr fallback silent with OTEL_LOG_LEVEL=${JSON.stringify(level)} (below WARN)`, () => {
      diag.disable();
      const prev = process.env.OTEL_LOG_LEVEL;
      process.env.OTEL_LOG_LEVEL = level;
      try {
        assert.deepStrictEqual(
          captureStderr(() => warn('[span-metrics] hello')),
          []
        );
      } finally {
        if (prev === undefined) delete process.env.OTEL_LOG_LEVEL;
        else process.env.OTEL_LOG_LEVEL = prev;
      }
    });
  }

  for (const level of ['warn', 'info', 'debug', 'all', 'bogus']) {
    it(`prints the stderr fallback with OTEL_LOG_LEVEL=${level} (WARN or above, or unrecognized)`, () => {
      diag.disable();
      const prev = process.env.OTEL_LOG_LEVEL;
      process.env.OTEL_LOG_LEVEL = level;
      try {
        assert.deepStrictEqual(
          captureStderr(() => warn('[span-metrics] hello')),
          ['[span-metrics] hello\n']
        );
      } finally {
        if (prev === undefined) delete process.env.OTEL_LOG_LEVEL;
        else process.env.OTEL_LOG_LEVEL = prev;
      }
    });
  }

  it('keeps notices (user-chosen states) on diag only: never stderr, visible to a logger at WARN', () => {
    diag.disable();
    assert.deepStrictEqual(
      captureStderr(() => notice('[span-metrics] trace export is disabled')),
      []
    );
    const seen: string[] = [];
    const noop = () => {};
    diag.setLogger(
      { error: noop, warn: (m: string) => seen.push(m), info: noop, debug: noop, verbose: noop },
      DiagLogLevel.WARN
    );
    assert.deepStrictEqual(
      captureStderr(() => notice('[span-metrics] trace export is disabled')),
      []
    );
    assert.deepStrictEqual(seen, ['[span-metrics] trace export is disabled']);
  });

  it('keeps info on diag only (no default stderr noise)', () => {
    diag.disable();
    assert.deepStrictEqual(
      captureStderr(() => info('[span-metrics] active')),
      []
    );
  });

  it('describes any thrown value without throwing', () => {
    assert.strictEqual(describeError(new Error('boom')), 'boom');
    assert.strictEqual(describeError('text'), 'text');
    assert.strictEqual(describeError(Object.create(null)), '(unprintable error)');
  });
});
