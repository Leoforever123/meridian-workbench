# Meridian Mobile 0.4.0

[Mobile design specification](../docs/MOBILE_DESIGN.md) · [Build workflow](../.github/workflows/mobile-release.yml)

This Expo SDK 58 app uses React Native 0.88.2, Expo Router and native SQLite, PDF, sharing, video and audio modules. Use a native build. Expo Go lacks the required native modules. Keep the repository together since the app imports the desktop's shared URL and checkpoint rules.

## Local verification

Run from the repository root with Node 24. The mobile lockfile is independent of Electron. The postinstall step derives the three themes from the desktop CSS and prepares the offline reader fonts, math styles and demonstration PDF. Run `npm run generate` in this directory after changing desktop tokens.

```sh
cd mobile
npm ci
npx expo install --check
npx tsc --noEmit
npm test
export JAVA_HOME=/home/leo/.local/opt/jdk-21
export ANDROID_HOME=/home/leo/.local/opt/android-sdk
npx expo prebuild --platform android
python3 scripts/verify-native.py android
```

The native projects are generated. Change configuration in `app.config.ts`, `plugins/withMeridian.js` or `ios-share-extension/` and regenerate. SDK 58 warns that Android 16 enforces edge-to-edge independently of the explicit flag.

For a local arm64 debug APK, run the following from `mobile/` after prebuild. Building does not install the app. The debug app needs Metro at runtime.

```sh
(cd android && ./gradlew :app:assembleDebug -PreactNativeArchitectures=arm64-v8a)
npx expo start
```

On macOS with Xcode and CocoaPods, use `npx expo prebuild --platform ios`, then `python3 scripts/verify-native.py ios` and open `ios/Meridian.xcworkspace`. Linux can check project generation with `npx expo prebuild --platform ios --no-install`. Native compilation requires macOS. Provision both `com.meridianworkbench.mobile` and its `.share` extension with the App Group `group.com.meridianworkbench.mobile`. The extension appends URLs and text to the group inbox. The host drains it on launch or resume. Android converts both cold and warm `ACTION_SEND` deliveries for `text/*` into `meridian://share?text=<percent-encoded-text>`. The app also accepts `meridian://share?url=<percent-encoded-url>`. A caption accompanies the link, and identical plain-text notes appear once in Briefings & Notes.

## Pairing and offline use

Choose **先在手机使用** to explore the seeded library offline. The 14-page paper, timed audio and silent chart video are Meridian teaching examples. Refresh the public feeds to get live source material. System shares are deduplicated by canonical URL in SQLite.

Desktop bridging is off by default. Protocol v2 uses authenticated ChaCha20-Poly1305 envelopes over HTTP for pairing and all bridge traffic, including PDFs and AI. Network addresses, message lengths, device IDs and timing remain visible. Use a trusted private network, Tailscale or USB. Enabling the bridge binds all IPv4 interfaces. Limit incoming connections with the host firewall. A paired device can submit work to the desktop AI provider. Pairing uploads queued captures and changes. Review the phone's privacy settings before enabling a direct provider or external translation.

1. On desktop, open **Settings → 移动端配对**, enable the bridge on port 43120 and generate an invitation. Select the desktop address reachable from the phone, for example `192.168.3.26` on the test LAN.
2. On the phone choose **连接我的桌面** or **资料库 → 桌面配对**. Scan the QR code, open `meridian://pair?host=HOST&port=PORT&invite=INVITE_ID.INVITE_SECRET.DESKTOP_ID`, or use **Paste** with either that link or `HOST:PORT#INVITE_ID.INVITE_SECRET.DESKTOP_ID`. Check the device name and tap **Request pairing**. The invitation is single-use and expires after five minutes.
3. Compare the device name and six digits on both screens before choosing **批准配对**. Reject unexpected requests. Use **撤销设备** to invalidate a device key.
4. For USB testing, run `adb -s <serial> reverse tcp:43120 tcp:43120` and select `127.0.0.1` in the desktop invitation. Debug builds can also forward Metro with `adb -s <serial> reverse tcp:8081 tcp:8081`.

Older pairings must be renewed after upgrading. Keep the invitation private and both clocks within two minutes. The phone verifies the Ed25519 signing key against the QR fingerprint and checks the signed nonce exchange. Both screens compute the six digits locally using HMAC-SHA256. Approval delivers a device key to SecureStore through a transcript-bound encrypted channel. The desktop derives signing and device keys using HKDF-SHA256 from a persistent seed in the desktop ledger. Protect the ledger and backups. Authenticated nonces are recorded through the replay window, and each response is bound to its request.

Public HTTPS captures can sync. Unsupported links remain local. The phone replays outbox operations by ID, downloads a paginated snapshot, then reads ordered changes from the last applied cursor. A mutation receipt alone never advances the read cursor.

## Device acceptance checklist

- On the vivo V2417A at 360 × 800 dp and an iPhone at 375 pt, check system insets, swipe and undo, multi-select, and four reader slots at default and enlarged font sizes. Check that the keyboard leaves the composer reachable.
- In airplane mode, open the outbox article to check its table and formula. From **系统与 AI 科研 → 系统研究 · 示范简报**, open [1], switch to bilingual, follow the page 6 reference, switch columns, and navigate back twice. Check the paragraph position and the briefing.
- Seek to 7 and 14 seconds in the demo podcast. Check the mini-player and lock screen, then start the offline video and check that audio focus transfers. Test real YouTube and Bilibili embeds online. Bilibili uses manual time entry when a reliable player clock is unavailable.
- Share a link through Android SEND with the app closed, again while running and again after process death. Verify one saved URL. Test iOS share inbox delivery on resume.
- Disconnect the desktop, capture an unsubscribed article and star it. Reconnect, sync twice and verify a single desktop queue entry. Complete it on desktop and check the mobile receipt. Try conflicting offline seeks on both devices, then revoke access and verify sync stops while cached reading still works.

## Release artifacts

Manual workflow runs upload Actions artifacts. A pushed `v*` tag also attaches the APK, simulator archive, unsigned device IPA and `SHA256SUMS-mobile.txt` to the matching GitHub release.

For Android in-place upgrades, configure repository secrets `MERIDIAN_KEYSTORE_BASE64`, `MERIDIAN_STORE_PASSWORD`, `MERIDIAN_KEY_ALIAS` and `MERIDIAN_KEY_PASSWORD`. With no keystore the workflow generates a temporary key for that run. An APK signed with a different key cannot upgrade an existing installation. The unsigned IPA needs signing and provisioning before device installation.
