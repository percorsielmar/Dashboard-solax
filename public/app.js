// ============================================
// Impianto Fotovoltaico - Dashboard Interattiva
// SolaxCloud API - Multi-Inverter + Storico
// ============================================

let PLANT_CAPACITY_KW = 215;
const REFRESH_INTERVAL = 60000;
const CO2_FACTOR = 0.4;

let powerHistory = [];
let charts = {};
let currentTab = 'day';
let selectedInverter = '';

const COLORS = ['#fbbf24','#10b981','#3b82f6','#8b5cf6','#ef4444','#06b6d4'];
let INV_LABELS = {};
const CHART_GRID = { color: 'rgba(255,255,255,0.05)' };
const CHART_TICK = { color: '#6b7280', font: { size: 10 } };

// ---- TEMA CHIARO / SCURO ----
function isDark() { return document.documentElement.classList.contains('dark'); }
function chartTheme() {
  return isDark()
    ? { grid: 'rgba(255,255,255,0.05)', tick: '#6b7280', legend: '#e5e7eb' }
    : { grid: 'rgba(15,23,42,0.08)', tick: '#64748b', legend: '#334155' };
}
if (window.Chart) Chart.register({
  id: 'themeColors',
  beforeUpdate(chart) {
    const t = chartTheme(), o = chart.options;
    Object.values(o.scales || {}).forEach(sc => {
      if (sc.grid && sc.grid.display !== false) sc.grid.color = t.grid;
      if (sc.ticks) sc.ticks.color = t.tick;
    });
    if (o.plugins && o.plugins.legend && o.plugins.legend.labels) o.plugins.legend.labels.color = t.legend;
  }
});
function applyThemeUi() {
  const lbl = document.getElementById('theme-label');
  if (lbl) lbl.textContent = isDark() ? 'Chiaro' : 'Scuro';
}
function toggleTheme() {
  const dark = !isDark();
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.classList.toggle('light', !dark);
  localStorage.setItem('theme', dark ? 'dark' : 'light');
  applyThemeUi();
  Object.values(charts).forEach(c => { if (c && c.update) c.update('none'); });
}

async function loadConfig() {
  try {
    const cfg = await (await fetch('/api/config')).json();
    if (cfg.capacityKwp) PLANT_CAPACITY_KW = cfg.capacityKwp;
    (cfg.inverters || []).forEach(i => { INV_LABELS[i.sn] = i.label; });
    if (cfg.plantName) { setText('plant-name', cfg.plantName); document.title = cfg.plantName + ' - Dashboard Energetica'; }
    setText('plant-kwp', PLANT_CAPACITY_KW);
  } catch (e) {}
}

// ---- INIT ----
document.addEventListener('DOMContentLoaded', async () => {
  applyThemeUi();
  await loadConfig();
  initDatePickers();
  initRealtimeCharts();
  fetchRealtime();
  setInterval(fetchRealtime, REFRESH_INTERVAL);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') fetchRealtime();
  });
  const h = location.hash.replace('#','');
  switchTab(h && VALID_TABS.includes(h) ? h : 'day');
  window.addEventListener('hashchange', () => {
    const t = location.hash.replace('#','');
    if (t && VALID_TABS.includes(t) && t !== currentTab) switchTab(t);
  });
});

function initDatePickers() {
  const now = new Date();
  document.getElementById('day-picker').value = localToday();
  document.getElementById('month-picker-m').value = now.getMonth() + 1;
  const ySelM = document.getElementById('month-picker-y');
  const ySelY = document.getElementById('year-picker');
  for (let y = now.getFullYear(); y >= 2020; y--) {
    ySelM.innerHTML += `<option value="${y}">${y}</option>`;
    ySelY.innerHTML += `<option value="${y}">${y}</option>`;
  }
}

// ---- TAB SWITCHING ----
const VALID_TABS = ['realtime','day','month','year','costi','export'];

function switchTab(tab) {
  document.querySelectorAll('[data-tab]').forEach(b => {
    b.classList.remove('tab-active');
    b.classList.add('text-gray-400');
  });
  const activeBtn = document.querySelector(`[data-tab="${tab}"]`);
  if (activeBtn) {
    activeBtn.classList.add('tab-active');
    activeBtn.classList.remove('text-gray-400');
    activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }

  VALID_TABS.forEach(t => {
    document.getElementById(`tab-${t}`).classList.toggle('hidden', t !== tab);
  });
  currentTab = tab;
  if (('#'+tab) !== location.hash) history.replaceState(null, '', '#'+tab);

  if (tab === 'day') loadDayData();
  if (tab === 'month') loadMonthData();
  if (tab === 'year') loadYearData();
  if (tab === 'costi') initCostiTab();
  if (tab === 'export') initExportTab();
}

function onFilterChange() {
  selectedInverter = document.getElementById('inverter-filter').value;
  if (currentTab === 'day') loadDayData();
  if (currentTab === 'month') loadMonthData();
  if (currentTab === 'year') loadYearData();
}

// ---- REALTIME ----
function snOf(i) { return i.inverterSn || i.inverterSN || i.sn || ''; }

