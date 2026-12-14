# Meridian Workbench — Frontend & Interaction Design Specification (v1.1)

## 1. Intent & Domain Grounding

- **Who is this human?** A computer systems researcher and engineer on Arch / CachyOS Linux (Wayland / Hyprland) starting their morning. Instead of losing an hour to algorithmic short-video feeds or juggling separate tabs for Bilibili, YouTube, WSJ Podcasts, Substack newsletters, **USENIX OSDI / NSDI** proceedings PDFs, and IM apps, they open **Meridian**: one calm, sovereign desktop workstation.
- **What must they accomplish?**
  1. **Triage** morning updates across subscribed videos, podcasts, newsletters, top systems/AI papers, and passive Linux IM notifications in seconds.
  2. **Immerse** in cookie-persistent native video playback, VTT/Whisper-timed or show-note-guided podcast views, purified Markdown typography, or page-grounded original PDFs.
  3. **Synthesize & Steer** via step-streamed **DeepSeek Harness (`dsh`)** digests, context-pinned Copilot Q&A, and reproducible user-owned discovery weights.
- **What should this feel like?** A **Swiss technical monograph (USENIX proceedings / Braun frequency instrument)** crossed with **Linear's desktop precision** — quiet obsidian carbon in dark mode, warm archival cotton paper in light mode, bundled variable editorial typography, tactile tabular numerals, and zero decorative noise.

---

## 2. Domain Exploration & Rejected Defaults

- **Domain Vocabulary**: Sovereign ledger, frequency tuner, USENIX proceedings monograph, broadcast wire, persistent media stage, timestamp cue, passive D-Bus tap.
- **Color World**:
  - *Obsidian Studio (Default Dark)*: Anodized carbon (`#0c0d10`), graphite card slate (`#121419`), elevated popover slate (`#181b22`), inset etched well (`#08090c`), titanium hairline (`rgba(255, 255, 255, 0.07)`), editorial vermilion-amber (`#e07a47`), verified sage (`#52b788`), crisp parchment ink (`#f0f2f7`).
  - *Archival Broadsheet (Daytime Reading Light)*: Unbleached cotton paper (`#f5f3ed`), warm sheet (`#fcfbf8`), crisp popover white (`#ffffff`), inset margin well (`#ebe8df`), ink hairline (`rgba(23, 24, 28, 0.09)`), burnt sienna mark (`#c85a28`), deep press ink (`#15161a`).
- **Signature Element**: **The Algorithm Sovereignty Tuner & Dual-Mode Stage Bar** — in Discovery, a precision instrument strip with live simplex-normalized tabular readouts (`DEPTH 0.45 · RECENCY 0.30 · SERENDIPITY 0.25`) and explicit mode switch (`Topic-Guided` vs `Zero-Topic Serendipity`); in the Stage header, a 1-click toggle between **Editorial Reader / Digest** and **Isolated Native Chromium (`persist:meridian-media` or `meridian-pdf-ephemeral`)** alongside honest provenance badges (`Live DSH`, `Local Extractive`, `PDF Full-Text Grounded`, `Abstract-Only Preview`).
- **Rejected AI Defaults**:
  1. *Rejected*: Generic indigo/purple SaaS gradients → *Replaced with*: Monochromatic carbon/paper surfaces + a single semantic vermilion-amber signal accent (`#e07a47` / `#c85a28`).
  2. *Rejected*: Equal-card Bento dashboard → *Replaced with*: Asymmetric **4-zone responsive workbench** (`204px` Rail · `324px` Stream · `minmax(480px, 1fr)` Stage · `340px` Collapsible Copilot = `1348px` total 4-pane fit on `1440px` screens).
  3. *Rejected*: Sluggish animations on keyboard list stepping → *Replaced with*: **0ms instant keyboard navigation**, crisp `140ms cubic-bezier(0.23, 1, 0.32, 1)` tactile button press (`scale(0.97)`), and GPU-only `transform`/`opacity` overlay transitions.

---

## 3. Spatial Architecture, Responsive Breakpoints & Native-View Geometry

