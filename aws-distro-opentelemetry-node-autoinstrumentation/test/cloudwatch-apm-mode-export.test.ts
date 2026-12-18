// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// End-to-end export test for CLOUDWATCH_APM_MODE: runs the real register (built JS) in a child
// process with two in-process OTLP/HTTP receivers standing in for the CloudWatch agent's Application
// Signals endpoint (:4316) and its OTLP endpoint (:4318), sends 5 SERVER spans (2 faults), and checks
// which receiver gets which scope and how many calls.

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import * as assert from 'assert';

const ADOT_DIR = path.resolve(__dirname, '..');
const BUILD_REGISTER = path.resolve(ADOT_DIR, 'build', 'src', 'register.js');
// The workspace copy of the plugin (its package exports no ./package.json).
const PLUGIN_DIR = path.resolve(ADOT_DIR, '..', 'cloudwatch-plugin-otel');

// The child process runs the compiled JavaScript of ADOT and the plugin, not the TypeScript sources:
// run `npm run compile` at the repository root after changing either package (CI compiles first).
function assertCompiled(built: string): void {
  if (!fs.existsSync(built)) {
    throw new Error(`${built} not found: run \`npm run compile\` at the repository root first.`);
  }
}

const APP_SIGNALS_SCOPE = 'AwsSpanMetricsProcessor';
const SPAN_METRICS_SCOPE = 'cloudwatch.plugin.otel.span_metrics';
const SPAN_MARKER = 'aws.otel.span.metrics.schema';

// ---- Minimal protobuf wire-format reader (enough for OTLP metrics and traces) -------------------

type FieldValue = bigint | Buffer;
interface Field {
  no: number;
  wireType: number;
  value: FieldValue;
}

function readVarint(buf: Buffer, start: number): [bigint, number] {
  let result = BigInt(0);
  let shift = BigInt(0);
  let pos = start;
  for (;;) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += BigInt(7);
  }
}

