export const POST_ELECTRON40_BUILTIN_EXPORTS: Record<string, Set<string>>;

export interface VerifyProductionBundlesResult {
  missing: string[];
  specs: {
    esm: string[];
    cjs: string[];
    esmDetails: Array<{
      callerRel: string;
      spec: string;
      importType: string | null;
      importedNames: string[];
      isBuiltin?: boolean;
    }>;
  };
}

export interface VerifyProductionBundlesOptions {
  esmResolve?: ((spec: string) => string) | null;
  platform?: string;
  arch?: string;
}

export function verifyProductionBundles(
  targetRoot: string,
  options?: VerifyProductionBundlesOptions
): Promise<VerifyProductionBundlesResult>;