```
┌─────────────┬───────────────────────┬─────────────────────────────────────────┬───────────────────────┐
│  Left Rail  │     Stream Column     │            Primary Reading /            │   DSH Agent Copilot   │
│   (204px)   │        (324px)        │         Media Stage (min 480px)         │  (340px, collapsible) │
├─────────────┼───────────────────────┼─────────────────────────────────────────┼───────────────────────┤
│ • Meridian  │ • Partition Header    │ [ Reader | Native Browser/PDF ]  [Ctrl+K]│ • Context Pin Chip    │
│   DSH Status│ • Filter Pills        │ [ Sync Session RSS ]  [ ⚡ DSH Digest ] │ • Provenance Pill     │
│             │   (Unread / Starred / │ ─────────────────────────────────────── │ • Quick Prompt Chips  │
│ PARTITIONS  │    OSDI · NSDI · arXiv│                                         │   - 核心观点提炼      │
│ [1] All     │ ───────────────────── │  MODE A: Editorial Monograph / Reader   │   - 论文页级机制拆解  │
│ [2] Videos  │ ▌ Item Card (Selected)│    • Source / Venue Kicker + Status Pill│   - 播客结构化导读    │
│     B站·YT  │ ▌ 2px accent left bar │    • Bundled Newsreader Display Title   │   - 待办与回复草稿    │
│ [3] Podcast │   Source · 12m · Badge│    • Grounded DSH Digest Callout        │ ───────────────────── │
│     WSJ·RSS │ ───────────────────── │    • Purified GFM + KaTeX Prose OR      │ • Step-Streamed DSH   │
│ [4] Letters │   Item Card           │      Timed / Untimed Podcast Guide      │   Conversation        │
│ [5] Papers  │   ...                 │                                         │   (V4.1-Flash / V4-Pro│
│     OSDI    │                       │  MODE B: Docked Electron WebContentsView│    model selector)    │
│ [6] Discover│                       │    • Media: persist:meridian-media      │                       │
│     自主推荐│                       │    • PDF:   meridian-pdf-ephemeral      │ • Inset Prompt Input  │
│ [7] Messages│                       ├─────────────────────────────────────────┤   (Enter to send)     │
│ ─────────── │                       │  Persistent Podcast Audio Bar (56px)    │                       │
│ • Sync / ⚙  │                       │  ▶ 14:22 / 28:40 ───●─── [1.25x] [Seek] │                       │
└─────────────┴───────────────────────┴─────────────────────────────────────────┴───────────────────────┘
```

### Responsive Collapse Breakpoints
- **`>= 1360px` (Full 4-Pane Desktop, including `1440px` displays)**: `204px` Rail + `324px` Stream + `minmax(480px, 1fr)` Stage + `340px` docked Copilot (`1348px` minimum total).
- **`1040px – 1359px` (Compact Laptop / Tiled Hyprland Split)**: Copilot automatically switches to a focus-trapped slide-over drawer (`Ctrl+J`), leaving `204px + 324px + 1fr` (`1008px` minimum).
- **`< 1040px` (Half-Screen Tile)**: Left Rail collapses to a `56px` icon rail with instant tooltips (`56px + 300px + 1fr` = `836px` minimum).

### Native `WebContentsView` Geometry & Occlusion Sync
- `#stage-embed-slot` reports CSS viewport coordinates on `ResizeObserver`, `window.resize`, capture-phase `scroll`, and drawer transition completion.
- Main Process converts CSS coordinates to content-relative DIP integers (`Math.round(rect.x * zoomFactor)`, etc.) and re-syncs on `display-metrics-changed`.
- A ref-counted **`occlusionCount`** increments whenever any modal, Command Palette (`Ctrl+K`), slide-over Copilot drawer (`< 1360px`), or dropdown opens; whenever `occlusionCount > 0` or stage mode is `reader`, the native `WebContentsView` hides immediately (`setVisible(false)`) so HTML overlays never clip behind native surfaces.

---

## 4. Bundled Typography, WCAG AA Contrast & Provenance Taxonomy

### Bundled Offline Font Stack
To guarantee visual fidelity on minimal Arch / CachyOS installations without network font fetches:
- **UI Sans (`--font-sans`)**: Bundled `@fontsource-variable/plus-jakarta-sans` WOFF2 + `'Noto Sans CJK SC', system-ui, sans-serif`.
- **Editorial Serif (`--font-serif`)**: Bundled `@fontsource-variable/newsreader` WOFF2 + `'Noto Serif CJK SC', Georgia, serif`.
- **Monospace (`--font-mono`)**: `'CaskaydiaCove Nerd Font Mono', 'JetBrainsMono Nerd Font Mono', ui-monospace, monospace` with `font-variant-numeric: tabular-nums`.