function decode(buf: Buffer): Field[] {
  const fields: Field[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const [key, afterKey] = readVarint(buf, pos);
    pos = afterKey;
    const no = Number(key >> BigInt(3));
    const wireType = Number(key & BigInt(7));
    if (wireType === 0) {
      const [v, next] = readVarint(buf, pos);
      fields.push({ no, wireType, value: v });
      pos = next;
    } else if (wireType === 1) {
      fields.push({ no, wireType, value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const [len, next] = readVarint(buf, pos);
      fields.push({ no, wireType, value: buf.subarray(next, next + Number(len)) });
      pos = next + Number(len);
    } else if (wireType === 5) {
      fields.push({ no, wireType, value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      throw new Error(`unsupported wire type ${wireType}`);
    }
  }
  return fields;
}

const sub = (fields: Field[], no: number): Buffer[] =>
  fields.filter(f => f.no === no && f.wireType === 2).map(f => f.value as Buffer);
const str = (fields: Field[], no: number): string | undefined => sub(fields, no)[0]?.toString('utf8');

function attributes(fields: Field[], no: number): Record<string, string> {
  const result: Record<string, string> = {};
  for (const kv of sub(fields, no)) {
    const kvFields = decode(kv);
    const key = str(kvFields, 1) ?? '';
    const anyValue = sub(kvFields, 2)[0];
    result[key] = anyValue ? str(decode(anyValue), 1) ?? '<non-string>' : '';
  }
  return result;
}

interface MetricSummary {
  scope: string;
  name: string;
  // Sum of counter values, or the number of recorded histogram values.
  total: number;
  // Sum of recorded histogram values (Fault: number of faults).
  sum: number;
}

function dataPointTotals(metric: Field[]): { total: number; sum: number } {
  let total = 0;
  let sum = 0;
  const sumField = sub(metric, 7)[0];
  if (sumField) {
    for (const dp of sub(decode(sumField), 1)) {
      for (const f of decode(dp)) {
        if (f.no === 4 && f.wireType === 1) total += (f.value as Buffer).readDoubleLE(0);
        if (f.no === 6 && f.wireType === 1) total += Number((f.value as Buffer).readBigInt64LE(0));
      }
    }
  }
  for (const histogramFieldNo of [9, 10]) {
    const histogram = sub(metric, histogramFieldNo)[0];
    if (!histogram) continue;
    for (const dp of sub(decode(histogram), 1)) {
      for (const f of decode(dp)) {
        if (f.no === 4 && f.wireType === 1) total += Number((f.value as Buffer).readBigUInt64LE(0));
        if (f.no === 5 && f.wireType === 1) sum += (f.value as Buffer).readDoubleLE(0);
      }
    }
  }
  return { total, sum };
}

function decodeMetrics(body: Buffer): MetricSummary[] {
  const result: MetricSummary[] = [];
  for (const rm of sub(decode(body), 1)) {
    for (const sm of sub(decode(rm), 2)) {
      const smFields = decode(sm);
      const scopeField = sub(smFields, 1)[0];
      const scope = scopeField ? str(decode(scopeField), 1) ?? '' : '';
      for (const m of sub(smFields, 2)) {
        const metric = decode(m);
        result.push({ scope, name: str(metric, 1) ?? '', ...dataPointTotals(metric) });
      }
    }
  }
  return result;
}

// OTLP/JSON (the Application Signals exporter uses @opentelemetry/exporter-metrics-otlp-http).
/* eslint-disable @typescript-eslint/no-explicit-any */
function decodeJsonMetrics(body: Buffer): MetricSummary[] {
  const result: MetricSummary[] = [];
  const request = JSON.parse(body.toString('utf8'));
  for (const rm of request.resourceMetrics ?? []) {
    for (const sm of rm.scopeMetrics ?? []) {
      const scope = sm.scope?.name ?? '';
      for (const m of sm.metrics ?? []) {
        let total = 0;
        let sum = 0;
        for (const dp of m.sum?.dataPoints ?? []) total += Number(dp.asDouble ?? dp.asInt ?? 0);
        for (const dp of [...(m.histogram?.dataPoints ?? []), ...(m.exponentialHistogram?.dataPoints ?? [])]) {
          total += Number(dp.count ?? 0);
          sum += Number(dp.sum ?? 0);
        }
        result.push({ scope, name: m.name, total, sum });
      }
    }
  }
  return result;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

interface SpanSummary {
  name: string;
  kind: number;
  attributes: Record<string, string>;
}

function decodeSpans(body: Buffer): SpanSummary[] {
  const result: SpanSummary[] = [];
  for (const rs of sub(decode(body), 1)) {
    for (const ss of sub(decode(rs), 2)) {
      for (const s of sub(decode(ss), 2)) {
        const span = decode(s);
        const kindField = span.find(f => f.no === 6 && f.wireType === 0);
        result.push({
          name: str(span, 5) ?? '',
          kind: kindField ? Number(kindField.value) : 0,
          attributes: attributes(span, 9),
        });
      }
    }
  }
  return result;
}

// ---- Fake CloudWatch agent receivers -------------------------------------------------------------

interface Receiver {
  port: number;
  metrics: MetricSummary[];
  spans: SpanSummary[];
  errors: string[];
  close(): Promise<void>;
}

function startReceiver(): Promise<Receiver> {
  return new Promise(resolve => {
    const receiver: Partial<Receiver> = { metrics: [], spans: [], errors: [] };
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const json = (req.headers['content-type'] ?? '').includes('json');
        try {
          if (req.url === '/v1/metrics')
            receiver.metrics!.push(...(json ? decodeJsonMetrics(body) : decodeMetrics(body)));
          if (req.url === '/v1/traces') {
            assert.ok(!json, 'traces are expected as OTLP/protobuf');
            receiver.spans!.push(...decodeSpans(body));
          }
        } catch (e) {
          receiver.errors!.push(String(e));
        }
        res.writeHead(200, { 'Content-Type': 'application/x-protobuf' });
        res.end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      receiver.port = (server.address() as AddressInfo).port;
      receiver.close = () => new Promise(done => server.close(() => done()));
      resolve(receiver as Receiver);
    });
  });
}

// ---- Child application -------------------------------------------------------------------------

// Loads a standalone copy of the plugin's register first (a second package copy, with its
// OpenTelemetry requires redirected to ADOT's copies, as in a flat node_modules install), then ADOT.
function childScript(withStandalonePlugin: string | undefined): string {
  return `
    const Module = require('module');
    ${
      withStandalonePlugin
        ? `
    const standaloneDir = ${JSON.stringify(withStandalonePlugin)};
    const originalResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, isMain, options) {
      if (request.startsWith('@opentelemetry/') && parent && parent.filename && parent.filename.startsWith(standaloneDir)) {
        return originalResolve.call(this, request, parent, isMain, { paths: [${JSON.stringify(ADOT_DIR)}] });
      }
      return originalResolve.call(this, request, parent, isMain, options);
    };
    require(standaloneDir + '/build/src/register.js');`
        : ''
    }
    require(${JSON.stringify(BUILD_REGISTER)});
    const api = require('@opentelemetry/api');
    const tracer = api.trace.getTracer('apm-mode-export-test');
    for (let i = 0; i < 5; i++) {
      const fault = i < 2;
      const span = tracer.startSpan('GET /item', {
        kind: api.SpanKind.SERVER,
        attributes: {
          'http.request.method': 'GET',
          'http.route': '/item',
          'http.response.status_code': fault ? 500 : 200,
        },
      });
      if (fault) span.setStatus({ code: api.SpanStatusCode.ERROR });
      span.end();
    }
    // register's SIGTERM handler shuts the SDK down, which flushes every exporter (including the
    // private Application Signals MeterProvider). The process then exits on its own once resource
    // detection and the exports have finished; the parent kills it after a timeout otherwise.
    setTimeout(() => process.emit('SIGTERM'), 300);
  `;
}

function runChild(env: Record<string, string | undefined>, withStandalonePlugin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries({ PATH: process.env.PATH, ...env })) {
      if (value !== undefined) childEnv[key] = value;
    }
    const child = spawn(process.execPath, ['-e', childScript(withStandalonePlugin)], {
      cwd: __dirname,
      env: childEnv,
    });
    let output = '';
    child.stdout.on('data', d => (output += d));
    child.stderr.on('data', d => (output += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 40000);
    child.on('error', reject);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(output);
    });
  });
}

