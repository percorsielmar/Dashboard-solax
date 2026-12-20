require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

// Se DATABASE_URL e' impostata usa Postgres (Neon) con cache in memoria,
// altrimenti fallback su file JSON locali (sviluppo).
const USE_DB = !!process.env.DATABASE_URL;
let snapshotCache = {}; // { 'YYYY-MM-DD': [ {ts, inverters} ] }

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const SOLAX_API_BASE = 'https://www.eu.solaxcloud.com:9443/proxy/api';
const TOKEN_ID = process.env.SOLAX_TOKEN_ID;
const DEFAULT_SN = process.env.SOLAX_SN;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const POLL_INTERVAL = 5 * 60 * 1000; // 5 minuti
const PLANT_NAME = process.env.PLANT_NAME || 'Impianto Fotovoltaico';
const PLANT_CAPACITY_KWP = parseFloat(process.env.PLANT_NOMINAL_KWP) || 215;

// Inverter mostrati dalla dashboard: INVERTERS="SN:Etichetta,SN:Etichetta,..."
// Se vuoto, mostra tutti gli inverter restituiti dall'API.
const INVERTERS = (process.env.INVERTERS || '')
  .split(',').map(x => x.trim()).filter(Boolean)
  .map(x => { const [sn, ...l] = x.split(':'); return { sn: sn.trim(), label: (l.join(':') || sn).trim() }; });
const INV_LABELS = Object.fromEntries(INVERTERS.map(i => [i.sn, i.label]));
const INV_SET = new Set(INVERTERS.map(i => i.sn));
function filterInverters(invs) {
  if (!INV_SET.size || !Array.isArray(invs)) return invs;
  return invs.filter(i => INV_SET.has(i.inverterSN || i.inverterSn || i.sn));
}

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ---- IMPORTED HISTORICAL DATA (from SolaxCloud XLS exports) ----
// File versionato nel repo: sempre dalla cartella data del progetto,
// indipendentemente da DATA_DIR (che riguarda lo storage scrivibile).
const IMPORT_CSV = path.join(__dirname, 'data', 'solax_storico_completo.csv');
let importedHistory = {}; // { 'YYYY-MM-DD': { yield, feedIn, fromGrid, consumed } }

function loadImportedHistory() {
  if (!fs.existsSync(IMPORT_CSV)) return;
  const lines = fs.readFileSync(IMPORT_CSV, 'utf8').replace(/^\ufeff/, '').split('\n').slice(1); // skip header
  lines.forEach(line => {
    const parts = line.split(';');
    if (parts.length >= 5 && parts[0].match(/^\d{4}-\d{2}-\d{2}$/)) {
      importedHistory[parts[0]] = {
        yield: parseFloat(parts[1]) || 0,
        feedIn: parseFloat(parts[2]) || 0,
        fromGrid: parseFloat(parts[3]) || 0,
        consumed: parseFloat(parts[4]) || 0
      };
    }
  });
  console.log(`[Import] ${Object.keys(importedHistory).length} giorni di storico caricati`);
}
loadImportedHistory();

let importMtime = 0;
try { importMtime = fs.statSync(IMPORT_CSV).mtimeMs; } catch {}

// Ricarica lo storico importato se il file CSV e' stato aggiornato
// (es. dallo script di sync DataHub) senza riavviare il servizio.
function maybeReloadImport() {
  try {
    const m = fs.statSync(IMPORT_CSV).mtimeMs;
    if (m !== importMtime) {
      importMtime = m;
      importedHistory = {};
      loadImportedHistory();
    }
  } catch {}
}

// Helper: get day data merging imported + polled
function getDayData(dateStr) {
  const imported = importedHistory[dateStr] || null;
  const polled = loadDay(dateStr);
  return { imported, polled };
}

// Gli snapshot storici usano la chiave 'inverterSn' (n minuscola),
// le API live restituiscono 'inverterSN': accetta entrambe le forme.
function invSn(i) { return i.inverterSN || i.inverterSn || i.sn || ''; }

// Contatori cumulativi di rete/meter: presenti solo sull'inverter ibrido
function meterInv(invs) {
  return (invs || []).find(i => parseFloat(i.consumeenergy) > 0 || parseFloat(i.feedinenergy) > 0)
      || (invs || [])[0] || {};
}

// Riepilogo rete dal meter (Chint) collegato all'inverter ibrido.
// feedinpower [W]: > 0 immissione in rete, < 0 prelievo dalla rete.
// feedinenergy / consumeenergy [kWh]: contatori cumulativi immissione / prelievo.
let gridBaseline = { date: null, meter: null };

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function todayGridBaseline() {
  const today = localDateStr();
  if (gridBaseline.date === today && gridBaseline.meter) return gridBaseline.meter;
  const prev = loadDay(prevDateStr(today));
  const cur = loadDay(today);
  const snap = prev.length > 0 ? prev[prev.length - 1] : cur[0];
  gridBaseline = { date: today, meter: snap ? meterInv(snap.inverters) : null };
  return gridBaseline.meter;
}

