# Release History: @aws/cloudwatch-plugin-otel

## Unreleased

* Support host distributions that bundle the plugin and wire it themselves (ADOT JavaScript): a new `disableAutoConfiguration()` makes the zero-code register hook and `withSpanMetrics()` of every copy of the package leave the SDK unchanged, so spans are metered once; the state is process-global, so it also reaches a separately installed copy. Neither wraps a sampler again that already records every span (`isRecordForcingSampler()`, a shared `Symbol.for` brand that survives minification) ([#615](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/615))
* Fix unbounded span metrics cardinality on SERVER spans: the legacy fallback for `server.address`/`server.port` now uses `net.host.name`/`net.host.port` on SERVER spans instead of `net.peer.name`/`net.peer.port`, which describe the client (including its ephemeral port) ([#571](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/571))

## v0.1.1 - 2026-09-18

* Add peer, GenAI, AWS resource-identity, FaaS, and messaging derived dimensions, with legacy net.peer.*/net.host.* fallbacks for server.address/server.port ([#557](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/557))

## v0.1.0 - 2026-08-25

* Initial release: in-process span-derived RED metrics for the OpenTelemetry JS SDK ([#520](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/520))
