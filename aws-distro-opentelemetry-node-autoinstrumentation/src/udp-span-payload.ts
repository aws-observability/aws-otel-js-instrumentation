// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Size-aware payload builder for exporting spans over UDP.
//
// A UDP datagram cannot exceed 65,507 bytes. Spans are split into as many datagrams as needed, and a
// single span that is still too large has its longest string attribute values truncated so it fits.
// Truncated values and spans are marked so users can tell what was cut.
//
// This module is loaded by the lite SDK, so it must not import anything beyond @opentelemetry/api at
// runtime (the ReadableSpan import below is type-only and erased at compile time).
//
// A copy of this file lives in exporters/aws-distro-opentelemetry-exporter-xray-udp/src/udp-span-payload.ts
// (that package does not depend on the distro); keep the two in sync. The constants, marker attribute and
// suffix format match the other ADOT SDKs.

import { Attributes, AttributeValue, diag } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

// Maximum UDP payload over IPv4: 65,535 - 8 byte UDP header - 20 byte IP header
export const MAX_UDP_DATAGRAM_SIZE = 65_507;

export const TRUNCATED_ATTRIBUTE_KEY = 'aws.otel.udp.truncated';
// Each truncated value keeps at least this many bytes so it stays readable
const MIN_KEPT_VALUE_SIZE = 256;
const MAX_TRUNCATION_ROUNDS = 3;

/** A read/write string attribute value. */
export interface StringSlot {
  get(): string;
  set(value: string): void;
}

/** A truncatable string value: the span it belongs to (index in the payload), its attribute path, and its slot. */
export interface TruncationCandidate {
  spanIndex: number;
  path: string;
  slot: StringSlot;
}

/** [span count, payload]; payload is undefined if the spans could not be encoded to fit. */
export type UdpPayload = [number, Uint8Array | undefined];

/** Largest protobuf payload whose base64 encoding plus overhead fits in one datagram. */
export function maxPayloadSize(messageOverhead: number): number {
  return Math.floor((MAX_UDP_DATAGRAM_SIZE - messageOverhead) / 4) * 3;
}

/**
 * Yield [spanCount, payload] pairs, each payload fitting within maxSize.
 *
 * The common case encodes the batch once and yields it unchanged. Oversized batches are split into chunks
 * sized from the encoded length, so each span is re-encoded about once rather than once per halving level;
 * a chunk that is still too large is split again. A single oversized span is passed to truncate, along with
 * its encoding when it is known so truncate does not have to encode it again.
 *
 * minSize, if given, returns a cheap lower bound of a span's encoded size (see attributeStringBytes). Spans that
 * cannot fit on their own are then sent to truncate straight away instead of being re-encoded at every split
 * level, which matters because encoding is O(size) and such spans are the largest in the batch.
 */
export function* buildPayloads<S>(
  spans: S[],
  encode: (spans: S[]) => Uint8Array | undefined,
  maxSize: number,
  truncate: (span: S, encoded?: Uint8Array) => Uint8Array | undefined,
  minSize?: (span: S) => number
): Generator<UdpPayload> {
  const data = encode(spans);
  if (data === undefined || data.length <= maxSize) {
    yield [spans.length, data];
    return;
  }
  if (spans.length === 1) {
    yield [1, truncate(spans[0], data)];
    return;
  }
  if (minSize !== undefined) {
    const rest: S[] = [];
    for (const span of spans) {
      if (minSize(span) > maxSize) yield [1, truncate(span)];
      else rest.push(span);
    }
    if (rest.length < spans.length) {
      if (rest.length > 0) yield* buildPayloads(rest, encode, maxSize, truncate);
      return;
    }
  }
  // Target 90% of the limit so chunks of unevenly sized spans usually fit on the first try
  const chunkCount = Math.min(spans.length, Math.max(2, Math.ceil((data.length * 10) / (maxSize * 9))));
  const chunkSize = Math.ceil(spans.length / chunkCount);
  for (let start = 0; start < spans.length; start += chunkSize) {
    yield* buildPayloads(spans.slice(start, start + chunkSize), encode, maxSize, truncate);
  }
}

