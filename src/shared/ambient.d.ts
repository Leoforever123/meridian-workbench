declare module 'turndown-plugin-gfm' {
  import type TurndownService from 'turndown';
  export const gfm: TurndownService.Plugin;
  export const tables: TurndownService.Plugin;
  export const strikethrough: TurndownService.Plugin;
  export const taskListItems: TurndownService.Plugin;
}

declare module '*/zero-tool-guard.mjs' {
  export const name: string;
  export const inject: string[];
  type ToolMethod = (...args: unknown[]) => unknown;
  export function apply(ctx: {
    tools: {
      guard: (fn: (input: unknown) => { reason: string }) => () => void;
      schemas?: ToolMethod;
      resolve?: ToolMethod;
      get?: (name: string, scope?: unknown, toolSet?: unknown) => unknown;
      register?: ToolMethod;
      include?: ToolMethod;
      execute?: ToolMethod;
    } & ({ definitions: ToolMethod } | { getAll: ToolMethod });
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  }): void;
}
