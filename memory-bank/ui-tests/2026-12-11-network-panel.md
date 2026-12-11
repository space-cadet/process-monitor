# UI Test Session: Network panel
**Date:** 11 December 2026, IST
**URLs:** isolated preview :3457, isolated incident API :3458, running dashboard :3456
**Tester:** Codex / Playwright with Chrome

## Objective
Verify the new Overview network panel, failure states, incident details/downloads, keyboard behavior, and mobile layout. Preserve existing dashboard features and live monitoring history.

## Preconditions
- Browser opened against an isolated frontend preview.
- Existing dashboard APIs supplied other read-only system data.
- Network API responses were mocked for UI state tests.
- A separate temporary database supplied the end-to-end incident fixture; no test incident was added to production history.

## Steps and results
1. Healthy checks and empty incidents — PASS. Eight cards rendered and absence of records explained.
2. Disabled monitoring, stale data, empty samples, and API failure — PASS. Each has a distinct status. Refresh failure does not leave a green healthy badge.
3. DNS failure and recovery — PASS. Failed card and timestamped transitions shown.
4. Incident details — PASS. Dialog shows probe/diagnostic/history/process sections. Diagnostic strings are text, not interpreted HTML.
5. Keyboard dismissal — PASS. Escape closes the native dialog.
6. Incident download — PASS using isolated API and a real browser download. Generated JSON filename and attachment header verified.
7. Invalid incident filenames — PASS. Traversal, unrelated incident names, and missing records returned 404.
8. Desktop and 390px mobile layouts — PASS. Panel and dialog fit the viewport.
9. Live dashboard — PASS. New assets and APIs responded; the panel displayed a fresh healthy sample with eight checks while existing resource monitoring continued.
10. Timing labels — PASS after review. Ping uses actual average RTT/loss, DNS uses reply timing, HTTPS uses total response timing; fallback command duration is labeled explicitly.

## Console results
No browser JavaScript exceptions were observed. The deliberately mocked API-error case produced an expected HTTP 503. Live browsing produced only the existing missing favicon.ico 404, once per origin. No failed network-panel API requests occurred in live verification.

## Test tooling notes
The first preview download attempt used a mocked attachment and did not complete through the CLI session. Download verification was replaced with a real attachment from an isolated test server and passed. The early preview's missing incident API was expected before backend deployment. No production network interruption was used for testing.

## Backend validation
Both checkouts type-check. The installed candidate build, network-monitor tests (including incident-access assertions), and existing watchdog evidence/storage tests passed under the service's Node 22 runtime. Dashboard restarted with the tested build; monitor remained running.

## Screenshots
- `memory-bank/screenshots/2026-12-11-network-dashboard-live.png`
- `memory-bank/screenshots/2026-12-11-network-dashboard-mobile.png`

## Postconditions
Candidate changes deployed to Sage's running dashboard. Existing checkout differences preserved. No changes to DNS, VPN, proxy, or firewall settings. Source changes remain uncommitted.
