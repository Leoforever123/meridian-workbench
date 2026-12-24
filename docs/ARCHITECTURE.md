# Meridian Workbench 0.3.1 (子午线个人工作台) — System Architecture

## 1. Vision & Core Architectural Guarantees

**Meridian Workbench** brings subscriptions, media playback and research into one local-first desktop application. Users decide what enters their daily reading queue, what to explore separately and which sources to use as evidence.

1. **Local ownership.** SQLite stores subscriptions, articles, paper metadata, transcripts, reading state and research history in `meridian.sqlite`. The database uses WAL and FTS5. Downloaded PDFs live in the local `pdfs/` directory. Unsubscribing sets `subscribed = 0` and preserves starred items and digests.
2. **Algorithm Sovereignty**: Separates **Deterministic Subscriptions** (Bilibili, YouTube, WSJ Podcasts, Newsletters, **USENIX OSDI / NSDI** & **arXiv**) from a reproducible **Autonomous Discovery Engine** with explicit `[0, 1]` feature normalization, simplex-normalized user weights, and rationale annotations from the selected AI engine.
3. **Defense-in-Depth Trust & Privacy Boundaries**:
   - **Zero-tool analysis** runs DeepSeek Harness in an empty temporary directory with telemetry, session logging and persistence disabled. Meridian verifies the composed configuration and guards the model-facing tool registry at runtime. Any failed check triggers local extraction.
   - **Split Browser Partitions**: Authenticated media playback uses `persist:meridian-media` under a strict domain allowlist; academic PDF viewing uses an isolated, cookie-free ephemeral partition (`meridian-pdf-ephemeral`) plus a read-only `meridian-pdf://` custom protocol scoped solely to `MERIDIAN_DATA_DIR/pdfs/`.
   - **Cover translation** sends eligible titles and takeaways to Google Translate when enabled in Chinese mode. The worker caches translations locally. Users can disable translation in General & reading.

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
│  └───────────────────────────────────────┬──────────────────────────────────────────┘  │
│                                          │ Async Worker RPC                            │
│  ┌───────────────────────────────────────▼──────────────────────────────────────────┐  │
│  │                 `ledger-worker` (`node:worker_threads`)                          │  │
│  │  • `node:sqlite` (`DatabaseSync`, WAL, FTS5, `schema_migrations`)                │  │
│  │  • DNS-Pinned SSRF-Safe HTTP Fetcher (RSS/Atom, USENIX, OpenAlex, arXiv, HN)     │  │
│  │  • `linkedom` + `@mozilla/readability` + `turndown` + `pdftotext -layout`        │  │
│  │  • Reproducible Discovery Scorer + Local Deterministic Extractive Summarizer     │  │
│  │  • AI harness registry · dsh/Cordis, Codex, Claude Code, agy and Gemini CLI     │  │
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

### 3.3 Instant Warm Media Tab Pool

`MediaViewsManager` keeps up to five live media views by default. A matching item or video can reuse its loaded view. Activating a tab updates its recency, hides and pauses the previous player, and applies the current geometry and occlusion rules. The least recently used tab retires when the pool overflows. Closing the active tab selects the most recently used survivor. The PDF viewer stays separate.

Electron includes the current ownership epoch in stage snapshots. React checks it before applying IPC responses and uses the same selection logic for native switches and tab clicks. Item actions remain disabled until the selected card, session owner and active media tab agree.

Playback samples update `media_playback_progress` and the renderer's progress bars. A cold load seeks only for positions of at least five seconds and more than ten seconds before the end. A player that is already seeking or has started beyond the initial seconds retains control. Visible ad indicators and short pre-rolls defer the seek and suppress progress updates. SQLite also rejects clips of at most 90 seconds when the item or saved checkpoint is at least two minutes long and more than twice the clip length.

## 4. Modular AI harness

### 4.1 Provider registry and execution policy

The ledger worker holds one `AiHarnessRegistry` from `src/core/ai/registry.ts`. The same execution path serves digests, item and scoped Copilot questions, highlights refresh, comparisons, domain actions, Hub briefings, discovery filtering and reader translation. Existing prompt packs remain data. They cannot register executable modules. The renderer can list engines through `meridian:ai:listEngines` and save validated preferences. It cannot submit binaries, plugin policies, tool names or module paths.

