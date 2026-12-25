const {
  withAndroidManifest,
  withAndroidStyles,
  withMainActivity,
  withFinalizedMod,
  AndroidConfig,
} = require('expo/config-plugins');
const fs = require('node:fs'),
  path = require('node:path');
module.exports = (config) => {
  withAndroidManifest(config, (mod) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    // Sole exception: sync/transport.ts uses HTTP for the ChaCha20-Poly1305 AEAD local bridge.
    // Android network_security_config.xml <domain> cannot express RFC1918 or Tailscale CGNAT
    // CIDR wildcards. Non-bridge fetch, WebView and media URLs use parseStrictPublicHttpsUrl
    // (public https:// only) before being handed to native code.
    app.$['android:usesCleartextTraffic'] = 'true';
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
    activity.$['android:launchMode'] = 'singleTask';
    activity.$['android:windowSoftInputMode'] = 'adjustResize';
    return mod;
  });
  // Fabric can retain the activated EditText drawable under React Native's
  // border even with a transparent underline. Clear both theme defaults.
  withAndroidStyles(config, (mod) => {
    for (const name of ['android:editTextBackground', 'editTextBackground']) {
      mod.modResults = AndroidConfig.Styles.assignStylesValue(mod.modResults, {
        add: true,
        parent: AndroidConfig.Styles.getAppThemeGroup(),
        name,
        value: '@null',
      });
    }
    return mod;
  });
  withMainActivity(config, (mod) => {
    const activity = mod.modResults;
    // Convert before Expo's activity listeners consume SEND. Both cold launches
    // and singleTask deliveries then follow React Native's normal Linking path.
    const start = /override fun onCreate\(savedInstanceState: Bundle\?\)\s*\{/;
    if (activity.language !== 'kt' || !start.test(activity.contents))
      throw Error('Expected Expo Kotlin MainActivity.onCreate');
    if (!activity.contents.includes('private fun enableHighRefreshRate(')) {
      if (!activity.contents.includes('super.onCreate(null)'))
        throw Error('Expected Expo MainActivity super.onCreate(null)');
      activity.contents = activity.contents
        .replace(
          start,
          (signature) => `private fun enableHighRefreshRate() {
    val current = if (android.os.Build.VERSION.SDK_INT >= 30) display else @Suppress("DEPRECATION") windowManager.defaultDisplay
    val active = current?.mode ?: return
    val target = current.supportedModes
      .filter { it.physicalWidth == active.physicalWidth && it.physicalHeight == active.physicalHeight }
      .maxByOrNull { if (it.refreshRate in 119f..121f) 1000f else it.refreshRate }
    // A startup animation can temporarily raise the active rate without setting a preference.
    if (target != null && window.attributes.preferredDisplayModeId != target.modeId) {
      window.attributes = window.attributes.apply { preferredDisplayModeId = target.modeId }
    }
  }

  ${signature}`,
        )
        .replace('super.onCreate(null)', 'super.onCreate(null)\n    enableHighRefreshRate()');
    }
    if (activity.contents.includes('private fun normalizeShareIntent(')) return mod;
    if (activity.contents.includes('override fun onNewIntent('))
      throw Error('MainActivity already overrides onNewIntent. Merge Meridian share handling.');
    activity.contents = activity.contents.replace(
      start,
      (signature) => `private fun normalizeShareIntent(intent: android.content.Intent?) {
    if (intent?.action != android.content.Intent.ACTION_SEND || intent.type?.startsWith("text/") != true) return
    val shared = listOfNotNull(
      intent.getCharSequenceExtra(android.content.Intent.EXTRA_SUBJECT),
      intent.getCharSequenceExtra(android.content.Intent.EXTRA_TEXT)
    ).joinToString("\\n").trim()
    if (shared.isNotEmpty()) {
      intent.action = android.content.Intent.ACTION_VIEW
      intent.data = android.net.Uri.parse("meridian://share?text=" + android.net.Uri.encode(shared))
    }
  }

  override fun onNewIntent(intent: android.content.Intent) {
    normalizeShareIntent(intent)
    setIntent(intent)
    super.onNewIntent(intent)
  }

  ${signature}
    normalizeShareIntent(intent)`,
    );
    return mod;
  });
  // expo-sharing creates the target, build phases, App Group and payload types.
  // Replace only the generated entry point to append without opening the host app.
  return withFinalizedMod(config, [
    'ios',
    (mod) => {
      const root = mod.modRequest.platformProjectRoot;
      const target = fs
        .readdirSync(root)
        .map((dir) => path.join(root, dir, 'ShareIntoViewController.swift'))
        .find((p) => fs.existsSync(p));
      if (!target) throw Error('Missing expo-sharing iOS target');
      fs.copyFileSync(path.join(__dirname, '../ios-share-extension/ShareViewController.swift'), target);
      return mod;
    },
  ]);
};
