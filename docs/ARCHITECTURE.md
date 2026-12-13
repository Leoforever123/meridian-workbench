# Meridian Workbench (子午线个人工作台) — System Architecture Specification

## 1. Vision & Core Principles

**Meridian Workbench** transforms fragmented Web2 passive consumption into a **local-first, user-sovereign ("Web2 → Web3") desktop workbench** running natively on **Arch / CachyOS Linux** (Wayland & X11).

Three foundational guarantees govern every subsystem:
1. **Data Sovereignty**: Subscriptions, purified Markdown archives, paper metadata, transcripts, and unified messaging events reside in a single user-owned local SQLite ledger (`meridian.sqlite` in WAL mode).
2. **Algorithm Sovereignty**: Instead of opaque engagement-maximizing feeds, Meridian separates **Deterministic Subscriptions** (videos, podcasts, newsletters, top systems conferences like **OSDI / NSDI** and **arXiv**) from an explicit **Autonomous Discovery Engine** whose topic seeds, serendipity ratio, and DeepSeek Harness (`dsh`) filtering rules are transparent and user-controlled.
3. **Zero-Ban Safety & Prompt-Injection Isolation**:
   - High-bitrate VIP video playback (Bilibili 1080P60/4K, YouTube) and original academic PDFs run inside an isolated, cookie-persistent Chromium `WebContentsView` (`partition: "persist:meridian-media"`), while background RSS/API pipelines feed structured text to AI.
   - Closed IM clients on Linux (especially WeChat 4.x) use **zero-ban OS-level D-Bus notification capture** (`org.freedesktop.Notifications`) + clipboard-assisted semi-automatic reply rather than reverse-engineered protocols or memory hooks.
   - All `dsh` invocations processing untrusted external RSS, paper, or IM text run under a hardened Cordis patch overlay (`meridian.cordis.patch.yml`) with **`tool-bash` and `tool-fs` write capabilities disabled (`read-only` sandbox)** to eliminate indirect prompt-injection RCE risks.

---

## 2. High-Level Process Architecture

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│                         Electron Main Process (Node 22+/ESM)                         │
│                                                                                      │
│  ┌─────────────────────────┐   ┌──────────────────────────┐   ┌───────────────────┐  │
│  │   Main BrowserWindow    │   │  Media WebContentsView   │   │  Session AutoSync │  │
│  │  (React Workbench UI)   │   │ (persist:meridian-media) │   │ Bili/YT/Spotify   │  │
│  │  contextIsolation: true │   │  nodeIntegration: false  │   │ Cookie → RSS URL  │  │
│  │  sandbox: true          │   │  sandbox: true           │   └─────────┬─────────┘  │
│  └───────────┬─────────────┘   └────────────┬─────────────┘             │            │
│              │ Typed IPC (contextBridge)    │ Bounds / Nav Guard        │            │
│  ┌───────────▼──────────────────────────────▼───────────────────────────▼─────────┐  │
│  │                        Meridian Core Orchestrator                              │  │
│  │  ┌──────────────────┐  ┌────────────────────┐  ┌────────────────────────────┐  │  │
│  │  │ Ingestion Engine │  │ Discovery Engine   │  │ Linux IM Bridge Manager    │  │  │
│  │  │ • YouTube/Bili   │  │ • Topic-Guided     │  │ • D-Bus Notify Monitor     │  │  │
│  │  │ • Podcast + ASR  │  │ • Zero-Topic       │  │   (WeChat / WhatsApp)      │  │  │
│  │  │ • Readability+MD │  │   Serendipity      │  │ • Telegram (GramJS/Channel)│  │  │
│  │  │ • OSDI/NSDI/arXiv│  │ • Transparent Rank │  │ • whatsmeow Sidecar Slot   │  │  │
│  │  └────────┬─────────┘  └─────────┬──────────┘  └─────────────┬──────────────┘  │  │
│  │           └──────────────────────┼───────────────────────────┘                 │  │
│  │                                  ▼                                             │  │
│  │                 ┌──────────────────────────────────┐                           │  │
│  │                 │   Local SQLite Ledger (WAL)      │                           │  │
│  │                 │ sources · items · messages ·     │                           │  │
│  │                 │ discovery_profiles · sessions    │                           │  │
│  │                 └────────────────┬─────────────────┘                           │  │
│  └──────────────────────────────────┼─────────────────────────────────────────────┘  │
│                                     ▼                                                │
│  ┌────────────────────────────────────────────────────────────────────────────────┐  │
│  │           DeepSeek Harness (`@deepseek-ai/dsh` + Cordis Plugin Layer)          │  │
│  │  • `meridian.cordis.patch.yml`: unlocks `deepseek-account` / `DEEPSEEK_API_KEY`│  │
│  │    with `read-only` sandbox, `approval: never` (Turbo), `tool-bash: disabled`  │  │
│  │  • `dsh-plugin-meridian`: Cordis service & tools for feed/paper/IM context     │  │
│  │  • Streaming NDJSON runner (`deepseek-flash` & `deepseek-v4-pro`) +            │  │
│  │    deterministic local extractive NLP fallback when offline/unauthenticated    │  │
│  └────────────────────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Subsystem Specifications

