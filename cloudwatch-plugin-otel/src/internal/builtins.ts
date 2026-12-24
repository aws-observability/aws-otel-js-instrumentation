// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Node built-ins, required on first use rather than at module load. A bundle in ESM format (e.g.
// esbuild --format=esm) replaces `require` with a shim that throws for every module it did not
// bundle, built-ins included, so a top-level require of one would crash the importing module at
// load. Calls happen inside functions that run under a try.
/* eslint-disable @typescript-eslint/no-var-requires */

export const fs = (): typeof import('fs') => require('fs');

export const path = (): typeof import('path') => require('path');

export const url = (): typeof import('url') => require('url');

// A require function that resolves from `base`: a file, or a directory ending in a path separator.
// Calling it (rather than `require(<expression>)` or `require.resolve(<expression>)`) keeps the
// lookups of the app's own OpenTelemetry packages out of bundlers' static analysis, so webpack
// reports no "Critical dependency" for them.
export function requireFrom(base: string): NodeRequire {
  return require('module').createRequire(base);
}
