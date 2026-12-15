# Meridian Workbench · 子午线个人工作台

**Meridian Workbench (`meridian-workbench`)** is a local-first, sovereign ("Web2 → Web3") desktop research, media, and messaging workbench designed for **Arch / CachyOS Linux** (Wayland / Hyprland). Built on **Electron 40+** (`node:sqlite` WAL + FTS5), **React 19**, and an embedded **0-Tool DeepSeek Harness (`@deepseek-ai/dsh`)** engine, it unifies video subscriptions, podcasts, engineering newsletters, frontier systems/AI papers, passive desktop messaging triage, and autonomous discovery in one local SQLite ledger.

---

## Core Architecture & Three Pillars

### 1. Curated Subscription Stream (Pillar 1)
- **Videos (`Bilibili` & `YouTube`)**:
  - **Dual-path media pipeline**: RSS/Atom metadata ingestion feeds AI summarization while native high-bitrate / VIP / 4K video playback runs inside a cookie-persistent Chromium `WebContentsView` (`partition: "persist:meridian-media"`).
  - **Post-login 1-click subscription sync**: Sign into Bilibili or YouTube once inside the embedded media stage (`persist:meridian-media`) and click **已完成登录，立即同步订阅** (or trigger sync anytime via **同步已登录订阅** in the Videos toolbar or **同步 B 站已登录关注** / **同步 YouTube 订阅频道** in **订阅接入与同步**) to import up to **500 Bilibili UP 主** and up to **500 YouTube channels** (`FEchannels` InnerTube continuations with linear `O(N)` W3C AccName 1.2 DOM fallback and explicit truncation/shortfall diagnostics).
  - **Portable imports**: Supports OPML, YouTube Takeout CSV, and manual `@handle`, channel URL, or RSS/Atom feed imports.
- **Podcasts (`WSJ` Seeds + `Spotify` Sync)**:
  - Pre-seeded with *The Journal.* and *WSJ What's News*, alongside a persistent `56px` bottom HTML5 audio bar that survives partition switches.
  - **Spotify Saved Podcasts Sync**: Reads your signed-in Spotify `/collection/podcasts` library (up to **250** saved shows across virtualized multi-column grids) and resolves open RSS feeds via the iTunes Search API (`>= 0.85` confidence auto-imported; `0.50–0.84` or multi-candidate matches queued for interactive disambiguation).
  - **Three-tier transcript experience**: Timed WebVTT/SRT/JSON/Podcasting-2.0 transcripts with click-to-seek timestamps (`timed`), untimed show-notes reading guides (`untimed_guide`), or an explicit `No Transcript` badge (`none`).
- **Newsletters & Engineering Blogs**:
  - Purifies RSS/Atom/Substack HTML into clean Markdown via `linkedom` + `@mozilla/readability` + `turndown` (`turndown-plugin-gfm`) and renders with `react-markdown`, `remark-gfm`, `remark-math`, and `rehype-katex` (`skipHtml: true`, strict public-HTTPS URL policy, click-to-load external images).
- **Frontier Academic Papers (`arXiv` + `USENIX OSDI / NSDI`)**:
  - Aggregates **arXiv** (`cs.OS`, `cs.NI`, `cs.DC`, `cs.AI`), **USENIX OSDI**, **USENIX NSDI**, and custom paper RSS/Atom feeds.
  - **1-click page-grounded PDF breakdown (`提取 PDF 并生成全文拆解`)**: Downloads the PDF locally via public-IP-pinned HTTPS, extracts 1-based page text via `/usr/bin/pdftotext -layout`, generates `[p. N]` page-grounded digests with AST-verified page citations and immutable grounding metadata (`aiProvenance`, `aiModelId`, `aiGrounding`), and renders the original PDF inside an isolated, **zero-cookie** `WebContentsView` (`meridian-pdf://` backed by RAM-verified `/dev/shm` or an in-memory ephemeral OTR partition).

### 2. Arch / CachyOS Linux Messaging Bridge (Pillar 2)
- **Unified local SQLite `messages` inbox (streaming event-driven bridge)**:
  - **WeChat / Desktop IM Passive D-Bus Monitor**: Strictly **OS-only passive session D-Bus notification capture** (`dbus-monitor --session --binary` on `org.freedesktop.Notifications.Notify`) — **never** reads WeChat local SQLite databases, **never** inspects process memory, and **never** injects hooks. Includes 1-click reply draft copy (`wl-copy` / Electron clipboard), Hyprland window focus (`hyprctl dispatch focuswindow`), and an in-app live D-Bus self-test.
  - **Telegram**: Public channel web/RSS feed ingestion plus an optional Bot API connector whose token is encrypted at rest via Chromium `safeStorage`.
  - **WhatsApp**: Covered immediately by passive D-Bus notification capture, with an optional `127.0.0.1`-only loopback `whatsmeow` sidecar receiver.
  - **Privacy Gate**: `imCloudAiConsent` defaults to **`false`** — IM notifications stay local unless explicitly enabled in Settings, automatically using deterministic local extractive triage while off.

### 3. Autonomous Discovery Engine (Pillar 3)
- Explicit mode toggle between **Topic-Guided (`topic_guided`)** and **Zero-Topic Serendipity (`zero_topic_serendipity`)** outside your existing subscriptions.
- Interactive **Depth**, **Recency**, and **Novelty** sliders normalized onto the exact unit simplex (`w_depth + w_recency + w_novelty = 1.00`), displaying transparent per-item score breakdowns and `dsh` filter rationales.

