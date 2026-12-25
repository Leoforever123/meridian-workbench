// Node tests. Metro resolves random.native.ts on both mobile platforms.
export const random = (size: number) => globalThis.crypto.getRandomValues(new Uint8Array(size));
