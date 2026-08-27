"use strict";

// ---------------------------------------------------------------------
// Parsing — regexes mirror device.demo.gpsdemo.TestResultParser exactly
// (preinstall/GPSDemo/GPSDemo/app/src/main/java/device/demo/gpsdemo/TestResultParser.java)
// so this stays in sync with whatever FragDistance.writeLog() emits.
// ---------------------------------------------------------------------
const CONDITION_LINE = /Condition : (.+?) , Start: (.+?) , (.+?), Test Count: \d+, {1,2}Ref Lat: ([\d.\-]+) Lon: ([\d.\-]+) \((.+?)\)/;
const VERDICT_LINE = /OKs = \d+ \([\d.]+\), threshold = [\d.]+, verdict: (\w+)/;
const REF_DISTANCE_LINE = /Ref Distance: mean=([\d.\-]+)m, min=([\d.\-]+)m, max=([\d.\-]+)m(?:, R50=([\d.\-]+)m, R95=([\d.\-]+)m)? \(n=(\d+)\)/;
const TESTING_BLOCK_START = /(\d+) testing/g;
const FIX_LATLON = /lat=([\d.\-]+) lon=([\d.\-]+)(?:\s+acc=([\d.\-]+|--))?/;
const TTFF_VALUE = /TTFF:(\d+) sec/;
const FILENAME_TIMESTAMP = /GPSDemo_marginal_test_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.txt$/;

function parseLog(fileName, text) {
  const cond = CONDITION_LINE.exec(text);
  if (!cond) return null; // no Condition line = aborted before test really started

  const record = {
    fileName,
    testType: cond[1].trim(),
    startType: cond[2].trim(),
    testPlace: cond[3].trim(),
    refLat: parseFloat(cond[4]),
    refLon: parseFloat(cond[5]),
    referenceLocationMode: cond[6].trim(),
    verdict: null,
    meanDist: null, minDist: null, maxDist: null,
    cep50Dist: null, cep95Dist: null, n: null,
    fixPoints: [],
    ts: null,
  };

  const verdict = VERDICT_LINE.exec(text);
  if (verdict) record.verdict = verdict[1];

  const refDist = REF_DISTANCE_LINE.exec(text);
  if (refDist) {
    record.meanDist = parseFloat(refDist[1]);
    record.minDist = parseFloat(refDist[2]);
    record.maxDist = parseFloat(refDist[3]);
    if (refDist[4] != null) {
      record.cep50Dist = parseFloat(refDist[4]);
      record.cep95Dist = parseFloat(refDist[5]);
    }
    record.n = parseInt(refDist[6], 10);
  }

  // split on "N testing" markers, pull Fix lat/lon (+TTFF) out of each block
  const starts = [];
  let m;
  TESTING_BLOCK_START.lastIndex = 0;
  while ((m = TESTING_BLOCK_START.exec(text)) !== null) {
    starts.push({ idx: m.index, n: parseInt(m[1], 10) });
  }
  for (let i = 0; i < starts.length; i++) {
    const begin = starts[i].idx;
    const end = (i + 1 < starts.length) ? starts[i + 1].idx : text.length;
    const block = text.slice(begin, end);
    const fix = FIX_LATLON.exec(block);
    if (!fix) continue;
    const ttffM = TTFF_VALUE.exec(block);
    // acc = Location.getAccuracy() (68% confidence radius, m) as self-reported by the
    // location engine at fix time - see FragDistance.formatAccuracy(). Absent in older
    // logs (pre-acc format) and "--" when the fix itself had hasAccuracy()==false.
    const accStr = fix[3];
    const acc = (accStr != null && accStr !== '--') ? parseFloat(accStr) : null;
    record.fixPoints.push({
      order: starts[i].n,
      lat: parseFloat(fix[1]),
      lon: parseFloat(fix[2]),
      acc,
      ttff: ttffM ? parseInt(ttffM[1], 10) : null,
    });
  }

  const fnm = FILENAME_TIMESTAMP.exec(fileName);
  if (fnm) {
    record.ts = new Date(+fnm[1], +fnm[2] - 1, +fnm[3], +fnm[4], +fnm[5], +fnm[6]).getTime();
  }

  return record;
}

