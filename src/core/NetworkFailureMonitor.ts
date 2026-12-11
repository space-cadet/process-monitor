import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync, renameSync, readdirSync, unlinkSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TimeSeriesDB } from '../storage/TimeSeriesDB.js';

export interface CommandResult { ok: boolean; output: string; durationMs: number; error?: string; }
export type Runner = (file: string, args: string[], timeoutMs?: number) => Promise<CommandResult>;
export interface NetworkSample {
  timestamp: number; status: 'healthy' | 'degraded'; failures: string[];
  probes: Record<string, CommandResult>; gateway: string | null;
  transition: 'failure' | 'recovered' | null; incidentPath?: string;
}

// Commands never use a shell; output and running time are bounded.
export const runCommand: Runner = (file, args, timeoutMs = 4000) => new Promise(resolve => {
  const start = Date.now();
  execFile(file, args, { timeout: timeoutMs, maxBuffer: 128 * 1024, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }, (error, stdout, stderr) => {
    resolve({ ok: !error, output: String(stdout || '').slice(0, 12000), durationMs: Date.now() - start,
      ...(error ? { error: error.killed ? 'timeout' : String(stderr || error.message).slice(0, 300) } : {}) });
  });
});

export function evaluateProbes(probes: Record<string, CommandResult>): string[] {
  const failures: string[] = [];
  for (const key of ['systemDns', 'dnsUdp', 'dnsTcp']) if (!probes[key]?.ok) failures.push(key);
  // ICMP may be blocked; IPv6 may be unavailable. Neither alone establishes an outage.
  if (!probes.https4?.ok && !probes.https6?.ok) failures.push('https');
  return failures;
}

