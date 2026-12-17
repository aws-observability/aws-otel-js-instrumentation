// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  trace,
  Tracer as OtelTracer,
  Span as OtelSpan,
  SpanKind,
  SpanStatusCode,
  Context as OtelContext,
  context,
  createContextKey,
} from '@opentelemetry/api';
import type {
  TracingProcessor,
  Span as SdkSpan,
  Trace as SdkTrace,
  SpanData,
  GenerationSpanData,
  ResponseSpanData,
  FunctionSpanData,
} from '@openai/agents';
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
  ATTR_GEN_AI_REQUEST_TEMPERATURE,
  ATTR_GEN_AI_REQUEST_TOP_K,
  ATTR_GEN_AI_REQUEST_TOP_P,
  ATTR_GEN_AI_RESPONSE_FINISH_REASONS,
  ATTR_GEN_AI_RESPONSE_ID,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_SYSTEM_INSTRUCTIONS,
  ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
  ATTR_GEN_AI_TOOL_CALL_RESULT,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
  ATTR_GEN_AI_TOOL_NAME,
  ATTR_GEN_AI_TOOL_TYPE,
  ATTR_GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  ATTR_GEN_AI_USAGE_TOTAL_TOKENS,
  ATTR_GEN_AI_WORKFLOW_NAME,
  GEN_AI_OPERATION_NAME_VALUE_CHAT,
  GEN_AI_OPERATION_NAME_VALUE_EXECUTE_TOOL,
  GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT,
  GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW,
  GEN_AI_PROVIDER_NAME_VALUE_OPENAI,
} from '../common/semconv';
import {
  AttributeMapping,
  contentToParts,
  resolveProviderName,
  serializeToJson,
  toToolAttributeValue,
  tryParseJson,
} from '../common/instrumentation-utils';
import { toStaticContext } from './sdk-current-span-context';

// The SDK only exposes tool definitions on the ModelRequest passed to the model, so the
// instrumentation runs model calls in a context carrying the request.
// see: https://github.com/openai/openai-agents-js/blob/v0.8.5/packages/agents-core/src/model.ts
export const MODEL_REQUEST_CONTEXT_KEY = createContextKey('aws_openai_agents.model_request');

// Maps the SDK's SerializedTool and SerializedHandoff entries, or tools echoed by the Responses
// API, to gen_ai.tool.definitions. Handoffs are presented to the model as function tools.
function toToolDefinitions(tools: unknown, handoffs?: unknown): Record<string, any>[] {
  return [
    ...(Array.isArray(tools) ? tools : []).map(tool =>
      tool.type === 'function'
        ? { type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters }
        : {
            type: tool.providerData?.type ?? tool.type,
            // Hosted MCP tools are all named 'hosted_mcp', so the server label tells them apart.
            name: tool.providerData?.server_label ?? tool.server_label ?? tool.name ?? tool.type,
          }
    ),
    ...(Array.isArray(handoffs) ? handoffs : []).map(handoff => ({
      type: 'function',
      name: handoff.toolName,
      description: handoff.toolDescription,
      parameters: handoff.inputJsonSchema,
    })),
  ];
}

interface AgentSpanCaptureState {
  otelSpan: OtelSpan;
  // Tracks whether this agent span has already captured its initial user input
  // so later model calls do not overwrite it.
  hasCapturedFirstUserMessage: boolean;
  // Serialized tool definitions from the agent's first model request, or null once a later request
  // offers a different list, since semconv records the attribute only for a single configured list.
  toolDefinitions?: string | null;
}

interface SpanEntry {
  otelSpan: OtelSpan;
  otelContext: OtelContext;
  // The nearest ancestor agent span, or this span itself when it is an agent.
  agentSpan?: AgentSpanCaptureState;
  // Set when this SDK span reuses its trace's workflow span, which ends with the trace instead.
  isWorkflowSpan?: boolean;
  modelRequest?: Record<string, any>;
}

interface WorkflowEntry {
  otelSpan: OtelSpan;
  otelContext: OtelContext;
  name?: string;
  // Whether a top-level task span has already been merged into this workflow span.
  hasTaskSpan: boolean;
}