const metricTotal = (r: Receiver, scope: string, name: string) =>
  r.metrics.filter(m => m.scope === scope && m.name === name).reduce((acc, m) => acc + m.total, 0);
const metricSum = (r: Receiver, scope: string, name: string) =>
  r.metrics.filter(m => m.scope === scope && m.name === name).reduce((acc, m) => acc + m.sum, 0);
const scopes = (r: Receiver) => new Set(r.metrics.map(m => m.scope));
const serverSpans = (r: Receiver) => r.spans.filter(s => s.name === 'GET /item' && s.kind === 2);

describe('CLOUDWATCH_APM_MODE export (real register, fake :4316 and :4318)', function () {
  this.timeout(60000);

  before(() => {
    assertCompiled(BUILD_REGISTER);
    assertCompiled(path.join(PLUGIN_DIR, 'build', 'src', 'register.js'));
  });

  let appSignals: Receiver;
  let otlp: Receiver;

  beforeEach(async () => {
    appSignals = await startReceiver();
    otlp = await startReceiver();
  });

  afterEach(async () => {
    assert.deepStrictEqual([...appSignals.errors, ...otlp.errors], [], 'receivers must decode every request');
    await appSignals.close();
    await otlp.close();
  });

  function env(mode: string | undefined, extra: Record<string, string | undefined> = {}) {
    const tracesPort = mode === 'v2' ? otlp.port : appSignals.port;
    return {
      OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true',
      CLOUDWATCH_APM_MODE: mode,
      OTEL_SERVICE_NAME: 'apm-export-test',
      OTEL_AWS_SERVICE_EVENTS_ENABLED: 'false',
      OTEL_TRACES_SAMPLER: 'always_on',
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_LOG_LEVEL: 'info',
      OTEL_NODE_RESOURCE_DETECTORS: 'env',
      OTEL_AWS_APPLICATION_SIGNALS_EXPORTER_ENDPOINT: `http://127.0.0.1:${appSignals.port}/v1/metrics`,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${tracesPort}/v1/traces`,
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `http://127.0.0.1:${otlp.port}/v1/metrics`,
      ...extra,
    };
  }

  function assertApplicationSignalsMetrics(r: Receiver) {
    assert.strictEqual(metricTotal(r, APP_SIGNALS_SCOPE, 'Latency'), 5, JSON.stringify(r.metrics));
    assert.strictEqual(metricSum(r, APP_SIGNALS_SCOPE, 'Fault'), 2, JSON.stringify(r.metrics));
  }

  it('v1 (OTEL_METRICS_EXPORTER=none, as the operator sets it): Application Signals only', async () => {
    const output = await runChild(env(undefined, { OTEL_METRICS_EXPORTER: 'none' }));
    assertApplicationSignalsMetrics(appSignals);
    assert.deepStrictEqual([...scopes(appSignals)], [APP_SIGNALS_SCOPE]);
    assert.strictEqual(otlp.metrics.length, 0, JSON.stringify(otlp.metrics));
    assert.strictEqual(serverSpans(appSignals).length, 5, output);
    assert.ok(serverSpans(appSignals).every(s => !(SPAN_MARKER in s.attributes)));
    assert.ok(serverSpans(appSignals).every(s => s.attributes['aws.local.service'] === 'apm-export-test'));
    assert.ok(output.includes('CloudWatch APM mode: v1'), output);
  });

  it('v1 (OTEL_METRICS_EXPORTER unset): no span metrics anywhere', async () => {
    await runChild(env('v1'));
    assertApplicationSignalsMetrics(appSignals);
    assert.ok(!scopes(otlp).has(SPAN_METRICS_SCOPE));
    assert.ok(!scopes(appSignals).has(SPAN_METRICS_SCOPE));
  });

  it('dual: Application Signals on :4316 and span metrics on :4318, same counts', async () => {
    const output = await runChild(env('dual'));
    assertApplicationSignalsMetrics(appSignals);
    assert.deepStrictEqual([...scopes(appSignals)], [APP_SIGNALS_SCOPE]);
    assert.strictEqual(metricTotal(otlp, SPAN_METRICS_SCOPE, 'traces.span.metrics.calls'), 5, output);
    assert.strictEqual(metricTotal(otlp, SPAN_METRICS_SCOPE, 'traces.span.metrics.duration'), 5);
    assert.ok(!scopes(otlp).has(APP_SIGNALS_SCOPE));
    assert.strictEqual(serverSpans(appSignals).length, 5);
    assert.ok(serverSpans(appSignals).every(s => s.attributes[SPAN_MARKER] === 'v1'));
    assert.ok(serverSpans(appSignals).every(s => s.attributes['aws.local.service'] === 'apm-export-test'));
  });

  it('v2: span metrics and traces on :4318, nothing on :4316', async () => {
    const output = await runChild(env('v2'));
    assert.strictEqual(appSignals.metrics.length, 0, JSON.stringify(appSignals.metrics));
    assert.strictEqual(appSignals.spans.length, 0);
    assert.strictEqual(metricTotal(otlp, SPAN_METRICS_SCOPE, 'traces.span.metrics.calls'), 5, output);
    assert.ok(!scopes(otlp).has(APP_SIGNALS_SCOPE));
    assert.strictEqual(serverSpans(otlp).length, 5);
    assert.ok(serverSpans(otlp).every(s => s.attributes[SPAN_MARKER] === 'v1'));
    assert.ok(serverSpans(otlp).every(s => s.attributes['aws.local.service'] === 'apm-export-test'));
  });

  it('dual with an explicit OTEL_METRICS_EXPORTER=none: WARNING, no span metrics, no span marker', async () => {
    const output = await runChild(env('dual', { OTEL_METRICS_EXPORTER: 'none' }));
    assertApplicationSignalsMetrics(appSignals);
    assert.strictEqual(otlp.metrics.length, 0);
    assert.ok(serverSpans(appSignals).every(s => !(SPAN_MARKER in s.attributes)));
    assert.ok(output.includes('CLOUDWATCH_APM_MODE=dual but OTEL_METRICS_EXPORTER=none'), output);
  });

  // A second copy of the plugin (as if installed separately next to ADOT), loaded with --require.
  function standalonePluginCopy(): string {
    const standalone = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-cw-plugin-')));
    fs.cpSync(path.join(PLUGIN_DIR, 'build'), path.join(standalone, 'build'), { recursive: true });
    fs.copyFileSync(path.join(PLUGIN_DIR, 'package.json'), path.join(standalone, 'package.json'));
    return standalone;
  }

  it('v1 with a standalone plugin register (extension path): the standalone copy meters once', async () => {
    const standalone = standalonePluginCopy();
    try {
      const output = await runChild(env('v1'), standalone);
      assertApplicationSignalsMetrics(appSignals);
      assert.strictEqual(metricTotal(otlp, SPAN_METRICS_SCOPE, 'traces.span.metrics.calls'), 5, output);
      assert.ok(serverSpans(appSignals).every(s => s.attributes[SPAN_MARKER] === 'v1'));
      assert.ok(!output.includes('wired by the host distribution'), output);
    } finally {
      fs.rmSync(standalone, { recursive: true, force: true });
    }
  });

  it('v2 with a standalone plugin register also loaded: one processor (calls == 5, not 10)', async () => {
    const standalone = standalonePluginCopy();
    try {
      const output = await runChild(env('v2'), standalone);
      // The patch itself logs before any DiagLogger exists; the stand-down line proves it was applied.
      assert.ok(output.includes('[span-metrics] Span metrics: wired by the host distribution'), output);
      assert.strictEqual(metricTotal(otlp, SPAN_METRICS_SCOPE, 'traces.span.metrics.calls'), 5, output);
      assert.strictEqual(serverSpans(otlp).length, 5);
    } finally {
      fs.rmSync(standalone, { recursive: true, force: true });
    }
  });
});
