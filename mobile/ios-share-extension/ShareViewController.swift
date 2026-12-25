import UIKit
import UniformTypeIdentifiers

final class ShareIntoViewController: UIViewController {
  private var handled = false

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !handled else { return }
    handled = true
    Task {
      defer { extensionContext?.completeRequest(returningItems: nil) }
      guard let group = Bundle.main.object(forInfoDictionaryKey: "AppGroupId") as? String,
            let defaults = UserDefaults(suiteName: group),
            let items = extensionContext?.inputItems as? [NSExtensionItem] else { return }
      var additions: [SharePayload] = []
      for provider in items.flatMap({ $0.attachments ?? [] }) {
        for kind in [UTType.url, UTType.plainText] where provider.hasItemConformingToTypeIdentifier(kind.identifier) {
          let value = try? await provider.loadItem(forTypeIdentifier: kind.identifier, options: nil)
          guard let text = (value as? URL)?.absoluteString ?? (value as? String) else { continue }
          additions.append(SharePayload(type: kind == .url ? .url : .text, value: text, mimeType: "text/plain", metadata: nil))
          break
        }
      }
      let data = defaults.data(forKey: SHARE_INTO_DEFAULTS_KEY) ?? Data()
      let current = (try? JSONDecoder().decode([SharePayload].self, from: data)) ?? []
      if let bytes = try? JSONEncoder().encode(current + additions) {
        defaults.set(bytes, forKey: SHARE_INTO_DEFAULTS_KEY)
        defaults.synchronize()
      }
    }
  }
}
