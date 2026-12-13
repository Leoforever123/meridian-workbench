/**
 * Meridian Fail-Closed Zero-Tool Cordis Guard Plugin for DeepSeek Harness (`@deepseek-ai/dsh`).
 *
 * Enforces an empty model-facing tool registry throughout the entire process lifetime:
 * 1. Rejects malformed (non-Array) or non-empty `ctx.tools.definitions()` results immediately.
 * 2. Subscribes to `tools/change`, `ready`, and `session/event` (`turn/start`, `step/start`) so any
 *    late or scoped tool registration triggers immediate fail-closed termination (exit 78).
 * 3. Wraps `definitions()`, `schemas()`, `resolve()`, and `register()` on `ctx.tools` and installs
 *    a monotonic execution denial guard (`ctx.tools.guard(...)`) as defense-in-depth.
 */

export const name = 'meridian-zero-tool-guard';
export const inject = ['tools'];

export function apply(ctx) {
  const tools = ctx?.tools;
  if (!tools || typeof tools.definitions !== 'function' || typeof tools.guard !== 'function') {
    process.stderr.write(
      '[meridian-zero-tool-guard] FATAL: invalid ToolsService shape injected\n'
    );
    process.exit(78);
    return;
  }

  const rawDefinitions = tools.definitions.bind(tools);

  const assertZeroTools = (phase, scope, toolSet) => {
    const defs = rawDefinitions(scope, toolSet);
    if (!Array.isArray(defs)) {
      process.stderr.write(
        `[meridian-zero-tool-guard] FATAL (${phase}): definitions() returned non-array (${typeof defs})\n`
      );
      process.exit(78);
      return [];
    }
    if (defs.length > 0) {
      const leaked = defs.map((d) => d?.name || 'unknown').join(', ');
      process.stderr.write(
        `[meridian-zero-tool-guard] FATAL (${phase}): expected 0 model-facing tools, found ${defs.length}: ${leaked}\n`
      );
      process.exit(78);
      return [];
    }
    return defs;
  };

  tools.guard(() => ({
    reason: 'DENIED_BY_MERIDIAN_ZERO_TOOL_SANDBOX',
  }));

  // Block any late tool registration attempt immediately at the registry entrypoint
  if (typeof tools.register === 'function') {
    tools.register = (definition) => {
      const toolName = definition?.name || 'unknown';
      process.stderr.write(
        `[meridian-zero-tool-guard] FATAL (register): blocked late tool registration "${toolName}"\n`
      );
      process.exit(78);
      return () => {};
    };
  }

  // Enforce emptiness on every model-facing projection and step resolution
  tools.definitions = (scope, toolSet) => assertZeroTools('definitions', scope, toolSet);

  if (typeof tools.schemas === 'function') {
    const rawSchemas = tools.schemas.bind(tools);
    tools.schemas = (scope, toolSet) => {
      assertZeroTools('schemas', scope, toolSet);
      const out = rawSchemas(scope, toolSet);
      if (!Array.isArray(out) || out.length > 0) {
        process.exit(78);
      }
      return [];
    };
  }

  if (typeof tools.resolve === 'function') {
    const rawResolve = tools.resolve.bind(tools);
    tools.resolve = async (context) => {
      assertZeroTools('resolve', context?.agent);
      return rawResolve(context);
    };
  }

  assertZeroTools('apply');

  if (typeof ctx.on === 'function') {
    ctx.on('tools/change', () => assertZeroTools('tools/change'));
    ctx.on('ready', () => assertZeroTools('ready'));
    ctx.on('session/event', (_session, event) => {
      if (event?.type === 'turn/start' || event?.type === 'step/start') {
        assertZeroTools(event.type);
      }
    });
  }
}

export default { name, inject, apply };
