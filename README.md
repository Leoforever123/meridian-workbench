# Meridian Workbench v0.2.2 · 子午线个人工作台

Meridian is a local-first desktop reader for feeds, papers, video, podcasts and messages. Electron 40 runs the React interface and a SQLite ledger with WAL and FTS5. Summaries and research actions work offline with locally available text. DeepSeek Harness (DSH) is optional.

## Find your way around

- **Today / 今天** opens with items published since local midnight. **All / 全部信息流** shows subscriptions across dates. **Starred / 已星标** keeps saved items from Discover and from muted or unsubscribed sources.
- **Video, Articles, Audio, Papers & Docs, Messages, Discover** are separate streams. Papers & Docs includes OSDI, NSDI and arXiv venue filters. Discover lets you explore topics or request a broader mix.
- Switch between **By Date**, **By Source** and **Timeline**. Group counts show unread / total. **Mark read** applies to the entire filtered group, including later pages. Compact cards retain the publisher and time. Comfortable cards add a one-line takeaway.
- Choose **Dark**, **Paper** or **Matcha** in the top bar. Use **中文 / EN** or `Alt+L` to switch language, including inside a dialog. Generated text retains its original language until you regenerate it. Source text stays in its original language.
- In Chinese mode, **Auto-translate non-Chinese titles & takeaways** is on by default. Meridian sends eligible titles and one-line takeaways to Google Translate, including those used in Highlights. It caches translations in SQLite and keeps the original text available offline. Turn this off in Settings to stop sending text for translation.
- Drag a pane divider to adjust the width. Focus it and use the arrow keys for 16-pixel steps or hold Shift for 48-pixel steps. Double-click, Home or Enter restores the responsive width.
- Use `J` and `K` to move between rows, `Ctrl+K` to search or run commands, `Ctrl+J` for the Assistant and `Esc` to close the top dialog.

## Add & Connect / 添加订阅与账号

Choose **Add** in the top bar or **Add & Connect** at the bottom of the sidebar.

### Add URL or Feed

Paste a website, RSS, Atom, JSON Feed or RSSHub URL. GitHub accepts `owner/repo` for releases and `@user` for public activity. For YouTube select **YouTube channel** when entering a handle. Bilibili accepts a user ID or space URL. Public videos load directly from Bilibili, including for older rsshub.app subscriptions. User-hosted RSS feeds still use their own server. Choose **Detect & Preview**, check the sample, select a medium and Interest Hubs, then choose **Subscribe**.

**Hide from Today & All** keeps a subscription in its medium stream and Interest Hubs. Resubscribing replaces the old medium, visibility and Hub choices while preserving stars and reading history.

### Connect Account

1. Select Bilibili, YouTube or Spotify and choose **Open login window**.
2. Sign in with the provider in the embedded view. **Back** returns to the reader. A detected session still needs verification.
3. Choose **Signed in, load followings** (已完成登录，读取关注). For an existing session, use **Load followings**. This step only reads the list.
4. Search or filter the results, select creators and any Interest Hubs, then choose **Import selected**. Lists of ten or fewer entries preselect all new subscriptions. Larger lists start empty, including when most entries are already subscribed.

Spotify matches selected shows to public RSS feeds. Review uncertain matches and retry a failed first fetch from the same card. Some exclusive shows have no public feed. **Bulk import** previews OPML and YouTube Takeout CSV files. In **Manage subscriptions**, filter the list and choose **Select visible** to unsubscribe in batches.

The top bar bell groups sync issues by cause. Expand a group for examples or retry failed feeds. Bilibili requests run one at a time. For HTTP 412 or 429, wait before retrying.

### Interest Hubs and research tools

Create an Interest with the **+** beside Interests. Give it a name and an optional English name. Combine feeds across media and select message threads. Hub unread counts include those threads. Private message text stays local in Hub answers.

**A+B reading** pairs **Highlights** for Today, a Hub or a venue with a **one-line takeaway** per Comfortable card. Click a numbered citation to read its source. Use the search field or a source pill to narrow the evidence.

| Action suite | How to use it |
| --- | --- |
| Compare | Check two or more cards, or Shift-select a range, then choose **Compare Selected**. |
| Ask | Open the Assistant for the current item, selection, Hub, venue or global collection. A failed question remains available for retry. |
| Briefings | Generate a daily or **Last 7 Days Briefing**. The rolling window includes today and the preceding six local dates. History shows the date range and language. Deleting a Hub removes its saved briefings. |
| Domain actions | Compare paper methods and limitations, use **Extract PDFs** on linked papers, or analyze release changes on GitHub releases. Actions show their scope and count. Select up to 50 items to control the batch. |

