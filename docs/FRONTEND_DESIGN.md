# Meridian Workbench — Frontend & Interaction Design Specification

## 1. Intent & Domain Grounding

- **Who is this human?** A systems researcher and builder on Arch / CachyOS Linux (Wayland/Hyprland) sitting down in the morning with coffee. Instead of getting pulled into algorithmic short-video loops or bouncing across ten browser tabs, terminal windows, PDF viewers, and chat apps, they open **Meridian**: one calm, high-density, sovereign instrument.
- **What must they accomplish?**
  1. **Scan & Triage** morning updates across subscribed videos (Bilibili/YouTube), podcasts (WSJ), newsletters, **OSDI / NSDI / arXiv** papers, and incoming IM messages (Telegram / WeChat D-Bus / WhatsApp) in seconds.
  2. **Immerse** in high-bitrate native video (with VIP cookies intact), synchronized timestamped podcast transcripts, distraction-free editorial Markdown, or original USENIX/arXiv PDFs.
  3. **Synthesize & Steer** via one-click **DeepSeek Harness (`dsh`)** digests, side-by-side Copilot Q&A, and transparent user-owned recommendation sliders.
- **What should this feel like?** Like a cross between a **Swiss technical monograph (USENIX proceedings / Dieter Rams Braun tuner)** and **Linear's desktop precision** — quiet obsidian graphite in dark mode, warm archival newsprint in light mode, tactile tabular numerals, whisper-quiet borders, zero decorative gradients, and instant keyboard response.

---

## 2. Domain Exploration & Rejected Defaults

- **Domain Vocabulary**: Sovereign ledger, frequency tuner, USENIX proceedings column, broadcast wire, persistent media stage, timestamp cue, zero-ban D-Bus tap.
- **Color World**:
  - *Obsidian Studio (Default Dark)*: Anodized carbon (`#0c0d10`), graphite slate (`#121419`), inset etched well (`#08090c`), titanium hairline (`rgba(255, 255, 255, 0.07)`), phosphor editorial vermilion-amber (`#e07a47` — single intentional focal accent), archival sage (`#52b788` — verified zero-ban / live DSH signal), parchment ink (`#eceef3`).
  - *Archival Broadsheet (Daytime Reading Light)*: Unbleached cotton paper (`#f5f3ed`), warm card sheet (`#fcfbf8`), inset margin well (`#ebe8df`), ink hairline (`rgba(24, 25, 28, 0.09)`), burnt sienna editorial mark (`#c85a28`), deep press ink (`#17181c`).
- **Signature Element**: **The Algorithm Sovereignty Tuner & Dual-Mode Stage Header** — in Discovery, a precision horizontal instrument bar with tabular readouts (`DEPTH 0.45 · RECENCY 0.30 · SERENDIPITY 0.25`) and live `dsh` rationale tags; in the Reading/Media Stage, a seamless mode switch between **Editorial Digest / Transcript** and **Native Cookie-Persistent Chromium (`persist:meridian-media`)** with a live **"Sync Subscriptions from Session"** trigger.
- **Rejected AI Defaults**:
  1. *Rejected*: Generic indigo/purple neon SaaS gradients (`#6366f1` → `#a855f7`) → *Replaced with*: Monochromatic carbon/paper surfaces + a single warm editorial vermilion-amber accent (`#e07a47`).
  2. *Rejected*: Bento grid of equal-sized cards competing for attention → *Replaced with*: Purpose-proportioned **4-zone workbench** (`216px` Rail · `348px` Stream · `1fr` Primary Stage · collapsible `368px` DSH Copilot) where the Primary Reading/Media Stage unequivocally dominates.
  3. *Rejected*: Bouncy `350ms` animations on tab switches and list selection → *Replaced with*: **0ms instant response** on keyboard/list navigation (`j`/`k`, `1–6`, `Ctrl+K`), crisp `140ms cubic-bezier(0.23, 1, 0.32, 1)` tactile press (`scale(0.97)`) on action buttons, and GPU-only `transform`/`opacity` drawer transitions.

---

## 3. Spatial Architecture & Proportions

