import type { MeridianBridgeApi, WorkbenchApi } from '../shared/ipc-contract.js';

declare global {
  interface Window {
    meridian: MeridianBridgeApi;
  }
}

export function getMeridianApi(): WorkbenchApi {
  return window.meridian as WorkbenchApi;
}

export function formatClockSeconds(rawSeconds: number | null | undefined): string {
  if (
    rawSeconds === null ||
    rawSeconds === undefined ||
    !Number.isFinite(rawSeconds) ||
    rawSeconds < 0
  ) {
    return '00:00';
  }
  const total = Math.floor(rawSeconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