async function fetchRealtime() {
  try {
    const res = await fetch('/api/realtime', { cache: 'no-store' });
    const data = await res.json();
    if (data.success && Array.isArray(data.result)) {
      updateRealtime(data.result, data.gridSummary);
      populateInverterFilter(data.result);
      if (currentTab === 'day' && document.getElementById('day-picker').value === localToday()) loadDayData();
      if (data.cached === true || data.stale === true) {
        const tsStr = data.cachedTs || data.dataTs;
        const tsLabel = tsStr ? new Date(tsStr).toLocaleString('it-IT',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}) : '?';
        setStatus('warning', `Dati in cache (${tsLabel}) - ${data.result.length} inverter`);
        setText('last-update', 'Agg: '+tsLabel+' (cache)');
      } else {
        setStatus('online', `Online - ${data.result.length} inverter`);
      }
    } else {
      setStatus('warning', data.exception || 'In attesa dati');
    }
  } catch (e) {
    setStatus('warning', 'Riconnessione...');
  }
}

function updateGrid(g) {
  const num = v => v == null || isNaN(v) ? null : Number(v);
  const kw = v => num(v) == null ? '-- kW' : num(v).toFixed(1)+' kW';
  const fmt = (v, d) => num(v) == null ? '--' : num(v).toLocaleString('it-IT', { maximumFractionDigits: d });
  setText('feed-in-power', kw(g.feedInPowerKw));
  setText('feed-in-energy', fmt(g.feedInEnergyTotalKwh, 0));
  setText('feed-in-today', fmt(g.feedInTodayKwh, 1));
  setText('grid-power', kw(g.gridImportPowerKw));
  setText('consume-energy', num(g.gridImportEnergyTotalKwh) == null ? '--' : fmt(g.gridImportEnergyTotalKwh/1000, 1));
  setText('grid-import-today', fmt(g.gridImportTodayKwh, 1));
  setText('grid-time', g.uploadTime ? 'Lettura contatore: '+String(g.uploadTime).slice(11,16)+' (ogni 5 min)' : '--');
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function populateInverterFilter(inverters) {
  const sel = document.getElementById('inverter-filter');
  if (sel.options.length > 1) return;
  inverters.forEach(inv => {
    const sn = snOf(inv);
    const opt = document.createElement('option');
    opt.value = sn;
    opt.textContent = INV_LABELS[sn] || sn;
    sel.appendChild(opt);
  });
}

function updateRealtime(inverters, grid) {
  let totalP=0,totalYT=0,totalYTot=0,totalFI=0,totalFIE=0,totalCE=0,active=0,hybrid=null;
  inverters.forEach(i => {
    const p = parseFloat(i.acpower)||0;
    totalP+=p; totalYT+=parseFloat(i.yieldtoday)||0; totalYTot+=parseFloat(i.yieldtotal)||0;
    totalFI+=parseFloat(i.feedinpower)||0; totalFIE+=parseFloat(i.feedinenergy)||0;
    totalCE+=parseFloat(i.consumeenergy)||0;
    if(p>0) active++;
    if(i.inverterType==='14') hybrid=i;
  });
  const kw = totalP/1000;
  const pct = Math.min(kw/PLANT_CAPACITY_KW*100,100);

  setText('kpi-power', kw.toFixed(1));
  setBar('power-bar', pct);
  setText('power-percent', `${pct.toFixed(0)}% di ${PLANT_CAPACITY_KW} kWp`);
  setText('kpi-today', totalYT.toFixed(1));
  setText('today-equivalent', `~ ${(totalYT/PLANT_CAPACITY_KW).toFixed(1)} ore eq.`);
  setText('kpi-total', (totalYTot/1000).toFixed(1));
  setText('co2-saved', `~ ${(totalYTot*CO2_FACTOR/1000).toFixed(1)} ton CO2`);
  setText('kpi-active', active);
  setText('kpi-total-inv', inverters.length);
  setText('inverter-summary', active===inverters.length?'Tutti operativi':`${inverters.length-active} fermi`);
  updateGrid(grid || {
    feedInPowerKw: Math.max(0, totalFI)/1000, gridImportPowerKw: Math.max(0, -totalFI)/1000,
    feedInEnergyTotalKwh: totalFIE, gridImportEnergyTotalKwh: totalCE
  });
  if(hybrid){
    const soc=parseFloat(hybrid.soc)||0, bp=parseFloat(hybrid.batPower)||0;
    setText('bat-info', soc+' %');
    setText('bat-power', `${bp>0?'Scarica':bp<0?'Carica':'Idle'}: ${(Math.abs(bp)/1000).toFixed(1)} kW`);
  }
  const lt = inverters.reduce((a,i)=>i.uploadTime>a?i.uploadTime:a,'');
  setText('last-update', 'Agg: '+lt);

  // Charts
  const labels = inverters.map(i => { const s=snOf(i); return INV_LABELS[s]||s.slice(-6); });
  updateBarChart(charts.invBar, labels, inverters.map(i=>(parseFloat(i.acpower)||0)/1000));
  updateBarChart(charts.yieldBar, labels, inverters.map(i=>parseFloat(i.yieldtoday)||0));

  const now = new Date().toLocaleTimeString('it-IT',{hour:'2-digit',minute:'2-digit'});
  powerHistory.push({t:now,v:kw});
  if(powerHistory.length>60) powerHistory.shift();
  charts.powerLine.data.labels = powerHistory.map(p=>p.t);
  charts.powerLine.data.datasets[0].data = powerHistory.map(p=>p.v);
  charts.powerLine.update('none');

  renderInverterCards(inverters);
}

// ---- DAY VIEW ----
function navigateDay(dir) {
  const dp = document.getElementById('day-picker');
  const d = new Date(dp.value);
  d.setDate(d.getDate()+dir);
  dp.value = d.toISOString().slice(0,10);
  loadDayData();
}

async function loadDayData() {
  const date = document.getElementById('day-picker').value;
  loadGridCompare();
  const inv = selectedInverter ? `&inverter=${selectedInverter}` : '';
  const res = await fetch(`/api/history/day?date=${date}${inv}`);
  const data = await res.json();

  if(!data.data || data.data.length===0) {
    if(data.source === 'import' && data.imported) {
      // Mostra dati giornalieri importati (senza grafico intraday)
      setText('day-yield', data.imported.yield.toFixed(1)+' kWh');
      setText('day-peak', '-- kW');
      setText('day-hours', (data.imported.yield/PLANT_CAPACITY_KW).toFixed(2));
      setText('day-samples', '0');
      setText('day-info', `Dati importati da SolaxCloud | Feed-in: ${data.imported.feedIn} kWh | Da Rete: ${data.imported.fromGrid} kWh | Consumo: ${data.imported.consumed} kWh`);
      if(charts.dayPower) { charts.dayPower.destroy(); charts.dayPower=null; }
      if(charts.dayYield) { charts.dayYield.destroy(); charts.dayYield=null; }
      const canvas1 = document.getElementById('day-power-chart');
      const canvas2 = document.getElementById('day-yield-chart');
      charts.dayPower = makeLineChart('day-power-chart','Potenza (kW)',[],[],  '#fbbf24');
      charts.dayYield = makeLineChart('day-yield-chart','Produzione (kWh)',[],[],'#10b981');
      return;
    }
    setText('day-info', 'Nessun dato per questa data');
    setText('day-yield','-- kWh'); setText('day-peak','-- kW');
    setText('day-hours','--'); setText('day-samples','0');
    if(charts.dayPower) { charts.dayPower.data.labels=[]; charts.dayPower.data.datasets[0].data=[]; charts.dayPower.update(); }
    if(charts.dayYield) { charts.dayYield.data.labels=[]; charts.dayYield.data.datasets[0].data=[]; charts.dayYield.update(); }
    return;
  }

  const lastPoint = data.data[data.data.length-1];
  const peakP = Math.max(...data.data.map(d=>d.power));
  setText('day-yield', lastPoint.yield.toFixed(1)+' kWh');
  setText('day-peak', peakP.toFixed(1)+' kW');
  setText('day-hours', (lastPoint.yield/PLANT_CAPACITY_KW).toFixed(2));
  setText('day-samples', data.points);
  if (data.totals && data.totals.consumed != null) {
    setText('day-info', `${data.points} campionamenti | Feed-in: ${data.totals.feedIn} kWh | Da Rete: ${data.totals.fromGrid} kWh | Consumo: ${data.totals.consumed} kWh`);
  } else {
    setText('day-info', `${data.points} campionamenti`);
  }

  const labels = data.data.map(d=>d.time);
  const powers = data.data.map(d=>d.power);
  const yields = data.data.map(d=>d.yield);

  if(!charts.dayPower) {
    charts.dayPower = makeLineChart('day-power-chart','Potenza (kW)',powers,labels,'#fbbf24');
    charts.dayYield = makeLineChart('day-yield-chart','Produzione (kWh)',yields,labels,'#10b981');
  } else {
    charts.dayPower.data.labels=labels; charts.dayPower.data.datasets[0].data=powers; charts.dayPower.update();
    charts.dayYield.data.labels=labels; charts.dayYield.data.datasets[0].data=yields; charts.dayYield.update();
  }
}

// ---- CONFRONTO PRODUZIONE / PRELIEVO ----
async function loadGridCompare() {
  const date = document.getElementById('day-picker').value;
  let data;
  try {
    const res = await fetch(`/api/history/grid-compare?date=${date}`, { cache: 'no-store' });
    data = await res.json();
  } catch (e) { setText('gc-info', 'Errore caricamento'); return; }
  if (date !== document.getElementById('day-picker').value) return;
  const t = { ...(data.totals || {}) };
  if (!data.meterActive) ['gridImportKwh','feedInKwh','consumptionKwh','selfSufficiencyPct'].forEach(k => t[k] = null);
  const f1 = v => v == null ? '--' : Number(v).toLocaleString('it-IT', { maximumFractionDigits: 1 });
  setText('gc-prod', f1(t.productionKwh)+' kWh');
  setText('gc-import', f1(t.gridImportKwh)+' kWh');
  setText('gc-feedin', f1(t.feedInKwh)+' kWh');
  setText('gc-cons', f1(t.consumptionKwh)+' kWh');
  setText('gc-self', t.selfSufficiencyPct == null ? '-- %' : t.selfSufficiencyPct+' %');
  setText('gc-info', !data.points ? 'Nessun campione per questa data'
    : data.meterActive ? `${data.points} campioni | ora locale`
    : `${data.points} campioni | contatore di rete senza letture in questa data: prelievo/immissione non disponibili`);

  const pts = (data.data || []).map(p => data.meterActive ? p
    : { ...p, gridImportKw: null, feedInKw: null, consumptionKw: null });
  const labels = pts.map(p => p.time);
  const ds = (label, key, color, fill) => ({ label, data: pts.map(p => p[key]), borderColor: color, backgroundColor: color+'22', fill, tension: 0.3, pointRadius: 1.5, borderWidth: 2 });
  const powerSets = [
    ds('Produzione FV', 'productionKw', '#fbbf24', true),
    ds('Prelievo da rete', 'gridImportKw', '#f87171', true),
    ds('Immissione in rete', 'feedInKw', '#34d399', false),
    { ...ds('Consumo stabilimento', 'consumptionKw', '#60a5fa', false), borderDash: [5, 4] }
  ];
  const legend = { display: true, labels: { color: '#9ca3af', boxWidth: 12, font: { size: 11 } } };
  if (charts.gcPower) { charts.gcPower.data.labels = labels; charts.gcPower.data.datasets = powerSets; charts.gcPower.update(); }
  else charts.gcPower = new Chart(document.getElementById('gc-power-chart'), {
    type: 'line', data: { labels, datasets: powerSets },
    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${f1(c.parsed.y)} kW` } } },
      scales: { x: { grid: CHART_GRID, ticks: { ...CHART_TICK, maxTicksLimit: 24 } }, y: { beginAtZero: true, grid: CHART_GRID, ticks: { ...CHART_TICK, callback: v => v+' kW' } } } }
  });

  const hrs = (data.hourly || []).map(h => data.meterActive ? h
    : { ...h, gridImportKwh: null, feedInKwh: null, consumptionKwh: null, selfSufficiencyPct: null });
  const hl = hrs.map(h => h.label);
  const bar = (label, key, color) => ({ label, data: hrs.map(h => h[key]), backgroundColor: color+'cc', borderWidth: 0, borderRadius: 3 });
  const hourSets = [bar('Produzione FV', 'productionKwh', '#fbbf24'), bar('Prelievo da rete', 'gridImportKwh', '#f87171'), bar('Immissione in rete', 'feedInKwh', '#34d399')];
  if (charts.gcHourly) { charts.gcHourly.data.labels = hl; charts.gcHourly.data.datasets = hourSets; charts.gcHourly.update(); }
  else charts.gcHourly = new Chart(document.getElementById('gc-hourly-chart'), {
    type: 'bar', data: { labels: hl, datasets: hourSets },
    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${f1(c.parsed.y)} kWh` } } },
      scales: { x: { grid: { display: false }, ticks: CHART_TICK }, y: { beginAtZero: true, grid: CHART_GRID, ticks: { ...CHART_TICK, callback: v => v+' kWh' } } } }
  });

  const rows = hrs.filter(h => h.productionKwh || h.gridImportKwh || h.feedInKwh);
  document.getElementById('gc-table').innerHTML = rows.length ? rows.map(h => `<tr class="border-b border-white/5">
    <td class="py-1.5 pr-3">${h.label}–${String((h.hour+1)%24).padStart(2,'0')}:00</td>
    <td class="text-right px-3 text-solar-400">${f1(h.productionKwh)}</td>
    <td class="text-right px-3 text-red-400">${f1(h.gridImportKwh)}</td>
    <td class="text-right px-3 text-green-400">${f1(h.feedInKwh)}</td>
    <td class="text-right px-3 text-blue-400">${f1(h.consumptionKwh)}</td>
    <td class="text-right pl-3 text-purple-400">${h.selfSufficiencyPct == null ? '--' : h.selfSufficiencyPct+' %'}</td>
  </tr>`).join('') : '<tr><td colspan="6" class="py-3 text-center text-gray-500">Nessun dato</td></tr>';
}

