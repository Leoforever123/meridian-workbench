import type { MeridianBridgeApi, WorkbenchApi } from '../shared/ipc-contract.js';
import type { AiProvenance, BridgeStatusState } from '../shared/types.js';

declare global {
  interface Window {
    meridian: MeridianBridgeApi;
  }
}

export function getMeridianApi(): WorkbenchApi {
  return window.meridian as WorkbenchApi;
}

export function formatShortTimestamp(isoString: string | null | undefined): string {
  if (!isoString) {
    return '—';
  }
  const ms = Date.parse(isoString);
  if (!Number.isFinite(ms)) {
    return '—';
  }
  const now = Date.now();
  const diffMin = Math.floor((now - ms) / 60_000);
  if (diffMin >= 0 && diffMin < 1) {
    return '刚刚';
  }
  if (diffMin >= 1 && diffMin < 60) {
    return `${diffMin}m`;
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours >= 1 && diffHours < 24) {
    return `${diffHours}h`;
  }
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

export function formatClockSeconds(rawSeconds: number | null | undefined): string {
  if (rawSeconds === null || rawSeconds === undefined || !Number.isFinite(rawSeconds) || rawSeconds < 0) {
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

export function describeAiProvenance(
  provenance: AiProvenance,
  persistedModelId?: string | null
): { label: string; tone: 'verified' | 'info' | 'caution' } {
  if (provenance === 'dsh_live') {
    const modelSuffix =
      persistedModelId === 'deepseek-v4-pro'
        ? ' · V4-Pro'
        : persistedModelId === 'deepseek-flash'
          ? ' · V4.1-Flash'
          : '';
    return {
      label: `DSH Live${modelSuffix}`,
      tone: 'verified',
    };
  }
  if (provenance === 'local_extractive') {
    return {
      label: 'Local Extractive · 本地确定性抽取',
      tone: 'info',
    };
  }
  return {
    label: '尚未生成摘要',
    tone: 'caution',
  };
}

export function describeBridgeState(
  state: BridgeStatusState
): { label: string; tone: 'verified' | 'caution' | 'danger' | 'info' } {
  switch (state) {
    case 'active':
      return { label: 'Active · 正常监听', tone: 'verified' };
    case 'notifications_redacted':
      return { label: 'Redacted · 通知正文已折叠', tone: 'caution' };
    case 'auth_required':
      return { label: 'Auth Required · 待鉴权', tone: 'caution' };
    case 'monitoring_denied':
      return { label: 'Denied · D-Bus 权限受限', tone: 'danger' };
    case 'bus_unavailable':
      return { label: 'Unavailable · 会话总线不可用', tone: 'danger' };
    case 'disabled':
    default:
      return { label: 'Disabled · 未启用', tone: 'info' };
  }
}
