# Chrome Web Store Listing & Compliance Metadata (`CHROMEWEBSTORE.md`)

Last Updated: 2026-12-19

## Store Listing Summary

- **Extension Name**: Gemini Web Auto-Pilot
- **Version**: 0.1.1
- **Category**: Productivity / Developer Tools
- **Short Description**: Auto-approves bilingual (CN/EN) tool permissions and advances Task Mode & Agent workflows across background Gemini tabs.

## Detailed Description (User-Benefit Oriented)

Keep multi-step tasks and connected tool workflows moving smoothly on Google Gemini without manually clicking repetitive permission cards.

- **Hands-Free Permission Approval**: Automatically approves tool and action prompts in both Chinese and English according to your chosen priority (`Always allow`, `Allow for this chat`, or `Allow once`).
- **Continuous Task & Research Execution**: Advances multi-step Task Mode plans, Deep Research confirmations, and interrupted responses automatically while protecting you from accidental clicks on destructive dialogs, editable forms, or manual takeover buttons.
- **Uninterrupted Multi-Tab Background Progress**: Keeps multiple open Gemini conversations progressing reliably in background tabs without stalling or losing track of each tab's independent status.
- **Instant Per-Tab & Global Controls**: Pause or resume any individual tab from the compact on-page status pill or manage all open Gemini tabs at once from the toolbar control panel.

## Single Purpose Statement

Automatically approves user-configured permission and continuation prompts on `https://gemini.google.com/*` so multi-step AI tasks can run across foreground and background tabs without manual interruption.

## Permissions Justification

| Permission / Host | Specific Justification for Chrome Web Store Review |
| :--- | :--- |
| `storage` | Saves the user's approval tier preference, toggle settings, custom button phrases, and active session tab status locally in the browser so preferences persist across sessions and background worker restarts. |
| `tabs` | Identifies open Gemini tabs, prevents Chrome Memory Saver from discarding active background Gemini task tabs (`autoDiscardable: false`), and displays per-tab approval counts and status in the extension popup. |
| `alarms` | Maintains periodic background wake checks so long-running Gemini tasks in background tabs continue advancing reliably without stalling. |
| `scripting` | Activates the assistant immediately on already-open `https://gemini.google.com/*` tabs when the user first installs or updates the extension, without forcing manual page reloads. |
| `https://gemini.google.com/*` | Required to detect and click tool permission and task continuation buttons on the Google Gemini web interface and display the optional on-page pause/resume control pill. |

## Privacy & Data Use Disclosure

- **Data Collection**: None. Zero personal data, chat content, prompts, identifiers, or telemetry are collected, transmitted, or shared.
- **Network Requests**: Zero external network requests. All settings and session counters remain strictly inside local browser storage (`chrome.storage.local` and `chrome.storage.session`).

## Version History

- **v0.1.1 (2026-12-19)**: Fixed extension ZIP archive root layout (`manifest.json` directly at archive root), added 16/48/128 PNG icons, added `chrome.storage.session` state persistence across service worker restarts, added automatic activation on already-open Gemini tabs upon installation, and aligned alarm intervals with Chrome 120+ standards.
- **v0.1.0 (2026-12-19)**: Initial Manifest V3 release with bilingual (CN/EN) permission approval, 4-layer anti-misclick guards, multi-tab background progression, Trusted-Types safe on-page HUD, and per-tab circuit breaker.
