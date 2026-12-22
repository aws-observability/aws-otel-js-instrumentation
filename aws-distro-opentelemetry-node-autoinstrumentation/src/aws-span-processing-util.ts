// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { AttributeValue, Context, SpanContext, SpanKind, diag, isSpanContextValid, trace } from '@opentelemetry/api';
import type { InstrumentationScope } from '@opentelemetry/core';
import type { ReadableSpan, Span } from '@opentelemetry/sdk-trace-base';

import {
  ATTR_DB_OPERATION_NAME,
  ATTR_DB_QUERY_TEXT,
  ATTR_DB_SYSTEM_NAME,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_URL_FULL,
  ATTR_URL_PATH,
  MessagingOperationValues,
  SEMATTRS_DB_OPERATION,
  SEMATTRS_DB_STATEMENT,
  SEMATTRS_DB_SYSTEM,
  SEMATTRS_HTTP_METHOD,
  SEMATTRS_HTTP_TARGET,
  SEMATTRS_HTTP_URL,
  SEMATTRS_MESSAGING_OPERATION,
  SEMATTRS_RPC_SYSTEM,
  SEMRESATTRS_FAAS_ID,
} from '@opentelemetry/semantic-conventions';
import { AWS_ATTRIBUTE_KEYS } from './aws-attribute-keys';
import { AWS_LAMBDA_FUNCTION_NAME_CONFIG, isLambdaEnvironment } from './aws-opentelemetry-configurator';
import * as SQL_DIALECT_KEYWORDS_JSON from './configuration/sql_dialect_keywords.json';
import { Mutable } from './utils';

// Does not exist in the stable @opentelemetry/semantic-conventions entry point (incubating only)
const _MESSAGING_OPERATION_TYPE: string = 'messaging.operation.type';

export type ForceFlushFunction = (options?: any) => Promise<void>;

/** Utility class designed to support shared logic across AWS Span Processors. */
export class AwsSpanProcessingUtil {
  // Default attribute values if no valid span attribute value is identified
  static UNKNOWN_SERVICE: string = 'UnknownService';
  static UNKNOWN_OPERATION: string = 'UnknownOperation';
  static UNKNOWN_REMOTE_SERVICE: string = 'UnknownRemoteService';
  static UNKNOWN_REMOTE_OPERATION: string = 'UnknownRemoteOperation';
  static INTERNAL_OPERATION: string = 'InternalOperation';
  static LOCAL_ROOT: string = 'LOCAL_ROOT';
  static SQS_RECEIVE_MESSAGE_SPAN_NAME: string = 'Sqs.ReceiveMessage';
  static AWS_SDK_INSTRUMENTATION_SCOPE_PREFIX: string = '@opentelemetry/instrumentation-aws-sdk';
  // "cloud.resource_id" is defined in semconv which has not yet picked up by OTel JS
  // https://opentelemetry.io/docs/specs/semconv/attributes-registry/cloud/
  static CLOUD_RESOURCE_ID: string = 'cloud.resource_id';

  // Max keyword length supported by parsing into remote_operation from DB_STATEMENT.
  // The current longest command word is DATETIME_INTERVAL_PRECISION at 27 characters.
  // If we add a longer keyword to the sql dialect keyword list, need to update the constant below.
  static MAX_KEYWORD_LENGTH: number = 27;
  static SQL_DIALECT_PATTERN: string = '^(?:' + AwsSpanProcessingUtil.getDialectKeywords().join('|') + ')\\b';

  // TODO: Use Semantic Conventions once upgraded
  static GEN_AI_REQUEST_MODEL: string = 'gen_ai.request.model';

  // Environment variable for configurable operation name paths
  static OTEL_AWS_HTTP_OPERATION_PATHS_CONFIG: string = 'OTEL_AWS_HTTP_OPERATION_PATHS';

  // Cached parsed operation paths (sorted longest first)
  private static operationPaths: string[] | undefined;

  /**
   * Parse the OTEL_AWS_HTTP_OPERATION_PATHS env var into a sorted list of path templates
   * (longest first by segment count). Returns an empty array if the env var is not set.
   */
  static getOperationPaths(): string[] {
    if (AwsSpanProcessingUtil.operationPaths === undefined) {
      const config = process.env[AwsSpanProcessingUtil.OTEL_AWS_HTTP_OPERATION_PATHS_CONFIG];
      if (config === undefined || config.trim() === '') {
        AwsSpanProcessingUtil.operationPaths = [];
      } else {
        const paths = config
          .split(',')
          .map(p => p.trim())
          .filter(p => p.length > 0);
        // Sort longest first (by segment count) for longest-prefix-match.
        // For patterns with the same number of segments, original config order is preserved (stable sort).
        paths.sort((a, b) => b.split('/').length - a.split('/').length);
        AwsSpanProcessingUtil.operationPaths = paths;
      }
    }
    return AwsSpanProcessingUtil.operationPaths;
  }