Automatic selection tries `dsh`, `claude`, `codex`, `agy`, then `gemini`, requiring both availability and account readiness. Manual selection pins the requested engine. The registry shares probes for 30 seconds and supports forced refresh. Account checks use local login markers or provider configuration and do not verify remote quota. Unavailable engines and failed completions leave the local extract or deterministic discovery score in place. Analysis results retain their actual provider and model. A null model means the CLI chose its configured default.

Engine status includes a validated model list and the configured default when known. The worker reads bounded local settings and the Codex model cache. Claude local settings take precedence over user settings. After a successful version check, Antigravity runs `agy models` in an isolated directory with a five-second timeout and returns up to 40 distinct IDs. Choosing the engine default leaves the CLI model argument unset.

The registry defaults to `zero-tool` and checks the capability at resolution and dispatch. Only dsh and Claude qualify. User-initiated tasks explicitly request `read-only-cli` for a pinned Codex, agy or Gemini engine, or when automatic selection finds neither zero-tool engine ready. Neither mode accepts plugin attachments.

All providers accept bounded, delimiter-escaped `<UNTRUSTED_CONTENT>` on stdin in an empty working directory. The CLI adapters inherit the user's agent configuration. Codex runs ephemeral read-only exec, disables approval prompts and prefers the final answer file over stdout. Claude runs print mode with an empty tool list and no session persistence. Antigravity and Gemini use sandboxed plan mode. These read-only modes can expose read tools. The capability flags distinguish them from the dsh zero-tool guard. Temporary prompts, output files and working directories are removed after completion, timeout or cancellation.

The worker cancels active requests and readiness probes on shutdown and waits up to three seconds for cleanup before closing SQLite. On POSIX, cancellation and timeout signal the entire CLI process group with SIGTERM and escalate to SIGKILL if descendants remain.

### 4.2 Cordis extensions

Only trusted code in the worker calls `registerHarnessPlugin()`. A registration declares a provider, an ID and optional YAML overlays, absolute module paths, allowed tool names or provider-specific tool definitions. Registration alone never changes a prompt. The caller explicitly attaches IDs and selects `read-only-plugins` or `trusted-plugins`. The first accepts only registrations marked read-only. The provider must advertise plugin support. For example, a worker extension can register a reviewed module and attach it to an action.

```ts
const unregister = aiHarness.registerHarnessPlugin({
  id: 'library-search', provider: 'dsh', readOnly: true,
  pluginModules: [absoluteModulePath], allowedTools: ['library_lookup'],
});
const result = await aiHarness.execute({
  settings, taskKind: 'plugin', instruction, untrustedContent,
  pluginIds: ['library-search'], policy: { mode: 'read-only-plugins' },
});
unregister();
```

The dsh adapter starts with the privacy and disabled-tool baseline. It appends repeatable `--patch` layers, inserts the modules and installs the `allowed-tools.mjs` dispatch guard. Modules are trusted code running inside dsh. The tool allowlist controls model calls and does not isolate module code. Ordinary requests default to `zero-tool` and reject plugin attachments.

### 4.3 Zero-tool headless analysis

Meridian runs `dsh --profile headless --patch meridian-base.patch.yml --json --permission-mode read-only --approval-policy never -` in an empty per-run directory. It sets `DSH_TELEMETRY_DISABLED=1`, removes SOCKS values from `ALL_PROXY` and `all_proxy`, and keeps the patch and I/O files outside the working directory.