```
┌──────────────┬────────────────────────┬──────────────────────────────────────────┬────────────────────────┐
│  Left Rail   │     Stream Column      │           Primary Reading /              │   DSH Agent Copilot    │
│   (216px)    │        (348px)         │            Media Stage (1fr)             │  (368px, collapsible)  │
├──────────────┼────────────────────────┼──────────────────────────────────────────┼────────────────────────┤
│ • Brand &    │ • Partition Header     │ [ Stage Mode Strip: Reader | Browser ]   │ • Context Pin Chip     │
│   DSH Badge  │ • Filter Pills         │   [ Sync Session RSS ] [ 1-Click Digest ]│   (Pinned Item/Paper)  │
│              │   (Unread / Starred /  │ ──────────────────────────────────────── │ • Quick Prompt Chips   │
│ PARTITIONS   │    Venue: OSDI·NSDI)   │                                          │   - 核心观点提炼       │
│ [1] All      │ ────────────────────── │  MODE A: Editorial Markdown / Paper      │   - 论文架构与局限拆解 │
│ [2] Videos   │ ▶ Item Card (Active)   │    • Venue / Source Kicker               │   - 播客章节要点       │
│     B站·YT   │   1px accent left bar  │    • Balanced Serif/Sans Display Title   │   - 提取待办与回复草稿 │
│ [3] Podcasts │   Source · 12m · Badge │    • Structured DSH Executive Digest     │ ────────────────────── │
│     WSJ·RSS  │ ────────────────────── │    • Purified GFM + KaTeX Body OR        │ • Streaming DSH Turn   │
│ [4] Letters  │   Item Card            │      Clickable Timestamped Transcript    │   (Model: V4.1-Flash / │
│     Substack │   ...                  │                                          │    V4-Pro switcher)    │
│ [5] Papers   │   Item Card            │  MODE B: Native Persistent Chromium      │                        │
│     OSDI·NSDI│   ...                  │    • Docked Electron WebContentsView     │ • Inset Prompt Input   │
│ [6] Discover │                        │      (Bilibili VIP 4K / YouTube /        │   (Enter to send)      │
│     自主推荐 │                        │       Spotify Web / Original Paper PDF)  │                        │
│ [7] Messages │                        │                                          │                        │
│     TG·微信  │                        ├──────────────────────────────────────────┤                        │
│ ──────────── │                        │  Persistent Podcast Audio Bar (56px)     │                        │
│ • Sync All   │                        │  ▶ 14:22 / 28:40 ───●──── [1.25x] [Jump] │                        │
│ • Theme / ⌘K │                        └──────────────────────────────────────────┴────────────────────────┘
└──────────────┴────────────────────────┘
```

### Proportion Rationale
- **Left Rail (`216px`)**: Same canvas hue (`--bg-canvas`) separated only by a `1px` whisper border (`--border-subtle`) so navigation never fragments the workspace into two competing worlds. Shows live tabular unread counts.
- **Stream Column (`348px`)**: Dense scanning zone (`12px 14px` card padding). Active item wins via subtle surface elevation (`--bg-elevated-1`) and a sharp `2px` `--accent-signal` indicator—never heavy drop shadows.
- **Primary Stage (`minmax(520px, 1fr)`)**: Generous editorial breathing room (`max-width: 72ch` centered column for prose/papers; edge-to-edge full bleed when docked in Native Chromium Video/PDF mode).
- **DSH Copilot (`368px`, toggleable via `Ctrl+J`)**: Context-pinned sidecar. Collapsing it gives maximum width to two-column USENIX OSDI/NSDI PDFs or 16:9 video playback.

---

## 4. Typography, Scale & Spacing System