export class OpenTelemetryTracingProcessor implements TracingProcessor {
  // An adapter class for OpenAI Agents' TracingProcessor to intercept SDK spans
  // and create corresponding OTel spans with OTel GenAI semantic convention attributes.
  // see: https://github.com/openai/openai-agents-js/blob/v0.8.5/packages/agents-core/src/tracing/processor.ts#L16-L53
  private static readonly ATTRIBUTE_MAP: AttributeMapping[] = [
    { from: 'agent.name', to: ATTR_GEN_AI_AGENT_NAME },
    { from: 'agent.output_type', to: ATTR_GEN_AI_OUTPUT_TYPE },
    // Agent tool definitions are set in _setToolDefinitions.
    { from: 'agent.tools' },
    { from: 'task.name', to: ATTR_GEN_AI_WORKFLOW_NAME },
    { from: 'task.usage' },
    { from: 'turn.agent_name', to: ATTR_GEN_AI_AGENT_NAME },
    { from: 'function.name', to: ATTR_GEN_AI_TOOL_NAME },
    { from: 'transcription.model', to: ATTR_GEN_AI_REQUEST_MODEL },
    { from: 'speech.model', to: ATTR_GEN_AI_REQUEST_MODEL },
    { from: '*.type' },
    { from: 'response._response' },
    { from: 'response._input' },
    { from: 'response.response_id' },
    { from: 'function.input' },
    { from: 'function.output' },
    { from: 'generation.model' },
    { from: 'generation.input' },
    { from: 'generation.output' },
    { from: 'generation.usage' },
    { from: 'generation.model_config' },
  ];

  private _tracer: OtelTracer;
  private _captureMessageContent: boolean;
  private _spanMap: Map<string, SpanEntry> = new Map();
  // One invoke_workflow span per SDK trace. Top-level SDK spans have no SDK parent span,
  // so without it each one (e.g. the agent span started by a handoff) would start a new OTel trace.
  private _workflowMap: Map<string, WorkflowEntry> = new Map();
  private _disabled: boolean = false;

  constructor(tracer: OtelTracer, captureMessageContent: boolean) {
    this._tracer = tracer;
    this._captureMessageContent = captureMessageContent;
  }

  get disabled(): boolean {
    return this._disabled;
  }

  disable(): void {
    this._disabled = true;
  }

  enable(): void {
    this._disabled = false;
  }

  getOtelContext(spanId: string): OtelContext | undefined {
    return this._spanMap.get(spanId)?.otelContext;
  }

  getWorkflowOtelContext(traceId: string): OtelContext | undefined {
    return this._workflowMap.get(traceId)?.otelContext;
  }

  async onTraceStart(sdkTrace: SdkTrace): Promise<void> {
    if (this._disabled || this._workflowMap.has(sdkTrace.traceId)) return;

    const parentContext = toStaticContext(context.active());
    const otelSpan = this._tracer.startSpan(
      sdkTrace.name
        ? `${GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW} ${sdkTrace.name}`
        : GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW,
      { kind: SpanKind.INTERNAL },
      parentContext
    );
    otelSpan.setAttribute(ATTR_GEN_AI_PROVIDER_NAME, GEN_AI_PROVIDER_NAME_VALUE_OPENAI);
    otelSpan.setAttribute(ATTR_GEN_AI_OPERATION_NAME, GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW);
    if (sdkTrace.name) {
      otelSpan.setAttribute(ATTR_GEN_AI_WORKFLOW_NAME, sdkTrace.name);
    }
    this._workflowMap.set(sdkTrace.traceId, {
      otelSpan,
      otelContext: trace.setSpan(parentContext, otelSpan),
      name: sdkTrace.name,
      hasTaskSpan: false,
    });
  }

  async onTraceEnd(sdkTrace: SdkTrace): Promise<void> {
    const entry = this._workflowMap.get(sdkTrace.traceId);
    if (!entry) return;
    this._workflowMap.delete(sdkTrace.traceId);
    entry.otelSpan.end();
  }

  // Ends the workflow span of a trace whose run threw. The SDK skips onTraceEnd in that case.
  endWorkflowWithError(traceId: string, error: unknown): void {
    const entry = this._workflowMap.get(traceId);
    if (!entry) return;
    this._workflowMap.delete(traceId);
    const message = error instanceof Error ? error.message : String(error);
    entry.otelSpan.setStatus({ code: SpanStatusCode.ERROR, message });
    entry.otelSpan.recordException({ message });
    entry.otelSpan.end();
  }