  /** Reset cached operation paths (for testing). */
  static resetOperationPaths(): void {
    AwsSpanProcessingUtil.operationPaths = undefined;
  }

  /**
   * If OTEL_AWS_HTTP_OPERATION_PATHS is configured and a pattern matches the span's URL path,
   * mutates the span name to "METHOD /path/template". Returns the span unchanged if no config
   * is set or no pattern matches.
   */
  static applyOperationPathSpanName(span: ReadableSpan): ReadableSpan {
    const paths = AwsSpanProcessingUtil.getOperationPaths();
    if (paths.length === 0) {
      return span;
    }

    let urlPath = AwsSpanProcessingUtil.getUrlPath(span);
    if (urlPath === undefined || urlPath === '') {
      return span;
    }

    // Strip query string and fragment (relevant for http.target)
    for (const sep of ['?', '#']) {
      const idx = urlPath.indexOf(sep);
      if (idx >= 0) {
        urlPath = urlPath.substring(0, idx);
      }
    }

    // Normalize trailing slashes
    while (urlPath.endsWith('/') && urlPath.length > 1) {
      urlPath = urlPath.substring(0, urlPath.length - 1);
    }

    const urlSegments = urlPath.split('/');
    for (const pattern of paths) {
      let normalizedPattern = pattern;
      while (normalizedPattern.endsWith('/') && normalizedPattern.length > 1) {
        normalizedPattern = normalizedPattern.substring(0, normalizedPattern.length - 1);
      }
      if (AwsSpanProcessingUtil.segmentsMatch(urlSegments, normalizedPattern.split('/'))) {
        const httpMethod = AwsSpanProcessingUtil.getHttpMethod(span);
        const newName = httpMethod !== undefined ? httpMethod + ' ' + pattern : pattern;
        // Mutate the span name in place
        const mutableSpan: Mutable<ReadableSpan> = span;
        mutableSpan.name = newName;
        return span;
      }
    }
    return span;
  }

  /** Return the URL path from server span attributes, preferring url.path over http.target. */
  private static getUrlPath(span: ReadableSpan): string | undefined {
    const urlPath = span.attributes[ATTR_URL_PATH] ?? span.attributes[SEMATTRS_HTTP_TARGET];
    return typeof urlPath === 'string' ? urlPath : undefined;
  }

  /** Get the HTTP method from the span, checking new and deprecated semconv attributes. */
  private static getHttpMethod(span: ReadableSpan): string | undefined {
    const method = span.attributes[ATTR_HTTP_REQUEST_METHOD] ?? span.attributes[SEMATTRS_HTTP_METHOD];
    return typeof method === 'string' ? method : undefined;
  }

  /**
   * Check if URL segments match a pattern's segments. Only pattern segments can be wildcards
   * ({param}, :param, or *) — URL segments are always treated as literals. The pattern acts
   * as a prefix — extra URL segments after the pattern are allowed.
   */
  private static segmentsMatch(urlSegments: string[], patternSegments: string[]): boolean {
    for (let i = 0; i < patternSegments.length; i++) {
      if (i >= urlSegments.length) {
        return false;
      }
      const ps = patternSegments[i];
      const us = urlSegments[i];

      if (AwsSpanProcessingUtil.isWildcardSegment(ps)) {
        if (us === '') {
          return false;
        }
        continue;
      }

      if (ps !== us) {
        return false;
      }
    }
    return true;
  }

  /** A segment is a wildcard if it uses {param}, :param, or * format. */
  private static isWildcardSegment(segment: string): boolean {
    return (segment.startsWith('{') && segment.endsWith('}')) || segment.startsWith(':') || segment === '*';
  }

  static GEN_AI_SYSTEM: string = 'gen_ai.system';
  static GEN_AI_REQUEST_MAX_TOKENS: string = 'gen_ai.request.max_tokens';
  static GEN_AI_REQUEST_TEMPERATURE: string = 'gen_ai.request.temperature';
  static GEN_AI_REQUEST_TOP_P: string = 'gen_ai.request.top_p';
  static GEN_AI_RESPONSE_FINISH_REASONS: string = 'gen_ai.response.finish_reasons';
  static GEN_AI_USAGE_INPUT_TOKENS: string = 'gen_ai.usage.input_tokens';
  static GEN_AI_USAGE_OUTPUT_TOKENS: string = 'gen_ai.usage.output_tokens';

