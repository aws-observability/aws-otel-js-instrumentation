# Release History: @aws/cloudwatch-plugin-otel

## Unreleased

* Support `@opentelemetry/sdk-node` >= 0.300 in zero-code mode (the hook disabled itself at load there), including its separate ESM build, and add an ESM entry for `--import @aws/cloudwatch-plugin-otel/register`. The extension now uses the app's own trace SDK (`@opentelemetry/sdk-trace-base` 2.x or `@opentelemetry/sdk-trace` 3.x), found from the app's main script, then the working directory, then its own location (so a Lambda layer or a pnpm `hoist=false` install works), and no longer installs `@opentelemetry/sdk-trace-base`. In zero-code mode it patches the `sdk-node` copy that the preloaded `auto-instrumentations-node` register (or the app's own preloaded bootstrap file) loads, then falls back to its own location, the working directory and the main script's directory. When it cannot attach, it prints one line on stderr by default (silence with `OTEL_LOG_LEVEL=error`), and a failure now names the reason ([#TBD](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/TBD))
* Fix unbounded span metrics cardinality on SERVER spans: the legacy fallback for `server.address`/`server.port` now uses `net.host.name`/`net.host.port` on SERVER spans instead of `net.peer.name`/`net.peer.port`, which describe the client (including its ephemeral port) ([#571](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/571))

## v0.1.1 - 2026-09-18

* Add peer, GenAI, AWS resource-identity, FaaS, and messaging derived dimensions, with legacy net.peer.*/net.host.* fallbacks for server.address/server.port ([#557](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/557))

## v0.1.0 - 2026-08-25

* Initial release: in-process span-derived RED metrics for the OpenTelemetry JS SDK ([#520](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/520))
