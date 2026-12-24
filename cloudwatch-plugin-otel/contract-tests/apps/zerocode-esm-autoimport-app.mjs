// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Mode 1 (zero-code), ESM app that starts the SDK itself by importing auto-instrumentations-node's
// register (on auto-instrumentations-node >= 0.82 that is its ESM entry, which uses sdk-node's ESM
// build), run with ONLY `--require @aws/cloudwatch-plugin-otel/register`: no --import flag at all.
import '@opentelemetry/auto-instrumentations-node/register';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runWorkload } = require('../../build/contract-tests/apps/workload.js');

void runWorkload();
