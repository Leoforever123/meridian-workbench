# Meridian Workbench (子午线个人工作台) — System Architecture Specification (v1.2)

## 1. Vision & Core Architectural Guarantees

**Meridian Workbench** transforms fragmented Web2 passive feeds into a **local-first, user-sovereign ("Web2 → Web3") desktop research & triage workstation** built for **Arch / CachyOS Linux** (Wayland / Hyprland & X11).

1. **Data Sovereignty & Non-Destructive Ledger**: Subscriptions, purified Markdown articles, academic paper metadata & cached PDFs, transcripts, and unified messaging events live in a local SQLite database (`meridian.sqlite` in WAL + FTS5 mode). Unsubscribing from a source is a soft state transition (`subscribed = 0`) that never cascades or deletes starred items, notes, or AI digests.
2. **Algorithm Sovereignty**: Separates **Deterministic Subscriptions** (Bilibili, YouTube, WSJ Podcasts, Newsletters, **USENIX OSDI / NSDI** & **arXiv**) from a reproducible **Autonomous Discovery Engine** with explicit `[0, 1]` feature normalization, simplex-normalized user weights, and transparent DeepSeek Harness (`dsh`) rationale annotations.
3. **Defense-in-Depth Trust & Privacy Boundaries**:
   - **Fail-Closed Zero-Tool `dsh` Sandbox**: All DeepSeek Harness analyses over untrusted external content (RSS, HTML, PDFs, IM notifications) run in an isolated empty temporary directory (`mkdtemp`) with **zero model-facing tools registered** (all tool-contributing plugins and `mcp-resources` disabled, while keeping only the empty `tools` registry and `tool-executor-native` core service required by `dsh-agent`, plus an in-process Cordis guard plugin asserting `ctx.tools.definitions().length === 0` and failing closed to local extraction on any mismatch), `DSH_TELEMETRY_DISABLED=1`, `session-log-deepseek` disabled, and `session-persistence-jsonl` disabled.
   - **Split Browser Partitions**: Authenticated media playback uses `persist:meridian-media` under a strict domain allowlist; academic PDF viewing uses an isolated, cookie-free ephemeral partition (`meridian-pdf-ephemeral`) plus a read-only `meridian-pdf://` custom protocol scoped solely to `MERIDIAN_DATA_DIR/pdfs/`.
   - **OS-Only Passive IM Tap & Cloud Consent**: Linux WeChat 4.x and desktop IM capture relies exclusively on standard OS session D-Bus notification monitoring (`org.freedesktop.Notifications.Notify` method calls) without touching client binaries, memory, or network protocols. Cloud `dsh` processing of IM messages is gated behind an explicit user opt-in toggle (`imCloudAiConsent = false` by default, using 100% local deterministic extraction until enabled).

---

## 2. Runtime & Process Topology

