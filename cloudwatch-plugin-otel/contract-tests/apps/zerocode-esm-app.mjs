// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Mode 1 (zero-code), ESM app: the entry is an ES module with NO OpenTelemetry code, started with
// the --import chain (our register.mjs, then auto-instrumentations-node/register). The shared
// workload is the compiled CommonJS one, so express/http are still loaded through require() and
// instrumented without an ESM loader hook (that is an instrumentation concern, not this hook's).
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runWorkload } = require('../../build/contract-tests/apps/workload.js');

void runWorkload();
