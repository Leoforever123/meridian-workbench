# Meridian Workbench — Design System Contract (`.interface-design/system.md`)

## Direction & Feel
- **Persona & Context**: Morning desktop research & synthesis instrument for an Arch / CachyOS Linux systems researcher (OSDI/NSDI papers, WSJ podcasts, Bilibili/YouTube tech feeds, newsletters, and zero-ban local IM triage).
- **Aesthetic**: Swiss technical monograph meets Linear workbench precision — calm obsidian carbon (`#0c0d10`) by default with an archival cotton-paper light theme (`#f5f3ed`), whisper-quiet borders, serif long-form authority paired with geometric UI sans and `CaskaydiaCove Nerd Font Mono` tabular numerals.
- **Signature**: Algorithm Sovereignty Instrument (`Depth · Recency · Serendipity` tabular weight controls + transparent `dsh` rationale pill) & Dual-Mode Split Stage (`Editorial Reader` ⇄ `Cookie-Persistent Chromium WebContentsView`).

## Depth & Spacing Strategy
- **Depth Strategy**: **Surface-elevation + whisper hairline borders** (1px low-opacity `rgba` rings; zero fuzzy drop shadows in dark mode; 3-layer micro-ring shadow only on floating Command Palette).
- **Spacing Base Unit**: `4px` (`4, 8, 12, 16, 20, 24, 32, 48px`).
- **Concentric Radius Scale**:
  - `--radius-xs`: `4px` (inline code, keycaps, venue tags)
  - `--radius-sm`: `6px` (buttons, inputs, filter pills)
  - `--radius-md`: `10px` (stream cards, AI digest callouts)
  - `--radius-lg`: `14px` (command palette, modals; `14px = 6px inner + 8px padding`)

## Semantic Tokens
- **Obsidian Dark (Default)**:
  - `--bg-canvas`: `#0c0d10` (Rail & root background share one hue)
  - `--bg-surface-1`: `#121419` (Stream cards active, stage header, copilot cards)
  - `--bg-surface-2`: `#181b22` (Popovers, command palette, hover elevation)
  - `--bg-inset`: `#08090c` (Search inputs, prompt composer, code blocks)
  - `--border-subtle`: `rgba(255, 255, 255, 0.065)`
  - `--border-strong`: `rgba(255, 255, 255, 0.13)`
  - `--ink-primary`: `#eceef3`
  - `--ink-secondary`: `#a2a8b6`
  - `--ink-tertiary`: `#6e7482`
  - `--ink-muted`: `#4b505c`
  - `--accent-signal`: `#e07a47` (Editorial vermilion-amber — sole primary accent)
  - `--accent-signal-soft`: `rgba(224, 122, 71, 0.14)`
  - `--semantic-verified`: `#52b788` (Zero-ban D-Bus & active DSH status)
  - `--semantic-caution`: `#e2b340` (Medium-risk optional sidecar warning)
  - `--semantic-danger`: `#e05d6f`
- **Archival Paper Light (`[data-theme="paper"]`)**:
  - `--bg-canvas`: `#f5f3ed`
  - `--bg-surface-1`: `#fcfbf8`
  - `--bg-surface-2`: `#ffffff`
  - `--bg-inset`: `#ebe8df`
  - `--border-subtle`: `rgba(23, 24, 28, 0.08)`
  - `--border-strong`: `rgba(23, 24, 28, 0.16)`
  - `--ink-primary`: `#17181c`
  - `--ink-secondary`: `#454954`
  - `--ink-tertiary`: `#707582`
  - `--ink-muted`: `#989da8`
  - `--accent-signal`: `#c85a28`
  - `--accent-signal-soft`: `rgba(200, 90, 40, 0.11)`

## Hierarchy & Proportions
- **4-Zone Workbench Grid**: `216px` Left Rail · `348px` Stream Column · `minmax(500px, 1fr)` Primary Stage · `368px` Collapsible DSH Copilot.
- **Type Scale (`1.25` ratio)**: `11px` kicker · `13px` dense UI · `14px` base · `16px/1.65` long-form prose · `18px` h3 · `22px` h2 · `28px` article/paper hero.
- **Tabular Numerals**: Mandatory `font-variant-numeric: tabular-nums` on unread counters, timestamps, audio scrub clocks, citation counts, and algorithm weights.

## Core Component Measurements & Motion
- `Button`: `32px` standard / `28px` compact · `0 12px` pad · `6px` radius · `13px/500` · `:active { transform: scale(0.97) }` over `140ms cubic-bezier(0.23, 1, 0.32, 1)`.
- `StreamCard`: `12px 14px` pad · `1px` bottom hairline · `2px` `--accent-signal` left bar when selected · 0ms instant keyboard selection.
- `Overlay / CommandPalette`: `opacity: 0; transform: scale(0.96)` → `opacity: 1; transform: scale(1)` over `160ms cubic-bezier(0.23, 1, 0.32, 1)`; hides `WebContentsView` while mounted.
