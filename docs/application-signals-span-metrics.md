# Application Signals and OpenTelemetry span metrics (`CLOUDWATCH_APM_MODE`)

ADOT JavaScript includes the [CloudWatch plugin for OpenTelemetry](../cloudwatch-plugin-otel/README.md)
(`@aws/cloudwatch-plugin-otel`). With Application Signals enabled, `CLOUDWATCH_APM_MODE` selects which request
metrics ADOT emits:

- the Application Signals metrics (`Latency`, `Error`, `Fault`, scope `AwsSpanMetricsProcessor`), sent to the
  CloudWatch agent's Application Signals endpoint (`:4316`);
- the OpenTelemetry span metrics (`traces.span.metrics.calls`, `traces.span.metrics.duration`, scope
  `cloudwatch.plugin.otel.span_metrics`), sent by the standard OTLP metrics exporter, by default to the agent's
  OTLP endpoint (`:4318`).

Both are computed in the application from every span (100%), before trace sampling.

## Modes

| Mode | Application Signals metrics (`:4316`) | Span metrics `traces.span.metrics.*` (`:4318`) | Traces default | Defaults (only when unset) |
| --- | --- | --- | --- | --- |
| `v1` (default, unset, or invalid with a WARNING) | yes | no | unchanged | unchanged |
| `dual` | yes | yes | unchanged | `OTEL_METRICS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL=http/protobuf`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://localhost:4318/v1/metrics` |
| `v2` | no (no `AwsSpanMetricsProcessor`, no Application Signals exporter) | yes | `http://localhost:4318/v1/traces` | as `dual`, plus `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` |

Rules:

- The mode is read only when Application Signals is enabled (`OTEL_AWS_APPLICATION_SIGNALS_ENABLED=true`).
  Without Application Signals it is ignored. On AWS Lambda it is ignored and an INFO line says so; Lambda behavior
  does not change.
- Values are case-insensitive. The resolved mode is logged once at INFO (`CloudWatch APM mode: dual`). An unknown
  value logs a WARNING and uses `v1`.
- `v1` is exactly the behavior before this setting existed. In particular ADOT JavaScript does not change
  `OTEL_METRICS_EXPORTER` in `v1`, and no plugin code is loaded.
- A value the customer sets explicitly always wins over a mode default. A non-empty generic
  `OTEL_EXPORTER_OTLP_ENDPOINT` counts as explicit for the endpoint defaults; an empty value counts as unset. If the
  customer's metrics protocol (`OTEL_EXPORTER_OTLP_METRICS_PROTOCOL`, else `OTEL_EXPORTER_OTLP_PROTOCOL`) is not
  `http/protobuf`, the `:4318` HTTP metrics endpoint is not defaulted; the same applies to the `v2` traces endpoint
  and the traces protocol.
- With an explicit `OTEL_METRICS_EXPORTER=none` in `dual` or `v2`, span metrics stay off and a WARNING is logged.
  Nothing would export them. Other values (`otlp`, `otlp/sigv4`, `awsemf`, `console`, `prometheus`) do not disable
  span metrics; they are exported by whatever metric readers those values start. Note that the CloudWatch agent
  operator sets `OTEL_METRICS_EXPORTER=none` when it injects ADOT, so `dual` and `v2` need that variable overridden.
  With `AGENT_OBSERVABILITY_ENABLED=true`, ADOT defaults `OTEL_METRICS_EXPORTER` to `awsemf` before the mode
  defaults apply, so span metrics are then exported through EMF; set `OTEL_METRICS_EXPORTER=otlp` to send them to
  `:4318`.
- All modes keep the record-forcing sampler (so metrics see 100% of spans) and the `aws.*` span attributes
  (`AwsMetricAttributesSpanExporter`), which the X-Ray trace and service map views read from spans. ADOT wraps
  whatever sampler is configured; the X-Ray sampler is only one option.
- The plugin stamps `aws.otel.span.metrics.schema` on spans it meters, so the CloudWatch (X-Ray) backend does not
  generate span metrics for them a second time. It stamps spans only while it has a MeterProvider to record into.

## `v2` specifics

- No `AwsSpanMetricsProcessor` and no Application Signals metrics exporter: `v2` sends no Application Signals
  metrics to `:4316`. By default, traces and span metrics go as OTLP to `:4318`.
