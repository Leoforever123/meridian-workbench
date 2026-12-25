"""Check the generated app and extension, after Expo has applied all plugins."""

import json
from pathlib import Path
import plistlib
import re
import sys
from xml.etree import ElementTree

root = Path(__file__).resolve().parents[1]
bundle = "com.meridianworkbench.mobile"
version = json.loads((root / "package.json").read_text())["version"]


def android():
    app = root / "android/app"
    manifest = ElementTree.parse(app / "src/main/AndroidManifest.xml")
    attr = "{http://schemas.android.com/apk/res/android}"
    application = manifest.find("application")
    assert application.get(attr + "usesCleartextTraffic") == "true"
    activity = application.find(f"activity[@{attr}name='.MainActivity']")
    assert activity.get(attr + "exported") == "true"
    assert activity.get(attr + "launchMode") == "singleTask"
    assert any(
        intent.find(f"action[@{attr}name='android.intent.action.SEND']") is not None
        and intent.find(f"category[@{attr}name='android.intent.category.DEFAULT']") is not None
        and intent.find(f"data[@{attr}mimeType='text/*']") is not None
        for intent in activity.findall("intent-filter")
    ), "Missing text/* share target"
    assert any(
        intent.find(f"action[@{attr}name='android.intent.action.VIEW']") is not None
        and intent.find(f"data[@{attr}scheme='meridian']") is not None
        for intent in activity.findall("intent-filter")
    ), "Missing Meridian deep links"
    styles = ElementTree.parse(app / "src/main/res/values/styles.xml")
    theme = styles.find("style[@name='AppTheme']")
    for name in ("android:editTextBackground", "editTextBackground"):
        assert theme.find(f"item[@name='{name}']").text == "@null", name
    main = (app / "src/main/java" / bundle.replace(".", "/") / "MainActivity.kt").read_text()
    assert main.count("private fun normalizeShareIntent(") == 1
    assert main.count("normalizeShareIntent(intent)") == 2
    for field in ("EXTRA_SUBJECT", "EXTRA_TEXT", "ACTION_SEND", "ACTION_VIEW",
                  'startsWith("text/")', "meridian://share?text=", "Uri.encode(shared)"):
        assert field in main, field
    for method in ("onCreate", "onNewIntent"):
        assert main.count(f"override fun {method}(") == 1
        body = main.split(f"override fun {method}(")[1].split("\n  }")[0]
        normalize = body.index("normalizeShareIntent(intent)")
        delegate = body.index(f"super.{method}(")
        assert normalize < delegate
        if method == "onNewIntent":
            assert normalize < body.index("setIntent(intent)") < delegate
    assert "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" in {
        node.get(attr + "name") for node in manifest.findall("uses-permission")
    }
    gradle = (app / "build.gradle").read_text()
    for key, value in (("applicationId", bundle), ("namespace", bundle), ("versionName", version)):
        assert re.search(rf"""{key}\s+['"]{re.escape(value)}['"]""", gradle), key


def ios():
    project = root / "ios"
    extension = project / "expo-sharing-extension"
    info = plistlib.loads((project / "Meridian/Info.plist").read_bytes())
    assert info["NSAppTransportSecurity"]["NSAllowsLocalNetworking"]
    assert info["NSLocalNetworkUsageDescription"]
    assert "audio" in info["UIBackgroundModes"]
    assert any("meridian" in t["CFBundleURLSchemes"] for t in info["CFBundleURLTypes"])
    group = "group." + bundle
    assert info["ExpoShareIntoAppGroupId"] == group
    for target in (project / "Meridian", extension):
        entitlements = plistlib.loads((target / f"{target.name}.entitlements").read_bytes())
        assert group in entitlements["com.apple.security.application-groups"]
    share = plistlib.loads((extension / "Info.plist").read_bytes())
    assert share["AppGroupId"] == group
    assert share["NSExtension"]["NSExtensionPrincipalClass"].endswith(".ShareIntoViewController")
    assert (extension / "ShareIntoViewController.swift").read_bytes() == (
        root / "ios-share-extension/ShareViewController.swift"
    ).read_bytes()
    pbx = (project / "Meridian.xcodeproj/project.pbxproj").read_text()
    for target_id in (bundle, bundle + ".share"):
        assert f'PRODUCT_BUNDLE_IDENTIFIER = "{target_id}";' in pbx
    assert "ShareIntoViewController.swift in Sources" in pbx


if __name__ == "__main__":
    for platform in sys.argv[1:] or ["android", "ios"]:
        {"android": android, "ios": ios}[platform]()
        print(f"Verified Meridian {version} {platform} native configuration")
