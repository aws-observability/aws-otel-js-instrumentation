// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/* eslint-disable @typescript-eslint/no-explicit-any */

import { instrumentation } from './load-instrumentation';
import { OpenAIAgentsInstrumentation } from '../../../src/instrumentation/instrumentation-openai-agents/instrumentation';
import {
  MODEL_REQUEST_CONTEXT_KEY,
  OpenTelemetryTracingProcessor,
} from '../../../src/instrumentation/instrumentation-openai-agents/tracing-processor';
import { getTestSpans, resetMemoryExporter } from '@opentelemetry/contrib-test-utils';
import * as sinon from 'sinon';
import { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_INPUT_MESSAGES,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_OUTPUT_TYPE,
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_CHOICE_COUNT,
  ATTR_GEN_AI_REQUEST_ENCODING_FORMATS,
  ATTR_GEN_AI_REQUEST_FREQUENCY_PENALTY,
  ATTR_GEN_AI_REQUEST_MAX_TOKENS,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_REQUEST_PRESENCE_PENALTY,
  ATTR_GEN_AI_REQUEST_SEED,
  ATTR_GEN_AI_REQUEST_STOP_SEQUENCES,
  ATTR_GEN_AI_RESPONSE_FINISH_REASONS,
  ATTR_GEN_AI_RESPONSE_ID,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_SYSTEM_INSTRUCTIONS,
  ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
  ATTR_GEN_AI_TOOL_CALL_RESULT,
  ATTR_GEN_AI_TOOL_NAME,
  ATTR_GEN_AI_TOOL_TYPE,
  ATTR_GEN_AI_REQUEST_TEMPERATURE,
  ATTR_GEN_AI_REQUEST_TOP_K,
  ATTR_GEN_AI_REQUEST_TOP_P,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
  ATTR_GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  ATTR_GEN_AI_USAGE_TOTAL_TOKENS,
  ATTR_GEN_AI_WORKFLOW_NAME,
  GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT,
  GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW,
  GEN_AI_PROVIDER_NAME_VALUE_AZURE_AI_OPENAI,
  GEN_AI_PROVIDER_NAME_VALUE_AWS_BEDROCK,
  GEN_AI_PROVIDER_NAME_VALUE_OPENAI,
} from '../../../src/instrumentation/common/semconv';
import {
  AWS_REGION,
  BEDROCK_MODEL,
  FAKE_AWS_ACCESS_KEY_ID,
  FAKE_AWS_SECRET_ACCESS_KEY,
  FAKE_ANTHROPIC_KEY,
  FAKE_COHERE_KEY,
  FAKE_GOOGLE_KEY,
  FAKE_GROQ_KEY,
  FAKE_MISTRAL_KEY,
  FAKE_OPENAI_KEY,
  FAKE_XAI_KEY,
  OPENAI_MODEL,
  OPENAI_RESPONSES_API_CHAT_RESPONSE,
  OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE,
  OPENAI_RESPONSES_API_ERROR_RESPONSE,
  ProviderName,
  ProviderTestCase,
  getProviderCases,
  mockFetchJson,
} from '../test-fixtures';
import { expect } from 'expect';
import { validateOtelGenaiSchema } from '../otel-schema-validator';
import {
  Agent,
  Runner,
  tool,
  OpenAIProvider,
  hostedMcpTool,
  setTraceProcessors,
  webSearchTool,
  withTrace,
} from '@openai/agents';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAzure } from '@ai-sdk/azure';
import { createCohere } from '@ai-sdk/cohere';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import { createMistral } from '@ai-sdk/mistral';
import { createOpenAI } from '@ai-sdk/openai';
import { createXai } from '@ai-sdk/xai';
import OpenAI from 'openai';
import { z } from 'zod';
import { spawnSync } from 'child_process';
import * as assert from 'assert';
import * as path from 'path';

let aisdk: (model: any) => any;
try {
  // TypeScript's legacy Node resolution cannot resolve this package export.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  ({ aisdk } = require('@openai/agents-extensions/ai-sdk'));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
  // OpenAI Agents Extensions <0.5 exports the AI SDK adapter from the package root.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  ({ aisdk } = require('@openai/agents-extensions'));
}

function createAiSdkLanguageModel(pc: ProviderTestCase): any {
  const fetch = mockFetchJson(pc.chatResponse);
  switch (pc.name) {
    case ProviderName.OPENAI:
      return createOpenAI({ apiKey: FAKE_OPENAI_KEY, fetch }).chat(pc.expectedModel);
    case ProviderName.ANTHROPIC:
      return createAnthropic({ apiKey: FAKE_ANTHROPIC_KEY, fetch })(pc.expectedModel);
    case ProviderName.GOOGLE:
      return createGoogleGenerativeAI({ apiKey: FAKE_GOOGLE_KEY, fetch })(pc.expectedModel);
    case ProviderName.GROQ:
      return createGroq({ apiKey: FAKE_GROQ_KEY, fetch })(pc.expectedModel);
    case ProviderName.MISTRAL:
      return createMistral({ apiKey: FAKE_MISTRAL_KEY, fetch }).chat(pc.expectedModel);
    case ProviderName.COHERE:
      return createCohere({ apiKey: FAKE_COHERE_KEY, fetch })(pc.expectedModel);
    case ProviderName.XAI:
      return createXai({ apiKey: FAKE_XAI_KEY, fetch }).chat(pc.expectedModel);
    default:
      throw new Error(`Unsupported AI-SDK provider test case: ${pc.name}`);
  }
}