function distMeters(lat1, lon1, lat2, lon2) {
  // haversine — good enough for map display/sorting, app itself uses Location.distanceTo()
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// log files are untrusted input — anything parsed out of them (filename, ref label,
// start type, ...) must be escaped before it lands in innerHTML/bindPopup, or a
// crafted .txt could inject markup/script into whoever opens it in the viewer.
const ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, ch => ESCAPE_MAP[ch]);
}

// ---------------------------------------------------------------------
// Map setup
// ---------------------------------------------------------------------
const map = L.map('map').setView([37.4768, 126.8870], 18); // Point Mobile 사옥 근방 기본 중심
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 21,
  attribution: '&copy; OpenStreetMap contributors',
}).addTo(map);

const PALETTE = ['#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed', '#0891b2', '#be185d', '#4d7c0f', '#9333ea', '#0f766e'];
let colorIdx = 0;
const nextColor = () => PALETTE[(colorIdx++) % PALETTE.length];

const startBadgeClass = (startType) => {
  const s = (startType || '').toLowerCase();
  if (s.startsWith('cold')) return 'start-cold';
  if (s.startsWith('warm')) return 'start-warm';
  if (s.startsWith('hot')) return 'start-hot';
  return '';
};

// runs: Map<fileName, { record, color, layerGroup, refLayer, cepLayer, visible }>
const runs = new Map();
let seq = 0;

function refKey(lat, lon) {
  return lat.toFixed(5) + ',' + lon.toFixed(5);
}
// shared reference-point markers so multiple runs against the same ref point don't stack duplicates
const refMarkers = new Map(); // key -> { marker, names: Set }

function addOrUpdateRefMarker(record) {
  const key = refKey(record.refLat, record.refLon);
  let entry = refMarkers.get(key);
  if (!entry) {
    const marker = L.circleMarker([record.refLat, record.refLon], {
      radius: 8,
      color: '#111',
      weight: 2,
      fillColor: '#fff',
      fillOpacity: 1,
      pane: 'markerPane',
    }).addTo(map);
    entry = { marker, names: new Set() };
    refMarkers.set(key, entry);
  }
  entry.names.add(record.referenceLocationMode);
  const list = Array.from(entry.names).map(escapeHtml).join(', ');
  entry.marker.bindPopup(`<b>기준점</b><br>${list}<br>${record.refLat.toFixed(6)}, ${record.refLon.toFixed(6)}`);
}

function buildRunLayer(record, color) {
  const group = L.layerGroup();
  record.fixPoints.forEach(fp => {
    const d = distMeters(record.refLat, record.refLon, fp.lat, fp.lon);
    const marker = L.circleMarker([fp.lat, fp.lon], {
      radius: 4,
      color,
      weight: 1,
      fillColor: color,
      fillOpacity: 0.75,
    });
    marker.bindPopup(
      `<b>${escapeHtml(record.fileName)}</b><br>` +
      `#${fp.order}${fp.ttff != null ? `, TTFF ${fp.ttff}s` : ''}<br>` +
      `${fp.lat.toFixed(6)}, ${fp.lon.toFixed(6)}<br>` +
      `기준점까지 ${d.toFixed(2)}m` +
      (fp.acc != null ? `<br>엔진 acc(HEPE): ${fp.acc.toFixed(2)}m` : '')
    );
    marker.addTo(group);
  });

  // simple mean-position marker (not the app's grid-densest-cell centroid, just plain mean)
  if (record.fixPoints.length) {
    const meanLat = record.fixPoints.reduce((s, p) => s + p.lat, 0) / record.fixPoints.length;
    const meanLon = record.fixPoints.reduce((s, p) => s + p.lon, 0) / record.fixPoints.length;
    L.marker([meanLat, meanLon], {
      icon: L.divIcon({
        className: '',
        html: `<div style="width:10px;height:10px;border:2px solid ${color};background:#fff;border-radius:2px;transform:rotate(45deg);"></div>`,
        iconSize: [10, 10],
      }),
    }).bindPopup(`<b>${escapeHtml(record.fileName)}</b><br>평균 위치 (단순 mean, ${record.fixPoints.length}개 fix)`).addTo(group);
  }

  return group;
}

