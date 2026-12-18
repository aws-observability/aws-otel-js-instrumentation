// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { diag, metrics } from '@opentelemetry/api';
import { emptyResource } from '@opentelemetry/resources';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { AlwaysOnSampler, Sampler, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import * as opentelemetry from '@opentelemetry/sdk-node';
import * as assert from 'assert';
import * as sinon from 'sinon';
import { AlwaysRecordSampler, isRecordForcingSampler, RECORD_FORCING_SAMPLER_KEY } from '../src/always-record-sampler';
import { AttributePropagatingSpanProcessor } from '../src/attribute-propagating-span-processor';
import {
  ApplicationSignalsExporterProvider,
  AwsOpentelemetryConfigurator,
  createAwsOtlpMetricExporter,
} from '../src/aws-opentelemetry-configurator';
import { AwsSpanMetricsProcessor } from '../src/aws-span-metrics-processor';
import {
  applyApmModeDefaults,
  CloudWatchApmMode,
  DEFAULT_SPAN_METRICS_ENDPOINT,
  DEFAULT_V2_TRACES_ENDPOINT,
  emitsApplicationSignalsMetrics,
  emitsSpanMetrics,
  parseApmMode,
  resolveApmMode,
} from '../src/cloudwatch-apm-mode';
import {
  bindCloudWatchSpanMetrics,
  createCloudWatchSpanMetricsProcessor,
  pluginLoader,
  resetCloudWatchSpanMetricsWiringForTest,
} from '../src/cloudwatch-span-metrics-wiring';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const plugin = require('@aws/cloudwatch-plugin-otel');

const HOST_MANAGED_KEY = Symbol.for('aws.cloudwatch.plugin.otel.host_managed');
const HOST_AWARE_REGISTER_KEY = Symbol.for('aws.cloudwatch.plugin.otel.host_aware_register');

// Every variable these tests touch, restored after each test.
const ENV_KEYS = [
  'OTEL_AWS_APPLICATION_SIGNALS_ENABLED',
  'CLOUDWATCH_APM_MODE',
  'AWS_LAMBDA_FUNCTION_NAME',
  'OTEL_METRICS_EXPORTER',
  'OTEL_TRACES_EXPORTER',
  'OTEL_LOGS_EXPORTER',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_EXPORTER_OTLP_METRICS_PROTOCOL',
  'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_PROPAGATORS',
  'OTEL_NODE_DISABLED_INSTRUMENTATIONS',
  'AGENT_OBSERVABILITY_ENABLED',
];

function snapshotEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
  }
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
}