// ---- MONTH VIEW ----
function navigateMonth(dir) {
  const mSel = document.getElementById('month-picker-m');
  const ySel = document.getElementById('month-picker-y');
  let m = parseInt(mSel.value)+dir, y = parseInt(ySel.value);
  if(m<1){m=12;y--;}if(m>12){m=1;y++;}
  mSel.value=m; ySel.value=y;
  loadMonthData();
}

async function loadMonthData() {
  const m = document.getElementById('month-picker-m').value;
  const y = document.getElementById('month-picker-y').value;
  const inv = selectedInverter ? `&inverter=${selectedInverter}` : '';
  const res = await fetch(`/api/history/month?month=${m}&year=${y}${inv}`);
  const data = await res.json();

  setText('month-yield', data.totalYield.toFixed(1)+' kWh');
  const daysN = data.days.length;
  setText('month-avg', daysN>0?(data.totalYield/daysN).toFixed(1)+' kWh':'--');
  setText('month-days', daysN);
  setText('month-info', `${daysN} giorni con dati`);

  const labels = data.days.map(d=>d.day);
  const yields = data.days.map(d=>d.yield);

  if(charts.month) { charts.month.destroy(); charts.month = null; }
  charts.month = makeBarChart('month-chart', yields, labels, '#10b981');
}