  static getDialectKeywords(): string[] {
    return SQL_DIALECT_KEYWORDS_JSON.keywords;
  }

  /**
   * Ingress operation (i.e. operation for Server and Consumer spans) will be generated from
   * "http.method + http.target/with the first API path parameter" if the default span name equals
   * null, UnknownOperation or http.method value.
   */
  static getIngressOperation(span: ReadableSpan): string {
    let operation: string = span.name;
    if (AwsSpanProcessingUtil.shouldUseInternalOperation(span)) {
      operation = AwsSpanProcessingUtil.INTERNAL_OPERATION;
    }
    if (isLambdaEnvironment()) {
      operation = process.env[AWS_LAMBDA_FUNCTION_NAME_CONFIG] + '/FunctionHandler';
    } else if (!AwsSpanProcessingUtil.isValidOperation(span, operation)) {
      operation = AwsSpanProcessingUtil.generateIngressOperation(span);
    }
    return operation;
  }

  static getEgressOperation(span: ReadableSpan): string | undefined {
    if (AwsSpanProcessingUtil.shouldUseInternalOperation(span)) {
      return AwsSpanProcessingUtil.INTERNAL_OPERATION;
    } else {
      const awsLocalOperation: AttributeValue | undefined = span.attributes[AWS_ATTRIBUTE_KEYS.AWS_LOCAL_OPERATION];
      return awsLocalOperation === undefined ? undefined : awsLocalOperation.toString();
    }
  }