function buildGridSummary(invs) {
  const m = meterInv(invs);
  if (m.feedinpower == null && m.feedinenergy == null && m.consumeenergy == null) return null;
  const r1 = v => Math.round(v * 10) / 10;
  const r2 = v => Math.round(v * 100) / 100;
  const netW = parseFloat(m.feedinpower) || 0;
  const feedInTotal = parseFloat(m.feedinenergy) || 0;
  const importTotal = parseFloat(m.consumeenergy) || 0;
  const base = todayGridBaseline();
  const delta = (tot, k) => base && base[k] != null ? r1(Math.max(0, tot - (parseFloat(base[k]) || 0))) : null;
  return {
    meterInverterSn: invSn(m),
    uploadTime: m.uploadTime || null,
    direction: netW > 0 ? 'export' : netW < 0 ? 'import' : 'idle',
    netPowerKw: r2(netW / 1000),
    feedInPowerKw: r2(Math.max(0, netW) / 1000),
    gridImportPowerKw: r2(Math.max(0, -netW) / 1000),
    feedInEnergyTotalKwh: r1(feedInTotal),
    gridImportEnergyTotalKwh: r1(importTotal),
    feedInTodayKwh: delta(feedInTotal, 'feedinenergy'),
    gridImportTodayKwh: delta(importTotal, 'consumeenergy')
  };
}

function prevDateStr(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// Metriche giornaliere da snapshot polled.
// 'yieldtoday' si azzera a mezzanotte LOCALE (~22:00 UTC in estate): l'ultimo
// snapshot del giorno UTC e' gia' azzerato -> usare il MAX del giorno.
// 'feedinenergy' e 'consumeenergy' (da rete) sono contatori cumulativi sul
// meter ibrido: il valore giornaliero e' il delta rispetto all'ultimo
// snapshot del giorno precedente (fallback: primo snapshot del giorno).
function dailyPolledMetrics(polled, prevPolled, inverterSN) {
  const pick = invs => inverterSN ? (invs || []).filter(i => invSn(i) === inverterSN) : (invs || []);
  let yieldMax = 0, peakPower = 0;
  for (const snap of polled) {
    const invs = pick(snap.inverters);
    const y = invs.reduce((s, i) => s + (parseFloat(i.yieldtoday) || 0), 0);
    if (y > yieldMax) yieldMax = y;
    const p = invs.reduce((s, i) => s + (parseFloat(i.acpower) || 0), 0) / 1000;
    if (p > peakPower) peakPower = p;
  }
  const out = { yield: Math.round(yieldMax * 10) / 10, peakPower: Math.round(peakPower * 10) / 10, snapshots: polled.length };
  if (!inverterSN && polled.length > 0) {
    const lastM = meterInv(polled[polled.length - 1].inverters);
    const baseM = (prevPolled && prevPolled.length > 0)
      ? meterInv(prevPolled[prevPolled.length - 1].inverters)
      : meterInv(polled[0].inverters);
    const delta = k => Math.max(0, (parseFloat(lastM[k]) || 0) - (parseFloat(baseM[k]) || 0));
    out.feedIn = Math.round(delta('feedinenergy') * 10) / 10;
    out.fromGrid = Math.round(delta('consumeenergy') * 10) / 10;
    out.consumed = Math.round((out.yield - out.feedIn + out.fromGrid) * 10) / 10;
  }
  return out;
}

// ---- DATA STORAGE ----
function todayFile() {
  const d = new Date();
  return path.join(DATA_DIR, `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}.json`);
}

function dateFile(dateStr) {
  return path.join(DATA_DIR, `${dateStr}.json`);
}

function loadDay(dateStr) {
  if (USE_DB) return snapshotCache[dateStr] || [];
  const f = dateFile(dateStr);
  if (!fs.existsSync(f)) return [];
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return []; }
}

// Elenco delle date disponibili (DB cache o file)
function availableDates() {
  if (USE_DB) return Object.keys(snapshotCache).sort();
  return fs.readdirSync(DATA_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => f.replace('.json', ''))
    .sort();
}

function saveSnapshot(inverters) {
  const ts = new Date().toISOString();
  const d = new Date();
  const dayStr = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;

  if (USE_DB) {
    if (!snapshotCache[dayStr]) snapshotCache[dayStr] = [];
    snapshotCache[dayStr].push({ ts, inverters });
    db.insertSnapshot(dayStr, ts, inverters).catch(e => console.error('[DB] Errore insert:', e.message));
    return;
  }

  const f = todayFile();
  const day = loadDay(path.basename(f, '.json'));
  day.push({ ts, inverters });
  fs.writeFileSync(f, JSON.stringify(day), 'utf8');
}

// ---- POLLING SOLAXCLOUD ----
let lastData = null;
const REALTIME_FRESH_MS = 2 * 60 * 1000;
const REALTIME_STALE_MS = 15 * 60 * 1000;