// ---- YEAR VIEW ----
function navigateYear(dir) {
  const sel = document.getElementById('year-picker');
  sel.value = parseInt(sel.value)+dir;
  loadYearData();
}

async function loadYearData() {
  const y = document.getElementById('year-picker').value;
  const inv = selectedInverter ? `&inverter=${selectedInverter}` : '';
  const res = await fetch(`/api/history/year?year=${y}${inv}`);
  const data = await res.json();

  setText('year-yield', (data.totalYield/1000).toFixed(1)+' MWh');
  const mWithData = data.months.filter(m=>m.yield>0).length;
  setText('year-avg', mWithData>0?((data.totalYield/1000)/mWithData).toFixed(1)+' MWh':'--');
  setText('year-info', `${mWithData} mesi con dati`);

  const labels = data.months.map(m=>m.label);
  const yields = data.months.map(m=>m.yield);

  if(charts.year) { charts.year.destroy(); charts.year = null; }
  charts.year = makeBarChart('year-chart', yields, labels, '#3b82f6');
}

// ---- COSTI & BOLLETTA ----
let costiInited = false;
const fmtEur = v => v == null ? '--' : v.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtKwh = v => v == null ? '--' : v.toLocaleString('it-IT', { maximumFractionDigits: 0 });

function initCostiTab() {
  if (costiInited) { loadCosti(); return; }
  costiInited = true;
  const now = new Date();
  const mm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  document.getElementById('bill-month').value = mm;
  document.getElementById('costi-month').value = mm;
  loadCosti();
}

