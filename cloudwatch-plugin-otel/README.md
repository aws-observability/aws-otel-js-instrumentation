# CloudWatch Plugin for OpenTelemetry — Span Metrics (Node.js)

> npm package: `@aws/cloudwatch-plugin-otel`

Generates span-derived RED metrics (**rate, errors, duration**) inside the OpenTelemetry JS SDK,
from **100% of spans**, before trace sampling takes effect. This solves the undercount you get when
metrics are derived downstream (e.g. the Collector's spanmetrics connector) from an already-sampled
trace stream: at 5% sampling, downstream RED metrics reflect ~5% of real traffic, while this
extension reflects all of it.

It produces two metrics matching the SpanMetricsConnector schema:

- `traces.span.metrics.calls` — Counter (monotonic sum), unit `{call}`
- `traces.span.metrics.duration` — Histogram, unit `s` (seconds), SpanMetricsConnector default buckets

with base dimensions `span.name`, `span.kind` (short form), `status.code` (short form), plus an
allowlisted subset of semantic-convention attributes per span. `service.name` is carried by the
metric's **resource** (the host SDK's resource), not duplicated on each datapoint.

## How it works

Two pieces:

1. **`SpanMetricsProcessor`** — a `SpanProcessor` that records the two metrics in `onEnd()` via the
   host SDK's `MeterProvider`.
2. **`AlwaysRecordSampler`** — wraps your configured sampler, turning `DROP` (NOT_RECORD) into
   `RECORD_ONLY` (RECORD). Unsampled spans are still recorded (so `onEnd()` sees them and meters
   them) but are not exported, so trace volume and cost stay at your configured sampling rate.

## Integration modes

| Mode | For | How |
|---|---|---|
| **Programmatic (`withSpanMetrics`)** | apps with a `NodeSDK` bootstrap file | wrap the NodeSDK config |
| **Manual** | apps that hand-build `TracerProvider` | add the processor + sampler + `bind()` directly |
| **Zero-code (`/register`)** | apps using `auto-instrumentations-node/register` | add one `--require` or `--import` before it |

### Programmatic (`withSpanMetrics`)

```js
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-http');
const { withSpanMetrics } = require('@aws/cloudwatch-plugin-otel');

// Set OTEL_SERVICE_NAME (or `serviceName` / `resource` below) so metrics and traces share one
// resource. NodeSDK builds a MeterProvider from the metric reader and registers it globally; the
// extension records into that same provider automatically — no bind() call is needed in this mode.
const sdk = new NodeSDK(withSpanMetrics({
  traceExporter: new OTLPTraceExporter(),
  metricReaders: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() })],
  instrumentations: [getNodeAutoInstrumentations()],
}));
sdk.start();
```

`withSpanMetrics(config)` wraps your sampler (if set), appends the span processor, and — if you
configured only `traceExporter` — converts it into a `BatchSpanProcessor` so your span export is
preserved (NodeSDK ignores `traceExporter` once `spanProcessors` is set). The deprecated singular
`spanProcessor` option is honored with NodeSDK's own precedence (converted into `spanProcessors`,
with a deprecation warning) — please migrate to `spanProcessors`.

Span metrics in this mode require an explicit trace output in the config: `traceExporter`,
`spanProcessors`, or the deprecated singular `spanProcessor`. Without one, `withSpanMetrics` warns
and returns the config **unchanged**: NodeSDK wires span export from the environment/defaults only
when processors are not explicitly configured, and setting them here would silently drop that
export. Env-driven trace setups should use the zero-code register hook instead — and note that
switching from env-driven export to an explicit `traceExporter` pins the exporter type and protocol
in code (`OTEL_TRACES_EXPORTER` / `OTEL_EXPORTER_OTLP_PROTOCOL` no longer select them; endpoint and
header env vars are still honored by the exporter).

