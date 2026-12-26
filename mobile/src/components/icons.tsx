import React from 'react';
import Material from '@expo/vector-icons/MaterialCommunityIcons';
import { Orbit as OrbitMark, Sparkles as SparkleMark } from 'lucide-react-native';
import type { Item } from '../model';

type IconProps = { color: string; size: number };
export type IconType = React.ComponentType<IconProps>;
export type Glyph = React.ComponentProps<typeof Material>['name'];
export function GlyphIcon({ name, ...props }: IconProps & { name: Glyph }) {
  return <Material name={name} {...props} accessible={false} />;
}
export function symbol(name: Glyph): IconType {
  return function Icon(props) {
    return <GlyphIcon name={name} {...props} />;
  };
}
export const Orbit = (p: IconProps) => <OrbitMark {...p} accessible={false} />;
export const Sparkles = (p: IconProps) => <SparkleMark {...p} accessible={false} />;
export const ArrowLeft = symbol('arrow-left');
export const Star = symbol('star');
export const StarOutline = symbol('star-outline');
export const MoreHorizontal = symbol('dots-horizontal');
export const Plus = symbol('plus');
export const Play = symbol('play');
export const Pause = symbol('pause');
export const X = symbol('close');
export const AudioLines = symbol('waveform');
export const RefreshCw = symbol('refresh');
export const ChevronLeft = symbol('chevron-left');
export const ChevronDown = symbol('chevron-down');
export const ChevronRight = symbol('chevron-right');
export const ArrowUpRight = symbol('open-in-new');
export const Check = symbol('check');
export const Clock = symbol('clock-outline');
export const Laptop = symbol('laptop');
export const Ask = symbol('message-text-outline');
export const Translate = symbol('translate');
export const SettingsIcon = symbol('cog-outline');
export const Rss = symbol('rss');
export const Filter = symbol('filter-variant');
export const Compare = symbol('scale-balance');
export const PdfIcon = symbol('file-pdf-box');
export const FontIcon = symbol('format-size');
export const Book = symbol('book-open-page-variant-outline');
export const Rewind = symbol('rewind-15');
export const Forward = symbol('fast-forward-30');
export const Timer = symbol('timer-outline');
export const Globe = symbol('web');
export const Phone = symbol('cellphone');
export function mediumIcon(item: Item): [Glyph, number] {
  if (item.medium === 'video') return ['play', 0];
  if (item.medium === 'audio') return ['headphones', 1];
  if (item.medium === 'paper') return ['school', 2];
  if (item.medium === 'document') return ['file-pdf-box', 2];
  if (item.platform === 'github' || item.url?.startsWith('https://github.com/'))
    return ['code-tags', 3];
  return ['newspaper-variant-outline', -1];
}