async function loadCosti() {
  const sel = document.getElementById('costi-month').value;
  const year = sel ? sel.slice(0, 4) : new Date().getFullYear();
  const [costiRes, bolRes] = await Promise.all([
    fetch(`/api/costi?year=${year}`).then(r => r.json()),
    fetch('/api/bollette').then(r => r.json())
  ]);
  renderBillList(bolRes);
  renderCosti(costiRes, sel);
}

function renderBillList(bollette) {
  const el = document.getElementById('bill-list');
  const keys = Object.keys(bollette).sort();
  if (!keys.length) {
    el.innerHTML = '<p class="text-xs text-gray-500">Nessuna bolletta inserita.</p>';
    return;
  }
  el.innerHTML = keys.map(m => {
    const b = bollette[m];
    const cu = b.costoUnitario != null ? `€${b.costoUnitario.toFixed(4)}/kWh` : 'auto';
    const fatt = b.numeroFattura ? `Fatt. ${b.numeroFattura}${b.scadenza ? ' · scad. ' + b.scadenza : ''}` : '';
    const stato = b.statoPagamento ? `<span class="text-gray-500">· ${b.statoPagamento}</span>` : '';
    const fasce = (b.f1 != null) ? ` · F1 ${fmtKwh(b.f1)} / F2 ${fmtKwh(b.f2)} / F3 ${fmtKwh(b.f3)}` : '';
    const tipo = b.tipoDato === 'interpolato' ? '<span class="px-1.5 py-0.5 rounded bg-yellow-500/20 text-yellow-300">stimato</span>' : '';
    const sosp = (b.extra && b.extra.sospeso) ? `<span class="px-1.5 py-0.5 rounded bg-red-500/20 text-red-300">scaduto €${fmtEur(b.extra.sospeso)}</span>` : '';
    const extraInfo = [b.extra && b.extra.penaleReattiva ? `pen.reattiva €${b.extra.penaleReattiva}` : '', b.potenzaMaxKw ? `picco ${b.potenzaMaxKw}kW` : ''].filter(Boolean).join(' · ');
    return `<div class="flex flex-wrap items-center justify-between gap-2 text-xs px-3 py-2 rounded-lg bg-white/5 border border-white/10">
      <span class="text-gray-300 font-medium shrink-0">${m} ${tipo}</span>
      <span class="text-gray-400 flex-1 min-w-[200px]">${fmtKwh(b.kwhPrelevati)} kWh${fasce} · €${fmtEur(b.spesaTotale)} · ${cu} ${fatt} ${stato} ${extraInfo} ${sosp}</span>
      <button onclick="deleteBill('${m}')" class="text-red-400 hover:text-red-300 ml-auto sm:ml-3 px-1" title="Elimina">✕</button>
    </div>`;
  }).join('');
}

async function saveBill() {
  const month = document.getElementById('bill-month').value;
  const kwh = parseFloat(document.getElementById('bill-kwh').value);
  const spesa = parseFloat(document.getElementById('bill-spesa').value);
  const cu = parseFloat(document.getElementById('bill-costo').value);
  const st = document.getElementById('bill-status');
  if (!month || !(kwh >= 0) || !(spesa >= 0)) {
    st.textContent = 'Compila mese, kWh prelevati e spesa totale.';
    st.className = 'text-xs text-red-400 mt-2';
    return;
  }
  const res = await fetch('/api/bollette', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      month, kwhPrelevati: kwh, spesaTotale: spesa,
      costoUnitarioManuale: Number.isFinite(cu) && cu > 0 ? cu : undefined,
      numeroFattura: document.getElementById('bill-fattura').value.trim() || undefined,
      dataEmissione: document.getElementById('bill-emissione').value || undefined,
      scadenza: document.getElementById('bill-scadenza').value || undefined,
      statoPagamento: document.getElementById('bill-stato').value || undefined
    })
  });
  const data = await res.json();
  if (data.ok) {
    st.textContent = `Bolletta ${month} salvata.`;
    st.className = 'text-xs text-energy-400 mt-2';
    document.getElementById('costi-month').value = month;
    loadCosti();
  } else {
    st.textContent = data.error || 'Errore salvataggio.';
    st.className = 'text-xs text-red-400 mt-2';
  }
}