### 2.1 Pinned Runtime Gate
- **Target Runtime**: **Electron `>= 40.0.0`** (verified on host CachyOS `/usr/lib/electron40/electron` `v40.10.6` bundling **Node `24.15.0` / SQLite `3.51.3`**, and `/usr/lib/electron41/electron` `v41.10.7` bundling **Node `24.18.0` / SQLite `3.53.1`**). Both runtimes natively support unflagged `node:sqlite` (`DatabaseSync`), `WAL`, and `FTS5` (unlike older Electron 35 / Node 22.14 builds that omitted `SQLITE_ENABLE_FTS5`).
- **Startup Capability Gate**: Before creating windows, Main Process executes `verifySqliteCapabilities()` asserting `DatabaseSync`, `PRAGMA journal_mode = WAL`, and `CREATE VIRTUAL TABLE temp._fts_probe USING fts5(x)` succeed; on failure, it surfaces a fatal diagnostic dialog rather than running degraded.
- **Off-Main-Thread Ledger Worker (`node:worker_threads`)**: All synchronous `DatabaseSync` transactions, FTS5 indexing, Readability/Turndown HTML purification, and `pdftotext` extraction run inside a dedicated `ledger-worker.ts` thread communicating over typed async RPC, keeping the Electron UI/compositor main thread completely stall-free.

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                      Electron 40+ Main Process (Wayland / X11)                         │
│                                                                                        │
│  ┌──────────────────────┐  ┌───────────────────────────┐  ┌─────────────────────────┐  │
│  │  Main BrowserWindow  │  │  Media WebContentsView    │  │  PDF WebContentsView    │  │
│  │  (Workbench Chrome)  │  │ (persist:meridian-media)  │  │(meridian-pdf-ephemeral) │  │
│  │  contextIsolation    │  │ Strict Media Allowlist    │  │ Cookie-Free +           │  │
│  │  sandbox: true       │  │ No Preload / Deny Perms   │  │ meridian-pdf:// scheme  │  │
│  └──────────┬───────────┘  └─────────────┬─────────────┘  └────────────┬────────────┘  │
│             │ Sender-Verified IPC        │ DIP Bounds + Occlusion Lock │               │
│  ┌──────────▼────────────────────────────▼─────────────────────────────▼────────────┐  │
│  │                       Main Coordinator & Security Guard                          │  │
│  │  • Origin Allowlist Guard (`safeLoadURL`, `will-navigate`, `will-redirect`)      │  │
│  │  • Session Subscription Sync (`api.bilibili.com` / `youtube.com` / `spotify.com`)│  │
│  │  • Linux D-Bus `Notify` Monitor (`dbus-monitor`) + `safeStorage` Secret Store    │  │
│  │  • Hardened Zero-Tool `dsh` Runner (`DSH_TELEMETRY_DISABLED=1`, empty `mkdtemp`) │  │
│  └───────────────────────────────────────┬──────────────────────────────────────────┘  │
│                                          │ Async Worker RPC                            │
│  ┌───────────────────────────────────────▼──────────────────────────────────────────┐  │
│  │                 `ledger-worker` (`node:worker_threads`)                          │  │
│  │  • `node:sqlite` (`DatabaseSync`, WAL, FTS5, `schema_migrations`)                │  │
│  │  • DNS-Pinned SSRF-Safe HTTP Fetcher (RSS/Atom, USENIX, OpenAlex, arXiv, HN)     │  │
│  │  • `linkedom` + `@mozilla/readability` + `turndown` + `pdftotext -layout`        │  │
│  │  • Reproducible Discovery Scorer + Local Deterministic Extractive Summarizer     │  │
│  └──────────────────────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Security & Remote-Content Trust Boundaries

### 3.1 Dual `WebContentsView` Isolation & Navigation Enforcement
1. **Main `BrowserWindow`**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. Every `ipcMain.handle` handler validates `event.senderFrame === mainWindow.webContents.mainFrame` and rejects unexpected origins or malformed payloads (Zod/Schemastery schema validation).
2. **Authenticated Media View (`partition: "persist:meridian-media"`)**:
   - `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `preload: undefined`.
   - **Strict Origin Allowlist (`MEDIA_ALLOWED_HOSTS`)**: `bilibili.com`, `*.bilibili.com`, `*.hdslb.com`, `*.bilivideo.com`, `youtube.com`, `*.youtube.com`, `*.googlevideo.com`, `*.ytimg.com`, `accounts.google.com`, `*.google.com` (auth flow only), `open.spotify.com`, `accounts.spotify.com`, `*.spotify.com`, `*.scdn.co`.
   - **Uniform Enforcement**: Because programmatic `webContents.loadURL()` bypasses `will-navigate`, all programmatic navigations pass through `safeLoadMediaURL(rawUrl)` which parses `new URL(rawUrl)`, enforces `protocol === 'https:'`, and checks `MEDIA_ALLOWED_HOSTS`. In addition, `will-navigate`, `will-redirect`, `will-frame-navigate`, and `setWindowOpenHandler` validate every target URL against the exact same predicate—routing allowlisted `_blank` video links in-place while denying everything else.
   - **Default-Deny Permissions**: `session.setPermissionCheckHandler` and `session.setPermissionRequestHandler` deny all permissions (`false`) except `fullscreen` and `mediaKeySystem` (Widevine/EME playback) on verified `MEDIA_ALLOWED_HOSTS`.
3. **Ephemeral PDF View (`partition: "meridian-pdf-ephemeral"`, non-persistent & strictly cookie-free)**:
   - Completely isolated from media login cookies, with explicit cookie stripping enforced via `pdfSession.webRequest.onBeforeSendHeaders` (deleting `Cookie` / `Authorization` headers) and `pdfSession.webRequest.onHeadersReceived` (stripping `Set-Cookie` / `Set-Cookie2` headers) plus `pdfSession.clearStorageData()` after navigation so not even transient in-memory session cookies persist across PDF loads.
   - Allows only `https:` PDF hosts (`arxiv.org`, `export.arxiv.org`, `*.usenix.org`, `dl.acm.org`, `openreview.net`) validated across `safeLoadPdfURL`, `will-navigate`, `will-redirect`, `will-frame-navigate`, and `setWindowOpenHandler`, plus the custom read-only `meridian-pdf://local/<sha256>.pdf` scheme mapped strictly inside `path.resolve(MERIDIAN_DATA_DIR, 'pdfs')` (verifying `realpath` prefix and `%PDF-` magic header; raw `file://` is never enabled).