  /**
   * Extract the first part from API http target if it exists
   *
   * @param httpTarget http request target string value. Eg, /payment/1234
   * @return the first part from the http target. Eg, /payment
   */
  static extractAPIPathValue(httpTarget: string | undefined | null): string {
    // In TypeScript, `httpTarget == null` checks both null and undefined
    if (httpTarget == null || httpTarget === '') {
      return '/';
    }
    // Divergence from Java/Python
    // https://github.com/open-telemetry/semantic-conventions/blob/4e7c42ee8e4c3a39a899c4c85c64df28cd543f78/docs/attributes-registry/http.md#deprecated-http-attributes
    // According to OTel Spec, httpTarget may include query and fragment:
    // - `/search?q=OpenTelemetry#SemConv`
    // We do NOT want the `?` or `#` parts, so let us strip it out,
    // because HTTP (ingress) instrumentation was observed to include the query (`?`) part
    // - https://github.com/open-telemetry/opentelemetry-js/blob/b418d36609c371d1fcae46898e9ede6278aca917/experimental/packages/opentelemetry-instrumentation-http/src/utils.ts#L502-L504
    // According to RFC Specification, "The path is terminated by the first question mark ("?") or number sign ("#") character, or by the end of the URI."
    // - https://datatracker.ietf.org/doc/html/rfc3986#section-3.3
    //
    // This is a fix that can be applied here since this is the central location for generating API Path Value
    // TODO: Possibly contribute fix to upstream for this diff between langauges. However, the current attribute value in JS is according to spec.
    //
    // Interestingly, according to Spec, Java/Python should be affected, but they are not.
    const paths: string[] = httpTarget.split(/[/?#]/);
    if (paths.length > 1) {
      return '/' + paths[1];
    }
    return '/';
  }

  static isKeyPresent(span: ReadableSpan, key: string): boolean {
    return span.attributes[key] !== undefined;
  }

  static isAwsSDKSpan(span: ReadableSpan): boolean {
    const rpcSystem: AttributeValue | undefined = span.attributes[SEMATTRS_RPC_SYSTEM];

    if (rpcSystem === undefined) {
      return false;
    }

    // https://opentelemetry.io/docs/specs/otel/trace/semantic_conventions/instrumentation/aws-sdk/#common-attributes
    return 'aws-api' === rpcSystem;
  }

  static shouldGenerateServiceMetricAttributes(span: ReadableSpan): boolean {
    return (
      (AwsSpanProcessingUtil.isLocalRoot(span) && !AwsSpanProcessingUtil.isSqsReceiveMessageConsumerSpan(span)) ||
      SpanKind.SERVER === span.kind
    );
  }

  static shouldGenerateDependencyMetricAttributes(span: ReadableSpan): boolean {
    return (
      SpanKind.CLIENT === span.kind ||
      SpanKind.PRODUCER === span.kind ||
      (AwsSpanProcessingUtil.isDependencyConsumerSpan(span) &&
        !AwsSpanProcessingUtil.isSqsReceiveMessageConsumerSpan(span))
    );
  }

  static isConsumerProcessSpan(spanData: ReadableSpan): boolean {
    const messagingOperation: AttributeValue | undefined = AwsSpanProcessingUtil.getMessagingOperation(spanData);
    if (messagingOperation === undefined) {
      return false;
    }

    return SpanKind.CONSUMER === spanData.kind && MessagingOperationValues.PROCESS === messagingOperation;
  }

  // Any spans that are Local Roots and also not SERVER should have aws.local.operation renamed to
  // InternalOperation.
  static shouldUseInternalOperation(span: ReadableSpan): boolean {
    return AwsSpanProcessingUtil.isLocalRoot(span) && SpanKind.SERVER !== span.kind;
  }

  // A span is a local root if it has no parent or if the parent is remote. This function checks the
  // parent context and returns true if it is a local root.
  static isLocalRoot(spanData: ReadableSpan): boolean {
    // Workaround implemented for this function as parent span context is not obtainable.
    // This isLocalRoot value is precalculated in AttributePropagatingSpanProcessor, which
    // is started before the other processors (e.g. AwsSpanMetricsProcessor)
    // Thus this function is implemented differently than in Java/Python
    const isLocalRoot: AttributeValue | undefined = spanData.attributes[AWS_ATTRIBUTE_KEYS.AWS_IS_LOCAL_ROOT];
    if (typeof isLocalRoot !== 'boolean') {
      // isLocalRoot should be a precalculated boolean, this code block should not be entered
      diag.debug('isLocalRoot for span has not been precalculated. Assuming span is Local Root Span.');
      return true;
    }
    return isLocalRoot;
  }

  // To identify the SQS consumer spans produced by AWS SDK instrumentation
  private static isSqsReceiveMessageConsumerSpan(spanData: ReadableSpan): boolean {
    const spanName: string = spanData.name;
    const spanKind: SpanKind = spanData.kind;
    const messagingOperation: AttributeValue | undefined = AwsSpanProcessingUtil.getMessagingOperation(spanData);

    const instrumentationScope: InstrumentationScope | undefined = spanData.instrumentationScope;

    return (
      AwsSpanProcessingUtil.SQS_RECEIVE_MESSAGE_SPAN_NAME.toLowerCase() === spanName.toLowerCase() &&
      SpanKind.CONSUMER === spanKind &&
      instrumentationScope != null &&
      instrumentationScope.name.startsWith(AwsSpanProcessingUtil.AWS_SDK_INSTRUMENTATION_SCOPE_PREFIX) &&
      (messagingOperation === undefined || messagingOperation === MessagingOperationValues.PROCESS)
    );
  }

  // Prefer old semconv `messaging.operation`, fall back to new semconv `messaging.operation.type`.
  // Both share the `publish`/`receive`/`process` values used by the checks above.
  private static getMessagingOperation(spanData: ReadableSpan): AttributeValue | undefined {
    return spanData.attributes[SEMATTRS_MESSAGING_OPERATION] ?? spanData.attributes[_MESSAGING_OPERATION_TYPE];
  }

  private static isDependencyConsumerSpan(span: ReadableSpan): boolean {
    if (SpanKind.CONSUMER !== span.kind) {
      return false;
    } else if (AwsSpanProcessingUtil.isConsumerProcessSpan(span)) {
      if (AwsSpanProcessingUtil.isLocalRoot(span)) {
        return true;
      }
      const parentSpanKind: AttributeValue | undefined =
        span.attributes[AWS_ATTRIBUTE_KEYS.AWS_CONSUMER_PARENT_SPAN_KIND];

      return SpanKind[SpanKind.CONSUMER] !== parentSpanKind;
    }
    return true;
  }

  /**
   * When Span name is null, UnknownOperation or HttpMethod value, it will be treated as invalid
   * local operation value that needs to be further processed
   */
  private static isValidOperation(span: ReadableSpan, operation: string): boolean {
    if (operation == null || operation === AwsSpanProcessingUtil.UNKNOWN_OPERATION) {
      return false;
    }
    const httpMethod = AwsSpanProcessingUtil.getHttpMethod(span);
    if (httpMethod !== undefined) {
      return operation !== httpMethod;
    }
    return true;
  }

  /**
   * When span name is not meaningful(null, unknown or http_method value) as operation name for http
   * use cases. Will try to extract the operation name from http target string
   */
  private static generateIngressOperation(span: ReadableSpan): string {
    let operation: string = AwsSpanProcessingUtil.UNKNOWN_OPERATION;
    let httpPath: AttributeValue | undefined = undefined;

    if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_HTTP_TARGET)) {
      httpPath = span.attributes[SEMATTRS_HTTP_TARGET];
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_HTTP_URL)) {
      const httpUrl: AttributeValue | undefined = span.attributes[SEMATTRS_HTTP_URL];
      try {
        let url: URL;
        if (typeof httpUrl === 'string') {
          url = new URL(httpUrl);
          httpPath = url.pathname;
        }
      } catch (e: unknown) {
        // In Python, if `httpUrl == ''`, there is no error from URL parsing, and `url.pathname = ''`
        // In TypeScript, this catch block will be invoked. Here `httpPath = ''` is set as default to match Python.
        diag.verbose(`invalid URL attribute: ${httpUrl}, setting httpPath as empty string`);
        httpPath = '';
      }
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, ATTR_URL_PATH)) {
      httpPath = span.attributes[ATTR_URL_PATH];
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, ATTR_URL_FULL)) {
      const httpUrl: AttributeValue | undefined = span.attributes[ATTR_URL_FULL];
      try {
        let url: URL;
        if (typeof httpUrl === 'string') {
          url = new URL(httpUrl);
          httpPath = url.pathname;
        }
      } catch (e: unknown) {
        // In Python, if `httpUrl == ''`, there is no error from URL parsing, and `url.pathname = ''`
        // In TypeScript, this catch block will be invoked. Here `httpPath = ''` is set as default to match Python.
        diag.verbose(`invalid URL attribute: ${httpUrl}, setting httpPath as empty string`);
        httpPath = '';
      }
    }

    if (typeof httpPath === 'string') {
      operation = this.extractAPIPathValue(httpPath);
      if (
        AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_HTTP_METHOD) ||
        AwsSpanProcessingUtil.isKeyPresent(span, ATTR_HTTP_REQUEST_METHOD)
      ) {
        const httpMethod: AttributeValue | undefined =
          span.attributes[SEMATTRS_HTTP_METHOD] ?? span.attributes[ATTR_HTTP_REQUEST_METHOD];
        if (httpMethod !== undefined) {
          operation = httpMethod + ' ' + operation;
        }
      }
    }

    return operation;
  }

  // Check if the current Span adheres to database semantic conventions
  static isDBSpan(span: ReadableSpan): boolean {
    return (
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_DB_SYSTEM) ||
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_DB_OPERATION) ||
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_DB_STATEMENT) ||
      AwsSpanProcessingUtil.isKeyPresent(span, ATTR_DB_SYSTEM_NAME) ||
      AwsSpanProcessingUtil.isKeyPresent(span, ATTR_DB_OPERATION_NAME) ||
      AwsSpanProcessingUtil.isKeyPresent(span, ATTR_DB_QUERY_TEXT)
    );
  }

  // Divergence from Java/Python
  static setIsLocalRootInformation(span: Span, parentContext: Context): void {
    const parentSpanContext: SpanContext | undefined = trace.getSpanContext(parentContext);
    const isParentSpanContextValid: boolean = parentSpanContext !== undefined && isSpanContextValid(parentSpanContext);
    const isParentSpanRemote: boolean = parentSpanContext !== undefined && parentSpanContext.isRemote === true;

    const isLocalRoot: boolean =
      span.parentSpanContext?.spanId === undefined || !isParentSpanContextValid || isParentSpanRemote;
    span.setAttribute(AWS_ATTRIBUTE_KEYS.AWS_IS_LOCAL_ROOT, isLocalRoot);
  }

  static getResourceId(span: ReadableSpan): string | undefined {
    let resourceId: AttributeValue | undefined = undefined;
    if (AwsSpanProcessingUtil.isKeyPresent(span, AwsSpanProcessingUtil.CLOUD_RESOURCE_ID)) {
      resourceId = span.attributes[AwsSpanProcessingUtil.CLOUD_RESOURCE_ID];
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, SEMRESATTRS_FAAS_ID)) {
      resourceId = span.attributes[SEMRESATTRS_FAAS_ID];
    }

    return typeof resourceId === 'string' ? resourceId : undefined;
  }
}
