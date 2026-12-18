# Mobile apps wrap the web app in Capacitor with phased native audio and storage

Running Sonder as an installed browser PWA hits OS and browser limits the web app cannot fix on its own: Firefox for Android's standalone window blanks out on Back (#84), mobile browsers suspend HTML5 `<audio>` or drop Media Session controls when locked, iOS WKWebView has no Service Worker support on custom schemes and evicts large IndexedDB/CacheStorage audiobooks under storage pressure. Decision, approved by the owner on 2026-12-18: build mobile apps with **Capacitor 7** wrapping the existing React/Vite web app, shipping **Android first, then iOS**, for **personal sideloading and TestFlight** (`Sonder`, app ID `no.pecori.sonder`), with an **editable server URL** defaulting to `https://sonder.pecori.no`. iOS build and signing are deferred until Android works end to end.

## Architecture

- **Shared UI and reader.** Capacitor loads the compiled `dist/` bundle directly in Android System WebView / iOS WKWebView, reusing ~100% of the React UI and the server-prepared DOM reader (ADR 0025, `src/prepared-view.ts`, `src/reader-taps.ts`) with no second UI codebase.
- **Cross-origin auth and network.** Because the bundled app runs on a local app origin (`https://localhost` on Android, `capacitor://localhost` on iOS) rather than `https://sonder.pecori.no`, cookie-only `SameSite=Strict` auth does not apply. Mobile clients authenticate with **Bearer tokens** (`POST /api/auth/login` with `token: true`, reusing the existing SHA-256 hashed `sessions` table), identify their device for "Keep on this device" (ADR 0021) via `X-Sonder-Device-Id`, and call `/api/*` under an explicit CORS allowlist (`capacitor://localhost`, `https://localhost`, `http://localhost`, plus optional `CORS_ORIGINS`). The server's same-origin CSRF check is bypassed only for requests authenticated strictly by a valid Bearer token or for cookie-less login from an allowed CORS origin.
- **Configurable server origin.** Web builds continue to use relative `/api/...` paths with zero behavior change. Native builds resolve `/api/...` against the configured server origin (defaulting to `https://sonder.pecori.no`, editable on the Sign in screen) and skip registering `public/sw.js`.
- **Phased native capabilities:**
  1. **Phase 1 (Shell, auth, navigation):** Configurable server URL, Bearer + device-ID transport, Capacitor Android shell, hardware Back mapped to `src/navigation.ts`, status bar and safe-area integration.
  2. **Phase 2 (Native background audio):** A thin playback backend seam in `src/player.tsx` backed by Android Media3/ExoPlayer (`MediaSessionService`) and iOS `AVPlayer` + `AVAudioSession` + `MPNowPlayingInfoCenter`, sending `Authorization: Bearer` on HTTP Range streams and preserving lock-screen 30 s skip, speed with pitch preservation, and chapter transitions while locked.
  3. **Phase 3 (Native offline storage):** A storage adapter seam behind "Keep on this device" writing audio files and prepared-text assets to native app storage (bypassing IndexedDB/OPFS/Service Worker quotas and iOS eviction) and playing local files directly in the native audio player.

## Considered options

- **React Native / Expo.** Best-in-class native audio (`react-native-track-player`) and filesystem APIs, but 0% reuse of the ~180 React DOM/CSS components and the 1,758-line server-prepared DOM reader (`src/prepared-view.ts`). Would require embedding a WebView for the reader anyway or maintaining two apps permanently.
- **Tauri 2 Mobile.** Also wraps the Vite/React web app, but adds Rust + Android NDK toolchain overhead with a much smaller mobile plugin ecosystem; Android `MediaSessionService` and iOS `AVAudioSession` still require Kotlin/Swift bindings.
- **Pure native (SwiftUI + Jetpack Compose).** Highest OS polish, but prohibitive maintenance cost across three codebases (web, Android, iOS) for a single-owner self-hosted app.

## Consequences

- One React/TypeScript UI codebase serves web, Android, and iOS; native code is isolated to shell hooks, audio playback, and offline file storage.
- HTML elements that cannot attach `Authorization` headers (`<img>` for `/api/covers/:file` and prepared-text pictures, `<audio>` for `/api/media/:id` and previews, `<a href>` for `/api/ebooks/:id/file`) require native playback or authenticated fetch/blob handling rather than raw cookie-authenticated URLs.
- Android builds require JDK + Android SDK (via CI host or GitHub Actions `ubuntu-latest`); iOS builds and signing require macOS/Xcode or GitHub Actions `macos-latest` and remain deferred until Android is verified.