  async onSpanStart(sdkSpan: SdkSpan<SpanData>): Promise<void> {
    if (this._disabled) return;

    const existing = this._spanMap.get(sdkSpan.spanId);
    if (existing) return;

    const spanData = sdkSpan.spanData;
    if (!spanData?.type) return;

    const parentEntry = sdkSpan.parentId ? this._spanMap.get(sdkSpan.parentId) : undefined;
    const workflowEntry = parentEntry ? undefined : this._workflowMap.get(sdkSpan.traceId);

    // SDK versions with task spans start one per run directly under the trace. A run that opened its
    // own trace names its task after it, so merge that task into the workflow span rather than nesting
    // a duplicate invoke_workflow span. Runs the app groups under its own trace stay child workflows.
    if (
      workflowEntry &&
      (spanData.type as string) === 'task' &&
      !workflowEntry.hasTaskSpan &&
      // Normalize null and undefined so an unnamed trace still merges with its unnamed task.
      ((spanData as Record<string, any>).name ?? undefined) === (workflowEntry.name ?? undefined)
    ) {
      workflowEntry.hasTaskSpan = true;
      this._setStartAttributes(workflowEntry.otelSpan, spanData);
      this._spanMap.set(sdkSpan.spanId, {
        otelSpan: workflowEntry.otelSpan,
        otelContext: workflowEntry.otelContext,
        isWorkflowSpan: true,
      });
      return;
    }

    const parentContext = parentEntry?.otelContext || workflowEntry?.otelContext || toStaticContext(context.active());
    const { name, kind } = this._getSpanNameAndKind(spanData);

    const otelSpan = this._tracer.startSpan(name, { kind }, parentContext);
    this._setStartAttributes(otelSpan, spanData);

    const otelContext = trace.setSpan(parentContext, otelSpan);
    this._spanMap.set(sdkSpan.spanId, {
      otelSpan,
      otelContext,
      agentSpan: spanData.type === 'agent' ? { otelSpan, hasCapturedFirstUserMessage: false } : parentEntry?.agentSpan,
      modelRequest: context.active().getValue(MODEL_REQUEST_CONTEXT_KEY) as Record<string, any> | undefined,
    });
  }

  async onSpanEnd(span: SdkSpan<SpanData>): Promise<void> {
    if (this._disabled) return;

    const entry = this._spanMap.get(span.spanId);
    if (!entry) return;

    const { otelSpan } = entry;
    const spanData = span.spanData;

    this._setEndAttributes(otelSpan, spanData, span.parentId);
    this._setToolDefinitions(entry, spanData);

    if (span.error) {
      otelSpan.setStatus({ code: SpanStatusCode.ERROR, message: span.error.message });
      otelSpan.recordException({ message: span.error.message });
    }

    if (!entry.isWorkflowSpan) {
      otelSpan.end();
    }
    this._spanMap.delete(span.spanId);
  }

  async shutdown(): Promise<void> {
    this._spanMap.clear();
    this._workflowMap.clear();
  }

  // Spans are exported by the OTel span processors, so there is nothing to flush here. Clearing the
  // maps would orphan the spans of runs still in flight, since apps call forceFlush mid-process,
  // e.g. at the end of each serverless invocation.
  async forceFlush(): Promise<void> {}

  private _getSpanNameAndKind(spanData: SpanData): { name: string; kind: SpanKind } {
    const data = spanData as Record<string, any>;
    switch (spanData.type as string) {
      case 'agent':
        return { name: `${GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT} ${data.name}`, kind: SpanKind.INTERNAL };
      case 'task': {
        const name = data.name
          ? `${GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW} ${data.name}`
          : GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW;
        return { name, kind: SpanKind.INTERNAL };
      }
      case 'response': {
        const model = ((spanData as ResponseSpanData)._response as Record<string, any> | undefined)?.model;
        const name = model ? `${GEN_AI_OPERATION_NAME_VALUE_CHAT} ${model}` : GEN_AI_OPERATION_NAME_VALUE_CHAT;
        return { name, kind: SpanKind.CLIENT };
      }
      case 'generation':
        return { name: GEN_AI_OPERATION_NAME_VALUE_CHAT, kind: SpanKind.CLIENT };
      case 'function':
        return { name: `${GEN_AI_OPERATION_NAME_VALUE_EXECUTE_TOOL} ${data.name}`, kind: SpanKind.INTERNAL };
      default: {
        const label = data.name ?? data.server ?? data.to_agent;
        const name = label ? `${spanData.type} ${label}` : spanData.type;
        return { name, kind: SpanKind.INTERNAL };
      }
    }
  }