---

## Runtime & Isolation Design

- **Renderer & Preload Configuration**: All Electron `BrowserWindow` and `WebContentsView` instances run with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, navigation/popup allowlists, and origin-checked IPC push channels.
- **0-Tool Embedded `dsh` Runner**: Untrusted RSS, HTML, transcript, PDF, and IM text processed by `@deepseek-ai/dsh` runs in an isolated temporary workspace with all **23** tool, subagent, web, filesystem, bash, and session-persistence Cordis rows disabled and verified via preflight config inspection + `src/dsh-plugin/zero-tool-guard.mjs`. When `dsh` or credentials are absent, Meridian automatically uses deterministic local extractive summarization (`local_extractive`).
- **Public-IP-Pinned Outbound Fetches**: Feed, transcript, and PDF fetches resolve DNS upfront, filter private/loopback/link-local ranges on every redirect hop, and bind sockets to the resolved public IP.

---

## Prerequisites (Arch / CachyOS Linux)

```bash
# Required runtime packages on Arch / CachyOS:
sudo pacman -S nodejs npm electron40 poppler dbus wl-clipboard

# Optional: DeepSeek Harness CLI (@deepseek-ai/dsh) for live cloud AI digests & copilot
# (If not installed or not signed in, Meridian automatically uses local extractive mode)
```

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Build production bundles and run headless preflight check
#    (Electron 40 node:sqlite WAL/FTS5 + bundle integrity + DSH 0-tool check;
#     subsequent checks on an already-built tree can run `./start.sh --check`)
./start.sh --rebuild --check

# 3. Launch Meridian Workbench on Wayland / Hyprland (or X11)
./start.sh
```

### Post-Login 1-Click Subscription Sync
1. Trigger subscription sync from either:
   - **Left rail footer**: Click **订阅接入与同步**, then choose **同步 B 站已登录关注**, **同步 YouTube 订阅频道**, or **同步 Spotify 播客 → RSS**; or
   - **Partition toolbar**: In **视频平台** (Videos), click **同步已登录订阅** (syncs the active video item's platform); in **播客电台** (Podcasts), click **同步 Spotify 播客**.
2. If your persistent media session (`persist:meridian-media`) is not signed in yet, Meridian opens the embedded login stage automatically — sign in once, then click **已完成登录，立即同步订阅** in the stage toolbar (or click **返回阅读器** to cancel).
3. Once signed in, Meridian extracts your subscribed channels / saved podcast shows directly from the authenticated session and populates local RSS feeds automatically.

---

## Verification & Development Commands

```bash
# TypeScript strict check across renderer, Electron main/preload/workers, and test suite
npm run typecheck

# Production build (Vite renderer -> dist/, Electron & workers -> dist-electron/)
npm run build

# Verify Electron 40 native node:sqlite WAL + FTS5 on main thread & worker_threads
MERIDIAN_TMP_DIR=/dev/shm npm run test:electron-sqlite

# Full 57-test Vitest verification suite
MERIDIAN_TMP_DIR=/dev/shm npm test

# Full Electron 40 real-window visual & WCAG 2.1 AA contrast audit (23 screenshots + runtime-audit.json)
MERIDIAN_TMP_DIR=/dev/shm npm run test:visual-gate

# Package multi-distro Linux release bundles (.pkg.tar.zst, .deb, portable .tar.gz + SHA256SUMS.txt)
npm run package:release
```

---

## Multi-Platform Release Packaging (v0 Preview)

Meridian Workbench ships zero native C++ Node addons (using Electron 40's built-in `node:sqlite`), enabling deterministic packaging across **Linux**, **macOS**, and **Windows**:

- **Arch / CachyOS Linux (`x86_64` / `aarch64`)**: Native pacman package (`.pkg.tar.zst`) and [`packaging/arch/PKGBUILD`](packaging/arch/PKGBUILD) (`sudo pacman -U meridian-workbench-*.pkg.tar.zst`).
- **Ubuntu / Debian Linux (`amd64` / `arm64`)**: Standalone `.deb` package (`sudo apt install ./meridian-workbench_*_amd64.deb`).
- **Universal Portable Linux (`x64` / `arm64`)**: Self-contained `.tar.gz` bundle with desktop entry [`packaging/linux/meridian-workbench.desktop`](packaging/linux/meridian-workbench.desktop).
- **macOS (`arm64` Apple Silicon & `x64` Intel) & Windows (`x64`)**: Automated cross-platform Electron 40 `.dmg` and `.zip` builds via [`scripts/package-release.mjs`](scripts/package-release.mjs) and [`.github/workflows/release.yml`](.github/workflows/release.yml).

---

## Design & Architecture Documentation

- System Architecture: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Craft-First Frontend Design Spec: [`docs/FRONTEND_DESIGN.md`](docs/FRONTEND_DESIGN.md)
- Design System Tokens & Surface Hierarchy: [`.interface-design/system.md`](.interface-design/system.md)
- Automated Visual & Accessibility Audit Output: [`docs/visual-gate/runtime-audit.json`](docs/visual-gate/runtime-audit.json)
