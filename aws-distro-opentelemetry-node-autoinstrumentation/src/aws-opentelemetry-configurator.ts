// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
// Modifications Copyright The OpenTelemetry Authors. Licensed under the Apache License 2.0 License.

import { TextMapPropagator, diag } from '@opentelemetry/api';
import { getPropagator } from '@opentelemetry/auto-configuration-propagators';
import { getResourceDetectors as getResourceDetectorsFromEnv } from '@opentelemetry/auto-instrumentations-node';
import { getNumberFromEnv, getStringFromEnv, getStringListFromEnv, parseKeyPairsIntoRecord } from '@opentelemetry/core';
import { OTLPMetricExporter as OTLPGrpcOTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import { OTLPMetricExporter as OTLPProtoOTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { CompressionAlgorithm } from '@opentelemetry/otlp-exporter-base';
import {
  AggregationTemporalityPreference,
  OTLPMetricExporter as OTLPHttpOTLPMetricExporter,
} from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter as OTLPGrpcTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPTraceExporter as OTLPHttpTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as OTLPProtoTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { OTLPLogExporter as OTLPGrpcLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { OTLPLogExporter as OTLPHttpLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as OTLPProtoLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { ZipkinExporter } from '@opentelemetry/exporter-zipkin';
import { AWSXRayIdGenerator } from '@opentelemetry/id-generator-aws-xray';
import { Instrumentation } from '@opentelemetry/instrumentation';
import { awsEc2Detector, awsEcsDetector, awsEksDetector } from '@opentelemetry/resource-detector-aws';
import {
  Resource,
  ResourceDetectionConfig,
  detectResources,
  defaultResource,
  envDetector,
  hostDetector,
  processDetector,
  resourceFromAttributes,
  ResourceDetector,
} from '@opentelemetry/resources';
import {
  AggregationType,
  AggregationSelector,
  ConsoleMetricExporter,
  InstrumentType,
  MeterProvider,
  PeriodicExportingMetricReader,
  PushMetricExporter,
} from '@opentelemetry/sdk-metrics';
import type { AggregationOption, IMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace-base';
import type { IdGenerator, Sampler, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import {
  BatchLogRecordProcessor,
  ConsoleLogRecordExporter,
  LogRecordExporter,
  LogRecordProcessor,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import { SEMRESATTRS_TELEMETRY_AUTO_VERSION } from '@opentelemetry/semantic-conventions';
import { AlwaysRecordSampler, isRecordForcingSampler } from './always-record-sampler';
import {
  CLOUDWATCH_APM_MODE_CONFIG,
  CloudWatchApmMode,
  emitsApplicationSignalsMetrics,
  emitsSpanMetrics,
  resolveApmMode,
} from './cloudwatch-apm-mode';
import { createCloudWatchSpanMetricsProcessor } from './cloudwatch-span-metrics-wiring';
import { AttributePropagatingSpanProcessorBuilder } from './attribute-propagating-span-processor-builder';
import { AttributeRedactingSpanProcessor } from './attribute-redacting-span-processor';
import { AwsBatchUnsampledSpanProcessor } from './aws-batch-unsampled-span-processor';
import { AwsMetricAttributesSpanExporterBuilder } from './aws-metric-attributes-span-exporter-builder';
import { AwsSpanMetricsProcessorBuilder } from './aws-span-metrics-processor-builder';
import { OTLPAwsSpanExporter } from './exporter/otlp/aws/traces/otlp-aws-span-exporter';
import { OTLPUdpSpanExporter } from './otlp-udp-exporter';
import { AwsXRayRemoteSampler } from './sampler/aws-xray-remote-sampler';
// This file is generated via `npm run compile`
import { LIB_VERSION } from './version';
import { AWSCloudWatchEMFExporter } from './exporter/aws/metrics/aws-cloudwatch-emf-exporter';
import { OTLPAwsLogExporter } from './exporter/otlp/aws/logs/otlp-aws-log-exporter';
import { OTLPAwsMetricExporter } from './exporter/otlp/aws/metrics/otlp-aws-metric-exporter';
import { OTLPAwsSigV4Options } from './exporter/otlp/aws/common/otlp-aws-base-exporter';
import { loadSigV4RegionFromAwsConfig, resolveSigV4Region } from './exporter/otlp/aws/common/aws-authenticator';
import { isAgentCoreRuntimeEnvironment, isAgentObservabilityEnabled, parseOtelBaggageKeysEnvVar } from './utils';
import { SnapshotSafeIdGenerator } from './snapshot-safe-id-generator';
import { GenAINestedClientSpanProcessor } from './gen-ai-nested-client-span-processor';
import { BaggageSpanProcessor } from '@opentelemetry/baggage-span-processor';
import { AWS_ATTRIBUTE_KEYS } from './aws-attribute-keys';
import { AwsCloudWatchOtlpBatchLogRecordProcessor } from './exporter/otlp/aws/logs/aws-cw-otlp-batch-log-record-processor';
import { ConsoleEMFExporter } from './exporter/aws/metrics/console-emf-exporter';
import { EMFExporterBase } from './exporter/aws/metrics/emf-exporter-base';
import { CompactConsoleLogRecordExporter } from './exporter/console/logs/compact-console-log-exporter';

// The optional `.cn` suffix matches endpoints in the AWS China partition, which serves them under
// amazonaws.com.cn. The patterns stay anchored, so the optional group does not loosen matching:
// a lookalike host such as `xray.cn-north-1.amazonaws.com.cn.example.com` is still rejected.
const AWS_TRACES_OTLP_ENDPOINT_PATTERN = '^https://xray\\.([a-z0-9-]+)\\.amazonaws\\.com(?:\\.cn)?/v1/traces$';
const AWS_LOGS_OTLP_ENDPOINT_PATTERN = '^https://logs\\.([a-z0-9-]+)\\.amazonaws\\.com(?:\\.cn)?/v1/logs$';
// CloudWatch metrics OTLP ingestion is not available in the China partition yet, so the `.cn` form
// is accepted for consistency with the other signals and will sign correctly once it is.
const AWS_METRICS_OTLP_ENDPOINT_PATTERN = '^https://monitoring\\.([a-z0-9-]+)\\.amazonaws\\.com(?:\\.cn)?/v1/metrics$';

// SigV4 signing service for the CloudWatch metrics OTLP endpoint.
const AWS_METRICS_OTLP_SERVICE = 'monitoring';

/**
 * The OTEL_TRACES_EXPORTER, OTEL_METRICS_EXPORTER and OTEL_LOGS_EXPORTER value that selects an OTLP
 * exporter signing every request with SigV4, whatever its endpoint. Unlike `otlp`, it does not
 * depend on recognizing an AWS endpoint, and it replaces a configured Authorization header rather
 * than deferring to it. Matches the Java and Python distributions.
 */
export const OTLP_SIGV4_EXPORTER = 'otlp/sigv4';

const APPLICATION_SIGNALS_ENABLED_CONFIG: string = 'OTEL_AWS_APPLICATION_SIGNALS_ENABLED';
const APPLICATION_SIGNALS_EXPORTER_ENDPOINT_CONFIG: string = 'OTEL_AWS_APPLICATION_SIGNALS_EXPORTER_ENDPOINT';
const METRIC_EXPORT_INTERVAL_CONFIG: string = 'OTEL_METRIC_EXPORT_INTERVAL';
const DEFAULT_METRIC_EXPORT_INTERVAL_MILLIS: number = 60000;
export const AWS_LAMBDA_FUNCTION_NAME_CONFIG: string = 'AWS_LAMBDA_FUNCTION_NAME';
export const AGENT_OBSERVABILITY_ENABLED = 'AGENT_OBSERVABILITY_ENABLED';
const AWS_XRAY_DAEMON_ADDRESS_CONFIG: string = 'AWS_XRAY_DAEMON_ADDRESS';
const FORMAT_OTEL_SAMPLED_TRACES_BINARY_PREFIX = 'T1S';
const FORMAT_OTEL_UNSAMPLED_TRACES_BINARY_PREFIX = 'T1U';
// Follow Python SDK Impl to set the max span batch size
// which will reduce the chance of UDP package size is larger than 64KB
const LAMBDA_SPAN_EXPORT_BATCH_SIZE = 10;
export const LAMBDA_APPLICATION_SIGNALS_REMOTE_ENVIRONMENT: string = 'LAMBDA_APPLICATION_SIGNALS_REMOTE_ENVIRONMENT';

const AWS_OTLP_LOGS_GROUP_HEADER = 'x-aws-log-group';
const AWS_OTLP_LOGS_STREAM_HEADER = 'x-aws-log-stream';
const AWS_EMF_METRICS_NAMESPACE = 'x-aws-metric-namespace';

interface OtlpLogHeaderSetting {
  logGroup?: string;
  logStream?: string;
  namespace?: string;
  isValid: boolean;
}

/**
 * Aws Application Signals Config Provider creates a configuration object that can be provided to
 * the OTel NodeJS SDK for Auto Instrumentation with Application Signals Functionality.
 *
 * The config includes:
 *  - Use AlwaysRecordSampler (wraps around a specified Sampler) to record all spans.
 *  - Add SpanMetricsProcessor to create metrics.
 *  - Add AttributePropagatingSpanProcessor to propagate span attributes from parent to child spans.
 *  - Add AwsMetricAttributesSpanExporter to add more attributes to all spans.
 *
 *  You can control when these customizations are applied using the environment variable
 *  OTEL_AWS_APPLICATION_SIGNALS_ENABLED. This flag is disabled by default.
 *
 *  With Application Signals enabled (outside Lambda), CLOUDWATCH_APM_MODE selects which metrics are
 *  emitted (see CloudWatchApmMode): `v1` (default) is the behavior above; `dual` adds the bundled
 *  CloudWatch plugin span metrics through the OTLP metrics exporter; `v2` emits only those span
 *  metrics and drops AwsSpanMetricsProcessor and the Application Signals metrics exporter. All modes
 *  keep the record-forcing sampler and AwsMetricAttributesSpanExporter.
 */
export class AwsOpentelemetryConfigurator {
  private resource: Resource;
  private instrumentations: Instrumentation[];
  private idGenerator: IdGenerator;
  private sampler: Sampler;
  private spanProcessors: SpanProcessor[];
  private logRecordProcessors: LogRecordProcessor[];
  private propagator: TextMapPropagator;
  private metricReaders: IMetricReader[] | undefined;

  /**
   * The constructor will setup the AwsOpentelemetryConfigurator object to be able to provide a
   * configuration for ADOT JavaScript Auto-Instrumentation.
   *
   * The `instrumentations` are the desired Node auto-instrumentations to be used when using ADOT JavaScript.
   * The auto-Instrumentions are usually populated from OTel's `getNodeAutoInstrumentations()` method from the
   * `@opentelemetry/auto-instrumentations-node` NPM package, and may have instrumentation patching applied.
   *
   * @constructor
   * @param {Instrumentation[]} instrumentations - Auto-Instrumentations to be added to the ADOT Config
   */
  public constructor(instrumentations: Instrumentation[], useXraySampler: boolean = false) {
    // When Agent Observability is enabled, disable Application Signals dimensions by default
    // This can be overridden by explicitly setting the env var
    if (isAgentObservabilityEnabled() && process.env['OTEL_METRICS_ADD_APPLICATION_SIGNALS_DIMENSIONS'] === undefined) {
      process.env['OTEL_METRICS_ADD_APPLICATION_SIGNALS_DIMENSIONS'] = 'false';
    }

    /*
     * Set and Detect Resources via Resource Detectors
     *
     * The configurator must create and detect resources in order to populate any detected
     * resources into the Resource that is provided to the processors, exporters, and samplers
     * that are instantiated in the configurator. Otherwise, if only OTel handles resource
     * detection in the SDK, the AWS processors/exporters/samplers will lack such detected
     * resources in their respective resources.
     */
    // Start with defaultResource() to include the default service.name (unknown_service:<process>)
    // OTel 2.x: resourceFromAttributes({}) doesn't include default service name
    let autoResource: Resource = defaultResource();
    autoResource = this.customizeVersions(autoResource);

    // The following if/else block is based on upstream's logic
    // https://github.com/open-telemetry/opentelemetry-js/blob/95edbd9992434f31f50532fedb3c7e8db5164479/experimental/packages/opentelemetry-sdk-node/src/sdk.ts#L125-L129
    // In all cases, we want to include the Env Detector (Sync) and the AWS Resource Detectors
    let defaultDetectors: ResourceDetector[] = [];
    if (process.env.OTEL_NODE_RESOURCE_DETECTORS != null) {
      defaultDetectors = getResourceDetectorsFromEnv();
      // Add Env/AWS Resource Detectors if not present
      const resourceDetectorsFromEnv: string[] = process.env.OTEL_NODE_RESOURCE_DETECTORS.split(',');
      if (!resourceDetectorsFromEnv.includes('aws')) {
        defaultDetectors.push(awsEc2Detector, awsEcsDetector, awsEksDetector);
      }
      if (!resourceDetectorsFromEnv.includes('env')) {
        defaultDetectors.push(envDetector);
      }
    } else if (isLambdaEnvironment() || isAgentObservabilityEnabled()) {
      // Only keep env detector here
      defaultDetectors.push(envDetector);
    } else {
      // envDetector needs to be last so it can override any conflicting resource attributes.
      defaultDetectors = [processDetector, hostDetector, awsEc2Detector, awsEcsDetector, awsEksDetector, envDetector];
    }

    const internalConfig: ResourceDetectionConfig = {
      detectors: defaultDetectors,
    };

    autoResource = this.customizeResource(autoResource.merge(detectResources(internalConfig)));
    this.resource = autoResource;

    this.instrumentations = instrumentations;
    this.propagator = getPropagator();

    // TODO: Consider removing AWSXRayIdGenerator as it is not needed
    // Similarly to Java, always use AWS X-Ray Id Generator
    // https://github.com/aws-observability/aws-otel-java-instrumentation/blob/a011b8cc29ee32b7f668c04ccfdf64cd30de467c/awsagentprovider/src/main/java/software/amazon/opentelemetry/javaagent/providers/AwsTracerCustomizerProvider.java#L36
    // AgentCore Runtime can start sessions from a memory snapshot, which repeats the state of Math.random() in
    // every session. Read IDs from the OS instead, so sessions don't repeat IDs.
    this.idGenerator = isAgentCoreRuntimeEnvironment() ? new SnapshotSafeIdGenerator() : new AWSXRayIdGenerator();

    this.sampler = AwsOpentelemetryConfigurator.customizeSampler(
      customBuildSamplerFromEnv(this.resource, useXraySampler)
    );

    // default SpanProcessors with Span Exporters wrapped inside AwsMetricAttributesSpanExporter
    const awsSpanProcessorProvider: AwsSpanProcessorProvider = new AwsSpanProcessorProvider(this.resource);
    this.spanProcessors = awsSpanProcessorProvider.getSpanProcessors();
    this.logRecordProcessors = AwsLoggerProcessorProvider.getlogRecordProcessors();
    AwsOpentelemetryConfigurator.customizeSpanProcessors(this.spanProcessors, this.resource);

    // Capture what the user actually asked for BEFORE checkEmfExporterEnabled strips `awsemf` from
    // the variable. It deletes the variable outright when `awsemf` was the only entry, and an empty
    // variable means `otlp`, so reading it afterwards would turn "EMF only" into "sign metrics to
    // CloudWatch" and publish billable custom metrics nobody requested.
    const requestedMetricsExporters = getEnabledMetricsExportersFromEnv();
    const isEmfEnabled = checkEmfExporterEnabled();
    this.customizeMetricReader(isEmfEnabled, requestedMetricsExporters);
  }

  private customizeVersions(autoResource: Resource): Resource {
    // eslint-disable-next-line @typescript-eslint/typedef
    const DISTRO_VERSION: string = LIB_VERSION;
    const versionSuffix = DISTRO_VERSION + '-aws';
    // OTel 2.x: Resource attributes are immutable, so merge with a new resource
    const versionResource = resourceFromAttributes({
      [SEMRESATTRS_TELEMETRY_AUTO_VERSION]: versionSuffix,
    });
    diag.debug(`@aws/aws-distro-opentelemetry-node-autoinstrumentation - version: ${versionSuffix}`);
    return autoResource.merge(versionResource);
  }

  private customizeResource(resource: Resource) {
    if (isAgentObservabilityEnabled()) {
      // Add aws.service.type if it doesn't exist in the resource
      if (!resource.attributes[AWS_ATTRIBUTE_KEYS.AWS_SERVICE_TYPE]) {
        // OTel 2.x: Resource attributes are immutable, so merge with a new resource
        const serviceTypeResource = resourceFromAttributes({
          [AWS_ATTRIBUTE_KEYS.AWS_SERVICE_TYPE]: 'gen_ai_agent',
        });
        return resource.merge(serviceTypeResource);
      }
    }
    return resource;
  }

  public configure(): Partial<NodeSDKConfiguration> {
    // config.autoDetectResources is set to False, as the resources are detected and added to the
    // resource ahead of time. The resource is needed to be populated ahead of time instead of letting
    // the OTel Node SDK do the population work because the constructed resource was required to build
    // the sampler (if using XRay sampler) and the AwsMetricAttributesSpanExporter and AwsSpanMetricsProcessor
    const config: Partial<NodeSDKConfiguration> = {
      instrumentations: this.instrumentations,
      resource: this.resource,
      idGenerator: this.idGenerator,
      sampler: this.sampler,
      // Error message 'Exporter "otlp" requested through environment variable is unavailable.'
      // will appear from BasicTracerProvider that is used in the OTel JS SDK, even though the
      // span processors are specified
      // https://github.com/open-telemetry/opentelemetry-js/issues/3449
      spanProcessors: this.spanProcessors,
      logRecordProcessors: this.logRecordProcessors,
      autoDetectResources: false,
      textMapPropagator: this.propagator,
    };

    // Passing any reader means upstream stops building readers from OTEL_METRICS_EXPORTER, so
    // customizeMetricReader is responsible for everything it needs to cover.
    if (this.metricReaders) {
      config.metricReaders = this.metricReaders;
    }

    return config;
  }

  static isApplicationSignalsEnabled(): boolean {
    const isApplicationSignalsEnabled: string | undefined = process.env[APPLICATION_SIGNALS_ENABLED_CONFIG];
    if (isApplicationSignalsEnabled === undefined) {
      return false;
    }

    return isApplicationSignalsEnabled.toLowerCase() === 'true';
  }

  static geMetricExportInterval(): number {
    let exportIntervalMillis: number = Number(process.env[METRIC_EXPORT_INTERVAL_CONFIG]);
    diag.debug(`AWS Application Signals Metrics export interval: ${exportIntervalMillis}`);

    // Cap export interval to 60 seconds. This is currently required for metrics-trace correlation to work correctly.
    if (isNaN(exportIntervalMillis) || exportIntervalMillis.valueOf() > DEFAULT_METRIC_EXPORT_INTERVAL_MILLIS) {
      exportIntervalMillis = DEFAULT_METRIC_EXPORT_INTERVAL_MILLIS;

      diag.info(`AWS Application Signals metrics export interval capped to ${exportIntervalMillis}`);
    }

    return exportIntervalMillis;
  }

  static exportUnsampledSpanForAgentObservability(spanProcessors: SpanProcessor[], resource: Resource): void {
    if (!isAgentObservabilityEnabled()) {
      return;
    }

    let tracesEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    if (!tracesEndpoint && process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
      tracesEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, '') + '/v1/traces';
    }

    if (!tracesEndpoint) {
      diag.warn('No traces endpoint configured for agent observability unsampled spans');
      return;
    }

    const spanExporter = new OTLPAwsSpanExporter(tracesEndpoint);

    // Add the unsampled span processor
    spanProcessors.push(new AwsBatchUnsampledSpanProcessor(spanExporter));
  }

  static customizeSpanProcessors(spanProcessors: SpanProcessor[], resource: Resource): void {
    const baggageKeys: Set<string> = parseOtelBaggageKeysEnvVar();

    // This processor modifies attributes in onEnd, so it must run before exporter
    // processors to ensure they observe the redacted values.
    spanProcessors.unshift(new AttributeRedactingSpanProcessor());

    if (isAgentObservabilityEnabled()) {
      // This processor modifies span kind in onEnd, so it must run before exporter
      // processors to ensure they observe the updated kind.
      spanProcessors.unshift(new GenAINestedClientSpanProcessor());

      // We always send 100% spans to Bedrock AgentCore platform for agent observability because
      // AI applications typically have low throughput traffic patterns and require
      // comprehensive monitoring to catch subtle failure modes like hallucinations
      // and quality degradation that sampling could miss.
      this.exportUnsampledSpanForAgentObservability(spanProcessors, resource);

      // Add session.id baggage attribute to span attributes to support AI Agent use cases
      // enabling session ID tracking in spans.
      baggageKeys.add('session.id');
    }

    spanProcessors.push(new BaggageSpanProcessor((key: string) => baggageKeys.has(key)));

    if (!AwsOpentelemetryConfigurator.isApplicationSignalsEnabled()) {
      return;
    }

    diag.info('AWS Application Signals enabled.');

    spanProcessors.push(AttributePropagatingSpanProcessorBuilder.create().build());

    const apmMode: CloudWatchApmMode = resolveApmMode();
    const spanMetricsProcessor: SpanProcessor | undefined = emitsSpanMetrics(apmMode)
      ? AwsOpentelemetryConfigurator.createSpanMetricsProcessor(apmMode)
      : undefined;
    if (!emitsApplicationSignalsMetrics(apmMode)) {
      // v2: no AwsSpanMetricsProcessor and no Application Signals metrics exporter. resolveApmMode
      // never returns v2 on Lambda, so the Lambda-only processors below are not needed here.
      if (spanMetricsProcessor) {
        spanProcessors.push(spanMetricsProcessor);
      }
      return;
    }

    const applicationSignalsMetricExporter: PushMetricExporter =
      ApplicationSignalsExporterProvider.Instance.createExporter();
    const periodicExportingMetricReader: PeriodicExportingMetricReader = new PeriodicExportingMetricReader({
      exporter: applicationSignalsMetricExporter,
      exportIntervalMillis: AwsOpentelemetryConfigurator.geMetricExportInterval(),
    });

    // Register BatchUnsampledSpanProcessor to export unsampled traces in Lambda
    // when Application Signals enabled
    if (isLambdaEnvironment() && !hasCustomOtlpTraceEndpoint()) {
      const udpSpanExporter = new OTLPUdpSpanExporter(
        getXrayDaemonEndpoint(),
        FORMAT_OTEL_UNSAMPLED_TRACES_BINARY_PREFIX
      );
      const configuredExporter = AwsMetricAttributesSpanExporterBuilder.create(udpSpanExporter, resource).build();
      spanProcessors.push(
        new AwsBatchUnsampledSpanProcessor(configuredExporter, {
          maxExportBatchSize: getSpanExportBatchSize(udpSpanExporter),
        })
      );
      diag.info('Enabled batch unsampled span processor for Lambda environment.');
    }

    // Disable Application Metrics for Lambda environment
    if (!isLambdaEnvironment()) {
      const meterProvider: MeterProvider = new MeterProvider({
        /** Resource associated with metric telemetry  */
        resource: resource,
        readers: [periodicExportingMetricReader],
      });
      spanProcessors.push(
        AwsSpanMetricsProcessorBuilder.create(
          meterProvider,
          resource,
          meterProvider.forceFlush.bind(meterProvider)
        ).build()
      );
    }

    if (spanMetricsProcessor) {
      spanProcessors.push(spanMetricsProcessor);
    }
  }

  /**
   * The CloudWatch plugin span metrics processor for dual and v2, or undefined. Not under an
   * explicit OTEL_METRICS_EXPORTER=none: nothing would export the span metrics. (The plugin would
   * then also not mark spans, as it marks only while it has a MeterProvider to record into.)
   */
  private static createSpanMetricsProcessor(apmMode: CloudWatchApmMode): SpanProcessor | undefined {
    if (getEnabledMetricsExportersFromEnv().includes('none')) {
      diag.warn(
        `${CLOUDWATCH_APM_MODE_CONFIG}=${apmMode} but OTEL_METRICS_EXPORTER=none: span metrics are disabled. ` +
          'Unset OTEL_METRICS_EXPORTER or set it to otlp.'
      );
      return undefined;
    }
    const processor = createCloudWatchSpanMetricsProcessor();
    if (processor) {
      diag.info(
        'CloudWatch plugin span metrics enabled (traces.span.metrics.*), exported by the OTLP metrics exporter'
      );
    }
    return processor;
  }

  /**
   * Decides whether ADOT supplies the metric readers, and builds them if so.
   *
   * Supplying any reader stops the upstream SDK reading OTEL_METRICS_EXPORTER at all, so this either
   * reproduces every requested exporter or supplies nothing. The decision is made before anything is
   * constructed, because some readers (PrometheusExporter) bind a port in their constructor and an
   * abandoned one would hold the port with no metric producer attached.
   *
   * @param isEmfEnabled - whether `awsemf` was requested, as reported by checkEmfExporterEnabled
   * @param requestedExporters - the exporters the user asked for, captured before `awsemf` was
   *   stripped from the environment variable
   */
  private customizeMetricReader(isEmfEnabled: boolean, requestedExporters: string[]) {
    const emfExporter: PushMetricExporter | undefined = isEmfEnabled ? createEmfExporter() : undefined;
    const awsMetricExporter = createAwsOtlpMetricExporter(requestedExporters);
    const sigV4MetricExporter =
      requestedExporters.includes(OTLP_SIGV4_EXPORTER) && !requestedExporters.includes('none')
        ? createOtlpSigV4MetricExporter()
        : undefined;

    // Nothing AWS-specific is needed, so leave metric readers entirely to the upstream SDK. That
    // includes an otlp/sigv4 exporter skipped for invalid configuration: upstream then builds the
    // remaining entries itself and ignores otlp/sigv4, which it does not recognize.
    if (!emfExporter && !awsMetricExporter && !sigV4MetricExporter) {
      return;
    }

    const unsupported = requestedExporters.filter(exporter => !REPRODUCIBLE_METRICS_EXPORTERS.includes(exporter));

    // An entry we cannot reproduce would be lost once ADOT supplies readers. Where the upstream SDK
    // can still build everything itself, hand the whole job back rather than dropping one: metrics
    // that are not signed are visible, a reader that never starts is not.
    if (unsupported.length > 0 && !emfExporter && !sigV4MetricExporter) {
      diag.warn(
        `OTEL_METRICS_EXPORTER value "${unsupported[0]}" cannot be reproduced by the CloudWatch metrics OTLP ` +
          'path, so SigV4 signing was not applied to metrics and metric readers were left to the upstream SDK. ' +
          'Remove it to export metrics directly to CloudWatch.'
      );
      return;
    }

    // Neither EMF nor otlp/sigv4 has an upstream equivalent, so readers must be supplied and an
    // unsupported entry cannot be handed back. Report it as not initialized instead.
    if (unsupported.length > 0) {
      diag.warn(
        `OTEL_METRICS_EXPORTER value "${unsupported[0]}" was not initialized: ADOT supplies the metric ` +
          'readers when the EMF exporter or otlp/sigv4 is enabled, and this value has no equivalent on that path.'
      );
    }

    const readers: IMetricReader[] = [];

    if (emfExporter) {
      // Deliberately not env-aware: the EMF reader has always used the default interval, and reading
      // OTEL_METRIC_EXPORT_INTERVAL here would silently change existing EMF export cadence and the
      // resulting PutLogEvents volume.
      readers.push(new PeriodicExportingMetricReader({ exporter: emfExporter }));
    }

    // An explicit "none" disables the OTLP and remaining readers, matching upstream. The EMF reader is
    // built separately from `awsemf` and is unaffected, as before.
    const metricsDisabled = requestedExporters.includes('none');

    if (awsMetricExporter) {
      readers.push(createPeriodicMetricReaderFromEnv(awsMetricExporter));
    } else if (requestedExporters.includes('otlp') && !metricsDisabled) {
      // Once ADOT supplies any reader, upstream builds none, so a requested `otlp` that the automatic
      // path did not sign - a bearer token, an unsupported protocol, a non-AWS endpoint - is built
      // here the way upstream would build it.
      readers.push(createPeriodicMetricReaderFromEnv(getOtlpMetricExporterFromEnv()));
    }

    if (sigV4MetricExporter) {
      readers.push(createPeriodicMetricReaderFromEnv(sigV4MetricExporter));
    }

    if (!metricsDisabled) {
      readers.push(...createRemainingMetricReaders(requestedExporters));
    }

    this.metricReaders = readers;
  }

  static customizeSampler(sampler: Sampler): Sampler {
    // A sampler that already records every span is not wrapped again; that only adds a call per span.
    if (AwsOpentelemetryConfigurator.isApplicationSignalsEnabled() && !isRecordForcingSampler(sampler)) {
      return AlwaysRecordSampler.create(sampler);
    }
    return sampler;
  }
}

export function customBuildSamplerFromEnv(resource: Resource, useXraySampler: boolean = false): Sampler {
  if (useXraySampler || process.env.OTEL_TRACES_SAMPLER === 'xray') {
    const samplerArgumentEnv: string | undefined = process.env.OTEL_TRACES_SAMPLER_ARG;
    let endpoint: string | undefined = undefined;
    let pollingInterval: number | undefined = undefined;

    if (samplerArgumentEnv !== undefined) {
      const args: string[] = samplerArgumentEnv.split(',');
      for (const arg of args) {
        const equalIndex: number = arg.indexOf('=');
        if (equalIndex === -1) {
          continue;
        }
        const keyValue: string[] = [arg.substring(0, equalIndex), arg.substring(equalIndex + 1)];
        if (keyValue[0] === 'endpoint') {
          endpoint = keyValue[1];
        } else if (keyValue[0] === 'polling_interval') {
          pollingInterval = Number(keyValue[1]);
          if (isNaN(pollingInterval)) {
            pollingInterval = undefined;
            diag.error('polling_interval in OTEL_TRACES_SAMPLER_ARG must be a valid number');
          }
        }
      }
    }

    diag.info('AWS XRay Sampler enabled');
    diag.debug(`XRay Sampler Endpoint: ${endpoint}`);
    diag.debug(`XRay Sampler Polling Interval: ${pollingInterval}`);
    return new AwsXRayRemoteSampler({ resource: resource, endpoint: endpoint, pollingInterval: pollingInterval });
  }

  return buildSamplerFromEnv();
}

export class ApplicationSignalsExporterProvider {
  private static _instance: ApplicationSignalsExporterProvider;
  private constructor() {}
  public static get Instance() {
    return this._instance || (this._instance = new this());
  }

  public createExporter(): PushMetricExporter {
    let protocol: string | undefined = process.env['OTEL_EXPORTER_OTLP_METRICS_PROTOCOL'];
    if (protocol === undefined) {
      protocol = process.env['OTEL_EXPORTER_OTLP_PROTOCOL'];
    }
    if (protocol === undefined) {
      protocol = 'grpc';
    }

    diag.debug(`AWS Application Signals export protocol: ${protocol}`);

    const temporalityPreference: AggregationTemporalityPreference = AggregationTemporalityPreference.DELTA;
    const aggregationPreference: AggregationSelector = this.aggregationSelector;

    if (protocol === 'http/protobuf') {
      let applicationSignalsEndpoint: string | undefined = process.env[APPLICATION_SIGNALS_EXPORTER_ENDPOINT_CONFIG];
      if (applicationSignalsEndpoint === undefined) {
        applicationSignalsEndpoint = 'http://localhost:4316/v1/metrics';
      }
      diag.debug(`AWS Application Signals export endpoint: ${applicationSignalsEndpoint}`);

      return new OTLPHttpOTLPMetricExporter({
        url: applicationSignalsEndpoint,
        temporalityPreference: temporalityPreference,
        aggregationPreference: aggregationPreference,
      });
    }
    if (protocol === 'grpc') {
      let applicationSignalsEndpoint: string | undefined = process.env[APPLICATION_SIGNALS_EXPORTER_ENDPOINT_CONFIG];
      if (applicationSignalsEndpoint === undefined) {
        applicationSignalsEndpoint = 'http://localhost:4315';
      }
      diag.debug(`AWS Application Signals export endpoint: ${applicationSignalsEndpoint}`);

      return new OTLPGrpcOTLPMetricExporter({
        url: applicationSignalsEndpoint,
        temporalityPreference: temporalityPreference,
        aggregationPreference: aggregationPreference,
      });
    }

    throw new Error(`Unsupported AWS Application Signals export protocol: ${protocol}`);
  }

  private aggregationSelector: AggregationSelector = (instrumentType: InstrumentType): AggregationOption => {
    switch (instrumentType) {
      case InstrumentType.HISTOGRAM: {
        return { type: AggregationType.EXPONENTIAL_HISTOGRAM };
      }
    }
    return { type: AggregationType.DEFAULT };
  };
}

// The OpenTelemetry Authors code
// AWS Distro for OpenTelemetry JavaScript needs to copy and adapt code from the upstream OpenTelemetry project because the original implementation doesn't expose certain critical components
// needed for AWS-specific customizations. Specifically, the private configureLoggerProviderFromEnv() from the OpenTelemetry SDK, is a key function that allows us to configure logs exporters based on environment variables,
// By implementing our own version of these methods, we can extend the functionality to detect AWS service endpoints and automatically switch to AWS-specific, OTLPAwsLogExporter.
// Long term, we want to contribute these changes to upstream.
//
// https://github.com/open-telemetry/opentelemetry-js/blob/main/experimental/packages/opentelemetry-sdk-node/src/sdk.ts#L443
//
// Note: OTel 2.x provides getStringFromEnv and getStringListFromEnv natively from @opentelemetry/core.
//
export class AwsLoggerProcessorProvider {
  public static getlogRecordProcessors(): LogRecordProcessor[] {
    const exporters = AwsLoggerProcessorProvider.configureLogExportersFromEnv();

    return exporters.map(exporter => {
      if (exporter instanceof ConsoleLogRecordExporter || exporter instanceof CompactConsoleLogRecordExporter) {
        return new SimpleLogRecordProcessor(exporter);
      } else if (exporter instanceof OTLPAwsLogExporter && isAgentObservabilityEnabled()) {
        return new AwsCloudWatchOtlpBatchLogRecordProcessor(exporter);
      }
      return new BatchLogRecordProcessor(exporter);
    });
  }

  static configureLogExportersFromEnv(): LogRecordExporter[] {
    const otlpExporterLogsEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    const enabledExporters = getStringListFromEnv('OTEL_LOGS_EXPORTER') ?? [];

    if (enabledExporters.length === 0) {
      diag.debug('OTEL_LOGS_EXPORTER is empty. Using default otlp exporter.');
      enabledExporters.push('otlp');
    }

    if (enabledExporters.includes('none')) {
      diag.info('OTEL_LOGS_EXPORTER contains "none". Logger provider will not be initialized.');
      return [];
    }

    const exporters: LogRecordExporter[] = [];

    enabledExporters.forEach(exporter => {
      if (exporter === 'otlp') {
        const protocol = (
          getStringFromEnv('OTEL_EXPORTER_OTLP_LOGS_PROTOCOL') ?? getStringFromEnv('OTEL_EXPORTER_OTLP_PROTOCOL')
        )?.trim();

        switch (protocol) {
          case 'grpc':
            exporters.push(new OTLPGrpcLogExporter());
            break;
          case 'http/json':
            exporters.push(new OTLPHttpLogExporter());
            break;
          case 'http/protobuf':
            exporters.push(AwsLoggerProcessorProvider.configureOtlpProtoLogExporter(otlpExporterLogsEndpoint));
            break;
          case undefined:
          case '':
            exporters.push(new OTLPProtoLogExporter());
            break;
          default:
            diag.warn(`Unsupported OTLP logs protocol: "${protocol}". Using http/protobuf.`);
            exporters.push(AwsLoggerProcessorProvider.configureOtlpProtoLogExporter(otlpExporterLogsEndpoint));
        }
      } else if (exporter === OTLP_SIGV4_EXPORTER) {
        const logExporter = createOtlpSigV4LogExporter();
        if (logExporter) {
          exporters.push(logExporter);
        }
      } else if (exporter === 'console') {
        let logExporter: LogRecordExporter | undefined = undefined;
        if (isLambdaEnvironment()) {
          diag.debug(
            'Lambda environment detected, using CompactConsoleLogRecordExporter instead of ConsoleLogRecordExporter'
          );
          logExporter = new CompactConsoleLogRecordExporter();
        } else {
          logExporter = new ConsoleLogRecordExporter();
        }
        exporters.push(logExporter);
      } else {
        diag.warn(
          `Unsupported OTEL_LOGS_EXPORTER value: "${exporter}". Supported values are: otlp, otlp/sigv4, console, none.`
        );
      }
    });

    return exporters;
  }

  /**
   * Builds the http/protobuf logs exporter: the SigV4-signing exporter for the CloudWatch Logs OTLP
   * endpoint, or upstream's protobuf exporter when the endpoint is not one or the configuration rules
   * signing out.
   *
   * Checks run in the same order as the metrics path, with the bearer check last, so that
   * configuration diagnostics are reported before authentication is decided.
   */
  private static configureOtlpProtoLogExporter(otlpExporterLogsEndpoint: string | undefined): LogRecordExporter {
    if (otlpExporterLogsEndpoint && isAwsOtlpEndpoint(otlpExporterLogsEndpoint, 'logs')) {
      diag.debug('Detected CloudWatch Logs OTLP endpoint. Switching exporter to OTLPAwsLogExporter');

      if (!validateAndFetchLogsHeader().isValid) {
        diag.warn(
          `Invalid configuration for OTLPAwsLogExporter, please configure the environment variable OTEL_EXPORTER_OTLP_LOGS_HEADERS to have values for ${AWS_OTLP_LOGS_GROUP_HEADER} and ${AWS_OTLP_LOGS_STREAM_HEADER}. Falling back to OTLPProtoLogExporter`
        );
      } else if (hasExplicitAuthorizationHeader('OTEL_EXPORTER_OTLP_LOGS_HEADERS')) {
        // An explicit bearer token for this signal wins over automatic SigV4. CloudWatch Logs accepts
        // bearer API keys, so this is a legitimate configuration, and signing would discard the token.
        diag.info(
          'An Authorization header is set in OTEL_EXPORTER_OTLP_LOGS_HEADERS, so bearer authentication ' +
            'is preserved and SigV4 signing was not applied to logs.'
        );
      } else {
        if (hasExplicitAuthorizationHeader('OTEL_EXPORTER_OTLP_HEADERS')) {
          diag.info(
            'An Authorization header is set in the global OTEL_EXPORTER_OTLP_HEADERS. It is not treated as a ' +
              'choice of bearer authentication for logs, so SigV4 signing is still applied. Set ' +
              'OTEL_EXPORTER_OTLP_LOGS_HEADERS instead to use a bearer token for logs.'
          );
        }

        return new OTLPAwsLogExporter(otlpExporterLogsEndpoint.toLowerCase(), {
          compression: CompressionAlgorithm.GZIP,
        });
      }
    }

    return new OTLPProtoLogExporter();
  }
}
// END The OpenTelemetry Authors code

// The OpenTelemetry Authors code
//
// ADOT JS needs the logic to (1) get the SpanExporters from Env and then (2) wrap the SpanExporters with AwsMetricAttributesSpanExporter
// However, the logic to perform (1) is only in the `TracerProviderWithEnvExporters` class, which is not exported publicly.
// `TracerProviderWithEnvExporters` is also responsible for (3) wrapping the SpanExporters inside the Simple/Batch SpanProcessors
// which must happen after (2). Thus in order to perform (1), (2), and (3), we need to add these non-exported methods here.
//
// https://github.com/open-telemetry/opentelemetry-js/blob/01cea7caeb130142cc017f77ea74834a35d0e8d6/experimental/packages/opentelemetry-sdk-node/src/TracerProviderWithEnvExporter.ts
//
// This class is a modified version of TracerProviderWithEnvExporters (extends NodeTracerProvider), without
// any of the TracerProvider functionalities. The AwsSpanProcessorProvider retains the functionality to
// only create the default span processors with exporters specified in `OTEL_TRACES_EXPORTER`. These span
// exporters are wrapped with AwsMetricAttributesSpanExporter when configuring the configureSpanProcessors
//
// Unlike `TracerProviderWithEnvExporters`, `AwsSpanProcessorProvider` does not extend `NodeTracerProvider`.
// The following class member variables are unmodified:
//   - _configuredExporters
//   - _spanProcessors
// The following class member variables are modified:
//   - _hasSpanProcessors (removed)
//   - resource (new)
// The following methods are unmodified:
//   - configureOtlp(), getOtlpProtocol(), configureJaeger(), createExportersFromList(), _getSpanExporter(), filterBlanksAndNulls()
// The following methods are modified:
//   - constructor() (modified)
//     - removed usage of `this.addSpanProcessor(...)`, which calls `super.addSpanProcessor(...)`
//       to register it to the BasicTracerProvider, which should be done later by the OTel JS SDK
//   - configureSpanProcessors(exporters) (modified)
//     - wrap exporters with customizeSpanExporter()
//   - customizeSpanExporter() (new)
//   - getSpanProcessors() (new)
//   - override addSpanProcessor() (removed)
//   - override register() (removed)
//
// TODO: `TracerProviderWithEnvExporters` is not exported, thus its useful static methods that
// provides some default SpanExporter configurations are unavailable. Ideally, we could contribute
// to upstream to export `TracerProviderWithEnvExporters`
export class AwsSpanProcessorProvider {
  private _configuredExporters: SpanExporter[] = [];
  private _spanProcessors: SpanProcessor[] = [];
  private resource: Resource;

  static configureOtlp(): SpanExporter {
    const otlpExporterTracesEndpoint = process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'];
    // eslint-disable-next-line @typescript-eslint/typedef
    let protocol = this.getOtlpProtocol();

    // If `isLambdaEnvironment` is true, we will default to exporting OTel spans via `udp_exporter` to Fluxpump,
    // regardless of whether `AppSignals` is true or false.
    // However, if the customer has explicitly set the `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`,
    // we will continue using the `otlp_exporter` to send OTel traces to the specified endpoint.
    if (!hasCustomOtlpTraceEndpoint() && isLambdaEnvironment()) {
      protocol = 'udp';
    }
    switch (protocol) {
      case 'grpc':
        return new OTLPGrpcTraceExporter();
      case 'http/json':
        return new OTLPHttpTraceExporter();
      case 'http/protobuf':
        if (otlpExporterTracesEndpoint && isAwsOtlpEndpoint(otlpExporterTracesEndpoint, 'xray')) {
          diag.debug('Detected XRay OTLP Traces endpoint. Switching exporter to OtlpAwsSpanExporter');
          return new OTLPAwsSpanExporter(otlpExporterTracesEndpoint.toLowerCase());
        }
        return new OTLPProtoTraceExporter();
      case 'udp':
        diag.debug('Detected AWS Lambda environment and enabling UDPSpanExporter');
        return new OTLPUdpSpanExporter(getXrayDaemonEndpoint(), FORMAT_OTEL_SAMPLED_TRACES_BINARY_PREFIX);
      default:
        diag.warn(`Unsupported OTLP traces protocol: ${protocol}. Using http/protobuf.`);
        if (otlpExporterTracesEndpoint && isAwsOtlpEndpoint(otlpExporterTracesEndpoint, 'xray')) {
          diag.debug('Detected XRay OTLP Traces endpoint. Switching exporter to OtlpAwsSpanExporter');
          return new OTLPAwsSpanExporter(otlpExporterTracesEndpoint.toLowerCase());
        }
        return new OTLPProtoTraceExporter();
    }
  }

  // Aligned with upstream: https://github.com/open-telemetry/opentelemetry-js/blob/main/experimental/packages/opentelemetry-sdk-node/src/utils.ts
  static getOtlpProtocol(): string {
    return (
      getStringFromEnv('OTEL_EXPORTER_OTLP_TRACES_PROTOCOL') ??
      getStringFromEnv('OTEL_EXPORTER_OTLP_PROTOCOL') ??
      'http/protobuf'
    );
  }

  private static configureJaeger() {
    // The JaegerExporter does not support being required in bundled
    // environments. By delaying the require statement to here, we only crash when
    // the exporter is actually used in such an environment.
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { JaegerExporter } = require('@opentelemetry/exporter-jaeger');
      return new JaegerExporter();
    } catch (e) {
      throw new Error(
        `Could not instantiate JaegerExporter. This could be due to the JaegerExporter's lack of support for bundling. If possible, use @opentelemetry/exporter-trace-otlp-proto instead. Original Error: ${e}`
      );
    }
  }

  protected static _registeredExporters: Map<string, () => SpanExporter> = new Map<string, () => SpanExporter>([
    ['otlp', () => this.configureOtlp()],
    [OTLP_SIGV4_EXPORTER, () => createOtlpSigV4SpanExporter()],
    ['zipkin', () => new ZipkinExporter()],
    ['jaeger', () => this.configureJaeger()],
    ['console', () => new ConsoleSpanExporter()],
  ]);

  public constructor(resource: Resource) {
    this.resource = resource;

    // Aligned with upstream: https://github.com/open-telemetry/opentelemetry-js/blob/main/experimental/packages/opentelemetry-sdk-node/src/utils.ts
    let traceExportersList = this.filterBlanksAndNulls(
      Array.from(new Set(getStringListFromEnv('OTEL_TRACES_EXPORTER') ?? []))
    );

    if (traceExportersList[0] === 'none') {
      diag.warn('OTEL_TRACES_EXPORTER contains "none". SDK will not be initialized.');
    } else if (traceExportersList.length === 0) {
      diag.warn('OTEL_TRACES_EXPORTER is empty. Using default otlp exporter.');

      traceExportersList = ['otlp'];
      this.createExportersFromList(traceExportersList);

      this._spanProcessors = this.configureSpanProcessors(this._configuredExporters);
    } else {
      if (traceExportersList.length > 1 && traceExportersList.includes('none')) {
        diag.warn('OTEL_TRACES_EXPORTER contains "none" along with other exporters. Using default otlp exporter.');
        traceExportersList = ['otlp'];
      }

      this.createExportersFromList(traceExportersList);

      if (this._configuredExporters.length > 0) {
        this._spanProcessors = this.configureSpanProcessors(this._configuredExporters);
      } else {
        diag.warn('Unable to set up trace exporter(s) due to invalid exporter and/or protocol values.');
      }
    }
  }

  private createExportersFromList(exporterList: string[]) {
    exporterList.forEach(exporterName => {
      // eslint-disable-next-line @typescript-eslint/typedef
      const exporter = this._getSpanExporter(exporterName);
      if (exporter) {
        this._configuredExporters.push(exporter);
      } else if (!AwsSpanProcessorProvider._registeredExporters.has(exporterName)) {
        // A recognized exporter that returns nothing, such as a misconfigured otlp/sigv4, has already
        // reported why.
        diag.warn(`Unrecognized OTEL_TRACES_EXPORTER value: ${exporterName}.`);
      }
    });
  }

  protected _getSpanExporter(name: string): SpanExporter | undefined {
    return AwsSpanProcessorProvider._registeredExporters.get(name)?.();
  }

  private configureSpanProcessors(exporters: SpanExporter[]): (BatchSpanProcessor | SimpleSpanProcessor)[] {
    return exporters.map(exporter => {
      const configuredExporter: SpanExporter = AwsSpanProcessorProvider.customizeSpanExporter(exporter, this.resource);
      if (exporter instanceof ConsoleSpanExporter) {
        return new SimpleSpanProcessor(configuredExporter);
      } else {
        // Pass the raw exporter, not the wrapped one: the batch size depends on the transport, and
        // customizeSpanExporter may wrap it in AwsMetricAttributesSpanExporter.
        return new BatchSpanProcessor(configuredExporter, {
          maxExportBatchSize: getSpanExportBatchSize(exporter),
        });
      }
    });
  }

  private filterBlanksAndNulls(list: string[]): string[] {
    return list.map(item => item.trim()).filter(s => s !== 'null' && s !== '');
  }

  public static customizeSpanExporter(spanExporter: SpanExporter, resource: Resource): SpanExporter {
    if (AwsOpentelemetryConfigurator.isApplicationSignalsEnabled()) {
      return AwsMetricAttributesSpanExporterBuilder.create(spanExporter, resource).build();
    }
    return spanExporter;
  }

  public getSpanProcessors(): SpanProcessor[] {
    return this._spanProcessors;
  }
}
// END The OpenTelemetry Authors code

// The OpenTelemetry Authors code
//
// We need the logic to build the Sampler from user-defined Environment variables in order
// to wrap the Sampler with an AlwaysRecord sampler. However, this logic is not exported
// in an `index.ts` file, so the portion of code that does this is added here.
//
// TODO: Ideally, upstream's `buildSamplerFromEnv()` method should be exported
// https://github.com/open-telemetry/opentelemetry-js/blob/f047db9da20a7d4394169f812b2d255d934883f1/packages/opentelemetry-sdk-trace-base/src/config.ts#L62
//
// An alternative method is to instantiate a new OTel JS Tracer with an empty config, which
// would also have the (private+readonly) sampler from the `buildSamplerFromEnv()` method.
// https://github.com/open-telemetry/opentelemetry-js/blob/01cea7caeb130142cc017f77ea74834a35d0e8d6/packages/opentelemetry-sdk-trace-base/src/Tracer.ts#L36-L53

// Sampler values copied from upstream (const enum, not importable at runtime):
// https://github.com/open-telemetry/opentelemetry-js/blob/main/packages/opentelemetry-sdk-trace-base/src/config.ts
const SamplerValues = {
  AlwaysOn: 'always_on',
  AlwaysOff: 'always_off',
  ParentBasedAlwaysOn: 'parentbased_always_on',
  ParentBasedAlwaysOff: 'parentbased_always_off',
  TraceIdRatio: 'traceidratio',
  ParentBasedTraceIdRatio: 'parentbased_traceidratio',
} as const;

const FALLBACK_OTEL_TRACES_SAMPLER: string = SamplerValues.AlwaysOn;
const DEFAULT_RATIO: number = 1;

/**
 * Based on environment, builds a sampler, complies with specification.
 * Uses the new OTel 2.x getStringFromEnv API instead of deprecated getEnv().
 */
export function buildSamplerFromEnv(): Sampler {
  const samplerName = getStringFromEnv('OTEL_TRACES_SAMPLER') ?? SamplerValues.ParentBasedAlwaysOn;

  switch (samplerName) {
    case SamplerValues.AlwaysOn:
      return new AlwaysOnSampler();
    case SamplerValues.AlwaysOff:
      return new AlwaysOffSampler();
    case SamplerValues.ParentBasedAlwaysOn:
      return new ParentBasedSampler({
        root: new AlwaysOnSampler(),
      });
    case SamplerValues.ParentBasedAlwaysOff:
      return new ParentBasedSampler({
        root: new AlwaysOffSampler(),
      });
    case SamplerValues.TraceIdRatio:
      return new TraceIdRatioBasedSampler(getSamplerProbabilityFromEnv());
    case SamplerValues.ParentBasedTraceIdRatio:
      return new ParentBasedSampler({
        root: new TraceIdRatioBasedSampler(getSamplerProbabilityFromEnv()),
      });
    default:
      diag.error(`OTEL_TRACES_SAMPLER value "${samplerName}" invalid, defaulting to ${FALLBACK_OTEL_TRACES_SAMPLER}.`);
      return new AlwaysOnSampler();
  }
}

function getSamplerProbabilityFromEnv(): number | undefined {
  const samplerArg = getStringFromEnv('OTEL_TRACES_SAMPLER_ARG');

  if (samplerArg === undefined || samplerArg === '') {
    diag.error(`OTEL_TRACES_SAMPLER_ARG is blank, defaulting to ${DEFAULT_RATIO}.`);
    return DEFAULT_RATIO;
  }

  // eslint-disable-next-line @typescript-eslint/typedef
  const probability = Number(samplerArg);

  if (isNaN(probability)) {
    diag.error(`OTEL_TRACES_SAMPLER_ARG=${samplerArg} was given, but it is invalid, defaulting to ${DEFAULT_RATIO}.`);
    return DEFAULT_RATIO;
  }

  if (probability < 0 || probability > 1) {
    diag.error(
      `OTEL_TRACES_SAMPLER_ARG=${samplerArg} was given, but it is out of range ([0..1]), defaulting to ${DEFAULT_RATIO}.`
    );
    return DEFAULT_RATIO;
  }

  return probability;
}

// END The OpenTelemetry Authors code

/**
 * The reduced Lambda batch size exists to keep UDP datagrams under the 64KB limit (#68), so it
 * applies only to the UDP exporter.
 *
 * Note this is not SigV4-specific: every non-UDP exporter in Lambda is affected, including gRPC or
 * protobuf exporters sending to a local collector, which also go from 10 spans per batch to the
 * upstream default of 512. That is the intended behaviour, since the 64KB datagram limit never
 * applied to them in the first place.
 *
 * The SigV4 exporter is simply where it mattered most: because its exports are serialized (see
 * OTLPAwsBaseExporter), a 2048-span buffer split into roughly 205 batches instead of 4 could exceed
 * OTEL_BSP_EXPORT_TIMEOUT during a flush, and a rejected flush makes BatchSpanProcessorBase skip
 * exporter.shutdown() entirely.
 */
function getSpanExportBatchSize(exporter: SpanExporter) {
  if (isLambdaEnvironment() && exporter instanceof OTLPUdpSpanExporter) {
    return LAMBDA_SPAN_EXPORT_BATCH_SIZE;
  }
  return undefined;
}

export function isLambdaEnvironment() {
  // detect if running in AWS Lambda environment
  return process.env[AWS_LAMBDA_FUNCTION_NAME_CONFIG] !== undefined;
}

function hasCustomOtlpTraceEndpoint() {
  // Check for signal-specific endpoint first, then fall back to generic endpoint
  // per OpenTelemetry OTLP Exporter specification. Empty values are treated as unset.
  return !!(process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] || process.env['OTEL_EXPORTER_OTLP_ENDPOINT']);
}

function getXrayDaemonEndpoint() {
  return process.env[AWS_XRAY_DAEMON_ADDRESS_CONFIG];
}

/**
 * Determines if the given endpoint is either the AWS OTLP Traces or Logs endpoint.
 */
export function isAwsOtlpEndpoint(otlpEndpoint: string, service: string): boolean {
  let pattern = '';
  if (service === 'xray') {
    pattern = AWS_TRACES_OTLP_ENDPOINT_PATTERN;
  } else if (service === 'logs') {
    pattern = AWS_LOGS_OTLP_ENDPOINT_PATTERN;
  } else if (service === AWS_METRICS_OTLP_SERVICE) {
    pattern = AWS_METRICS_OTLP_ENDPOINT_PATTERN;
  } else {
    return false;
  }

  return new RegExp(pattern).test(otlpEndpoint.toLowerCase());
}

/**
 * Checks whether an Authorization header is configured in the given OTLP headers environment
 * variable, which indicates the user has chosen bearer authentication for that signal.
 *
 * Only the variable named here is consulted. In particular, callers pass the signal-specific
 * variable: a global OTEL_EXPORTER_OTLP_HEADERS is a catch-all that may be intended for an unrelated
 * backend, so treating it as consent would let it silently disable SigV4 against an AWS endpoint.
 *
 * Header names are case-insensitive, so the comparison is too.
 */
export function hasExplicitAuthorizationHeader(signalHeadersEnvVar: string): boolean {
  const rawHeaders = process.env[signalHeadersEnvVar];

  if (!rawHeaders) {
    return false;
  }

  return Object.keys(parseKeyPairsIntoRecord(rawHeaders)).some(key => key.toLowerCase() === 'authorization');
}

type OtlpSignal = 'traces' | 'metrics' | 'logs';

const OTLP_SIGV4_DEFAULT_SERVICES: Record<OtlpSignal, string> = {
  traces: 'xray',
  metrics: AWS_METRICS_OTLP_SERVICE,
  logs: 'logs',
};

/**
 * Resolves the signing service for a signal's otlp/sigv4 exporter: AWS_<SIGNAL>_EXPORTER_SERVICE,
 * then AWS_EXPORTER_SERVICE, then the signal's default. This matches the Java and Python
 * distributions.
 */
export function getOtlpSigV4Service(signal: OtlpSignal): string {
  return (
    getStringFromEnv(`AWS_${signal.toUpperCase()}_EXPORTER_SERVICE`) ??
    getStringFromEnv('AWS_EXPORTER_SERVICE') ??
    OTLP_SIGV4_DEFAULT_SERVICES[signal]
  );
}

/**
 * Resolves a signal's OTLP/HTTP endpoint the way upstream does: the signal-specific endpoint as
 * given, then the generic endpoint with the signal path appended, then the local collector default.
 */
export function resolveOtlpHttpEndpoint(signal: OtlpSignal): string {
  const signalEndpoint = getStringFromEnv(`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`);
  if (signalEndpoint) {
    return signalEndpoint;
  }

  const genericEndpoint = getStringFromEnv('OTEL_EXPORTER_OTLP_ENDPOINT');
  if (genericEndpoint) {
    return `${genericEndpoint.endsWith('/') ? genericEndpoint : `${genericEndpoint}/`}v1/${signal}`;
  }

  return `http://localhost:4318/v1/${signal}`;
}

interface OtlpSigV4Settings {
  endpoint: string;
  compression: CompressionAlgorithm;
  sigV4Options: OTLPAwsSigV4Options;
}

/**
 * Validates the configuration of a signal's otlp/sigv4 exporter and resolves its settings.
 *
 * Invalid configuration is logged as an error and only this exporter is skipped, so the other
 * signals and exporters still start. The Java agent fails to start instead, but a throw here happens
 * at preload, outside the SDK's own error handling, and would stop the application from starting.
 */
function resolveOtlpSigV4Settings(signal: OtlpSignal): OtlpSigV4Settings | undefined {
  const signalName = signal.toUpperCase();
  const notCreated = `The otlp/sigv4 ${signal} exporter was not created.`;

  const protocol =
    getStringFromEnv(`OTEL_EXPORTER_OTLP_${signalName}_PROTOCOL`) ??
    getStringFromEnv('OTEL_EXPORTER_OTLP_PROTOCOL') ??
    'http/protobuf';
  if (protocol !== 'http/protobuf') {
    diag.error(
      `otlp/sigv4 requires the http/protobuf protocol, but the ${signal} protocol is "${protocol}". ` +
        `Set OTEL_EXPORTER_OTLP_${signalName}_PROTOCOL=http/protobuf. ${notCreated}`
    );
    return undefined;
  }

  const compression =
    getStringFromEnv(`OTEL_EXPORTER_OTLP_${signalName}_COMPRESSION`) ??
    getStringFromEnv('OTEL_EXPORTER_OTLP_COMPRESSION') ??
    'none';
  if (compression !== 'none' && compression !== 'gzip') {
    diag.error(
      `otlp/sigv4 supports only none or gzip compression, but the ${signal} compression is "${compression}". ` +
        notCreated
    );
    return undefined;
  }

  const endpoint = resolveOtlpHttpEndpoint(signal);
  try {
    new URL(endpoint);
  } catch {
    diag.error(`otlp/sigv4 could not parse the ${signal} endpoint "${endpoint}". ${notCreated}`);
    return undefined;
  }

  // Upstream merges the generic headers into the signal's, so a bearer from either would be sent.
  for (const headersEnvVar of [`OTEL_EXPORTER_OTLP_${signalName}_HEADERS`, 'OTEL_EXPORTER_OTLP_HEADERS']) {
    if (hasExplicitAuthorizationHeader(headersEnvVar)) {
      diag.warn(
        `OTEL_${signalName}_EXPORTER includes otlp/sigv4, so the Authorization header set in ${headersEnvVar} ` +
          `is replaced by SigV4 for ${signal}.`
      );
      break;
    }
  }

  return {
    endpoint,
    compression: compression === 'gzip' ? CompressionAlgorithm.GZIP : CompressionAlgorithm.NONE,
    sigV4Options: {
      service: getOtlpSigV4Service(signal),
      region: resolveSigV4Region(endpoint) ?? loadSigV4RegionFromAwsConfig(),
    },
  };
}

/** Builds the otlp/sigv4 span exporter, or returns undefined if its configuration is invalid. */
export function createOtlpSigV4SpanExporter(): SpanExporter | undefined {
  const settings = resolveOtlpSigV4Settings('traces');
  return settings
    ? new OTLPAwsSpanExporter(settings.endpoint, { compression: settings.compression }, settings.sigV4Options)
    : undefined;
}

/** Builds the otlp/sigv4 log exporter, or returns undefined if its configuration is invalid. */
export function createOtlpSigV4LogExporter(): LogRecordExporter | undefined {
  const settings = resolveOtlpSigV4Settings('logs');
  return settings
    ? new OTLPAwsLogExporter(settings.endpoint, { compression: settings.compression }, settings.sigV4Options)
    : undefined;
}

/** Builds the otlp/sigv4 metric exporter, or returns undefined if its configuration is invalid. */
export function createOtlpSigV4MetricExporter(): PushMetricExporter | undefined {
  const settings = resolveOtlpSigV4Settings('metrics');
  return settings
    ? new OTLPAwsMetricExporter(settings.endpoint, { compression: settings.compression }, settings.sigV4Options)
    : undefined;
}

// OTEL_METRICS_EXPORTER values ADOT can reproduce once it supplies the metric readers itself.
// `awsemf` and `otlp/sigv4` are ADOT's own; the rest mirror the upstream SDK.
const REPRODUCIBLE_METRICS_EXPORTERS = ['otlp', OTLP_SIGV4_EXPORTER, 'awsemf', 'console', 'prometheus'];

/**
 * Reads a strictly positive number from the environment, returning undefined for zero, negatives and
 * unparseable values so the caller falls back to its default.
 *
 * PeriodicExportingMetricReader throws on a non-positive interval or timeout, and the configurator
 * is constructed at preload before the SDK's own try/catch, so an unvalidated value would turn a
 * typo in OTEL_METRIC_EXPORT_INTERVAL into a failure to start the application. The upstream SDK
 * applies the same validation through its internal getNonNegativeNumberFromEnv, which is not
 * exported.
 */
function getPositiveNumberFromEnv(key: string): number | undefined {
  const value = getNumberFromEnv(key);

  if (value === undefined) {
    return undefined;
  }

  if (value <= 0) {
    diag.warn(`${key} must be greater than 0, but is "${process.env[key]}". Using the default instead.`);
    return undefined;
  }

  return value;
}

/**
 * Resolves OTEL_METRICS_EXPORTER using upstream's semantics, where an unset or empty value means
 * `otlp`.
 *
 * Reading the variable directly would miss that default and decline to sign the most natural
 * CloudWatch configuration - setting only OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, which is what the
 * CloudWatch documentation shows - leaving upstream to export unsigned and receive HTTP 403.
 * configureLogExportersFromEnv applies the same default for logs.
 */
function getEnabledMetricsExportersFromEnv(): string[] {
  const enabledExporters = Array.from(new Set(getStringListFromEnv('OTEL_METRICS_EXPORTER') ?? []));

  if (enabledExporters.length === 0) {
    diag.debug('OTEL_METRICS_EXPORTER is empty. Using default otlp exporter.');
    enabledExporters.push('otlp');
  }

  return enabledExporters;
}

/**
 * Builds the SigV4-signing metrics exporter when the configuration targets the CloudWatch metrics
 * OTLP endpoint, and returns undefined otherwise so that upstream's own exporter is left alone.
 *
 * Checks run in the same order as the traces and logs paths, with the bearer check last, so that
 * configuration diagnostics are reported before authentication is decided.
 */
export function createAwsOtlpMetricExporter(requestedExporters?: string[]): PushMetricExporter | undefined {
  const enabledExporters = requestedExporters ?? getEnabledMetricsExportersFromEnv();

  // An explicit "none" disables metrics entirely, matching upstream and the logs path. Without this
  // check, `otlp,none` would still build a reader and publish billable custom metrics.
  if (enabledExporters.includes('none') || !enabledExporters.includes('otlp')) {
    return undefined;
  }

  const otlpMetricsEndpoint = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;

  // Only the signal-specific endpoint is considered, matching the traces and logs paths. A global
  // OTEL_EXPORTER_OTLP_ENDPOINT does not activate SigV4 for any signal today.
  if (!otlpMetricsEndpoint || !isAwsOtlpEndpoint(otlpMetricsEndpoint, AWS_METRICS_OTLP_SERVICE)) {
    return undefined;
  }

  const protocol = (
    getStringFromEnv('OTEL_EXPORTER_OTLP_METRICS_PROTOCOL') ?? getStringFromEnv('OTEL_EXPORTER_OTLP_PROTOCOL')
  )?.trim();

  // CloudWatch OTLP endpoints accept HTTP with protobuf only. Leave any other exporter untouched
  // rather than signing it, so the misconfiguration surfaces as that exporter's own failure.
  if (protocol !== undefined && protocol !== '' && protocol !== 'http/protobuf') {
    diag.warn(
      `Detected CloudWatch metrics OTLP endpoint with unsupported protocol "${protocol}". ` +
        'The CloudWatch OTLP endpoints require http/protobuf, so SigV4 signing was not applied. ' +
        'Set OTEL_EXPORTER_OTLP_METRICS_PROTOCOL=http/protobuf to export metrics directly to CloudWatch.'
    );
    return undefined;
  }

  // An explicit bearer token for this signal wins over automatic SigV4. CloudWatch metrics accepts
  // bearer API keys, so this is a legitimate configuration, and signing would discard the token.
  if (hasExplicitAuthorizationHeader('OTEL_EXPORTER_OTLP_METRICS_HEADERS')) {
    diag.info(
      'An Authorization header is set in OTEL_EXPORTER_OTLP_METRICS_HEADERS, so bearer authentication ' +
        'is preserved and SigV4 signing was not applied to metrics.'
    );
    return undefined;
  }

  if (hasExplicitAuthorizationHeader('OTEL_EXPORTER_OTLP_HEADERS')) {
    diag.info(
      'An Authorization header is set in the global OTEL_EXPORTER_OTLP_HEADERS. It is not treated as a ' +
        'choice of bearer authentication for metrics, so SigV4 signing is still applied. Set ' +
        'OTEL_EXPORTER_OTLP_METRICS_HEADERS instead to use a bearer token for metrics.'
    );
  }

  if (AwsOpentelemetryConfigurator.isApplicationSignalsEnabled()) {
    const apmMode = resolveApmMode();
    if (apmMode === CloudWatchApmMode.V1) {
      diag.warn(
        'Application Signals is enabled alongside a CloudWatch metrics OTLP endpoint. Application Signals ' +
          'metrics continue to use their own pipeline; only metrics from OTEL_METRICS_EXPORTER=otlp are sent ' +
          'to the CloudWatch metrics endpoint.'
      );
    } else {
      diag.info(
        `${CLOUDWATCH_APM_MODE_CONFIG}=${apmMode}: the span metrics and the other metrics from ` +
          'OTEL_METRICS_EXPORTER=otlp are sent to the CloudWatch metrics OTLP endpoint.'
      );
    }
  }

  const compression = getMetricsCompressionFromEnv();

  diag.debug('Detected CloudWatch metrics OTLP endpoint. Switching exporter to OTLPAwsMetricExporter');

  return new OTLPAwsMetricExporter(otlpMetricsEndpoint.toLowerCase(), { compression });
}

// The OpenTelemetry Authors code
//
// Mirrors upstream's getOtlpMetricExporterFromEnv, which @opentelemetry/sdk-node does not export, so
// that a plain `otlp` entry rebuilt by ADOT uses the same exporter upstream would have built.
//
// https://github.com/open-telemetry/opentelemetry-js/blob/main/experimental/packages/opentelemetry-sdk-node/src/utils.ts
function getOtlpMetricExporterFromEnv(): PushMetricExporter {
  const protocol =
    (
      getStringFromEnv('OTEL_EXPORTER_OTLP_METRICS_PROTOCOL') ?? getStringFromEnv('OTEL_EXPORTER_OTLP_PROTOCOL')
    )?.trim() || 'http/protobuf';

  switch (protocol) {
    case 'grpc':
      return new OTLPGrpcOTLPMetricExporter();
    case 'http/json':
      return new OTLPHttpOTLPMetricExporter();
    case 'http/protobuf':
      return new OTLPProtoOTLPMetricExporter();
  }

  diag.warn(`Unsupported OTLP metrics protocol: "${protocol}". Using http/protobuf.`);
  return new OTLPProtoOTLPMetricExporter();
}
// END The OpenTelemetry Authors code

/**
 * Builds readers for the requested exporters other than `otlp` and `otlp/sigv4`, which are built
 * separately, and `awsemf`, which ADOT builds separately too.
 *
 * Only called once the caller has decided to supply readers, so that nothing is constructed on a
 * path that is later abandoned. PrometheusExporter binds its port in the constructor, and an
 * abandoned instance would hold that port with no metric producer attached.
 */
function createRemainingMetricReaders(requestedExporters: string[]): IMetricReader[] {
  const readers: IMetricReader[] = [];

  for (const exporter of requestedExporters) {
    if (exporter === 'console') {
      readers.push(createPeriodicMetricReaderFromEnv(new ConsoleMetricExporter()));
    } else if (exporter === 'prometheus') {
      // PrometheusExporter is itself a MetricReader, so it is not wrapped in a periodic reader.
      readers.push(new PrometheusExporter());
    }
  }

  return readers;
}

/**
 * Builds a periodic reader honouring OTEL_METRIC_EXPORT_INTERVAL and OTEL_METRIC_EXPORT_TIMEOUT,
 * mirroring upstream's getPeriodicExportingMetricReaderFromEnv, including clamping the timeout to
 * the interval. Constructing the reader without these would silently ignore a configured schedule
 * and fall back to the 60s/30s defaults.
 */
function createPeriodicMetricReaderFromEnv(exporter: PushMetricExporter): PeriodicExportingMetricReader {
  const defaultIntervalMillis = 60000;
  const defaultTimeoutMillis = 30000;

  const rawExportIntervalMillis = getPositiveNumberFromEnv('OTEL_METRIC_EXPORT_INTERVAL');
  const rawExportTimeoutMillis = getPositiveNumberFromEnv('OTEL_METRIC_EXPORT_TIMEOUT');

  const exportIntervalMillis = rawExportIntervalMillis ?? defaultIntervalMillis;
  let exportTimeoutMillis = rawExportTimeoutMillis ?? defaultTimeoutMillis;

  if (exportTimeoutMillis > exportIntervalMillis) {
    const timeoutSource =
      rawExportTimeoutMillis != null ? `${rawExportTimeoutMillis}` : `${defaultTimeoutMillis}, default`;
    const intervalSource =
      rawExportIntervalMillis != null ? `${rawExportIntervalMillis}` : `${defaultIntervalMillis}, default`;
    const logMessage =
      `OTEL_METRIC_EXPORT_TIMEOUT (${timeoutSource}) is greater than OTEL_METRIC_EXPORT_INTERVAL ` +
      `(${intervalSource}). Clamping timeout to interval value.`;

    // Only bother users who explicitly set both, matching upstream.
    if (rawExportTimeoutMillis != null && rawExportIntervalMillis != null) {
      diag.warn(logMessage);
    } else {
      diag.info(logMessage);
    }

    exportTimeoutMillis = exportIntervalMillis;
  }

  return new PeriodicExportingMetricReader({ exporter, exportIntervalMillis, exportTimeoutMillis });
}

/**
 * Resolves the metrics compression preference, defaulting to none as upstream does. Unlike the logs
 * exporter, gzip is not forced on, so the user's configuration is respected.
 */
function getMetricsCompressionFromEnv(): CompressionAlgorithm {
  const compression = (
    getStringFromEnv('OTEL_EXPORTER_OTLP_METRICS_COMPRESSION') ?? getStringFromEnv('OTEL_EXPORTER_OTLP_COMPRESSION')
  )?.trim();

  return compression === 'gzip' ? CompressionAlgorithm.GZIP : CompressionAlgorithm.NONE;
}

/**
 * Checks if x-aws-log-group and x-aws-log-stream are present in the headers in order to send logs to
 * AWS OTLP Logs endpoint.
 */
export function validateAndFetchLogsHeader(): OtlpLogHeaderSetting {
  const logHeaders = process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS;

  if (!logHeaders) {
    if (!isLambdaEnvironment()) {
      diag.warn(
        'Missing required configuration: The environment variable OTEL_EXPORTER_OTLP_LOGS_HEADERS must be set with ' +
          `required headers ${AWS_OTLP_LOGS_GROUP_HEADER} and ${AWS_OTLP_LOGS_STREAM_HEADER}. ` +
          `Example: OTEL_EXPORTER_OTLP_LOGS_HEADERS="${AWS_OTLP_LOGS_GROUP_HEADER}=my-log-group,${AWS_OTLP_LOGS_STREAM_HEADER}=my-log-stream"`
      );
    }
    return {
      logGroup: undefined,
      logStream: undefined,
      namespace: undefined,
      isValid: false,
    };
  }

  let logGroup: string | undefined = undefined;
  let logStream: string | undefined = undefined;
  let namespace: string | undefined = undefined;

  for (const pair of logHeaders.split(',')) {
    const splitIndex = pair.indexOf('=');
    if (splitIndex > -1) {
      const key = pair.substring(0, splitIndex);
      const value = pair.substring(splitIndex + 1);

      if (key === AWS_OTLP_LOGS_GROUP_HEADER && value) {
        logGroup = value;
      } else if (key === AWS_OTLP_LOGS_STREAM_HEADER && value) {
        logStream = value;
      } else if (key === AWS_EMF_METRICS_NAMESPACE && value) {
        namespace = value;
      }
    }
  }

  const isValid = !!logGroup && !!logStream;

  return {
    logGroup: logGroup,
    logStream: logStream,
    namespace: namespace,
    isValid: isValid,
  };
}

export function checkEmfExporterEnabled(): boolean {
  const exporterValue = process.env.OTEL_METRICS_EXPORTER;
  if (exporterValue === undefined) {
    return false;
  }

  const exporters = exporterValue.split(',').map(exporter => exporter.trim());

  const index = exporters.indexOf('awsemf');
  if (index === -1) {
    return false;
  }

  exporters.splice(index, 1);

  const newValue = exporters ? exporters.join(',') : undefined;

  if (typeof newValue === 'string' && newValue !== '') {
    process.env.OTEL_METRICS_EXPORTER = newValue;
  } else {
    delete process.env.OTEL_METRICS_EXPORTER;
  }

  return true;
}

/**
 * Create the appropriate EMF exporter based on the environment and configuration.
 *
 * @returns {EMFExporterBase | undefined}
 */
export function createEmfExporter(): EMFExporterBase | undefined {
  let exporter: EMFExporterBase | undefined = undefined;
  const otlpLogHeaderSetting = validateAndFetchLogsHeader();

  if (isLambdaEnvironment() && !otlpLogHeaderSetting.isValid) {
    // Lambda without valid logs http headers - use Console EMF exporter
    exporter = new ConsoleEMFExporter(otlpLogHeaderSetting.namespace);
  } else if (otlpLogHeaderSetting.isValid) {
    // Non-Lambda environment - use CloudWatch EMF exporter
    // If headersResult.isValid is true, then headersResult.logGroup and headersResult.logStream are guaranteed to be strings
    exporter = new AWSCloudWatchEMFExporter(
      otlpLogHeaderSetting.namespace,
      otlpLogHeaderSetting.logGroup as string,
      otlpLogHeaderSetting.logStream as string
    );
  }

  return exporter;
}