### 3.1 Electron Security & Native `WebContentsView` Media Stage
Standard browser `<iframe>` tags cannot embed Bilibili or YouTube with persistent VIP cookies due to `X-Frame-Options`, CSP `frame-ancestors`, and `SameSite` cookie restrictions.

Meridian solves this cleanly using Electron's compositor-level **`WebContentsView`** (replacing deprecated `BrowserView`):
- **Isolation Contract**:
  - Main Workbench UI (`BrowserWindow`): `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, dedicated minimal `preload.cjs` exposing strictly validated IPC channels (`meridian:*`).
  - Embedded Media/PDF Stage (`WebContentsView`): `partition: "persist:meridian-media"`, `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, **no preload script** (zero access to `window.meridian` IPC), `will-navigate` and `setWindowOpenHandler` restricted to `https://` / `http://` schemes (blocking `file://`, `javascript:`, `data:` navigations; routing `_blank` video/paper links in-place within the media view).
- **Layout & Overlay Z-Order Contract**:
  - Because `WebContentsView` renders above HTML DOM in the native window compositor, the React `#media-stage-slot` reports bounding-box changes via `ResizeObserver` (`meridian:media:setBounds`).
  - Whenever any overlapping UI surface opens (Command Palette `Ctrl+K`, Settings Drawer, Add Source Dialog, or switching to Markdown/Transcript mode), the renderer sets `occluded = true`, instructing Main Process to detach/hide the `WebContentsView` (`setVisible(false)`) immediately so modals are never obscured.

### 3.2 Post-Login One-Click Subscription Auto-Sync (`session-sync.ts`)
When the user logs into Bilibili, YouTube, or Spotify inside the persistent `WebContentsView` (e.g., the next morning), clicking **"Sync Logged-in Subscriptions"** runs Main-Process-controlled read-only extraction on `session.fromPartition("persist:meridian-media")`:
1. **Bilibili**: Calls `https://api.bilibili.com/x/web-interface/nav` with the partition's cookies to verify login (`isLogin: true`, `mid`), then fetches `https://api.bilibili.com/x/relation/followings?vmid=<mid>&pn=1&ps=50` and registers each followed UP 主 into `sources`.
2. **YouTube**: Fetches `https://www.youtube.com/feed/channels` in a background partition request (or inspects active YouTube DOM via Main-owned `executeJavaScript`), extracts `channelId` (`UC[a-zA-Z0-9_-]{22}`), and registers official Atom feeds (`https://www.youtube.com/feeds/videos.xml?channel_id=<id>`).
3. **Spotify Podcasts**: Loads/inspects `https://open.spotify.com/collection/podcasts` in the partition once authenticated, extracts saved Podcast show titles + publishers, resolves each show's open RSS `feedUrl` via the public iTunes Podcast Search API (`https://itunes.apple.com/search?media=podcast&entity=podcast&limit=3&term=...`), and imports them into the `podcast` partition.

