# Meridian Workbench — Design System Contract (`.interface-design/system.md`)

## Direction & Feel
- **Persona & Context**: Morning desktop research & synthesis workstation for an Arch / CachyOS Linux systems researcher (OSDI/NSDI papers, WSJ podcasts, Bilibili/YouTube tech feeds, newsletters, and OS-level passive D-Bus IM triage).
- **Aesthetic**: Swiss technical monograph meets Linear workbench precision — obsidian carbon (`#0c0d10`) default dark theme and archival cotton-paper (`#f5f3ed`) daytime reading theme, bundled variable display serif + geometric UI sans + local `CaskaydiaCove Nerd Font Mono` tabular numerals.
- **Signature**: Algorithm Sovereignty Instrument (explicit `Topic-Guided` vs `Zero-Topic Serendipity` mode + simplex-normalized `Depth · Recency · Novelty` tabular sliders) & Dual-Mode Split Stage (`Editorial Reader` ⇄ isolated `WebContentsView` partitions `persist:meridian-media` / `meridian-pdf-ephemeral`) with explicit provenance pills (`DSH Live`, `Local Extractive`, `PDF Full-Text Grounded`, `Abstract-Only Preview`).

## Depth, Spacing & Responsive Grid
- **Depth Strategy**: Surface-elevation + whisper `1px` `rgba` hairlines (no fuzzy drop shadows in dark mode; 3-layer micro-ring shadow only on floating Command Palette / modals).
- **Spacing Base Unit**: `4px` (`4, 8, 12, 16, 20, 24, 32, 48px`).
- **Concentric Radius Scale**: `--radius-xs: 4px` · `--radius-sm: 6px` · `--radius-md: 10px` · `--radius-lg: 14px` (`outer = inner + padding`).
- **4-Zone Workbench Proportions**: `204px` Left Rail · `324px` Stream Column · `minmax(480px, 1fr)` Primary Stage · `340px` Collapsible DSH Copilot (`1348px` 4-pane fit on `1440px` screens; Copilot becomes slide-over drawer `< 1360px`; Left Rail collapses to `56px` icons `< 1040px`).

## Bundled Typography & Scale (`1.25` Ratio)
- `--font-sans`: `'Plus Jakarta Sans Variable', 'Noto Sans CJK SC', system-ui, sans-serif` (bundled via `@fontsource-variable/plus-jakarta-sans`).
- `--font-serif`: `'Newsreader Variable', 'Noto Serif CJK SC', Georgia, serif` (bundled via `@fontsource-variable/newsreader`).
- `--font-mono`: `'CaskaydiaCove Nerd Font Mono', 'JetBrainsMono Nerd Font Mono', ui-monospace, monospace` (`font-variant-numeric: tabular-nums`).
- Scale: `11px` kicker · `13px` dense UI · `14px` base · `16px/1.65` prose · `18px` h3 · `22px` h2 · `28px` hero title.

## Semantic Tokens (WCAG 2.1 AA Verified `>= 4.5:1` for Readable Text)
- **Obsidian Dark (`:root`, `[data-theme="dark"]`)**:
  - `--bg-canvas`: `#0c0d10`
  - `--bg-surface-1`: `#121419`
  - `--bg-surface-2`: `#181b22`
  - `--bg-inset`: `#08090c`
  - `--border-subtle`: `rgba(255, 255, 255, 0.07)`
  - `--border-strong`: `rgba(255, 255, 255, 0.14)`
  - `--ink-primary`: `#f0f2f7` (`16.8:1` on canvas)
  - `--ink-secondary`: `#b8becb` (`9.9:1` on canvas)
  - `--ink-tertiary`: `#8e96a6` (`6.1:1` on canvas / `5.6:1` on surface-1 — used for timestamps, metadata, `Ctrl+K` keycaps)
  - `--ink-muted`: `#5b6270` (disabled controls & decorative dividers ONLY)
  - `--accent-signal`: `#e07a47`
  - `--accent-signal-soft`: `rgba(224, 122, 71, 0.14)`
  - `--semantic-verified`: `#52b788`
  - `--semantic-caution`: `#eab308`
  - `--semantic-danger`: `#f87171`
  - `--semantic-info`: `#60a5fa`
- **Archival Paper Light (`[data-theme="paper"]`)**:
  - `--bg-canvas`: `#f5f3ed`
  - `--bg-surface-1`: `#fcfbf8`
  - `--bg-surface-2`: `#ffffff`
  - `--bg-inset`: `#ebe8df`
  - `--border-subtle`: `rgba(23, 24, 28, 0.085)`
  - `--border-strong`: `rgba(23, 24, 28, 0.17)`
  - `--ink-primary`: `#15161a` (`16.1:1` on canvas)
  - `--ink-secondary`: `#3b3f4a` (`9.4:1` on canvas)
  - `--ink-tertiary`: `#505664` (`6.6:1` on canvas / `7.1:1` on surface-1 / `6.0:1` on inset)
  - `--ink-muted`: `#8a909e` (disabled controls & decorative dividers ONLY)
  - `--accent-signal`: `#c85a28`
  - `--accent-signal-soft`: `rgba(200, 90, 40, 0.11)`
  - `--semantic-verified`: `#166534`
  - `--semantic-caution`: `#854d0e`
  - `--semantic-danger`: `#991b1b`
  - `--semantic-info`: `#1d4ed8`

## Core Component Measurements, Focus & Motion
- `Button`: `32px` standard / `28px` compact · `0 12px` pad · `6px` radius · `13px/500` · `:focus-visible` `2px solid var(--accent-signal)` · `:active { transform: scale(0.97) }` over `140ms cubic-bezier(0.23, 1, 0.32, 1)`.
- `StreamCard`: `12px 14px` pad · `1px` bottom `--border-subtle` · selected state uses `--bg-surface-1` + `2px` `--accent-signal` left bar · `0ms` instant keyboard selection (`j`/`k`, `1`–`7`, suppressed during CJK IME composition, editable inputs, modals, and `WebContentsView` focus).
- `Overlay / CommandPalette (`Ctrl+K`)`: `opacity: 0; transform: scale(0.96)` → `opacity: 1; transform: scale(1)` over `160ms cubic-bezier(0.23, 1, 0.32, 1)`; increments `occlusionCount` to hide native `WebContentsView` while open.