Span metrics require trace export to be enabled. When trace export is disabled — an explicitly
empty `spanProcessors: []`, or `OTEL_TRACES_EXPORTER=none` in zero-code mode — the extension
disables itself with a warning and changes nothing: OpenTelemetry registers no tracer provider in
that state (spans are non-recording and no trace context is propagated downstream), and wiring the
extension in would create a recording provider that alters trace-context propagation fleet-wide.

If your config is already fully explicit, `withSpanMetrics` is equivalent to hand-wiring the two
pieces yourself — `sampler: AlwaysRecordSampler.create(yourSampler)` and `new SpanMetricsProcessor()`
appended to `spanProcessors` — the wrapper just automates NodeSDK's option-precedence handling
(traceExporter conversion, deprecated-option migration, env-sampler resolution).

The extension records into the global `MeterProvider` that NodeSDK builds and registers. As long as
you configure a metric reader (via the config above or `OTEL_METRICS_EXPORTER`), no explicit `bind()`
is required — the metrics inherit the SDK's resource (your `service.name`). Call `bind(provider)`
only if you keep a `MeterProvider` you do **not** register globally.

### Manual

```js
const { NodeTracerProvider, BatchSpanProcessor } = require('@opentelemetry/sdk-trace-node');
const { ParentBasedSampler, TraceIdRatioBasedSampler } = require('@opentelemetry/sdk-trace-base');
const { MeterProvider, PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-http');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { ATTR_SERVICE_NAME } = require('@opentelemetry/semantic-conventions');
const { SpanMetricsProcessor, AlwaysRecordSampler, bind } = require('@aws/cloudwatch-plugin-otel');

// One resource shared by metrics and traces so both carry the same service.name.
const resource = resourceFromAttributes({ [ATTR_SERVICE_NAME]: 'my-service' });

// Build and bind the MeterProvider the extension records into.
const meterProvider = new MeterProvider({
  resource,
  readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() })],
});
bind(meterProvider);

// Wrap your sampler so unsampled spans are still recorded (and therefore metered), then register.
const tracerProvider = new NodeTracerProvider({
  resource,
  sampler: AlwaysRecordSampler.create(new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(0.05) })),
  spanProcessors: [new SpanMetricsProcessor(), new BatchSpanProcessor(new OTLPTraceExporter())],
});
tracerProvider.register();
```

### Zero-code

Load the extension's register hook **before** the upstream one, with the same flag the upstream
hook uses:

```bash
# CommonJS (any supported auto-instrumentations-node)
node --require @aws/cloudwatch-plugin-otel/register \
     --require @opentelemetry/auto-instrumentations-node/register app.js

# ESM (auto-instrumentations-node >= 0.82 loads its ESM entry with --import)
node --import @aws/cloudwatch-plugin-otel/register \
     --import @opentelemetry/auto-instrumentations-node/register app.mjs
```

| Extension hook | How the SDK starts | Result |
|---|---|---|
| `--require` | `--require` upstream register | ✅ span metrics |
| `--import` | `--import` upstream register | ✅ span metrics |
| `--require` | `--import` upstream register | ✅ span metrics |
| `--require` | an ESM app that imports the upstream register, or `NodeSDK`, itself | ✅ span metrics |
| `--require` | your own ESM file loaded with `--import ./otel.mjs` that starts `NodeSDK` | ✅ span metrics |
| `--require` | a CommonJS app that loads `sdk-node` >= 0.300 with `import()` (no `--import`) | load the extension with `--import` instead |

Node.js runs every `--require` module before any `--import` module, so `--import` for the extension
with `--require` for the SDK starts the SDK first: the extension then prints a warning and traces
are unaffected. `sdk-node` >= 0.300 requires Node.js >= 22.15.

Your sampling config (`OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`) is honored and wrapped
automatically. If your metric export interval is short, ensure
`OTEL_METRIC_EXPORT_TIMEOUT` <= `OTEL_METRIC_EXPORT_INTERVAL` (an SDK constraint).

## Diagnostics