### 3.3 Multi-Format Content Ingestion Pipelines
All network requests enforce explicit timeouts (`10s` connect/read), custom User-Agent headers, `Promise.allSettled` fault isolation (one slow feed never blocks others), and idempotent SQLite upserts (`ON CONFLICT(source_id, external_id) DO UPDATE`).

1. **Videos (`Bilibili` & `YouTube`)**:
   - **YouTube**: Official Atom XML feeds (`/feeds/videos.xml?channel_id=...`), extracting `yt:videoId`, thumbnail, description, and watch URL (`https://www.youtube.com/watch?v=...`), plus automatic caption/transcript fetch when available for AI analysis.
   - **Bilibili**: Multi-tier resilient adapter: attempts public Bilibili Web/API & RSSHub routes (`rsshub.app` / mirror) and falls back cleanly to curated real Bilibili systems/tech video entries if unauthenticated anti-bot (`wbi` / `-352`) triggers, while always playing the real `https://www.bilibili.com/video/BV...` page inside the VIP-cookie `WebContentsView`.
2. **Podcasts (`WSJ: The Journal.`, `WSJ What's News`, Tech/Systems Shows)**:
   - Standard RSS 2.0 + `itunes:*` + `podcast:transcript` XML parser (`fast-xml-parser`).
   - Extracts `<enclosure url="..." type="audio/mpeg">`, duration, episode notes, and parses inline timestamps (`00:00`, `[12:34]`, `(01:05:20)`) into interactive seek segments (`[{ startSec, text }]`).
   - **Transcript Fallback Pipeline**: If an episode lacks `<podcast:transcript>`, clicking **"Generate Transcript / Chapters"** runs local `whisper` / `faster-whisper` CLI if detected on PATH, or synthesizes a structured timestamped chapter & key-point study guide via DeepSeek Harness (`deepseek-flash`) from episode metadata and show notes.
3. **Newsletters & Engineering Blogs**:
   - Fetches RSS 2.0 / Atom 1.0 (`content:encoded` or article HTML).
   - Sanitizes and extracts article body using `linkedom` + `@mozilla/readability`, strips tracking pixels, inline email layout tables, and unsubscribe footers, then converts to clean GitHub-Flavored Markdown via `turndown` (`turndown-plugin-gfm`).
   - Rendered in the React reader via `react-markdown` + `remark-gfm` + `remark-math` + `rehype-katex` (strictly disallowing raw unsafe HTML).
4. **Academic Frontier Papers (`USENIX OSDI`, `USENIX NSDI`, `arXiv`)**:
   - **Systems Top Conferences (`OSDI` & `NSDI`)**: Queries **OpenAlex API** & **DBLP Publication API** (`venue:OSDI`, `venue:NSDI`) to pull real recent OSDI & NSDI papers with authors, publication year, reconstructed abstracts, citation counts, USENIX proceedings URLs, and direct PDF links (`usenix.org/system/files/osdi...pdf` / `nsdi...pdf`).
   - **Preprints (`arXiv`)**: Queries official `export.arxiv.org/api/query` (`cat:cs.OS`, `cat:cs.NI`, `cat:cs.DC`, `cat:cs.AI`) for latest systems & AI preprints with direct `https://arxiv.org/pdf/<id>.pdf` viewing inside the embedded Chromium PDF stage or local download (`~/Downloads` / workspace `downloads/`).

