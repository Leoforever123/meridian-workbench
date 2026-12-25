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
config = (root / "app.config.ts").read_text()
version_code = re.search(r"\bversionCode:\s*(\d+)\b", config)[1]
build_number = re.search(r"""\bbuildNumber:\s*['"](\d+)['"]""", config)[1]


def verify_gradle(gradle):
    assert re.search(rf"^\s*versionCode\s+{version_code}\s*$", gradle, re.M), "versionCode"
    for key, value in (("applicationId", bundle), ("namespace", bundle), ("versionName", version)):
        assert re.search(rf"""{key}\s+['"]{re.escape(value)}['"]""", gradle), key


def verify_ios_versions(info, share, pbx):
    assert info["CFBundleShortVersionString"] == version, "Meridian version"
    assert info["CFBundleVersion"] == build_number, "Meridian build number"

    # expo-sharing substitutes these plist fields from the extension's own build settings.
    assert share["CFBundleShortVersionString"] == "$(MARKETING_VERSION)", "Share version"
    assert share["CFBundleVersion"] == "$(CURRENT_PROJECT_VERSION)", "Share build number"
    configs = set()
    for name, block in re.findall(r"/\* (Debug|Release) \*/ = \{[^{}]*buildSettings = \{([^{}]*)\};", pbx):
        settings = dict(re.findall(r'(\w+) = "?([^";\n]+)"?;', block))
        if settings.get("INFOPLIST_FILE") != "expo-sharing-extension/Info.plist":
            continue
        configs.add(name)
        assert settings.get("MARKETING_VERSION") == version, f"{name} share version"
        assert settings.get("CURRENT_PROJECT_VERSION") == build_number, f"{name} share build"
    assert configs == {"Debug", "Release"}, "Missing share extension configurations"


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
    assert main.count("private fun enableHighRefreshRate(") == 1
    assert "if (target != null && window.attributes.preferredDisplayModeId != target.modeId)" in main
    assert "window.attributes = window.attributes.apply { preferredDisplayModeId = target.modeId }" in main
    for field in ("EXTRA_SUBJECT", "EXTRA_TEXT", "ACTION_SEND", "ACTION_VIEW",
                  'startsWith("text/")', "meridian://share?text=", "Uri.encode(shared)"):
        assert field in main, field
    for method in ("onCreate", "onNewIntent"):
        assert main.count(f"override fun {method}(") == 1
        body = main.split(f"override fun {method}(")[1].split("\n  }")[0]
        normalize = body.index("normalizeShareIntent(intent)")
        delegate = body.index(f"super.{method}(")
        assert normalize < delegate
        if method == "onCreate":
            assert delegate < body.index("enableHighRefreshRate()")
        if method == "onNewIntent":
            assert normalize < body.index("setIntent(intent)") < delegate
    assert "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" in {
        node.get(attr + "name") for node in manifest.findall("uses-permission")
    }
    verify_gradle((app / "build.gradle").read_text())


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
    verify_ios_versions(info, share, pbx)
    for target_id in (bundle, bundle + ".share"):
        assert re.search(rf'PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?{re.escape(target_id)}"?\s*;', pbx), target_id
    assert "ShareIntoViewController.swift in Sources" in pbx


if __name__ == "__main__":
    for platform in sys.argv[1:] or ["android", "ios"]:
        {"android": android, "ios": ios}[platform]()
        build = version_code if platform == "android" else build_number
        print(f"Verified Meridian {version} ({build}) {platform} native configuration")