class SolaxApiError extends Error {
  constructor(data) {
    super(`risposta API non valida: exceptionCode=${data && data.code !== undefined ? data.code : (data && data.exceptionCode)} exception=${data && data.exception} body=${JSON.stringify(data).slice(0, 500)}`);
    this.name = 'SolaxApiError';
    this.data = data;
  }
}

// Una chiamata a getRealtimeInfo.do. Lancia SolaxApiError se l'API risponde
// con success=false / result non valido, altrimenti errori di rete/JSON.
async function fetchSolaxRealtime(sn) {
  const url = `${SOLAX_API_BASE}/getRealtimeInfo.do?tokenId=${TOKEN_ID}&sn=${sn}`;
  const response = await fetch(url);
  const data = await response.json();
  if (data.success && Array.isArray(data.result)) return { ...data, result: filterInverters(data.result) };
  throw new SolaxApiError(data);
}

function logSolaxError(where, error) {
  const t = new Date().toLocaleTimeString('it-IT');
  if (error instanceof SolaxApiError) {
    console.error(`[${t}] [${where}] Errore API Solax: ${error.message}`);
  } else {
    console.error(`[${t}] [${where}] Errore rete/JSON Solax: ${error.message}`);
  }
}

async function pollSolax() {
  try {
    const data = await fetchSolaxRealtime(DEFAULT_SN);
    lastData = { ts: new Date().toISOString(), inverters: data.result };
    saveSnapshot(data.result);
    console.log(`[${new Date().toLocaleTimeString('it-IT')}] Snapshot salvato - ${data.result.length} inverter`);
  } catch (error) {
    logSolaxError('polling', error);
  }
}

function realtimePayload(extra) {
  const age = Date.now() - new Date(lastData.ts).getTime();
  const payload = { success: true, result: lastData.inverters, gridSummary: buildGridSummary(lastData.inverters), dataTs: lastData.ts, ...extra };
  if (age > REALTIME_STALE_MS) payload.stale = true;
  return payload;
}

// ---- API ENDPOINTS ----

// Dati real-time: serve lastData se fresco (< 2 min), altrimenti una chiamata
// live a Solax (per non esaurire la quota del token pubblico).
app.get('/api/realtime', async (req, res) => {
  const sn = req.query.sn || DEFAULT_SN;
  const isDefault = sn === DEFAULT_SN;
  if (isDefault && lastData && Date.now() - new Date(lastData.ts).getTime() < REALTIME_FRESH_MS) {
    return res.json(realtimePayload());
  }
  try {
    const data = await fetchSolaxRealtime(sn);
    if (!isDefault) return res.json({ ...data, gridSummary: buildGridSummary(data.result), dataTs: new Date().toISOString() });
    lastData = { ts: new Date().toISOString(), inverters: data.result };
    return res.json(realtimePayload());
  } catch (error) {
    logSolaxError('realtime', error);
    if (isDefault && lastData) {
      return res.json(realtimePayload({ cached: true, cachedTs: lastData.ts }));
    }
    if (error instanceof SolaxApiError) return res.json(error.data);
    res.status(500).json({ error: error.message });
  }
});

// Dati giornalieri (serie temporale)
app.get('/api/history/day', (req, res) => {
  maybeReloadImport();
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const inverterSN = req.query.inverter || null;
  const snapshots = loadDay(date);
  
  // yieldtoday si azzera a mezzanotte locale: 'srotola' il reset mantenendo
  // per ogni inverter il massimo visto, cosi' la serie cumulata non crolla a 0.
  const maxYieldPerSn = {};
  const series = snapshots.map(snap => {
    const invs = inverterSN
      ? snap.inverters.filter(i => invSn(i) === inverterSN)
      : snap.inverters;
    snap.inverters.forEach(i => {
      const y = parseFloat(i.yieldtoday) || 0;
      const k = invSn(i);
      if (!(k in maxYieldPerSn) || y > maxYieldPerSn[k]) maxYieldPerSn[k] = y;
    });

    const totalPower = invs.reduce((s, i) => s + (parseFloat(i.acpower) || 0), 0) / 1000;
    const totalYield = inverterSN
      ? (maxYieldPerSn[inverterSN] || 0)
      : Object.values(maxYieldPerSn).reduce((s, v) => s + v, 0);
    const feedIn = invs.reduce((s, i) => s + (parseFloat(i.feedinpower) || 0), 0) / 1000;

    return {
      time: new Date(snap.ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }),
      ts: snap.ts,
      power: Math.round(totalPower * 10) / 10,
      yield: Math.round(totalYield * 10) / 10,
      feedIn: Math.round(feedIn * 10) / 10,
      inverters: snap.inverters.map(i => ({
        sn: invSn(i),
        power: (parseFloat(i.acpower) || 0) / 1000,
        yield: parseFloat(i.yieldtoday) || 0
      }))
    };
  });
  
  // Se non ci sono snapshot polling, prova dati importati
  if (series.length === 0 && !inverterSN) {
    const imported = importedHistory[date] || null;
    if (imported) {
      return res.json({
        date,
        points: 0,
        source: 'import',
        imported: {
          yield: imported.yield,
          feedIn: imported.feedIn,
          fromGrid: imported.fromGrid,
          consumed: imported.consumed
        },
        data: []
      });
    }
  }

  const totals = (!inverterSN && snapshots.length > 0)
    ? dailyPolledMetrics(snapshots, loadDay(prevDateStr(date)), null)
    : null;

  res.json({ date, points: series.length, data: series, totals });
});

