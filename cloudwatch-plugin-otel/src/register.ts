// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Mode 1 (zero-code) entry: `--require @aws/cloudwatch-plugin-otel/register`, loaded BEFORE
// @opentelemetry/auto-instrumentations-node/register. The implementation is ./internal/register-main.
//
// LOAD SAFETY: this file is loaded process-wide (often through NODE_OPTIONS), so it must never crash
// the host. It is only a guard: nothing that can fail runs outside the try, so anything that fails while loading
// the implementation (including a bundler's require shim that throws for Node built-ins) becomes one
// line instead of an exception.
/* eslint-disable @typescript-eslint/no-var-requires */
try {
  require('./internal/register-main').register();
} catch (e) {
  try {
    require('./internal/report').initializationFailed(e);
  } catch {
    // nowhere to report; never crash the host
  }
}

// A module, as before, so `import * as r from '@aws/cloudwatch-plugin-otel/register'` type-checks.
export {};
