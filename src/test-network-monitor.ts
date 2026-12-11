import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TimeSeriesDB } from './storage/TimeSeriesDB.js';
import { NetworkFailureMonitor, NetworkHealthStore, runCommand, evaluateProbes, type Runner } from './core/NetworkFailureMonitor.js';

const dir = mkdtempSync(join(tmpdir(), 'procmon-network-test-'));
const dbPath = join(dir, 'monitor.db');
let db = new TimeSeriesDB(dbPath);
let failDns = false;
let failHttps = false;
let diagnosticRuns = 0;
const runner: Runner = async (file, args) => {
  let output = '';
  let ok = true;
  if (file.endsWith('/route')) output = 'gateway: 192.168.0.1';
  if (file.endsWith('/dig')) output = failDns && args.includes('+tcp') ? 'status: REFUSED' : 'status: NOERROR\nwww.apple.com. 60 IN A 1.2.3.4';
  if (file.endsWith('/dscacheutil')) output = 'ip_address: 1.2.3.4';
  if (file.endsWith('/curl')) { output = failHttps ? '000 0 0 0 0' : '200 0.01 0.02 0.03 0.04'; ok = !failHttps; }
  if (file.endsWith('/scutil') && args[0] === '--dns') diagnosticRuns++;
  // Simulate blocked ICMP even when HTTPS works: should not trigger an outage.
  if (file.endsWith('/ping')) ok = false;
  return { ok, output, durationMs: 1 };
};
try {
  const store = new NetworkHealthStore(db, dbPath);
  const monitor = new NetworkFailureMonitor(store, runner);
  const healthy = await monitor.collect();
  assert.equal(healthy.status, 'healthy');
  assert.equal(healthy.transition, null);
  assert.equal(diagnosticRuns, 0);
  assert.deepEqual(evaluateProbes({ ...healthy.probes, https6: { ok: false, output: '', durationMs: 1 } }), []);
  failDns = true;
  const failed = await monitor.collect();
  assert.equal(failed.transition, 'failure');
  assert.deepEqual(failed.failures, ['dnsTcp']);
  assert.ok(failed.incidentPath);
  assert.equal(store.listIncidents().length, 1);
  const incidentName = store.listIncidents()[0].name;
  assert.equal((store.getIncident(incidentName) as any).kind, 'network-failure');
  assert.equal(store.getIncident('../monitor.db'), null);
  assert.equal(store.getIncident('incident-123.json'), null);
  assert.equal(store.getIncident('network-0.json'), null);
  assert.equal(statSync(failed.incidentPath!).mode & 0o777, 0o600);
  const bundle = JSON.parse(readFileSync(failed.incidentPath!, 'utf8'));
  assert.equal(bundle.kind, 'network-failure');
  assert.equal(bundle.diagnostics.resolvers.ok, true);
  assert.equal(bundle.networkHistory.length, 1);
  assert.equal((await monitor.collect()).transition, null);
  assert.equal(diagnosticRuns, 1);
  failDns = false;
  assert.equal((await monitor.collect()).transition, 'recovered');
  failHttps = true;
  assert.deepEqual((await monitor.collect()).failures, ['https']);
  assert.equal(store.recent(NaN, NaN).length, 5);
  db.close();
  db = new TimeSeriesDB(dbPath);
  const reopened = new NetworkHealthStore(db, dbPath);
  assert.equal(reopened.latest()?.status, 'degraded');
  assert.equal(reopened.recent().length, 5);
  const timed = await runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 80);
  assert.equal(timed.ok, false);
  assert.equal(timed.error, 'timeout');
  console.log('NETWORK_MONITOR_TESTS_OK');
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