export class NetworkHealthStore {
  constructor(private db: TimeSeriesDB, private dbPath: string) {
    db.db.exec(`CREATE TABLE IF NOT EXISTS network_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER NOT NULL,
      status TEXT NOT NULL, transition TEXT, sample_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_network_checks_time ON network_checks(timestamp);`);
  }
  latest(): NetworkSample | null {
    const row = this.db.db.prepare('SELECT sample_json FROM network_checks ORDER BY id DESC LIMIT 1').get() as any;
    return row ? JSON.parse(row.sample_json) : null;
  }
  recent(minutes = 60, limit = 120): NetworkSample[] {
    const span = Math.min(10080, Math.max(1, Number(minutes) || 60));
    const count = Math.min(240, Math.max(1, Number(limit) || 120));
    return (this.db.db.prepare('SELECT sample_json FROM network_checks WHERE timestamp >= ? ORDER BY id DESC LIMIT ?')
      .all(Date.now() - span * 60000, count) as any[]).map(row => JSON.parse(row.sample_json)).reverse();
  }
  save(sample: NetworkSample): void {
    this.db.db.transaction(() => {
      this.db.db.prepare('INSERT INTO network_checks (timestamp,status,transition,sample_json) VALUES (?,?,?,?)')
        .run(sample.timestamp, sample.status, sample.transition, JSON.stringify(sample));
      this.db.db.prepare('DELETE FROM network_checks WHERE timestamp < ? OR id <= (SELECT COALESCE(MAX(id),0)-20000 FROM network_checks)')
        .run(Date.now() - 7 * 86400000);
    })();
  }
  listIncidents(): { name: string; timestamp: number; sizeBytes: number }[] {
    const dir = join(dirname(this.dbPath.replace(/^~/, process.env.HOME || '')), 'incidents');
    try {
      return readdirSync(dir).filter(name => /^network-\d+\.json$/.test(name)).map(name => {
        try {
          const stats = lstatSync(join(dir, name));
          const timestamp = Number(name.slice(8, -5));
          return stats.isFile() && Number.isFinite(timestamp) ? { name, timestamp, sizeBytes: stats.size } : null;
        } catch { return null; }
      }).filter((item): item is { name: string; timestamp: number; sizeBytes: number } => item !== null)
        .sort((a, b) => b.timestamp - a.timestamp).slice(0, 100);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  getIncident(name: string): unknown | null {
    if (!/^network-\d+\.json$/.test(name)) return null;
    const file = join(dirname(this.dbPath.replace(/^~/, process.env.HOME || '')), 'incidents', name);
    try {
      const stats = lstatSync(file);
      if (!stats.isFile() || stats.size > 2 * 1024 * 1024) return null;
      const data = JSON.parse(readFileSync(file, 'utf8'));
      return data.kind === 'network-failure' ? data : null;
    } catch { return null; }
  }
  incident(sample: NetworkSample, diagnostics: Record<string, CommandResult>): string {
    const root = dirname(this.dbPath.replace(/^~/, process.env.HOME || ''));
    const dir = join(root, 'incidents');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `network-${sample.timestamp}.json`);
    const temp = `${file}.${process.pid}.tmp`;
    const payload = { schemaVersion: 1, kind: 'network-failure', timestampUtc: new Date(sample.timestamp).toISOString(),
      sample, diagnostics, networkHistory: this.recent(60, 120), resourceHistory: this.db.getSnapshotHistory(30).slice(-60),
      processes: this.db.getLatestProcesses(25).map((p: any) => ({ pid: p.pid, name: p.name, cpuPercent: p.cpuPercent ?? p.cpu_percent, rssMB: p.rssMB ?? p.rss_mb })),
      note: 'Packet contents, browser history, credentials, and process arguments are excluded.' };
    writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
    renameSync(temp, file);
    // Bound only this feature's own bundles; leave other incident files alone.
    const files = readdirSync(dir).filter(name => /^network-\d+\.json$/.test(name)).sort();
    for (const name of files.slice(0, Math.max(0, files.length - 100))) unlinkSync(join(dir, name));
    return file;
  }
}

export class NetworkFailureMonitor {
  private previous: NetworkSample | null;
  private lastIncidentAt = 0;
  constructor(private store: NetworkHealthStore, private run: Runner = runCommand) {
    this.previous = store.latest();
  }
  async collect(): Promise<NetworkSample> {
    const timestamp = Date.now();
    const route = await this.run('/sbin/route', ['-n', 'get', '-ifscope', 'en0', 'default']);
    const gateway = route.output.match(/gateway:\s*(\d+\.\d+\.\d+\.\d+)/)?.[1] || null;
    const https = async (family: string): Promise<CommandResult> => {
      const r = await this.run('/usr/bin/curl', [family, '-sS', '-I', '--max-time', '5', '-o', '/dev/null', '-w', '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_total}', 'https://www.apple.com'], 6000);
      return { ...r, ok: r.ok && /^[23]\d\d\s/.test(r.output) };
    };
    const dns = async (tcp: boolean): Promise<CommandResult> => {
      const r = await this.run('/usr/bin/dig', [...(tcp ? ['+tcp'] : []), '+time=2', '+tries=1', 'www.apple.com', 'A']);
      return { ...r, ok: r.ok && /status: NOERROR/.test(r.output) && /\sIN\s+A\s+\d/.test(r.output) };
    };
    const names = ['routerPing', 'internetPing', 'systemDns', 'dnsUdp', 'dnsTcp', 'https4', 'https6', 'httpsDirect'];
    const values = await Promise.all([
      gateway ? this.run('/sbin/ping', ['-n', '-c', '2', '-i', '0.3', '-W', '1000', gateway]) : Promise.resolve({ ok: false, output: '', durationMs: 0, error: 'No IPv4 Wi-Fi gateway' }),
      this.run('/sbin/ping', ['-n', '-c', '2', '-i', '0.3', '-W', '1000', '1.1.1.1']),
      this.run('/usr/bin/dscacheutil', ['-q', 'host', '-a', 'name', 'www.apple.com']).then(r => ({ ...r, ok: r.ok && /ip(?:v6)?_address:/.test(r.output) })),
      dns(false), dns(true), https('-4'), https('-6'),
      this.run('/usr/bin/curl', ['-4', '-sS', '--max-time', '5', '-o', '/dev/null', '-w', '%{http_code} %{time_connect} %{time_appconnect} %{time_total}', 'https://1.1.1.1/cdn-cgi/trace'], 6000).then(r => ({ ...r, ok: r.ok && /^[23]\d\d\s/.test(r.output) })),
    ]);
    const probes = Object.fromEntries(names.map((name, i) => [name, values[i]]));
    const failures = evaluateProbes(probes);
    const status = failures.length ? 'degraded' : 'healthy';
    const transition = status !== this.previous?.status ? (status === 'degraded' ? 'failure' : this.previous ? 'recovered' : null) : null;
    const sample: NetworkSample = { timestamp, status, failures, gateway, probes, transition };
    if (transition === 'failure' || (status === 'degraded' && timestamp - this.lastIncidentAt >= 300000)) {
      const diagnostics = await this.diagnostics();
      try { sample.incidentPath = this.store.incident(sample, diagnostics); this.lastIncidentAt = timestamp; }
      catch (error) { console.error('[Network] Incident capture failed:', error); }
    }
    this.store.save(sample);
    if (transition) console.warn(`[Network] ${transition}: ${failures.join(', ') || 'checks passed'}${sample.incidentPath ? `; incident=${sample.incidentPath}` : ''}`);
    this.previous = sample;
    return sample;
  }
  private async diagnostics(): Promise<Record<string, CommandResult>> {
    const commands: [string, string, string[]][] = [
      ['resolvers', '/usr/sbin/scutil', ['--dns']], ['proxy', '/usr/sbin/scutil', ['--proxy']],
      ['vpn', '/usr/sbin/scutil', ['--nc', 'list']], ['network', '/usr/sbin/scutil', ['--nwi']],
      ['route', '/sbin/route', ['-n', 'get', '1.1.1.1']], ['wifi', '/sbin/ifconfig', ['en0']],
      ['counters', '/usr/sbin/netstat', ['-ibn', '-I', 'en0']], ['extensions', '/usr/bin/systemextensionsctl', ['list']],
      ['wifiDns', '/usr/sbin/networksetup', ['-getdnsservers', 'Wi-Fi']],
      ['proxyDiscovery', '/usr/sbin/networksetup', ['-getproxyautodiscovery', 'Wi-Fi']],
    ];
    const results = await Promise.all(commands.map(([, file, args]) => this.run(file, args)));
    return Object.fromEntries(commands.map(([name], i) => [name, results[i]]));
  }
}