Copy Markdown, save a `.md` file or archive it to the notes folder set in Settings. References are appended after the unchanged body. **Packs & Themes** lets you export an Interest, install a JSON pack, subscribe to its sources or apply a theme.

## Reading and playback

- Bilibili and YouTube use the embedded player. In fullscreen, use the left edge to show the stream and the right edge to show the Assistant. Press `Esc` to return to the embedded view. Direct video enclosures open externally over public HTTPS. Audio enclosures use the persistent player. Timed transcripts support seeking.
- Articles render Markdown, tables, code and math. External images load on demand.
- Linked papers support PDF text extraction with Poppler, page-grounded summaries and a separate cookie-free PDF viewer. Papers without a PDF link open the conference page.

## Messaging on Linux

Open a conversation to mark it read. Enter sends through a verified Telegram bot or enabled WhatsApp sidecar, or copies the draft and switches clients for passive notifications. Shift+Enter adds a new line. Copied replies still need to be pasted and sent in the client. **Settings → Messages & bridges** contains the notification test, account settings and cloud consent. The Assistant uses up to 20 recent messages from the selected conversation and excludes redacted notifications.

- **Unified local SQLite `messages` inbox (streaming event-driven bridge)**:
  - **WeChat / Desktop IM Passive D-Bus Monitor**: Strictly **OS-only passive session D-Bus notification capture** (`dbus-monitor --session --binary` on `org.freedesktop.Notifications.Notify`) — **never** reads WeChat local SQLite databases, **never** inspects process memory, and **never** injects hooks. Includes 1-click reply draft copy (`wl-copy` / Electron clipboard), Hyprland window focus (`hyprctl dispatch focuswindow`), and an in-app live D-Bus self-test.
  - **Telegram**: Public channel web/RSS feed ingestion plus an optional Bot API connector whose token is encrypted at rest via Chromium `safeStorage`.
  - **WhatsApp**: Covered immediately by passive D-Bus notification capture, with an optional `127.0.0.1`-only loopback `whatsmeow` sidecar receiver.
    - Direct replies require a saved incoming `chatId` or `remoteJid`, an account ID and the same configured sidecar URL. Legacy alerts without these details are copy-only.
    - The sidecar must identify the account with `accountId` or `whatsappAccount` on incoming events or their authenticated envelope. WebSocket authentication frames must identify the active account. HTTP sidecars must support an authenticated, read-only `GET /status` under the configured base path returning `{"authenticated":true,"accountId":"…"}`. Each reply includes `accountId` alongside `chatId` and `text`. The sidecar must check that account again at dispatch and reject a changed session.
  - **Privacy Gate**: `imCloudAiConsent` defaults to **`false`** — IM notifications stay local unless explicitly enabled in Settings, automatically using deterministic local extractive triage while off.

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

## Verification & Development Commands

```bash
# TypeScript strict check across renderer, Electron main/preload/workers, and test suite
npm run typecheck

# Production build (Vite renderer -> dist/, Electron & workers -> dist-electron/)
npm run build

# Verify Electron 40 native node:sqlite WAL + FTS5 on main thread & worker_threads
MERIDIAN_TMP_DIR=/dev/shm npm run test:electron-sqlite

# Full Vitest regression suite
MERIDIAN_TMP_DIR=/dev/shm npm test

node scripts/verify-production-bundles.mjs

# Offscreen Electron screenshots and contrast checks in a disposable profile
MERIDIAN_TMP_DIR=/dev/shm npm run test:visual-gate

# Package multi-distro Linux release bundles (.pkg.tar.zst, .deb, portable .tar.gz + SHA256SUMS.txt)
npm run package:release
```

---

For the graphical X11 smoke test, set `MERIDIAN_GRAPHICAL_GATE=1` and `MERIDIAN_VISUAL_GATE_OUT_DIR` to a temporary capture directory, then run `node scripts/run-visual-gate.mjs`. Set `MERIDIAN_GATE_APP` to the extracted `resources/app` directory to test a staged build. Use a dedicated display for `MERIDIAN_GATE_EXPORTS=1`, which writes to its clipboard. `MERIDIAN_GATE_DIALOGS=1` also opens the folder and Save As dialogs for interaction. The test opens provider login pages without entering credentials.

## Release packages for v0.2.2

Arch and Debian packages install both `meridian` and `meridian-workbench`. On Wayland, the launchers select native Wayland and text input v3 unless you pass an explicit `--ozone-platform` option.

The Linux x64 build produces `meridian-workbench-v0.2.2-linux-x64.tar.gz`, `meridian-workbench_0.2.2_amd64.deb` and `meridian-workbench-0.2.2-1-x86_64.pkg.tar.zst`. Other targets include `meridian-workbench-v0.2.2-darwin-arm64.dmg` and `meridian-workbench-v0.2.2-win32-x64.zip`.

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
