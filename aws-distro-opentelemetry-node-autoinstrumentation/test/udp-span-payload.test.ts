// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
import { Attributes, AttributeValue, diag, Link, ROOT_CONTEXT } from '@opentelemetry/api';
import { ExportResult, ExportResultCode } from '@opentelemetry/core';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BasicTracerProvider,
  InMemorySpanExporter,
  ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { ChildProcess, execFileSync, spawn } from 'child_process';
import { readFileSync } from 'fs';
import expect from 'expect';
import * as path from 'path';
import * as sinon from 'sinon';
import {
  Span as LiteSpan,
  TracerProvider as LiteTracerProvider,
  BatchingSpanProcessor,
  UdpExporter as LiteUdpExporter,
  UdpSpanExporter,
} from '../src/opentelemetry-lite-sdk';
import { OTLPUdpSpanExporter, UdpExporter } from '../src/otlp-udp-exporter';
import {
  buildPayloads,
  DatagramQueue,
  MAX_UDP_DATAGRAM_SIZE,
  maxPayloadSize,
  readableSpanMinSize,
  truncateReadableSpan,
  TRUNCATED_ATTRIBUTE_KEY,
  utf8Truncate,
} from '../src/udp-span-payload';

const PROTOCOL_HEADER = '{"format":"json","version":1}\n';
const PREFIX = 'T1S';
const MAX_SIZE = maxPayloadSize(PROTOCOL_HEADER.length + PREFIX.length);

// ─── Minimal OTLP protobuf decoder, so tests assert on real wire output ─────

type Field = { field: number; value: Buffer | bigint };

function readVarint(buf: Buffer, pos: number): [bigint, number] {
  let result = BigInt(0);
  let shift = BigInt(0);
  for (;;) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += BigInt(7);
  }
}