- The `v2` traces default `http://localhost:4318/v1/traces` is also the upstream OpenTelemetry default, and the
  choice is open, under team discussion. Known caveats:
  - By default, `v2` sends traces as OTLP to `:4318`, and the CloudWatch agent forwards them to the X-Ray OTLP
    endpoint. That needs Transaction Search (trace segment destination CloudWatch Logs); otherwise the agent drops
    them (`HTTP 400 ... The OTLP API is supported with CloudWatch Logs as a Trace Segment Destination`). Enable
    Transaction Search before you use `v2`. Pointing `v2` traces at `:4316` instead is not equivalent: the agent's
    `traces/application_signals` pipeline converts them to X-Ray segments sent with `PutTraceSegments`, so `v2` is
    no longer OpenTelemetry end to end.
  - The CloudWatch agent's `spanmetrics` connector (`default:otel`, EKS add-on `otlp.spanMetrics.enabled`) ignores the
    span marker, so in `v2` the spans sent to `:4318` are metered a second time (scope `spanmetricsconnector`, from
    sampled spans only). This is not a reason to move `v2` traces to `:4316` (see the previous item). `dual` does not
    change the traces endpoint: it is not affected when traces go to `:4316` (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`,
    as in the example below), but traces left on the upstream default `http://localhost:4318/v1/traces` are metered a
    second time in the same way.

## Other metrics on the OTLP exporter (`dual` and `v2`)

With the OTLP metrics exporter on, the standard metrics pipeline exports every metric the SDK produces, not only
span metrics, as it does for any OpenTelemetry JavaScript SDK with that setting: for example instrumentation metrics
such as the HTTP server and client duration metrics, and the Node.js runtime metrics of
`@opentelemetry/instrumentation-runtime-node` (`nodejs.eventloop.*`, `v8js.*`). Use the usual OpenTelemetry
settings to trim what you do not need, for example `OTEL_NODE_DISABLED_INSTRUMENTATIONS`.

## CloudWatch agent requirements (`dual`, `v2`)

The agent's OTLP pipeline must be enabled on `:4318` (`opentelemetry.collect.otlp`, agent 1.300070.0+, or
`-c default:otel`, 1.300071.0+). It binds `127.0.0.1` by default; the EKS add-on 8.0.1+ enables it by default. Only
the CloudWatch (X-Ray) backend honors the `aws.otel.span.metrics.schema` marker; collector `spanmetrics` connectors
do not.

## Example (`dual`, CloudWatch agent on the same host)

```shell
export OTEL_RESOURCE_ATTRIBUTES=service.name=example-application-service-name
export OTEL_AWS_APPLICATION_SIGNALS_ENABLED=true
export CLOUDWATCH_APM_MODE=dual
export OTEL_AWS_APPLICATION_SIGNALS_EXPORTER_ENDPOINT=http://localhost:4316/v1/metrics
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4316/v1/traces
export OTEL_TRACES_SAMPLER=xray
export OTEL_TRACES_SAMPLER_ARG=endpoint=http://localhost:2000
# OTEL_METRICS_EXPORTER and the OTLP metrics endpoint default to otlp and http://localhost:4318/v1/metrics
node --require @aws/aws-distro-opentelemetry-node-autoinstrumentation/register app.js
```

## The standalone plugin next to ADOT

ADOT registers the plugin's span processor itself and claims the wiring before it constructs the OpenTelemetry
NodeSDK. A standalone copy loaded with `--require @aws/cloudwatch-plugin-otel/register` (or a `withSpanMetrics()`
call) then stands down and logs `Span metrics: wired by the host distribution ...`, so there is exactly one span
metrics processor and one record-forcing sampler, also when the two copies are different package instances.

- In `v1`, ADOT does not wire the plugin, and a standalone `--require @aws/cloudwatch-plugin-otel/register` keeps
  working as on its own (it wraps ADOT's sampler only if it does not already record every span). Whether it takes
  effect depends on it resolving the same `@opentelemetry/sdk-node` copy as ADOT.
- Plugin releases published before host wiring (0.1.1 and earlier on npm) do not know the host claim. If such a
  register hook has patched the NodeSDK that ADOT constructs, ADOT logs a WARNING and leaves span metrics to it, so
  they are not counted twice. Upgrade the standalone plugin to the first release with host wiring (the next release
  after 0.1.1), or remove its `--require`: ADOT already includes it.
