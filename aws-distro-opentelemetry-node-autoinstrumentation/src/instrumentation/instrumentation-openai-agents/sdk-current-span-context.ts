// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { Context } from '@opentelemetry/api';

// The SDK tracks its current span with AsyncLocalStorage.enterWith, which OTel context cannot follow.
// Streamed model calls start their span that way inside an async generator driven by a detached
// stream loop, so HTTP calls made while reading the stream would otherwise have no parent.
// This context resolves the OTel context of the SDK's current span on every lookup.
// see: https://github.com/openai/openai-agents-js/blob/v0.8.5/packages/agents-core/src/tracing/context.ts#L148-L160
export class SdkCurrentSpanContext implements Context {
  constructor(private readonly _base: Context, private readonly _resolve: () => Context | undefined) {}

  current(): Context {
    return this._resolve() ?? this._base;
  }

  getValue(key: symbol): unknown {
    return this.current().getValue(key);
  }

  // Layering a value keeps the context dynamic. The model wrapper adds the ModelRequest before the SDK
  // starts the streamed response span inside its generator, so a snapshot would pin the stream's HTTP
  // calls to the agent span. A span set on top (trace.setSpan) still takes over, as it is applied last.
  setValue(key: symbol, value: unknown): Context {
    return new SdkCurrentSpanContext(this._base.setValue(key, value), () => this._resolve()?.setValue(key, value));
  }

  deleteValue(key: symbol): Context {
    return new SdkCurrentSpanContext(this._base.deleteValue(key), () => this._resolve()?.deleteValue(key));
  }
}

// Returns what a dynamic context resolves to right now. The processor stores span contexts that the
// resolver hands back, so storing a dynamic one would make it resolve to itself: every lookup would
// layer another context on top and recurse until the process runs out of memory.
export function toStaticContext(ctx: Context): Context {
  while (ctx instanceof SdkCurrentSpanContext) {
    ctx = ctx.current();
  }
  return ctx;
}
