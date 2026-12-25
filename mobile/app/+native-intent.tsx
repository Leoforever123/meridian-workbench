export function redirectSystemPath({ path }: { path: string }) {
  return /^meridian:\/\/(?:expo-sharing|share|pair)(?:[/?]|$)/.test(path) ? '/' : path;
}
