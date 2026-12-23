// Trusted extensions still need an explicit permission for each dispatched tool.
export const name = 'meridian-allowed-tools';
export const inject = ['tools'];

export function apply(ctx, config) {
  const allowed = new Set(config.allowedTools);
  ctx.tools.guard((execution) =>
    allowed.has(execution.name) ? undefined : { reason: 'DENIED_BY_MERIDIAN_PLUGIN_POLICY' }
  );
}

export default { name, inject, apply };