// Confronto produzione / prelievo / immissione per un giorno LOCALE (Europe/Rome).
// I file snapshot sono per giorno del server (UTC sulla VPS): si leggono anche il giorno
// precedente e il successivo per coprire gli intervalli a cavallo della mezzanotte locale.
const LOCAL_TZ = 'Europe/Rome';
const localFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: LOCAL_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
function localParts(ms) {
  const p = Object.fromEntries(localFmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10), hm: `${p.hour}:${p.minute}` };
}

app.get('/api/history/grid-compare', (req, res) => {
  const date = req.query.date || localParts(Date.now()).date;
  const nextDate = new Date(date + 'T00:00:00Z');
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const snaps = [...loadDay(prevDateStr(date)), ...loadDay(date), ...loadDay(nextDate.toISOString().slice(0, 10))]
    .map(s => ({ ...s, ms: new Date(s.ts).getTime() }))
    .filter(s => s.ms && Array.isArray(s.inverters))
    .sort((a, b) => a.ms - b.ms);

  const r1 = v => Math.round(v * 10) / 10;
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, productionKwh: 0, gridImportKwh: 0, feedInKwh: 0 }));
  const points = [];
  // Ripartisce un delta di energia sull'intervallo (a, b] proporzionalmente alle ore locali attraversate.
  const spread = (a, b, prod, imp, exp) => {
    const step = 60 * 1000, n = Math.max(1, Math.round((b - a) / step));
    for (let k = 0; k < n; k++) {
      const lp = localParts(a + (k + 0.5) * (b - a) / n);
      if (lp.date !== date) continue;
      const h = hours[lp.hour];
      h.productionKwh += prod / n; h.gridImportKwh += imp / n; h.feedInKwh += exp / n;
    }
  };
  const MAX_GAP_MS = 30 * 60 * 1000;
  let prev = null, meterActive = false;
  for (const s of snaps) {
    const lp = localParts(s.ms);
    const m = meterInv(s.inverters);
    const netKw = (parseFloat(m.feedinpower) || 0) / 1000;
    const prodKw = s.inverters.reduce((t, i) => t + (parseFloat(i.acpower) || 0), 0) / 1000;
    if (lp.date === date) {
      if (netKw !== 0) meterActive = true;
      points.push({
        time: lp.hm, ts: s.ts,
        productionKw: r1(prodKw),
        gridImportKw: r1(Math.max(0, -netKw)),
        feedInKw: r1(Math.max(0, netKw)),
        consumptionKw: r1(Math.max(0, prodKw - netKw))
      });
    }
    if (prev && s.ms - prev.ms <= MAX_GAP_MS) {
      const prevY = Object.fromEntries(prev.inverters.map(i => [invSn(i), parseFloat(i.yieldtoday) || 0]));
      const prod = s.inverters.reduce((t, i) => {
        const y = parseFloat(i.yieldtoday) || 0, py = prevY[invSn(i)];
        return t + (py == null ? 0 : y >= py ? y - py : y);
      }, 0);
      const pm = meterInv(prev.inverters);
      const d = k => Math.max(0, (parseFloat(m[k]) || 0) - (parseFloat(pm[k]) || 0));
      if (localParts(s.ms).date === date && (d('consumeenergy') > 0 || d('feedinenergy') > 0)) meterActive = true;
      spread(prev.ms, s.ms, prod, d('consumeenergy'), d('feedinenergy'));
    }
    prev = s;
  }

  const hourly = hours.map(h => {
    const consumption = h.productionKwh - h.feedInKwh + h.gridImportKwh;
    return {
      hour: h.hour,
      label: `${String(h.hour).padStart(2, '0')}:00`,
      productionKwh: r1(h.productionKwh),
      gridImportKwh: r1(h.gridImportKwh),
      feedInKwh: r1(h.feedInKwh),
      consumptionKwh: r1(consumption),
      selfSufficiencyPct: consumption > 0 ? Math.round((1 - h.gridImportKwh / consumption) * 100) : null
    };
  });
  const sum = k => r1(hours.reduce((t, h) => t + h[k], 0));
  const totals = { productionKwh: sum('productionKwh'), gridImportKwh: sum('gridImportKwh'), feedInKwh: sum('feedInKwh') };
  totals.consumptionKwh = r1(totals.productionKwh - totals.feedInKwh + totals.gridImportKwh);
  totals.selfSufficiencyPct = totals.consumptionKwh > 0 ? Math.round((1 - totals.gridImportKwh / totals.consumptionKwh) * 100) : null;
  res.json({ date, timezone: LOCAL_TZ, points: points.length, meterActive, data: points, hourly, totals });
});

