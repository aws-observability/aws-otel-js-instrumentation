// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// The `--import @aws/cloudwatch-plugin-otel/register` entry's work, as a guard like ../register:
// register.mjs imports this file statically (so bundlers include it), and everything runs inside the
// try. It runs the CommonJS register (which patches the CommonJS sdk-node instance, as `--require`
// does), then patches the ESM instance of the same sdk-node synchronously (./esm).
/* eslint-disable @typescript-eslint/no-var-requires */
try {
  require('../register');
  require('./esm').attachEsm();
} catch (e) {
  try {
    require('./report').initializationFailed(e);
  } catch {
    // nowhere to report; never crash the host
  }
}