- **Typefaces**:
  - **UI & Technical Metadata**: `'Plus Jakarta Sans', 'Inter', 'Noto Sans CJK SC', system-ui, sans-serif` — clean geometric clarity for dense lists and bilingual CJK/English labels.
  - **Editorial Long-Form & Paper Headings**: `'Newsreader', 'Source Serif 4', 'Noto Serif CJK SC', Georgia, serif` — gives newsletters, WSJ podcast transcripts, and OSDI/NSDI abstracts unmistakable print-monograph authority.
  - **Monospace / Identifiers / Weights / Timestamps**: `'CaskaydiaCove Nerd Font Mono', 'JetBrains Mono', ui-monospace, monospace` (honoring the user's own local CachyOS Nerd Font!) with `font-variant-numeric: tabular-nums`.
- **Type Scale (`1.25` Major Third from `14px` UI base, `16px` Editorial prose base)**:
  - `--text-xs`: `11px` / `16px` line-height / `500` weight / `+0.04em` tracking (kickers, venue badges `OSDI '25`, timestamps)
  - `--text-sm`: `13px` / `18px` line-height / `400–500` weight (stream summaries, rail items, controls)
  - `--text-base`: `14px` / `21px` line-height (UI body, Copilot messages)
  - `--text-prose`: `16px` / `26.5px` (`1.65` line-height, `text-wrap: pretty`, comfortable long-form reading)
  - `--text-lg`: `18px` / `25px` / `600` weight / `-0.01em` tracking (section headers)
  - `--text-xl`: `22px` / `29px` / `600` weight / `-0.015em` tracking (panel titles)
  - `--text-2xl`: `28px` / `35px` / `650` weight / `-0.02em` tracking / `text-wrap: balance` (article & paper hero title)
- **4-Tier Text Hierarchy**:
  - `--ink-primary` (headings, active titles, body prose)
  - `--ink-secondary` (excerpts, inactive nav labels)
  - `--ink-tertiary` (authors, reading time, timestamps)
  - `--ink-muted` (disabled controls, subtle hints, shortcut keycaps)
- **Spacing Grid**: Strict `4px` base unit (`4, 8, 12, 16, 20, 24, 32, 48px`). Concentric border radii: `--radius-sm: 6px` (buttons, inputs, badges), `--radius-md: 10px` (cards, digest callouts), `--radius-lg: 14px` (modals, command palette; `outer = inner + padding`).

---

## 5. Partition-Specific UX Craft

1. **Videos (`Bilibili` & `YouTube`)**:
   - Stream cards display platform pill (`BILI` / `YT`), duration badge (`tabular-nums`), channel, and AI-digest status dot.
   - Stage header offers **`[原生画质播放 (持久化登录)]`** vs **`[AI 摘要与字幕笔记]`** + **`[同步已登录关注列表]`** button (with dropdown for Bilibili / YouTube / Spotify).
   - Opening native playback mounts the `persist:meridian-media` `WebContentsView` directly into `#media-stage-slot` with back/forward, current URL pill, cookie-persistence indicator, and "Open Externally" fallback.
2. **Podcasts (`WSJ` & RSS + Spotify Library Sync)**:
   - Stage displays show artwork (`1px` `rgba(255,255,255,0.1)` inset outline), episode notes, **1-click `dsh` Bilingual Chapter Breakdown**, and **Interactive Timestamped Lines**: clicking `[04:18]` highlights the paragraph and seeks the persistent bottom HTML5 audio engine to `258s`.
   - Persistent bottom audio bar stays alive even while browsing OSDI papers or checking Telegram/WeChat notifications!
3. **Newsletters & Blogs**:
   - Clean broadsheet header (publication, author, date, estimated reading minutes), collapsible **`dsh` 3-Bullet TL;DR Ribbon** at top, purified Markdown typography with styled blockquotes, code blocks, and tables.
4. **Academic Papers (`OSDI` · `NSDI` · `arXiv`)**:
   - Dedicated venue filter pills (`All`, `OSDI`, `NSDI`, `arXiv Systems`, `arXiv AI`).
   - Structured Paper Monograph Card: Venue badge (`USENIX OSDI`), authors & affiliations, citation count (`tabular-nums`), abstract, **`[⚡ DSH 深度拆解: 问题 / 核心机制 / 局限]`** button, and **`[📄 内嵌打开原版 PDF]`** (loads the PDF directly inside the Chromium `WebContentsView` alongside the `dsh` Copilot pane so the user can read the two-column PDF and ask `dsh` questions side-by-side!).
5. **Autonomous Discovery (`自主推荐`)**:
   - Top **Algorithm Sovereignty Instrument**:
     - Mode toggle: **`话题定向探索 (Topic-Guided)`** vs **`无预设破圈发现 (Zero-Topic Serendipity)`**.
     - Interactive topic chips (`+ Add Curiosity Topic`, e.g., `eBPF`, `RDMA`, `CXL`, `Agentic Harnesses`) + 3 tactile weight sliders (`学术与技术深度 Depth`, `前沿时效 Recency`, `跨界破圈度 Serendipity`) with live `tabular-nums` weights.
     - **`[↻ 运行自主推荐引擎]`** fetches fresh multi-source candidates, scores them transparently, runs `dsh` filtering, and displays each item's transparent score breakdown badge + 1-line `dsh` recommendation rationale.
6. **Messaging Bridge (`通信桥接 — Arch Linux`)**:
   - Platform filter tabs (`All`, `WeChat · D-Bus 零封号`, `Telegram · MTProto`, `WhatsApp`) + live adapter health strip (`D-Bus Session Listener: ACTIVE · 0% Ban Risk`).
   - Includes **`[🔔 发送真实 Linux D-Bus 测试通知]`** button (triggers a live `org.freedesktop.Notifications` signal on the host bus and captures it into the inbox in real time) + **`[✨ DSH 提炼待办与生成回复草稿]`** + **`[复制草稿并唤起原窗口]`** one-click semi-automatic loop.

---

## 6. Keyboard-First Workflow & Motion Discipline

- **Global Shortcuts (Zero Animation Latency)**:
  - `Ctrl+K`: Instant Command Palette (jump to partition, search all feeds/papers/messages, trigger sync, run `dsh` digest, toggle theme).
  - `j` / `k`: Next / previous item in current stream.
  - `1`–`7`: Switch partitions directly.
  - `a`: Trigger `dsh` AI Digest on active item.
  - `b`: Toggle between Editorial Reader and Native Persistent Browser / PDF view.
  - `Ctrl+J`: Toggle right-hand `dsh` Copilot sidebar.
  - `Space` (when not focused in input): Play / pause active podcast episode.
- **Motion Rules (Emil Kowalski Checklist)**:
  - Never `transition: all`; specify exact GPU/paint-safe properties (`transform`, `opacity`, `background-color`, `border-color`).
  - Pressable controls: `transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1)` + `:active { transform: scale(0.97) }`.
  - Overlays/Palette entry: `opacity: 0; transform: scale(0.96)` → `opacity: 1; transform: scale(1)` over `160ms cubic-bezier(0.23, 1, 0.32, 1)`.
  - Full `@media (prefers-reduced-motion: reduce)` and `@media (hover: hover) and (pointer: fine)` compliance.
  - Complete UI states on every view: Skeleton shimmer loading, crafted empty state with immediate recovery CTA, inline non-blocking error banner with retry, and live `dsh` streaming status pill.