- **Configuration** comes from `buildZeroToolCordisPatchYaml()` in `src/core/dsh-runner.ts`. Each run checks the composed `--dump-config` tree against the 22 shared rows and requires at least one of `tool-working-directory` and `working-directory-context`. Each monitored row present must occur once with `disabled: true`, including `upstream-skills` when available. Every other `tool-*` and `mcp-*` row must also be disabled except `tool-executor-native`, `tool-executor-ptc`, `tool-registry-native` and `tool-registry-ptc`.
- **Session privacy** requires disabling `session-log-deepseek`, `session-persistence-jsonl`, `session-checkpoint-policy`, `session-data-persisted` and `session-projection-cache` wherever present. The projection cache can write prompt text independently of JSONL. In 0.3, the agent loop still requires `sessionData`. Meridian supplies it through `src/dsh-plugin/memory-session-data.mjs`, which creates array-backed logs and refuses to reopen stored sessions.
- **Runtime enforcement** comes from `src/dsh-plugin/zero-tool-guard.mjs`. The guard denies execution and blocks registration, inclusion and dispatch. It requires an empty array from `definitions()` on 0.2 or `getAll()` on 0.3. Only the first internal `getAll()` probe may defer `ToolRegistryUnavailableError` while the native registry initializes. Public lookups, registry changes, readiness, and turn and step starts all remain strict. A violation exits with code 78.
- **Model settings** enable credentials and authorization for the selected provider. Meridian sets `agent-default-model` to the custom model or the saved `deepseek-flash` or `deepseek-v4-pro` preset, with low reasoning effort for fast digests and high effort for deep paper critiques. The system prompt instructs the model to treat `<UNTRUSTED_CONTENT>` blocks as inert data.
- **Bounded Context & Completion Validation**:
  - The worker sanitizes untrusted text, escapes prompt delimiters and limits each item or paper extract to 24,000 characters.
  - Output parser emits **step-committed NDJSON progress phases** (`turn_start` → `thinking` → `text` → `final`) to the UI and accepts a result **ONLY** when child exit code `=== 0` AND a `final` event arrives with `reason.kind === 'completed'`. Any non-zero exit, timeout (`45s`), `ACCOUNT_SIGN_IN_REQUIRED`, or `reason.kind === 'error'` transparently triggers the local deterministic extractive analyzer and badges the output `Local Extractive` (with actionable status reason).
- **Local retention.** Copilot stores turns in `copilot_threads` for a rolling 30 days. Duplicate-item reconciliation merges histories chronologically and preserves distinct turns with colliding IDs. Clearing history in Assistant settings cancels pending answers so they cannot recreate purged threads.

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

### 5.3 Full-text and bilingual translation

`meridian:items:translateFull` accepts an item ID, optional target locale and optional force flag. The ledger derives the source from Markdown, the abstract, episode notes and transcript cues, or all extracted PDF pages. The reader and pipeline share remark's GFM and math syntax. Source offsets preserve the original Markdown. Only text runs are eligible for translation. Code, display math and thematic breaks remain single unpaired blocks.

The AI path sends indexed JSON batches with protected formatting and terminology. The worker checks the indices, count, ordering and placeholders before reassembly. On failure it retries the document with the bounded Google Translate transport used by covers. Fast mode skips the agent. Failed or stale work is never committed. Changing engine preferences leaves existing translations available until the user selects retranslation.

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

## 7. Versioned SQLite Schema (`src/core/schema.ts`)

The SQL below shows the base tables. Migrations 19–22 add item and source memberships, Interest Hubs, localized syntheses, immutable briefings, packs and themes. Version 24 indexes Bilibili aliases. Slots 23 and 25 remain reserved. Version 26 adds playback progress. Version 27 replaces the original three-value digest provenance constraint while preserving prior values, including legacy dsh identifiers. It adds `item_translations` keyed by `(item_id, revision, target_locale)` with cascading deletion. The detail projection hydrates ordered blocks, translated Markdown, provenance, model and timestamp for the current locale. Stream cards omit these payloads. Meridian leaves obsolete tables in existing profiles untouched and omits them from new databases.

The worker merges stored settings with defaults and exposes only keys recognized by `WorkbenchSettingsSchema`. Saving a preference preserves unknown keys in the stored JSON. The IPC schema rejects unknown keys in new settings patches.

Hub membership uses source IDs. The stream and unread count derive from items attached to those sources. Starred includes saved items from Discover and inactive sources. Reactivating a source replaces its Hub membership in the same transaction. Deleting a Hub removes its briefing snapshots.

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
  ai_provenance TEXT NOT NULL DEFAULT 'none',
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

## 8. Verification Gates

1. **Runtime and security checks** cover `node:sqlite` (WAL, FTS5 and triggers) in packaged Electron 40+, Cordis preflight, and offline headless turns with zero advertised tools and no session files. Adversarial RSS tests check for sensitive file reads and outbound tool calls. DNS-pinned SSRF tests cover loopback, IPv4-mapped IPv6, RFC1918, link-local and redirect-rebinding targets.
2. **Data Integrity & Grounding Gate**: Verify duplicate-channel sync idempotency, soft-unsubscribe preservation of starred items, VTT/SRT timed vs untimed podcast provenance labeling, and `pdftotext` page-grounded OSDI/NSDI/arXiv digest extraction.
3. **Electron UI checks** cover contrast, responsive layouts, CJK input and shortcut handling, keyboard focus restoration, bilingual and translated reading, warm video tabs, playback progress, the PDF viewer and all five engine cards.