4. **External Browser Handoff (`openExternalSafe`)**:
   - Calls `shell.openExternal` ONLY after verifying `url.protocol === 'https:'` and non-empty hostname.
5. **DNS-Pinned, IP-Literal & Rebinding-Safe SSRF Protection for Ingestion Fetchers**:
   - **Pre-Socket URL & IP-Literal Gate (Initial URL + Every Redirect Hop)**: Before creating any request or socket—and on every manual redirect hop (`redirect: 'manual'`, `maxRedirects = 3`)—Meridian parses the target via WHATWG `new URL()` (which normalizes octal/hex/integer IPv4 forms to dotted-quad and IPv6 to bracketed hex), enforces `protocol` in `{'https:', 'http:'}` and effective port in `{443, 80}`, strips `[` `]` from `url.hostname`, rejects any IPv6 zone index (`%`), and checks `net.isIP(bareHost)`. Because Node/Electron `net.Socket.connect` bypasses custom `lookup` hooks when `host` is already an IPv4/IPv6 literal, any IP literal (`net.isIP(bareHost) !== 0`, including hex-encoded IPv4-mapped IPv6 such as `::ffff:7f00:1`) is immediately canonicalized and validated by `assertPublicGlobalIp(bareHost)` **before** any socket is opened.
   - **Shared `assertPublicGlobalIp` Policy, Linux TUN Fake-IP Compatibility & DNS-Pinned Socket Lookup**: Both the pre-socket IP-literal check and the custom `lookup` hook (`dns.lookup(hostname, { all: true, verbatim: true })` for domain names) canonicalize IPv4-mapped (`::ffff:a.b.c.d` / `::ffff:xxxx:yyyy`) and IPv4-compatible IPv6 addresses to IPv4 and reject the request if ANY candidate IP falls in unspecified (`0.0.0.0/8`, `::/128`), loopback (`127.0.0.0/8`, `::1/128`), RFC1918 private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), unique-local (`fc00::/7`), local TUN router link (`198.18.0.0/30`), documentation/reserved (`192.0.0.0/24`, `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`), or multicast/future-reserved (`224.0.0.0/4`, `240.0.0.0/4`, `ff00::/8`). Raw IP literals in `198.18.0.0/15` are unconditionally rejected; DNS-resolved `198.18.0.4–198.19.255.254` addresses are admitted solely for verified public domain hostnames so Arch/CachyOS `clashctl` / `mihomo` TUN `fake-ip` transparent routing works seamlessly for international feeds (`export.arxiv.org`, `video-api.wsj.com`, `youtube.com`, `api.openalex.org`). The TCP/TLS socket then connects exclusively to the validated IP (preserving TLS SNI `servername: hostname` for domain names) and enforces strict byte caps (`5 MB` XML/HTML, `40 MB` PDF).

