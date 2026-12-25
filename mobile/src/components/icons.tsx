import { SymbolView, type SFSymbol, type AndroidSymbol } from 'expo-symbols';
function symbol(ios: SFSymbol, android: AndroidSymbol) {
  return function Icon({ color, size }: { color: string; size: number }) {
    return (
      <SymbolView
        name={{ ios, android }}
        size={size}
        tintColor={color}
        style={{ width: size, height: size }}
      />
    );
  };
}
export type IconType = ReturnType<typeof symbol>;
export const ArrowLeft = symbol('chevron.left', 'arrow_back');
export const Star = symbol('star', 'star');
export const MoreHorizontal = symbol('ellipsis', 'more_horiz');
export const Newspaper = symbol('doc.text.image', 'article');
export const LibraryBig = symbol('books.vertical', 'library_books');
export const Compass = symbol('safari', 'explore');
export const Orbit = symbol('circle.hexagongrid', 'hub');
export const Plus = symbol('plus', 'add');
export const Play = symbol('play.fill', 'play_arrow');
export const Pause = symbol('pause.fill', 'pause');
export const X = symbol('xmark', 'close');
export const AudioLines = symbol('waveform', 'graphic_eq');
export const RefreshCw = symbol('arrow.clockwise', 'refresh');
export const SlidersHorizontal = symbol('slider.horizontal.3', 'tune');
export const Search = symbol('magnifyingglass', 'search');
export const ChevronDown = symbol('chevron.down', 'expand_more');
export const ChevronRight = symbol('chevron.right', 'chevron_right');
export const ArrowUpRight = symbol('arrow.up.right', 'north_east');
export const Check = symbol('checkmark', 'check');
