// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Reaching the ESM instance of @opentelemetry/sdk-node. sdk-node >= 0.300 ships separate CommonJS
// and ESM builds, which Node loads as separate module instances with separate NodeSDK classes; the
// CommonJS register can only swap the CommonJS export. The ESM class is patched synchronously with
// require(esm) (Node >= 20.19 / 22.12; sdk-node >= 0.300 itself requires Node >= 22.15), and only
// when something will use it, so CommonJS apps never load the ESM SDK graph:
//   - register.mjs (`--import @aws/cloudwatch-plugin-otel/register`) calls attachEsm() itself;
//   - the CommonJS register calls it when esmTriggered() (see there).
//
// LOAD SAFETY: loaded by the register entries inside their guards; no Node built-in at load.
import { isStartPatched, patchStart, StartHooks, unsupportedLayoutMessage } from './attach';
import { path, requireFrom } from './builtins';
import { describeError, warn } from './report';
import { isLocalBootstrap, mainScript, preloadValues, walkManifests } from './resolve';

interface EsmTarget {
  // Absolute path of sdk-node's ESM entry.
  entry: string;
  sdkNodeVersion: string;
  hooks: StartHooks;
}

let pending: EsmTarget | undefined;

// Set by the CommonJS register once it has patched the CommonJS instance of a sdk-node that has a
// separate ESM build; attachEsm() then patches that build.
export function setEsmTarget(target: EsmTarget | undefined): void {
  pending = target;
}

// Patches the ESM NodeSDK class at most once per process. Never throws.
export function attachEsm(): void {
  const target = pending;
  pending = undefined;
  if (target === undefined) {
    return;
  }
  let namespace: Record<string, unknown> | undefined;
  try {
    namespace = requireFrom(target.entry)(target.entry);
  } catch (e) {
    const noRequireEsm =
      (e as NodeJS.ErrnoException | undefined)?.code === 'ERR_REQUIRE_ESM' ||
      !(process as any).features?.require_module;
    const disabled = 'span metrics are DISABLED for an SDK started from ESM.';
    warn(
      !noRequireEsm
        ? `[span-metrics] could not load the ESM build of @opentelemetry/sdk-node ${target.sdkNodeVersion} ` +
            `(${describeError(e)}); ${disabled} Traces continue.`
        : nodeSupportsRequireEsm()
        ? '[span-metrics] require(esm) is disabled (--no-experimental-require-module), so the ESM build of ' +
          `@opentelemetry/sdk-node ${target.sdkNodeVersion} cannot be loaded from CommonJS; ${disabled}`
        : `[span-metrics] Node.js ${process.version} cannot load the ESM build of @opentelemetry/sdk-node ` +
          `${target.sdkNodeVersion} from CommonJS; ${disabled} Use Node.js >= 22.15 (required by sdk-node >= 0.300).`
    );
    return;
  }
  try {
    const NodeSDK = namespace?.NodeSDK;
    if (!patchStart(NodeSDK, target.hooks) && !isStartPatched(NodeSDK)) {
      // No NodeSDK class with a start() to patch: a changed layout of the ESM build.
      warn(unsupportedLayoutMessage(target.sdkNodeVersion));
    }
  } catch (e) {
    target.hooks.onError(e);
  }
}

const AUTO_INSTRUMENTATIONS = '@opentelemetry/auto-instrumentations-node';

// Whether this Node.js version enables require(esm) by default (20.19+, 22.12+, 23+).
export function nodeSupportsRequireEsm(version: string = process.versions.node): boolean {
  const [major, minor] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 12) || (major === 20 && minor >= 19);
}

// Whether the main entry runs as an ES module: .mjs/.mts, or .js/.ts/extensionless under a
// package.json with "type": "module". Symlinks are followed first, as Node's loader does. On AWS
// Lambda the handler module decides, not the runtime's bootstrap (see mainScript()).
function mainIsEsm(main: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = mainScript(main, env);
  if (file === undefined) {
    return false;
  }
  const ext = path().extname(file);
  if (ext === '.mjs' || ext === '.mts') {
    return true;
  }
  if (ext !== '.js' && ext !== '.ts' && ext !== '') {
    return false;
  }
  // The nearest package.json decides, whatever it contains.
  return walkManifests(file, manifest => ({ type: manifest.type }))?.type === 'module';
}

export interface ProcessView {
  execArgv: string[];
  nodeOptions: string | undefined;
  main: string | undefined;
  env?: NodeJS.ProcessEnv;
}

// Whether a --require'd register should patch the ESM build, because an ESM NodeSDK may start:
// auto-instrumentations-node, or a local bootstrap file, is loaded with --import (argv or
// NODE_OPTIONS), or the main entry is an ES module. An unrelated package --import (a TypeScript
// loader, dotenv, another tool) in a CommonJS app does not count.
export function esmTriggered(
  view: ProcessView = { execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS, main: process.argv[1] }
): boolean {
  try {
    // auto-instrumentations-node has no --loader entry, so --loader values are not considered.
    const values = preloadValues(['--import'], view);
    if (values.some(value => value.includes(AUTO_INSTRUMENTATIONS) || isLocalBootstrap(value))) {
      return true;
    }
    return mainIsEsm(view.main, view.env);
  } catch {
    return false;
  }
}
