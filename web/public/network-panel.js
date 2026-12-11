(() => {
  'use strict';
  const el = id => document.getElementById(id);
  if (!el('networkHealthPanel')) return;
  const labels = { routerPing: 'Router ping', internetPing: 'Internet ping', systemDns: 'System DNS', dnsUdp: 'DNS · UDP', dnsTcp: 'DNS · TCP', https4: 'HTTPS · IPv4', https6: 'HTTPS · IPv6', httpsDirect: 'HTTPS · direct IP', https: 'HTTPS' };
  let busy = false, lastData = null, renderedTimestamp = null, incidentKey = null, incidentRequest = 0;
  const node = (tag, text, className) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (className) n.className = className; return n; };
  const time = value => new Date(value).toLocaleString();
  const failureNames = sample => (sample.failures || []).map(name => labels[name] || name).join(', ');
  async function get(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try { const response = await fetch(url, { signal: controller.signal, cache: 'no-store' }); if (!response.ok) throw new Error(`Request failed (${response.status})`); return await response.json(); }
    finally { clearTimeout(timer); }
  }
  function updateStatus() {
    const sample = lastData?.latest;
    const status = el('networkHealthStatus');
    const interval = Number(lastData?.sampleIntervalSeconds) || 30;
    el('networkCheckInterval').textContent = interval;
    if (lastData?.enabled === false) { status.textContent = 'Monitoring off'; status.dataset.state = 'off'; }
    else if (!sample) { status.textContent = 'Waiting for first check'; status.dataset.state = 'waiting'; }
    else {
      const stale = Date.now() - sample.timestamp > Math.max(90000, interval * 3000);
      status.textContent = stale ? 'Checks are stale' : sample.status === 'healthy' ? 'All checks healthy' : 'Checks need attention';
      status.dataset.state = stale ? 'stale' : sample.status;
    }
    el('networkHealthUpdated').textContent = sample ? `Last checked ${time(sample.timestamp)}` : 'No network samples recorded yet.';
  }
  function timing(key, probe) {
    const output = probe.output || '';
    if (key.endsWith('Ping')) {
      const rtt = output.match(/round-trip min\/avg\/max\/stddev = [\d.]+\/([\d.]+)/);
      const loss = output.match(/([\d.]+)% packet loss/);
      if (rtt) return `Average ${Number(rtt[1]).toFixed(1)} ms${loss ? ` · ${loss[1]}% loss` : ''}`;
    }
    if (key === 'dnsUdp' || key === 'dnsTcp') {
      const query = output.match(/Query time: (\d+) msec/);
      if (query) return `DNS reply ${query[1]} ms`;
    }
    if (key.startsWith('https') && probe.ok) {
      const parts = output.trim().split(/\s+/);
      const seconds = Number(parts[parts.length - 1]);
      if (parts.length > 1 && Number.isFinite(seconds)) return `Response ${Math.round(seconds * 1000)} ms`;
    }
    return `Check took ${Math.round(probe.durationMs)} ms`;
  }
  function renderHealth(data) {
    lastData = data; updateStatus();
    const sample = data.latest;
    if (sample?.timestamp === renderedTimestamp) return;
    renderedTimestamp = sample?.timestamp;
    const grid = el('networkProbeGrid'); grid.replaceChildren();
    for (const [key, label] of Object.entries(labels)) {
      if (key === 'https') continue;
      const probe = sample?.probes?.[key];
      const card = node('div', null, 'network-probe');
      card.append(node('h3', label));
      const result = node('div', probe ? (probe.ok ? 'Passed' : 'Not passed') : 'No result', 'network-probe-result');
      if (probe) result.dataset.ok = String(probe.ok);
      card.append(result);
      if (probe) card.append(node('p', `${timing(key, probe)}${probe.error ? ` · ${probe.error}` : ''}`, 'network-muted'));
      grid.append(card);
    }
    const events = [...(data.samples || [])].filter(row => row.transition).reverse();
    const container = el('networkEvents'); container.replaceChildren();
    if (!events.length) container.append(node('p', 'No failures or recoveries recorded in the last hour.', 'network-muted'));
    for (const event of events.slice(0, 20)) {
      const row = node('div', null, 'network-record');
      row.append(node('p', `${event.transition === 'failure' ? 'Failure' : 'Recovered'} · ${time(event.timestamp)}${event.failures?.length ? ` · ${failureNames(event)}` : ''}`));
      container.append(row);
    }
  }
  function renderIncidents(items) {
    const key = JSON.stringify(items);
    if (key === incidentKey) return;
    incidentKey = key;
    const container = el('networkIncidents'); container.replaceChildren();
    if (!items.length) container.append(node('p', 'No incidents recorded yet. Incidents appear here when a check fails.', 'network-muted'));
    for (const item of items) {
      const row = node('div', null, 'network-record');
      row.append(node('p', `${time(item.timestamp)} · ${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`));
      const button = node('button', 'View incident', 'panel-btn'); button.type = 'button';
      button.setAttribute('aria-label', `View network incident from ${time(item.timestamp)}`);
      button.addEventListener('click', () => openIncident(item)); row.append(button); container.append(row);
    }
  }
  async function openIncident(item) {
    const request = ++incidentRequest;
    const dialog = el('networkIncidentDialog');
    el('networkIncidentTitle').textContent = `Network incident · ${time(item.timestamp)}`;
    el('networkIncidentSummary').textContent = 'Loading incident…';
    el('networkIncidentDetails').replaceChildren(); el('networkIncidentDownload').hidden = true;
    dialog.showModal();
    try {
      const incident = await get(`/api/network-incident?name=${encodeURIComponent(item.name)}`);
      if (!dialog.open || request !== incidentRequest) return;
      el('networkIncidentSummary').textContent = `Failed checks: ${failureNames(incident.sample || {}) || 'See probe results'}.`;
      const download = el('networkIncidentDownload');
      download.href = `/api/network-incident?name=${encodeURIComponent(item.name)}&download=1`;
      download.download = item.name; download.hidden = false;
      for (const [title, value] of [['Probe results', incident.sample?.probes], ['Network settings & diagnostics', incident.diagnostics], ['Recent network checks', incident.networkHistory], ['Resource history', incident.resourceHistory], ['Process summaries', incident.processes]]) {
        const details = node('details'); details.append(node('summary', title), node('pre', JSON.stringify(value ?? {}, null, 2))); el('networkIncidentDetails').append(details);
      }
    } catch (error) { if (request !== incidentRequest || !dialog.open) return; el('networkIncidentSummary').textContent = `Unable to load this incident. ${error.message}. Close this window and try again.`; }
  }
  async function refresh() {
    if (busy) return;
    busy = true; el('networkRefresh').disabled = true; el('networkHealthPanel').setAttribute('aria-busy', 'true');
    try {
      const [health, incidents] = await Promise.allSettled([get('/api/network-health?minutes=60'), get('/api/network-incidents')]);
      el('networkHealthError').hidden = health.status === 'fulfilled';
      if (health.status === 'fulfilled') renderHealth(health.value);
      else { el('networkHealthStatus').textContent = 'Status unavailable'; el('networkHealthStatus').dataset.state = 'error'; el('networkHealthError').textContent = 'Unable to refresh network checks. The results below may be old. Use Refresh checks to try again.'; }
      el('networkIncidentError').hidden = incidents.status === 'fulfilled';
      if (incidents.status === 'fulfilled') renderIncidents(incidents.value.incidents || []);
      else el('networkIncidentError').textContent = 'Unable to load recorded incidents. Use Refresh checks to try again.';
    } finally { busy = false; el('networkRefresh').disabled = false; el('networkHealthPanel').removeAttribute('aria-busy'); }
  }
  el('networkRefresh').addEventListener('click', refresh);
  el('networkIncidentClose').addEventListener('click', () => el('networkIncidentDialog').close());
  refresh(); setInterval(() => { if (!document.hidden) refresh(); }, 5000);
})();