### 3.2 DIP Geometry & Ref-Counted Occlusion Contract
- Renderer computes `#stage-embed-slot` bounds via `getBoundingClientRect()` and listens to `ResizeObserver`, `window.resize`, ancestor `scroll` (capture phase), and pane-collapse events.
- Main Process converts CSS viewport coordinates to Electron content-area DIP integers accounting for `mainWindow.webContents.getZoomFactor()` and listens to `screen.on('display-metrics-changed')` + `mainWindow.on('resize')` for mixed-DPI Wayland monitor transitions.
- **Ref-Counted Occlusion Lock**: Renderer tracks an integer count of active overlapping layers (Command Palette, Settings Modal, Import Dialog, Context Popover). Whenever `occlusionCount > 0` or stage mode is `reader`, Main Process detaches/hides active `WebContentsView` (`setVisible(false)`) and saves/restores keyboard focus cleanly across `WebContents`.

---

## 4. Hardened DeepSeek Harness (`@deepseek-ai/dsh`) Contract

### 4.1 Empirically Verified Fail-Closed Analysis Patch
Local verification on `@deepseek-ai/dsh@0.2.2-rc.5` confirmed:
1. `dsh-headless` disables `credentials`, `authorization`, and `deepseek-account` by default, while `dsh-base` leaves `tool-fs`, `tool-fs-search`, `tool-web`, `tool-skill`, `tool-subagent*`, `session-log-deepseek`, `session-persistence-jsonl`, and `session-telemetry-otel` active.
2. `session-telemetry-otel` is disabled at the launcher level only when `DSH_TELEMETRY_DISABLED=1` is present in the spawned environment (`dsh-base/cordis.patch.yml` L208–210).

Meridian spawns `dsh --profile headless --patch meridian-safe-analysis.cordis.patch.yml --json --permission-mode read-only --approval-policy never -` with:
- **Environment**: `DSH_TELEMETRY_DISABLED=1`, stripped `ALL_PROXY`/`all_proxy` if `socks*` (avoiding `dsh` SOCKS warning), and `cwd` set to an empty per-run `fs.mkdtempSync(os.tmpdir() + '/meridian-dsh-')` cleaned up on exit.
- **Fail-Closed Patch (`src/dsh-plugin/meridian-safe-analysis.cordis.patch.yml`)**:
  - Enables auth only: `credentials: { disabled: false }`, `authorization: { disabled: false }`, `deepseek-account: { disabled: false }` (or `deepseek-official` when `DEEPSEEK_API_KEY` mode is chosen).
  - Disables remote log upload & disk session persistence: `session-log-deepseek: { disabled: true }`, `session-persistence-jsonl: { disabled: true }`, `session-checkpoint-policy: { disabled: true }`.
  - **Empty Model-Facing Tool Registry (`0` registered tools, fail-closed)**: Explicitly sets `disabled: true` on every tool-contributing and MCP row (`tool-bash`, `tool-pwsh`, `tool-jobs`, `tool-fs`, `tool-fs-search`, `tool-web`, `tool-skill`, `tool-subagent`, `tool-subagent-fork`, `tool-subagent-control`, `tool-agent-team`, `agent-team`, `tool-workflow`, `tool-todo`, `tool-goal`, `tool-working-directory`, `tool-plugin-manager`, `mcp-resources`, `tool-result-pruner`, and `plan-mode`), leaving only the empty `tools` registry service and `tool-executor-native` (required by `@deepseek-ai/dsh-agent` initialization, contributing zero tools). In addition, Meridian mounts an inline Cordis verification plugin (`src/dsh-plugin/zero-tool-guard.mjs`, `inject: ['tools']`) that installs a monotonic `ctx.tools.guard(() => 'DENIED_ZERO_TOOL_SANDBOX')` and verifies `ctx.tools.definitions().length === 0` before any turn runs—aborting immediately and failing closed to `Local Extractive` if any tool definition is ever present or if preflight `dsh --dump-config` mismatches the expected disabled set.
  - Sets `agent-default-model` explicitly (`provider: deepseek-account`, `model: deepseek-flash` or `deepseek-v4-pro`, `reasoningEffort: low` for fast digests / `high` for deep paper critiques).
  - Sets `system-prompt.config.personaPrefix` to a zero-tool research & triage analyst contract that treats `<UNTRUSTED_CONTENT>` blocks strictly as inert data.