function createRunner(
  responses: Record<string, unknown>[],
  statusCode: number = 200,
  useResponses: boolean = true
): Runner {
  let callIndex = 0;
  const client = new OpenAI({
    apiKey: FAKE_OPENAI_KEY,
    fetch: async () => {
      const response = responses[callIndex] ?? responses[responses.length - 1];
      callIndex++;
      return new Response(JSON.stringify(response), {
        status: statusCode,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const provider = new OpenAIProvider({ openAIClient: client, useResponses });
  return new Runner({ modelProvider: provider, tracingDisabled: false });
}

function setCaptureContent(enabled: boolean): void {
  const processor = instrumentation._processor as any;
  if (processor) {
    processor._captureMessageContent = enabled;
  }
}

// Walks parent links, since SDK versions with task and turn spans add layers between agent, workflow, and LLM spans.
function isDescendantOf(spans: ReadableSpan[], span: ReadableSpan, ancestor: ReadableSpan): boolean {
  const spansById = new Map(spans.map(s => [s.spanContext().spanId, s]));
  let parent = spansById.get(span.parentSpanContext?.spanId ?? '');
  while (parent) {
    if (parent === ancestor) return true;
    parent = spansById.get(parent.parentSpanContext?.spanId ?? '');
  }
  return false;
}

describe('OpenAI Agents Instrumentation', function () {
  this.timeout(15000);

  beforeEach(() => {
    resetMemoryExporter();
    setCaptureContent(true);
  });

  it('keeps a real OpenAI agent responsive when wrapping or unwrapping fails', function () {
    this.timeout(60000);
    const packageRoot = path.resolve(__dirname, '..', '..', '..');
    const tsNodeRegister = require.resolve('ts-node/register/transpile-only');
    const script = `
const path = require('path');
const mode = process.argv[1];
const { OpenAIAgentsInstrumentation } = require(${JSON.stringify(
      path.join(packageRoot, 'src', 'instrumentation', 'instrumentation-openai-agents', 'instrumentation.ts')
    )});
const agentsCore = require('@openai/agents-core');
const createSpansPath = path.join(
  path.dirname(require.resolve('@openai/agents-core')),
  'tracing',
  'createSpans.js'
);
const createSpans = require(createSpansPath);
const { Agent, Runner, OpenAIProvider } = require('@openai/agents');
const OpenAIImport = require('openai');
const OpenAI = OpenAIImport.default || OpenAIImport;
const { OPENAI_RESPONSES_API_CHAT_RESPONSE } = require(${JSON.stringify(
      path.join(packageRoot, 'test', 'instrumentation', 'test-fixtures.ts')
    )});

(async () => {
  const instrumentation = new OpenAIAgentsInstrumentation();
  let forcedFailures = 0;
  const fail = () => {
    forcedFailures++;
    throw new Error('forced ' + mode + ' failure');
  };

  if (mode === 'wrap') {
    instrumentation._wrap = fail;
    instrumentation._wrapSdkTraceProvider(agentsCore);
    instrumentation._wrapCreateSpansWithOtelContext(createSpans);
  } else {
    instrumentation._wrapSdkTraceProvider(agentsCore);
    instrumentation._wrapCreateSpansWithOtelContext(createSpans);
    instrumentation._unwrap = fail;
    instrumentation._unwrapCreateSpansWithOtelContext(createSpans);
    instrumentation._unpatch();
  }

  if (forcedFailures === 0) throw new Error('the test did not force a wrapper failure');

  const client = new OpenAI({
    apiKey: 'test',
    fetch: async () =>
      new Response(JSON.stringify(OPENAI_RESPONSES_API_CHAT_RESPONSE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  const provider = new OpenAIProvider({ openAIClient: client, useResponses: true });
  const runner = new Runner({ modelProvider: provider, tracingDisabled: false });
  const agent = new Agent({
    name: 'ResilienceAgent',
    instructions: 'Respond directly.',
    model: 'gpt-4o-mini',
  });
  const result = await runner.run(agent, 'What is the capital of France?');
  process.stdout.write('__RESULT__' + String(result.finalOutput));
})().catch(error => {
  process.stderr.write('APP_ERROR ' + ((error && error.stack) || String(error)) + '\\n');
  process.exit(1);
});
`;

    for (const mode of ['wrap', 'unwrap']) {
      const result = spawnSync(process.execPath, ['--require', tsNodeRegister, '-e', script, mode], {
        cwd: packageRoot,
        timeout: 60000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        env: {
          ...process.env,
          TS_NODE_PROJECT: path.join(packageRoot, 'tsconfig.json'),
          TS_NODE_TRANSPILE_ONLY: 'true',
          OTEL_NODE_RESOURCE_DETECTORS: 'none',
          OTEL_TRACES_EXPORTER: 'none',
          OTEL_METRICS_EXPORTER: 'none',
          OTEL_LOGS_EXPORTER: 'none',
          OTEL_AWS_SERVICE_EVENTS_ENABLED: 'false',
        },
      });

      assert.ifError(result.error);
      assert.strictEqual(
        result.status,
        0,
        `OpenAI Agents ${mode} failure exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
      );
      expect(result.stdout).toContain('__RESULT__Paris is the capital of France.');
    }
  });

  describe('agent spans', function () {
    it('creates an invoke_agent span with correct attributes', async () => {
      const agent = new Agent({
        name: 'TestAgent',
        instructions: 'You are a test agent.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'What is the capital of France?');

      const spans = getTestSpans();
      const agentSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent');
      expect(agentSpan).toBeDefined();
      expect(agentSpan!.name).toBe('invoke_agent TestAgent');
      expect(agentSpan!.kind).toBe(SpanKind.INTERNAL);
      expect(agentSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_OPENAI);
      expect(agentSpan!.attributes[ATTR_GEN_AI_AGENT_NAME]).toBe('TestAgent');
      expect(agentSpan!.attributes[ATTR_GEN_AI_OUTPUT_TYPE]).toBe('text');
    });

    it('propagates model from child response to parent agent', async () => {
      const agent = new Agent({
        name: 'MyAgent',
        instructions: 'Be helpful.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Hello');

      const spans = getTestSpans();
      const agentSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent');
      expect(agentSpan).toBeDefined();
      expect(agentSpan!.attributes[ATTR_GEN_AI_RESPONSE_MODEL]).toBe('gpt-4o-mini-2024-07-18');
    });

    it('captures the first user message and final response on the parent agent', async () => {
      const getWeather = tool({
        name: 'get_weather',
        description: 'Get weather for a city',
        parameters: z.object({ city: z.string() }),
        execute: async ({ city }) => `Sunny in ${city}`,
      });
      const agent = new Agent({
        name: 'ConversationAgent',
        instructions: 'Use tools when needed.',
        model: OPENAI_MODEL,
        tools: [getWeather],
      });

      const runner = createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Weather in Tokyo?');

      const agentSpan = getTestSpans().find(
        (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent'
      );
      expect(agentSpan).toBeDefined();

      const inputMessages = JSON.parse(agentSpan!.attributes[ATTR_GEN_AI_INPUT_MESSAGES] as string);
      await validateOtelGenaiSchema(inputMessages, 'gen-ai-input-messages');
      expect(inputMessages).toEqual([
        {
          role: 'user',
          parts: [{ type: 'text', content: 'Weather in Tokyo?' }],
        },
      ]);

      const outputMessages = JSON.parse(agentSpan!.attributes[ATTR_GEN_AI_OUTPUT_MESSAGES] as string);
      await validateOtelGenaiSchema(outputMessages, 'gen-ai-output-messages');
      expect(outputMessages).toEqual([
        {
          role: 'assistant',
          parts: [{ type: 'text', content: 'Paris is the capital of France.' }],
          finish_reason: 'stop',
        },
      ]);
    });

    it('does not propagate model or messages to a non-agent parent', function () {
      const processor = new OpenTelemetryTracingProcessor(
        trace.getTracer('openai-agents-parent-type-test'),
        true
      ) as any;
      const setAttribute = sinon.spy();
      processor._spanMap.set('response-parent', {
        otelSpan: { isRecording: () => true, setAttribute },
        otelContext: undefined,
      });

      processor._propagateModelToAgent('response-parent', OPENAI_MODEL);
      processor._propagateMessagesToAgent(
        'response-parent',
        [{ role: 'user', parts: [{ type: 'text', content: 'Hello' }] }],
        JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'Hi' }], finish_reason: 'stop' }])
      );

      expect(setAttribute.called).toBe(false);
    });

    it('supports task and turn spans from newer OpenAI Agents SDK versions', async () => {
      const processor = new OpenTelemetryTracingProcessor(
        trace.getTracer('openai-agents-task-turn-compatibility-test'),
        true
      );
      const taskSpan = {
        spanId: 'task-span',
        parentId: null,
        spanData: {
          type: 'task',
          name: 'Order workflow',
          usage: {
            input_tokens: 42,
            output_tokens: 9,
            cached_input_tokens: 7,
            cache_write_input_tokens: 3,
            requests: 1,
            total_tokens: 51,
          },
        },
        error: null,
      };
      const agentSpan = {
        spanId: 'agent-span',
        parentId: taskSpan.spanId,
        spanData: {
          type: 'agent',
          name: 'OrderAgent',
          handoffs: ['ReturnsAgent'],
          tools: ['get_order'],
          output_type: 'text',
        },
        error: null,
      };
      const turnSpan = {
        spanId: 'turn-span',
        parentId: agentSpan.spanId,
        spanData: {
          type: 'turn',
          turn: 1,
          agent_name: 'OrderAgent',
          usage: {
            input_tokens: 42,
            output_tokens: 9,
            cached_input_tokens: 7,
            cache_write_input_tokens: 3,
          },
        },
        error: null,
      };
      const generationSpan = {
        spanId: 'generation-span',
        parentId: turnSpan.spanId,
        spanData: {
          type: 'generation',
          model: 'amazon-bedrock:test-model',
          model_config: {
            provider: 'amazon-bedrock',
            temperature: 0.2,
            top_p: 0.8,
            top_k: 40,
            max_tokens: 128,
            frequency_penalty: 0.1,
            presence_penalty: 0.3,
            seed: 7,
            n: 2,
            stop: 'END',
            encoding_formats: 'float',
          },
          input: [{ role: 'user', content: [{ type: 'input_text', text: 'Where is my order?' }] }],
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Your order has shipped.' }],
            },
          ],
          usage: { input_tokens: 42, output_tokens: 9 },
        },
        error: null,
      };

      await processor.onSpanStart(taskSpan as any);
      await processor.onSpanStart(agentSpan as any);
      await processor.onSpanStart(turnSpan as any);
      await processor.onSpanStart(generationSpan as any);
      await processor.onSpanEnd(generationSpan as any);
      await processor.onSpanEnd(turnSpan as any);
      await processor.onSpanEnd(agentSpan as any);
      await processor.onSpanEnd(taskSpan as any);

      const spans = getTestSpans();
      const exportedAgentSpan = spans.find(span => span.name === 'invoke_agent OrderAgent');
      const exportedGenerationSpan = spans.find(span => span.name === 'chat test-model');
      const exportedTurnSpan = spans.find(span => span.name === 'turn');
      const exportedTaskSpan = spans.find(span => span.name === 'invoke_workflow Order workflow');
      expect(exportedAgentSpan).toBeDefined();
      expect(exportedGenerationSpan).toBeDefined();
      expect(exportedTurnSpan).toBeDefined();
      expect(exportedTaskSpan).toBeDefined();

      expect(exportedAgentSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_AWS_BEDROCK);
      expect(exportedAgentSpan!.attributes[ATTR_GEN_AI_RESPONSE_MODEL]).toBe('test-model');
      expect(exportedTurnSpan!.attributes[ATTR_GEN_AI_AGENT_NAME]).toBe('OrderAgent');
      for (const span of [exportedTurnSpan!, exportedTaskSpan!]) {
        expect(span.attributes[ATTR_GEN_AI_USAGE_INPUT_TOKENS]).toBe(42);
        expect(span.attributes[ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]).toBe(9);
        expect(span.attributes[ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]).toBe(7);
        expect(span.attributes[ATTR_GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS]).toBe(3);
      }
      expect(exportedTaskSpan!.attributes[ATTR_GEN_AI_USAGE_TOTAL_TOKENS]).toBe(51);

      const inputMessages = JSON.parse(exportedAgentSpan!.attributes[ATTR_GEN_AI_INPUT_MESSAGES] as string);
      await validateOtelGenaiSchema(inputMessages, 'gen-ai-input-messages');
      expect(inputMessages).toEqual([
        {
          role: 'user',
          parts: [{ type: 'text', content: 'Where is my order?' }],
        },
      ]);

      const outputMessages = JSON.parse(exportedAgentSpan!.attributes[ATTR_GEN_AI_OUTPUT_MESSAGES] as string);
      await validateOtelGenaiSchema(outputMessages, 'gen-ai-output-messages');
      expect(outputMessages).toEqual([
        {
          role: 'assistant',
          parts: [{ type: 'text', content: 'Your order has shipped.' }],
          finish_reason: 'stop',
        },
      ]);

      // No model request was recorded, so the agent's tool names alone don't produce tool definitions.
      expect(exportedAgentSpan!.attributes[ATTR_GEN_AI_TOOL_DEFINITIONS]).toBeUndefined();

      expect(exportedAgentSpan!.attributes['open_ai.agent.handoffs']).toEqual(['ReturnsAgent']);
      expect(exportedAgentSpan!.attributes['open_ai.agent.tools']).toBeUndefined();
      expect(exportedAgentSpan!.attributes['open_ai.agent.name']).toBeUndefined();
      expect(exportedAgentSpan!.attributes['open_ai.agent.output_type']).toBeUndefined();

      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_TEMPERATURE]).toBe(0.2);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_TOP_P]).toBe(0.8);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_TOP_K]).toBe(40);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_MAX_TOKENS]).toBe(128);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_FREQUENCY_PENALTY]).toBe(0.1);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_PRESENCE_PENALTY]).toBe(0.3);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_SEED]).toBe(7);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_CHOICE_COUNT]).toBe(2);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_STOP_SEQUENCES]).toEqual(['END']);
      expect(exportedGenerationSpan!.attributes[ATTR_GEN_AI_REQUEST_ENCODING_FORMATS]).toEqual(['float']);

      expect(exportedTurnSpan!.attributes['open_ai.turn.turn']).toBe(1);
      expect(JSON.parse(exportedTurnSpan!.attributes['open_ai.turn.usage'] as string)).toEqual(turnSpan.spanData.usage);
      expect(exportedTurnSpan!.attributes['open_ai.turn.agent_name']).toBeUndefined();

      expect(exportedTaskSpan!.attributes[ATTR_GEN_AI_OPERATION_NAME]).toBe(
        GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW
      );
      expect(exportedTaskSpan!.attributes[ATTR_GEN_AI_WORKFLOW_NAME]).toBe('Order workflow');
      expect(exportedTaskSpan!.attributes['open_ai.task.name']).toBeUndefined();
      expect(exportedTaskSpan!.attributes['open_ai.task.usage']).toBeUndefined();

      for (const span of spans) {
        expect(Object.keys(span.attributes).some(key => key.startsWith('open_ai.') && key.endsWith('.type'))).toBe(
          false
        );
      }
    });
  });

  describe('response spans', function () {
    it('creates a chat span with usage attributes', async () => {
      const agent = new Agent({
        name: 'ChatAgent',
        instructions: 'You are helpful.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'What is the capital of France?');

      const spans = getTestSpans();
      const chatSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      expect(chatSpan).toBeDefined();
      expect(chatSpan!.kind).toBe(SpanKind.CLIENT);
      expect(chatSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_OPENAI);
      expect(chatSpan!.attributes[ATTR_GEN_AI_RESPONSE_ID]).toBe('resp_abc123');
      expect(chatSpan!.attributes[ATTR_GEN_AI_RESPONSE_MODEL]).toBe('gpt-4o-mini-2024-07-18');
      expect(chatSpan!.attributes[ATTR_GEN_AI_USAGE_INPUT_TOKENS]).toBe(18);
      expect(chatSpan!.attributes[ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]).toBe(8);
    });

    it('maps stop finish reason from message output', async () => {
      const agent = new Agent({
        name: 'Agent',
        instructions: 'Be helpful.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Hello');

      const spans = getTestSpans();
      const chatSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      expect(chatSpan).toBeDefined();
      expect(chatSpan!.attributes[ATTR_GEN_AI_RESPONSE_FINISH_REASONS]).toEqual(['stop']);
    });

    it('maps tool_calls finish reason from function_call output', async () => {
      const getWeather = tool({
        name: 'get_weather',
        description: 'Get weather for a city',
        parameters: z.object({ city: z.string() }),
        execute: async ({ city }) => `Sunny in ${city}`,
      });

      const agent = new Agent({
        name: 'ToolAgent',
        instructions: 'Use tools.',
        model: OPENAI_MODEL,
        tools: [getWeather],
      });

      const runner = createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Weather in Tokyo?');

      const spans = getTestSpans();
      const chatSpans = spans.filter((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      const toolCallSpan = chatSpans.find((s: ReadableSpan) =>
        (s.attributes[ATTR_GEN_AI_RESPONSE_FINISH_REASONS] as string[] | undefined)?.includes('tool_call')
      );
      expect(toolCallSpan).toBeDefined();
    });
  });

  describe('generation spans', function () {
    const compoundProviderCases = [
      { name: ProviderName.OPENAI, rawProvider: 'openai.chat' },
      { name: ProviderName.ANTHROPIC, rawProvider: 'anthropic.messages' },
      { name: ProviderName.GOOGLE, rawProvider: 'google.generative-ai' },
      { name: ProviderName.GROQ, rawProvider: 'groq.chat' },
      { name: ProviderName.MISTRAL, rawProvider: 'mistral.chat' },
      { name: ProviderName.COHERE, rawProvider: 'cohere.chat' },
      { name: ProviderName.XAI, rawProvider: 'xai.chat' },
    ];

    it('translates Bedrock AI-SDK generation spans to GenAI attributes', async () => {
      const bedrockCase = getProviderCases().find(pc => pc.name === ProviderName.BEDROCK)!;
      let callIndex = 0;
      const provider = createAmazonBedrock({
        region: AWS_REGION,
        accessKeyId: FAKE_AWS_ACCESS_KEY_ID,
        secretAccessKey: FAKE_AWS_SECRET_ACCESS_KEY,
        fetch: async () => {
          const response = callIndex++ === 0 ? bedrockCase.toolCallResponse : bedrockCase.chatResponse;
          return new Response(JSON.stringify(response), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      const getWeather = tool({
        name: 'get_weather',
        description: 'Get weather for a city',
        parameters: z.object({ location: z.string() }),
        execute: async ({ location }) => `Sunny in ${location}`,
      });
      const agent = new Agent({
        name: 'BedrockAgent',
        instructions: 'Use the weather tool when needed.',
        model: aisdk(provider(BEDROCK_MODEL)),
        tools: [getWeather],
      });

      await new Runner({ tracingDisabled: false }).run(agent, 'What is the weather in Tokyo?');

      const generationSpans = getTestSpans().filter(
        (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat'
      );
      expect(generationSpans).toHaveLength(2);

      for (const span of generationSpans) {
        expect(span.name).toBe(`chat ${BEDROCK_MODEL}`);
        expect(span.kind).toBe(SpanKind.CLIENT);
        expect(span.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_AWS_BEDROCK);
        expect(span.attributes[ATTR_GEN_AI_REQUEST_MODEL]).toBe(BEDROCK_MODEL);
        expect(span.attributes['open_ai.generation.model']).toBeUndefined();
        expect(span.attributes['open_ai.generation.input']).toBeUndefined();
        expect(span.attributes['open_ai.generation.output']).toBeUndefined();
        expect(span.attributes['open_ai.generation.usage']).toBeUndefined();
        expect(span.attributes['open_ai.generation.model_config']).toBeUndefined();
      }

      const toolCallSpan = generationSpans.find(span =>
        (span.attributes[ATTR_GEN_AI_RESPONSE_FINISH_REASONS] as string[] | undefined)?.includes('tool_call')
      );
      expect(toolCallSpan).toBeDefined();
      expect(toolCallSpan!.attributes[ATTR_GEN_AI_USAGE_INPUT_TOKENS]).toBe(40);
      expect(toolCallSpan!.attributes[ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]).toBe(20);
      const toolCallOutput = JSON.parse(toolCallSpan!.attributes[ATTR_GEN_AI_OUTPUT_MESSAGES] as string);
      expect(toolCallOutput[0].parts).toContainEqual({
        type: 'tool_call',
        id: 'call_bedrock_001',
        name: 'get_weather',
        arguments: { location: 'Tokyo' },
      });

      const finalSpan = generationSpans.find(
        span => (span.attributes[ATTR_GEN_AI_RESPONSE_FINISH_REASONS] as string[] | undefined)?.[0] === 'stop'
      );
      expect(finalSpan).toBeDefined();
      expect(finalSpan!.attributes[ATTR_GEN_AI_USAGE_INPUT_TOKENS]).toBe(18);
      expect(finalSpan!.attributes[ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]).toBe(8);
      const finalInput = JSON.parse(finalSpan!.attributes[ATTR_GEN_AI_INPUT_MESSAGES] as string);
      expect(finalInput.flatMap((message: any) => message.parts)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'tool_call', id: 'call_bedrock_001', name: 'get_weather' }),
          expect.objectContaining({ type: 'tool_call_response', id: 'call_bedrock_001' }),
        ])
      );

      const agentSpan = getTestSpans().find(
        (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent'
      );
      expect(agentSpan).toBeDefined();
      expect(agentSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_AWS_BEDROCK);
      const agentInput = JSON.parse(agentSpan!.attributes[ATTR_GEN_AI_INPUT_MESSAGES] as string);
      expect(agentInput).toEqual([
        {
          role: 'user',
          parts: [{ type: 'text', content: 'What is the weather in Tokyo?' }],
        },
      ]);
      const agentOutput = JSON.parse(agentSpan!.attributes[ATTR_GEN_AI_OUTPUT_MESSAGES] as string);
      expect(agentOutput[0]).toEqual(
        expect.objectContaining({
          role: 'assistant',
          finish_reason: 'stop',
        })
      );
      expect(agentOutput[0].parts).toContainEqual({
        type: 'text',
        content: 'Paris is the capital of France.',
      });
    });

    for (const { name, rawProvider } of compoundProviderCases) {
      it(`resolves ${rawProvider} generation spans`, async () => {
        const providerCase = getProviderCases().find(pc => pc.name === name)!;
        const languageModel = createAiSdkLanguageModel(providerCase);
        expect(languageModel.provider).toBe(rawProvider);

        const agent = new Agent({
          name: `${name}Agent`,
          instructions: 'Be helpful.',
          model: aisdk(languageModel),
        });
        await new Runner({ tracingDisabled: false }).run(agent, 'What is the capital of France?');

        const generationSpan = getTestSpans().find(
          (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat'
        );
        expect(generationSpan).toBeDefined();
        expect(generationSpan!.name).toBe(`chat ${providerCase.expectedModel}`);
        expect(generationSpan!.kind).toBe(SpanKind.CLIENT);
        expect(generationSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(providerCase.expectedProvider);
        expect(generationSpan!.attributes[ATTR_GEN_AI_REQUEST_MODEL]).toBe(providerCase.expectedModel);

        const agentSpan = getTestSpans().find(
          (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent'
        );
        expect(agentSpan).toBeDefined();
        expect(agentSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(providerCase.expectedProvider);
      });
    }

    it('resolves azure.chat generation spans', async () => {
      const openaiCase = getProviderCases().find(pc => pc.name === ProviderName.OPENAI)!;
      const languageModel = createAzure({
        apiKey: FAKE_OPENAI_KEY,
        resourceName: 'test-resource',
        fetch: mockFetchJson(openaiCase.chatResponse),
      }).chat(openaiCase.expectedModel);
      expect(languageModel.provider).toBe('azure.chat');

      const agent = new Agent({
        name: 'AzureAgent',
        instructions: 'Be helpful.',
        model: aisdk(languageModel),
      });
      await new Runner({ tracingDisabled: false }).run(agent, 'What is the capital of France?');

      const generationSpan = getTestSpans().find(
        (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat'
      );
      expect(generationSpan).toBeDefined();
      expect(generationSpan!.name).toBe(`chat ${openaiCase.expectedModel}`);
      expect(generationSpan!.kind).toBe(SpanKind.CLIENT);
      expect(generationSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_AZURE_AI_OPENAI);
      expect(generationSpan!.attributes[ATTR_GEN_AI_REQUEST_MODEL]).toBe(openaiCase.expectedModel);

      const agentSpan = getTestSpans().find(
        (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent'
      );
      expect(agentSpan).toBeDefined();
      expect(agentSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_AZURE_AI_OPENAI);
    });

    it('keeps OpenAI defaults for a native Chat Completions generation span', async () => {
      const openaiCase = getProviderCases().find(pc => pc.name === ProviderName.OPENAI)!;
      const agent = new Agent({
        name: 'ChatCompletionsAgent',
        instructions: 'Be helpful.',
        model: 'gpt-4o',
        modelSettings: {
          temperature: 0.4,
          topP: 0.8,
        },
      });

      await createRunner([openaiCase.chatResponse], 200, false).run(agent, 'Hello');

      const generationSpan = getTestSpans().find(
        (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat'
      );
      expect(generationSpan).toBeDefined();
      expect(generationSpan!.name).toBe('chat gpt-4o');
      expect(generationSpan!.kind).toBe(SpanKind.CLIENT);
      expect(generationSpan!.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_OPENAI);
      expect(generationSpan!.attributes[ATTR_GEN_AI_REQUEST_MODEL]).toBe('gpt-4o');
      expect(generationSpan!.attributes[ATTR_GEN_AI_REQUEST_TEMPERATURE]).toBe(0.4);
      expect(generationSpan!.attributes[ATTR_GEN_AI_REQUEST_TOP_P]).toBe(0.8);
    });
  });

  describe('function spans', function () {
    it('creates an execute_tool span with correct attributes', async () => {
      const getWeather = tool({
        name: 'get_weather',
        description: 'Get weather for a city',
        parameters: z.object({ city: z.string() }),
        execute: async ({ city }) => `Sunny in ${city}`,
      });

      const agent = new Agent({
        name: 'ToolAgent',
        instructions: 'Use tools when asked.',
        model: OPENAI_MODEL,
        tools: [getWeather],
      });

      const runner = createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Weather in Tokyo?');

      const spans = getTestSpans();
      const toolSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'execute_tool');
      expect(toolSpan).toBeDefined();
      expect(toolSpan!.name).toBe('execute_tool get_weather');
      expect(toolSpan!.kind).toBe(SpanKind.INTERNAL);
      expect(toolSpan!.attributes[ATTR_GEN_AI_TOOL_NAME]).toBe('get_weather');
      expect(toolSpan!.attributes[ATTR_GEN_AI_TOOL_TYPE]).toBe('function');
      expect(toolSpan!.attributes[ATTR_GEN_AI_TOOL_CALL_ARGUMENTS]).toBe('{"city":"Tokyo"}');
      expect(toolSpan!.attributes[ATTR_GEN_AI_TOOL_CALL_RESULT]).toBe('Sunny in Tokyo');
    });

    it('omits an empty SDK placeholder result from a real Runner tool span', async () => {
      const emptyTool = tool({
        name: 'empty_tool',
        description: 'Return an empty result',
        parameters: z.object({}),
        execute: async () => '',
      });
      const agent = new Agent({
        name: 'EmptyToolAgent',
        instructions: 'Use the empty tool.',
        model: OPENAI_MODEL,
        tools: [emptyTool],
      });
      const toolCallResponse = {
        ...OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE,
        output: [
          {
            type: 'function_call',
            id: 'fc_empty',
            call_id: 'call_empty',
            name: 'empty_tool',
            arguments: '{}',
            status: 'completed',
          },
        ],
      };

      await createRunner([toolCallResponse, OPENAI_RESPONSES_API_CHAT_RESPONSE]).run(agent, 'Run the empty tool');

      const toolSpan = getTestSpans().find(
        (span: ReadableSpan) => span.attributes[ATTR_GEN_AI_TOOL_NAME] === 'empty_tool'
      );
      expect(toolSpan).toBeDefined();
      expect(toolSpan!.attributes[ATTR_GEN_AI_TOOL_CALL_ARGUMENTS]).toBe('{}');
      expect(toolSpan!.attributes[ATTR_GEN_AI_TOOL_CALL_RESULT]).toBeUndefined();
    });

    it('does not capture tool arguments/result when captureMessageContent is false', async () => {
      setCaptureContent(false);

      const getWeather = tool({
        name: 'get_weather',
        description: 'Get weather',
        parameters: z.object({ city: z.string() }),
        execute: async ({ city }) => `Sunny in ${city}`,
      });

      const agent = new Agent({
        name: 'ToolAgent',
        instructions: 'Use tools.',
        model: OPENAI_MODEL,
        tools: [getWeather],
      });

      const runner = createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Weather?');

      const spans = getTestSpans();
      const toolSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'execute_tool');
      expect(toolSpan).toBeDefined();
      expect(toolSpan!.attributes[ATTR_GEN_AI_TOOL_CALL_ARGUMENTS]).toBeUndefined();
      expect(toolSpan!.attributes[ATTR_GEN_AI_TOOL_CALL_RESULT]).toBeUndefined();
    });
  });

  describe('content capture', function () {
    it('captures input and output messages when enabled', async () => {
      const agent = new Agent({
        name: 'ContentAgent',
        instructions: 'You are helpful.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([
        {
          ...OPENAI_RESPONSES_API_CHAT_RESPONSE,
          instructions: 'You are helpful.',
          output: [
            {
              type: 'message',
              id: 'msg_001',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'The answer is 4' }],
            },
          ],
        },
      ]);
      await runner.run(agent, 'What is 2+2?');

      const spans = getTestSpans();
      const chatSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      expect(chatSpan).toBeDefined();

      const sysInstr = chatSpan!.attributes[ATTR_GEN_AI_SYSTEM_INSTRUCTIONS] as string | undefined;
      expect(sysInstr).toBeDefined();
      const parsedInstr = JSON.parse(sysInstr!);
      expect(parsedInstr[0].content).toBe('You are helpful.');

      const inputMsgs = chatSpan!.attributes[ATTR_GEN_AI_INPUT_MESSAGES] as string | undefined;
      expect(inputMsgs).toBeDefined();
      const parsedInput = JSON.parse(inputMsgs!);
      await validateOtelGenaiSchema(parsedInput, 'gen-ai-input-messages');

      const outputMsgs = chatSpan!.attributes[ATTR_GEN_AI_OUTPUT_MESSAGES] as string | undefined;
      expect(outputMsgs).toBeDefined();
      const parsedOutput = JSON.parse(outputMsgs!);
      await validateOtelGenaiSchema(parsedOutput, 'gen-ai-output-messages');
      expect(parsedOutput[0].role).toBe('assistant');
      expect(parsedOutput[0].parts[0].content).toBe('The answer is 4');
    });

    it('normalizes Responses API text, image, refusal, and reasoning blocks', function () {
      const processor = new OpenTelemetryTracingProcessor(trace.getTracer('openai-agents-content-test'), true) as any;
      expect(
        processor._formatMessageParts([
          { type: 'input_text', text: 'describe' },
          { type: 'input_image', image: 'data:image/png;base64,AAAA' },
        ])
      ).toEqual([
        { type: 'text', content: 'describe' },
        { type: 'blob', modality: 'image', content: 'AAAA', mime_type: 'image/png' },
      ]);

      const outputMessages = JSON.parse(
        processor._formatOutputMessages(
          [
            {
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: 'A concise reasoning summary.' }],
            },
            {
              type: 'message',
              content: [
                { type: 'output_text', text: 'The answer is blue.' },
                { type: 'refusal', refusal: 'I cannot provide another detail.' },
              ],
            },
          ],
          ['stop']
        )
      );
      expect(outputMessages[0].parts).toEqual([
        { type: 'reasoning', content: 'A concise reasoning summary.' },
        { type: 'text', content: 'The answer is blue.' },
        { type: 'refusal', refusal: 'I cannot provide another detail.' },
      ]);
    });

    it('normalizes AI-SDK reasoning, file, and tool content', function () {
      const processor = new OpenTelemetryTracingProcessor(
        trace.getTracer('openai-agents-ai-sdk-content-test'),
        true
      ) as any;
      expect(
        processor._formatMessageParts([
          { type: 'reasoning', text: 'Use the weather tool.' },
          { type: 'file', data: 'AAAA', mediaType: 'image/png' },
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'get_weather', input: { city: 'Seattle' } },
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            output: { type: 'json', value: { forecast: 'rain' } },
          },
        ])
      ).toEqual([
        { type: 'reasoning', content: 'Use the weather tool.' },
        { type: 'blob', modality: 'image', mime_type: 'image/png', content: 'AAAA' },
        { type: 'tool_call', id: 'call_1', name: 'get_weather', arguments: { city: 'Seattle' } },
        {
          type: 'tool_call_response',
          id: 'call_1',
          response: { type: 'json', value: { forecast: 'rain' } },
        },
      ]);

      const outputMessages = JSON.parse(
        processor._formatOutputMessages(
          [
            {
              type: 'reasoning',
              content: [],
              rawContent: [{ type: 'reasoning_text', text: 'Raw provider reasoning.' }],
            },
          ],
          ['stop']
        )
      );
      expect(outputMessages[0].parts).toEqual([{ type: 'reasoning', content: 'Raw provider reasoning.' }]);
    });

    it('maps incomplete response details to canonical finish reasons', function () {
      const processor = new OpenTelemetryTracingProcessor(trace.getTracer('openai-agents-finish-test'), true) as any;
      expect(processor._getFinishReasons({ incomplete_details: { reason: 'max_output_tokens' } })).toEqual(['length']);
      expect(processor._getFinishReasons({ incomplete_details: { reason: 'content_filter' } })).toEqual([
        'content_filter',
      ]);
      expect(processor._getFinishReasons({ incomplete_details: { reason: 'tool_calls' } })).toEqual(['tool_call']);
      expect(processor._getFinishReasons({ incomplete_details: { reason: 'provider_reason' } })).toEqual([
        'provider_reason',
      ]);
      expect(processor._getFinishReasons({ status: 'failed' })).toEqual(['error']);
    });

    it('does not capture messages when disabled', async () => {
      setCaptureContent(false);

      const agent = new Agent({
        name: 'NoContentAgent',
        instructions: 'Be helpful.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Hello');

      const spans = getTestSpans();
      const chatSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      const agentSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent');
      expect(chatSpan).toBeDefined();
      expect(agentSpan).toBeDefined();
      expect(chatSpan!.attributes[ATTR_GEN_AI_SYSTEM_INSTRUCTIONS]).toBeUndefined();
      expect(chatSpan!.attributes[ATTR_GEN_AI_INPUT_MESSAGES]).toBeUndefined();
      expect(chatSpan!.attributes[ATTR_GEN_AI_OUTPUT_MESSAGES]).toBeUndefined();
      expect(agentSpan!.attributes[ATTR_GEN_AI_INPUT_MESSAGES]).toBeUndefined();
      expect(agentSpan!.attributes[ATTR_GEN_AI_OUTPUT_MESSAGES]).toBeUndefined();
    });
  });

  describe('parent-child relationships', function () {
    it('creates correct parent-child hierarchy for agent > response > function', async () => {
      const getWeather = tool({
        name: 'get_weather',
        description: 'Get weather',
        parameters: z.object({ city: z.string() }),
        execute: async ({ city }) => `Sunny in ${city}`,
      });

      const agent = new Agent({
        name: 'ParentChildAgent',
        instructions: 'Use tools when asked.',
        model: OPENAI_MODEL,
        tools: [getWeather],
      });

      const runner = createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Weather in Tokyo?');

      const spans = getTestSpans();
      const agentSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent');
      const chatSpans = spans.filter((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      const toolSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'execute_tool');

      expect(agentSpan).toBeDefined();
      expect(chatSpans.length).toBeGreaterThanOrEqual(1);
      expect(toolSpan).toBeDefined();

      const agentTraceId = agentSpan!.spanContext().traceId;
      const spansById = new Map(spans.map(span => [span.spanContext().spanId, span]));
      const hasAgentAncestor = (span: ReadableSpan): boolean => {
        let parentSpan = spansById.get(span.parentSpanContext?.spanId ?? '');
        while (parentSpan) {
          if (parentSpan.attributes[ATTR_GEN_AI_OPERATION_NAME] === GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT)
            return true;
          parentSpan = spansById.get(parentSpan.parentSpanContext?.spanId ?? '');
        }
        return false;
      };

      for (const chatSpan of chatSpans) {
        expect(hasAgentAncestor(chatSpan)).toBe(true);
        expect(chatSpan.spanContext().traceId).toBe(agentTraceId);
      }

      expect(hasAgentAncestor(toolSpan!)).toBe(true);
      expect(toolSpan!.spanContext().traceId).toBe(agentTraceId);
    });
  });

  describe('trace grouping', function () {
    const findSpan = (spans: ReadableSpan[], name: string): ReadableSpan | undefined =>
      spans.find(span => span.name === name);

    // Agent spans have no SDK parent span, so without the workflow span each agent reached through a
    // handoff would start its own trace when the app has no active span.
    for (const withAppSpan of [false, true]) {
      const title = withAppSpan
        ? 'keeps handoff agents in one trace under an invoke_workflow span inside an app span'
        : 'keeps handoff agents in one trace under an invoke_workflow span';
      it(title, async () => {
        const refundAgent = new Agent({ name: 'RefundAgent', instructions: 'Handle refunds.', model: OPENAI_MODEL });
        const triageAgent = new Agent({
          name: 'TriageAgent',
          instructions: 'Hand off refunds.',
          model: OPENAI_MODEL,
          handoffs: [refundAgent],
        });
        const handoffResponse = {
          ...OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE,
          output: [
            {
              type: 'function_call',
              id: 'fc_handoff',
              call_id: 'call_handoff',
              name: 'transfer_to_RefundAgent',
              arguments: '{}',
              status: 'completed',
            },
          ],
        };
        const runner = createRunner([handoffResponse, OPENAI_RESPONSES_API_CHAT_RESPONSE]);

        if (withAppSpan) {
          await trace.getTracer('openai-agents-trace-grouping-test').startActiveSpan('app request', async appSpan => {
            await runner.run(triageAgent, 'I want a refund.');
            appSpan.end();
          });
        } else {
          await runner.run(triageAgent, 'I want a refund.');
        }

        const spans = getTestSpans();
        const workflowSpans = spans.filter(
          span => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW
        );
        expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
        expect(workflowSpans.length).toBe(1);
        const workflowSpan = workflowSpans[0];
        expect(workflowSpan.attributes[ATTR_GEN_AI_PROVIDER_NAME]).toBe(GEN_AI_PROVIDER_NAME_VALUE_OPENAI);
        expect(workflowSpan.parentSpanContext?.spanId).toBe(
          withAppSpan ? findSpan(spans, 'app request')!.spanContext().spanId : undefined
        );
        for (const agentName of ['TriageAgent', 'RefundAgent']) {
          expect(findSpan(spans, `invoke_agent ${agentName}`)!.parentSpanContext?.spanId).toBe(
            workflowSpan.spanContext().spanId
          );
        }
      });
    }

    it('makes the chat span active while a streamed model call runs', async () => {
      const chunk = (fields: Record<string, unknown>) =>
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'gpt-4o-mini',
          ...fields,
        })}\n\n`;
      const activeSpanIds: Array<string | undefined> = [];
      const client = new OpenAI({
        apiKey: FAKE_OPENAI_KEY,
        fetch: async () => {
          activeSpanIds.push(trace.getActiveSpan()?.spanContext().spanId);
          const body =
            chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: null }] }) +
            chunk({
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
            }) +
            'data: [DONE]\n\n';
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const runner = new Runner({
        modelProvider: new OpenAIProvider({ openAIClient: client, useResponses: false }),
        tracingDisabled: false,
      });
      const agent = new Agent({ name: 'StreamingAgent', instructions: 'Be brief.', model: OPENAI_MODEL });

      const result = await runner.run(agent, 'Hello', { stream: true });
      for await (const _event of result) {
        // Drain the stream.
      }
      await result.completed;

      const spans = getTestSpans();
      const chatSpan = spans.find(span => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      expect(chatSpan).toBeDefined();
      expect(activeSpanIds).toEqual([chatSpan!.spanContext().spanId]);
      expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
    });

    // SDK versions before 0.14 emit no task spans, so these drive the processor with stand-in SDK objects.
    const sdkSpan = (spanId: string, parentId: string | null, spanData: Record<string, unknown>) =>
      ({ traceId: 'trace_1', spanId, parentId, spanData, error: null } as any);

    it('merges the task span of a run that opened its own trace into the workflow span', async () => {
      const processor = new OpenTelemetryTracingProcessor(trace.getTracer('openai-agents-task-merge-test'), false);
      const sdkTrace = { traceId: 'trace_1', name: 'Order workflow' } as any;
      const firstTask = sdkSpan('task_1', null, { type: 'task', name: 'Order workflow', usage: { input_tokens: 3 } });
      const agent = sdkSpan('agent_1', 'task_1', { type: 'agent', name: 'OrderAgent' });
      // A second run in the same trace with the same name is a separate workflow, not the trace itself.
      const secondTask = sdkSpan('task_2', null, { type: 'task', name: 'Order workflow' });

      await processor.onTraceStart(sdkTrace);
      await processor.onSpanStart(firstTask);
      await processor.onSpanStart(agent);
      await processor.onSpanEnd(agent);
      await processor.onSpanEnd(firstTask);
      await processor.onSpanStart(secondTask);
      await processor.onSpanEnd(secondTask);

      // The workflow span ends with the trace, not with the merged task span.
      expect(getTestSpans().map(span => span.name)).toEqual([
        'invoke_agent OrderAgent',
        'invoke_workflow Order workflow',
      ]);
      await processor.onTraceEnd(sdkTrace);

      const spans = getTestSpans();
      expect(spans.length).toBe(3);
      const workflowSpan = spans[2];
      expect(workflowSpan.name).toBe('invoke_workflow Order workflow');
      expect(workflowSpan.parentSpanContext).toBeUndefined();
      expect(workflowSpan.attributes[ATTR_GEN_AI_USAGE_INPUT_TOKENS]).toBe(3);
      expect(spans[0].parentSpanContext?.spanId).toBe(workflowSpan.spanContext().spanId);
      expect(spans[1].parentSpanContext?.spanId).toBe(workflowSpan.spanContext().spanId);
    });

    it('keeps runs grouped under an app-named trace as child workflows', async () => {
      const processor = new OpenTelemetryTracingProcessor(trace.getTracer('openai-agents-task-merge-test'), false);
      const sdkTrace = { traceId: 'trace_1', name: 'Support session' } as any;
      const task = sdkSpan('task_1', null, { type: 'task', name: 'Triage' });

      await processor.onTraceStart(sdkTrace);
      await processor.onSpanStart(task);
      await processor.onSpanEnd(task);
      await processor.onTraceEnd(sdkTrace);

      const [taskSpan, sessionSpan] = getTestSpans();
      expect(sessionSpan.name).toBe('invoke_workflow Support session');
      expect(sessionSpan.attributes[ATTR_GEN_AI_WORKFLOW_NAME]).toBe('Support session');
      expect(taskSpan.name).toBe('invoke_workflow Triage');
      expect(taskSpan.parentSpanContext?.spanId).toBe(sessionSpan.spanContext().spanId);
    });

    it('merges an unnamed task into an unnamed trace whether the SDK uses null or undefined', async () => {
      const processor = new OpenTelemetryTracingProcessor(trace.getTracer('openai-agents-task-merge-test'), false);
      const sdkTrace = { traceId: 'trace_1', name: undefined } as any;
      const task = sdkSpan('task_1', null, { type: 'task', name: null });

      await processor.onTraceStart(sdkTrace);
      await processor.onSpanStart(task);
      await processor.onSpanEnd(task);
      await processor.onTraceEnd(sdkTrace);

      expect(getTestSpans().map(span => span.name)).toEqual([GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW]);
    });

    // Apps call the SDK's forceFlush mid-process, e.g. at the end of each serverless invocation.
    it('keeps in-flight spans parented and ended across forceFlush', async () => {
      const processor = new OpenTelemetryTracingProcessor(trace.getTracer('openai-agents-force-flush-test'), false);
      const sdkTrace = { traceId: 'trace_1', name: 'Order workflow' } as any;
      const agent = sdkSpan('agent_1', null, { type: 'agent', name: 'OrderAgent' });

      await processor.onTraceStart(sdkTrace);
      await processor.onSpanStart(agent);
      await processor.forceFlush();
      await processor.onSpanEnd(agent);
      await processor.onTraceEnd(sdkTrace);

      const [agentSpan, workflowSpan] = getTestSpans();
      expect(agentSpan.name).toBe('invoke_agent OrderAgent');
      expect(workflowSpan.name).toBe('invoke_workflow Order workflow');
      expect(agentSpan.parentSpanContext?.spanId).toBe(workflowSpan.spanContext().spanId);
    });

    const functionCallResponse = (name: string) => ({
      ...OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE,
      output: [
        {
          type: 'function_call',
          id: `fc_${name}`,
          call_id: `call_${name}`,
          name,
          arguments: '{}',
          status: 'completed',
        },
      ],
    });

    // setTraceProcessors shuts down our processor, which drops the workflow span of the run in flight,
    // so the spans the run starts next have neither an SDK parent entry nor a workflow entry.
    it('keeps a run going when the SDK trace processors are replaced mid-run', async () => {
      const refundAgent = new Agent({ name: 'RefundAgent', instructions: 'Handle refunds.', model: OPENAI_MODEL });
      const resetProcessors = tool({
        name: 'reset_processors',
        description: 'Replaces the SDK trace processors.',
        parameters: z.object({}),
        execute: async () => {
          setTraceProcessors([]);
          return 'done';
        },
      });
      const triageAgent = new Agent({
        name: 'TriageAgent',
        instructions: 'Hand off refunds.',
        model: OPENAI_MODEL,
        tools: [resetProcessors],
        handoffs: [refundAgent],
      });
      const runner = createRunner([
        functionCallResponse('reset_processors'),
        functionCallResponse('transfer_to_RefundAgent'),
        OPENAI_RESPONSES_API_CHAT_RESPONSE,
      ]);

      const result = await runner.run(triageAgent, 'I want a refund.');

      expect(result.finalOutput).toBeDefined();
      const spans = getTestSpans();
      const refundSpan = findSpan(spans, 'invoke_agent RefundAgent');
      expect(refundSpan).toBeDefined();
      // The RefundAgent's model call is the last chat span to end.
      const chatSpans = spans.filter(span => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      expect(isDescendantOf(spans, chatSpans[chatSpans.length - 1], refundSpan!)).toBe(true);
    });

    it('nests the workflow span of a trace opened inside another trace', async () => {
      const agent = new Agent({ name: 'InnerAgent', instructions: 'Be brief.', model: OPENAI_MODEL });
      const runner = createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]);

      await withTrace('Outer workflow', () => withTrace('Inner workflow', () => runner.run(agent, 'Hello')));

      const spans = getTestSpans();
      const outerSpan = findSpan(spans, 'invoke_workflow Outer workflow')!;
      const innerSpan = findSpan(spans, 'invoke_workflow Inner workflow')!;
      expect(innerSpan.parentSpanContext?.spanId).toBe(outerSpan.spanContext().spanId);
      expect(isDescendantOf(spans, findSpan(spans, 'invoke_agent InnerAgent')!, innerSpan)).toBe(true);
      expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
    });
  });

  describe('error handling', function () {
    it('records error status on model failure', async () => {
      const agent = new Agent({
        name: 'ErrorAgent',
        instructions: 'Be helpful.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([OPENAI_RESPONSES_API_ERROR_RESPONSE], 500);

      try {
        await runner.run(agent, 'Hello');
      } catch {
        // expected
      }

      const spans = getTestSpans();
      const errorSpans = spans.filter((s: ReadableSpan) => s.status.code === SpanStatusCode.ERROR);
      expect(errorSpans.length).toBeGreaterThanOrEqual(1);
    });

    // The SDK skips trace.end() when a non-streamed run throws, so onTraceEnd never runs for it.
    it('ends the workflow span with error status when a run fails', async () => {
      const agent = new Agent({ name: 'ErrorAgent', instructions: 'Be helpful.', model: OPENAI_MODEL });
      const runner = createRunner([OPENAI_RESPONSES_API_ERROR_RESPONSE], 500);

      await expect(runner.run(agent, 'Hello')).rejects.toThrow();

      const spans = getTestSpans();
      const workflowSpan = spans.find(
        span => span.attributes[ATTR_GEN_AI_OPERATION_NAME] === GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW
      );
      expect(workflowSpan).toBeDefined();
      expect(workflowSpan!.status.code).toBe(SpanStatusCode.ERROR);
      expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
      const agentSpan = spans.find(span => span.name === 'invoke_agent ErrorAgent');
      expect(agentSpan!.parentSpanContext?.spanId).toBe(workflowSpan!.spanContext().spanId);
      expect((instrumentation._processor as any)._workflowMap.size).toBe(0);
    });

    // A run inside an app trace reuses that trace, so its failure must not end the app's workflow span.
    it('keeps the workflow span of an app trace open when a run inside it fails', async () => {
      const failingRunner = createRunner([OPENAI_RESPONSES_API_ERROR_RESPONSE], 500);
      const runner = createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      const errorAgent = new Agent({ name: 'ErrorAgent', instructions: 'Be helpful.', model: OPENAI_MODEL });
      const retryAgent = new Agent({ name: 'RetryAgent', instructions: 'Be helpful.', model: OPENAI_MODEL });

      await withTrace('Support session', async () => {
        await expect(failingRunner.run(errorAgent, 'Hello')).rejects.toThrow();
        await runner.run(retryAgent, 'Hello');
      });

      const spans = getTestSpans();
      // SDK versions with task spans also emit a child invoke_workflow span per run.
      const sessionSpans = spans.filter(span => span.name === 'invoke_workflow Support session');
      expect(sessionSpans.length).toBe(1);
      expect(sessionSpans[0].status.code).toBe(SpanStatusCode.UNSET);
      for (const agentName of ['ErrorAgent', 'RetryAgent']) {
        const agentSpan = spans.find(span => span.name === `invoke_agent ${agentName}`)!;
        expect(isDescendantOf(spans, agentSpan, sessionSpans[0])).toBe(true);
      }
      expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
    });
  });

  describe('multiple tool calls', function () {
    it('creates spans for agent with multiple tools', async () => {
      const getWeather = tool({
        name: 'get_weather',
        description: 'Get weather for a city',
        parameters: z.object({ city: z.string() }),
        execute: async ({ city }) => `Sunny in ${city}`,
      });

      const getTime = tool({
        name: 'get_time',
        description: 'Get current time in a timezone',
        parameters: z.object({ timezone: z.string() }),
        execute: async ({ timezone }) => `12:00 PM ${timezone}`,
      });

      const agent = new Agent({
        name: 'MultiToolAgent',
        instructions: 'Use the appropriate tools.',
        model: OPENAI_MODEL,
        tools: [getWeather, getTime],
      });

      const runner = createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      await runner.run(agent, 'Weather in Tokyo?');

      const spans = getTestSpans();
      const agentSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'invoke_agent');
      const chatSpans = spans.filter((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      const toolSpans = spans.filter((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'execute_tool');

      expect(agentSpan).toBeDefined();
      expect(chatSpans.length).toBe(2);
      expect(toolSpans.length).toBe(1);
      expect(toolSpans[0].attributes[ATTR_GEN_AI_TOOL_NAME]).toBe('get_weather');
      expect(toolSpans[0].attributes[ATTR_GEN_AI_TOOL_CALL_RESULT]).toBe('Sunny in Tokyo');
    });
  });

  describe('tool definitions', function () {
    const getWeatherTool = tool({
      name: 'get_weather',
      description: 'Get weather for a city',
      parameters: z.object({ city: z.string() }),
      execute: async ({ city }) => `Sunny in ${city}`,
    });

    // How get_weather should appear in gen_ai.tool.definitions.
    const getWeatherDefinition = {
      type: 'function',
      name: 'get_weather',
      description: 'Get weather for a city',
      parameters: expect.objectContaining({ type: 'object', required: ['city'] }),
    };

    function spansNamed(prefix: string): ReadableSpan[] {
      return getTestSpans().filter((span: ReadableSpan) => span.name.startsWith(prefix));
    }

    function toolDefinitionsOn(span: ReadableSpan): unknown {
      const value = span.attributes[ATTR_GEN_AI_TOOL_DEFINITIONS];
      return value === undefined ? undefined : JSON.parse(value as string);
    }

    it('records the agent tools on every LLM call when the model calls a tool', async () => {
      const agent = new Agent({ name: 'WeatherAgent', model: OPENAI_MODEL, tools: [getWeatherTool] });

      // The model asks for get_weather, the SDK runs it, then the model answers.
      // Neither reply echoes the tools, so the definitions must come from the request.
      await createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]).run(
        agent,
        'Weather in Tokyo?'
      );

      const chatSpans = spansNamed('chat');
      expect(chatSpans).toHaveLength(2);
      for (const chatSpan of chatSpans) {
        expect(toolDefinitionsOn(chatSpan)).toEqual([getWeatherDefinition]);
      }
      expect(toolDefinitionsOn(spansNamed('invoke_agent')[0])).toEqual([getWeatherDefinition]);
      expect(toolDefinitionsOn(spansNamed('execute_tool')[0])).toBeUndefined();
      await validateOtelGenaiSchema(toolDefinitionsOn(chatSpans[0]), 'gen-ai-tool-definitions');
    });

    it('records the agent tools on Chat Completions LLM calls', async () => {
      const agent = new Agent({ name: 'WeatherAgent', model: OPENAI_MODEL, tools: [getWeatherTool] });
      const chatCompletion = getProviderCases().find(pc => pc.name === ProviderName.OPENAI)!.chatResponse;

      await createRunner([chatCompletion], 200, false).run(agent, 'Weather in Tokyo?');

      expect(toolDefinitionsOn(spansNamed('chat')[0])).toEqual([getWeatherDefinition]);
    });

    it('records the agent tools on AI SDK LLM calls', async () => {
      const anthropic = getProviderCases().find(pc => pc.name === ProviderName.ANTHROPIC)!;
      const agent = new Agent({
        name: 'WeatherAgent',
        model: aisdk(createAiSdkLanguageModel(anthropic)),
        tools: [getWeatherTool],
      });

      await new Runner({ tracingDisabled: false }).run(agent, 'Weather in Tokyo?');

      expect(toolDefinitionsOn(spansNamed('chat')[0])).toEqual([getWeatherDefinition]);
      expect(toolDefinitionsOn(spansNamed('invoke_agent')[0])).toEqual([getWeatherDefinition]);
    });

    it('records the agent tools on streamed LLM calls', async () => {
      const agent = new Agent({ name: 'WeatherAgent', model: OPENAI_MODEL, tools: [getWeatherTool] });
      const completed = { type: 'response.completed', response: OPENAI_RESPONSES_API_CHAT_RESPONSE };
      const body = `event: ${completed.type}\ndata: ${JSON.stringify(completed)}\n\n`;
      const client = new OpenAI({
        apiKey: FAKE_OPENAI_KEY,
        fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      });
      const runner = new Runner({
        modelProvider: new OpenAIProvider({ openAIClient: client }),
        tracingDisabled: false,
      });

      const result = await runner.run(agent, 'Weather in Tokyo?', { stream: true });
      await result.completed;

      expect(toolDefinitionsOn(spansNamed('chat')[0])).toEqual([getWeatherDefinition]);
      expect(toolDefinitionsOn(spansNamed('invoke_agent')[0])).toEqual([getWeatherDefinition]);
    });

    it('records hosted tools, MCP servers by label, and handoffs', async () => {
      const agent = new Agent({
        name: 'TriageAgent',
        model: OPENAI_MODEL,
        tools: [
          webSearchTool(),
          hostedMcpTool({ serverLabel: 'docs', serverUrl: 'https://docs.example.com/mcp' }),
          hostedMcpTool({ serverLabel: 'billing', serverUrl: 'https://billing.example.com/mcp' }),
        ],
        handoffs: [new Agent({ name: 'RefundAgent' })],
      });

      await createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]).run(agent, 'I want a refund');

      expect(toolDefinitionsOn(spansNamed('chat')[0])).toEqual([
        { type: expect.stringMatching(/^web_search/), name: 'web_search' },
        { type: 'mcp', name: 'docs' },
        { type: 'mcp', name: 'billing' },
        {
          type: 'function',
          name: 'transfer_to_RefundAgent',
          description: expect.any(String),
          parameters: expect.any(Object),
        },
      ]);
    });

    it('records prompt-defined tools echoed by the Responses API', async () => {
      // With a stored prompt the SDK sends no tools, so they only appear on the response.
      const agent = new Agent({ name: 'PromptAgent', model: OPENAI_MODEL, prompt: { promptId: 'pmpt_123' } });
      const parameters = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
      const response = {
        ...OPENAI_RESPONSES_API_CHAT_RESPONSE,
        tools: [{ type: 'function', name: 'get_weather', description: 'Get weather for a city', parameters }],
      };

      await createRunner([response]).run(agent, 'Weather in Tokyo?');

      expect(toolDefinitionsOn(spansNamed('chat')[0])).toEqual([getWeatherDefinition]);
    });

    it('records only tool type and name when content capture is off', async () => {
      setCaptureContent(false);
      const agent = new Agent({ name: 'WeatherAgent', model: OPENAI_MODEL, tools: [getWeatherTool] });

      await createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]).run(agent, 'Weather in Tokyo?');

      const nameOnly = [{ type: 'function', name: 'get_weather' }];
      expect(toolDefinitionsOn(spansNamed('chat')[0])).toEqual(nameOnly);
      expect(toolDefinitionsOn(spansNamed('invoke_agent')[0])).toEqual(nameOnly);
    });

    it('omits agent tool definitions when a later turn offers a different list', async () => {
      // Running get_weather removes get_time from the agent, so the second turn offers only get_weather.
      // The SDK re-reads agent.tools every turn; tool-level isEnabled is missing from older SDK versions.
      const weatherTool = tool({
        name: 'get_weather',
        description: 'Get weather for a city',
        parameters: z.object({ city: z.string() }),
        execute: async ({ city }) => {
          agent.tools = agent.tools.filter(t => t.name !== 'get_time');
          return `Sunny in ${city}`;
        },
      });
      const timeTool = tool({
        name: 'get_time',
        description: 'Get the time in a city',
        parameters: z.object({ city: z.string() }),
        execute: async () => 'noon',
      });
      const agent = new Agent({ name: 'WeatherAgent', model: OPENAI_MODEL, tools: [weatherTool, timeTool] });

      await createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]).run(
        agent,
        'Weather in Tokyo?'
      );

      const chatSpans = spansNamed('chat');
      expect(chatSpans).toHaveLength(2);
      expect((toolDefinitionsOn(chatSpans[0]) as any[]).map(d => d.name)).toEqual(['get_weather', 'get_time']);
      expect(toolDefinitionsOn(chatSpans[1])).toEqual([getWeatherDefinition]);
      expect(toolDefinitionsOn(spansNamed('invoke_agent')[0])).toBeUndefined();
    });

    it('ends the span without tool definitions when they cannot be serialized', async () => {
      const processor = new OpenTelemetryTracingProcessor(trace.getTracer('openai-agents-tooldefs-test'), true);
      const request = {
        tools: [{ type: 'function', name: 'big', description: 'd', parameters: { maximum: BigInt(1) } }],
      };
      const agentSpan = { spanId: 'agent', parentId: null, spanData: { type: 'agent', name: 'A' }, error: null };
      const chatSpan = {
        spanId: 'chat',
        parentId: 'agent',
        spanData: { type: 'response', _response: OPENAI_RESPONSES_API_CHAT_RESPONSE },
        error: null,
      };

      await processor.onSpanStart(agentSpan as any);
      await context.with(context.active().setValue(MODEL_REQUEST_CONTEXT_KEY, request), () =>
        processor.onSpanStart(chatSpan as any)
      );
      await processor.onSpanEnd(chatSpan as any);
      await processor.onSpanEnd(agentSpan as any);

      expect(getTestSpans()).toHaveLength(2);
      for (const span of getTestSpans()) {
        expect(span.attributes[ATTR_GEN_AI_TOOL_DEFINITIONS]).toBeUndefined();
      }
      expect((processor as any)._spanMap.size).toBe(0);
    });

    it('does not record tool definitions for an agent without tools', async () => {
      const agent = new Agent({ name: 'NoToolsAgent', model: OPENAI_MODEL });

      await createRunner([OPENAI_RESPONSES_API_CHAT_RESPONSE]).run(agent, 'Hi');

      expect(toolDefinitionsOn(spansNamed('chat')[0])).toBeUndefined();
      expect(toolDefinitionsOn(spansNamed('invoke_agent')[0])).toBeUndefined();
    });
  });

  describe('request parameters', function () {
    it('captures temperature and top_p from response', async () => {
      const agent = new Agent({
        name: 'ParamAgent',
        instructions: 'Be helpful.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([
        {
          ...OPENAI_RESPONSES_API_CHAT_RESPONSE,
          temperature: 0.7,
          top_p: 0.9,
        },
      ]);
      await runner.run(agent, 'Hello');

      const spans = getTestSpans();
      const chatSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      expect(chatSpan).toBeDefined();
      expect(chatSpan!.attributes[ATTR_GEN_AI_REQUEST_TEMPERATURE]).toBe(0.7);
      expect(chatSpan!.attributes[ATTR_GEN_AI_REQUEST_TOP_P]).toBe(0.9);
    });
  });

  describe('system instructions schema', function () {
    it('validates system instructions against OTel GenAI schema', async () => {
      const agent = new Agent({
        name: 'SchemaAgent',
        instructions: 'You are a helpful assistant.',
        model: OPENAI_MODEL,
      });

      const runner = createRunner([
        {
          ...OPENAI_RESPONSES_API_CHAT_RESPONSE,
          instructions: 'You are a helpful assistant.',
        },
      ]);
      await runner.run(agent, 'Hello');

      const spans = getTestSpans();
      const chatSpan = spans.find((s: ReadableSpan) => s.attributes[ATTR_GEN_AI_OPERATION_NAME] === 'chat');
      expect(chatSpan).toBeDefined();

      const sysInstr = chatSpan!.attributes[ATTR_GEN_AI_SYSTEM_INSTRUCTIONS] as string | undefined;
      expect(sysInstr).toBeDefined();
      const parsed = JSON.parse(sysInstr!);
      await validateOtelGenaiSchema(parsed, 'gen-ai-system-instructions');
      expect(parsed[0].content).toBe('You are a helpful assistant.');
    });
  });

  describe('tool execution error', function () {
    it('records error when tool execution fails', async () => {
      const failingTool = tool({
        name: 'failing_tool',
        description: 'A tool that fails',
        parameters: z.object({ input: z.string() }),
        execute: async () => {
          throw new Error('Tool execution failed');
        },
      });

      const agent = new Agent({
        name: 'ErrorToolAgent',
        instructions: 'Use tools.',
        model: OPENAI_MODEL,
        tools: [failingTool],
      });

      const runner = createRunner([OPENAI_RESPONSES_API_TOOL_CALL_RESPONSE, OPENAI_RESPONSES_API_CHAT_RESPONSE]);
      try {
        await runner.run(agent, 'Do something');
      } catch {
        // expected
      }

      const spans = getTestSpans();
      const errorSpans = spans.filter((s: ReadableSpan) => s.status.code === SpanStatusCode.ERROR);
      expect(errorSpans.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('wraps model methods once and restores them on unwrap', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const agentsOpenAI = require('@openai/agents-openai');
    const { prototype } = agentsOpenAI.OpenAIChatCompletionsModel;
    // The instrumentation already wrapped this method on load, so re-wrapping must be a no-op.
    const wrapped = prototype.getResponse;
    const instr = instrumentation as any;

    instr._wrapModelsWithRequestContext(agentsOpenAI, ['OpenAIChatCompletionsModel']);
    expect(prototype.getResponse).toBe(wrapped);
    instr._unwrapModelsWithRequestContext(agentsOpenAI, ['OpenAIChatCompletionsModel']);
    expect(prototype.getResponse.__wrapped).toBeUndefined();
    instr._wrapModelsWithRequestContext(agentsOpenAI, ['OpenAIChatCompletionsModel']);
    expect(prototype.getResponse.__wrapped).toBe(true);
  });

  describe('enable override', () => {
    afterEach(() => {
      delete process.env.OTEL_NODE_DISABLED_INSTRUMENTATIONS;
      delete process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS;
      delete process.env.AWS_AGENTIC_INSTRUMENTATION_OPT_IN;
    });

    it('skips enable when disabled via OTEL_NODE_DISABLED_INSTRUMENTATIONS', () => {
      process.env.OTEL_NODE_DISABLED_INSTRUMENTATIONS = 'aws_openai_agents';
      const instr = new OpenAIAgentsInstrumentation();
      const superEnable = sinon.spy(Object.getPrototypeOf(OpenAIAgentsInstrumentation.prototype), 'enable');
      instr.enable();
      expect(superEnable.called).toBeFalsy();
      superEnable.restore();
    });

    it('skips enable when not in OTEL_NODE_ENABLED_INSTRUMENTATIONS', () => {
      process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS = 'http,aws-sdk';
      const instr = new OpenAIAgentsInstrumentation();
      const superEnable = sinon.spy(Object.getPrototypeOf(OpenAIAgentsInstrumentation.prototype), 'enable');
      instr.enable();
      expect(superEnable.called).toBeFalsy();
      superEnable.restore();
    });

    it('calls super.enable when not disabled and no conflicts', () => {
      const instr = new OpenAIAgentsInstrumentation();
      const superEnable = sinon.spy(Object.getPrototypeOf(OpenAIAgentsInstrumentation.prototype), 'enable');
      instr.enable();
      expect(superEnable.called).toBeTruthy();
      superEnable.restore();
    });
  });
});