### Verified WCAG 2.1 AA Contrast Contract (`>= 4.5:1` for All Readable Text)
Every readable text tier—including tertiary metadata, timestamps, venue tags, and keyboard shortcut hints—meets WCAG 2.1 AA (`>= 4.5:1`) against both `--bg-canvas` and `--bg-surface-1`:
- **Obsidian Dark (`#0c0d10` canvas / `#121419` surface-1)**:
  - `--ink-primary`: `#f0f2f7` (`16.8:1` / `15.6:1`) — titles, active prose, primary controls
  - `--ink-secondary`: `#b8becb` (`9.9:1` / `9.2:1`) — stream summaries, navigation labels
  - `--ink-tertiary`: `#8e96a6` (`6.1:1` / `5.6:1`) — timestamps, authors, shortcut keycaps (`Ctrl+K`)
  - `--ink-muted`: `#5b6270` (`3.1:1`) — **restricted strictly to disabled controls and decorative hairlines; never used for readable metadata**
  - Semantic status tokens (Dark): `--semantic-verified: #52b788` (`7.9:1`), `--semantic-caution: #eab308` (`9.5:1`), `--semantic-danger: #f87171` (`7.2:1`), `--semantic-info: #60a5fa` (`7.4:1`).
- **Archival Paper Light (`#f5f3ed` canvas / `#fcfbf8` surface-1)**:
  - `--ink-primary`: `#15161a` (`16.1:1` / `17.1:1`)
  - `--ink-secondary`: `#3b3f4a` (`9.4:1` / `10.0:1`)
  - `--ink-tertiary`: `#505664` (`6.6:1` / `7.1:1`, `6.0:1` on inset) — passes AA for all metadata & shortcut keycaps
  - `--ink-muted`: `#8a909e` (`2.9:1`) — **disabled/decorative only**
  - Semantic status tokens (Light): `--semantic-verified: #166534` (`6.5:1`), `--semantic-caution: #854d0e` (`5.9:1`), `--semantic-danger: #991b1b` (`7.1:1`), `--semantic-info: #1d4ed8` (`6.3:1`).

### Explicit Provenance & Freshness Badges
AI outputs and synced feeds never masquerade as one another; every digest, transcript, and connector header renders an explicit provenance pill:
1. **`DSH Live · V4.1-Flash / V4-Pro`**: Produced by verified zero-tool `dsh` execution (`reason.kind === 'completed'`), accompanied by a concise AI-generated content disclaimer.
2. **`Local Extractive`**: Produced locally without cloud LLM calls (default for IM until consent enabled, or fallback when `dsh` is unauthenticated/offline).
3. **`PDF Full-Text Grounded` vs `Abstract-Only Preview`**: Distinguishes page-cited `pdftotext` paper analysis from metadata-only previews.
4. **`Timed Transcript` vs `Untimed Show-Notes Guide`**: Distinguishes true VTT/SRT/Whisper audio-synced cues from untimed episode guides.
5. **`Synced <time>` / `Cached · Offline` / `Auth Required`**: Actionable freshness and error guidance with 1-click retry or sign-in CTA.

---

## 5. Partition-Specific UX Details

1. **Videos (`Bilibili` & `YouTube`)**:
   - Stream card shows `2px` `--accent-signal` left selection bar, `BILI` / `YT` badge, tabular duration, channel, and digest state.
   - Stage bar provides **`[原生画质播放 (持久化登录)]`** ⇄ **`[AI 摘要与字幕笔记]`** + **`[同步已登录订阅]`** (reporting paginated counts, ambiguous matches, and offering YouTube Takeout CSV / OPML / manual URL import alongside session sync).
2. **Podcasts (`WSJ` & RSS + Spotify Sync)**:
   - Displays episode notes, provenance badge (`Timed Transcript` vs `Untimed Show-Notes Guide`), clickable seek timestamps ONLY when `transcript_kind === 'timed'`, Spotify ambiguous-match confirmation banner when needed, and a persistent `56px` bottom audio player (`0.75x–2x` speed, tabular clock).
