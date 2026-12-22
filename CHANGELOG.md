# Changelog

All notable changes to this project will be documented in this file.

> **Note:** This CHANGELOG was created starting after version 0.7.0. Earlier changes are not documented here.

For any change that affects end users of this package, please add an entry under the **Unreleased** section. Briefly summarize the change and provide the link to the PR. Example:

- add GenAI attribute support for Amazon Bedrock models
  ([#111](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/111))

If your change does not need a CHANGELOG entry, add the "skip changelog" label to your PR.

## Unreleased

- fix: on Lambda, UDP span exports larger than the 65,507 byte datagram limit are split across datagrams instead of
  being dropped with `EMSGSIZE`; a single oversized span has its longest string attributes truncated and is marked
  with `aws.otel.udp.truncated`. Bursts of split datagrams beyond 64 KB are paced (about one datagram per ms) so the
  receiving endpoint does not drop them. In lite mode, `TracerProvider.forceFlush()` now returns a promise that
  resolves once every datagram has been sent, and warnings and errors are logged when `OTEL_LOG_LEVEL` is not set
  (previously nothing was logged, so failed sends and truncated or dropped spans were silent). Also applies to
  `@aws/aws-distro-opentelemetry-exporter-xray-udp`
  ([#619](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/619))
- fix: support new semantic convention attributes as fallbacks in Application Signals metrics: errors/faults from
  `http.response.status_code`; DB spans from `db.system.name`, `db.operation.name`, `db.query.text` and
  `db.namespace`; messaging from `messaging.operation.type`; and `network.peer.address`/`network.peer.port` as the last
  remote service and DB connection fallback. Old attributes keep priority when both are present
  ([#618](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/618))
- fix(emf): stop the CloudWatch EMF exporter sending a log batch twice, and losing events buffered while a batch is
  being sent. `CloudWatchLogsClient.sendLogEvent` left `this.eventBatch` pointing at the batch it was sending for the
  whole `PutLogEvents` call, so a `forceFlush()` in that window sent the same batch again and over-counted the
  duplicated datapoints, and a concurrent `sendLogEvent` added to the batch being serialized, silently dropping that
  datapoint. The batch is now replaced before its send is awaited
  ([#614](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/614))
- fix: stop re-binding the meter provider to the instrumentations after `NodeSDK.start()` has already bound it. The
  duplicate binding registered a second observable callback on every instrument, which made
  `@opentelemetry/instrumentation-runtime-node` report `nodejs.eventloop.utilization` as 1 on every export, even from a
  completely idle process
  ([#609](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/609))
- Add Node.js 26 support and list `nodejs26.x` in the Lambda layer compatible runtimes
  ([#612](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/612))
- feat(openai-agents): record `gen_ai.tool.definitions` for the tools and handoffs sent to the model on chat and
  `invoke_agent` spans, for Responses API, Chat Completions, and AI SDK models, including streamed responses.
  Description and parameters are recorded only with content capture on. The `invoke_agent` span omits the
  attribute if the agent's tool list changes between turns. Chat Completions and AI SDK chat spans previously had
  no tool definitions, and agent spans only had tool names. Agents without tools no longer record an empty list
  ([#590](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/590))

## v0.15.0 - 2026-11-20

- fix: in Lambda, treat empty `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` values as
  unset, so traces fall back to the X-Ray UDP exporter again instead of being dropped
  ([#598](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/598))
- feat: in Amazon Bedrock AgentCore Runtime (`AWS_EXECUTION_ENV=AWS_BedrockAgentCore_Runtime`), use the new
  `SnapshotSafeIdGenerator`. Like the upstream `RandomIdGenerator`, it generates fully random trace and span IDs, but
  reads them from `/dev/urandom` instead of `Math.random()`, so sessions restored from the same memory snapshot don't
  repeat IDs.
  ([#597](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/597))

## v0.14.0 - 2026-11-18

- fix(langchain): record `gen_ai.tool.definitions` (name, description, and parameters) on LangChain/LangGraph
  chat spans for tools bound to the model, covering the OpenAI, Bedrock Converse, Anthropic, Google Gemini, and
  Cohere tool formats and legacy OpenAI functions
  ([#588](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/588))
- fix: in Lambda, treat `OTEL_EXPORTER_OTLP_ENDPOINT` as a custom trace endpoint, as the OTLP exporter
  spec requires. Setting only the generic endpoint previously fell back to the X-Ray UDP exporter, so
  traces never reached the configured collector
  ([#298](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/298))
- fix: support AWS China partition endpoints (`amazonaws.com.cn`) for collector-less X-Ray and
  CloudWatch Logs OTLP export
  ([#569](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/569))
- fix: with `OTEL_AWS_HTTP_OPERATION_PATHS` set, child spans now inherit the overridden operation from their server
  span, so dependency metrics are reported under the same operation as the service metrics instead of the original span name
  ([#573](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/573))
- fix(exporter): serialize SigV4 exports so that overlapping exports no longer send one batch's body
  with another batch's signature. This affected flushes that produced two or more batches, and
  flushes that overlapped an export already in flight, where telemetry was silently dropped or
  duplicated
  ([#568](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/568))
- fix: apply the reduced Lambda span export batch size only to the UDP exporter, since it exists to
  keep UDP datagrams under 64KB. In Lambda, every non-UDP exporter is affected, including gRPC and
  protobuf exporters sending to a local collector: batches now hold up to the upstream default of
  512 spans instead of 10
  ([#568](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/568))
- fix(exporter): clear a stale `x-amz-security-token` before signing, which could previously survive
  from one signed request into the next
  ([#568](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/568))
- feat(metrics): sign collector-less OTLP metrics with SigV4 when exporting to the CloudWatch metrics
  endpoint. Requires `OTEL_METRICS_EXPORTER=otlp`,
  `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL=http/protobuf` and
  `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=https://monitoring.<region>.amazonaws.com/v1/metrics`, plus
  the `cloudwatch:PutMetricData` permission
  ([#570](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/570))
- feat(exporter): add the `otlp/sigv4` exporter for `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER` and
  `OTEL_LOGS_EXPORTER`, which signs every OTLP request with SigV4 whatever the endpoint and replaces a configured
  `Authorization` header. The signing service defaults to `xray`, `monitoring` or `logs` and can be overridden with
  `AWS_<SIGNAL>_EXPORTER_SERVICE` or `AWS_EXPORTER_SERVICE`
  ([#582](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/582))

## v0.13.0 - 2026-09-14

- feat: redact span, span event, and span link attributes via AWS_REDACT_SPAN_ATTRIBUTES
  ([#550](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/550))
- fix(agentic): fail open when instrumentation wrapping fails
  ([#553](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/553))
- fix(langchain): remove runtime dependency on `@langchain/core`
  ([#551](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/551))
- fix(vercel-ai): map missing AI SDK telemetry to OTel GenAI attributes and output messages
  ([#543](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/543))
- fix(agent-observability): only demote duplicate nested GenAI client spans
  ([#544](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/544))
- fix(vercel-ai): honor disabled instrumentation settings when registering the span processor
  ([#539](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/539))
- fix(vercel-ai): normalize ai.prompt input messages and treat declared tools as an agent signal
  ([#536](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/536))
- fix(agent-observability): suppress invalid instrumentation startup logs
  ([#531](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/531))
- test(agent-observability): validate the oldest and latest supported LangChain and OpenAI Agents releases,
  plus the latest release from each supported Vercel AI SDK major, across supported Node.js versions
  ([#526](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/526))
- fix(vercel-ai): align AI SDK compatibility
  ([#529](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/529))
- feat(agent-observability): capture the first user message and final agent response on OpenAI Agents and
  LangChain `invoke_agent` spans
- fix(openai-agents): translate generation spans across model providers
  ([#524](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/524))
- fix(agent-observability): preserve structured tool values, binary content, and typed multimodal/reasoning
  message parts in native GenAI instrumentation
- feat: attribute presigned S3 URLs as `AWS::S3` dependencies in Application Signals, opt-in via
  `OTEL_AWS_APPLICATION_SIGNALS_PRESIGNED_URL_ATTRIBUTION_ENABLED`
  ([#515](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/515))
- fix: redact AWS presigned URL credentials from span attributes
  ([#514](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/514))
- feat(serviceevents): accept bare package tokens (e.g. `myapp`, `src/myapp`) in
  `OTEL_AWS_SERVICE_EVENTS_PACKAGES_INCLUDE`/`_EXCLUDE`, not just `**/…/**` globs
  ([#507](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/507))
- feat: support lite mode on ESM handlers and Node.js 24
  ([#502](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/502))
- fix(serviceevents): key the incident-snapshot dedup hash on operation + bounded throw-site origin (`basename.function`)
  ([#509](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/509))
- refactor(serviceevents): make the endpoint span processor framework-agnostic
- fix(serviceevents): gate incident trace correlation on the SAMPLED flag and harden incident dedup/rate-limiting
- feat: feat: add OTel lite SDK for Lambda cold start optimization
  ([#493](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/493))

## v0.12.0 - 2026-06-18

- feat: add ServiceEvents deep observability instrumentation — endpoint, function-call,
  deployment, and incident-snapshot telemetry with profiling support
  ([#467](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/467))
- fix: AWS SDK v3 span creation when using `@smithy/core` >= 3.24.0 (`@smithy/smithy-client` >= 4.13.0)
  by backporting the upstream aws-sdk instrumentation fix via patch
  ([#467](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/467))
- Fix(lambda-layer): CompactConsoleLogRecordExporter output with CloudWatch OTLP backend schema.
  Field renames: `timestamp` → `timeUnixNano`, `observedTimestamp` → `observedTimeUnixNano`,
  `instrumentationScope` → `scope`, `traceFlags` → `flags`. Attribute values preserve native
  types.
  ([#392](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/392))
- (**Breaking Change**) refactor: remove BedrockRuntime, SecretsManager, StepFunction, SNS instrumentation patches.
  ([#446](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/446))
- feat: add Bedrock AgentCore data plane instrumentation
  ([#455](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/455))
- suppress /ping endpoint instrumentation for HTTP libraries in AgentCore
  ([#453](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/453))
- feat(agent-observability): remove LLO handler from OTLP span exporter
  ([#464](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/464))
- feat: add Dynamic Instrumentation — opt-in, on-demand runtime snapshot capture.
  ([#466](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/466))

## v0.11.0 - 2026-04-30

- Support environment-configured endpoint visibility for HTTP operation names
  ([#388](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/388))
- enhancement(agent-observability): add undici to default enabled instrumentations
  ([#421](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/421))
- feat: auto-detect and mutually exclude native vs third-party agentic instrumentors
  ([#417](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/417))
- fix(agent-observability): fall back to OTEL_EXPORTER_OTLP_ENDPOINT for unsampled spans
  ([#420](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/420))
- feat(agent-observability): add GenAiNestedClientSpanProcessor to deduplicate nested CLIENT spans
  ([#413](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/413))
- feat: add BaggageSpanProcessor by default with OTEL_BAGGAGE_SPAN_ATTRIBUTE_KEYS support
  ([#415](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/415))
- feat(agent-observability): register custom instrumentations in OTEL_NODE_ENABLED_INSTRUMENTATIONS default
  ([#414](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/414))
- fix: Respect OTEL_EXPORTER_OTLP_ENDPOINT in agent observability endpoint configuration
  ([#411](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/411))
- feat(llo-handler): add gen_ai.input.messages, gen_ai.output.messages, and gen_ai.system_instructions support
  ([#412](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/412))
- feat(instrumentation-openai-agents): Add native OpenAI Agents instrumentation support
  ([#401](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/401))
- feat(instrumentation-vercel-ai): Add native Vercel AI instrumentation support
  ([#394](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/394))
- feat(instrumentation-langchain): Add native LangChain instrumentation support
  ([#391](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/391))

## v0.10.0 - 2026-04-03

- Fix UnknownRemoteService/UnknownRemoteOperation for Next.js fetch by supporting new HTTP semantic conventions
  (`server.address`, `server.port`, `http.request.method`, `url.full`, `url.path`) as fallbacks
  ([#366](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/366))

## v0.9.0 - 2026-02-11

### Breaking Changes

- Update minimum Node.js version requirement from 14 to 18, aligning with upstream OpenTelemetry JS support
  ([#312](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/312))
- Upgrade OpenTelemetry dependencies to 2.x (core packages 2.5.0, experimental packages 0.211.0)
  ([#314](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/314))
  ([#315](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/347))

### Enhancements

- Add Service and Environment dimensions to EMF metrics when `OTEL_METRICS_ADD_APPLICATION_SIGNALS_DIMENSIONS` is enabled.
  Supports platform-aware environment defaults (Lambda, EC2, ECS, EKS).
  ([#299](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/299))
- Add support for Node.js 24
  ([#352](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/352))

### Maintenance

- Update AWS SDK to 3.982.0 to fix @smithy/config-resolver vulnerability (GHSA-6475-r3vj-m8vf) and CVE-2026-0994
  ([#312](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/312))
  ([#346](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/346))

### Bugfixes

- Fix Lambda layer AWS SDK instrumentation not working after OTel 2.x upgrade by externalizing require-in-the-middle from webpack bundle
  ([#349](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/349))
- Fix UDP exporter e2e test by updating sample app to OTel 2.x dependencies
  ([#350](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/350))
- Use `module.register` instead of `--experimental-loader` for Lambda ESM handlers
  ([#359](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/359))

## v0.8.1 - 2025-12-17

### Bugfixes

- Fix issue where UDP Exporter throws error in async callback, which isn't caught
  ([#289](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/259))

## v0.8.0 - 2025-10-08

### Enhancements

- Support X-Ray Trace Id extraction from Lambda Context object, and respect user-configured OTEL_PROPAGATORS in AWS Lamdba instrumentation
  ([#259](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/259))

### Bugfixes

- Fix issue where UDP Exporter throws error in async callback, which isn't caught
  ([#289](https://github.com/aws-observability/aws-otel-js-instrumentation/pull/259))