  private _setStartAttributes(otelSpan: OtelSpan, spanData: SpanData): void {
    otelSpan.setAttribute(ATTR_GEN_AI_PROVIDER_NAME, GEN_AI_PROVIDER_NAME_VALUE_OPENAI);

    switch (spanData.type as string) {
      case 'agent':
        otelSpan.setAttribute(ATTR_GEN_AI_OPERATION_NAME, GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT);
        break;
      case 'task':
        otelSpan.setAttribute(ATTR_GEN_AI_OPERATION_NAME, GEN_AI_OPERATION_NAME_VALUE_INVOKE_WORKFLOW);
        break;
      case 'response':
      case 'generation':
        otelSpan.setAttribute(ATTR_GEN_AI_OPERATION_NAME, GEN_AI_OPERATION_NAME_VALUE_CHAT);
        break;
      case 'function':
        otelSpan.setAttribute(ATTR_GEN_AI_OPERATION_NAME, GEN_AI_OPERATION_NAME_VALUE_EXECUTE_TOOL);
        otelSpan.setAttribute(ATTR_GEN_AI_TOOL_TYPE, 'function');
        break;
    }

    this._mapSdkFieldsToAttributes(otelSpan, spanData);
  }

  private _setEndAttributes(otelSpan: OtelSpan, spanData: SpanData, parentId: string | null): void {
    switch (spanData.type) {
      case 'response':
        this._setResponseEndAttributes(otelSpan, spanData, parentId);
        break;
      case 'generation':
        this._setGenerationEndAttributes(otelSpan, spanData, parentId);
        break;
      case 'function':
        this._setFunctionEndAttributes(otelSpan, spanData);
        break;
    }

    const spanType = spanData.type as string;
    if (spanType === 'task' || spanType === 'turn') {
      this._setUsageAttributes(otelSpan, (spanData as Record<string, any>).usage);
    }
    this._mapSdkFieldsToAttributes(otelSpan, spanData);
  }

  private _setResponseEndAttributes(otelSpan: OtelSpan, spanData: ResponseSpanData, parentId: string | null): void {
    const response = spanData._response as Record<string, any> | undefined;

    if (spanData.response_id) {
      otelSpan.setAttribute(ATTR_GEN_AI_RESPONSE_ID, spanData.response_id);
    }

    if (!response) return;

    const model = response.model;
    if (model) {
      otelSpan.setAttribute(ATTR_GEN_AI_RESPONSE_MODEL, model);
      otelSpan.updateName(`${GEN_AI_OPERATION_NAME_VALUE_CHAT} ${model}`);
      this._propagateModelToAgent(parentId, model, GEN_AI_PROVIDER_NAME_VALUE_OPENAI);
    }

    this._setUsageAttributes(otelSpan, response.usage);

    if (response.temperature != null) {
      otelSpan.setAttribute(ATTR_GEN_AI_REQUEST_TEMPERATURE, response.temperature);
    }
    if (response.top_p != null) {
      otelSpan.setAttribute(ATTR_GEN_AI_REQUEST_TOP_P, response.top_p);
    }

    const finishReasons = this._getFinishReasons(response);
    if (finishReasons.length > 0) {
      otelSpan.setAttribute(ATTR_GEN_AI_RESPONSE_FINISH_REASONS, finishReasons);
    }

    if (this._captureMessageContent) {
      if (response.instructions) {
        otelSpan.setAttribute(ATTR_GEN_AI_SYSTEM_INSTRUCTIONS, serializeToJson(contentToParts(response.instructions)));
      }

      const inputMessages = this._formatInputMessages(spanData._input);
      if (inputMessages) {
        otelSpan.setAttribute(ATTR_GEN_AI_INPUT_MESSAGES, serializeToJson(inputMessages));
      }

      const outputMessages = this._formatOutputMessages(response.output, finishReasons);
      if (outputMessages) {
        otelSpan.setAttribute(ATTR_GEN_AI_OUTPUT_MESSAGES, outputMessages);
      }

      this._propagateMessagesToAgent(parentId, inputMessages, outputMessages);
    }
  }