async function deleteBill(month) {
  await fetch(`/api/bollette/${month}`, { method: 'DELETE' });
  loadCosti();
}

function renderCosti(data, selectedMonth) {
  document.getElementById('costi-year-label').textContent = data.year;
  const months = data.months;
  const sel = months.find(m => m.month === selectedMonth) || months.find(m => m.hasBill) || months[months.length - 1];

  // KPI mese selezionato
  if (sel && sel.hasBill) {
    setText('costi-consumo', fmtKwh(sel.consumoTotale) + ' kWh');
    setText('costi-consumo-detail', `Autoconsumo ${fmtKwh(sel.autoconsumo)} + Rete ${fmtKwh(sel.kwhPrelevati)} kWh`);
    setText('costi-quota', sel.quotaAutoconsumo != null ? sel.quotaAutoconsumo.toFixed(1) + ' %' : '--');
    setText('costi-quota-detail', `${fmtKwh(sel.autoconsumo)} kWh FV su ${fmtKwh(sel.consumoTotale)} kWh totali`);
    setText('costi-medio', sel.costoMedio != null ? '€ ' + sel.costoMedio.toFixed(4) : '--');
    setText('costi-medio-detail', `Bolletta €${fmtEur(sel.spesa)} / ${fmtKwh(sel.consumoTotale)} kWh`);
    setText('costi-risparmio', sel.risparmio != null ? '€ ' + fmtEur(sel.risparmio) : '--');
    setText('costi-risparmio-detail', `vs €${fmtEur(sel.costoSenzaFV)} senza FV (rete a €${sel.costoUnitario != null ? sel.costoUnitario.toFixed(4) : '--'}/kWh)`);
  } else {
    ['costi-consumo','costi-quota','costi-medio','costi-risparmio'].forEach(id => setText(id, '--'));
    ['costi-consumo-detail','costi-quota-detail','costi-medio-detail','costi-risparmio-detail'].forEach(id => setText(id, ''));
    if (sel && !sel.hasBill) setText('costi-risparmio-detail', `Inserisci la bolletta di ${sel.label} per vedere l'analisi.`);
  }

  // Donut: composizione consumo del mese selezionato
  if (charts.costiDonut) { charts.costiDonut.destroy(); charts.costiDonut = null; }
  charts.costiDonut = new Chart(document.getElementById('costi-donut'), {
    type: 'doughnut',
    data: {
      labels: ['Autoconsumo FV', 'Prelievo da Rete'],
      datasets: [{
        data: sel && sel.hasBill ? [sel.autoconsumo, sel.kwhPrelevati] : [],
        backgroundColor: ['rgba(16,185,129,0.8)', 'rgba(239,68,68,0.7)'],
        borderColor: 'rgba(15,23,42,0.6)',
        borderWidth: 2
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { color: '#e5e7eb', font: { size: 11 } } },
        tooltip: { callbacks: { label: c => ` ${c.label}: ${fmtKwh(c.parsed)} kWh` } }
      }
    }
  });

  // Barre: risparmio mensile (solo mesi con bolletta)
  const withBill = months.filter(m => m.hasBill);
  if (charts.costiBar) { charts.costiBar.destroy(); charts.costiBar = null; }
  charts.costiBar = new Chart(document.getElementById('costi-bar'), {
    type: 'bar',
    data: {
      labels: withBill.map(m => m.label),
      datasets: [
        { label: 'Risparmio FV (€)', data: withBill.map(m => m.risparmio), backgroundColor: 'rgba(16,185,129,0.75)', borderRadius: 4 },
        { label: 'Costo senza FV (€)', data: withBill.map(m => m.costoSenzaFV), backgroundColor: 'rgba(107,114,128,0.4)', borderRadius: 4 }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { position: 'top', labels: { color: '#e5e7eb', font: { size: 11 } } },
        tooltip: { callbacks: { label: c => ` ${c.dataset.label}: €${fmtEur(c.parsed.y)}` } }
      },
      scales: {
        x: { grid: { display: false }, ticks: CHART_TICK },
        y: { beginAtZero: true, grid: CHART_GRID, ticks: { ...CHART_TICK, callback: v => '€' + v } }
      }
    }
  });

  // Tabella annuale
  document.getElementById('costi-table').innerHTML = months.map(m => {
    const empty = m.daysWithData === 0 && !m.hasBill;
    const fmt = v => v == null ? '—' : v.toLocaleString('it-IT', { maximumFractionDigits: 0 });
    return `<tr class="border-b border-white/5 ${empty ? 'opacity-40' : ''}">
      <td class="py-2 pr-3 font-medium text-gray-200">${m.label} ${m.month === selectedMonth ? '<span class="text-solar-400">●</span>' : ''}</td>
      <td class="text-right px-2">${m.daysWithData ? fmt(m.produzione) : '—'}</td>
      <td class="text-right px-2">${m.daysWithData ? fmt(m.feedIn) : '—'}</td>
      <td class="text-right px-2 text-energy-300">${m.daysWithData ? fmt(m.autoconsumo) : '—'}</td>
      <td class="text-right px-2">${m.hasBill ? fmt(m.kwhPrelevati) : '—'}</td>
      <td class="text-right px-2 font-medium">${m.consumoTotale != null ? fmt(m.consumoTotale) : '—'}</td>
      <td class="text-right px-2">${m.quotaAutoconsumo != null ? m.quotaAutoconsumo.toFixed(1) + '%' : '—'}</td>
      <td class="text-right px-2">${m.spesa != null ? '€' + fmtEur(m.spesa) : '—'}</td>
      <td class="text-right px-2">${m.costoUnitario != null ? m.costoUnitario.toFixed(4) : '—'}</td>
      <td class="text-right px-2 text-green-300">${m.risparmio != null ? '€' + fmtEur(m.risparmio) : '—'}</td>
      <td class="text-right">${m.hasBill ? `<button onclick="deleteBill('${m.month}')" class="text-red-400/70 hover:text-red-300" title="Elimina">✕</button>` : ''}</td>
    </tr>`;
  }).join('');
}

