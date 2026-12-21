// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { Attributes, AttributeValue, diag, SpanKind } from '@opentelemetry/api';
import { defaultServiceName, Resource } from '@opentelemetry/resources';
import { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import {
  ATTR_DB_NAMESPACE,
  ATTR_DB_OPERATION_NAME,
  ATTR_DB_QUERY_TEXT,
  ATTR_DB_SYSTEM_NAME,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_NETWORK_PEER_ADDRESS,
  ATTR_NETWORK_PEER_PORT,
  ATTR_URL_FULL,
  SEMATTRS_DB_CONNECTION_STRING,
  SEMATTRS_DB_NAME,
  SEMATTRS_DB_OPERATION,
  SEMATTRS_DB_STATEMENT,
  SEMATTRS_DB_SYSTEM,
  SEMATTRS_DB_USER,
  SEMATTRS_FAAS_INVOKED_NAME,
  SEMATTRS_FAAS_TRIGGER,
  SEMATTRS_HTTP_METHOD,
  SEMATTRS_HTTP_URL,
  SEMATTRS_MESSAGING_OPERATION,
  SEMATTRS_MESSAGING_SYSTEM,
  SEMATTRS_NET_PEER_NAME,
  SEMATTRS_NET_PEER_PORT,
  SEMATTRS_PEER_SERVICE,
  SEMATTRS_RPC_METHOD,
  SEMATTRS_RPC_SERVICE,
  SEMRESATTRS_SERVICE_NAME,
} from '@opentelemetry/semantic-conventions';
import { AWS_ATTRIBUTE_KEYS } from './aws-attribute-keys';
import { AwsSpanProcessingUtil } from './aws-span-processing-util';
import {
  AttributeMap,
  DEPENDENCY_METRIC,
  MetricAttributeGenerator,
  SERVICE_METRIC,
} from './metric-attribute-generator';
import { PresignedUrlAttribution, PresignedUrlAttributor } from './presigned-url-attributor';
import { RegionalResourceArnParser } from './regional-resource-arn-parser';
import { SqsUrlParser } from './sqs-url-parser';
import { LAMBDA_APPLICATION_SIGNALS_REMOTE_ENVIRONMENT } from './aws-opentelemetry-configurator';

// Does not exist in @opentelemetry/semantic-conventions
const _SERVER_SOCKET_ADDRESS: string = 'server.socket.address';
const _SERVER_SOCKET_PORT: string = 'server.socket.port';
const _NET_SOCK_PEER_ADDR: string = 'net.sock.peer.addr';
const _NET_SOCK_PEER_PORT: string = 'net.sock.peer.port';
// Alternatively, `import { SemanticAttributes } from '@opentelemetry/instrumentation-undici/build/src/enums/SemanticAttributes';`
//   SemanticAttributes.SERVER_ADDRESS
//   SemanticAttributes.SERVER_PORT
const _SERVER_ADDRESS: string = 'server.address';
const _SERVER_PORT: string = 'server.port';
// Alternatively, `import { AttributeNames } from '@opentelemetry/instrumentation-graphql/build/src/enums/AttributeNames';`
//   AttributeNames.OPERATION_TYPE
const _GRAPHQL_OPERATION_TYPE: string = 'graphql.operation.type';
// Does not exist in the stable @opentelemetry/semantic-conventions entry point (incubating only)
const _MESSAGING_OPERATION_TYPE: string = 'messaging.operation.type';
// Special DEPENDENCY attribute value if GRAPHQL_OPERATION_TYPE attribute key is present.
const GRAPHQL: string = 'graphql';

// Constants for Lambda operations
const LAMBDA_INVOKE_OPERATION: string = 'Invoke';

// Opt-in flag for presigned AWS URL attribution. Read at call time rather than at module load
// because the generators are constructed as static singletons when this module is first imported,
// which can precede the SDK reading environment configuration.
const PRESIGNED_URL_ATTRIBUTION_ENABLED_CONFIG: string =
  'OTEL_AWS_APPLICATION_SIGNALS_PRESIGNED_URL_ATTRIBUTION_ENABLED';

function isPresignedUrlAttributionEnabled(): boolean {
  return process.env[PRESIGNED_URL_ATTRIBUTION_ENABLED_CONFIG]?.trim().toLowerCase() === 'true';
}

// Normalized remote service names for supported AWS services
const NORMALIZED_DYNAMO_DB_SERVICE_NAME: string = 'AWS::DynamoDB';
const NORMALIZED_KINESIS_SERVICE_NAME: string = 'AWS::Kinesis';
const NORMALIZED_S3_SERVICE_NAME: string = 'AWS::S3';
const NORMALIZED_SQS_SERVICE_NAME: string = 'AWS::SQS';
const NORMALIZED_SNS_SERVICE_NAME: string = 'AWS::SNS';
const NORMALIZED_SECRETSMANAGER_SERVICE_NAME = 'AWS::SecretsManager';
const NORMALIZED_STEPFUNCTIONS_SERVICE_NAME = 'AWS::StepFunctions';
const NORMALIZED_LAMBDA_SERVICE_NAME = 'AWS::Lambda';
const NORMALIZED_BEDROCK_SERVICE_NAME: string = 'AWS::Bedrock';
const NORMALIZED_BEDROCK_RUNTIME_SERVICE_NAME: string = 'AWS::BedrockRuntime';
const NORMALIZED_BEDROCK_AGENTCORE_SERVICE_NAME: string = 'AWS::BedrockAgentCore';

const DB_CONNECTION_RESOURCE_TYPE: string = 'DB::Connection';
// As per https://opentelemetry.io/docs/specs/semconv/resource/#service, if service name is not specified, SDK defaults
// the service name to unknown_service:<process name> or just unknown_service.
// - https://github.com/open-telemetry/opentelemetry-js/blob/b2778e1b2ff7b038cebf371f1eb9f808fd98107f/packages/opentelemetry-resources/src/platform/node/default-service-name.ts#L16.
// - `defaultServiceName()` returns `unknown_service:${process.argv0}`
const OTEL_UNKNOWN_SERVICE: string = defaultServiceName();

/**
 * AwsMetricAttributeGenerator generates very specific metric attributes based on low-cardinality
 * span and resource attributes. If such attributes are not present, we fallback to default values.
 *
 * <p>The goal of these particular metric attributes is to get metrics for incoming and outgoing
 * traffic for a service. Namely, {@link SpanKind.SERVER} and {@link SpanKind.CONSUMER} spans
 * represent "incoming" traffic, {@link SpanKind.CLIENT} and {@link SpanKind.PRODUCER} spans
 * represent "outgoing" traffic, and {@link SpanKind.INTERNAL} spans are ignored.
 */
export class AwsMetricAttributeGenerator implements MetricAttributeGenerator {
  // This method is used by the AwsSpanMetricsProcessor to generate service and dependency metrics
  public generateMetricAttributeMapFromSpan(span: ReadableSpan, resource: Resource): AttributeMap {
    const attributesMap: AttributeMap = {};

    if (AwsSpanProcessingUtil.shouldGenerateServiceMetricAttributes(span)) {
      attributesMap[SERVICE_METRIC] = this.generateServiceMetricAttributes(span, resource);
    }
    if (AwsSpanProcessingUtil.shouldGenerateDependencyMetricAttributes(span)) {
      attributesMap[DEPENDENCY_METRIC] = this.generateDependencyMetricAttributes(span, resource);
    }

    return attributesMap;
  }

  private generateServiceMetricAttributes(span: ReadableSpan, resource: Resource): Attributes {
    const attributes: Attributes = {};

    AwsMetricAttributeGenerator.setService(resource, span, attributes);
    AwsMetricAttributeGenerator.setIngressOperation(span, attributes);
    AwsMetricAttributeGenerator.setSpanKindForService(span, attributes);

    return attributes;
  }

  private generateDependencyMetricAttributes(span: ReadableSpan, resource: Resource): Attributes {
    const attributes: Attributes = {};
    AwsMetricAttributeGenerator.setService(resource, span, attributes);
    AwsMetricAttributeGenerator.setEgressOperation(span, attributes);
    // Presigned AWS URL attribution is resolved lazily as a fallback inside
    // setRemoteServiceAndOperation (only when no higher-priority remote attribute matched). It
    // returns the resolved attribution, if any, so the remote resource can reuse it without
    // re-parsing the URL.
    const presignedAttribution = AwsMetricAttributeGenerator.setRemoteServiceAndOperation(span, attributes);
    const isRemoteResourceIdentifierPresent = AwsMetricAttributeGenerator.setRemoteResourceTypeAndIdentifier(
      span,
      attributes,
      presignedAttribution
    );
    AwsMetricAttributeGenerator.setRemoteEnvironment(span, attributes);
    if (isRemoteResourceIdentifierPresent) {
      const isAccountIdAndRegionPresent = AwsMetricAttributeGenerator.setRemoteResourceAccountIdAndRegion(
        span,
        attributes
      );
      if (!isAccountIdAndRegionPresent) {
        AwsMetricAttributeGenerator.setRemoteResourceAccessKeyAndRegion(span, attributes);
      }
    }
    AwsMetricAttributeGenerator.setSpanKindForDependency(span, attributes);
    AwsMetricAttributeGenerator.setRemoteDbUser(span, attributes);

    return attributes;
  }

  /** Service is always derived from {@link SEMRESATTRS_SERVICE_NAME} */
  private static setService(resource: Resource, span: ReadableSpan, attributes: Attributes): void {
    let service: AttributeValue | undefined = resource.attributes[SEMRESATTRS_SERVICE_NAME];

    // In practice the service name is never undefined, but we can be defensive here.
    if (service === undefined || service === OTEL_UNKNOWN_SERVICE) {
      AwsMetricAttributeGenerator.logUnknownAttribute(AWS_ATTRIBUTE_KEYS.AWS_LOCAL_SERVICE, span);
      service = AwsSpanProcessingUtil.UNKNOWN_SERVICE;
    }
    attributes[AWS_ATTRIBUTE_KEYS.AWS_LOCAL_SERVICE] = service;
  }

  /**
   * Ingress operation (i.e. operation for Server and Consumer spans) will be generated from
   * "http.method + http.target/with the first API path parameter" if the default span name equals
   * null, UnknownOperation or http.method value.
   */
  private static setIngressOperation(span: ReadableSpan, attributes: Attributes): void {
    const operation: string = AwsSpanProcessingUtil.getIngressOperation(span);
    if (operation === AwsSpanProcessingUtil.UNKNOWN_OPERATION) {
      AwsMetricAttributeGenerator.logUnknownAttribute(AWS_ATTRIBUTE_KEYS.AWS_LOCAL_OPERATION, span);
    }
    attributes[AWS_ATTRIBUTE_KEYS.AWS_LOCAL_OPERATION] = operation;
  }

  /**
   * Egress operation (i.e. operation for Client and Producer spans) is always derived from a
   * special span attribute, {@link AWS_ATTRIBUTE_KEYS.AWS_LOCAL_OPERATION}. This attribute is
   * generated with a separate SpanProcessor, {@link AttributePropagatingSpanProcessor}
   */
  private static setEgressOperation(span: ReadableSpan, attributes: Attributes): void {
    let operation: AttributeValue | undefined = AwsSpanProcessingUtil.getEgressOperation(span);
    if (operation === undefined) {
      AwsMetricAttributeGenerator.logUnknownAttribute(AWS_ATTRIBUTE_KEYS.AWS_LOCAL_OPERATION, span);
      operation = AwsSpanProcessingUtil.UNKNOWN_OPERATION;
    }
    attributes[AWS_ATTRIBUTE_KEYS.AWS_LOCAL_OPERATION] = operation;
  }

  /**
   * Remote attributes (only for Client and Producer spans) are generated based on low-cardinality
   * span attributes, in priority order.
   *
   * <p>The first priority is the AWS Remote attributes, which are generated from manually
   * instrumented span attributes, and are clear indications of customer intent. If AWS Remote
   * attributes are not present, the next highest priority span attribute is Peer Service, which is
   * also a reliable indicator of customer intent. If this is set, it will override
   * AWS_REMOTE_SERVICE identified from any other span attribute, other than AWS Remote attributes.
   *
   * <p>After this, we look for the following low-cardinality span attributes that can be used to
   * determine the remote metric attributes:
   *
   * <ul>
   *   <li>RPC
   *   <li>DB
   *   <li>FAAS
   *   <li>Messaging
   *   <li>GraphQL - Special case, if {@link _GRAPHQL_OPERATION_TYPE} is present,
   *       we use it for RemoteOperation and set RemoteService to {@link GRAPHQL}.
   * </ul>
   *
   * <p>In each case, these span attributes were selected from the OpenTelemetry trace semantic
   * convention specifications as they adhere to the three following criteria:
   *
   * <ul>
   *   <li>Attributes are meaningfully indicative of remote service/operation names.
   *   <li>Attributes are defined in the specification to be low cardinality, usually with a low-
   *       cardinality list of values.
   *   <li>Attributes are confirmed to have low-cardinality values, based on code analysis.
   * </ul>
   *
   * if the selected attributes are still producing the UnknownRemoteService or
   * UnknownRemoteOperation, `net.peer.name`, `net.peer.port`, `server.address`, `server.port`,
   * `net.peer.sock.addr`, `net.peer.sock.port`, `http.url`, `url.full`, `network.peer.address` and
   * `network.peer.port` will be used to derive the RemoteService. And `http.method`, `http.request.method`, `http.url` and `url.full` will be
   * used to derive the RemoteOperation.
   */
  private static setRemoteServiceAndOperation(
    span: ReadableSpan,
    attributes: Attributes
  ): PresignedUrlAttribution | undefined {
    let remoteService: string = AwsSpanProcessingUtil.UNKNOWN_REMOTE_SERVICE;
    let remoteOperation: string = AwsSpanProcessingUtil.UNKNOWN_REMOTE_OPERATION;
    let presignedAttribution: PresignedUrlAttribution | undefined;

    if (
      AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_REMOTE_SERVICE) ||
      AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_REMOTE_OPERATION)
    ) {
      remoteService = AwsMetricAttributeGenerator.getRemoteService(span, AWS_ATTRIBUTE_KEYS.AWS_REMOTE_SERVICE);
      remoteOperation = AwsMetricAttributeGenerator.getRemoteOperation(span, AWS_ATTRIBUTE_KEYS.AWS_REMOTE_OPERATION);
    } else if (
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_RPC_SERVICE) ||
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_RPC_METHOD)
    ) {
      remoteService = AwsMetricAttributeGenerator.normalizeRemoteServiceName(
        span,
        AwsMetricAttributeGenerator.getRemoteService(span, SEMATTRS_RPC_SERVICE)
      );
      remoteOperation = AwsMetricAttributeGenerator.getRemoteOperation(span, SEMATTRS_RPC_METHOD);
    } else if (AwsSpanProcessingUtil.isDBSpan(span)) {
      // Old semconv attributes take priority; new semconv attributes are only used when the old
      // ones are absent, so spans emitting both (e.g. `/dup` stability opt-in) are unaffected.
      remoteService = AwsMetricAttributeGenerator.getRemoteService(
        span,
        AwsMetricAttributeGenerator.getPresentKey(span, SEMATTRS_DB_SYSTEM, ATTR_DB_SYSTEM_NAME)
      );
      if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_DB_OPERATION)) {
        remoteOperation = AwsMetricAttributeGenerator.getRemoteOperation(span, SEMATTRS_DB_OPERATION);
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_DB_STATEMENT)) {
        remoteOperation = AwsMetricAttributeGenerator.getDBStatementRemoteOperation(span, SEMATTRS_DB_STATEMENT);
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, ATTR_DB_OPERATION_NAME)) {
        remoteOperation = AwsMetricAttributeGenerator.getRemoteOperation(span, ATTR_DB_OPERATION_NAME);
      } else {
        remoteOperation = AwsMetricAttributeGenerator.getDBStatementRemoteOperation(span, ATTR_DB_QUERY_TEXT);
      }
    } else if (
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_FAAS_INVOKED_NAME) ||
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_FAAS_TRIGGER)
    ) {
      remoteService = AwsMetricAttributeGenerator.getRemoteService(span, SEMATTRS_FAAS_INVOKED_NAME);
      remoteOperation = AwsMetricAttributeGenerator.getRemoteOperation(span, SEMATTRS_FAAS_TRIGGER);
    } else if (
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_MESSAGING_SYSTEM) ||
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_MESSAGING_OPERATION) ||
      AwsSpanProcessingUtil.isKeyPresent(span, _MESSAGING_OPERATION_TYPE)
    ) {
      remoteService = AwsMetricAttributeGenerator.getRemoteService(span, SEMATTRS_MESSAGING_SYSTEM);
      remoteOperation = AwsMetricAttributeGenerator.getRemoteOperation(
        span,
        AwsMetricAttributeGenerator.getPresentKey(span, SEMATTRS_MESSAGING_OPERATION, _MESSAGING_OPERATION_TYPE)
      );
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, _GRAPHQL_OPERATION_TYPE)) {
      remoteService = GRAPHQL;
      remoteOperation = AwsMetricAttributeGenerator.getRemoteOperation(span, _GRAPHQL_OPERATION_TYPE);
    } else if (isPresignedUrlAttributionEnabled() && !AwsSpanProcessingUtil.isAwsSDKSpan(span)) {
      // Fallback for raw HTTP calls using a presigned URL. Exclude AWS SDK spans explicitly: they
      // use the SDK attribution path even when their RPC service or method attributes are absent.
      // Parse the URL only when we reach this branch.
      presignedAttribution = PresignedUrlAttributor.attribute(span);
      if (presignedAttribution !== undefined) {
        remoteService = presignedAttribution.remoteService;
        remoteOperation = presignedAttribution.remoteOperation;
      }
    }

    // Peer service takes priority as RemoteService over everything but AWS Remote.
    if (
      AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_PEER_SERVICE) &&
      !AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_REMOTE_SERVICE)
    ) {
      remoteService = AwsMetricAttributeGenerator.getRemoteService(span, SEMATTRS_PEER_SERVICE);
    }

    // try to derive RemoteService and RemoteOperation from the other related attributes
    if (remoteService === AwsSpanProcessingUtil.UNKNOWN_REMOTE_SERVICE) {
      remoteService = AwsMetricAttributeGenerator.generateRemoteService(span);
    }
    // When a presigned AWS URL was attributed, keep its remote operation as-is. Resolvers
    // intentionally return UnknownRemoteOperation for ambiguous calls (e.g. a bucket-level S3 GET),
    // and falling back to the generic HTTP path here would reintroduce the high-cardinality
    // "GET /<key>" operation this feature is meant to avoid.
    if (remoteOperation === AwsSpanProcessingUtil.UNKNOWN_REMOTE_OPERATION && presignedAttribution === undefined) {
      remoteOperation = AwsMetricAttributeGenerator.generateRemoteOperation(span);
    }

    attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_SERVICE] = remoteService;
    attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_OPERATION] = remoteOperation;
    return presignedAttribution;
  }

  /**
   * When the remote call operation is undetermined for http use cases, will try to extract the
   * remote operation name from http url string
   */
  private static generateRemoteOperation(span: ReadableSpan): string {
    let remoteOperation: string = AwsSpanProcessingUtil.UNKNOWN_REMOTE_OPERATION;
    const httpUrlKey: string | undefined = AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_HTTP_URL)
      ? SEMATTRS_HTTP_URL
      : AwsSpanProcessingUtil.isKeyPresent(span, ATTR_URL_FULL)
      ? ATTR_URL_FULL
      : undefined;
    if (httpUrlKey !== undefined) {
      const httpUrl: AttributeValue | undefined = span.attributes[httpUrlKey];
      try {
        let url: URL;
        if (typeof httpUrl === 'string') {
          url = new URL(httpUrl);
          remoteOperation = AwsSpanProcessingUtil.extractAPIPathValue(url.pathname);
        }
      } catch (e: unknown) {
        diag.verbose(`invalid URL attribute: ${httpUrl}`);
      }
    }

    const httpMethodKey: string | undefined = AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_HTTP_METHOD)
      ? SEMATTRS_HTTP_METHOD
      : AwsSpanProcessingUtil.isKeyPresent(span, ATTR_HTTP_REQUEST_METHOD)
      ? ATTR_HTTP_REQUEST_METHOD
      : undefined;
    if (httpMethodKey !== undefined) {
      const httpMethod: AttributeValue | undefined = span.attributes[httpMethodKey];
      if (typeof httpMethod === 'string') {
        remoteOperation = httpMethod + ' ' + remoteOperation;
      }
    }
    if (remoteOperation === AwsSpanProcessingUtil.UNKNOWN_REMOTE_OPERATION) {
      AwsMetricAttributeGenerator.logUnknownAttribute(AWS_ATTRIBUTE_KEYS.AWS_REMOTE_OPERATION, span);
    }
    return remoteOperation;
  }

  private static generateRemoteService(span: ReadableSpan): string {
    let remoteService: string = AwsSpanProcessingUtil.UNKNOWN_REMOTE_SERVICE;

    if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_NET_PEER_NAME)) {
      remoteService = AwsMetricAttributeGenerator.getRemoteService(span, SEMATTRS_NET_PEER_NAME);
      if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_NET_PEER_PORT)) {
        const port: AttributeValue | undefined = span.attributes[SEMATTRS_NET_PEER_PORT];
        remoteService += ':' + port;
      }
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, _NET_SOCK_PEER_ADDR)) {
      remoteService = AwsMetricAttributeGenerator.getRemoteService(span, _NET_SOCK_PEER_ADDR);
      if (AwsSpanProcessingUtil.isKeyPresent(span, _NET_SOCK_PEER_PORT)) {
        const port: AttributeValue | undefined = span.attributes[_NET_SOCK_PEER_PORT];
        remoteService += ':' + port;
      }
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_HTTP_URL)) {
      const urlStr: string = span.attributes[SEMATTRS_HTTP_URL] as string;
      try {
        const url: URL = new URL(urlStr);
        if (url.hostname !== '') {
          remoteService = url.hostname;
          if (url.port !== '') {
            remoteService += ':' + url.port;
          }
        }
      } catch (e: unknown) {
        diag.verbose(`invalid URL attribute: ${urlStr}`);
      }
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, _SERVER_ADDRESS)) {
      remoteService = AwsMetricAttributeGenerator.getRemoteService(span, _SERVER_ADDRESS);
      if (AwsSpanProcessingUtil.isKeyPresent(span, _SERVER_PORT)) {
        const port: AttributeValue | undefined = span.attributes[_SERVER_PORT];
        remoteService += ':' + port;
      }
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, ATTR_URL_FULL)) {
      const urlStr: string = span.attributes[ATTR_URL_FULL] as string;
      try {
        const url: URL = new URL(urlStr);
        if (url.hostname !== '') {
          remoteService = url.hostname;
          if (url.port !== '') {
            remoteService += ':' + url.port;
          }
        }
      } catch (e: unknown) {
        diag.verbose(`invalid URL attribute: ${urlStr}`);
      }
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, ATTR_NETWORK_PEER_ADDRESS)) {
      remoteService = AwsMetricAttributeGenerator.getRemoteService(span, ATTR_NETWORK_PEER_ADDRESS);
      if (AwsSpanProcessingUtil.isKeyPresent(span, ATTR_NETWORK_PEER_PORT)) {
        const port: AttributeValue | undefined = span.attributes[ATTR_NETWORK_PEER_PORT];
        remoteService += ':' + port;
      }
    } else {
      AwsMetricAttributeGenerator.logUnknownAttribute(AWS_ATTRIBUTE_KEYS.AWS_REMOTE_SERVICE, span);
    }
    return remoteService;
  }

  /**
   * If the span is an AWS SDK span, normalize the name to align with <a
   * href="https://docs.aws.amazon.com/cloudcontrolapi/latest/userguide/supported-resources.html">AWS
   * Cloud Control resource format</a> as much as possible, with special attention to services we
   * can detect remote resource information for. Long term, we would like to normalize service name
   * in the upstream.
   *
   * For Bedrock, Bedrock Agent, and Bedrock Agent Runtime, we can align with AWS Cloud Control and use
   * AWS::Bedrock for RemoteService. For BedrockRuntime, we are using AWS::BedrockRuntime
   * as the associated remote resource (Model) is not listed in Cloud Control.
   */
  private static normalizeRemoteServiceName(span: ReadableSpan, serviceName: string): string {
    if (AwsSpanProcessingUtil.isAwsSDKSpan(span)) {
      const awsSdkServiceMapping: { [key: string]: string } = {
        BedrockAgent: NORMALIZED_BEDROCK_SERVICE_NAME,
        BedrockAgentRuntime: NORMALIZED_BEDROCK_SERVICE_NAME,
        BedrockRuntime: NORMALIZED_BEDROCK_RUNTIME_SERVICE_NAME,
        BedrockAgentCore: NORMALIZED_BEDROCK_AGENTCORE_SERVICE_NAME,
        SecretsManager: NORMALIZED_SECRETSMANAGER_SERVICE_NAME,
        SFN: NORMALIZED_STEPFUNCTIONS_SERVICE_NAME,
        Lambda: NORMALIZED_LAMBDA_SERVICE_NAME,
      };

      // Special handling for Lambda invoke operations
      if (AwsMetricAttributeGenerator.isLambdaInvokeOperation(span)) {
        const lambdaFunctionName = span.attributes[AWS_ATTRIBUTE_KEYS.AWS_LAMBDA_FUNCTION_NAME];
        // If Lambda name is not present, use UnknownRemoteService
        // This is intentional - we want to clearly indicate when the Lambda function name
        // is missing rather than falling back to a generic service name
        return lambdaFunctionName ? String(lambdaFunctionName) : AwsSpanProcessingUtil.UNKNOWN_REMOTE_SERVICE;
      }

      return awsSdkServiceMapping[serviceName] || 'AWS::' + serviceName;
    }
    return serviceName;
  }

  /**
   * Remote resource attributes {@link AWS_ATTRIBUTE_KEYS.AWS_REMOTE_RESOURCE_TYPE} and
   * {@link AWS_ATTRIBUTE_KEYS.AWS_REMOTE_RESOURCE_IDENTIFIER} are used to store information about the
   * resource associated with the remote invocation, such as S3 bucket name, etc. We should only
   * ever set both type and identifier or neither. If any identifier value contains | or ^ , they
   * will be replaced with ^| or ^^.
   *
   * <p>AWS resources type and identifier adhere to <a
   * href="https://docs.aws.amazon.com/cloudcontrolapi/latest/userguide/supported-resources.html">AWS
   * Cloud Control resource format</a>.
   */
  private static setRemoteResourceTypeAndIdentifier(
    span: ReadableSpan,
    attributes: Attributes,
    presignedAttribution?: PresignedUrlAttribution
  ): boolean {
    let remoteResourceType: AttributeValue | undefined;
    let remoteResourceIdentifier: AttributeValue | undefined;
    let cloudFormationIdentifier: AttributeValue | undefined;

    if (AwsSpanProcessingUtil.isAwsSDKSpan(span)) {
      const awsTableNames: AttributeValue | undefined = span.attributes[AWS_ATTRIBUTE_KEYS.AWS_DYNAMODB_TABLE_NAMES];
      if (
        AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_DYNAMODB_TABLE_NAMES) &&
        Array.isArray(awsTableNames) &&
        awsTableNames.length === 1
      ) {
        remoteResourceType = NORMALIZED_DYNAMO_DB_SERVICE_NAME + '::Table';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(awsTableNames[0]);
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_DYNAMODB_TABLE_ARN)) {
        remoteResourceType = NORMALIZED_DYNAMO_DB_SERVICE_NAME + '::Table';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          RegionalResourceArnParser.extractDynamoDbTableNameFromArn(
            span.attributes[AWS_ATTRIBUTE_KEYS.AWS_DYNAMODB_TABLE_ARN]
          )
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_KINESIS_STREAM_NAME)) {
        remoteResourceType = NORMALIZED_KINESIS_SERVICE_NAME + '::Stream';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_KINESIS_STREAM_NAME]
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_KINESIS_STREAM_ARN)) {
        remoteResourceType = NORMALIZED_KINESIS_SERVICE_NAME + '::Stream';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          RegionalResourceArnParser.extractKinesisStreamNameFromArn(
            span.attributes[AWS_ATTRIBUTE_KEYS.AWS_KINESIS_STREAM_ARN]
          )
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_S3_BUCKET)) {
        remoteResourceType = NORMALIZED_S3_SERVICE_NAME + '::Bucket';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_S3_BUCKET]
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_SNS_TOPIC_ARN)) {
        const snsArn = span.attributes[AWS_ATTRIBUTE_KEYS.AWS_SNS_TOPIC_ARN];

        remoteResourceType = NORMALIZED_SNS_SERVICE_NAME + '::Topic';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          RegionalResourceArnParser.extractResourceNameFromArn(snsArn)
        );
        cloudFormationIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(snsArn);
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_SECRETSMANAGER_SECRET_ARN)) {
        const secretsArn = span.attributes[AWS_ATTRIBUTE_KEYS.AWS_SECRETSMANAGER_SECRET_ARN];

        remoteResourceType = NORMALIZED_SECRETSMANAGER_SERVICE_NAME + '::Secret';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          RegionalResourceArnParser.extractResourceNameFromArn(secretsArn)
        );
        cloudFormationIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(secretsArn);
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_STEPFUNCTIONS_STATEMACHINE_ARN)) {
        const stateMachineArn = span.attributes[AWS_ATTRIBUTE_KEYS.AWS_STEPFUNCTIONS_STATEMACHINE_ARN];

        remoteResourceType = NORMALIZED_STEPFUNCTIONS_SERVICE_NAME + '::StateMachine';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          RegionalResourceArnParser.extractResourceNameFromArn(stateMachineArn)
        );
        cloudFormationIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(stateMachineArn);
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_STEPFUNCTIONS_ACTIVITY_ARN)) {
        const activityArn = span.attributes[AWS_ATTRIBUTE_KEYS.AWS_STEPFUNCTIONS_ACTIVITY_ARN];

        remoteResourceType = NORMALIZED_STEPFUNCTIONS_SERVICE_NAME + '::Activity';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          RegionalResourceArnParser.extractResourceNameFromArn(activityArn)
        );
        cloudFormationIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(activityArn);
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_LAMBDA_FUNCTION_NAME)) {
        // For non-Invoke Lambda operations, treat Lambda as a resource,
        // see normalizeRemoteServiceName for more information.
        if (!AwsMetricAttributeGenerator.isLambdaInvokeOperation(span)) {
          remoteResourceType = NORMALIZED_LAMBDA_SERVICE_NAME + '::Function';
          remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
            span.attributes[AWS_ATTRIBUTE_KEYS.AWS_LAMBDA_FUNCTION_NAME]
          );
          cloudFormationIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
            span.attributes[AWS_ATTRIBUTE_KEYS.AWS_LAMBDA_FUNCTION_ARN]
          );
        }
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_LAMBDA_RESOURCE_MAPPING_ID)) {
        remoteResourceType = NORMALIZED_LAMBDA_SERVICE_NAME + '::EventSourceMapping';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_LAMBDA_RESOURCE_MAPPING_ID]
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_SQS_QUEUE_NAME)) {
        remoteResourceType = NORMALIZED_SQS_SERVICE_NAME + '::Queue';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_SQS_QUEUE_NAME]
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_SQS_QUEUE_URL)) {
        const sqsQueueUrl = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_SQS_QUEUE_URL]
        );

        remoteResourceType = NORMALIZED_SQS_SERVICE_NAME + '::Queue';
        remoteResourceIdentifier = SqsUrlParser.getQueueName(sqsQueueUrl);
        cloudFormationIdentifier = sqsQueueUrl;
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENT_ID)) {
        remoteResourceType = NORMALIZED_BEDROCK_SERVICE_NAME + '::Agent';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENT_ID]
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_DATA_SOURCE_ID)) {
        remoteResourceType = NORMALIZED_BEDROCK_SERVICE_NAME + '::DataSource';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_DATA_SOURCE_ID]
        );
        cloudFormationIdentifier = `${AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_KNOWLEDGE_BASE_ID]
        )}|${remoteResourceIdentifier}`;
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_GUARDRAIL_ID)) {
        remoteResourceType = NORMALIZED_BEDROCK_SERVICE_NAME + '::Guardrail';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_GUARDRAIL_ID]
        );
        cloudFormationIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_GUARDRAIL_ARN]
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_KNOWLEDGE_BASE_ID)) {
        remoteResourceType = NORMALIZED_BEDROCK_SERVICE_NAME + '::KnowledgeBase';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_KNOWLEDGE_BASE_ID]
        );
      } else if (AwsSpanProcessingUtil.isKeyPresent(span, AwsSpanProcessingUtil.GEN_AI_REQUEST_MODEL)) {
        remoteResourceType = NORMALIZED_BEDROCK_SERVICE_NAME + '::Model';
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(
          span.attributes[AwsSpanProcessingUtil.GEN_AI_REQUEST_MODEL]
        );
      } else if (AwsMetricAttributeGenerator.isBedrockAgentCoreSpan(span)) {
        const [agentcoreType, agentcoreIdentifier, agentcoreCfnId] =
          AwsMetricAttributeGenerator.getBedrockAgentCoreResourceTypeAndIdentifier(span);
        remoteResourceType = agentcoreType;
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(agentcoreIdentifier);
        cloudFormationIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(agentcoreCfnId);
      }
    } else if (presignedAttribution !== undefined) {
      const remoteResource = presignedAttribution.remoteResource;
      if (remoteResource !== undefined) {
        remoteResourceType = remoteResource.type;
        remoteResourceIdentifier = AwsMetricAttributeGenerator.escapeDelimiters(remoteResource.identifier);
      }
    } else if (AwsSpanProcessingUtil.isDBSpan(span)) {
      remoteResourceType = DB_CONNECTION_RESOURCE_TYPE;
      remoteResourceIdentifier = AwsMetricAttributeGenerator.getDbConnection(span);
    }

    if (cloudFormationIdentifier === undefined) {
      cloudFormationIdentifier = remoteResourceIdentifier;
    }

    if (remoteResourceType !== undefined && remoteResourceIdentifier !== undefined) {
      attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_RESOURCE_TYPE] = remoteResourceType;
      attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_RESOURCE_IDENTIFIER] = remoteResourceIdentifier;
      attributes[AWS_ATTRIBUTE_KEYS.AWS_CLOUDFORMATION_PRIMARY_IDENTIFIER] = cloudFormationIdentifier;
      return true;
    }

    return false;
  }

  /**
   * Remote environment is used to identify the environment of downstream services. Currently only
   * set to "lambda:default" for Lambda Invoke operations when aws-api system is detected.
   */
  private static setRemoteEnvironment(span: ReadableSpan, attributes: Attributes): void {
    // We want to treat downstream Lambdas as a service rather than a resource because
    // Application Signals topology map gets disconnected due to conflicting Lambda Entity
    // definitions
    // Additional context can be found in
    // https://github.com/aws-observability/aws-otel-python-instrumentation/pull/319
    if (AwsMetricAttributeGenerator.isLambdaInvokeOperation(span)) {
      let remoteEnvironment = process.env[LAMBDA_APPLICATION_SIGNALS_REMOTE_ENVIRONMENT]?.trim();
      if (!remoteEnvironment) {
        remoteEnvironment = 'default';
      }
      attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_ENVIRONMENT] = `lambda:${remoteEnvironment}`;
    }
  }

  private static setRemoteResourceAccountIdAndRegion(span: ReadableSpan, attributes: Attributes): boolean {
    const ARN_ATTRIBUTES: string[] = [
      AWS_ATTRIBUTE_KEYS.AWS_DYNAMODB_TABLE_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_KINESIS_STREAM_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_SNS_TOPIC_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_SECRETSMANAGER_SECRET_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_STEPFUNCTIONS_STATEMACHINE_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_STEPFUNCTIONS_ACTIVITY_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_LAMBDA_FUNCTION_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_GUARDRAIL_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_RUNTIME_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_RUNTIME_ENDPOINT_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_BROWSER_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_CODE_INTERPRETER_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_GATEWAY_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_MEMORY_ARN,
      AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_WORKLOAD_IDENTITY_ARN,
    ];
    let remoteResourceAccountId: string | undefined = undefined;
    let remoteResourceRegion: string | undefined = undefined;

    if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_SQS_QUEUE_URL)) {
      const sqsQueueUrl = AwsMetricAttributeGenerator.escapeDelimiters(
        span.attributes[AWS_ATTRIBUTE_KEYS.AWS_SQS_QUEUE_URL]
      );
      remoteResourceAccountId = SqsUrlParser.getAccountId(sqsQueueUrl);
      remoteResourceRegion = SqsUrlParser.getRegion(sqsQueueUrl);
    } else {
      for (const attributeKey of ARN_ATTRIBUTES) {
        if (AwsSpanProcessingUtil.isKeyPresent(span, attributeKey)) {
          const arn = span.attributes[attributeKey];
          remoteResourceAccountId = RegionalResourceArnParser.getAccountId(arn);
          remoteResourceRegion = RegionalResourceArnParser.getRegion(arn);
          break;
        }
      }
    }

    if (remoteResourceAccountId !== undefined && remoteResourceRegion !== undefined) {
      attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_RESOURCE_ACCOUNT_ID] = remoteResourceAccountId;
      attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_RESOURCE_REGION] = remoteResourceRegion;
      return true;
    }

    return false;
  }

  private static setRemoteResourceAccessKeyAndRegion(span: ReadableSpan, attributes: Attributes): void {
    if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_AUTH_ACCOUNT_ACCESS_KEY)) {
      attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_RESOURCE_ACCOUNT_ACCESS_KEY] =
        span.attributes[AWS_ATTRIBUTE_KEYS.AWS_AUTH_ACCOUNT_ACCESS_KEY];
    }
    if (AwsSpanProcessingUtil.isKeyPresent(span, AWS_ATTRIBUTE_KEYS.AWS_AUTH_REGION)) {
      attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_RESOURCE_REGION] = span.attributes[AWS_ATTRIBUTE_KEYS.AWS_AUTH_REGION];
    }
  }

  /**
   * RemoteResourceIdentifier is populated with rule <code>
   *     ^[{db.name}|]?{address}[|{port}]?
   * </code>
   *
   * {db.name} falls back to {@link ATTR_DB_NAMESPACE} when {@link SEMATTRS_DB_NAME} is absent.
   *
   * <pre>
   * {address} attribute is retrieved in priority order:
   * - {@link _SERVER_ADDRESS},
   * - {@link SEMATTRS_NET_PEER_NAME},
   * - {@link _SERVER_SOCKET_ADDRESS}
   * - {@link SEMATTRS_DB_CONNECTION_STRING}-Hostname
   * - {@link ATTR_NETWORK_PEER_ADDRESS}
   * </pre>
   *
   * <pre>
   * {port} attribute is retrieved in priority order:
   * - {@link _SERVER_PORT},
   * - {@link SEMATTRS_NET_PEER_PORT},
   * - {@link _SERVER_SOCKET_PORT}
   * - {@link SEMATTRS_DB_CONNECTION_STRING}-Port
   * - {@link ATTR_NETWORK_PEER_PORT}
   * </pre>
   *
   * If address is not present, neither RemoteResourceType nor RemoteResourceIdentifier will be
   * provided.
   */
  private static getDbConnection(span: ReadableSpan): string | undefined {
    const dbName: AttributeValue | undefined =
      span.attributes[AwsMetricAttributeGenerator.getPresentKey(span, SEMATTRS_DB_NAME, ATTR_DB_NAMESPACE)];
    let dbConnection: string | undefined;

    if (AwsSpanProcessingUtil.isKeyPresent(span, _SERVER_ADDRESS)) {
      const serverAddress: AttributeValue | undefined = span.attributes[_SERVER_ADDRESS];
      const serverPort: AttributeValue | undefined = span.attributes[_SERVER_PORT];
      dbConnection = AwsMetricAttributeGenerator.buildDbConnection(serverAddress, serverPort);
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_NET_PEER_NAME)) {
      const networkPeerAddress: AttributeValue | undefined = span.attributes[SEMATTRS_NET_PEER_NAME];
      const networkPeerPort: AttributeValue | undefined = span.attributes[SEMATTRS_NET_PEER_PORT];
      dbConnection = AwsMetricAttributeGenerator.buildDbConnection(networkPeerAddress, networkPeerPort);
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, _SERVER_SOCKET_ADDRESS)) {
      const serverSocketAddress: AttributeValue | undefined = span.attributes[_SERVER_SOCKET_ADDRESS];
      const serverSocketPort: AttributeValue | undefined = span.attributes[_SERVER_SOCKET_PORT];
      dbConnection = AwsMetricAttributeGenerator.buildDbConnection(serverSocketAddress, serverSocketPort);
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_DB_CONNECTION_STRING)) {
      const connectionString: AttributeValue | undefined = span.attributes[SEMATTRS_DB_CONNECTION_STRING];
      dbConnection = AwsMetricAttributeGenerator.buildDbConnectionString(connectionString);
    } else if (AwsSpanProcessingUtil.isKeyPresent(span, ATTR_NETWORK_PEER_ADDRESS)) {
      const networkPeerAddress: AttributeValue | undefined = span.attributes[ATTR_NETWORK_PEER_ADDRESS];
      const networkPeerPort: AttributeValue | undefined = span.attributes[ATTR_NETWORK_PEER_PORT];
      dbConnection = AwsMetricAttributeGenerator.buildDbConnection(networkPeerAddress, networkPeerPort);
    }

    // return empty resource identifier if db server is not found
    if (dbConnection !== undefined && dbName !== undefined) {
      return AwsMetricAttributeGenerator.escapeDelimiters(dbName) + '|' + dbConnection;
    }

    return dbConnection;
  }

  private static buildDbConnection(
    address: AttributeValue | undefined,
    port: AttributeValue | undefined
  ): string | undefined {
    if (typeof address !== 'string') {
      return undefined;
    }

    return AwsMetricAttributeGenerator.escapeDelimiters(address) + (port !== undefined ? '|' + port : '');
  }

  private static buildDbConnectionString(connectionString: AttributeValue | undefined): string | undefined {
    if (typeof connectionString !== 'string') {
      return undefined;
    }

    let uri: URL;
    let address: string;
    let port: string;
    try {
      // Divergence from Java/Python
      // `jdbc:<dababase>://` isn't handled well with `new URL()`
      // uri.host and uri.port will be empty strings
      // examples:
      // - jdbc:postgresql://host:port/database?properties
      // - jdbc:mysql://localhost:3306
      // - abc:def:ghi://host:3306
      // Try with a dummy schema without `:`, since we do not care about the schema
      const schemeEndIndex: number = connectionString.indexOf('://');
      if (schemeEndIndex === -1) {
        uri = new URL(connectionString);
      } else {
        uri = new URL('dummyschema' + connectionString.substring(schemeEndIndex));
      }

      address = uri.hostname;
      port = uri.port;
    } catch (error: unknown) {
      diag.verbose(`invalid DB ConnectionString: ${connectionString}`);
      return undefined;
    }

    if (address === '') {
      return undefined;
    }

    return AwsMetricAttributeGenerator.escapeDelimiters(address) + (port !== '' ? '|' + port : '');
  }

  private static escapeDelimiters(input: string | AttributeValue | undefined | null): string | undefined {
    if (typeof input !== 'string') {
      return undefined;
    }

    // Divergence from Java/Python
    // `replaceAll(a,b)` is not available, and `replace(a,b)` only replaces the first occurrence
    // `split(a).join(b)` is not equivalent for all (a,b), but works with `a = '^'` or a = '|'`.
    // Implementing some regex is also possible
    //   e.g. let re = new RegExp(String.raw`\s${variable}\s`, "g");
    return input.split('^').join('^^').split('|').join('^|');
  }

  /**
   * Check if the span represents a Lambda Invoke operation.
   */
  private static isLambdaInvokeOperation(span: ReadableSpan): boolean {
    if (!AwsSpanProcessingUtil.isAwsSDKSpan(span)) {
      return false;
    }

    const rpcService = AwsMetricAttributeGenerator.getRemoteService(span, SEMATTRS_RPC_SERVICE);
    return rpcService === 'Lambda' && span.attributes[SEMATTRS_RPC_METHOD] === LAMBDA_INVOKE_OPERATION;
  }

  /** Span kind is needed for differentiating metrics in the EMF exporter */
  private static setSpanKindForService(span: ReadableSpan, attributes: Attributes): void {
    let spanKind: string = SpanKind[span.kind];
    if (AwsSpanProcessingUtil.isLocalRoot(span)) {
      spanKind = AwsSpanProcessingUtil.LOCAL_ROOT;
    }
    attributes[AWS_ATTRIBUTE_KEYS.AWS_SPAN_KIND] = spanKind;
  }

  private static setSpanKindForDependency(span: ReadableSpan, attributes: Attributes): void {
    const spanKind: string = SpanKind[span.kind];
    attributes[AWS_ATTRIBUTE_KEYS.AWS_SPAN_KIND] = spanKind;
  }

  private static setRemoteDbUser(span: ReadableSpan, attributes: Attributes): void {
    if (AwsSpanProcessingUtil.isDBSpan(span) && AwsSpanProcessingUtil.isKeyPresent(span, SEMATTRS_DB_USER)) {
      attributes[AWS_ATTRIBUTE_KEYS.AWS_REMOTE_DB_USER] = span.attributes[SEMATTRS_DB_USER];
    }
  }

  private static getRemoteService(span: ReadableSpan, remoteServiceKey: string): string {
    let remoteService: AttributeValue | undefined = span.attributes[remoteServiceKey];
    if (typeof remoteService !== 'string') {
      remoteService = AwsSpanProcessingUtil.UNKNOWN_REMOTE_SERVICE;
    }
    return remoteService;
  }

  /**
   * Returns `oldKey` if it is present on the span, otherwise `newKey` if present, otherwise `oldKey`.
   * Used to prefer old semantic convention attributes while falling back to their new equivalents.
   */
  private static getPresentKey(span: ReadableSpan, oldKey: string, newKey: string): string {
    if (!AwsSpanProcessingUtil.isKeyPresent(span, oldKey) && AwsSpanProcessingUtil.isKeyPresent(span, newKey)) {
      return newKey;
    }
    return oldKey;
  }

  private static getRemoteOperation(span: ReadableSpan, remoteOperationKey: string): string {
    let remoteOperation: AttributeValue | undefined = span.attributes[remoteOperationKey];
    if (typeof remoteOperation !== 'string') {
      remoteOperation = AwsSpanProcessingUtil.UNKNOWN_REMOTE_OPERATION;
    }
    return remoteOperation;
  }

  /**
   * If no db.operation attribute provided in the span, we use db.statement to compute a valid
   * remote operation in a best-effort manner. To do this, we take the first substring of the
   * statement and compare to a regex list of known SQL keywords. The substring length is determined
   * by the longest known SQL keywords.
   */
  private static getDBStatementRemoteOperation(span: ReadableSpan, remoteOperationKey: string): string {
    let remoteOperation: AttributeValue | undefined = span.attributes[remoteOperationKey];
    if (typeof remoteOperation !== 'string') {
      remoteOperation = AwsSpanProcessingUtil.UNKNOWN_REMOTE_OPERATION;
    }

    // Remove all whitespace and newline characters from the beginning of remote_operation
    // and retrieve the first MAX_KEYWORD_LENGTH characters
    remoteOperation = remoteOperation.trimStart();
    if (remoteOperation.length > AwsSpanProcessingUtil.MAX_KEYWORD_LENGTH) {
      remoteOperation = remoteOperation.substring(0, AwsSpanProcessingUtil.MAX_KEYWORD_LENGTH);
    }

    const matcher: RegExpMatchArray | null = remoteOperation
      .toUpperCase()
      .match(AwsSpanProcessingUtil.SQL_DIALECT_PATTERN);
    if (matcher == null || matcher.length === 0) {
      remoteOperation = AwsSpanProcessingUtil.UNKNOWN_REMOTE_OPERATION;
    } else {
      remoteOperation = matcher[0];
    }

    return remoteOperation;
  }

  private static logUnknownAttribute(attributeKey: string, span: ReadableSpan): void {
    diag.verbose(`No valid ${attributeKey} value found for ${SpanKind[span.kind]} span ${span.spanContext().spanId}`);
  }

  /**
   * Check if the span represents a Bedrock AgentCore operation by checking if the rpc.service
   * maps to the normalized AgentCore service name.
   */
  private static isBedrockAgentCoreSpan(span: ReadableSpan): boolean {
    const rpcService = span.attributes[SEMATTRS_RPC_SERVICE];
    if (typeof rpcService !== 'string') {
      return false;
    }
    const awsSdkServiceMapping: { [key: string]: string } = {
      BedrockAgentCore: NORMALIZED_BEDROCK_AGENTCORE_SERVICE_NAME,
    };
    return awsSdkServiceMapping[rpcService] === NORMALIZED_BEDROCK_AGENTCORE_SERVICE_NAME;
  }

  /**
   * Get BedrockAgentCore resource type, identifier, and CFN primary identifier based on span attributes.
   * Returns [resourceType, resourceIdentifier, cfnPrimaryIdentifier].
   */
  private static getBedrockAgentCoreResourceTypeAndIdentifier(
    span: ReadableSpan
  ): [string | undefined, string | undefined, string | undefined] {
    const attrs = span.attributes;
    if (!attrs) {
      return [undefined, undefined, undefined];
    }

    const handlers = [
      AwsMetricAttributeGenerator.handleBrowserAttrs,
      AwsMetricAttributeGenerator.handleGatewayAttrs,
      AwsMetricAttributeGenerator.handleRuntimeAttrs,
      AwsMetricAttributeGenerator.handleCodeInterpreterAttrs,
      AwsMetricAttributeGenerator.handleIdentityAttrs,
      AwsMetricAttributeGenerator.handleMemoryAttrs,
    ];

    for (const handler of handlers) {
      const [resourceType, resourceIdentifier, cfnPrimaryIdentifier] = handler(attrs);
      if (resourceType) {
        return [
          `${NORMALIZED_BEDROCK_AGENTCORE_SERVICE_NAME}::${resourceType}`,
          resourceIdentifier,
          cfnPrimaryIdentifier,
        ];
      }
    }

    return [undefined, undefined, undefined];
  }

  /**
   * Handler for BedrockAgentCore Browser resources.
   */
  private static handleBrowserAttrs(attrs: Attributes): [string | undefined, string | undefined, string | undefined] {
    const browserId = attrs[AWS_ATTRIBUTE_KEYS.GEN_AI_BROWSER_ID];
    const browserArn = attrs[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_BROWSER_ARN];

    if (browserId || browserArn) {
      let cfnIdentifier: string | undefined;
      if (typeof browserId === 'string') {
        cfnIdentifier = browserId;
      } else if (typeof browserArn === 'string') {
        cfnIdentifier = RegionalResourceArnParser.extractBedrockAgentCoreResourceIdFromArn(browserArn);
      }

      const resourceType = cfnIdentifier === 'aws.browser.v1' ? 'Browser' : 'BrowserCustom';
      return [resourceType, cfnIdentifier, cfnIdentifier];
    }
    return [undefined, undefined, undefined];
  }

  /**
   * Handler for BedrockAgentCore Gateway resources.
   */
  private static handleGatewayAttrs(attrs: Attributes): [string | undefined, string | undefined, string | undefined] {
    const gatewayId = attrs[AWS_ATTRIBUTE_KEYS.GEN_AI_GATEWAY_ID];
    const gatewayArn = attrs[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_GATEWAY_ARN];
    const gatewayTargetId = attrs[AWS_ATTRIBUTE_KEYS.AWS_GATEWAY_TARGET_ID];

    if (gatewayTargetId) {
      let cfnIdentifier: string | undefined;
      if (typeof gatewayId === 'string') {
        cfnIdentifier = gatewayId;
      } else if (typeof gatewayArn === 'string') {
        cfnIdentifier = RegionalResourceArnParser.extractBedrockAgentCoreResourceIdFromArn(gatewayArn);
      } else {
        cfnIdentifier = typeof gatewayTargetId === 'string' ? gatewayTargetId : undefined;
      }
      return ['GatewayTarget', cfnIdentifier, cfnIdentifier];
    }

    if (gatewayArn || gatewayId) {
      let cfnIdentifier: string | undefined;
      if (typeof gatewayId === 'string') {
        cfnIdentifier = gatewayId;
      } else if (typeof gatewayArn === 'string') {
        cfnIdentifier = RegionalResourceArnParser.extractBedrockAgentCoreResourceIdFromArn(gatewayArn);
      }
      return ['Gateway', cfnIdentifier, cfnIdentifier];
    }

    return [undefined, undefined, undefined];
  }

  /**
   * Handler for BedrockAgentCore Runtime resources.
   */
  private static handleRuntimeAttrs(attrs: Attributes): [string | undefined, string | undefined, string | undefined] {
    const runtimeId = attrs[AWS_ATTRIBUTE_KEYS.GEN_AI_RUNTIME_ID];
    const runtimeArn = attrs[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_RUNTIME_ARN];
    const runtimeEndpointArn = attrs[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_RUNTIME_ENDPOINT_ARN];

    if (runtimeEndpointArn) {
      const cfnIdentifier = RegionalResourceArnParser.extractBedrockAgentCoreResourceIdFromArn(runtimeEndpointArn);
      return [
        'RuntimeEndpoint',
        cfnIdentifier,
        typeof runtimeEndpointArn === 'string' ? runtimeEndpointArn : undefined,
      ];
    }

    if (runtimeArn || runtimeId) {
      let cfnIdentifier: string | undefined;
      if (typeof runtimeId === 'string') {
        cfnIdentifier = runtimeId;
      } else if (typeof runtimeArn === 'string') {
        cfnIdentifier = RegionalResourceArnParser.extractBedrockAgentCoreResourceIdFromArn(runtimeArn);
      }
      return ['Runtime', cfnIdentifier, cfnIdentifier];
    }

    return [undefined, undefined, undefined];
  }

  /**
   * Handler for BedrockAgentCore CodeInterpreter resources.
   */
  private static handleCodeInterpreterAttrs(
    attrs: Attributes
  ): [string | undefined, string | undefined, string | undefined] {
    const codeInterpreterId = attrs[AWS_ATTRIBUTE_KEYS.GEN_AI_CODE_INTERPRETER_ID];
    const codeInterpreterArn = attrs[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_CODE_INTERPRETER_ARN];

    if (codeInterpreterId || codeInterpreterArn) {
      let cfnIdentifier: string | undefined;
      if (typeof codeInterpreterId === 'string') {
        cfnIdentifier = codeInterpreterId;
      } else if (typeof codeInterpreterArn === 'string') {
        cfnIdentifier = RegionalResourceArnParser.extractBedrockAgentCoreResourceIdFromArn(codeInterpreterArn);
      }

      const resourceType = cfnIdentifier === 'aws.codeinterpreter.v1' ? 'CodeInterpreter' : 'CodeInterpreterCustom';
      return [resourceType, cfnIdentifier, cfnIdentifier];
    }

    return [undefined, undefined, undefined];
  }

  /**
   * Handler for BedrockAgentCore Identity resources.
   */
  private static handleIdentityAttrs(attrs: Attributes): [string | undefined, string | undefined, string | undefined] {
    const credentialsProvider = attrs[AWS_ATTRIBUTE_KEYS.AWS_AUTH_CREDENTIAL_PROVIDER];
    const rpcMethod = attrs[SEMATTRS_RPC_METHOD];

    if (credentialsProvider && rpcMethod) {
      const rpcMethodStr = typeof rpcMethod === 'string' ? rpcMethod.toLowerCase() : '';
      let resourceType: string | undefined;

      if (rpcMethodStr.includes('apikey')) {
        resourceType = 'APIKeyCredentialProvider';
      } else if (rpcMethodStr.includes('oauth2')) {
        resourceType = 'OAuth2CredentialProvider';
      }

      if (resourceType) {
        const credentialsProviderStr = typeof credentialsProvider === 'string' ? credentialsProvider : '';
        const cfnIdentifier =
          RegionalResourceArnParser.extractBedrockAgentCoreResourceIdFromArn(credentialsProviderStr) ||
          credentialsProviderStr;
        return [resourceType, cfnIdentifier, cfnIdentifier];
      }
    }

    return [undefined, undefined, undefined];
  }

  /**
   * Handler for BedrockAgentCore Memory resources.
   */
  private static handleMemoryAttrs(attrs: Attributes): [string | undefined, string | undefined, string | undefined] {
    const memoryId = attrs[AWS_ATTRIBUTE_KEYS.GEN_AI_MEMORY_ID];
    const memoryArn = attrs[AWS_ATTRIBUTE_KEYS.AWS_BEDROCK_AGENTCORE_MEMORY_ARN];

    if (memoryId || memoryArn) {
      let cfnIdentifier: string | undefined;
      let cfnPrimaryIdentifier: string | undefined;

      if (typeof memoryId === 'string') {
        cfnIdentifier = memoryId;
      }
      if (typeof memoryArn === 'string') {
        cfnIdentifier = cfnIdentifier || RegionalResourceArnParser.extractBedrockAgentCoreResourceIdFromArn(memoryArn);
        cfnPrimaryIdentifier = memoryArn;
      }

      return ['Memory', cfnIdentifier, cfnPrimaryIdentifier || cfnIdentifier];
    }

    return [undefined, undefined, undefined];
  }
}
