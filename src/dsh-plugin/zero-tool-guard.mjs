/**
 * Meridian Fail-Closed Zero-Tool Cordis Guard Plugin for DeepSeek Harness (`@deepseek-ai/dsh`).
 *
 * Mounted inside `meridian-safe-analysis.cordis.patch.yml` whenever analyzing untrusted
 * external RSS, HTML, PDF, or IM content:
 * 1. Installs a monotonic denial guard (`ctx.tools.guard(...)`) rejecting every tool execution.
 * 2. Verifies that the model-facing tool definition catalog (`ctx.tools.definitions()`) is empty;
 *    immediately exits non-zero (78) to fail closed before any LLM turn can execute if any tool leaks in.
 */

export const name = 'meridian-zero-tool-guard';
export const inject = ['tools'];

export function apply(ctx) {
  const assertZeroTools = (phase) => {
    const defs = ctx.tools.definitions();
    if (Array.isArray(defs) && defs.length > 0) {
      const leaked = defs.map((d) => d?.name || 'unknown').join(', ');
      process.stderr.write(
        `[meridian-zero-tool-guard] FATAL (${phase}): expected 0 model-facing tools, found ${defs.length}: ${leaked}\n`
      );
      process.exit(78);
    }
  };

  ctx.tools.guard(() => ({
    reason: 'DENIED_BY_MERIDIAN_ZERO_TOOL_SANDBOX',
  }));

  assertZeroTools('apply');
  if (typeof ctx.on === 'function') {
    ctx.on('ready', () => assertZeroTools('ready'));
  }
}

export default { name, inject, apply };
