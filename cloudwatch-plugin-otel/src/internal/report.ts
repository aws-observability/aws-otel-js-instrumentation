// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Two channels for the extension's own messages:
//   - warn(): plugin FAILURES (could not attach, unsupported layout, started too late, ...). diag
//     alone is invisible until a DiagLogger is installed, and at preload (--require/--import) none
//     is, so these go to diag when a logger is installed (respecting its level, no duplicate line),
//     else straight to stderr, unless OTEL_LOG_LEVEL is below WARN (error or none).
//   - notice() and info(): diag only, at warn and info level: states the user chose (trace export
//     turned off), configuration warnings, per-span failures. A deliberate configuration adds no
//     stderr line of ours (a host's console diag logger may print it, as it did in 0.1.1).
// Every module logs through these, so its messages reach the host's logger even when that was
// installed through another @opentelemetry/api copy.
//
// LOAD SAFETY: imported statically by the register entry, so no OpenTelemetry imports, and nothing
// here may throw.

import type { DiagLogger } from '@opentelemetry/api';
import { registeredGlobal } from './api-global';

// The DiagLogger the host installed, if any (see ./api-global: it may sit in another api copy, which
// this package's own `diag` would not reach). Present only while a logger is set: setLogger registers
// it, already filtered to the chosen level, and disable() removes it.
function hostDiag(): DiagLogger | undefined {
  return registeredGlobal('diag');
}

export function diagLoggerInstalled(): boolean {
  return hostDiag() !== undefined;
}

// A diag-only message: to the host's logger when one is installed, else to this package's own
// `diag` (where nothing is installed, so it goes nowhere unless replaced, e.g. stubbed in a test).
function toDiag(level: 'warn' | 'info', message: string, args: unknown[]): void {
  try {
    const logger = hostDiag();
    if (logger !== undefined) {
      logger[level](message, ...args);
    } else {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require('@opentelemetry/api').diag[level](message, ...args);
    }
  } catch {
    // api unavailable, or a throwing logger: never reach the caller
  }
}

// OTEL_LOG_LEVEL values below WARN; unset or any other value (default WARN) lets warnings print.
const QUIET_LEVELS = ['NONE', 'ERROR'];

function stderrAllowed(): boolean {
  const level = (process.env.OTEL_LOG_LEVEL ?? '').trim().toUpperCase();
  return !QUIET_LEVELS.includes(level);
}

export function warn(message: string): void {
  const logger = hostDiag();
  if (logger !== undefined) {
    try {
      logger.warn(message);
      return;
    } catch {
      // fall through to stderr
    }
  }
  try {
    if (stderrAllowed()) {
      process.stderr.write(`${message}\n`);
    }
  } catch {
    // nowhere left to report
  }
}

export function notice(message: string, ...args: unknown[]): void {
  toDiag('warn', message, args);
}

// Informational lines stay on diag (visible with OTEL_LOG_LEVEL=info), never on stderr by default.
export function info(message: string, ...args: unknown[]): void {
  toDiag('info', message, args);
}

// The first line of an error's message, for one-line reports (a MODULE_NOT_FOUND message goes on
// with its require stack). String(e) can itself throw (e.g. a thrown null-prototype object); never
// let reporting re-throw.
export function describeError(e: unknown): string {
  try {
    return (e instanceof Error ? e.message : String(e)).split('\n')[0];
  } catch {
    return '(unprintable error)';
  }
}

// The entry guards' line, when loading the register itself failed.
export function initializationFailed(e: unknown): void {
  warn(
    `[span-metrics] initialization failed (${describeError(e)}); span metrics are DISABLED. Traces ` +
      'continue with upstream behavior.'
  );
}