/**
 * Cut the longest string values down to a common size until serialize() fits in maxSize.
 *
 * collect returns every truncatable value. Each truncated value ends with a suffix giving its original and
 * kept size, and setMarkers is given the truncated paths of each span so it can record them under
 * TRUNCATED_ATTRIBUTE_KEY. Returns the serialized payload, or undefined if it still does not fit. initial, if
 * given, is the current serialization, which saves encoding it again.
 */
export function truncateToFit(
  collect: () => TruncationCandidate[],
  serialize: () => Uint8Array | undefined,
  setMarkers: (pathsBySpan: Map<number, string[]>) => void,
  maxSize: number,
  spanCount: number,
  initial?: Uint8Array
): Uint8Array | undefined {
  // (span index, attribute path) -> original value, in truncation order
  const originals: Originals = new Map();

  for (let round = 0; round < MAX_TRUNCATION_ROUNDS; round++) {
    const serialized = round === 0 && initial !== undefined ? initial : serialize();
    if (serialized === undefined) return undefined;
    let need = serialized.length - maxSize;
    if (need <= 0) {
      if (originals.size > 0) {
        const paths = Array.from(originals.values(), entry => entry.path);
        diag.warn(`Truncated ${paths.join(', ')} to fit the ${MAX_UDP_DATAGRAM_SIZE} byte UDP limit`);
      }
      return serialized;
    }
    if (originals.size === 0) {
      // The first truncation adds the marker attribute key
      need += TRUNCATED_ATTRIBUTE_KEY.length + 8;
    }
    const candidates = collect().map(candidate => withSizes(candidate, originals));
    const keep = uniformKeepSize(candidates, need);
    let changed = false;
    for (const candidate of candidates) {
      changed = truncateValue(candidate, keep, originals) || changed;
    }
    if (!changed) {
      // Nothing left to cut (e.g. a huge span name, resource attributes or many short values)
      break;
    }
    const pathsBySpan = new Map<number, string[]>();
    for (const { spanIndex, path } of originals.values()) {
      const paths = pathsBySpan.get(spanIndex);
      if (paths) paths.push(path);
      else pathsBySpan.set(spanIndex, [path]);
    }
    setMarkers(pathsBySpan);
  }

  const serialized = serialize();
  if (serialized !== undefined && serialized.length <= maxSize) {
    return serialized;
  }
  diag.warn(`Dropping ${spanCount} span(s): ${serialized?.length} bytes after truncation exceeds the UDP limit`);
  return undefined;
}

type Originals = Map<string, { spanIndex: number; path: string; original: string; originalSize: number }>;

/** A candidate with its current value and sizes, computed once per round (byteLength is O(n) on long strings). */
interface SizedCandidate extends TruncationCandidate {
  key: string;
  value: string;
  size: number;
  original: string;
  originalSize: number;
  /** Fixed cost of truncating: the suffix plus, for a newly truncated path, its entry in the marker. */
  overhead: number;
}

function utf8Size(value: string): number {
  return Buffer.byteLength(value, 'utf-8');
}

function withSizes(candidate: TruncationCandidate, originals: Originals): SizedCandidate {
  const key = `${candidate.spanIndex}\0${candidate.path}`;
  const value = candidate.slot.get();
  const size = utf8Size(value);
  const known = originals.get(key);
  const original = known ? known.original : value;
  const originalSize = known ? known.originalSize : size;
  // Kept size is unknown until the value is cut, so reserve room for the longest possible suffix
  let overhead = truncationSuffix(originalSize, originalSize).length;
  if (!known) {
    // A newly truncated path also grows the marker attribute listing it
    overhead += utf8Size(candidate.path) + 8;
  }
  return { ...candidate, key, value, size, original, originalSize, overhead };
}

/**
 * Largest size that saves at least need bytes when every longer value is cut down to it.
 *
 * Cutting all oversized values to one common size keeps as much of each value as possible, instead of
 * emptying the longest value while leaving the next longest untouched.
 */
