import { getRandomValues } from 'expo-crypto';
export const random = (size: number) => getRandomValues(new Uint8Array(size));