  private _setGenerationEndAttributes(otelSpan: OtelSpan, spanData: GenerationSpanData, parentId: string | null): void {
    const modelConfig = spanData.model_config;
    const provider = typeof modelConfig?.provider === 'string' ? modelConfig.provider : undefined;
    const resolvedProvider = provider ? resolveProviderName(provider) : undefined;
    if (resolvedProvider) {
      otelSpan.setAttribute(ATTR_GEN_AI_PROVIDER_NAME, resolvedProvider);
    }

    let model = spanData.model;
    if (model) {
      const providerPrefix = provider ? `${provider}:` : undefined;
      if (providerPrefix && model.startsWith(providerPrefix)) {
        model = model.slice(providerPrefix.length);
      }
      otelSpan.setAttribute(ATTR_GEN_AI_REQUEST_MODEL, model);
      otelSpan.updateName(`${GEN_AI_OPERATION_NAME_VALUE_CHAT} ${model}`);
      this._propagateModelToAgent(parentId, model, resolvedProvider);
    }

    this._setModelConfigAttributes(otelSpan, modelConfig);
    this._setUsageAttributes(otelSpan, spanData.usage as Record<string, any> | undefined);

    const finishReasons = this._getFinishReasons({ output: spanData.output });
    if (finishReasons.length > 0) {
      otelSpan.setAttribute(ATTR_GEN_AI_RESPONSE_FINISH_REASONS, finishReasons);
    }

    if (this._captureMessageContent) {
      const inputMessages = this._formatInputMessages(spanData.input);
      if (inputMessages) {
        otelSpan.setAttribute(ATTR_GEN_AI_INPUT_MESSAGES, serializeToJson(inputMessages));
      }

      const outputMessages = this._formatOutputMessages(spanData.output, finishReasons);
      if (outputMessages) {
        otelSpan.setAttribute(ATTR_GEN_AI_OUTPUT_MESSAGES, outputMessages);
      }

      this._propagateMessagesToAgent(parentId, inputMessages, outputMessages);
    }
  }

  private _setFunctionEndAttributes(otelSpan: OtelSpan, spanData: FunctionSpanData): void {
    if (this._captureMessageContent) {
      const input = toToolAttributeValue(spanData.input);
      if (input !== undefined && input !== '') {
        otelSpan.setAttribute(ATTR_GEN_AI_TOOL_CALL_ARGUMENTS, input);
      }
      const output = toToolAttributeValue(spanData.output);
      if (output !== undefined && output !== '') {
        otelSpan.setAttribute(ATTR_GEN_AI_TOOL_CALL_RESULT, output);
      }
    }
  }

  // Records the tools and handoffs sent to the model on chat spans, falling back to tools echoed
  // by the Responses API. The agent span gets the list only if every model request offered the same
  // one; the SDK re-resolves tools and handoffs each turn, so an agent's list can change mid-run.
  // see: https://github.com/open-telemetry/semantic-conventions-genai/pull/721
  private _setToolDefinitions(entry: SpanEntry, spanData: SpanData): void {
    const data = spanData as Record<string, any>;
    if (data.type === 'agent') {
      // Without a recorded model request the agent's tool list is unknown, so the attribute is omitted.
      const recorded = entry.agentSpan?.toolDefinitions;
      if (recorded) this._setToolDefinitionsAttribute(entry.otelSpan, recorded);
      return;
    }
    if (data.type !== 'response' && data.type !== 'generation') return;

    const request = entry.modelRequest;
    let definitions = request ? toToolDefinitions(request.tools, request.handoffs) : [];
    // Prompt-defined tools are not on the request; the Responses API echoes them on the response.
    if (definitions.length === 0 && Array.isArray(data._response?.tools)) {
      definitions = toToolDefinitions(data._response.tools);
    }
    // Without a request or echoed tools the list is unknown, so it says nothing about the agent's list.
    if (!request && definitions.length === 0) return;

    const serialized = this._serializeToolDefinitions(definitions);
    this._setToolDefinitionsAttribute(entry.otelSpan, serialized);

    const agentSpan = entry.agentSpan;
    if (!agentSpan) return;
    if (agentSpan.toolDefinitions === undefined) {
      // An empty list is kept as '[]' so a later turn that adds tools still counts as a different list.
      agentSpan.toolDefinitions = serialized ?? null;
    } else if (agentSpan.toolDefinitions !== serialized) {
      agentSpan.toolDefinitions = null;
    }
  }