// Dati mensili (aggregati per giorno)
app.get('/api/history/month', (req, res) => {
  maybeReloadImport();
  const year = parseInt(req.query.year) || new Date().getFullYear();
  const month = parseInt(req.query.month) || (new Date().getMonth() + 1);
  const inverterSN = req.query.inverter || null;
  const monthStr = `${year}-${String(month).padStart(2, '0')}`;
  
  const days = [];
  for (let d = 1; d <= 31; d++) {
    const dateStr = `${monthStr}-${String(d).padStart(2, '0')}`;
    const { imported, polled } = getDayData(dateStr);
    
    if (polled.length > 0 && !inverterSN) {
      // Usa dati polling (più dettagliati) se disponibili e non filtrati per inverter
      const m = dailyPolledMetrics(polled, loadDay(prevDateStr(dateStr)), null);
      days.push({ date: dateStr, day: d, yield: m.yield, peakPower: m.peakPower, feedIn: m.feedIn, fromGrid: m.fromGrid, consumed: m.consumed, snapshots: polled.length, source: 'poll' });
    } else if (imported && !inverterSN) {
      // Usa dati importati da SolaxCloud
      days.push({ date: dateStr, day: d, yield: imported.yield, peakPower: 0, feedIn: imported.feedIn, fromGrid: imported.fromGrid, consumed: imported.consumed, snapshots: 0, source: 'import' });
    } else if (polled.length > 0 && inverterSN) {
      const m = dailyPolledMetrics(polled, null, inverterSN);
      days.push({ date: dateStr, day: d, yield: m.yield, peakPower: m.peakPower, snapshots: polled.length, source: 'poll' });
    }
    // Se non ci sono dati né importati né polled, skip
  }
  
  const totalYield = days.reduce((s, d) => s + d.yield, 0);
  res.json({ month: monthStr, days, totalYield: Math.round(totalYield * 10) / 10 });
});

// Dati annuali (aggregati per mese)
app.get('/api/history/year', (req, res) => {
  maybeReloadImport();
  const year = parseInt(req.query.year) || new Date().getFullYear();
  const inverterSN = req.query.inverter || null;
  
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const monthStr = `${year}-${String(m).padStart(2, '0')}`;
    let monthYield = 0;
    let monthPeak = 0;
    let monthFeedIn = 0;
    let monthFromGrid = 0;
    let monthConsumed = 0;
    let daysWithData = 0;
    
    for (let d = 1; d <= 31; d++) {
      const dateStr = `${monthStr}-${String(d).padStart(2, '0')}`;
      const { imported, polled } = getDayData(dateStr);
      
      if (polled.length > 0 && !inverterSN) {
        daysWithData++;
        const dm = dailyPolledMetrics(polled, loadDay(prevDateStr(dateStr)), null);
        monthYield += dm.yield;
        monthFeedIn += dm.feedIn || 0;
        monthFromGrid += dm.fromGrid || 0;
        monthConsumed += dm.consumed || 0;
        monthPeak = Math.max(monthPeak, dm.peakPower);
      } else if (imported && !inverterSN) {
        daysWithData++;
        monthYield += imported.yield;
        monthFeedIn += imported.feedIn;
        monthFromGrid += imported.fromGrid;
        monthConsumed += imported.consumed;
      } else if (polled.length > 0 && inverterSN) {
        daysWithData++;
        const dm = dailyPolledMetrics(polled, null, inverterSN);
        monthYield += dm.yield;
        monthPeak = Math.max(monthPeak, dm.peakPower);
      }
    }
    
    const monthNames = ['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];
    months.push({
      month: m,
      label: monthNames[m-1],
      yield: Math.round(monthYield * 10) / 10,
      peakPower: Math.round(monthPeak * 10) / 10,
      feedIn: Math.round(monthFeedIn * 10) / 10,
      fromGrid: Math.round(monthFromGrid * 10) / 10,
      consumed: Math.round(monthConsumed * 10) / 10,
      daysWithData
    });
  }
  
  const totalYield = months.reduce((s, m) => s + m.yield, 0);
  res.json({ year, months, totalYield: Math.round(totalYield * 10) / 10 });
});

// Anni disponibili
app.get('/api/history/years', (req, res) => {
  const years = new Set();
  Object.keys(importedHistory).forEach(d => years.add(parseInt(d.substring(0, 4))));
  availableDates().forEach(d => years.add(parseInt(d.substring(0, 4))));
  res.json({ years: [...years].sort() });
});

// Lista date disponibili
app.get('/api/history/dates', (req, res) => {
  res.json({ dates: availableDates() });
});