function uniformKeepSize(candidates: SizedCandidate[], need: number): number {
  const saved = (keep: number): number => {
    let total = 0;
    for (const { size, overhead } of candidates) {
      if (size > keep + overhead) total += size - keep - overhead;
    }
    return total;
  };

  let low = MIN_KEPT_VALUE_SIZE;
  let high = candidates.reduce((max, { size }) => Math.max(max, size), low);
  if (saved(low) < need) return low;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (saved(mid) >= need) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Cut a value down to keep bytes plus the truncation suffix, if it is longer than that. Returns whether it was cut. */
function truncateValue(candidate: SizedCandidate, keep: number, originals: Originals): boolean {
  const { spanIndex, path, slot, key, size, original, originalSize } = candidate;
  if (size <= keep + truncationSuffix(originalSize, originalSize).length) return false;
  const kept = utf8Truncate(original, keep);
  slot.set(kept + truncationSuffix(originalSize, utf8Size(kept)));
  originals.set(key, { spanIndex, path, original, originalSize });
  return true;
}

function truncationSuffix(originalSize: number, keptSize: number): string {
  return `...[truncated: ${originalSize} -> ${keptSize} bytes]`;
}

/** UTF-8 size of the string values (and string array items) of attributes: a lower bound of their encoded size. */
export function attributeStringBytes(attributes: Attributes | undefined): number {
  let total = 0;
  if (!attributes) return total;
  for (const value of Object.values(attributes)) {
    if (typeof value === 'string') total += utf8Size(value);
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string') total += utf8Size(item);
    }
  }
  return total;
}

/** Lower bound of the encoded size of a span, for buildPayloads. */
export function readableSpanMinSize(span: ReadableSpan): number {
  let total = utf8Size(span.name) + attributeStringBytes(span.attributes);
  for (const event of span.events) total += attributeStringBytes(event.attributes);
  for (const link of span.links) total += attributeStringBytes(link.attributes);
  return total;
}

/** Keep at most maxBytes of value's UTF-8 encoding, dropping a multi-byte character cut in half at the end. */
export function utf8Truncate(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf-8');
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  // Back up over continuation bytes (10xxxxxx) to the start of the character that would be cut
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf-8');
}

/** Return truncateToFit candidates for the string values (and string array items) of a plain attribute object. */
export function mappingStringValues(
  spanIndex: number,
  prefix: string,
  attributes: Record<string, AttributeValue | undefined>
): TruncationCandidate[] {
  const values: TruncationCandidate[] = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (key === TRUNCATED_ATTRIBUTE_KEY) continue;
    if (typeof value === 'string') {
      values.push({
        spanIndex,
        path: prefix + key,
        slot: {
          get: () => attributes[key] as string,
          set: newValue => {
            attributes[key] = newValue;
          },
        },
      });
    } else if (Array.isArray(value)) {
      value.forEach((item, itemIndex) => {
        if (typeof item !== 'string') return;
        values.push({
          spanIndex,
          path: `${prefix}${key}[${itemIndex}]`,
          slot: {
            get: () => (attributes[key] as string[])[itemIndex],
            set: newValue => {
              // Replace the array rather than editing it in place, it may be shared with the original span
              const items = [...(attributes[key] as string[])];
              items[itemIndex] = newValue;
              attributes[key] = items;
            },
          },
        });
      });
    }
  }
  return values;
}

/**
 * Encode a copy of span with its longest string attributes (span, event and link attributes) truncated to fit
 * in maxSize. The span itself is not modified. Resource and scope attributes are left as is.
 */
