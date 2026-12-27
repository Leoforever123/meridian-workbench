# Meridian Mobile

## Direction contract

**Purpose**
Readers collect feeds on a phone, triage items with one hand and resume research on a desktop. The stream opens directly into the current reading queue.

**Visual language**
Use Android Material 3 Expressive components. Dark uses amber against obsidian, Paper uses terracotta on parchment, and Matcha uses green on sage. HCT tones separate the canvas, reading cards, controls and raised tools. Reserve the selection ring for theme previews.

**Interaction**
The upper viewport is reserved for calm editorial viewing. Frequent actions sit in a bottom thumb deck shaped around Steven Hoober's thumb zone and Samsung One UI's viewing-at-the-top, interacting-at-the-bottom rule. Swipe cards to triage, swipe the deck or viewing header to page categories, and swipe collapsed highlights to rotate the lead story. Reader and media docks keep back, star, completion, translation, summary, assistant, and style actions within one-handed reach. Preserve text selection, system back, safe areas, reduced motion and a navigation rail at expanded widths.

**Motion**
`CircularRevealViewport` keeps the destination mounted while a finger-origin circular aperture expands to the full viewport using UI-thread transforms only. Bottom-tab changes, item detail, and settings use the same 120Hz-friendly contract. Theme changes continue to use `CircularRevealOverlay`.

**First viewport**
A large category or hub title and unread context lead into highlights and the story list. Search, category chips, venue filters, timeline, and Settings live in the dock immediately above the bottom navigation. The same thumb-first treatment appears on Hubs, Discover, Library, media playback, and article/PDF reading.

**References**
- [Google News](https://blog.google/products-and-platforms/products/news/new-google-news-ai-meets-human-intelligence/) informs the short briefing above the feed.
- [Gmail for Android](https://support.google.com/mail/answer/6562?co=GENIE.Platform%3DAndroid&hl=en) informs source-avatar selection, long presses and configurable swipes.
- [NotebookLM Mobile](https://blog.google/innovation-and-ai/products/notebooklm-app/) informs questions scoped to selected sources.
- [YouTube Music](https://www.androidcentral.com/apps-software/youtube/youtube-music-adds-fullscreen-artwork-and-a-smarter-way-to-save-favorites) informs the transport controls, progress track and companion tabs.
- [Play Books](https://support.google.com/googleplay/answer/9755756?co=GENIE.Platform%3DAndroid&hl=en) informs reading controls and typography preferences.

**Verification**
Check contrast on every surface, small screens and enlarged text, gesture boundaries, and an Android Hermes release with native modules.