// ---- CHART BUILDERS ----
function initRealtimeCharts() {
  charts.invBar = new Chart(document.getElementById('inverter-bar-chart'), {
    type:'bar', data:{labels:[],datasets:[{data:[],backgroundColor:COLORS,borderWidth:0,borderRadius:6}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},
      scales:{x:{grid:{display:false},ticks:{color:'#9ca3af',font:{size:9}}},y:{beginAtZero:true,grid:CHART_GRID,ticks:{...CHART_TICK,callback:v=>v+' kW'}}}}
  });
  charts.yieldBar = new Chart(document.getElementById('yield-bar-chart'), {
    type:'bar', data:{labels:[],datasets:[{data:[],backgroundColor:COLORS,borderWidth:0,borderRadius:6}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},
      scales:{x:{grid:{display:false},ticks:{color:'#9ca3af',font:{size:9}}},y:{beginAtZero:true,grid:CHART_GRID,ticks:{...CHART_TICK,callback:v=>v+' kWh'}}}}
  });
  charts.powerLine = new Chart(document.getElementById('power-chart'), {
    type:'line', data:{labels:[],datasets:[{data:[],borderColor:'#fbbf24',backgroundColor:'rgba(251,191,36,0.1)',fill:true,tension:0.4,pointRadius:2,pointBackgroundColor:'#fbbf24'}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},
      scales:{x:{grid:CHART_GRID,ticks:CHART_TICK},y:{beginAtZero:true,suggestedMax:PLANT_CAPACITY_KW,grid:CHART_GRID,ticks:{...CHART_TICK,callback:v=>v+' kW'}}}}
  });
}

function makeLineChart(id, label, data, labels, color) {
  return new Chart(document.getElementById(id), {
    type:'line', data:{labels,datasets:[{label,data,borderColor:color,backgroundColor:color+'22',fill:true,tension:0.3,pointRadius:2,pointBackgroundColor:color}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},
      scales:{x:{grid:CHART_GRID,ticks:CHART_TICK},y:{beginAtZero:true,grid:CHART_GRID,ticks:CHART_TICK}}}
  });
}

function makeBarChart(id, data, labels, color) {
  return new Chart(document.getElementById(id), {
    type:'bar', data:{labels,datasets:[{data,backgroundColor:color+'cc',borderWidth:0,borderRadius:4}]},
    options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},
      scales:{x:{grid:{display:false},ticks:CHART_TICK},y:{beginAtZero:true,grid:CHART_GRID,ticks:{...CHART_TICK,callback:v=>v+' kWh'}}}}
  });
}

function updateBarChart(chart, labels, data) {
  chart.data.labels=labels; chart.data.datasets[0].data=data; chart.update('none');
}