function setEnv(values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function processorTypes(processors: SpanProcessor[]): string[] {
  return processors.map(p => {
    if (p instanceof plugin.SpanMetricsProcessor) return 'SpanMetricsProcessor';
    if (p instanceof AwsSpanMetricsProcessor) return 'AwsSpanMetricsProcessor';
    if (p instanceof AttributePropagatingSpanProcessor) return 'AttributePropagatingSpanProcessor';
    return p.constructor.name;
  });
}

function customizedProcessors(): SpanProcessor[] {
  const processors: SpanProcessor[] = [];
  AwsOpentelemetryConfigurator.customizeSpanProcessors(processors, emptyResource());
  return processors;
}

async function shutdownAll(processors: SpanProcessor[]): Promise<void> {
  await Promise.all(processors.map(p => p.shutdown().catch(() => {})));
}

describe('CloudWatchApmMode', () => {
  let savedEnv: Record<string, string | undefined>;
  let warn: sinon.SinonStub;
  let info: sinon.SinonStub;
  let error: sinon.SinonStub;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    // Other suites can leave these behind; every test here starts outside Lambda and agent observability.
    setEnv({ AWS_LAMBDA_FUNCTION_NAME: undefined, AGENT_OBSERVABILITY_ENABLED: undefined });
    warn = sinon.stub(diag, 'warn');
    info = sinon.stub(diag, 'info');
    error = sinon.stub(diag, 'error');
    resetCloudWatchSpanMetricsWiringForTest();
  });

  afterEach(() => {
    sinon.restore();
    restoreEnv(savedEnv);
    resetCloudWatchSpanMetricsWiringForTest();
  });

  function messages(stub: sinon.SinonStub): string[] {
    return stub.getCalls().map(call => String(call.args[0]));
  }

  describe('parseApmMode / resolveApmMode', () => {
    it('parses v1, dual and v2 case-insensitively and trims', () => {
      assert.strictEqual(parseApmMode('v1'), CloudWatchApmMode.V1);
      assert.strictEqual(parseApmMode(' DUAL '), CloudWatchApmMode.DUAL);
      assert.strictEqual(parseApmMode('V2'), CloudWatchApmMode.V2);
    });

    it('treats unset and blank as v1 and an unknown value as invalid', () => {
      assert.strictEqual(parseApmMode(undefined), CloudWatchApmMode.V1);
      assert.strictEqual(parseApmMode('  '), CloudWatchApmMode.V1);
      assert.strictEqual(parseApmMode('v3'), undefined);
    });

    it('resolves the mode only with Application Signals enabled outside Lambda', () => {
      // The same check as AwsOpentelemetryConfigurator.isApplicationSignalsEnabled: no trimming.
      assert.strictEqual(
        resolveApmMode({ OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true ', CLOUDWATCH_APM_MODE: 'dual' }),
        CloudWatchApmMode.V1
      );
      assert.strictEqual(resolveApmMode({ CLOUDWATCH_APM_MODE: 'dual' }), CloudWatchApmMode.V1);
      assert.strictEqual(
        resolveApmMode({ OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'false', CLOUDWATCH_APM_MODE: 'v2' }),
        CloudWatchApmMode.V1
      );
      assert.strictEqual(
        resolveApmMode({ OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'TRUE', CLOUDWATCH_APM_MODE: 'v2' }),
        CloudWatchApmMode.V2
      );
      assert.strictEqual(
        resolveApmMode({
          OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true',
          CLOUDWATCH_APM_MODE: 'v2',
          AWS_LAMBDA_FUNCTION_NAME: 'fn',
        }),
        CloudWatchApmMode.V1
      );
      assert.strictEqual(
        resolveApmMode({ OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true', CLOUDWATCH_APM_MODE: 'bogus' }),
        CloudWatchApmMode.V1
      );
      setEnv({ OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true', CLOUDWATCH_APM_MODE: 'dual' });
      assert.strictEqual(resolveApmMode(), CloudWatchApmMode.DUAL);
    });

    it('maps each mode to the metrics it emits', () => {
      assert.deepStrictEqual(
        [CloudWatchApmMode.V1, CloudWatchApmMode.DUAL, CloudWatchApmMode.V2].map(mode => [
          emitsApplicationSignalsMetrics(mode),
          emitsSpanMetrics(mode),
        ]),
        [
          [true, false],
          [true, true],
          [false, true],
        ]
      );
    });
  });

  describe('applyApmModeDefaults', () => {
    const appSignals = { OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true' };

    it('does nothing and logs nothing without Application Signals', () => {
      const env: Record<string, string | undefined> = { CLOUDWATCH_APM_MODE: 'dual' };
      assert.strictEqual(applyApmModeDefaults(env, undefined), CloudWatchApmMode.V1);
      assert.deepStrictEqual(env, { CLOUDWATCH_APM_MODE: 'dual' });
      assert.strictEqual(info.callCount + warn.callCount, 0);
    });

    it('v1 (unset): logs the mode and changes no variable', () => {
      const env: Record<string, string | undefined> = { ...appSignals };
      assert.strictEqual(applyApmModeDefaults(env, undefined), CloudWatchApmMode.V1);
      assert.deepStrictEqual(env, appSignals);
      assert.deepStrictEqual(messages(info), ['CloudWatch APM mode: v1']);
    });

    it('an invalid value warns and falls back to v1 without defaults', () => {
      const env: Record<string, string | undefined> = { ...appSignals, CLOUDWATCH_APM_MODE: 'v3' };
      assert.strictEqual(applyApmModeDefaults(env, undefined), CloudWatchApmMode.V1);
      assert.deepStrictEqual(env, { ...appSignals, CLOUDWATCH_APM_MODE: 'v3' });
      assert.ok(messages(warn)[0].includes('Invalid CLOUDWATCH_APM_MODE value "v3"'), messages(warn).join());
      assert.deepStrictEqual(messages(info), ['CloudWatch APM mode: v1']);
    });

    it('is ignored on Lambda, with an INFO line only when the mode is set', () => {
      const env: Record<string, string | undefined> = {
        ...appSignals,
        CLOUDWATCH_APM_MODE: 'v2',
        AWS_LAMBDA_FUNCTION_NAME: 'fn',
      };
      assert.strictEqual(applyApmModeDefaults(env, undefined), CloudWatchApmMode.V1);
      assert.strictEqual(env.OTEL_METRICS_EXPORTER, undefined);
      assert.ok(messages(info)[0].includes('ignored on AWS Lambda'));

      info.resetHistory();
      applyApmModeDefaults({ ...appSignals, AWS_LAMBDA_FUNCTION_NAME: 'fn' }, undefined);
      assert.strictEqual(info.callCount, 0);
    });

    it('dual: defaults the OTLP metrics export to the agent on :4318', () => {
      const env: Record<string, string | undefined> = { ...appSignals, CLOUDWATCH_APM_MODE: 'dual' };
      assert.strictEqual(applyApmModeDefaults(env, undefined), CloudWatchApmMode.DUAL);
      assert.strictEqual(env.OTEL_METRICS_EXPORTER, 'otlp');
      assert.strictEqual(env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL, 'http/protobuf');
      assert.strictEqual(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, DEFAULT_SPAN_METRICS_ENDPOINT);
      assert.strictEqual(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, undefined, 'dual leaves traces alone');
      assert.deepStrictEqual(messages(info), ['CloudWatch APM mode: dual']);
    });

    it('v2: also defaults the traces endpoint to :4318', () => {
      const env: Record<string, string | undefined> = { ...appSignals, CLOUDWATCH_APM_MODE: 'v2' };
      assert.strictEqual(applyApmModeDefaults(env, undefined), CloudWatchApmMode.V2);
      assert.strictEqual(env.OTEL_METRICS_EXPORTER, 'otlp');
      assert.strictEqual(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, DEFAULT_SPAN_METRICS_ENDPOINT);
      assert.strictEqual(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, DEFAULT_V2_TRACES_ENDPOINT);
    });

    it('explicit customer settings win', () => {
      const explicit = {
        ...appSignals,
        CLOUDWATCH_APM_MODE: 'v2',
        OTEL_METRICS_EXPORTER: 'none',
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/protobuf',
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://collector:4318/v1/metrics',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4316/v1/traces',
      };
      const env: Record<string, string | undefined> = { ...explicit };
      applyApmModeDefaults(env, undefined);
      assert.deepStrictEqual(env, explicit);
    });

    it('a non-empty generic OTEL_EXPORTER_OTLP_ENDPOINT counts as explicit; an empty one as unset', () => {
      const env: Record<string, string | undefined> = {
        ...appSignals,
        CLOUDWATCH_APM_MODE: 'v2',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
      };
      applyApmModeDefaults(env, undefined);
      assert.strictEqual(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, undefined);
      assert.strictEqual(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, undefined);

      const blank: Record<string, string | undefined> = {
        ...appSignals,
        CLOUDWATCH_APM_MODE: 'v2',
        OTEL_EXPORTER_OTLP_ENDPOINT: ' ',
        OTEL_METRICS_EXPORTER: '',
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: '',
      };
      applyApmModeDefaults(blank, undefined);
      assert.strictEqual(blank.OTEL_METRICS_EXPORTER, 'otlp');
      assert.strictEqual(blank.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, DEFAULT_SPAN_METRICS_ENDPOINT);
      assert.strictEqual(blank.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, DEFAULT_V2_TRACES_ENDPOINT);
    });

    it('with a customer gRPC protocol, no :4318 HTTP endpoint is defaulted', () => {
      const generic: Record<string, string | undefined> = {
        ...appSignals,
        CLOUDWATCH_APM_MODE: 'v2',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf', // ADOT's own default, not the customer's
      };
      applyApmModeDefaults(generic, 'grpc');
      assert.strictEqual(generic.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL, undefined);
      assert.strictEqual(generic.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, undefined);
      assert.strictEqual(generic.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, undefined);

      const perSignal: Record<string, string | undefined> = {
        ...appSignals,
        CLOUDWATCH_APM_MODE: 'v2',
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'grpc',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc',
      };
      applyApmModeDefaults(perSignal, undefined);
      assert.strictEqual(perSignal.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, undefined);
      assert.strictEqual(perSignal.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, undefined);
    });

    it('register applies the mode defaults using the customer protocol, not ADOT default', () => {
      const stub = sinon.stub(opentelemetry.NodeSDK.prototype, 'start');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const register = require('../src/register');
      stub.restore();

      setEnv({ ...appSignals, CLOUDWATCH_APM_MODE: 'dual', OTEL_EXPORTER_OTLP_PROTOCOL: undefined });
      setEnv({ OTEL_METRICS_EXPORTER: undefined, OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: undefined });
      setEnv({ OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: undefined, OTEL_EXPORTER_OTLP_ENDPOINT: undefined });
      register.setAwsDefaultEnvironmentVariables();
      assert.strictEqual(process.env.OTEL_EXPORTER_OTLP_PROTOCOL, 'http/protobuf');
      assert.strictEqual(process.env.OTEL_METRICS_EXPORTER, 'otlp');
      assert.strictEqual(process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, DEFAULT_SPAN_METRICS_ENDPOINT);

      setEnv({
        OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: undefined,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: undefined,
      });
      register.setAwsDefaultEnvironmentVariables();
      assert.strictEqual(process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, undefined);
    });
  });

  describe('configurator wiring', () => {
    let processors: SpanProcessor[] = [];

    beforeEach(() => {
      setEnv({
        OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true',
        CLOUDWATCH_APM_MODE: undefined,
        AWS_LAMBDA_FUNCTION_NAME: undefined,
        AGENT_OBSERVABILITY_ENABLED: undefined,
        OTEL_METRICS_EXPORTER: 'otlp',
      });
    });

    afterEach(async () => {
      await shutdownAll(processors);
      processors = [];
    });

    const V1_PROCESSORS = [
      'AttributeRedactingSpanProcessor',
      'BaggageSpanProcessor',
      'AttributePropagatingSpanProcessor',
      'AwsSpanMetricsProcessor',
    ];

    it('v1 (unset, explicit or invalid): same processors as before, plugin never loaded', () => {
      const load = sinon.spy(pluginLoader, 'load');
      for (const mode of [undefined, 'v1', 'V1', 'bogus']) {
        setEnv({ CLOUDWATCH_APM_MODE: mode });
        const list = customizedProcessors();
        processors.push(...list);
        assert.deepStrictEqual(processorTypes(list), V1_PROCESSORS, `mode ${mode}`);
      }
      assert.strictEqual(load.callCount, 0);
      assert.strictEqual((globalThis as Record<symbol, unknown>)[HOST_MANAGED_KEY], undefined);
    });

    it('dual: Application Signals plus one plugin span metrics processor, and claims the wiring', () => {
      setEnv({ CLOUDWATCH_APM_MODE: 'dual' });
      processors = customizedProcessors();
      assert.deepStrictEqual(processorTypes(processors), [...V1_PROCESSORS, 'SpanMetricsProcessor']);
      assert.strictEqual((globalThis as Record<symbol, unknown>)[HOST_MANAGED_KEY], true);
      assert.ok(messages(info).some(m => m.includes('CloudWatch plugin span metrics enabled')));
    });

    it('v2: no AwsSpanMetricsProcessor and no Application Signals exporter', () => {
      const createExporter = sinon.spy(ApplicationSignalsExporterProvider.Instance, 'createExporter');
      setEnv({ CLOUDWATCH_APM_MODE: 'v2' });
      processors = customizedProcessors();
      assert.deepStrictEqual(processorTypes(processors), [
        'AttributeRedactingSpanProcessor',
        'BaggageSpanProcessor',
        'AttributePropagatingSpanProcessor',
        'SpanMetricsProcessor',
      ]);
      assert.strictEqual(createExporter.callCount, 0);
    });

    it('dual/v2 with an explicit OTEL_METRICS_EXPORTER=none: WARNING and no span metrics', () => {
      for (const [mode, exporters] of [
        ['dual', 'none'],
        ['v2', 'otlp,none'],
      ]) {
        warn.resetHistory();
        setEnv({ CLOUDWATCH_APM_MODE: mode, OTEL_METRICS_EXPORTER: exporters });
        const list = customizedProcessors();
        processors.push(...list);
        assert.ok(!processorTypes(list).includes('SpanMetricsProcessor'), mode);
        assert.ok(
          messages(warn).some(m => m.includes(`CLOUDWATCH_APM_MODE=${mode} but OTEL_METRICS_EXPORTER=none`)),
          messages(warn).join()
        );
      }
    });

    it('other metrics exporters (awsemf, otlp/sigv4) do not disable span metrics', () => {
      for (const exporters of ['awsemf', 'otlp/sigv4', 'console']) {
        setEnv({ CLOUDWATCH_APM_MODE: 'dual', OTEL_METRICS_EXPORTER: exporters });
        const list = customizedProcessors();
        processors.push(...list);
        assert.ok(processorTypes(list).includes('SpanMetricsProcessor'), exporters);
      }
    });

    it('is ignored without Application Signals and on Lambda', () => {
      setEnv({ OTEL_AWS_APPLICATION_SIGNALS_ENABLED: undefined, CLOUDWATCH_APM_MODE: 'v2' });
      processors.push(...customizedProcessors());
      assert.deepStrictEqual(processorTypes(processors), ['AttributeRedactingSpanProcessor', 'BaggageSpanProcessor']);

      setEnv({ OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true', AWS_LAMBDA_FUNCTION_NAME: 'fn' });
      const lambda = customizedProcessors();
      processors.push(...lambda);
      assert.ok(!processorTypes(lambda).includes('SpanMetricsProcessor'));
      assert.ok(!processorTypes(lambda).includes('AwsSpanMetricsProcessor'), 'Lambda keeps its own behavior');
    });

    it('leaves span metrics to an older standalone plugin register that patched NodeSDK', () => {
      class SpanMetricsNodeSDK {}
      const nodeSdk = sinon.stub(pluginLoader, 'nodeSdkClass').returns(SpanMetricsNodeSDK);
      setEnv({ CLOUDWATCH_APM_MODE: 'dual' });
      processors = customizedProcessors();
      assert.deepStrictEqual(processorTypes(processors), V1_PROCESSORS);
      assert.ok(messages(warn).some(m => m.includes('An older @aws/cloudwatch-plugin-otel/register hook')));
      assert.strictEqual((globalThis as Record<symbol, unknown>)[HOST_MANAGED_KEY], undefined);

      // A current register (it honors the host claim) does not stop ADOT from wiring the plugin.
      (SpanMetricsNodeSDK as unknown as Record<symbol, unknown>)[HOST_AWARE_REGISTER_KEY] = true;
      const list = customizedProcessors();
      processors.push(...list);
      assert.ok(processorTypes(list).includes('SpanMetricsProcessor'));
      nodeSdk.restore();
    });

    it('logs an error and continues without span metrics when the plugin cannot be loaded', () => {
      sinon.stub(pluginLoader, 'load').throws(new Error('Cannot find module'));
      setEnv({ CLOUDWATCH_APM_MODE: 'v2' });
      processors = customizedProcessors();
      assert.deepStrictEqual(processorTypes(processors), [
        'AttributeRedactingSpanProcessor',
        'BaggageSpanProcessor',
        'AttributePropagatingSpanProcessor',
      ]);
      assert.ok(messages(error).some(m => m.includes('Could not load @aws/cloudwatch-plugin-otel')));
    });

    it('does not claim the wiring when the span metrics processor cannot be constructed', () => {
      const disable = sinon.spy();
      sinon.stub(pluginLoader, 'load').returns({
        SpanMetricsProcessor: class {
          constructor() {
            throw new Error('boom');
          }
        } as unknown as typeof plugin.SpanMetricsProcessor,
        bind: () => {},
        disableAutoConfiguration: disable,
      });
      assert.strictEqual(createCloudWatchSpanMetricsProcessor(), undefined);
      assert.ok(disable.notCalled);
      assert.strictEqual((globalThis as Record<symbol, unknown>)[HOST_MANAGED_KEY], undefined);
      assert.ok(messages(error).some(m => m.includes('Could not load @aws/cloudwatch-plugin-otel')));
    });

    it('claims the wiring through the global key with a plugin that has no disableAutoConfiguration', () => {
      sinon.stub(pluginLoader, 'load').returns({ SpanMetricsProcessor: plugin.SpanMetricsProcessor, bind: () => {} });
      assert.ok(createCloudWatchSpanMetricsProcessor() instanceof plugin.SpanMetricsProcessor);
      assert.strictEqual((globalThis as Record<symbol, unknown>)[HOST_MANAGED_KEY], true);
    });

    it('treats an unreadable NodeSDK export as no older register', () => {
      sinon.stub(pluginLoader, 'nodeSdkClass').throws(new Error('boom'));
      assert.ok(createCloudWatchSpanMetricsProcessor() instanceof plugin.SpanMetricsProcessor);
    });

    it('resolves the real NodeSDK export, which is not patched in this process', () => {
      assert.strictEqual(pluginLoader.nodeSdkClass(), opentelemetry.NodeSDK);
    });
  });

  describe('bindCloudWatchSpanMetrics', () => {
    afterEach(() => metrics.disable());

    it('is a no-op when ADOT did not wire the plugin', () => {
      const bind = sinon.spy();
      sinon.stub(pluginLoader, 'load').returns({ SpanMetricsProcessor: plugin.SpanMetricsProcessor, bind });
      bindCloudWatchSpanMetrics();
      assert.strictEqual(bind.callCount, 0);
      assert.strictEqual(warn.callCount, 0);
    });

    it('binds the SDK MeterProvider registered globally', () => {
      const bind = sinon.spy();
      sinon.stub(pluginLoader, 'load').returns({ SpanMetricsProcessor: plugin.SpanMetricsProcessor, bind });
      createCloudWatchSpanMetricsProcessor();
      const meterProvider = new MeterProvider();
      metrics.setGlobalMeterProvider(meterProvider);
      bindCloudWatchSpanMetrics();
      assert.ok(bind.calledOnceWithExactly(meterProvider));
    });

    it('binds nothing and warns when no metrics exporter was started (no-op provider)', () => {
      const bind = sinon.spy();
      sinon.stub(pluginLoader, 'load').returns({ SpanMetricsProcessor: plugin.SpanMetricsProcessor, bind });
      createCloudWatchSpanMetricsProcessor();
      bindCloudWatchSpanMetrics();
      assert.strictEqual(bind.callCount, 0);
      assert.ok(messages(warn).some(m => m.includes('span metrics (traces.span.metrics.*) are not exported')));
    });

    it('logs an error when binding throws', () => {
      sinon.stub(pluginLoader, 'load').returns({
        SpanMetricsProcessor: plugin.SpanMetricsProcessor,
        bind: () => {
          throw new Error('boom');
        },
      });
      createCloudWatchSpanMetricsProcessor();
      metrics.setGlobalMeterProvider(new MeterProvider());
      bindCloudWatchSpanMetrics();
      assert.ok(messages(error).some(m => m.includes('Failed to bind span metrics')));
    });
  });

  describe('record-forcing samplers', () => {
    it('brands ADOT AlwaysRecordSampler with the key shared with the plugin', () => {
      const sampler = AlwaysRecordSampler.create(new AlwaysOnSampler());
      assert.strictEqual(RECORD_FORCING_SAMPLER_KEY, Symbol.for('aws.otel.sampler.records_all_spans'));
      assert.strictEqual(RECORD_FORCING_SAMPLER_KEY, plugin.RECORD_FORCING_SAMPLER_KEY);
      assert.strictEqual(isRecordForcingSampler(sampler), true);
      assert.strictEqual(plugin.isRecordForcingSampler(sampler), true, 'the plugin recognizes ADOT sampler');
      assert.strictEqual(isRecordForcingSampler(plugin.AlwaysRecordSampler.create(new AlwaysOnSampler())), true);
    });

    it('rejects unbranded samplers, non-objects and throwing lookups', () => {
      assert.strictEqual(isRecordForcingSampler(new AlwaysOnSampler()), false);
      assert.strictEqual(isRecordForcingSampler(undefined), false);
      assert.strictEqual(isRecordForcingSampler(null), false);
      assert.strictEqual(isRecordForcingSampler('AlwaysRecordSampler'), false);
      const hostile = new Proxy(
        {},
        {
          get() {
            throw new Error('boom');
          },
        }
      );
      assert.strictEqual(isRecordForcingSampler(hostile), false);
    });

    it('customizeSampler does not wrap a sampler that already records every span', () => {
      setEnv({ OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true' });
      const pluginSampler: Sampler = plugin.AlwaysRecordSampler.create(new AlwaysOnSampler());
      assert.strictEqual(AwsOpentelemetryConfigurator.customizeSampler(pluginSampler), pluginSampler);
      const plain = new AlwaysOnSampler();
      assert.ok(AwsOpentelemetryConfigurator.customizeSampler(plain) instanceof AlwaysRecordSampler);
    });
  });

  describe('CloudWatch metrics OTLP endpoint message', () => {
    beforeEach(() => {
      setEnv({
        OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'true',
        OTEL_METRICS_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://monitoring.us-east-1.amazonaws.com/v1/metrics',
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/protobuf',
      });
    });

    it('v1 keeps the existing warning', () => {
      setEnv({ CLOUDWATCH_APM_MODE: undefined });
      assert.ok(createAwsOtlpMetricExporter());
      assert.ok(messages(warn).some(m => m.includes('Application Signals is enabled alongside')));
    });

    it('dual and v2 say that span metrics go to the CloudWatch metrics endpoint', () => {
      setEnv({ CLOUDWATCH_APM_MODE: 'v2' });
      assert.ok(createAwsOtlpMetricExporter());
      assert.ok(!messages(warn).some(m => m.includes('Application Signals is enabled alongside')));
      assert.ok(messages(info).some(m => m.includes('CLOUDWATCH_APM_MODE=v2: the span metrics')));
    });
  });
});