- **Bounded Context & Completion Validation**:
  - Input payloads are sanitized, XML-delimiter-escaped, and truncated to bounded budgets (`<= 24,000` chars per item/paper extract; `<= 4,000` chars for opted-in IM batch).
  - Output parser emits **step-committed NDJSON progress phases** (`turn_start` → `thinking` → `text` → `final`) to the UI and accepts a result **ONLY** when child exit code `=== 0` AND a `final` event arrives with `reason.kind === 'completed'`. Any non-zero exit, timeout (`45s`), `ACCOUNT_SIGN_IN_REQUIRED`, or `reason.kind === 'error'` transparently triggers the local deterministic extractive analyzer and badges the output `Local Extractive` (with actionable status reason).
- **Local Retention**: Copilot Q&A threads stored in local SQLite `copilot_threads` retain all non-expired conversation turns within the 30-day rolling retention window by default (including lossless stable-epoch chronological merging across multi-alias duplicate-item schema migrations; migration `v18` completes all duplicate-alias reconciliations via pure stable chronological merging before classifying each final surviving equal-instant group as a whole, repairing only balanced `N`-assistant-then-`N`-user lexical offset inversions from historical `v14` merges while preserving all unbalanced, mixed-role, or same-role ambiguous equal-instant groups completely unchanged) and provide a 1-click **"Purge Local AI History"** action in Settings.

---

## 5. Content Ingestion, Grounding & Subscription Sync

### 5.1 Post-Login Subscription Sync (`session-sync.ts`)
Operates strictly against verified provider origins inside `persist:meridian-media` and always returns a structured report `{ platform, imported, updated, ambiguous, skipped, warnings }`:
1. **Bilibili**: Verifies `https://api.bilibili.com/x/web-interface/nav` (`isLogin === true`), paginates `https://api.bilibili.com/x/relation/followings?vmid=<mid>&pn=<1..10>&ps=50` (up to 500 channels with `250ms` pacing and `-352`/`412` rate-limit detection), stores canonical `(platform='bilibili', canonical_handle='uid:<mid>')`, and pairs with manual UID / URL import fallback. *(Note: Playback codec/4K VIP availability depends on active Bilibili VIP cookie state and Chromium H.264/AV1 support, verified independently from RSS sync.)*
2. **YouTube**: Extracts subscribed `UC...` channel IDs + continuation pages from authenticated `https://www.youtube.com/feed/channels` when signed in. Because Google may restrict embedded Chromium sign-in (`DisallowEmbedded`) on certain accounts, Meridian also provides **1-click YouTube Takeout `subscriptions.csv` / OPML import and direct Channel URL/Handle resolution** so full import is always guaranteed.
3. **Spotify Podcasts**: Extracts saved show titles + publishers from authenticated `https://open.spotify.com/collection/podcasts` (scrolling virtualized list), queries iTunes Podcast Search API, computes normalized title + publisher similarity:
   - Score `>= 0.85`: Auto-imports open RSS `feedUrl`.
   - Score `0.50–0.84` or multiple candidates: Queues in **`ambiguous` confirmation list** in the UI so the user picks the exact RSS feed (or marks Spotify-exclusive) in one click.
   - Always supports direct **OPML & RSS URL import**.

### 5.2 Multi-Format Grounding Rules
1. **Podcasts (Timed vs Untimed Provenance)**:
   - Parses RSS `<podcast:transcript>` (`text/vtt`, `application/x-subrip`, `application/srt`, `application/json`) and optional local `whisper` / `faster-whisper` JSON output into verified timed segments (`transcript_kind = 'timed'`), enabling exact click-to-seek audio synchronization.
   - When an episode only provides RSS show notes without spoken timestamps, `dsh` or local extraction generates an episode breakdown explicitly badged **`Untimed Episode Guide (From Show Notes)`**—never fabricating synthetic spoken timestamps.