// ---- ANALISI COSTI & BOLLETTA ----
// Archivio bollette mensile: { 'YYYY-MM': { numeroFattura, dataEmissione, scadenza,
//   periodoRiferimento, statoPagamento, kwhPrelevati, spesaTotale,
//   costoUnitarioDefault, costoUnitarioManuale, costoUnitario } }
const BOLLETTE_FILE = path.join(DATA_DIR, 'bollette.json');
let bollette = {};
try { bollette = JSON.parse(fs.readFileSync(BOLLETTE_FILE, 'utf8')); } catch {}
const saveBollette = () => fs.writeFileSync(BOLLETTE_FILE, JSON.stringify(bollette, null, 2), 'utf8');

// '01/04/2026 - 30/04/2026' -> '2026-04' (usa la fine del periodo)
function monthFromPeriodo(p) {
  const m = /(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2})\/(\d{2})\/(\d{4})/.exec(p || '');
  return m ? `${m[6]}-${m[5]}` : null;
}

app.get('/api/bollette', (req, res) => res.json(bollette));

app.post('/api/bollette', express.json(), (req, res) => {
  const b = req.body || {};
  const month = b.month || monthFromPeriodo(b.periodoRiferimento);
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    return res.status(400).json({ error: 'month richiesto in formato YYYY-MM (o periodoRiferimento "DD/MM/YYYY - DD/MM/YYYY")' });
  }
  const kwh = parseFloat(b.kwhPrelevati), spesa = parseFloat(b.spesaTotale);
  if (!(kwh >= 0) || !(spesa >= 0)) {
    return res.status(400).json({ error: 'kwhPrelevati e spesaTotale devono essere numeri >= 0' });
  }
  const cuDef = parseFloat(b.costoUnitarioDefault);
  const cuMan = parseFloat(b.costoUnitarioManuale ?? b.costoUnitario);
  const cuDefault = Number.isFinite(cuDef) && cuDef > 0 ? cuDef : (kwh > 0 ? spesa / kwh : null);
  const f1 = parseFloat(b.f1), f2 = parseFloat(b.f2), f3 = parseFloat(b.f3);
  const prev = bollette[month] || {};
  bollette[month] = {
    numeroFattura: b.numeroFattura ?? prev.numeroFattura ?? null,
    dataEmissione: b.dataEmissione ?? prev.dataEmissione ?? null,
    scadenza: b.scadenza ?? prev.scadenza ?? null,
    periodoRiferimento: b.periodoRiferimento ?? prev.periodoRiferimento ?? null,
    statoPagamento: b.statoPagamento ?? prev.statoPagamento ?? null,
    metodoPagamento: b.metodoPagamento ?? prev.metodoPagamento ?? null,
    imponibile: b.imponibile ?? prev.imponibile ?? null,
    iva: b.iva ?? prev.iva ?? null,
    pod: b.pod ?? prev.pod ?? null,
    potenzaImpegnataKw: b.potenzaImpegnataKw ?? prev.potenzaImpegnataKw ?? null,
    potenzaMaxKw: b.potenzaMaxKw ?? prev.potenzaMaxKw ?? null,
    extra: { ...(prev.extra || {}), ...(b.extra || {}) },
    tipoDato: b.tipoDato || 'reale',
    kwhPrelevati: kwh,
    f1: Number.isFinite(f1) ? f1 : null,
    f2: Number.isFinite(f2) ? f2 : null,
    f3: Number.isFinite(f3) ? f3 : null,
    spesaTotale: spesa,
    costoUnitarioDefault: cuDefault,
    costoUnitarioManuale: Number.isFinite(cuMan) && cuMan > 0 ? cuMan : null,
    costoUnitario: Number.isFinite(cuMan) && cuMan > 0 ? cuMan : cuDefault
  };
  saveBollette();
  res.json({ ok: true, bollette });
});

app.delete('/api/bollette/:month', (req, res) => {
  delete bollette[req.params.month];
  saveBollette();
  res.json({ ok: true });
});

// Aggregati energetici di un mese (polled + import) usati dall'analisi costi
function monthlyEnergy(monthStr) {
  let yield_ = 0, feedIn = 0, fromGrid = 0, consumed = 0, daysWithData = 0;
  for (let d = 1; d <= 31; d++) {
    const dateStr = `${monthStr}-${String(d).padStart(2, '0')}`;
    const { imported, polled } = getDayData(dateStr);
    if (polled.length > 0) {
      const m = dailyPolledMetrics(polled, loadDay(prevDateStr(dateStr)), null);
      yield_ += m.yield;
      feedIn += m.feedIn || 0;
      fromGrid += m.fromGrid || 0;
      consumed += m.consumed || 0;
      daysWithData++;
    } else if (imported) {
      yield_ += imported.yield;
      feedIn += imported.feedIn;
      fromGrid += imported.fromGrid;
      consumed += imported.consumed;
      daysWithData++;
    }
  }
  const r = x => Math.round(x * 10) / 10;
  return { yield: r(yield_), feedIn: r(feedIn), fromGrid: r(fromGrid), consumed: r(consumed), daysWithData };
}

