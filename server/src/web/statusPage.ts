/**
 * The status page: one static HTML document that polls GET /api/status every 30 s and renders it.
 * No build step and no external assets, so it works on a LAN with no internet.
 */
export const STATUS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Inflatables wind guard</title>
<style>
  :root { color-scheme: light dark; --ok: #1a7f37; --warn: #9a6700; --bad: #cf222e; --muted: #6e7781; }
  body { font: 15px/1.45 system-ui, sans-serif; max-width: 860px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 1.3rem; margin: 0 0 12px; }
  h2 { font-size: 1rem; margin: 20px 0 6px; }
  .banner { background: #fff8c5; color: #3b2f00; border: 1px solid #d4a72c; padding: 8px 12px; border-radius: 6px; margin-bottom: 12px; }
  .banner[hidden] { display: none; }
  .hero { display: flex; gap: 16px; align-items: baseline; flex-wrap: wrap; }
  .state { font-size: 1.8rem; font-weight: 700; }
  .on { color: var(--ok); } .off { color: var(--bad); } .unknown { color: var(--warn); }
  .muted { color: var(--muted); }
  .err { color: var(--bad); }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid #8884; vertical-align: top; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .over { color: var(--bad); font-weight: 600; }
  ul { margin: 4px 0; padding-left: 20px; }
</style>
</head>
<body>
<div class="banner" id="dry" hidden><strong>Dry run:</strong> the server decides and logs, but sends no commands to the outlet.</div>
<h1>Inflatables wind guard</h1>
<div class="hero"><span class="state" id="state">…</span><span id="sub" class="muted"></span></div>
<ul id="reasons"></ul>
<div id="errors"></div>

<h2>Wind vs thresholds</h2>
<div id="wind"></div>

<h2>Coming hours (forecast max per hour, mph)</h2>
<table><thead><tr><th>Hour</th><th class="num">Gust</th><th class="num">Sustained</th></tr></thead><tbody id="forecast"></tbody></table>

<h2>Schedule and data</h2>
<div id="meta"></div>

<h2>Recent decisions</h2>
<table><thead><tr><th>When</th><th>Trigger</th><th>Wind</th><th>Action</th><th>Why</th></tr></thead><tbody id="log"></tbody></table>

<p class="muted">Data from <code>/api/status</code>, refreshed every 30 s. <span id="updated"></span></p>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (s) => (s ? new Date(s).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '—');
const mph = (v) => (v === null || v === undefined ? '—' : Math.round(v));
const ago = (s, now) => (s ? Math.round((new Date(now) - new Date(s)) / 60000) + ' min ago' : 'never');

function render(s) {
  $('dry').hidden = !s.dryRun;
  const st = s.outlet.on === null ? ['unknown', 'Outlet state unknown'] : s.outlet.on ? ['on', 'Outlet ON'] : ['off', 'Outlet OFF'];
  $('state').className = 'state ' + st[0];
  $('state').textContent = st[1];
  const zone = s.outlet.zone ? esc(s.outlet.zone.name) : 'zone not resolved yet';
  const change = s.outlet.lastChange
    ? ' · turned ' + (s.outlet.lastChange.on ? 'on' : 'off') + ' ' + time(s.outlet.lastChange.at) + ' by ' + (s.outlet.lastChange.by === 'server' ? 'this server' : 'the Lutron schedule, app or a remote')
    : '';
  const hold = s.decision && s.decision.hold ? ' · held off by the server since ' + time(s.decision.hold.since) : '';
  $('sub').innerHTML = zone + change + hold;
  $('reasons').innerHTML = s.decision ? s.decision.reasons.map((r) => '<li>' + esc(r) + '</li>').join('') : '<li>No decision yet</li>';
  const errs = [];
  if (s.outlet.error) errs.push('Bridge: ' + s.outlet.error);
  if (s.weather.error) errs.push('Weather: ' + s.weather.error);
  if (s.schedule.error) errs.push('Lutron schedule: ' + s.schedule.error + (s.schedule.readAt ? ' (using the one read ' + time(s.schedule.readAt) + ')' : ' (the outlet will not be turned back on until it can be read)'));
  // Each message says what a restart would lose (service/stateStore.ts).
  if (s.stateError) errs.push('Saved state: ' + s.stateError);
  $('errors').innerHTML = errs.map((e) => '<p class="err">' + esc(e) + '</p>').join('');

  const t = s.thresholds;
  const d = s.decision || {};
  // Whether a value reaches a shutoff threshold comes from the server (gustOver / sustainedOver).
  const cls = (over) => (over ? 'over' : '');
  $('wind').innerHTML =
    '<table><tr><th></th><th class="num">Max next ' + t.lookaheadMinutes + ' min</th><th class="num">Off at</th><th class="num">Max next ' + t.restoreLookaheadMinutes + ' min</th><th class="num">Back on below</th></tr>' +
    '<tr><td>Gust</td><td class="num ' + cls(d.gustOver) + '">' + mph(d.gustMph) + '</td><td class="num">' + t.offGustMph + '</td><td class="num">' + mph(d.restoreGustMph) + '</td><td class="num">' + t.onGustMph + '</td></tr>' +
    '<tr><td>Sustained</td><td class="num ' + cls(d.sustainedOver) + '">' + mph(d.sustainedMph) + '</td><td class="num">' + t.offSustainedMph + '</td><td class="num">' + mph(d.restoreSustainedMph) + '</td><td class="num">' + t.onSustainedMph + '</td></tr></table>' +
    '<p class="muted">Off: looks ' + t.lookaheadMinutes + ' min ahead; back on: looks ' + t.restoreLookaheadMinutes + ' min ahead; stays off at least ' + t.minOffMinutes + ' min. Assessment: <strong>' + esc(d.assessment || '—') + '</strong></p>' +
    (s.weather.alerts && s.weather.alerts.length
      ? '<p class="over">NWS: ' + s.weather.alerts.map((a) => esc(a.event) + ' ' + time(a.onset) + ' – ' + time(a.ends)).join('; ') + '</p>'
      : '<p class="muted">NWS wind alerts: ' + (s.weather.alerts === null ? 'unknown' : 'none') + '</p>');

  $('forecast').innerHTML = s.forecast
    .map((f) => '<tr><td>' + time(f.start) + '</td><td class="num ' + cls(f.gustOver) + '">' + mph(f.gustMph) + '</td><td class="num ' + cls(f.sustainedOver) + '">' + mph(f.sustainedMph) + '</td></tr>')
    .join('');

  const m = s.weather.measured;
  const n = s.weather.nearby;
  $('meta').innerHTML =
    '<p>Lutron schedule window (read from the bridge): ' + (s.schedule.open ? 'open' + (s.schedule.closesAt ? ', closes ' + time(s.schedule.closesAt) : '') : 'closed' + (s.schedule.opensAt ? ', opens ' + time(s.schedule.opensAt) : ', and no event turns the outlet on')) + '</p>' +
    (s.schedule.events.length
      ? '<p class="muted">Lutron events for this outlet: ' + s.schedule.events.map((e) => esc(e.name) + ' (' + (e.on ? 'on' : 'off') + ')').join(', ') + '</p>'
      : '') +
    (s.schedule.serverOn.at ? '<p class="muted">This server also turns the outlet on at ' + esc(s.schedule.serverOn.at) + ' unless it is windy' + (s.schedule.serverOn.next ? '; next ' + time(s.schedule.serverOn.next) : '') + '</p>' : '') +
    (s.schedule.ignored.length ? '<p class="muted">Ignored Lutron events: ' + s.schedule.ignored.map(esc).join(', ') + '</p>' : '') +
    '<p>Weather: ' + esc(s.weather.source || 'none yet') + ', fetched ' + ago(s.weather.fetchedAt, s.now) + '; forecast issued ' + ago(s.weather.forecastIssuedAt, s.now) +
    '</p>' +
    (s.weather.skipped && s.weather.skipped.length ? '<p class="err">Skipped forecast sources: ' + s.weather.skipped.map(esc).join('; ') + '</p>' : '') +
    '<p>Measured at the station: ' +
    (m && (m.sustainedMph !== null || m.gustMph !== null)
      ? 'sustained ' + (m.sustainedMph === null ? 'not reported' : mph(m.sustainedMph) + ' mph') +
        ', gust ' + (m.gustMph === null ? 'not reported' : mph(m.gustMph) + ' mph') + ', ' + ago(m.at, s.now)
      : 'none') +
    '</p>' +
    (s.weather.measuredNote ? '<p class="muted">' + esc(s.weather.measuredNote) + '</p>' : '') +
    '<p>Nearby home weather stations: ' +
    (n
      ? n.percentile + 'th percentile of ' + n.stations.length + ' within ' + n.radiusMiles + ' mi: sustained ' + (n.sustainedMph === null ? 'not reported' : mph(n.sustainedMph) + ' mph') +
        ', gust ' + (n.gustMph === null ? 'not reported' : mph(n.gustMph) + ' mph') + ', oldest report ' + ago(n.at, s.now)
      : 'none') +
    '</p>' +
    (n ? '<p class="muted">' + n.stations.map((st) => esc(st.call) + ' ' + st.distanceMiles + ' mi: ' + mph(st.sustainedMph) + '/' + mph(st.gustMph)).join('; ') + ' (sustained/gust mph)</p>' : '') +
    (s.weather.nearbyNote ? '<p class="muted">' + esc(s.weather.nearbyNote) + '</p>' : '');

  $('log').innerHTML = s.log.length
    ? s.log.map((e) => '<tr><td>' + time(e.at) + '</td><td>' + esc(e.trigger) + '</td><td>' + (e.assessment ? esc(e.assessment) + ' (' + mph(e.gustMph) + '/' + mph(e.sustainedMph) + ')' : '—') + '</td><td>' +
        (e.command ? (e.sent ? 'turned ' + e.command : e.error ? '<span class="err">failed to turn ' + e.command + '</span>' : 'would turn ' + e.command + ' (dry run)') : '—') +
        '</td><td>' + esc(e.reasons.join('; ')) + '</td></tr>').join('')
    : '<tr><td colspan="5" class="muted">Nothing yet</td></tr>';
  $('updated').textContent = 'Updated ' + time(s.now) + '.';
}

async function load() {
  try {
    const res = await fetch('/api/status');
    render(await res.json());
  } catch (e) {
    $('errors').innerHTML = '<p class="err">Cannot reach the server: ' + esc(e.message) + '</p>';
  }
}
load();
setInterval(load, 30000);
</script>
</body>
</html>
`;