2. **Academic Frontier Papers (`USENIX OSDI`, `USENIX NSDI`, `arXiv`)**:
   - Pulls authoritative OSDI & NSDI venue records chronologically (`26` → `25` → `24`) directly from **USENIX Technical Sessions (`www.usenix.org/conference/{osdi,nsdi}...`)**, supplemented by **OpenAlex Works API** and **Crossref REST API** (avoiding DBLP endpoints currently gated by Anubis proof-of-work challenges), plus live **arXiv Atom API** (`cs.OS`, `cs.NI`, `cs.DC`, `cs.AI`).
   - **Full-Text PDF Extraction & Page-Grounded Digests**: When a paper PDF is fetched (cached as `MERIDIAN_DATA_DIR/pdfs/<sha256>.pdf` after `%PDF-` header validation), `ledger-worker` invokes `/usr/bin/pdftotext -layout <pdf> -` (**without** `-nopgbrk`, preserving `\f` U+000C form-feed page delimiters; splitting on `\f` and trimming only the trailing empty segment after the final form-feed) to store 1-based page-indexed text (`pages_json`: `[{ page: 1, text: "..." }, ...]`). `dsh` paper digests cite concrete page numbers (`[p. 2]`, `[p. 6]`), which Meridian post-validates against `1 <= page <= pages.length` (stripping or flagging any out-of-range page citation), and badge **`PDF Full-Text Grounded`**. If full PDF is unavailable or not yet downloaded, the UI explicitly badges **`Abstract-Only Preview`** with a 1-click **"Fetch PDF & Run Full-Paper Digest"** action.
3. **Newsletters & Blogs**:
   - Purifies HTML via `linkedom` + `@mozilla/readability` → `turndown` GFM Markdown; strips tracking pixels, scripts, forms, and layout tables; renders with `react-markdown` + `remark-gfm` + `remark-math` + `rehype-katex` (`skipHtml: true`).

---

## 6. Reproducible Autonomous Discovery Engine

- **Explicit Mode Selection (No Implicit Threshold Flipping)**:
  - `mode = 'topic_guided'`: Queries OpenAlex, arXiv, and Hacker News Algolia using the user's active curiosity topics $T = \{t_1, \dots, t_k\}$ while excluding already-subscribed `canonical_handle`s and existing `canonical_external_id`s.
  - `mode = 'zero_topic_serendipity'`: Ignores $T$ and samples high-signal frontier clusters across orthogonal CS/Systems/Engineering domains outside the user's subscribed tag distribution.
- **Normalized `[0, 1]` Features & Exact Simplex Weights**:
  Slider inputs are finite non-negative integer percentages $(u_d, u_r, u_s) \in \{0, 1, \dots, 100\}^3$ (default `45, 30, 25`). Let $S = u_d + u_r + u_s$. Weights normalize exactly onto the unit simplex ($\sum_k w_k = 1$): if $S > 0$, $w_k = u_k / S$ for $k \in \{d, r, s\}$; if $S = 0$ (all sliders zero), $(w_d, w_r, w_s) = (1/3, 1/3, 1/3)$.
  - **Depth Score $S_{\text{depth}}(x) \in [0, 1]$**: Combines peer-reviewed venue/type prior ($0.55$ for OSDI/NSDI/journal/preprint with full abstract, $0.35$ for long-form technical essay) + $\min(0.45, 0.15 \ln(1 + \text{citations\_or\_points}))$.
  - **Recency Score $S_{\text{recency}}(x) \in [0, 1]$**: Exponential decay $\exp(-\max(0, \Delta t_{\text{days}}) / 45)$.
  - **Novelty / Serendipity Score $S_{\text{novelty}}(x) \in [0, 1]$**: $1 - \max_{h \in H_{\text{recent}}} \text{Jaccard}(\text{tokens}(x), \text{tokens}(h))$ computed against the token set of the 200 most recent subscribed ledger items $H_{\text{recent}}$ (`1.0` when ledger is empty).
  - **Composite Score**: $\text{Score}(x) = w_d S_{\text{depth}}(x) + w_r S_{\text{recency}}(x) + w_s S_{\text{novelty}}(x) \in [0, 1]$.