app.get('/api/costi', (req, res) => {
  maybeReloadImport();
  const year = parseInt(req.query.year) || new Date().getFullYear();
  const monthNames = ['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const monthStr = `${year}-${String(m).padStart(2, '0')}`;
    const e = monthlyEnergy(monthStr);
    const bill = bollette[monthStr] || null;

    const autoconsumo = Math.round(Math.max(0, e.yield - e.feedIn) * 10) / 10;
    const kwhPrelevati = bill ? bill.kwhPrelevati : null;
    const consumoTotale = kwhPrelevati != null ? Math.round((autoconsumo + kwhPrelevati) * 10) / 10 : null;
    const quotaAutoconsumo = consumoTotale > 0 ? Math.round(autoconsumo / consumoTotale * 1000) / 10 : null;
    const costoUnitario = bill ? (bill.costoUnitario || null) : null;
    const costoMedio = (bill && consumoTotale > 0) ? Math.round(bill.spesaTotale / consumoTotale * 10000) / 10000 : null;
    const risparmio = (costoUnitario != null && consumoTotale != null)
      ? Math.round(autoconsumo * costoUnitario * 100) / 100 : null;
    const costoSenzaFV = (costoUnitario != null && consumoTotale != null)
      ? Math.round(consumoTotale * costoUnitario * 100) / 100 : null;

    months.push({
      month: monthStr, label: monthNames[m - 1],
      produzione: e.yield, feedIn: e.feedIn, fromGrid: e.fromGrid, daysWithData: e.daysWithData,
      autoconsumo, kwhPrelevati, consumoTotale, quotaAutoconsumo,
      spesa: bill ? bill.spesaTotale : null, costoUnitario, costoMedio,
      risparmio, costoSenzaFV, hasBill: !!bill
    });
  }
  res.json({ year, months });
});

