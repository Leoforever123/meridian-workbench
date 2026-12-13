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
  export function apply(ctx: {
    tools: {
      guard: (fn: (toolName: string) => string | undefined) => () => void;
      definitions: () => unknown;
      register?: (...args: unknown[]) => unknown;
    };
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  }): void;
}