  // description and parameters are optional in the semconv, so they are recorded only with content
  // capture on. Returns undefined if the definitions cannot be serialized, e.g. a circular or BigInt
  // value in a user-supplied schema, so a throw cannot leave the span unended.
  private _serializeToolDefinitions(definitions: Record<string, any>[]): string | undefined {
    const recorded = this._captureMessageContent ? definitions : definitions.map(({ type, name }) => ({ type, name }));
    try {
      return JSON.stringify(recorded);
    } catch {
      return undefined;
    }
  }

  private _setToolDefinitionsAttribute(otelSpan: OtelSpan, serialized: string | undefined): void {
    // Agents and model calls without tools record no attribute rather than an empty list.
    if (serialized && serialized !== '[]') otelSpan.setAttribute(ATTR_GEN_AI_TOOL_DEFINITIONS, serialized);
  }

  private _setUsageAttributes(otelSpan: OtelSpan, usage?: Record<string, any>): void {
    if (!usage || typeof usage !== 'object') return;

    const inputTokens = usage.input_tokens ?? usage.prompt_tokens;
    const outputTokens = usage.output_tokens ?? usage.completion_tokens;
    if (inputTokens != null) {
      otelSpan.setAttribute(ATTR_GEN_AI_USAGE_INPUT_TOKENS, inputTokens);
    }
    if (outputTokens != null) {
      otelSpan.setAttribute(ATTR_GEN_AI_USAGE_OUTPUT_TOKENS, outputTokens);
    }
    if (usage.total_tokens != null) {
      otelSpan.setAttribute(ATTR_GEN_AI_USAGE_TOTAL_TOKENS, usage.total_tokens);
    }
    if (usage.cached_input_tokens != null) {
      otelSpan.setAttribute(ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS, usage.cached_input_tokens);
    }
    if (usage.cache_write_input_tokens != null) {
      otelSpan.setAttribute(ATTR_GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS, usage.cache_write_input_tokens);
    }
  }

  private _setModelConfigAttributes(otelSpan: OtelSpan, modelConfig?: Record<string, any>): void {
    if (!modelConfig) return;

    const stopSequences = modelConfig.stop ?? modelConfig.stopSequences;
    const encodingFormats = modelConfig.encoding_formats ?? modelConfig.encodingFormats;
    const choiceCount = modelConfig.n ?? modelConfig.choiceCount;
    const attributes: Array<[string, any]> = [
      [ATTR_GEN_AI_REQUEST_TEMPERATURE, modelConfig.temperature],
      [ATTR_GEN_AI_REQUEST_TOP_P, modelConfig.top_p ?? modelConfig.topP],
      [ATTR_GEN_AI_REQUEST_TOP_K, modelConfig.top_k ?? modelConfig.topK],
      [
        ATTR_GEN_AI_REQUEST_MAX_TOKENS,
        modelConfig.max_tokens ?? modelConfig.maxTokens ?? modelConfig.max_output_tokens ?? modelConfig.maxOutputTokens,
      ],
      [ATTR_GEN_AI_REQUEST_FREQUENCY_PENALTY, modelConfig.frequency_penalty ?? modelConfig.frequencyPenalty],
      [ATTR_GEN_AI_REQUEST_PRESENCE_PENALTY, modelConfig.presence_penalty ?? modelConfig.presencePenalty],
      [ATTR_GEN_AI_REQUEST_SEED, modelConfig.seed],
      [ATTR_GEN_AI_REQUEST_STOP_SEQUENCES, typeof stopSequences === 'string' ? [stopSequences] : stopSequences],
      [ATTR_GEN_AI_REQUEST_ENCODING_FORMATS, typeof encodingFormats === 'string' ? [encodingFormats] : encodingFormats],
    ];
    if (choiceCount !== 1) {
      attributes.push([ATTR_GEN_AI_REQUEST_CHOICE_COUNT, choiceCount]);
    }

    for (const [attribute, value] of attributes) {
      if (value != null) {
        otelSpan.setAttribute(attribute, value);
      }
    }
  }

