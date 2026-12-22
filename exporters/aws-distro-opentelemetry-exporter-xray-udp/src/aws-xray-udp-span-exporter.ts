// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as dgram from 'dgram';
import { diag } from '@opentelemetry/api';
import { ExportResult, ExportResultCode } from '@opentelemetry/core';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { SpanExporter, ReadableSpan } from '@opentelemetry/sdk-trace-base';
import {
  buildPayloads,
  DatagramQueue,
  maxPayloadSize,
  readableSpanMinSize,
  truncateReadableSpan,
  UdpPayload,
} from './udp-span-payload';

const DEFAULT_ENDPOINT = '127.0.0.1:2000';
const PROTOCOL_HEADER = '{"format":"json","version":1}\n';
const DEFAULT_FORMAT_OTEL_TRACES_BINARY_PREFIX = 'T1S';

export class UdpExporter {
  private _endpoint: string;
  private _host: string;
  private _port: number;
  private _socket: dgram.Socket;
  private _queue: DatagramQueue;

  constructor(endpoint?: string) {
    this._endpoint = endpoint || DEFAULT_ENDPOINT;
    [this._host, this._port] = this._parseEndpoint(this._endpoint);
    this._socket = dgram.createSocket('udp4');
    this._socket.unref();
    this._queue = new DatagramQueue((message, callback) =>
      this._socket.send(message, this._port, this._host, callback)
    );
  }

  sendData(data: Uint8Array, signalFormatPrefix: string): Promise<void> {
    const base64EncodedString = Buffer.from(data).toString('base64');
    const message = `${PROTOCOL_HEADER}${signalFormatPrefix}${base64EncodedString}`;

    return new Promise((resolve, reject) => {
      this._queue.push(Buffer.from(message, 'utf-8'), err => {
        if (err) {
          diag.error('Error sending UDP data: %s', err);
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  shutdown(): void {
    // Closing the socket cancels sends still queued on it, so wait for them first
    if (this._queue.pending === 0) {
      this._socket.close();
    } else {
      void this._queue.whenIdle().then(() => this._socket.close());
    }
  }

  private _parseEndpoint(endpoint: string): [string, number] {
    try {
      const [host, port] = endpoint.split(':');
      return [host, parseInt(port, 10)];
    } catch (err) {
      throw new Error(`Invalid endpoint: ${endpoint}`);
    }
  }
}

export class AwsXrayUdpSpanExporter implements SpanExporter {
  private _udpExporter: UdpExporter;
  private _signalPrefix: string;
  private _endpoint: string;

  constructor(endpoint?: string, _signalPrefix?: string) {
    if (endpoint == null) {
      if (isLambdaEnvironment()) {
        this._endpoint = getXrayDaemonEndpoint() || DEFAULT_ENDPOINT;
      } else {
        this._endpoint = DEFAULT_ENDPOINT;
      }
    } else {
      this._endpoint = endpoint;
    }

    this._udpExporter = new UdpExporter(this._endpoint);
    this._signalPrefix = _signalPrefix || DEFAULT_FORMAT_OTEL_TRACES_BINARY_PREFIX;
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const maxSize = maxPayloadSize(PROTOCOL_HEADER.length + this._signalPrefix.length);
    const encode = (batch: ReadableSpan[]) => ProtobufTraceSerializer.serializeRequest(batch);
    let payloads: UdpPayload[];
    try {
      // Split by encoded size so one oversized batch does not drop every span in it
      payloads = Array.from(
        buildPayloads(
          spans,
          encode,
          maxSize,
          (span, encoded) => truncateReadableSpan(span, encode, maxSize, encoded),
          readableSpanMinSize
        )
      );
    } catch (err) {
      diag.error('Error exporting spans: %s', err);
      resultCallback({ code: ExportResultCode.FAILED });
      return;
    }
    // Every datagram is sent even if an earlier one fails; the result is reported once all have completed
    let remaining = payloads.length;
    let allSent = true;
    const settle = (sent: boolean): void => {
      allSent = allSent && sent;
      if (--remaining === 0) resultCallback({ code: allSent ? ExportResultCode.SUCCESS : ExportResultCode.FAILED });
    };
    for (const [, data] of payloads) {
      if (data === undefined) {
        settle(false);
        continue;
      }
      this._udpExporter.sendData(data, this._signalPrefix).then(
        () => settle(true),
        err => {
          diag.error('Error exporting spans: %s', err);
          settle(false);
        }
      );
    }
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  /** Shutdown exporter. */
  shutdown(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this._udpExporter.shutdown();
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  }
}

function isLambdaEnvironment() {
  // detect if running in AWS Lambda environment
  return process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined;
}

function getXrayDaemonEndpoint() {
  return process.env.AWS_XRAY_DAEMON_ADDRESS;
}