- **Deterministic Ordering & Auditability**:
  - Candidates deduplicate by normalized DOI / canonical URL before scoring and sort deterministically by `(Score DESC, published_at DESC, canonical_external_id ASC)`.
  - Pre-filter feature breakdown `{ depth, recency, novelty, composite }` is persisted in `discovery_json` alongside `dsh_verdict` (`kept` | `filtered_out` | `not_run`) and `dsh_rationale`, with a UI toggle to inspect filtered-out candidates and their rejection reasons.

---

## 7. Arch / CachyOS Linux Messaging Bridge

| Platform | Integration Mechanism | Capabilities | Safety & Operational Caveats |
| :--- | :--- | :--- | :--- |
| **WeChat (Linux 4.x)** | OS Session D-Bus `dbus-monitor --session` watching `org.freedesktop.Notifications` `Notify` **method calls** filtered by `app_name` (`wechat`, `WeChat`, `com.tencent.WeChat`) | Passive live preview capture + local/`dsh` (opt-in) summary + clipboard reply draft | **OS-Only Passive Tap** (touches no WeChat process, DB, or protocol). Requires unredacted desktop notification previews enabled in WeChat settings and session bus monitor access. |
| **Telegram (纸飞机)** | Public channel web-feed adapter (`t.me/s/<channel>`) out-of-the-box + optional **GramJS (MTProto)** / Bot API adapter (`safeStorage`-encrypted credentials) | Read-only public channels immediately; bidirectional messaging once authenticated | Official MTProto client protocol; session token encrypted at rest via Electron `safeStorage` (OS keyring). |
| **WhatsApp** | Passive D-Bus `Notify` capture by default (`WhatsApp`, `whatsapp-for-linux`, browser notifications) + optional local `whatsmeow` WebSocket sidecar (`127.0.0.1`, per-install `Bearer` token) | Passive capture default; manual single-chat reply when sidecar explicitly enabled | Optional sidecar uses unofficial multi-device Web protocol (medium account-restriction risk; disabled by default with explicit warning). |

- **Explicit Bridge Health States**: Every adapter reports one of `active`, `bus_unavailable`, `monitoring_denied`, `notifications_redacted` (detected when body matches generic placeholder like `"你收到了一条消息"` / `"[1条]"`), or `auth_required`.
- **Wayland / Hyprland Focus & Clipboard Handoff**: Clicking **"Copy Draft & Switch to App"** writes the draft via Electron `clipboard.writeText` (backed by Wayland/`wl-copy`), then attempts `hyprctl dispatch focuswindow "class:^(wechat|WeChat|org.telegram.desktop|whatsapp.*)$"` when `HYPRLAND_INSTANCE_SIGNATURE` is active. Because Wayland `xdg-activation-v1` or window mismatch can deny focus transfer, Meridian checks `hyprctl` exit/output and displays an honest toast (`"草稿已复制到剪贴板 — 已唤起窗口"` vs `"草稿已复制到剪贴板 — 请按 Super+Tab 切回对应窗口粘贴"`).

---

## 8. Versioned SQLite Schema (`src/core/schema.ts`)

The SQL below shows the base tables. Migrations 19–22 in `src/core/schema.ts` add item memberships, Interest Hubs, localized syntheses, immutable briefings, packs, themes and message generation locale. The source ID is the grouping and update key. Display names and venues never identify a subscription. Starred reads saved rows directly, including Discover and inactive sources. A reactivation replaces Hub membership in the same transaction as the source update. Deleting a Hub also removes its briefing snapshots.

Managed via `schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)` with `PRAGMA foreign_keys = ON` and `PRAGMA journal_mode = WAL`:

```sql
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('video', 'podcast', 'newsletter', 'paper', 'discovery')),
  platform TEXT NOT NULL,
  canonical_handle TEXT NOT NULL,
  title TEXT NOT NULL,
  feed_url TEXT,
  site_url TEXT NOT NULL,
  avatar_url TEXT,
  subscribed INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_synced_at TEXT,
  last_error TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(platform, canonical_handle)
);

CREATE TABLE IF NOT EXISTS items (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  platform TEXT NOT NULL,
  canonical_external_id TEXT NOT NULL,
  partition TEXT NOT NULL CHECK (partition IN ('video', 'podcast', 'newsletter', 'paper', 'discovery')),
  venue TEXT,
  title TEXT NOT NULL,
  author TEXT,
  url TEXT NOT NULL,
  media_url TEXT,
  pdf_url TEXT,
  local_pdf_path TEXT,
  thumbnail_url TEXT,
  published_at TEXT NOT NULL,
  duration_sec INTEGER,
  summary_text TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL DEFAULT '',
  fulltext_status TEXT NOT NULL DEFAULT 'abstract_only'
    CHECK (fulltext_status IN ('abstract_only', 'markdown_full', 'pdf_extracted')),
  pages_json TEXT NOT NULL DEFAULT '[]',
  transcript_kind TEXT NOT NULL DEFAULT 'none'
    CHECK (transcript_kind IN ('none', 'timed', 'untimed_guide')),
  transcript_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  discovery_json TEXT,
  ai_digest_md TEXT,
  ai_provenance TEXT NOT NULL DEFAULT 'none'
    CHECK (ai_provenance IN ('none', 'dsh_live', 'local_extractive')),
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(platform, canonical_external_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title, author, summary_text, content_md,
  content='items', content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS items_fts_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, author, summary_text, content_md)
  VALUES (new.rowid, new.title, COALESCE(new.author, ''), new.summary_text, new.content_md);
END;

CREATE TRIGGER IF NOT EXISTS items_fts_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, author, summary_text, content_md)
  VALUES ('delete', old.rowid, old.title, COALESCE(old.author, ''), old.summary_text, old.content_md);
END;

CREATE TRIGGER IF NOT EXISTS items_fts_au AFTER UPDATE OF title, author, summary_text, content_md ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, author, summary_text, content_md)
  VALUES ('delete', old.rowid, old.title, COALESCE(old.author, ''), old.summary_text, old.content_md);
  INSERT INTO items_fts(rowid, title, author, summary_text, content_md)
  VALUES (new.rowid, new.title, COALESCE(new.author, ''), new.summary_text, new.content_md);
END;

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL CHECK (platform IN ('wechat', 'telegram', 'whatsapp')),
  bridge_type TEXT NOT NULL,
  thread_name TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  body TEXT NOT NULL,
  is_redacted INTEGER NOT NULL DEFAULT 0,
  received_at TEXT NOT NULL,
  is_unread INTEGER NOT NULL DEFAULT 1,
  priority TEXT NOT NULL DEFAULT 'normal',
  ai_summary TEXT,
  ai_draft_reply TEXT,
  ai_provenance TEXT NOT NULL DEFAULT 'none',
  dedupe_key TEXT NOT NULL UNIQUE,
  meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS copilot_threads (
  id TEXT PRIMARY KEY,
  context_kind TEXT NOT NULL,
  context_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  messages_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(context_kind, context_id)
);
```

---

## 9. Verification Gates

1. **Runtime & Security Gate**: Verify `node:sqlite` (`DatabaseSync` + WAL + FTS5 + triggers) inside packaged Electron 40+ main/worker runtime; verify `dsh --dump-config` confirms every tool-provider row and `mcp-resources`/`session-log-deepseek` are disabled AND `zero-tool-guard` asserts `ctx.tools.definitions().length === 0` (failing closed to `Local Extractive` on mismatch); run adversarial prompt-injection RSS/IM fixtures asserting zero file reads and zero outbound tool calls; run DNS-pinned SSRF unit tests against loopback, IPv4-mapped IPv6, RFC1918, link-local, and redirect-rebinding targets.
2. **Data Integrity & Grounding Gate**: Verify duplicate-channel sync idempotency, soft-unsubscribe preservation of starred items, VTT/SRT timed vs untimed podcast provenance labeling, and `pdftotext` page-grounded OSDI/NSDI/arXiv digest extraction.
3. **Linux Bridge & UI Craft Gate**: Verify D-Bus `Notify` method-call parser (including redacted preview & bus-denied handling), WCAG 2.1 AA contrast (`>= 4.5:1`), responsive layout at `1280px` and `1440px+`, focus-scoped CJK-IME-safe shortcuts, and multi-tab Electron visual screenshot verification.