### 3.4 Autonomous Recommendation Engine ("User-Owned Discovery")
Supports two complementary discovery modes without black-box opaque ranking:
- **Mode A — Topic-Guided Exploration**: User specifies active curiosity topics (e.g., `eBPF`, `RDMA`, `LLM Inference Systems`, `CXL Memory`) that they have not formally subscribed to.
- **Mode B — Zero-Topic Serendipity ("破圈前沿发现")**: When no topic filter is active (or serendipity slider > 40%), queries high-signal frontier sources outside subscribed channels (OpenAlex highly-cited recent cross-disciplinary systems/CS papers, Hacker News Algolia frontpage essays `points>150`, and arXiv cross-lists).
- **Transparent Scoring & `dsh` Filter**:
  Every candidate exposes its exact breakdown:
  $$\text{Score} = w_{\text{depth}} \cdot S_{\text{depth}} + w_{\text{recency}} \cdot S_{\text{recency}} + w_{\text{serendipity}} \cdot S_{\text{novelty}}$$
  Candidates are optionally passed in a single batch to `dsh` (`deepseek-flash`) to filter clickbait and generate a concise 1-sentence **"Why Recommended (推荐依据)"** annotation.

### 3.5 DeepSeek Harness (`@deepseek-ai/dsh` + Cordis) Integration
Inspection of the local Arch/CachyOS environment confirmed `@deepseek-ai/dsh` (`v0.2.2-rc.5`) installed at `/home/leo/.local/npm/bin/dsh` with active `deepseek-account` credentials in `~/.dsh/.credentials.yaml`.
- **Key Discovery Solved**: Default `dsh --profile headless` disables `credentials`, `authorization`, and `deepseek-account`. Meridian ships a custom **`src/dsh-plugin/meridian.cordis.patch.yml`** overlay that:
  1. Sets `disabled: false` on `credentials`, `authorization`, and `deepseek-account` so the user's signed-in DeepSeek account works seamlessly in headless/JSON streaming mode (`deepseek-flash` & `deepseek-v4-pro`).
  2. Supports switching to `deepseek-official` (`DEEPSEEK_API_KEY`) or any custom OpenAI-compatible endpoint.
  3. **Hardens Untrusted Content Analysis**: Disables `tool-bash`, `tool-pwsh`, `tool-jobs`, and sets `sandbox-policy` to `read-only` with `approval: never` (Turbo non-blocking execution) during feed/paper/IM analysis so prompt injection inside external content cannot mutate files or run shell commands.
- **Cordis Plugin (`src/dsh-plugin/index.mjs`)**: Exports a standard Cordis plugin (`name: "meridian-context"`, `apply(ctx, config)`) providing structured context serialization and system-prompt injection for Meridian's SQLite ledger.
- **Resilience**: Every `dsh` call streams NDJSON events (`--json`) to the UI Copilot drawer with a configurable timeout (`45s`) and falls back transparently to a deterministic local extractive summarizer if offline or quota-limited.

### 3.6 Arch / CachyOS Linux Messaging Bridge (`src/bridges/`)
Designed around a unified SQLite `messages` event bus (`< 80 MB` total overhead) rather than a heavyweight local Matrix homeserver:

| Platform | Adapter Strategy on Arch / CachyOS | Direction | Ban Risk |
| :--- | :--- | :--- | :--- |
| **WeChat (Linux 4.x)** | `dbus-monitor --session` watching `org.freedesktop.Notifications` (`Notify`) + optional read-only `AT-SPI2` window title helper | Read-only live capture + `dsh` draft to clipboard + focus WeChat window (`hyprctl` / `wmctrl` / `xdg-open`) | **0% (Zero process/protocol touch)** |
| **Telegram (纸飞机)** | Public channel live stream (`t.me/s/<channel>`) out-of-the-box + official **GramJS (MTProto)** personal account / Bot API adapter | Full bidirectional send/receive once authenticated | **~0% (Official MTProto)** |
| **WhatsApp** | Covered automatically by D-Bus notification capture by default + pluggable `whatsmeow` WebSocket sidecar adapter slot (opt-in toggle) | Read-only default; manual single-chat reply when sidecar enabled | **0% default / Medium if sidecar enabled** |

