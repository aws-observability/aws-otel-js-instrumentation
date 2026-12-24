// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { Attributes, HrTime, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import * as fs from 'fs';
import * as path from 'path';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ReadableSpan } from '@opentelemetry/sdk-trace-base';

// Builds a minimal ReadableSpan with the fields the attributes builder and processor read.
// Duration defaults to 5ms so tests can assert the 0.005s duration datapoint.
export function fakeSpan(opts: {
  name?: string;
  kind?: SpanKind;
  statusCode?: SpanStatusCode;
  attributes?: Attributes;
  resourceAttributes?: Attributes;
  durationSeconds?: number;
}): ReadableSpan {
  const durationSeconds = opts.durationSeconds ?? 0.005;
  const wholeSeconds = Math.floor(durationSeconds);
  const nanos = Math.round((durationSeconds - wholeSeconds) * 1e9);
  const duration: HrTime = [wholeSeconds, nanos];
  return {
    name: opts.name ?? 'op',
    kind: opts.kind ?? SpanKind.SERVER,
    status: { code: opts.statusCode ?? SpanStatusCode.UNSET },
    attributes: opts.attributes ?? {},
    resource: resourceFromAttributes(opts.resourceAttributes ?? { 'service.name': 'svc' }),
    duration,
    // Fields present on ReadableSpan but unused by the extension; typed loosely for the fake.
  } as unknown as ReadableSpan;
}

// The register entries (`--require`, and the guard register.mjs loads) and their implementation
// module: all must leave the module cache for a test to run the register again.
export const REGISTER_PATH = require.resolve('../src/register');
export const REGISTER_ESM_PATH = require.resolve('../src/internal/register-esm');
const REGISTER_MAIN_PATH = require.resolve('../src/internal/register-main');
export function forgetRegister(): void {
  for (const file of [REGISTER_PATH, REGISTER_ESM_PATH, REGISTER_MAIN_PATH]) {
    delete require.cache[file];
  }
}

// The trace SDK package the installed @opentelemetry/sdk-node uses, worked out here independently of
// src/internal/resolve (an oracle for it): sdk-trace-base when sdk-node depends on it, else
// sdk-trace. `module` is that package as sdk-node itself loads it.
export function expectedTraceSdk(): { name: string; module: any } {
  let dir = path.dirname(require.resolve('@opentelemetry/sdk-node'));
  for (;;) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (manifest.name === '@opentelemetry/sdk-node') {
        const name = manifest.dependencies?.['@opentelemetry/sdk-trace-base']
          ? '@opentelemetry/sdk-trace-base'
          : '@opentelemetry/sdk-trace';
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return { name, module: require(require.resolve(name, { paths: [dir] })) };
      }
    }
    if (path.dirname(dir) === dir) {
      throw new Error('no @opentelemetry/sdk-node manifest');
    }
    dir = path.dirname(dir);
  }
}