When the extension cannot attach (OpenTelemetry cannot be resolved, an `sdk-node` release it does
not support, the SDK started before it, no trace SDK found for `withSpanMetrics`, no
`MeterProvider` because `OTEL_METRICS_EXPORTER` is unset on `sdk-node` 0.203-0.208), it prints one
line to stderr and the process and its traces continue unchanged. Set `OTEL_LOG_LEVEL=error` (or `none`)
to silence these lines. Configurations you chose (`OTEL_TRACES_EXPORTER=none`,
`OTEL_METRICS_EXPORTER=none`, a `withSpanMetrics` config without trace output) are reported only
through the OpenTelemetry diagnostic logger: trace export turned off and a config without trace
output at warn level, `OTEL_METRICS_EXPORTER=none` at info level. The `OTEL_METRICS_EXPORTER=none` line and
`[span-metrics] active ...` appear when that logger prints info, for example with
`OTEL_LOG_LEVEL=info`, or under the AWS Distro for OpenTelemetry, whose default logger prints info
lines to stdout.

## Compatibility

The extension records only into your existing metrics pipeline (it adds a metric *source*, never a
new exporter or route) and keeps your sampling configuration unchanged.

The versions below are verified end-to-end (all modes, real instrumentation → OTLP → collector) by
an install matrix of the packed package; CI also runs the contract suite against 0.203, the pinned
0.22x and the latest release.

| `@opentelemetry/sdk-node` | `auto-instrumentations-node` | Programmatic & Manual | Zero-code `--require` | Zero-code `--import` |
|---|---|---|---|---|
| 0.203 | 0.62 | ✅ Verified | ✅ Verified | ✅ Verified |
| 0.219 | 0.77 | ✅ Verified | ✅ Verified | ✅ Verified |
| 0.221 | 0.79 | ✅ Verified | ✅ Verified | ✅ Verified |
| 0.300 (Node.js >= 22.15) | 0.82 | ✅ Verified | ✅ Verified | ✅ Verified |
| 0.302 (Node.js >= 22.15) | 0.84 | ✅ Verified | ✅ Verified | ✅ Verified |

**Guidance:**

- **Programmatic and Manual modes** use only public OpenTelemetry SDK API. Peer requirement:
  `@opentelemetry/api` `^1.9.0`. The extension uses your app's trace SDK
  (`@opentelemetry/sdk-trace-base` 2.x or `@opentelemetry/sdk-trace` 3.x) and does not install its own.
  It finds your app's OpenTelemetry packages from the main script's directory first, then the
  working directory, then its own location, so it also works when installed outside your app's
  `node_modules` (for example in a Lambda layer, or a pnpm workspace with `hoist=false`).
- **Zero-code mode** patches the `sdk-node` that starts the SDK: the copy next to the
  `auto-instrumentations-node` (or AWS Distro) register named by `--require`/`--import` or
  `NODE_OPTIONS`; else the copy your own preloaded bootstrap file (for example `--require ./otel.cjs`)
  resolves; else the copy found from the extension's own location, then from the working directory
  and the main script's directory. It relies on non-public `NodeSDK` internals. If a future `sdk-node` release changes
  them, the extension prints a warning, disables itself, and leaves traces and metrics on upstream
  behavior rather than mis-wiring your pipeline.

## Development

```bash
npm run compile        # build src
npm test               # unit tests (builds first)
npm run test:contract  # contract tests: all modes, real bootstrap -> mock OTLP collector
npm run lint
```

Contract tests cover all integration modes plus per-family attribute derivation, driven through real
instrumentation to a mock OTLP collector:

- **Mode wiring** and the **base**, **HTTP**, and **RPC (gRPC, in-process)** families run Docker-free.
- The **DB (Postgres + `pg`)** and **messaging (Kafka + `kafkajs`)** families use
  [testcontainers](https://node.testcontainers.org/) to run against real backends, so they require a
  running Docker daemon. They **skip automatically** when Docker is unavailable, so the rest of the
  suite still runs without it.