3. **Newsletters & Blogs**:
   - Editorial serif title (`--text-2xl`, `text-wrap: balance`), `68ch` reading column, collapsible `dsh` TL;DR callout, purified GFM Markdown + KaTeX math.
4. **Academic Frontier Papers (`OSDI` · `NSDI` · `arXiv`)**:
   - Venue filter pills (`All`, `OSDI`, `NSDI`, `arXiv Systems`, `arXiv AI`).
   - Shows venue/year badge, authors, citation count (`tabular-nums`), grounding pill (`PDF Full-Text Grounded` with `[p. N]` citations vs `Abstract-Only Preview`), **`[⚡ DSH 深度拆解]`**, **`[📥 下载并提取全文 PDF]`**, and **`[📄 内嵌阅读原版 PDF]`** (mounted in cookie-free `meridian-pdf-ephemeral` via `meridian-pdf://`).
5. **Autonomous Discovery (`自主推荐`)**:
   - Explicit mode segmented control: **`话题定向探索 (Topic-Guided)`** vs **`无预设破圈发现 (Zero-Topic Serendipity)`**.
   - Topic chip editor + 3 sliders (`学术深度 Depth`, `前沿时效 Recency`, `跨界破圈 Novelty`) displaying live normalized simplex weights (`Σ = 1.00`) + toggle to inspect `dsh`-filtered candidates and rejection reasons.
6. **Messaging Bridge (`通信桥接 — Arch / CachyOS`)**:
   - Platform tabs (`All`, `WeChat · D-Bus 被动监听`, `Telegram · MTProto/Channel`, `WhatsApp`) + live status banner (`active` / `bus_unavailable` / `monitoring_denied` / `notifications_redacted`).
   - Explicit **`[允许将消息发送至云端 DSH 分析]`** privacy consent switch (off by default → uses `Local Extractive` summary & template reply; on → enables `dsh` triage).
   - Includes **`[🔔 发送 Linux D-Bus 自检通知]`** button and **`[复制草稿并尝试唤起窗口]`** with honest Wayland/Hyprland clipboard fallback toast.

---

## 6. Focus-Scoped Keyboard Ergonomics & Motion Rules

### Keyboard Routing Contract (IME & Embedded-View Safe)
- **Global Shortcuts** (handled in Main `before-input-event` + Renderer):
  - `Ctrl+K`: Toggle Command Palette (focus-trapped, `aria-modal="true"`).
  - `Ctrl+J`: Toggle DSH Copilot pane / drawer (`aria-expanded`).
  - `Ctrl+Shift+Escape`: Escape focus from embedded `WebContentsView` back to the active Workbench stream card.
- **Workbench-Scoped Single-Key Shortcuts** (suppressed whenever `e.isComposing || e.keyCode === 229` for CJK IME, whenever `document.activeElement` is `<input>`, `<textarea>`, `<select>`, or `[contenteditable="true"]`, when an overlay modal is open, or when focus resides inside `WebContentsView`):
  - `j` / `k`: Step next / previous item in stream (`0ms` instant selection, scrolls into view).
  - `1`–`7`: Switch among the 7 partitions (`All`, `Videos`, `Podcasts`, `Letters`, `Papers`, `Discover`, `Messages`).
  - `a`: Trigger AI Digest on selected item.
  - `b`: Toggle Stage between `Editorial Reader` and `Native Browser / PDF`.
  - `Space` (when focus is not on a `<button>` or link): Play / pause persistent podcast player.
  - `Escape`: Close topmost popover/drawer/modal and return focus to its trigger.
- **Focus Visibility**: Every interactive control displays a high-contrast `2px solid var(--accent-signal)` `:focus-visible` outline with `2px` offset.

### Motion Checklist
- Zero animation on `j`/`k`, `1`–`7`, and `Ctrl+K` list filtering.
- Explicit properties only (never `transition: all`): `transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1), opacity 140ms cubic-bezier(0.23, 1, 0.32, 1)`.
- Tactile button press: `:active { transform: scale(0.97) }`.
- Modal / drawer entrance: `opacity: 0; transform: scale(0.96)` → `opacity: 1; transform: scale(1)` (`160ms`).
- Full `@media (prefers-reduced-motion: reduce)` and `@media (hover: hover) and (pointer: fine)` gating.
