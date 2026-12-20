// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Mode 1 (zero-code), ESM entry: `--import @aws/cloudwatch-plugin-otel/register`, loaded BEFORE
// `--import @opentelemetry/auto-instrumentations-node/register`. Hand-written because the package
// builds as CommonJS. The package exports it under the `module-sync` condition (Node.js 20.19+ and
// 22.12+). Older versions load the CommonJS register for `--import`, as before: Node.js 18 does not
// wait for one --import entry before evaluating the next, and this ES module entry can lose that
// race against the SDK's register. The work, including all error handling, is in a CommonJS guard
// that never throws. Node has no `require` in an ES module, so the guard is loaded through
// createRequire, synchronously. Bundlers see a literal path either way (esbuild defines `require`;
// webpack follows createRequire).
import { createRequire } from 'node:module';

try {
  if (typeof require === 'function') require('./build/src/internal/register-esm.js');
  else createRequire(import.meta.url)('./build/src/internal/register-esm.js');
} catch (e) {
  try {
    const level = (process.env.OTEL_LOG_LEVEL ?? '').trim().toUpperCase();
    if (level !== 'NONE' && level !== 'ERROR') {
      const detail = (e instanceof Error ? e.message : String(e)).split('\n')[0];
      process.stderr.write(
        `[span-metrics] initialization failed (${detail}); span metrics are DISABLED. Traces continue with upstream behavior.\n`
      );
    }
  } catch {
    // never crash the host
  }
}