function buildCepLayer(record, color) {
  const group = L.layerGroup();
  if (record.cep50Dist != null) {
    L.circle([record.refLat, record.refLon], { radius: record.cep50Dist, color, weight: 1, dashArray: '4 4', fillOpacity: 0.03 })
      .bindTooltip(`R50 = ${record.cep50Dist.toFixed(2)}m`, { permanent: false }).addTo(group);
  }
  if (record.cep95Dist != null) {
    L.circle([record.refLat, record.refLon], { radius: record.cep95Dist, color, weight: 1, dashArray: '2 6', fillOpacity: 0 })
      .bindTooltip(`R95 = ${record.cep95Dist.toFixed(2)}m`, { permanent: false }).addTo(group);
  }
  return group;
}

// per-fix engine-reported accuracy (HEPE) circles - distinct from buildCepLayer's
// aggregate R50/R95 circles: one circle per fix, centered on that fix, radius = the
// location engine's own 68%-confidence estimate at that moment (not a stat over all fixes).
function buildAccLayer(record, color) {
  const group = L.layerGroup();
  record.fixPoints.forEach(fp => {
    if (fp.acc == null) return;
    L.circle([fp.lat, fp.lon], {
      radius: fp.acc,
      color,
      weight: 1,
      dashArray: '3 3',
      fillColor: color,
      fillOpacity: 0.06,
    }).bindTooltip(`엔진 acc: ${fp.acc.toFixed(2)}m (#${fp.order})`, { permanent: false }).addTo(group);
  });
  return group;
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderRunList() {
  const list = document.getElementById('runList');
  if (runs.size === 0) {
    list.innerHTML = '<div id="empty-hint">불러온 테스트 로그가 없습니다.<br>파일을 드래그하거나 위에서 선택하세요.</div>';
    return;
  }
  list.innerHTML = '';
  // newest first
  const sorted = Array.from(runs.values()).sort((a, b) => (b.record.ts || 0) - (a.record.ts || 0));
  sorted.forEach(run => {
    const r = run.record;
    const el = document.createElement('div');
    el.className = 'run';
    const safeFileName = escapeHtml(r.fileName);
    const verdictBadge = r.verdict
      ? `<span class="badge ${r.verdict === 'Pass' ? 'pass' : 'fail'}">${escapeHtml(r.verdict)}</span>`
      : '';
    const startBadge = r.startType ? `<span class="badge ${startBadgeClass(r.startType)}">${escapeHtml(r.startType)}</span>` : '';
    const cepLine = (r.cep50Dist != null)
      ? `R50 <b>${r.cep50Dist.toFixed(2)}m</b> · R95 <b>${r.cep95Dist.toFixed(2)}m</b>`
      : `<span style="opacity:.6">R50/R95 없음(구버전 로그)</span>`;

    el.innerHTML = `
      <div class="run-head">
        <input type="checkbox" ${run.visible ? 'checked' : ''} data-id="${run.id}" class="toggle-vis">
        <span class="swatch" style="background:${run.color}"></span>
        <span class="run-title" title="${safeFileName}">${fmtTime(r.ts) || safeFileName}</span>
      </div>
      <div class="run-meta">
        ${startBadge} ${verdictBadge} &nbsp;· 기준점: ${escapeHtml(r.referenceLocationMode)}<br>
        mean <b>${r.meanDist != null ? r.meanDist.toFixed(2) + 'm' : '-'}</b> · ${cepLine} · n=${r.n ?? r.fixPoints.length}
      </div>
      <div class="run-actions">
        <label><input type="checkbox" class="toggle-cep" data-id="${run.id}" ${run.cepVisible ? 'checked' : ''}> R50/R95 원</label>
        <label><input type="checkbox" class="toggle-acc" data-id="${run.id}" ${run.accVisible ? 'checked' : ''}> 엔진 acc 원</label>
        <button class="run-remove" data-id="${run.id}">삭제</button>
      </div>
    `;
    list.appendChild(el);
  });

  list.querySelectorAll('.toggle-vis').forEach(cb => {
    cb.addEventListener('change', e => {
      const run = runs.get(e.target.dataset.id);
      run.visible = e.target.checked;
      if (run.visible) run.layerGroup.addTo(map); else map.removeLayer(run.layerGroup);
    });
  });
  list.querySelectorAll('.toggle-cep').forEach(cb => {
    cb.addEventListener('change', e => {
      const run = runs.get(e.target.dataset.id);
      run.cepVisible = e.target.checked;
      if (run.cepVisible) run.cepLayer.addTo(map); else map.removeLayer(run.cepLayer);
    });
  });
  list.querySelectorAll('.toggle-acc').forEach(cb => {
    cb.addEventListener('change', e => {
      const run = runs.get(e.target.dataset.id);
      run.accVisible = e.target.checked;
      if (run.accVisible) run.accLayer.addTo(map); else map.removeLayer(run.accLayer);
    });
  });
  list.querySelectorAll('.run-remove').forEach(btn => {
    btn.addEventListener('click', e => removeRun(e.target.dataset.id));
  });
}

function removeRun(id) {
  const run = runs.get(id);
  if (!run) return;
  map.removeLayer(run.layerGroup);
  map.removeLayer(run.cepLayer);
  map.removeLayer(run.accLayer);
  runs.delete(id);
  renderRunList();
}

function addRun(record) {
  const id = 'run' + (seq++);
  const color = nextColor();
  const layerGroup = buildRunLayer(record, color).addTo(map);
  const cepLayer = buildCepLayer(record, color); // hidden by default
  const accLayer = buildAccLayer(record, color); // hidden by default
  addOrUpdateRefMarker(record);
  runs.set(id, { id, record, color, layerGroup, cepLayer, accLayer, visible: true, cepVisible: false, accVisible: false });
  renderRunList();
}

function fitAll() {
  const bounds = [];
  runs.forEach(run => {
    run.record.fixPoints.forEach(p => bounds.push([p.lat, p.lon]));
    bounds.push([run.record.refLat, run.record.refLon]);
  });
  if (bounds.length) map.fitBounds(bounds, { padding: [30, 30] });
}

// ---------------------------------------------------------------------
// File loading (picker + drag&drop) — everything stays client-side
// ---------------------------------------------------------------------
function handleFiles(fileList) {
  const files = Array.from(fileList).filter(f => f.name.endsWith('.txt'));
  let firstBatch = runs.size === 0;
  files.forEach(file => {
    const reader = new FileReader();
    reader.onload = () => {
      const record = parseLog(file.name, reader.result);
      if (!record) {
        console.warn('Condition 라인을 못 찾음 (파싱 스킵):', file.name);
        return;
      }
      addRun(record);
      if (firstBatch) { fitAll(); firstBatch = false; }
    };
    reader.readAsText(file, 'utf-8');
  });
}

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
dropzone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', e => handleFiles(e.target.files));

['dragenter', 'dragover'].forEach(evt =>
  dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.add('dragover'); }));
['dragleave', 'drop'].forEach(evt =>
  dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.remove('dragover'); }));
dropzone.addEventListener('drop', e => handleFiles(e.dataTransfer.files));

document.getElementById('btnFit').addEventListener('click', fitAll);
document.getElementById('btnClear').addEventListener('click', () => {
  Array.from(runs.keys()).forEach(removeRun);
});
