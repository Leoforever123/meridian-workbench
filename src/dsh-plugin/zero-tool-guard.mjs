/** Fail closed if DeepSeek Harness ever exposes a model-facing tool. */
export const name = 'meridian-zero-tool-guard';
export const inject = ['tools'];

function fatal(phase, message) {
  process.stderr.write(`[meridian-zero-tool-guard] FATAL (${phase}): ${message}\n`);
  process.exit(78);
}

export function apply(ctx) {
  const tools = ctx?.tools;
  const definitions = typeof tools?.definitions === 'function' && tools.definitions.bind(tools);
  const getAll = typeof tools?.getAll === 'function' && tools.getAll.bind(tools);
  if ((!definitions && !getAll) || typeof tools?.guard !== 'function') {
    return fatal('apply', 'invalid ToolsService shape injected');
  }

  const checkList = (phase, method, lookup) => {
    let list;
    try {
      list = lookup();
    } catch (err) {
      // dsh 0.3 may apply this plugin before tool-registry-native calls setRoot().
      // Only our initial probe can defer. Public calls and all events stay strict.
      if (
        phase === 'apply' &&
        method === 'getAll' &&
        !definitions &&
        err?.name === 'ToolRegistryUnavailableError'
      ) {
        return;
      }
      return fatal(phase, `${method}() failed to inspect the tool registry`);
    }
    if (!Array.isArray(list)) {
      return fatal(phase, `${method}() returned non-array (${typeof list})`);
    }
    if (list.length > 0) {
      fatal(phase, `expected 0 model-facing tools, found ${list.length} in ${method}()`);
    }
  };

  const assertZeroTools = (phase, scope, toolSet) => {
    if (definitions) {
      checkList(phase, 'definitions', () => definitions(scope, toolSet));
    }
    if (getAll) {
      checkList(phase, 'getAll', () => getAll(scope));
    }
    return [];
  };

  tools.guard(() => ({ reason: 'DENIED_BY_MERIDIAN_ZERO_TOOL_SANDBOX' }));

  for (const method of ['register', 'include', 'execute']) {
    if (typeof tools[method] === 'function') {
      tools[method] = () => fatal(method, `blocked tools.${method}()`);
    }
  }

  if (definitions) {
    tools.definitions = (scope, toolSet) => assertZeroTools('definitions', scope, toolSet);
  }
  if (getAll) {
    tools.getAll = (scope) => assertZeroTools('getAll', scope);
  }
  if (typeof tools.get === 'function') {
    const rawGet = tools.get.bind(tools);
    tools.get = (...args) => {
      const [, scope, toolSet] = args;
      assertZeroTools('get', scope, toolSet);
      let tool;
      try {
        tool = rawGet(...args);
      } catch {
        return fatal('get', 'tool lookup failed');
      }
      if (tool !== undefined) fatal('get', 'unexpected result from tool lookup');
    };
  }

  if (typeof tools.schemas === 'function') {
    const schemas = tools.schemas.bind(tools);
    tools.schemas = (scope, toolSet) => {
      assertZeroTools('schemas', scope, toolSet);
      checkList('schemas', 'schemas', () => schemas(scope, toolSet));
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
