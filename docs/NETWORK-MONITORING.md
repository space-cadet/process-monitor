# Network failure monitoring

On macOS, the monitor checks connectivity during each existing sampling cycle (currently every 30 seconds on Sage's Mac). Set `networkMonitoringEnabled` to `false` in `~/.procmon/config.json` and restart the monitor to disable it. It does not change DNS, proxy, firewall, or VPN settings.

The checks record:

- Two ping attempts each to the Wi-Fi router and `1.1.1.1`.
- System name resolution for `www.apple.com` through `dscacheutil`.
- UDP and TCP DNS requests for that name through `dig`'s default resolver.
- HTTPS requests to `www.apple.com` over IPv4 and IPv6, with DNS, connection, TLS, and total timings.
- An HTTPS request to `1.1.1.1` without a name lookup, to help separate DNS failure from connection failure.

These checks send a small amount of traffic to Apple and Cloudflare. HTTPS response bodies are discarded. `dig` and the system resolver can select different resolvers on macOS, so their results are recorded separately. Cached system name lookups can succeed even when fresh DNS queries fail.

A sample is marked `degraded` if a DNS check fails or both named HTTPS checks fail. Ping failures and unavailable IPv6 are allowed when the other checks pass. A test website or network policy can fail checks while other connections still work. Stalls between samples can be missed.

Commands have timeouts and output limits, and run concurrently after the Wi-Fi route lookup. Healthy checks generally finish in under a second on this Mac. The monitor prevents overlapping ticks and runs without sudo.

## Stored history and incidents

Results are stored in `network_checks` in the existing `~/.procmon/monitor.db`, independently of the battery/process logging switches. History is limited to seven days and 20,000 samples. Each sample contains its start timestamp, probe durations, results, failure names, and any failure/recovery transition.

At the beginning of a degraded period, the monitor writes a local JSON incident under `~/.procmon/incidents/network-<timestamp>.json`. If failure continues, another bundle is written at most once every five minutes. A recovery is recorded in the history and log. Restarting the service while degraded can generate an immediate fresh bundle.

An incident contains the failing sample, up to 120 preceding network samples, up to 60 recent resource samples, up to 25 process summaries, and bounded diagnostic output for:

- DNS resolvers, effective proxy settings, configured Wi-Fi DNS, and automatic proxy discovery.
- VPN service state and active network information.
- Route to the public test address, Wi-Fi interface addresses, and interface counters.
- Installed system extensions.

Files are written atomically with mode `0600`. The newest 100 network incident files are retained; other incident bundles are unchanged. Diagnostics include local network addresses and installed-extension names. Packet contents, arbitrary web requests, credentials, process arguments, and browser history are excluded.

## Reading the results

With the dashboard running:

```sh
curl -s 'http://127.0.0.1:3456/api/network-health?minutes=60'
```

The read-only endpoint returns `latest` and up to 120 recent `samples`, oldest first. The minutes parameter is clamped to 1–10,080. The latest sample can contain `incidentPath` when that sample produced a bundle. Failure and recovery transitions are also logged with a `[Network]` prefix.

The Overview panel shows these records. Network alerts stay local.

## Validation

Build with the same Node major version as the running service, then run:

```sh
pnpm build
pnpm test:network
pnpm test:watchdog
pnpm test:watchdog-storage
```

Tests use a temporary database and simulated command results for DNS refusal, simultaneous HTTPS failure, recovery, blocked ICMP, IPv6 unavailability, duplicate suppression, incident contents and permissions, persistence across reopen, and command timeouts. A separate smoke test checks the real connection.


## Dashboard panel

The Overview tab includes Network checks, with a current status, the last check time, eight probe cards, recent failure/recovery transitions, and recorded network incidents. Results refresh every five seconds while the page is visible. Checks still run on the monitor's sampling interval. Stale samples and API errors are shown explicitly; disabled monitoring and an empty history have separate messages.

Ping cards show the measured average round-trip time and packet loss. DNS cards show reported query time, and HTTPS cards show response time. When those measurements are unavailable, the panel labels the command runtime as “Check took”.

View incident opens an accessible dialog with probe results, network diagnostics, and recent resource/process context. Download incident JSON saves the local record. Network incident listing and retrieval are read-only:

- `GET /api/network-incidents` lists up to 100 retained files, newest first.
- `GET /api/network-incident?name=network-<timestamp>.json` returns a specific record.
- Add `&download=1` for an attachment.

Only generated network filenames are accepted. Non-files, symlinks, missing files, malformed records, and files larger than 2 MB are rejected. Incident contents are displayed as plain text.

The panel was tested in a browser for healthy, degraded, recovered, stale, disabled, empty, and API-error states; incident details; keyboard dismissal; JSON download; and desktop/mobile layout. A separate database supplied the test incident. The deployed dashboard was also checked with live monitoring data.