function readFields(buf: Buffer): Field[] {
  const fields: Field[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const [tag, afterTag] = readVarint(buf, pos);
    pos = afterTag;
    const field = Number(tag >> BigInt(3));
    const wire = Number(tag & BigInt(7));
    if (wire === 0) {
      const [value, next] = readVarint(buf, pos);
      fields.push({ field, value });
      pos = next;
    } else if (wire === 1) {
      fields.push({ field, value: buf.readBigUInt64LE(pos) });
      pos += 8;
    } else if (wire === 2) {
      const [length, next] = readVarint(buf, pos);
      fields.push({ field, value: buf.subarray(next, next + Number(length)) });
      pos = next + Number(length);
    } else if (wire === 5) {
      fields.push({ field, value: BigInt(buf.readUInt32LE(pos)) });
      pos += 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return fields;
}

function sub(fields: Field[], field: number): Buffer[] {
  return fields.filter(f => f.field === field).map(f => f.value as Buffer);
}

type Decoded = string | number | boolean | Decoded[] | undefined;

function decodeAnyValue(buf: Buffer): Decoded {
  const [f] = readFields(buf);
  if (!f) return '';
  if (f.field === 1) return (f.value as Buffer).toString('utf-8');
  if (f.field === 2) return f.value !== BigInt(0);
  if (f.field === 3) return Number(f.value);
  if (f.field === 4) return Buffer.from((f.value as bigint).toString(16).padStart(16, '0'), 'hex').readDoubleBE();
  if (f.field === 5) return sub(readFields(f.value as Buffer), 1).map(decodeAnyValue);
  return undefined;
}

function decodeAttributes(keyValues: Buffer[]): Record<string, Decoded> {
  const result: Record<string, Decoded> = {};
  for (const kv of keyValues) {
    const fields = readFields(kv);
    const key = sub(fields, 1)[0]?.toString('utf-8') ?? '';
    const value = sub(fields, 2)[0];
    result[key] = value ? decodeAnyValue(value) : '';
  }
  return result;
}

interface DecodedSpan {
  name: string;
  attributes: Record<string, Decoded>;
  events: { name: string; attributes: Record<string, Decoded> }[];
  links: { attributes: Record<string, Decoded> }[];
}

function decodeSpans(data: Uint8Array): DecodedSpan[] {
  const spans: DecodedSpan[] = [];
  for (const resourceSpans of sub(readFields(Buffer.from(data)), 1)) {
    for (const scopeSpans of sub(readFields(resourceSpans), 2)) {
      for (const span of sub(readFields(scopeSpans), 2)) {
        const fields = readFields(span);
        spans.push({
          name: sub(fields, 5)[0]?.toString('utf-8') ?? '',
          attributes: decodeAttributes(sub(fields, 9)),
          events: sub(fields, 11).map(event => {
            const eventFields = readFields(event);
            return {
              name: sub(eventFields, 2)[0]?.toString('utf-8') ?? '',
              attributes: decodeAttributes(sub(eventFields, 3)),
            };
          }),
          links: sub(fields, 13).map(link => ({ attributes: decodeAttributes(sub(readFields(link), 4)) })),
        });
      }
    }
  }
  return spans;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function datagramSize(data: Uint8Array, prefix: string = PREFIX): number {
  return Buffer.byteLength(`${PROTOCOL_HEADER}${prefix}${Buffer.from(data).toString('base64')}`, 'utf-8');
}

const encode = (spans: ReadableSpan[]) => ProtobufTraceSerializer.serializeRequest(spans);
const truncate = (span: ReadableSpan) => truncateReadableSpan(span, encode, MAX_SIZE);

function makeProvider(resource?: Attributes): { provider: BasicTracerProvider; memory: InMemorySpanExporter } {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    resource: resource ? resourceFromAttributes(resource) : undefined,
    // Explicit sampler and root context: other test files leave global state (env, context) behind
    sampler: new AlwaysOnSampler(),
    spanLimits: { attributeCountLimit: 1000 },
    spanProcessors: [new SimpleSpanProcessor(memory)],
  });
  return { provider, memory };
}

function makeSpans(statementSizes: number[], otherAttributes: Attributes = {}): ReadableSpan[] {
  const { provider, memory } = makeProvider();
  const tracer = provider.getTracer('test');
  statementSizes.forEach((size, index) => {
    const span = tracer.startSpan(`INSERT ${index}`, {}, ROOT_CONTEXT);
    span.setAttribute('db.statement', 'x'.repeat(size));
    span.setAttributes(otherAttributes);
    span.end();
  });
  return memory.getFinishedSpans();
}

function makeSpan(
  fill: (span: ReturnType<ReturnType<BasicTracerProvider['getTracer']>['startSpan']>) => void,
  opts?: {
    links?: Link[];
    name?: string;
    resource?: Attributes;
  }
): ReadableSpan {
  const { provider, memory } = makeProvider(opts?.resource);
  const span = provider.getTracer('test').startSpan(opts?.name ?? 'span', { links: opts?.links }, ROOT_CONTEXT);
  fill(span);
  span.end();
  return memory.getFinishedSpans()[0];
}

const SUFFIX = /\.\.\.\[truncated: (\d+) -> (\d+) bytes\]$/;

/** Assert value ends with the truncation suffix for originalSize and return the kept size. */
function assertSuffix(value: Decoded, originalSize: number): number {
  expect(typeof value).toBe('string');
  const match = SUFFIX.exec(value as string);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBe(originalSize);
  const keptSize = Number(match![2]);
  expect(Buffer.byteLength((value as string).slice(0, match!.index), 'utf-8')).toBe(keptSize);
  return keptSize;
}

function allPayloads(spans: ReadableSpan[]): [number, Uint8Array | undefined][] {
  return Array.from(buildPayloads(spans, encode, MAX_SIZE, truncate));
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('UdpSpanPayload - maxPayloadSize', () => {
  it('largest payload fits in one datagram and 3 more bytes do not', () => {
    expect(datagramSize(new Uint8Array(MAX_SIZE))).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
    expect(datagramSize(new Uint8Array(MAX_SIZE + 3))).toBeGreaterThan(MAX_UDP_DATAGRAM_SIZE);
  });
});

describe('UdpSpanPayload - buildPayloads', () => {
  afterEach(() => sinon.restore());

  it('encodes a small batch once and sends it unchanged', () => {
    const spans = makeSpans(Array(10).fill(100));
    const encodeSpy = sinon.spy(encode);
    const payloads = Array.from(buildPayloads(spans, encodeSpy, MAX_SIZE, truncate));
    expect(payloads.length).toBe(1);
    expect(payloads[0][0]).toBe(10);
    expect(Buffer.from(payloads[0][1]!)).toEqual(Buffer.from(encode(spans)!));
    expect(encodeSpy.calledOnce).toBe(true);
  });

  it('splits an oversized batch without losing spans', () => {
    // The reported case: 10 SQL spans of 6,000 characters encode to ~60KB, over the limit once base64 encoded
    const spans = makeSpans(Array(10).fill(6_000));
    expect(datagramSize(encode(spans)!)).toBeGreaterThan(MAX_UDP_DATAGRAM_SIZE);

    const payloads = allPayloads(spans);

    expect(payloads.length).toBeGreaterThan(1);
    expect(payloads.reduce((sum, [count]) => sum + count, 0)).toBe(10);
    const exported = payloads.flatMap(([, data]) => decodeSpans(data!));
    expect(exported.length).toBe(10);
    for (const [, data] of payloads) expect(datagramSize(data!)).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
    for (const span of exported) {
      expect((span.attributes['db.statement'] as string).length).toBe(6_000);
      expect(span.attributes[TRUNCATED_ATTRIBUTE_KEY]).toBeUndefined();
    }
  });

  it('truncates only the oversized span', () => {
    const payloads = allPayloads(makeSpans([100, 100_000, 100]));
    const exported = payloads.flatMap(([, data]) => decodeSpans(data!));
    expect(exported.length).toBe(3);
    expect(exported.filter(span => TRUNCATED_ATTRIBUTE_KEY in span.attributes).map(span => span.name)).toEqual([
      'INSERT 1',
    ]);
    for (const [, data] of payloads) expect(datagramSize(data!)).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
  });

  it('sends a span encoding to exactly the limit unchanged, and truncates one a byte larger', () => {
    // Find a statement size whose encoded request is exactly MAX_SIZE bytes
    let size = MAX_SIZE - 200;
    let encoded = encode(makeSpans([size]))!.length;
    while (encoded !== MAX_SIZE) {
      size += MAX_SIZE - encoded;
      encoded = encode(makeSpans([size]))!.length;
    }
    const [[, atLimit]] = allPayloads(makeSpans([size]));
    expect(atLimit!.length).toBe(MAX_SIZE);
    expect(datagramSize(atLimit!)).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
    expect(decodeSpans(atLimit!)[0].attributes[TRUNCATED_ATTRIBUTE_KEY]).toBeUndefined();

    const [[, overLimit]] = allPayloads(makeSpans([size + 1]));
    expect(overLimit!.length).toBeLessThanOrEqual(MAX_SIZE);
    expect(decodeSpans(overLimit!)[0].attributes[TRUNCATED_ATTRIBUTE_KEY]).toEqual(['db.statement']);
  });

  it('sends a span that cannot fit on its own to truncation without re-encoding it at every split level', () => {
    const spans = makeSpans([...Array(9).fill(100), 200_000]);
    const encodeSpy = sinon.spy(encode);
    const truncateSpy = sinon.spy((span: ReadableSpan, encoded?: Uint8Array) =>
      truncateReadableSpan(span, encodeSpy, MAX_SIZE, encoded)
    );
    const payloads = Array.from(buildPayloads(spans, encodeSpy, MAX_SIZE, truncateSpy, readableSpanMinSize));
    expect(payloads.flatMap(([, data]) => decodeSpans(data!)).length).toBe(10);
    expect(truncateSpy.calledOnce).toBe(true);
    // The whole batch once, then the untruncated span once inside truncation; never a chunk containing it
    const hugeEncodes = encodeSpy.returnValues.filter(data => data!.length > 150_000).length;
    expect(hugeEncodes).toBe(2);
  });

  it('readableSpanMinSize is a lower bound of the encoded size', () => {
    const link: Link = {
      context: { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceFlags: 1 },
      attributes: { note: '😀'.repeat(100) },
    };
    const span = makeSpan(
      s => {
        s.setAttributes({ sql: '中'.repeat(1_000), list: ['a'.repeat(50), 'b'], n: 1 });
        s.addEvent('e', { stack: 's'.repeat(300) });
      },
      { links: [link], name: 'name-é' }
    );
    const min = readableSpanMinSize(span);
    expect(min).toBe(Buffer.byteLength('name-é') + 3_000 + 51 + 300 + 400);
    expect(min).toBeLessThan(encode([span])!.length);
  });

  it('yields the empty batch as is', () => {
    const payloads = allPayloads([]);
    expect(payloads.length).toBe(1);
    expect(payloads[0][0]).toBe(0);
  });

  it('yields undefined when the encoder returns nothing', () => {
    expect(Array.from(buildPayloads(makeSpans([1]), () => undefined, MAX_SIZE, truncate))).toEqual([[1, undefined]]);
  });
});

describe('UdpSpanPayload - truncateReadableSpan', () => {
  let warn: sinon.SinonSpy;
  beforeEach(() => {
    warn = sinon.spy(diag, 'warn');
  });
  afterEach(() => sinon.restore());

  function truncateOne(span: ReadableSpan): DecodedSpan {
    const data = truncate(span);
    expect(data).toBeDefined();
    expect(datagramSize(data!)).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
    return decodeSpans(data!)[0];
  }

  it('truncates the longest value and keeps the others', () => {
    const [span] = makeSpans([100_000], { short: 'keep me', medium: 'm'.repeat(1_000), count: 3 });
    const { attributes } = truncateOne(span);
    expect(attributes[TRUNCATED_ATTRIBUTE_KEY]).toEqual(['db.statement']);
    expect(assertSuffix(attributes['db.statement'], 100_000)).toBeGreaterThan(MAX_SIZE - 2_000);
    expect(attributes['short']).toBe('keep me');
    expect(attributes['medium']).toBe('m'.repeat(1_000));
    expect(attributes['count']).toBe(3);
    expect(warn.calledWithMatch(/Truncated db\.statement to fit the 65507 byte UDP limit/)).toBe(true);
  });

  it('truncates event attributes', () => {
    const span = makeSpan(s => s.addEvent('exception', { 'exception.stacktrace': 's'.repeat(100_000) }));
    const decoded = truncateOne(span);
    expect(decoded.attributes[TRUNCATED_ATTRIBUTE_KEY]).toEqual(['events[0].exception.stacktrace']);
    assertSuffix(decoded.events[0].attributes['exception.stacktrace'], 100_000);
  });

  it('truncates link attributes', () => {
    const link: Link = {
      context: { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceFlags: 1 },
      attributes: { 'link.note': 'n'.repeat(100_000) },
    };
    const decoded = truncateOne(makeSpan(() => {}, { links: [link] }));
    expect(decoded.attributes[TRUNCATED_ATTRIBUTE_KEY]).toEqual(['links[0].link.note']);
    assertSuffix(decoded.links[0].attributes['link.note'], 100_000);
  });

  it('truncates string arrays', () => {
    const [span] = makeSpans([10], { queries: ['q'.repeat(50_000), 'r'.repeat(50_000)] });
    const { attributes } = truncateOne(span);
    expect((attributes[TRUNCATED_ATTRIBUTE_KEY] as string[]).sort()).toEqual(['queries[0]', 'queries[1]']);
    for (const item of attributes['queries'] as string[]) assertSuffix(item, 50_000);
  });

  it('marks every truncated value', () => {
    const [span] = makeSpans([60_000], { 'http.url': 'u'.repeat(60_000), short: 'keep me' });
    const { attributes } = truncateOne(span);
    expect((attributes[TRUNCATED_ATTRIBUTE_KEY] as string[]).sort()).toEqual(['db.statement', 'http.url']);
    assertSuffix(attributes['db.statement'], 60_000);
    assertSuffix(attributes['http.url'], 60_000);
    expect(attributes['short']).toBe('keep me');
  });

  it('cuts oversized values to a common size', () => {
    const [span] = makeSpans([60_000], {
      'http.url': 'u'.repeat(40_000),
      stack: 's'.repeat(50_000),
      small: 'x'.repeat(5_000),
    });
    const { attributes } = truncateOne(span);
    expect((attributes[TRUNCATED_ATTRIBUTE_KEY] as string[]).sort()).toEqual(['db.statement', 'http.url', 'stack']);
    const keptSizes = [
      assertSuffix(attributes['db.statement'], 60_000),
      assertSuffix(attributes['http.url'], 40_000),
      assertSuffix(attributes['stack'], 50_000),
    ];
    expect(new Set(keptSizes).size).toBe(1);
    // The common size is as large as fits: roughly the payload limit shared by the three values
    expect(keptSizes[0]).toBeGreaterThan(Math.floor((MAX_SIZE - 5_000) / 3) - 500);
    expect(attributes['small']).toBe('x'.repeat(5_000));
  });

  it('cuts on a UTF-8 character boundary', () => {
    const [span] = makeSpans([0], { 'db.statement': '中'.repeat(40_000) });
    const value = truncateOne(span).attributes['db.statement'] as string;
    const keptSize = assertSuffix(value, 120_000);
    const kept = value.slice(0, value.indexOf('...[truncated:'));
    expect(new Set(kept)).toEqual(new Set(['中']));
    expect(Buffer.byteLength(kept, 'utf-8')).toBe(keptSize);
  });

  it('does not split a 4-byte emoji (surrogate pair) at the cut point', () => {
    // Offset by one ASCII byte so the cut lands inside an emoji for any kept size not ≡ 1 (mod 4)
    const [span] = makeSpans([0], { 'db.statement': 'a' + '😀'.repeat(30_000) });
    const value = truncateOne(span).attributes['db.statement'] as string;
    // Sizes are counted in UTF-8 bytes (Buffer.byteLength), not UTF-16 code units (String.length = 60,001)
    const keptSize = assertSuffix(value, 120_001);
    const kept = value.slice(0, value.indexOf('...[truncated:'));
    expect(kept.startsWith('a')).toBe(true);
    expect(new Set(kept.slice(1))).toEqual(new Set(['😀']));
    expect(kept).not.toContain('\ufffd');
    expect((keptSize - 1) % 4).toBe(0);
  });

  it('measures lone surrogates by their encoded size', () => {
    // A lone surrogate is 1 UTF-16 code unit but encodes to 3 bytes (U+FFFD)
    const [span] = makeSpans([0], { 'db.statement': '\ud800'.repeat(40_000) });
    const value = truncateOne(span).attributes['db.statement'] as string;
    assertSuffix(value, 120_000);
  });

  it('returns undefined and warns when many small attributes cannot fit', () => {
    const attributes: Attributes = {};
    for (let i = 0; i < 500; i++) attributes[`key.${i}`] = 'v'.repeat(200);
    const [span] = makeSpans([0], attributes);
    expect(truncate(span)).toBeUndefined();
    expect(warn.calledWithMatch(/Dropping 1 span\(s\)/)).toBe(true);
  });

  it('drops a span whose name alone exceeds the limit, without retrying pointless rounds', () => {
    const span = makeSpan(s => s.setAttribute('note', 'short'), { name: 'n'.repeat(70_000) });
    const encodeSpy = sinon.spy(encode);
    expect(truncateReadableSpan(span, encodeSpy, MAX_SIZE)).toBeUndefined();
    expect(warn.calledWithMatch(/Dropping 1 span\(s\)/)).toBe(true);
    // One encode to measure, one after the (no-op) round; not one per round
    expect(encodeSpy.callCount).toBe(2);
  });

  it('drops a span when only its resource attributes are too large', () => {
    const span = makeSpan(s => s.setAttribute('note', 'n'.repeat(1_000)), {
      resource: { 'service.name': 'svc', huge: 'r'.repeat(70_000) },
    });
    expect(truncate(span)).toBeUndefined();
    expect(warn.calledWithMatch(/Dropping 1 span\(s\)/)).toBe(true);
  });

  it('keeps non-string attribute types intact', () => {
    const [span] = makeSpans([100_000], {
      int: 42,
      float: 1.5,
      flag: false,
      ints: [1, 2, 3],
      bools: [true, false],
      mixed: ['a'.repeat(30_000), 'b'] as AttributeValue,
    });
    const { attributes } = truncateOne(span);
    expect(attributes['int']).toBe(42);
    expect(attributes['float']).toBe(1.5);
    expect(attributes['flag']).toBe(false);
    expect(attributes['ints']).toEqual([1, 2, 3]);
    expect(attributes['bools']).toEqual([true, false]);
    expect((attributes['mixed'] as string[])[1]).toBe('b');
  });

  it('never modifies the original span', () => {
    const queries = ['q'.repeat(30_000), 'short'];
    const span = makeSpan(s => {
      s.setAttribute('db.statement', 'y'.repeat(100_000));
      s.setAttribute('queries', queries);
      s.addEvent('exception', { 'exception.stacktrace': 's'.repeat(50_000) });
    });
    const decoded = truncateOne(span);
    expect((decoded.attributes[TRUNCATED_ATTRIBUTE_KEY] as string[]).sort()).toEqual([
      'db.statement',
      'events[0].exception.stacktrace',
      'queries[0]',
    ]);
    expect(span.attributes['db.statement']).toBe('y'.repeat(100_000));
    expect(span.attributes['queries']).toEqual(['q'.repeat(30_000), 'short']);
    expect(span.events[0].attributes!['exception.stacktrace']).toBe('s'.repeat(50_000));
    expect(span.attributes[TRUNCATED_ATTRIBUTE_KEY]).toBeUndefined();
  });

  it('blocks the event loop only briefly for a huge batch', () => {
    const spans = [...makeSpans(Array(200).fill(6_000)), ...makeSpans([1_000_000])];
    const start = process.hrtime.bigint();
    const payloads = allPayloads(spans);
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    expect(payloads.flatMap(([, data]) => decodeSpans(data!)).length).toBe(201);
    // Typically ~30-60ms; generous bound for slow CI hosts
    expect(elapsedMs).toBeLessThan(2_000);
  });
});

describe('UdpSpanPayload - utf8Truncate', () => {
  it('keeps whole characters only', () => {
    expect(utf8Truncate('abc', 10)).toBe('abc');
    expect(utf8Truncate('abc', 2)).toBe('ab');
    expect(utf8Truncate('中中', 4)).toBe('中');
    expect(utf8Truncate('😀😀', 7)).toBe('😀');
    expect(utf8Truncate('😀', 3)).toBe('');
    expect(utf8Truncate('é', 1)).toBe('');
  });
});

describe('UdpSpanPayload - DatagramQueue', () => {
  it('sends small datagrams back to back without waiting', async () => {
    const sent: string[] = [];
    const queue = new DatagramQueue((message, callback) => {
      sent.push(message.toString());
      setImmediate(callback);
    });
    const done = sinon.stub();
    queue.push(Buffer.from('a'), done);
    // The first datagram is handed to the socket synchronously
    expect(sent).toEqual(['a']);
    queue.push(Buffer.from('b'), done);
    queue.push(Buffer.from('c'), done);
    expect(queue.pending).toBe(3);
    const timeout = sinon.spy(global, 'setTimeout');
    await queue.whenIdle();
    expect(sent).toEqual(['a', 'b', 'c']);
    expect(done.callCount).toBe(3);
    expect(queue.pending).toBe(0);
    expect(timeout.called).toBe(false);
    timeout.restore();
  });

  it('paces a burst of large datagrams to about one per millisecond', async () => {
    let now = 0;
    const sentAt: number[] = [];
    const queue = new DatagramQueue(
      (_message, callback) => {
        sentAt.push(now);
        callback(null);
      },
      () => now
    );
    const clock = sinon.useFakeTimers();
    try {
      for (let i = 0; i < 4; i++) queue.push(Buffer.alloc(64 * 1024), () => {});
      // The 64 KB burst allowance covers the first one
      expect(sentAt).toEqual([0]);
      for (let ms = 1; ms <= 3; ms++) {
        now = ms;
        clock.tick(1);
      }
      expect(sentAt).toEqual([0, 1, 2, 3]);
      await queue.whenIdle();

      // Smaller datagrams totalling up to 64 KB still go out back to back once the bucket has refilled
      now = 10;
      sentAt.length = 0;
      for (let i = 0; i < 10; i++) queue.push(Buffer.alloc(6 * 1024), () => {});
      expect(sentAt).toEqual(Array(10).fill(10));
      await queue.whenIdle();
    } finally {
      clock.restore();
    }
  });

  it('reports a synchronous send error and continues with the next datagram', async () => {
    const queue = new DatagramQueue((message, callback) => {
      if (message.toString() === 'bad') throw new Error('closed');
      callback(null);
    });
    const results: (Error | null | undefined)[] = [];
    queue.push(Buffer.from('bad'), err => results.push(err));
    queue.push(Buffer.from('good'), err => results.push(err));
    await queue.whenIdle();
    expect(results.length).toBe(2);
    expect(results[0]).toBeInstanceOf(Error);
    expect(results[1]).toBeNull();
  });

  it('ignores a second callback for the same datagram', async () => {
    const queue = new DatagramQueue((_message, callback) => {
      callback(null);
      callback(null);
    });
    const done = sinon.stub();
    queue.push(Buffer.from('a'), done);
    queue.push(Buffer.from('b'), done);
    await queue.whenIdle();
    expect(done.callCount).toBe(2);
  });
});

describe('OTLPUdpSpanExporter - splitting', () => {
  let sendData: sinon.SinonStub;
  let exporter: OTLPUdpSpanExporter;

  beforeEach(() => {
    sendData = sinon.stub(UdpExporter.prototype, 'sendData').resolves();
    exporter = new OTLPUdpSpanExporter('127.0.0.1:2000', PREFIX);
  });
  afterEach(() => sinon.restore());

  function exportAndWait(spans: ReadableSpan[]): Promise<ExportResult> {
    return new Promise(resolve => exporter.export(spans, resolve));
  }

  it('sends an oversized batch in multiple datagrams', async () => {
    const result = await exportAndWait(makeSpans(Array(10).fill(6_000)));
    expect(result.code).toBe(ExportResultCode.SUCCESS);
    expect(sendData.callCount).toBeGreaterThan(1);
    expect(sendData.getCalls().reduce((sum, call) => sum + decodeSpans(call.args[0]).length, 0)).toBe(10);
    for (const call of sendData.getCalls()) {
      expect(call.args[1]).toBe(PREFIX);
      expect(datagramSize(call.args[0])).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
    }
  });

  it('reports the result only after every datagram has been sent', async () => {
    const resolvers: (() => void)[] = [];
    sendData.callsFake(() => new Promise<void>(resolve => resolvers.push(resolve)));
    const callback = sinon.stub();
    exporter.export(makeSpans(Array(10).fill(6_000)), callback);
    expect(resolvers.length).toBeGreaterThan(1);
    resolvers[0]();
    await new Promise(resolve => setImmediate(resolve));
    expect(callback.called).toBe(false);
    resolvers.slice(1).forEach(resolve => resolve());
    await new Promise(resolve => setImmediate(resolve));
    expect(callback.calledOnceWith({ code: ExportResultCode.SUCCESS })).toBe(true);
  });

  it('keeps sending after a failed datagram and reports failure', async () => {
    sendData.onFirstCall().rejects(new Error('boom'));
    const result = await exportAndWait(makeSpans(Array(10).fill(6_000)));
    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(sendData.callCount).toBeGreaterThan(1);
  });

  it('reports failure for a span that cannot fit and sends the others', async () => {
    const attributes: Attributes = {};
    for (let i = 0; i < 500; i++) attributes[`key.${i}`] = 'v'.repeat(200);
    const result = await exportAndWait([...makeSpans([10]), ...makeSpans([0], attributes)]);
    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(sendData.calledOnce).toBe(true);
  });

  it('reports failure when encoding throws', async () => {
    sinon.stub(ProtobufTraceSerializer, 'serializeRequest').throws(new Error('bad span'));
    const result = await exportAndWait(makeSpans([10]));
    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(sendData.called).toBe(false);
  });
});

// The listener runs in its own process, like the X-Ray daemon / Lambda UDP endpoint. It only stores datagrams
// while they arrive and hands them over when asked: writing each one to stdout as it arrived blocked the
// listener on the pipe (stdout pipes are synchronous on Linux), and on a busy CI runner its socket buffer then
// overflowed and the kernel dropped a datagram that the exporter had sent successfully.
const LISTENER_SCRIPT = `
  const socket = require('dgram').createSocket({ type: 'udp4', recvBufferSize: 4 * 1024 * 1024 });
  const messages = [];
  socket.on('message', message => messages.push(message));
  socket.bind(0, '127.0.0.1', () => {
    process.stdout.write('PORT ' + socket.address().port + ' ' + socket.getRecvBufferSize() + '\\n');
  });
  process.stdin.on('data', data => {
    for (const command of data.toString().split('\\n')) {
      if (command === 'COUNT') process.stdout.write('COUNT ' + messages.length + '\\n');
      if (command === 'DUMP') {
        for (const message of messages) process.stdout.write(message.toString('base64') + '\\n');
        process.stdout.write('END\\n');
      }
    }
  });
  process.stdin.on('end', () => socket.close());
`;

/** UDP datagrams the kernel dropped because a receive buffer was full (Linux only; undefined elsewhere). */
function udpRcvbufErrors(): number | undefined {
  try {
    const lines = readFileSync('/proc/net/snmp', 'utf-8')
      .split('\n')
      .filter(line => line.startsWith('Udp: '));
    const header = lines[0].split(/\s+/);
    return Number(lines[1].split(/\s+/)[header.indexOf('RcvbufErrors')]);
  } catch {
    return undefined;
  }
}

describe('UDP exporters - real socket', () => {
  let listener: ChildProcess;
  let port: number;
  let receiveBuffer: number;
  let lines: string[];
  let lineWaiters: (() => void)[];

  beforeEach(async () => {
    lines = [];
    lineWaiters = [];
    listener = spawn(process.execPath, ['-e', LISTENER_SCRIPT], { stdio: ['pipe', 'pipe', 'inherit'] });
    let pending = '';
    listener.stdout!.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf-8');
      const parts = pending.split('\n');
      pending = parts.pop()!;
      lines.push(...parts);
      lineWaiters.splice(0).forEach(wake => wake());
    });
    [port, receiveBuffer] = (await nextLine()).split(' ').slice(1).map(Number);
  });
  afterEach(() => {
    listener.stdin!.end();
    listener.kill();
    sinon.restore();
  });

  async function nextLine(): Promise<string> {
    while (lines.length === 0) await new Promise<void>(resolve => lineWaiters.push(resolve));
    return lines.shift()!;
  }

  /** Wait until no new datagram has arrived for 100 ms (or 5 s overall), then return everything received. */
  async function receivedDatagrams(): Promise<Buffer[]> {
    let last = -1;
    let stableSince = Date.now();
    for (const start = Date.now(); Date.now() - start < 5_000; ) {
      listener.stdin!.write('COUNT\n');
      const count = Number((await nextLine()).slice('COUNT '.length));
      if (count !== last) {
        last = count;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= 100) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    listener.stdin!.write('DUMP\n');
    const datagrams: Buffer[] = [];
    for (let line = await nextLine(); line !== 'END'; line = await nextLine())
      datagrams.push(Buffer.from(line, 'base64'));
    return datagrams;
  }

  function spansIn(datagrams: Buffer[]): DecodedSpan[] {
    return datagrams.flatMap(message => {
      const text = message.toString('utf-8');
      expect(text.startsWith(PROTOCOL_HEADER)).toBe(true);
      return decodeSpans(Buffer.from(text.slice(PROTOCOL_HEADER.length + 3), 'base64'));
    });
  }

  /** Count the datagrams the exporter's socket handed to the OS without error. */
  function countSends(socket: any): { sent: number } {
    const counter = { sent: 0 };
    const send = socket.send.bind(socket);
    const wrapped = new WeakSet<object>();
    socket.send = (...args: any[]) => {
      const callback = args[args.length - 1];
      // An unbound socket binds first and then re-invokes send() with the same callback: count it once
      if (!wrapped.has(callback)) {
        const counted = (err: Error | null, ...rest: unknown[]) => {
          if (!err) counter.sent++;
          callback(err, ...rest);
        };
        wrapped.add(counted);
        args[args.length - 1] = counted;
      }
      return send(...args);
    };
    return counter;
  }

  /** Assert every datagram that was sent arrived, explaining a receive-side kernel drop if one did not. */
  function expectAllArrived(datagrams: Buffer[], sent: number, rcvbufErrorsBefore: number | undefined): void {
    const after = udpRcvbufErrors();
    const dropped = rcvbufErrorsBefore === undefined || after === undefined ? 'unknown' : after - rcvbufErrorsBefore;
    const context = `kernel receive-buffer drops: ${dropped}, listener receive buffer: ${receiveBuffer} bytes`;
    expect(`${datagrams.length} of ${sent} datagrams received (${context})`).toBe(
      `${sent} of ${sent} datagrams received (${context})`
    );
  }

  it('full mode delivers every span of a 200 x 6KB batch', async () => {
    const exporter = new OTLPUdpSpanExporter(`127.0.0.1:${port}`, PREFIX);
    const sends = countSends((exporter as any)._udpExporter._socket);
    const rcvbufErrors = udpRcvbufErrors();
    const result = await new Promise<ExportResult>(resolve =>
      exporter.export([...makeSpans(Array(200).fill(6_000)), ...makeSpans([200_000])], resolve)
    );
    expect(result.code).toBe(ExportResultCode.SUCCESS);
    const datagrams = await receivedDatagrams();
    expectAllArrived(datagrams, sends.sent, rcvbufErrors);
    expect(spansIn(datagrams).length).toBe(201);
    for (const message of datagrams) expect(message.length).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
    await exporter.shutdown();
  });

  it('lite mode forceFlush resolves only after every datagram has been handed to the OS', async () => {
    process.env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED = 'false';
    try {
      const exporter = new UdpSpanExporter(`127.0.0.1:${port}`);
      const provider = new LiteTracerProvider({ 'service.name': 'test' });
      provider.addSpanProcessor(new BatchingSpanProcessor(exporter));
      const tracer = provider.getTracer('test');
      for (let i = 0; i < 200; i++) {
        const span = tracer.startSpan(`INSERT ${i}`, {}, ROOT_CONTEXT) as LiteSpan;
        span.setAttribute('db.statement', 'x'.repeat(6_000));
        span.end();
      }
      const udp = (exporter as any)._udpExporter as LiteUdpExporter;
      const sends = countSends((udp as any)._socket);
      const rcvbufErrors = udpRcvbufErrors();
      const flushed = provider.forceFlush();
      // Datagrams are still queued: dgram.send() is asynchronous and later datagrams are paced
      expect((udp as any)._queue.pending).toBeGreaterThan(1);
      expect(await flushed).toBe(true);
      expect((udp as any)._queue.pending).toBe(0);
      const datagrams = await receivedDatagrams();
      expectAllArrived(datagrams, sends.sent, rcvbufErrors);
      expect(spansIn(datagrams).length).toBe(200);
      exporter.shutdown();
    } finally {
      delete process.env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED;
    }
  });

  it('lite mode shutdown closes the socket only after queued sends complete', async () => {
    const udp = new LiteUdpExporter(`127.0.0.1:${port}`);
    const close = sinon.spy((udp as any)._socket, 'close');
    for (let i = 0; i < 5; i++) udp.sendOtlp(Buffer.from('payload'), 'T1S');
    udp.shutdown();
    expect(close.called).toBe(false);
    await udp.waitForSends();
    await new Promise(resolve => setImmediate(resolve));
    expect(close.calledOnce).toBe(true);
    expect((await receivedDatagrams()).length).toBe(5);
  });
});

describe('Lite UdpSpanExporter - splitting and truncation', () => {
  let sendOtlp: sinon.SinonStub;
  let exporter: UdpSpanExporter;
  let tracer: ReturnType<LiteTracerProvider['getTracer']>;

  beforeEach(() => {
    process.env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED = 'false';
    exporter = new UdpSpanExporter('127.0.0.1:2000');
    sendOtlp = sinon.stub();
    (exporter as any)._udpExporter = { sendOtlp, shutdown: sinon.stub() };
    tracer = new LiteTracerProvider({ 'service.name': 'test' }).getTracer('test');
  });
  afterEach(() => {
    delete process.env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED;
    sinon.restore();
  });

  function liteSpan(name: string, attributes: Attributes = {}): LiteSpan {
    const span = tracer.startSpan(name, {}, ROOT_CONTEXT) as LiteSpan;
    span.setAttributes(attributes);
    span.end();
    return span;
  }

  it('sends an oversized flush in multiple datagrams, truncating only the huge span', () => {
    const spans = Array.from({ length: 30 }, (_, i) => liteSpan(`INSERT ${i}`, { 'db.statement': 'x'.repeat(6_000) }));
    spans.push(liteSpan('huge', { 'db.statement': 'y'.repeat(200_000) }));

    expect(exporter.export(spans)).toBe(true);

    expect(sendOtlp.callCount).toBeGreaterThan(1);
    const exported = sendOtlp.getCalls().flatMap(call => decodeSpans(call.args[0]));
    expect(exported.length).toBe(31);
    for (const call of sendOtlp.getCalls())
      expect(datagramSize(call.args[0], call.args[1])).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
    expect(exported.filter(span => TRUNCATED_ATTRIBUTE_KEY in span.attributes).map(span => span.name)).toEqual([
      'huge',
    ]);
  });

  it('truncates a copy without touching the original span', () => {
    const span = tracer.startSpan('huge', {}, ROOT_CONTEXT) as LiteSpan;
    span.setAttributes({ 'db.statement': 'y'.repeat(100_000), queries: ['q'.repeat(30_000), 'short'] });
    span.addEvent('exception', { 'exception.stacktrace': 's'.repeat(50_000) });
    span.end();

    expect(exporter.export([span])).toBe(true);

    const data = sendOtlp.firstCall.args[0];
    expect(datagramSize(data)).toBeLessThanOrEqual(MAX_UDP_DATAGRAM_SIZE);
    const [exported] = decodeSpans(data);
    expect((exported.attributes[TRUNCATED_ATTRIBUTE_KEY] as string[]).sort()).toEqual([
      'db.statement',
      'events[0].exception.stacktrace',
      'queries[0]',
    ]);
    assertSuffix(exported.attributes['db.statement'], 100_000);
    expect((exported.attributes['queries'] as string[])[1]).toBe('short');
    assertSuffix(exported.events[0].attributes['exception.stacktrace'], 50_000);
    // The span itself is unchanged
    expect(span.attributes['db.statement']).toBe('y'.repeat(100_000));
    expect(span.attributes['queries']).toEqual(['q'.repeat(30_000), 'short']);
    expect(span.events[0].attributes['exception.stacktrace']).toBe('s'.repeat(50_000));
    expect(span.attributes[TRUNCATED_ATTRIBUTE_KEY]).toBeUndefined();
  });

  it('drops only a span that cannot fit and still sends the rest', () => {
    const attributes: Attributes = {};
    for (let i = 0; i < 500; i++) attributes[`key.${i}`] = 'v'.repeat(200);
    expect(exporter.export([liteSpan('ok'), liteSpan('unfittable', attributes)])).toBe(false);
    expect(sendOtlp.calledOnce).toBe(true);
    expect(decodeSpans(sendOtlp.firstCall.args[0]).map(span => span.name)).toEqual(['ok']);
  });

  it('keeps sending after a failed datagram', () => {
    sendOtlp.onFirstCall().throws(new Error('boom'));
    const spans = Array.from({ length: 30 }, (_, i) => liteSpan(`INSERT ${i}`, { 'db.statement': 'x'.repeat(6_000) }));
    expect(exporter.export(spans)).toBe(false);
    expect(sendOtlp.callCount).toBeGreaterThan(1);
    expect(
      sendOtlp
        .getCalls()
        .slice(1)
        .flatMap(call => decodeSpans(call.args[0])).length
    ).toBeGreaterThan(0);
  });

  it('cuts on emoji boundaries in lite mode too', () => {
    expect(exporter.export([liteSpan('emoji', { 'db.statement': 'a' + '😀'.repeat(30_000) })])).toBe(true);
    const value = decodeSpans(sendOtlp.firstCall.args[0])[0].attributes['db.statement'] as string;
    assertSuffix(value, 120_001);
    expect(value).not.toContain('\ufffd');
  });

  it('keeps non-string attribute types intact in lite mode', () => {
    const span = liteSpan('typed', {
      'db.statement': 'y'.repeat(100_000),
      int: 42,
      float: 1.5,
      flag: true,
      mixed: [1, 'a'.repeat(30_000), true] as AttributeValue,
    });
    expect(exporter.export([span])).toBe(true);
    const { attributes } = decodeSpans(sendOtlp.firstCall.args[0])[0];
    expect(attributes['int']).toBe(42);
    expect(attributes['float']).toBe(1.5);
    expect(attributes['flag']).toBe(true);
    expect((attributes['mixed'] as Decoded[])[0]).toBe(1);
    expect((attributes['mixed'] as Decoded[])[2]).toBe(true);
  });

  it('forceFlush waits for sends and times out if they never complete', async () => {
    const pending = new Promise<void>(() => {});
    const waiting = { export: sinon.stub().returns(true), waitForSends: () => pending, shutdown: sinon.stub() };
    const processor = new BatchingSpanProcessor(waiting as any);
    processor.onEnd(liteSpan('a'));
    expect(await processor.forceFlush(20)).toBe(false);
  });

  it('the payload module and lite truncation load no modules beyond @opentelemetry/api', () => {
    // The lite SDK already pulls in some of the full SDK through other imports; this checks that
    // udp-span-payload adds nothing on its own and that truncating in lite mode loads nothing new.
    const script = `
      process.env.OTEL_AWS_APPLICATION_SIGNALS_ENABLED = 'false';
      const loaded = () => Object.keys(require.cache).filter(f => /node_modules/.test(f) && !/@opentelemetry\\/api\\//.test(f));
      // Compiling a first file loads ts-node's own helpers; exclude them from the comparison
      require('./src/version');
      const baseline = new Set(loaded());
      require('./src/udp-span-payload');
      const payloadOnly = loaded().filter(f => !baseline.has(f));
      const { TracerProvider, UdpSpanExporter } = require('./src/opentelemetry-lite-sdk');
      const exporter = new UdpSpanExporter('127.0.0.1:2000');
      let sent = 0;
      exporter._udpExporter = { sendOtlp: () => sent++, shutdown: () => {} };
      const span = new TracerProvider({ 'service.name': 't' }).getTracer('t').startSpan('huge');
      span.setAttribute('db.statement', 'y'.repeat(200000));
      span.end();
      const before = new Set(loaded());
      if (!exporter.export([span]) || sent !== 1) throw new Error('export failed');
      console.log(JSON.stringify({ payloadOnly, addedByTruncation: loaded().filter(f => !before.has(f)) }));
    `;
    const output = execFileSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', script], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf-8',
    });
    expect(JSON.parse(output.trim().split('\n').pop()!)).toEqual({ payloadOnly: [], addedByTruncation: [] });
  });
});
