// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// The globals the host's SDK registered, read without going through this package's own copy of
// @opentelemetry/api.
//
// The plugin can run with a different api copy from the SDK, for example from a Lambda layer
// (NODE_PATH) next to an application that ships its own. The api's getters ignore a global that an
// older minor version registered: a 1.10 copy reads the MeterProvider that a 1.9 copy registered as
// the no-op provider, and its diag drops messages. The registry holds the same objects the SDK's api
// copy reads. Only methods that every 1.x version has are called on them: getMeter() and the
// instruments it returns, and the DiagLogger methods.
//
// LOAD SAFETY: type-only imports (erased), and nothing here throws.
import type { DiagLogger, MeterProvider } from '@opentelemetry/api';

interface Registry {
  diag?: DiagLogger;
  metrics?: MeterProvider;
  trace?: unknown;
}

// CW-PLUGIN-WORKAROUND(retire-when: the plugin can no longer run with an @opentelemetry/api copy other than the SDK's)
const API_GLOBAL = Symbol.for('opentelemetry.js.api.1');

export function registeredGlobal<K extends keyof Registry>(name: K): Registry[K] {
  try {
    const registry = (globalThis as Record<symbol, Registry | null | undefined>)[API_GLOBAL];
    return registry === undefined || registry === null ? undefined : registry[name];
  } catch {
    return undefined;
  }
}