  private _mapSdkFieldsToAttributes(otelSpan: OtelSpan, spanData: SpanData): void {
    const type = spanData.type;
    const data = spanData as Record<string, any>;

    for (const field of Object.keys(data)) {
      const value = data[field];
      if (value == null) continue;

      const mapKey = `${type}.${field}`;
      const mapping = OpenTelemetryTracingProcessor.ATTRIBUTE_MAP.find(
        m => m.from === mapKey || m.from === `*.${field}`
      );
      if (mapping && !mapping.to) continue;

      const attrValue = mapping?.transform ? mapping.transform(value, data) : value;
      // For attributes without an equivalent OTel mapping, prepend open_ai to the attribute
      // name to avoid dropping the data.
      const attrName = mapping?.to ?? `open_ai.${mapKey}`;

      if (typeof attrValue === 'string' || typeof attrValue === 'number' || typeof attrValue === 'boolean') {
        otelSpan.setAttribute(attrName, attrValue);
      } else if (Array.isArray(attrValue) && attrValue.every(v => typeof v === 'string')) {
        otelSpan.setAttribute(attrName, attrValue);
      } else {
        otelSpan.setAttribute(attrName, serializeToJson(attrValue));
      }
    }
  }

  private _getFinishReasons(response: Record<string, any>): string[] {
    const incompleteReason = response.incomplete_details?.reason;
    if (typeof incompleteReason === 'string') {
      return [this._normalizeFinishReason(incompleteReason)];
    }
    if (response.status === 'failed') return ['error'];
    if (!response.output || !Array.isArray(response.output)) return [];

    const hasToolCalls = response.output.some((item: any) => item.type === 'function_call');
    const hasMessages = response.output.some((item: any) => item.type === 'message');

    if (hasToolCalls) return ['tool_call'];
    if (hasMessages) return ['stop'];
    return [];
  }

  private _normalizeFinishReason(reason: string): string {
    switch (reason) {
      case 'max_output_tokens':
      case 'max_tokens':
        return 'length';
      case 'tool_calls':
      case 'function_call':
        return 'tool_call';
      default:
        // OTel permits provider-specific finish reasons in addition to its well-known values.
        return reason;
    }
  }

  private _formatInputMessages(
    input: string | Record<string, any>[] | undefined
  ): Array<Record<string, unknown>> | undefined {
    if (!input || !Array.isArray(input)) return undefined;

    const formatted = input.map((item: Record<string, any>) => {
      if (item.type === 'message' || ('role' in item && 'content' in item)) {
        return {
          role: item.role ?? 'user',
          parts: this._formatMessageParts(item.content),
        };
      }
      if (item.type === 'function_call') {
        return {
          role: 'assistant',
          parts: [
            {
              type: 'tool_call',
              id: item.callId ?? item.call_id ?? null,
              name: item.name ?? '',
              arguments: tryParseJson(item.arguments ?? ''),
            },
          ],
        };
      }
      if (item.type === 'function_call_result') {
        return {
          role: 'tool',
          parts: [
            {
              type: 'tool_call_response',
              id: item.callId ?? item.call_id ?? null,
              response: item.output?.text ?? item.output ?? '',
            },
          ],
        };
      }
      return { role: 'user', parts: contentToParts(serializeToJson(item)) };
    });

    return formatted;
  }