export function truncateReadableSpan(
  span: ReadableSpan,
  encode: (spans: ReadableSpan[]) => Uint8Array | undefined,
  maxSize: number,
  encoded?: Uint8Array
): Uint8Array | undefined {
  const copyAttributes = (attributes: Attributes | undefined): Attributes | undefined =>
    attributes ? { ...attributes } : attributes;
  const attributes: Attributes = { ...span.attributes };
  const events = span.events.map(event => ({ ...event, attributes: copyAttributes(event.attributes) }));
  const links = span.links.map(link => ({ ...link, attributes: copyAttributes(link.attributes) }));
  const truncated: ReadableSpan = {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status,
    attributes,
    links,
    events,
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };

  const collect = (): TruncationCandidate[] => {
    const values = mappingStringValues(0, '', attributes);
    events.forEach((event, eventIndex) => {
      if (event.attributes) values.push(...mappingStringValues(0, `events[${eventIndex}].`, event.attributes));
    });
    links.forEach((link, linkIndex) => {
      if (link.attributes) values.push(...mappingStringValues(0, `links[${linkIndex}].`, link.attributes));
    });
    return values;
  };
  const setMarkers = (pathsBySpan: Map<number, string[]>): void => {
    const paths = pathsBySpan.get(0);
    if (paths) attributes[TRUNCATED_ATTRIBUTE_KEY] = [...paths];
  };

  return truncateToFit(collect, () => encode([truncated]), setMarkers, maxSize, 1, encoded);
}

// Bytes that may be sent back to back: one maximum-size datagram. The ~208 KB default Linux receive buffer is
// charged more than the payload size per datagram (fragment and buffer overhead), so two back-to-back 60 KB
// datagrams per sender could already be dropped by a busy receiver.
const BURST_BYTES = 64 * 1024;
// Sustained rate once the burst is used up: about one maximum-size datagram per millisecond
const BYTES_PER_MS = 64 * 1024;

function nowMs(): number {
  const [seconds, nanos] = process.hrtime();
  return seconds * 1e3 + nanos / 1e6;
}

/**
 * Sends datagrams one at a time, pacing them once more than BURST_BYTES go out back to back.
 *
 * A split export can produce dozens of ~64 KB datagrams. Sent back to back they overflow the receiver's socket
 * buffer faster than the X-Ray daemon or Lambda endpoint drains it, and the kernel drops whole datagrams on the
 * receiving side without any error on the sending side. A token bucket lets ordinary traffic (a few small
 * datagrams) through immediately and spaces out only large bursts, at about 1 ms per maximum-size datagram.
 */
export class DatagramQueue {
  private _queue: { message: Buffer; done: (err?: Error | null) => void }[] = [];
  private _sending: boolean = false;
  private _idleWaiters: (() => void)[] = [];
  private _tokens: number = BURST_BYTES;
  private _refilledAt: number;

  constructor(
    private readonly _send: (message: Buffer, callback: (err?: Error | null) => void) => void,
    private readonly _now: () => number = nowMs
  ) {
    this._refilledAt = this._now();
  }

  /** Number of datagrams queued or being sent. */
  get pending(): number {
    return this._queue.length + (this._sending ? 1 : 0);
  }

  push(message: Buffer, done: (err?: Error | null) => void): void {
    this._queue.push({ message, done });
    if (!this._sending) this._sendNext();
  }

  /** Resolves once every datagram pushed so far has been handed to the OS (or failed). */
  whenIdle(): Promise<void> {
    if (this.pending === 0) return Promise.resolve();
    return new Promise(resolve => this._idleWaiters.push(resolve));
  }

  private _sendNext(): void {
    const item = this._queue[0];
    if (item === undefined) {
      this._sending = false;
      const waiters = this._idleWaiters;
      this._idleWaiters = [];
      for (const resolve of waiters) resolve();
      return;
    }
    this._sending = true;
    const now = this._now();
    this._tokens = Math.min(BURST_BYTES, this._tokens + (now - this._refilledAt) * BYTES_PER_MS);
    this._refilledAt = now;
    const needed = Math.min(item.message.length, BURST_BYTES);
    if (this._tokens < needed) {
      setTimeout(() => this._sendNext(), Math.ceil((needed - this._tokens) / BYTES_PER_MS));
      return;
    }
    this._tokens -= item.message.length;
    this._queue.shift();
    let finished = false;
    const finish = (err?: Error | null): void => {
      if (finished) return;
      finished = true;
      item.done(err);
      this._sendNext();
    };
    try {
      this._send(item.message, finish);
    } catch (err) {
      finish(err as Error);
    }
  }
}