// ---- EXPORT CSV ----
app.get('/api/export/csv', (req, res) => {
  maybeReloadImport();
  const from = req.query.from;
  const to = req.query.to;
  const inverterSN = req.query.inverter || '';
  const mode = req.query.mode || 'detail'; // detail | daily

  if (!from || !to) return res.status(400).json({ error: 'Parametri from e to obbligatori' });

  // Raccogli tutte le date nel range (DB cache o file)
  const rangeFiles = availableDates().filter(d => d >= from && d <= to);


  let csvRows = [];

  // Raccogli tutte le date nel range (importate + polled)
  const allDates = new Set();
  rangeFiles.forEach(f => allDates.add(f.replace('.json', '')));
  Object.keys(importedHistory).filter(d => d >= from && d <= to).forEach(d => allDates.add(d));
  const sortedDates = [...allDates].sort();

  if (mode === 'daily') {
    // Una riga per giorno con riepilogo
    csvRows.push(['Data','Produzione PV (kWh)','Feed-in (kWh)','Da Rete (kWh)','Consumo (kWh)','Fonte'].join(';'));

    sortedDates.forEach(dateStr => {
      const { imported, polled } = getDayData(dateStr);

      if (polled.length > 0 && !inverterSN) {
        const m = dailyPolledMetrics(polled, loadDay(prevDateStr(dateStr)), null);
        csvRows.push([dateStr, m.yield.toFixed(1), (m.feedIn ?? '').toString(), (m.fromGrid ?? '').toString(), (m.consumed ?? '').toString(), 'polling'].join(';'));
      } else if (imported && !inverterSN) {
        csvRows.push([dateStr, imported.yield, imported.feedIn, imported.fromGrid, imported.consumed, 'import'].join(';'));
      } else if (polled.length > 0 && inverterSN) {
        const m = dailyPolledMetrics(polled, null, inverterSN);
        csvRows.push([dateStr, m.yield.toFixed(1), '', '', '', 'polling'].join(';'));
      }
    });
  } else {
    // Dettaglio: una riga per snapshot
    if (inverterSN) {
      // CSV per singolo inverter
      csvRows.push(['Data','Ora','Inverter','Nome','Potenza AC (W)','Produzione Oggi (kWh)','Produzione Totale (kWh)','Feed-in (W)','Feed-in Energy (kWh)','Consumo Energy (kWh)','DC1 (W)','DC2 (W)','DC3 (W)','DC4 (W)','SOC (%)','Bat Power (W)','Stato'].join(';'));

      rangeFiles.forEach(file => {
        const dateStr = file.replace('.json', '');
        const snapshots = loadDay(dateStr);
        snapshots.forEach(snap => {
          const inv = snap.inverters.find(i => invSn(i) === inverterSN);
          if (!inv) return;
          const time = new Date(snap.ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          csvRows.push([
            dateStr, time, inverterSN, INV_LABELS[inverterSN] || inverterSN,
            inv.acpower || 0, inv.yieldtoday || 0, inv.yieldtotal || 0,
            inv.feedinpower || 0, inv.feedinenergy || 0, inv.consumeenergy || 0,
            inv.powerdc1 || 0, inv.powerdc2 || 0, inv.powerdc3 || 0, inv.powerdc4 || 0,
            inv.soc || '', inv.batPower || '', inv.inverterStatus || ''
          ].join(';'));
        });
      });
    } else {
      // CSV globale (tutti gli inverter aggregati + dettaglio per-inverter)
      csvRows.push(['Data','Ora','Potenza Totale (kW)','Produzione Oggi Totale (kWh)','Inverter Attivi'].join(';'));
      // Prima sezione: aggregato
      rangeFiles.forEach(file => {
        const dateStr = file.replace('.json', '');
        const snapshots = loadDay(dateStr);
        snapshots.forEach(snap => {
          const time = new Date(snap.ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          const totalP = snap.inverters.reduce((s, i) => s + (parseFloat(i.acpower) || 0), 0) / 1000;
          const totalY = snap.inverters.reduce((s, i) => s + (parseFloat(i.yieldtoday) || 0), 0);
          const active = snap.inverters.filter(i => (parseFloat(i.acpower) || 0) > 0).length;
          csvRows.push([dateStr, time, totalP.toFixed(1), totalY.toFixed(1), active].join(';'));
        });
      });

      // Seconda sezione: dettaglio per inverter
      csvRows.push('');
      csvRows.push('--- DETTAGLIO PER INVERTER ---');
      csvRows.push(['Data','Ora','Inverter','Nome','Potenza AC (W)','Produzione Oggi (kWh)','Produzione Totale (kWh)','Stato'].join(';'));

      rangeFiles.forEach(file => {
        const dateStr = file.replace('.json', '');
        const snapshots = loadDay(dateStr);
        snapshots.forEach(snap => {
          const time = new Date(snap.ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          snap.inverters.forEach(inv => {
            const sn = invSn(inv);
            csvRows.push([
              dateStr, time, sn, INV_LABELS[sn] || sn,
              inv.acpower || 0, inv.yieldtoday || 0, inv.yieldtotal || 0, inv.inverterStatus || ''
            ].join(';'));
          });
        });
      });
    }
  }

  const label = inverterSN ? (INV_LABELS[inverterSN] || inverterSN) : 'impianto';
  const filename = `fv_${label.replace(/[^a-zA-Z0-9]/g,'_')}_${from}_${to}_${mode}.csv`;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  // BOM per Excel
  res.send('\ufeff' + csvRows.join('\n'));
});

// Snapshot grezzi recenti (per DAE-O auto-warmup)
app.get('/api/snapshots/recent', (req, res) => {
  const days = Math.min(parseInt(req.query.days) || 7, 30);
  const dates = availableDates();
  const recentDates = dates.slice(-days);

  const snapshots = [];
  for (const dateStr of recentDates) {
    const dayData = loadDay(dateStr);
    for (const snap of dayData) {
      snapshots.push({ ts: snap.ts, inverters: snap.inverters });
    }
  }

  res.json({ count: snapshots.length, days: recentDates.length, snapshots });
});

// Lista inverter (dal lastData)
app.get('/api/inverters', (req, res) => {
  if (lastData && lastData.inverters) {
    const list = lastData.inverters.map(i => ({
      sn: invSn(i),
      type: i.inverterType,
      power: (parseFloat(i.acpower) || 0) / 1000
    }));
    return res.json(list);
  }
  res.json([]);
});

// Config
app.get('/api/config', (req, res) => {
  res.json({
    tokenConfigured: !!TOKEN_ID,
    snConfigured: DEFAULT_SN && DEFAULT_SN !== 'INSERIRE_QUI_IL_NUMERO_SERIALE',
    defaultSN: DEFAULT_SN,
    plantName: PLANT_NAME,
    capacityKwp: PLANT_CAPACITY_KWP,
    inverters: INVERTERS
  });
});

// Vista Kiosk fullscreen per TV/schermi fissi (display pubblico reception/hall)
app.get('/kiosk', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'kiosk.html'));
});

// Fallback SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

async function start() {
  if (USE_DB) {
    try {
      await db.initDb();
      snapshotCache = await db.loadAllSnapshots();
      console.log(`[DB] Connesso a Postgres - ${Object.keys(snapshotCache).length} giorni in cache`);
    } catch (e) {
      console.error('[DB] Errore connessione:', e.message);
    }
  }

  app.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`  ${PLANT_NAME} ${PLANT_CAPACITY_KWP} kWp - Dashboard Energetica`);
    console.log(`========================================`);
    console.log(`  Server attivo su: http://localhost:${PORT}`);
    console.log(`  Token API: ${TOKEN_ID ? 'OK' : 'MANCANTE'}`);
    console.log(`  SN Modulo: ${DEFAULT_SN || 'DA CONFIGURARE'}`);
    console.log(`  Storage: ${USE_DB ? 'Postgres (Neon)' : DATA_DIR}`);
    console.log(`  Polling ogni ${POLL_INTERVAL/60000} min`);
    console.log(`========================================\n`);

    // Primo fetch immediato, poi polling
    pollSolax();
    setInterval(pollSolax, POLL_INTERVAL);
  });
}

start();
