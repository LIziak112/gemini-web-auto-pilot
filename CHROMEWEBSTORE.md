# Chrome Web Store Listing & Compliance Metadata (`CHROMEWEBSTORE.md`)

Last Updated: 2026-12-19

## Store Listing Summary

- **Extension Name**: Gemini Web Auto-Pilot
- **Version**: 0.2.0
- **Category**: Productivity / Developer Tools
- **Short Description**: Auto-approves bilingual (CN/EN) tool permissions and advances Task Mode & Agent workflows across background Gemini tabs.

## Detailed Description (User-Benefit Oriented)

Keep multi-step tasks and connected tool workflows moving smoothly on Google Gemini without manually clicking repetitive permission cards.

- **Hands-Free Permission Approval**: Automatically approves tool and action prompts in both Chinese (Simplified & Traditional) and English according to your chosen priority (`Always allow`, `Allow for this chat`, or `Allow once`), including Custom Gem chats (`/gem/*`).
- **Continuous Task & Research Execution**: Advances multi-step Task Mode plans, Deep Research confirmations, and interrupted responses automatically while protecting you from accidental clicks on destructive dialogs, editable forms, hardware/payment prompts, or manual takeover buttons.
- **Uninterrupted Multi-Tab Background Progress**: Keeps multiple open Gemini conversations progressing reliably in background tabs via 3-tier adaptive polling without stalling or losing track of each tab's independent status.
- **Instant Per-Tab & Global Controls**: Pause or resume any individual tab from the compact on-page status pill or manage all open Gemini tabs at once from the toolbar control panel, with a strict global kill-switch override.

## Single Purpose Statement

Automatically approves user-configured permission and continuation prompts on `https://gemini.google.com/*` so multi-step AI tasks can run across foreground and background tabs without manual interruption.

## Permissions Justification

| Permission / Host | Specific Justification for Chrome Web Store Review |
| :--- | :--- |
| `storage` | Saves the user's approval tier preference, toggle settings, custom button phrases, and active session tab status locally in the browser so preferences persist across sessions and background worker restarts. |
| `alarms` | Maintains periodic background wake checks so long-running Gemini tasks in background tabs continue advancing reliably even after the MV3 service worker enters idle sleep. |
| `scripting` | Activates the assistant immediately on already-open `https://gemini.google.com/*` tabs when the user first installs or updates the extension, without forcing manual page reloads. |
| `https://gemini.google.com/*` | Required to detect and click tool permission and task continuation buttons on the Google Gemini web interface, protect active Gemini task tabs from premature discarding (`autoDiscardable`), and display the optional on-page pause/resume control pill. |

*(Note: Broad `"tabs"` permission is intentionally omitted in `v0.1.3+` to follow strict least-privilege standards and avoid browser-wide history warnings.)*

## Privacy & Data Use Disclosure

- **Data Collection**: None. Zero personal data, chat content, prompts, identifiers, or telemetry are collected, transmitted, or shared.
- **Network Requests**: Zero external network requests. All settings and session counters remain strictly inside local browser storage (`chrome.storage.local` and `chrome.storage.session`).

## Version History

- **v0.2.0 (2026-12-19)**: Clean modular rewrite & single-pass performance engine — decoupled lexical rules, single-pass `collectPageScanSnapshot` DOM snapshotter (~17x faster / -94% main-thread CPU on 150-turn conversations), streaming pure-text mutation bypass, dirty-generation `WAKE_TICK` O(1) short-circuit, token-aware lexical-closure bundler, Web Animations `getAnimations()` background enter-animation verification, Markdown prose vs. control-surface isolation, isolated single-tab resume from global-off state, paused-mode zero-overhead native `rAF` passthrough, and 51/51 regression & adversarial test suite.
- **v0.1.3 (2026-12-19)**: Full adversarial security & MV3 lifecycle hardening — removed broad `"tabs"` permission, added Custom Gem (`/gem/*`) route support, upgraded flat-tree `checkVisibility` + `inert`/closing-animation/modal-backdrop barriers while preserving frame-0 hidden enter-animation unfreezing, unpruned `<input-area>` `Stop` button detection, eliminated code-block false quota trips, hardened Traditional Chinese & typographic-quote guards, prevented Angular Zone.js macrotask overhead & rescued `visible -> hidden` in-flight `rAF` callbacks, added zombie content-script self-destruction on extension update, enforced strict global kill-switch semantics, added 6-turn cyclic fingerprint loop detection, and introduced 3-tier adaptive SW polling (`1.5s -> 10s -> sleep`).
- **v0.1.2 (2026-12-19)**: Added 3 Chrome background-tab freeze breakers (MAIN-world hidden `rAF` fallback, frozen CSS enter-animation `opacity: 0` tolerance, and unthrottled SW `WAKE_TICK` pulse).
- **v0.1.1 (2026-12-19)**: Fixed extension ZIP archive root layout (`manifest.json` directly at archive root), added 16/48/128 PNG icons, added `chrome.storage.session` state persistence across service worker restarts, added automatic activation on already-open Gemini tabs upon installation, and aligned alarm intervals with Chrome 120+ standards.
- **v0.1.0 (2026-12-19)**: Initial Manifest V3 release with bilingual (CN/EN) permission approval, 4-layer anti-misclick guards, multi-tab background progression, Trusted-Types safe on-page HUD, and per-tab circuit breaker.