Includes a **Live D-Bus Self-Test Emitter** in the UI that dispatches a real `org.freedesktop.Notifications.Notify` signal over the active Linux D-Bus session bus (`gdbus call --session ...`) so the user can verify end-to-end live interception and `dsh` triage immediately on CachyOS.

---

## 4. SQLite Database Schema (`src/core/db.ts`)

Uses Node.js built-in `node:sqlite` (`DatabaseSync`, zero native C++ addon ABI mismatch across Node v26 and Electron 35+) with `PRAGMA journal_mode = WAL` and `PRAGMA foreign_keys = ON`:

- `sources`: `(id TEXT PRIMARY KEY, kind TEXT NOT NULL, platform TEXT NOT NULL, title TEXT NOT NULL, handle TEXT, feed_url TEXT, site_url TEXT NOT NULL, avatar_url TEXT, enabled INTEGER DEFAULT 1, last_synced_at TEXT, meta_json TEXT DEFAULT '{}')`
- `items`: `(id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, external_id TEXT NOT NULL, partition TEXT NOT NULL, title TEXT NOT NULL, author TEXT, url TEXT NOT NULL, media_url TEXT, pdf_url TEXT, thumbnail_url TEXT, published_at TEXT NOT NULL, duration_sec INTEGER, summary_text TEXT, content_md TEXT, transcript_json TEXT DEFAULT '[]', tags_json TEXT DEFAULT '[]', metrics_json TEXT DEFAULT '{}', discovery_json TEXT, ai_digest_md TEXT, is_read INTEGER DEFAULT 0, is_starred INTEGER DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(source_id, external_id))`
- `messages`: `(id TEXT PRIMARY KEY, platform TEXT NOT NULL, bridge_type TEXT NOT NULL, thread_name TEXT NOT NULL, sender_name TEXT NOT NULL, body TEXT NOT NULL, received_at TEXT NOT NULL, is_unread INTEGER DEFAULT 1, priority TEXT DEFAULT 'normal', ai_summary TEXT, ai_draft_reply TEXT, dedupe_key TEXT UNIQUE, meta_json TEXT DEFAULT '{}')`
- `discovery_settings`: `(id TEXT PRIMARY KEY, topics_json TEXT NOT NULL, depth_weight REAL DEFAULT 0.45, recency_weight REAL DEFAULT 0.30, serendipity_weight REAL DEFAULT 0.25, zero_topic_mode INTEGER DEFAULT 0, updated_at TEXT NOT NULL)`
- `copilot_threads`: `(id TEXT PRIMARY KEY, context_type TEXT, context_id TEXT, dsh_session_id TEXT, model_id TEXT, messages_json TEXT NOT NULL, updated_at TEXT NOT NULL)`

---

## 5. Verification & Stage-Gate Strategy

1. **Automated Unit & Live Integration Suite (`npm test`)**:
   - SQLite schema migration, WAL idempotency, and FTS/filter queries.
   - Live/fixture parsers for YouTube Atom, Podcast RSS + timestamp parser, HTML → Readability → Turndown Markdown sanitization, OSDI/NSDI OpenAlex/DBLP & arXiv XML parsing.
   - Linux D-Bus `dbus-monitor` signal parser unit tests + live CachyOS `gdbus` notification round-trip test.
   - `dsh` Cordis patch generation & live `deepseek-account` headless JSON invocation test (with deterministic fallback verification).
2. **Electron Build & Visual Smoke Capture (`npm run verify:e2e`)**:
   - Full TypeScript compile + Vite production bundle + Electron launch test capturing real high-DPI screenshots across every partition (`Videos`, `Podcasts`, `Newsletters`, `OSDI/NSDI Papers`, `Autonomous Discovery`, `Messaging Bridge`, and `DSH Copilot`).
3. **Dual-Agent Stage Gate**:
   - At the end of every stage, local **Codex (`t-factory` / `gpt-6.3-astra`, `reasoning_effort="xhigh"`)** audits all artifacts, code, security boundaries, and test results. Both agents must approve before advancing.