  private _formatOutputMessages(output: any, finishReasons: string[]): string | undefined {
    if (!output || !Array.isArray(output)) return undefined;

    const parts: any[] = [];
    for (const item of output) {
      if (item.type === 'message' && item.content) {
        parts.push(...this._formatMessageParts(item.content));
      } else if (item.type === 'reasoning') {
        const summary = this._formatMessageParts(item.summary).filter(part => part.type === 'reasoning');
        const content = this._formatMessageParts(item.content).filter(part => part.type === 'reasoning');
        const rawContent = this._formatMessageParts(item.rawContent).filter(part => part.type === 'reasoning');
        // Raw reasoning content is only a fallback when no normalized reasoning exists.
        parts.push(...(summary.length > 0 ? summary : content.length > 0 ? content : rawContent));
      } else if (item.type === 'function_call') {
        parts.push({
          type: 'tool_call',
          id: item.callId ?? item.call_id ?? item.id ?? null,
          name: item.name ?? '',
          arguments: tryParseJson(item.arguments ?? ''),
        });
      }
    }

    if (parts.length === 0) return undefined;

    return serializeToJson([
      {
        role: 'assistant',
        parts,
        finish_reason: finishReasons[0] ?? 'stop',
      },
    ]);
  }

  private _formatMessageParts(content: unknown): Array<Record<string, unknown>> {
    const blocks = Array.isArray(content) ? content : [content];
    return blocks.flatMap(block => {
      if (!block || typeof block !== 'object') return contentToParts(block);
      const value = block as Record<string, unknown>;
      if (value.type === 'input_text' || value.type === 'output_text') {
        return contentToParts({ type: 'text', text: value.text });
      }
      if (value.type === 'reasoning_text' || value.type === 'summary_text') {
        return contentToParts({ type: 'reasoning', reasoning: value.text });
      }
      if (value.type === 'reasoning') {
        return contentToParts({ type: 'reasoning', reasoning: value.text });
      }
      if (value.type === 'tool-call') {
        return [
          {
            type: 'tool_call',
            id: value.toolCallId ?? null,
            name: value.toolName ?? '',
            arguments: value.input,
          },
        ];
      }
      if (value.type === 'tool-result') {
        return [
          {
            type: 'tool_call_response',
            id: value.toolCallId ?? null,
            response: value.output,
          },
        ];
      }
      if (value.type === 'file' && typeof value.mediaType === 'string' && value.data != null) {
        const modality = value.mediaType.split('/', 1)[0];
        if (
          value.data instanceof URL ||
          (typeof value.data === 'string' && !value.data.startsWith('data:') && value.data.includes('://'))
        ) {
          return [{ type: 'uri', modality, uri: String(value.data) }];
        }
        if (typeof value.data === 'string' && value.data.startsWith('data:')) {
          return contentToParts({ type: 'image_url', image_url: { url: value.data } });
        }
        return [{ type: 'blob', modality, mime_type: value.mediaType, content: value.data }];
      }
      if (value.type === 'input_image' && typeof value.image === 'string') {
        return contentToParts({ type: 'image_url', image_url: { url: value.image } });
      }
      return contentToParts(value);
    });
  }

  private _propagateModelToAgent(parentId: string | null, model: string, provider?: string): void {
    if (!parentId) return;
    const agentSpan = this._spanMap.get(parentId)?.agentSpan?.otelSpan;
    if (!agentSpan?.isRecording()) return;
    if (provider) {
      agentSpan.setAttribute(ATTR_GEN_AI_PROVIDER_NAME, provider);
    }
    agentSpan.setAttribute(ATTR_GEN_AI_RESPONSE_MODEL, model);
  }

  // Propagates the first user input and final assistant output to the parent agent span.
  // Later assistant outputs replace earlier ones so the agent span retains the final response.
  private _propagateMessagesToAgent(
    parentId: string | null,
    inputMessages: Array<Record<string, unknown>> | undefined,
    outputMessages: string | undefined
  ): void {
    if (!parentId) return;
    const agentSpan = this._spanMap.get(parentId)?.agentSpan;
    if (!agentSpan?.otelSpan.isRecording()) return;

    if (!agentSpan.hasCapturedFirstUserMessage && inputMessages) {
      const firstUserMessage = inputMessages.find(message => message.role === 'user');
      if (firstUserMessage) {
        agentSpan.otelSpan.setAttribute(ATTR_GEN_AI_INPUT_MESSAGES, serializeToJson([firstUserMessage]));
        agentSpan.hasCapturedFirstUserMessage = true;
      }
    }

    if (outputMessages) {
      agentSpan.otelSpan.setAttribute(ATTR_GEN_AI_OUTPUT_MESSAGES, outputMessages);
    }
  }
}