// ---- INVERTER CARDS ----
function renderInverterCards(inverters) {
  const c = document.getElementById('inverter-cards');
  c.innerHTML = inverters.map((inv,i) => {
    const p=(parseFloat(inv.acpower)||0)/1000, yt=parseFloat(inv.yieldtoday)||0;
    const ytot=(parseFloat(inv.yieldtotal)||0)/1000, on=p>0;
    const sn=snOf(inv);
    const lbl=INV_LABELS[sn]||sn, col=COLORS[i%COLORS.length];
    const isH=inv.inverterType==='14';
    let bat='';
    if(isH){
      const soc=parseFloat(inv.soc)||0, bp=parseFloat(inv.batPower)||0;
      const dir=bp>0?'Scarica':bp<0?'Carica':'Idle';
      bat=`<div class="mt-3 pt-3 border-t border-white/10"><div class="flex justify-between text-xs"><span class="text-gray-500">Batteria</span><span class="text-cyan-400">${soc}% ${dir} ${(Math.abs(bp)/1000).toFixed(1)}kW</span></div><div class="mt-1 h-1.5 bg-white/5 rounded-full overflow-hidden"><div class="h-full rounded-full" style="width:${soc}%;background:${soc>50?'#10b981':soc>20?'#fbbf24':'#ef4444'}"></div></div></div>`;
    }
    let dc='';
    if(inv.powerdc1!==null||inv.powerdc2!==null){
      dc=`<div class="mt-2 flex flex-wrap gap-2"><span class="text-xs px-2 py-0.5 bg-white/5 rounded text-gray-400">DC1: ${parseFloat(inv.powerdc1)||0}W</span><span class="text-xs px-2 py-0.5 bg-white/5 rounded text-gray-400">DC2: ${parseFloat(inv.powerdc2)||0}W</span></div>`;
    }
    return `<div class="glass rounded-2xl p-5 card-glow"><div class="flex items-center justify-between mb-3"><div class="flex items-center gap-2"><div class="w-3 h-3 rounded-full" style="background:${col}"></div><span class="text-sm font-semibold">${lbl}</span></div><span class="text-xs px-2 py-0.5 rounded-full ${on?'bg-green-500/20 text-green-400':'bg-red-500/20 text-red-400'}">${on?'Attivo':'Fermo'}</span></div><div class="flex items-baseline gap-1 mb-2"><span class="text-2xl font-bold" style="color:${col}">${p.toFixed(1)}</span><span class="text-xs text-gray-400">kW</span></div><div class="grid grid-cols-2 gap-2 text-xs"><div><span class="text-gray-500">Oggi</span><p class="font-medium text-gray-300">${yt.toFixed(1)} kWh</p></div><div><span class="text-gray-500">Totale</span><p class="font-medium text-gray-300">${ytot.toFixed(1)} MWh</p></div></div><p class="text-xs text-gray-600 mt-2">SN: ${sn}</p><p class="text-xs text-gray-600">Agg: ${inv.uploadTime||'--'}</p>${dc}${bat}</div>`;
  }).join('');
}

// ---- HELPERS ----
function setText(id, val) { const el=document.getElementById(id); if(el) el.textContent=val; }
function setBar(id, pct) { const el=document.getElementById(id); if(el) el.style.width=pct+'%'; }
function setStatus(type, text) {
  const dot=document.getElementById('status-dot'), lbl=document.getElementById('status-text');
  const c={online:'bg-green-400 pulse-dot',warning:'bg-yellow-400',error:'bg-red-400',offline:'bg-gray-500'};
  dot.className=`w-2 h-2 rounded-full ${c[type]||c.offline}`; lbl.textContent=text;
}

// ---- EXPORT CSV ----
let exportInited = false;
function initExportTab() {
  const now = new Date();
  if (!document.getElementById('csv-from').value) {
    document.getElementById('csv-from').value = now.toISOString().slice(0,10);
    document.getElementById('csv-to').value = now.toISOString().slice(0,10);
  }
  if (exportInited) return;
  exportInited = true;
  // Popola la select inverter nel pannello export
  fetch('/api/inverters').then(r=>r.json()).then(list => {
    const sel = document.getElementById('csv-inverter');
    list.forEach(inv => {
      const opt = document.createElement('option');
      opt.value = inv.sn;
      opt.textContent = INV_LABELS[inv.sn] || inv.sn;
      sel.appendChild(opt);
    });
  });
}

function setCsvPeriod(period) {
  const now = new Date();
  const to = now.toISOString().slice(0,10);
  let from = to;
  if (period === 'today') {
    from = to;
  } else if (period === 'week') {
    const d = new Date(now); d.setDate(d.getDate()-7);
    from = d.toISOString().slice(0,10);
  } else if (period === 'month') {
    const d = new Date(now); d.setMonth(d.getMonth()-1);
    from = d.toISOString().slice(0,10);
  } else if (period === 'year') {
    const d = new Date(now); d.setFullYear(d.getFullYear()-1);
    from = d.toISOString().slice(0,10);
  } else if (period === 'all') {
    from = '2020-01-01';
  }
  document.getElementById('csv-from').value = from;
  document.getElementById('csv-to').value = to;
}

function downloadCSV() {
  const from = document.getElementById('csv-from').value;
  const to = document.getElementById('csv-to').value;
  const inv = document.getElementById('csv-inverter').value;
  const mode = document.getElementById('csv-mode').value;

  if (!from || !to) {
    setText('csv-status', 'Seleziona le date di inizio e fine.');
    return;
  }
  if (from > to) {
    setText('csv-status', 'La data inizio deve essere precedente alla data fine.');
    return;
  }

  let url = `/api/export/csv?from=${from}&to=${to}&mode=${mode}`;
  if (inv) url += `&inverter=${inv}`;

  setText('csv-status', 'Download in corso...');

  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);

  setTimeout(() => {
    const label = inv ? (INV_LABELS[inv] || inv) : 'Impianto';
    setText('csv-status', `CSV scaricato: ${label} dal ${from} al ${to} (${mode === 'daily' ? 'riepilogo' : 'dettaglio'})`);
  }, 1000);
}
