'use strict';
// =====================================================================
//  OFDM LAB · UNP — Dashboard (GitHub Pages + Supabase, solo lectura)
//  La clave "publishable" es pública por diseño: la tabla debe tener RLS
//  que solo permita SELECT. Nunca colocar aquí la service_role ni el
//  token del dispositivo.
// =====================================================================
const cfg = {
  supabaseUrl: 'https://kevmpcrsfpotltqpxnvd.supabase.co',
  publishableKey: 'sb_publishable_dWczetPbr7EdiW477R5v2g_gtbLt-KV',
  refreshMs: 5000,
  staleAfterMs: 30000,
  historyLimit: 500
};

const $ = id => document.getElementById(id);
const configured = Boolean(cfg.supabaseUrl && cfg.publishableKey);
const root = String(cfg.supabaseUrl || '').replace(/\/$/, '');
const COLS = 'id,created_at,seq,valid_frames,invalid_frames,bit_errors,total_bits,evm,scenario';
const urlLatest = `${root}/rest/v1/ofdm_measurements?select=${COLS},points,waveform&order=id.desc&limit=1`;
const urlHistory = `${root}/rest/v1/ofdm_measurements?select=${COLS}&order=id.desc&limit=${cfg.historyLimit}`;
const urlPCM = `${root}/rest/v1/ofdm_measurements?select=id,created_at,scenario,points,total_bits,bit_errors&scenario=like.PCM*&order=id.desc&limit=60`;

let latest = null, history = [], pcmRecords = [], pcmFilas = [], ojoRecords = [], lastSig = '';
const urlOjo = esc => `${root}/rest/v1/ofdm_measurements?select=id,waveform&scenario=eq.${encodeURIComponent(esc)}&order=id.desc&limit=15`;

// ---------------------------------------------------------------------
//  Modelo OFDM: idéntico a ofdm_comun.h / canal.h del firmware
// ---------------------------------------------------------------------
const N = 64, CP = 16, R10 = Math.sqrt(10), ES_EB_DB = 10 * Math.log10(4);
const TAPS_MULTI = [[0, 0.85, 0], [3, -0.30, 0.25], [7, 0.15, -0.10]];
const TAPS_ISI = [[0, 0.85, 0], [4, 0.25, 0.20], [22, -0.35, 0.30]];

function xorshift(st) {                            // xorshift32 con aritmética de 32 bits
  let s = st.s;
  s ^= s << 13; s >>>= 0;
  s ^= s >>> 17;
  s ^= s << 5;
  st.s = s >>> 0;
  return st.s;
}
function semilla(seq) {
  const s = (0xA5C3E291 ^ Math.imul(seq >>> 0, 0x9E3779B9)) >>> 0;
  return s || 0x12345678;
}
// Mapeo Gray por eje (igual que ofdm_comun.h): nivel 2i − (L−1), bits = Gray(i)
const MAPEOS = { BPSK: { k: 1, nombre: 'BPSK' }, QPSK: { k: 2, nombre: 'QPSK' }, '16QAM': { k: 4, nombre: '16-QAM' }, '64QAM': { k: 6, nombre: '64-QAM' } };
const grayCod = i => i ^ (i >> 1);
const grayDec = g => { let n = g; for (let s = g >> 1; s; s >>= 1) n ^= s; return n; };
const normaMap = m => (m === 'BPSK' ? 1 : m === 'QPSK' ? Math.SQRT2 : m === '64QAM' ? Math.sqrt(42) : R10);
function mapearJS(v, m) {
  if (m === 'BPSK') return [2 * (v & 1) - 1, 0];
  const mm = MAPEOS[m].k / 2, L = 1 << mm, a = normaMap(m);
  return [(2 * grayDec(v >> mm) - (L - 1)) / a, (2 * grayDec(v & (L - 1)) - (L - 1)) / a];
}
const decidirEjeJS = (x, mm) => { const L = 1 << mm; return grayCod(Math.max(0, Math.min(L - 1, Math.floor((x + L) / 2)))); };
function demapearJS(I, Q, m) {
  if (m === 'BPSK') return decidirEjeJS(I, 1);
  const mm = MAPEOS[m].k / 2, a = normaMap(m);
  return (decidirEjeJS(I * a, mm) << mm) | decidirEjeJS(Q * a, mm);
}
// Umbrales de decisión de un eje (en unidades normalizadas)
const umbralesEje = m => { if (m === 'BPSK') return [0]; const L = 1 << (MAPEOS[m].k / 2), a = normaMap(m); return Array.from({ length: L - 1 }, (_, j) => (2 * (j + 1) - L) / a); };
const nivelesEje = m => { const L = m === 'BPSK' ? 2 : 1 << (MAPEOS[m].k / 2), a = normaMap(m); return Array.from({ length: L }, (_, i) => (2 * i - (L - 1)) / a); };

// Primeros 64 símbolos PRBS de la trama 'seq' (mismo xorshift32 del firmware): [I, Q, bits]
function simbolosTx(seq, m = '16QAM') {
  const k = MAPEOS[m].k, st = { s: semilla(seq) }, X = [];
  for (let j = 0; j < N; j++) {
    let b = 0;
    for (let i = 0; i < k; i++) b = (b << 1) | (xorshift(st) & 1);
    X.push([...mapearJS(b, m), b]);
  }
  return X;
}
const TW = Array.from({ length: N }, (_, m) => [Math.cos(2 * Math.PI * m / N), Math.sin(2 * Math.PI * m / N)]);
function idft(X) {                                 // x[n] = (1/N) Σ X[k] e^{j2πkn/N}
  const x = [];
  for (let n = 0; n < N; n++) {
    let re = 0, im = 0;
    for (let k = 0; k < N; k++) {
      const [c, s] = TW[(k * n) % N];
      re += X[k][0] * c - X[k][1] * s;
      im += X[k][0] * s + X[k][1] * c;
    }
    x.push([re / N, im / N]);
  }
  return x;
}
function paprDB(x) {
  let pico = 0, media = 0;
  for (const [a, b] of x) { const p = a * a + b * b; media += p; if (p > pico) pico = p; }
  return 10 * Math.log10(pico / (media / x.length));
}
function respuestaCanal(taps) {                    // |H[k]| normalizado a energía 1
  const e = taps.reduce((s, t) => s + t[1] * t[1] + t[2] * t[2], 0);
  return Array.from({ length: N }, (_, k) => {
    let hr = 0, hi = 0;
    for (const [d, a, b] of taps) {
      const w = -2 * Math.PI * k * d / N;
      hr += a * Math.cos(w) - b * Math.sin(w);
      hi += a * Math.sin(w) + b * Math.cos(w);
    }
    return Math.sqrt((hr * hr + hi * hi) / e);
  });
}
const H_MULTI = respuestaCanal(TAPS_MULTI);

// ---------------------------------------------------------------------
//  Teoría
// ---------------------------------------------------------------------
function erfc(x) {                                 // Numerical Recipes, error < 1.2e-7
  const z = Math.abs(x), t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}
const lin = db => Math.pow(10, db / 10);
const berAWGN = eb => 0.375 * erfc(Math.sqrt(0.4 * lin(eb)));
const berMultiZF = eb => H_MULTI.reduce((s, h) => s + 0.375 * erfc(Math.sqrt(0.4 * h * h * lin(eb))), 0) / N;
const evmTeo = (eb, k = 4) => 100 / Math.sqrt(k * lin(eb));
// BER teórica con Gray: BPSK/QPSK = ½ erfc(√γ);  M-QAM ≈ (2/k)(1 − 1/√M) erfc(√(3kγ / 2(M−1)))
function berMod(m, eb) {
  const g = lin(eb);
  if (m === 'BPSK' || m === 'QPSK') return 0.5 * erfc(Math.sqrt(g));
  const k = MAPEOS[m].k, M = 1 << k;
  return (2 / k) * (1 - 1 / Math.sqrt(M)) * erfc(Math.sqrt(3 * k * g / (2 * (M - 1))));
}
function ebn0Para(m, ber) {                        // Eb/N0 (dB) que da esa BER (bisección)
  let a = -5, b = 30;
  for (let i = 0; i < 60; i++) { const c = (a + b) / 2; berMod(m, c) > ber ? (a = c) : (b = c); }
  return (a + b) / 2;
}
const LS_DB = 10 * Math.log10(2);                  // estimación LS con un preámbulo: ruido ×2

// ---------------------------------------------------------------------
//  Escenarios (nombres generados por el ESP32-S3)
// ---------------------------------------------------------------------
const FAM = {
  AWGN_CSI:   { label: 'AWGN · CSI perfecta',          color: 's1', shape: 'circle', short: 'CSI' },
  AWGN_LS:    { label: 'AWGN · estimación LS + ZF',    color: 's2', shape: 'square', short: 'LS' },
  MULTI_LS:   { label: 'Multitrayecto · LS + ZF',      color: 's3', shape: 'tri',    short: 'Multi LS' },
  MULTI_NOEQ: { label: 'Multitrayecto · sin ecualizar', color: 'neutral', shape: 'dia', short: 'sin ecualizar' },
  ISI_LS:     { label: 'Eco > CP (ISI) · LS + ZF',     color: 'bad', shape: 'dia', short: 'ISI' },
  MONO_AWGN_CSI:   { label: 'Monoportadora · AWGN',          color: 's4', shape: 'tridown', short: 'Mono' },
  MONO_MULTI_NOEQ: { label: 'Monoportadora · multitrayecto', color: 'neutral', shape: 'dia', short: 'Mono multi' },
  MONO_IDEAL:      { label: 'Monoportadora · sin canal' },
  IDEAL:      { label: 'Sin canal (validación)' },
  SIN_RUIDO_DIGITAL: { label: 'Enlace digital sin canal (v1)' }
};
const ORDEN = ['IDEAL', 'AWGN_CSI', 'AWGN_LS', 'MULTI_NOEQ', 'MULTI_LS', 'ISI_LS', 'MONO_IDEAL', 'MONO_AWGN_CSI', 'MONO_MULTI_NOEQ', 'SIN_RUIDO_DIGITAL'];

// Nombres: [PCM_SENO_8B_1000HZ_ | TXT_HUF_ | TXT_ASCII_][BPSK_|QPSK_|QAM64_][MONO_]canal[_SINFRX][_TAU2][_A50]
//   -> {pcm:{fuente,n,fs}, txt:{huf}, map, mono, canal, eb, fam, sinFrx, tau (en T/4), alfa}
function parseEsc(code) {
  const pm = /^PCM_(SENO|ADC)_(\d+)B_(\d+)HZ_(.+)$/.exec(code || '');
  if (pm) return { ...parseEsc(pm[4]), code, pcm: { fuente: pm[1], n: +pm[2], fs: +pm[3] } };
  const tm = /^TXT_(HUF|ASCII)_(.+)$/.exec(code || '');
  if (tm) return { ...parseEsc(tm[2]), code, txt: { huf: tm[1] === 'HUF' } };
  const m = /^(?:(BPSK|QPSK|QAM64)_)?(MONO_)?(?:IDEAL|(AWGN|MULTI|ISI)_(CSI|LS|NOEQ)_(-?\d+)DB)(_SINFRX)?(?:_TAU(\d))?(?:_A(\d+))?$/.exec(code || '');
  if (m) {
    const base = m[3] ? `${m[3]}_${m[4]}` : 'IDEAL';
    return { code, map: m[1] ? (m[1] === 'QAM64' ? '64QAM' : m[1]) : '16QAM', mono: !!m[2], canal: m[3] || 'IDEAL',
             eb: m[5] != null ? +m[5] : null, fam: (m[2] ? 'MONO_' : '') + base, sinFrx: !!m[6], tau: m[7] ? +m[7] : 0,
             alfa: m[8] ? +m[8] / 100 : 0.35 };
  }
  return { code: code || '—', map: '16QAM', canal: 'OTRO', eb: null, fam: code || '', tau: 0, sinFrx: false, alfa: 0.35 };
}
const modLabel = p => (p.map && p.map !== '16QAM' ? `${MAPEOS[p.map].nombre} · ` : '');
const sufPulso = p => (p.sinFrx ? ' · sin filtro RX' : '') + (p.tau ? ` · muestreo +${['', 'T/4', 'T/2', '3T/4'][p.tau]}` : '') + (p.alfa !== 0.35 ? ` · α = ${p.alfa.toFixed(2)}` : '');
const canalLabel = p => (p.fam === 'IDEAL' ? 'sin canal' : p.fam === 'MONO_IDEAL' ? 'monoportadora sin canal' : (FAM[p.fam]?.label || p.fam) + (p.eb != null ? ` ${p.eb} dB` : '')) + sufPulso(p);
const escLabel = p => (p.pcm ? `PCM ${p.pcm.n} bits · ${p.pcm.fs} Hz · ${modLabel(p)}${canalLabel(p)}`
  : p.txt ? `Texto ${p.txt.huf ? 'Huffman' : 'ASCII'} · ${modLabel(p)}${canalLabel(p)}`
  : modLabel(p) + (FAM[p.fam]?.label || p.code) + sufPulso(p));
const pulsoIdeal = p => !p.tau && !p.sinFrx;

// Señal de prueba del ESP32-S3: 0,55 sen(2π50t) + 0,35 sen(2π120t + 0,7)
const TONOS = [50, 120], FMAX = 120, PX_SENO = (0.55 * 0.55 + 0.35 * 0.35) / 2;
const sqnrTeo = (px, n) => 10 * Math.log10(3 * px) + 6.0206 * n;
const snrPCMTeo = (px, n, pb) => 10 * Math.log10(3 * px * Math.pow(4, n) / (1 + 4 * pb * (Math.pow(4, n) - 1)));
function statsPCM(points) {                       // pares [x original, x reconstruida]
  const v = (points || []).filter(q => Array.isArray(q) && q.length >= 2).map(q => [+q[0], +q[1]]);
  if (!v.length) return null;
  const px = v.reduce((s, [a]) => s + a * a, 0) / v.length;
  const pe = v.reduce((s, [a, b]) => s + (a - b) * (a - b), 0) / v.length;
  return { v, px, pe, snr: pe > 0 ? 10 * Math.log10(px / pe) : Infinity };
}
function berTeorica(p) {                           // {v, aprox}
  if (p.fam === 'IDEAL' || p.fam === 'MONO_IDEAL' || p.fam === 'SIN_RUIDO_DIGITAL') return { v: 0, aprox: false };
  if (p.eb == null || !pulsoIdeal(p)) return null;   // con ISI no aplica la fórmula
  if (p.fam === 'AWGN_CSI' || p.fam === 'MONO_AWGN_CSI') return { v: berMod(p.map || '16QAM', p.eb), aprox: false };
  if ((p.map || '16QAM') !== '16QAM') return null;
  if (p.fam === 'AWGN_LS') return { v: berAWGN(p.eb - LS_DB), aprox: true };
  if (p.fam === 'MULTI_LS') return { v: berMultiZF(p.eb - LS_DB), aprox: true };
  return null;
}
const evmTeorica = p => ((p.fam === 'AWGN_CSI' || p.fam === 'MONO_AWGN_CSI') && pulsoIdeal(p) && !p.pcm && !p.txt ? evmTeo(p.eb, MAPEOS[p.map || '16QAM'].k) : null);

// Coseno alzado (P(f) y p(t)) y su raíz, con T = 1
function cosenoAlzadoF(f, a) {
  const x = Math.abs(f), f1 = (1 - a) / 2, f2 = (1 + a) / 2;
  if (x <= f1) return 1;
  if (x > f2) return 0;
  return 0.5 * (1 + Math.cos(Math.PI / a * (x - f1)));
}
function cosenoAlzadoT(t, a) {
  const den = 1 - Math.pow(2 * a * t, 2);
  const sinc = Math.abs(t) < 1e-9 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
  if (Math.abs(den) < 1e-6) return (Math.PI / 4) * (Math.abs(1 / (2 * a)) < 1e-9 ? 1 : Math.sin(Math.PI / (2 * a)) / (Math.PI / (2 * a)));
  return sinc * Math.cos(Math.PI * a * t) / den;
}
function raizCosenoAlzadoT(t, a) {                 // misma fórmula que disenarRRC() del firmware
  if (Math.abs(t) < 1e-9) return 1 - a + 4 * a / Math.PI;
  if (Math.abs(Math.abs(4 * a * t) - 1) < 1e-6)
    return (a / Math.SQRT2) * ((1 + 2 / Math.PI) * Math.sin(Math.PI / (4 * a)) + (1 - 2 / Math.PI) * Math.cos(Math.PI / (4 * a)));
  return (Math.sin(Math.PI * t * (1 - a)) + 4 * a * t * Math.cos(Math.PI * t * (1 + a))) / (Math.PI * t * (1 - Math.pow(4 * a * t, 2)));
}

// ---------------------------------------------------------------------
//  Formato
// ---------------------------------------------------------------------
const SUP = { '-': '⁻', 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
function sci(v, d = 2) {
  if (v == null || !Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  const [m, e] = v.toExponential(d).split('e');
  return `${m}×10${String(+e).split('').map(c => SUP[c]).join('')}`;
}
const fixed = (v, n = 2) => (Number.isFinite(Number(v)) ? Number(v).toFixed(n) : '—');
const intf = v => (Number.isFinite(Number(v)) ? Number(v).toLocaleString('es-PE') : '—');
const escHTML = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const berOf = r => (r && r.total_bits > 0 ? r.bit_errors / r.total_bits : null);

// ---------------------------------------------------------------------
//  Navegación y estado
// ---------------------------------------------------------------------
const PAGES = { inicio: 'Inicio', arquitectura: 'Arquitectura', monitor: 'Monitor en vivo', analisis: 'Análisis BER / EVM', laboratorio: 'Laboratorio virtual', resultados: 'Resultados', proyecto: 'Acerca del proyecto' };
function currentPage() { const p = (location.hash || '#inicio').slice(1); return PAGES[p] ? p : 'inicio'; }
function navigate() {
  const actual = currentPage();
  document.querySelectorAll('.page').forEach(x => x.classList.toggle('active', x.dataset.page === actual));
  document.querySelectorAll('nav a').forEach(x => x.classList.toggle('active', x.dataset.page === actual));
  $('crumb').textContent = PAGES[actual];
  drawAll();
}
addEventListener('hashchange', navigate);

function setState(kind, text) {
  $('notice').className = 'notice ' + kind;
  $('notice').textContent = text;
  $('connect-badge').textContent = kind === 'online' ? 'EN LÍNEA' : kind === 'offline' ? 'SIN CONEXIÓN' : 'SIN CONFIGURAR';
  $('sidebar-mode').textContent = kind === 'online' ? 'Datos publicados en la nube' : kind === 'offline' ? 'Últimos datos almacenados' : 'Configura Supabase';
  $('side-light').classList.toggle('off', kind !== 'online');
}

async function getJSON(url) {
  const r = await fetch(url, { headers: { apikey: cfg.publishableKey }, cache: 'no-store' });
  if (!r.ok) throw Error('HTTP ' + r.status);
  const d = await r.json();
  if (!Array.isArray(d)) throw Error('respuesta inválida');
  return d;
}
async function fetchData() {
  if (!configured) { setState('offline', 'MODO SIN CONFIGURAR · Revisa la configuración de Supabase en app.js. No se mostrarán datos inventados.'); return; }
  try {
    const [l, h, pc] = await Promise.all([getJSON(urlLatest), getJSON(urlHistory), getJSON(urlPCM).catch(() => [])]);
    latest = l[0] || null;
    history = h;
    pcmRecords = pc;
    ojoRecords = latest && parseEsc(latest.scenario).mono ? await getJSON(urlOjo(latest.scenario)).catch(() => []) : [];
    const fresh = latest && Date.now() - Date.parse(latest.created_at) < cfg.staleAfterMs;
    setState(fresh ? 'online' : 'offline', !latest ? 'Sin mediciones publicadas todavía'
      : fresh ? 'Enlace activo · última medición recibida de la nube'
      : 'Sin mediciones recientes · se muestra el último registro guardado');
    const sig = `${latest?.id}|${h.length}|${h[0]?.id}|${pc[0]?.id}|${ojoRecords.length}`;
    if (sig !== lastSig) { lastSig = sig; render(); }
  } catch (e) {
    setState('offline', 'Sin conexión con Supabase (' + e.message + '). Se conservan los últimos datos recibidos.');
  }
}

// ---------------------------------------------------------------------
//  Resumen por escenario: el registro con más bits evaluados
// ---------------------------------------------------------------------
function resumen() {
  const best = new Map();
  for (const r of history) {
    if (!(r.total_bits > 0)) continue;
    const c = best.get(r.scenario);
    if (!c || r.total_bits > c.total_bits) best.set(r.scenario, r);
  }
  return [...best.values()].map(r => ({ ...r, p: parseEsc(r.scenario), ber: berOf(r) })).filter(r => !r.p.pcm && !r.p.txt)
    .sort((a, b) => ((ORDEN.indexOf(a.p.fam) + 99) % 99) - ((ORDEN.indexOf(b.p.fam) + 99) % 99) || (a.p.eb ?? 0) - (b.p.eb ?? 0));
}

// ---------------------------------------------------------------------
//  Huffman canónico: MISMO algoritmo que construirHuffman() del firmware
// ---------------------------------------------------------------------
function huffmanJS(txt) {
  const sim = [], frec = [];
  for (const ch of txt) {
    const c = ch.charCodeAt(0);
    let j = sim.indexOf(c);
    if (j < 0) { sim.push(c); frec.push(0); j = sim.length - 1; }
    frec[j]++;
  }
  const n = sim.length, lon = new Array(n).fill(1);
  if (n > 1) {                                     // se fusionan los dos nodos de menor peso
    const peso = [...frec], padre = new Array(n).fill(-1), vivo = new Array(n).fill(true);
    let total = n;
    for (let paso = 0; paso < n - 1; paso++) {
      let a = -1, b = -1;
      for (let i = 0; i < total; i++) {
        if (!vivo[i]) continue;
        if (a < 0 || peso[i] < peso[a]) { b = a; a = i; } else if (b < 0 || peso[i] < peso[b]) b = i;
      }
      peso[total] = peso[a] + peso[b]; padre[total] = -1; vivo[total] = true;
      padre[a] = padre[b] = total; vivo[a] = vivo[b] = false; total++;
    }
    for (let i = 0; i < n; i++) { let d = 0; for (let x = i; padre[x] >= 0; x = padre[x]) d++; lon[i] = Math.min(15, d); }
  }
  const ord = [...Array(n).keys()].sort((x, y) => lon[x] - lon[y] || sim[x] - sim[y]);   // canónico
  const cod = new Array(n);
  let c = 0;
  ord.forEach((i, t) => { if (t) c = (c + 1) << (lon[i] - lon[ord[t - 1]]); cod[i] = c; });
  return { n, sim, frec, lon, cod };
}
function textoDePares(points) {                    // pares [ASCII enviado, recibido] / 100
  let tx = '', rx = '';
  for (const q of points || []) {
    if (!Array.isArray(q)) continue;
    const a = Number(q[0]), b = Number(q[1]);
    if (a > 0.3 && a < 1.3) tx += String.fromCharCode(Math.round(a * 100));
    if (b > 0.3 && b < 1.3) rx += String.fromCharCode(Math.round(b * 100));
  }
  return { tx, rx };
}
function renderTexto(d, p) {
  const { tx, rx } = textoDePares(d.points);
  if (!tx) { $('txt-tag').textContent = 'SIN DATOS'; return; }
  let malos = 0;
  const vis = c => (c === ' ' ? '␣' : escHTML(c));
  $('txt-tx').innerHTML = [...tx].map(vis).join('');
  $('txt-rx').innerHTML = [...tx].map((c, i) => { const r = rx[i]; const ok = r === c; if (!ok) malos++;
    return `<span class="${ok ? 'ok' : 'bad'}">${r === undefined ? '·' : vis(r)}</span>`; }).join('');
  $('txt-tag').textContent = malos ? `${malos} CARÁCTER${malos === 1 ? '' : 'ES'} ERRÓNEO${malos === 1 ? '' : 'S'}` : 'MENSAJE EXACTO';
  $('txt-sub').textContent = `${p.txt.huf ? 'Huffman: la tabla viaja en la trama y el UNO R4 decodifica solo. Un error de bit puede desincronizar el resto' : 'ASCII de 8 bits: un error de bit daña un solo carácter'} · ${modLabel(p)}${canalLabel(p)}`;
  const h = huffmanJS(tx), n = tx.length;
  let H = 0, Lm = 0, datos = 0;
  for (let j = 0; j < h.n; j++) { const pj = h.frec[j] / n; H -= pj * Math.log2(pj); Lm += pj * h.lon[j]; datos += h.frec[j] * h.lon[j]; }
  const tabla = 6 + 11 * h.n + 6, ascii = 6 + 8 * n;
  $('txt-H').textContent = H.toFixed(3);
  $('txt-L').textContent = Lm.toFixed(3);
  $('txt-eta').textContent = `${(100 * H / Lm).toFixed(1)} %`;
  $('txt-bits').textContent = p.txt.huf ? `${datos + tabla}` : `${ascii}`;
  $('txt-bits-sub').textContent = `ASCII ${8 * n} · Huffman ${datos} + tabla ${tabla}`;
  $('huf-table').innerHTML = [...Array(h.n).keys()].sort((a, b) => h.frec[b] - h.frec[a] || h.sim[a] - h.sim[b]).map(j => {
    const pj = h.frec[j] / n;
    return `<tr><td>«${vis(String.fromCharCode(h.sim[j]))}»</td><td>${h.frec[j]}</td><td>${pj.toFixed(3)}</td><td>${(-Math.log2(pj)).toFixed(2)}</td><td>${h.cod[j].toString(2).padStart(h.lon[j], '0')}</td><td>${h.lon[j]}</td></tr>`; }).join('');
}

// ---------------------------------------------------------------------
//  Render de textos y tablas
// ---------------------------------------------------------------------
function render() {
  const d = latest;
  if (d) {
    const p = parseEsc(d.scenario), bt = berTeorica(p), et = p.pcm ? null : evmTeorica(p);
    $('esc-label').textContent = escLabel(p);
    $('esc-code').textContent = p.code;
    $('esc-eb').textContent = p.eb != null ? `${p.eb} dB` : p.fam === 'IDEAL' ? 'Sin ruido' : '—';
    $('esc-es').innerHTML = p.eb != null ? `E<sub>s</sub>/N<sub>0</sub> = ${(p.eb + ES_EB_DB).toFixed(2)} dB` : 'Canal ideal';
    $('esc-bert').textContent = bt ? (bt.aprox ? '≈ ' : '') + sci(bt.v) : '—';
    const evm = Number(d.evm);
    const ebEst = evm > 0 ? -20 * Math.log10(evm / 100) - ES_EB_DB : null;
    $('esc-ebest').textContent = ebEst != null && p.fam !== 'IDEAL' ? `${ebEst.toFixed(1)} dB` : '—';

    $('seq').textContent = intf(d.seq);
    $('valid').textContent = intf(d.valid_frames);
    $('invalid').textContent = intf(d.invalid_frames);
    $('ber').textContent = sci(berOf(d));
    $('ber-sub').textContent = `${intf(d.bit_errors)} errores / ${intf(d.total_bits)} bits`;
    $('bits').textContent = intf(d.total_bits);
    $('evm').textContent = evm < 0.01 ? `${sci(evm)} %` : `${fixed(evm)} %`;
    $('evm-sub').textContent = p.pcm ? 'Por decisión (con PCM el RX no conoce los bits)' : et ? `Teoría: ${fixed(et)} %` : 'Error de constelación';
    $('time').textContent = new Date(d.created_at).toLocaleTimeString('es-PE');

    // Vista de la fuente PCM (muestreo, cuantización, reconstrucción)
    const pcm = p.pcm, st = pcm ? statsPCM(d.points) : null;
    $('qam-sub').textContent = p.mono ? '64 primeros símbolos y_k a la salida del muestreador (t = kT), antes del detector'
      : '64 símbolos del primer símbolo de datos, después de la FFT y la ecualización';
    $('sig-panel').hidden = !pcm;
    $('txt-panel').hidden = !p.txt;
    $('qam-panel').hidden = !!pcm || !!p.txt;
    if (p.txt) renderTexto(d, p);
    $('pcm-view').hidden = !pcm;
    if (pcm && st) {
      const L = Math.pow(2, pcm.n), pb = berOf(d) || 0;
      $('pcm-fs').textContent = `${intf(pcm.fs)} Hz`;
      $('pcm-nyq').textContent = pcm.fuente === 'SENO'
        ? (pcm.fs > 2 * FMAX ? `Cumple Nyquist: fs > 2·${FMAX} = ${2 * FMAX} Hz` : `fs < ${2 * FMAX} Hz: hay aliasing`)
        : `Ts = ${(1000 / pcm.fs).toFixed(2)} ms · ADC GPIO4`;
      $('pcm-n').textContent = `${pcm.n} bits`;
      $('pcm-L').textContent = `L = ${intf(L)} niveles · Δ = ${(2 / L).toPrecision(3)}`;
      $('pcm-sqnr').textContent = `${sqnrTeo(st.px, pcm.n).toFixed(1)} dB`;
      $('pcm-snr').textContent = Number.isFinite(st.snr) ? `${st.snr.toFixed(1)} dB` : '∞';
      $('pcm-snr-sub').textContent = `Teoría con Pb = ${sci(pb)}: ${snrPCMTeo(st.px, pcm.n, pb).toFixed(1)} dB`;
    }
  }

  // Tabla de escenarios PCM (último registro de cada uno)
  const vistos = new Set(), filasPCM = [];
  for (const r of pcmRecords) {
    if (vistos.has(r.scenario)) continue;
    vistos.add(r.scenario);
    const p = parseEsc(r.scenario), st = statsPCM(r.points);
    if (!p.pcm || !st) continue;
    filasPCM.push({ r, p, st, pb: berOf(r) || 0 });
  }
  filasPCM.sort((a, b) => a.p.pcm.n - b.p.pcm.n || (a.p.eb ?? -99) - (b.p.eb ?? -99));
  $('pcmtable').innerHTML = filasPCM.length ? filasPCM.map(({ r, p, st, pb }) => `<tr>
    <td>${escHTML(canalLabel(p))}${p.pcm.fuente === 'ADC' ? ' (ADC)' : ''}</td><td>${p.pcm.n}</td><td>${intf(p.pcm.fs)} Hz</td>
    <td>${sci(berOf(r))}</td><td>${Number.isFinite(st.snr) ? st.snr.toFixed(1) + ' dB' : '∞'}</td>
    <td>${snrPCMTeo(st.px, p.pcm.n, pb).toFixed(1)} dB</td></tr>`).join('')
    : '<tr><td colspan="6">Sin datos todavía</td></tr>';
  pcmFilas = filasPCM;

  // Tabla de modulaciones: eficiencia vs potencia necesaria
  const medMod = m => resumen().filter(r => r.p.map === m && r.p.fam === 'AWGN_CSI' && pulsoIdeal(r.p)).length;
  $('modtable').innerHTML = ['BPSK', 'QPSK', '16QAM', '64QAM'].map(m => { const k = MAPEOS[m].k;
    return `<tr><td>${MAPEOS[m].nombre}</td><td>${k}</td><td>${(k * 64 / 80).toFixed(1).replace('.', ',')} bit/s/Hz</td><td>${ebn0Para(m, 1e-3).toFixed(1).replace('.', ',')} dB</td><td>${medMod(m)}</td></tr>`; }).join('');

  // Tabla de formación de pulsos, ISI y sincronismo
  const porEsc = Object.fromEntries(resumen().map(r => [r.scenario, r]));
  const FILAS_PULSO = [
    ['MONO_AWGN_CSI_10DB', 'Referencia del modelo: filtro TX y RX acoplados, muestreo en t = kT. Debe coincidir con la teoría.'],
    ['MONO_AWGN_CSI_10DB_TAU1', 'Muestrear T/4 tarde: p(t) ya no vale 0 en los demás kT → ISI, el ojo se cierra.'],
    ['MONO_AWGN_CSI_10DB_TAU2', 'Muestrear T/2 tarde: ISI fuerte, ojo cerrado.'],
    ['MONO_AWGN_CSI_10DB_SINFRX', 'Sin filtro RX: P(f) = H<sub>T</sub>(f) no cumple Nyquist (ISI) y no se filtra el ruido.'],
    ['MONO_MULTI_NOEQ_20DB', 'Multitrayecto en monoportadora: h<sub>C</sub>(t) produce ISI y sin ecualizador queda un piso.'],
    ['MULTI_LS_20DB', 'El mismo canal con OFDM: el CP y el ecualizador LS + ZF lo resuelven.'],
    ['AWGN_CSI_10DB_TAU1', 'OFDM sin ecualizador con muestreo T/4 tarde: también falla.'],
    ['AWGN_LS_10DB', 'OFDM con LS + ZF y muestreo correcto (referencia de OFDM con estimación).'],
    ['AWGN_LS_10DB_TAU1', 'OFDM con LS + ZF y muestreo T/4 tarde: el ecualizador absorbe el error de sincronismo.'],
    ['AWGN_LS_10DB_TAU2', 'Con T/2 se anula el borde de la banda: por eso 802.11a deja nulas esas subportadoras.'],
  ];
  const filasP = FILAS_PULSO.filter(([k]) => porEsc[k]);
  $('pulso-tag').textContent = filasP.length ? `${filasP.length} ESCENARIOS` : 'SIN DATOS';
  $('pulsotable').innerHTML = filasP.length ? filasP.map(([k, txt]) => { const r = porEsc[k];
    return `<tr><td>${escHTML((FAM[r.p.fam]?.label || r.p.code) + (r.p.eb != null ? ` · ${r.p.eb} dB` : '') + sufPulso(r.p))}</td><td>${sci(r.ber)}</td><td>${fixed(r.evm, 2)}</td><td class="wrap">${txt}</td></tr>`; }).join('')
    : '<tr><td colspan="4">Sin datos todavía</td></tr>';

  $('records').innerHTML = history.length ? history.slice(0, 60).map(x => `<tr>
    <td>${new Date(x.created_at).toISOString().replace('T', ' ').slice(0, 19)}</td>
    <td>${escHTML(x.scenario)}</td><td>${intf(x.seq)}</td><td>${intf(x.valid_frames)}</td><td>${intf(x.invalid_frames)}</td>
    <td>${intf(x.total_bits)}</td><td>${sci(berOf(x))}</td><td>${fixed(x.evm, 3)}</td></tr>`).join('')
    : '<tr><td colspan="8">Sin datos todavía</td></tr>';

  const res = resumen();
  $('summary').innerHTML = res.length ? res.map(r => {
    const bt = berTeorica(r.p), et = evmTeorica(r.p);
    return `<tr><td>${escHTML(escLabel(r.p))}</td><td>${r.p.eb != null ? r.p.eb + ' dB' : '—'}</td>
      <td>${intf(r.total_bits)}</td><td>${intf(r.bit_errors)}</td><td>${sci(r.ber)}</td>
      <td>${bt ? (bt.aprox ? '≈ ' : '') + sci(bt.v) : '—'}</td><td>${fixed(r.evm, 2)}</td><td>${et ? fixed(et, 2) : '—'}</td></tr>`;
  }).join('') : '<tr><td colspan="8">Sin datos todavía</td></tr>';
  drawAll();
}

// ---------------------------------------------------------------------
//  Gráficas en canvas (nítidas en pantallas HiDPI) + tooltips
// ---------------------------------------------------------------------
const css = getComputedStyle(document.documentElement);
const C = Object.fromEntries(['s1', 's2', 's3', 's4', 'neutral', 'bad', 'plot'].map(k => [k, css.getPropertyValue('--' + k).trim()]));
const INK = '#c9dbee', MUTED = '#8eabc8', GRID = '#1f3650', GRID_MINOR = '#182c44', AXIS = '#3a5878';
const hits = {}, hitMode = { ccdf: 'x', hfreq: 'x', senal: 'x', espectro: 'x', pf: 'x', pt: 'x' };

function prep(id) {
  const c = $(id);
  if (!c || !c.offsetParent) return null;          // página oculta: no se dibuja
  if (!c.dataset.bw) { c.dataset.bw = c.width; c.dataset.bh = c.height; }
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const w = c.clientWidth;
  const h = Math.max(230, Math.round(w * c.dataset.bh / c.dataset.bw));
  c.style.height = h + 'px';
  c.width = Math.round(w * dpr);
  c.height = Math.round(h * dpr);
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = C.plot;
  ctx.fillRect(0, 0, w, h);
  hits[id] = [];
  return { c, ctx, w, h, id };
}

function placeholder(g, s) {
  g.ctx.font = '15px system-ui';
  g.ctx.fillStyle = MUTED;
  g.ctx.textAlign = 'center';
  g.ctx.fillText(s, g.w / 2, g.h / 2);
}

// Ejes con rejilla discreta. o = {x0,x1,y0,y1,logY,xt,yt,xlab,ylab,yfmt,xfmt,square}
function axes(g, o) {
  const { ctx } = g;
  const m = { l: o.ml ?? 60, r: 16, t: 14, b: 44 };
  let pw = g.w - m.l - m.r, ph = g.h - m.t - m.b;
  if (o.square) { const s = Math.min(pw, ph); m.l += (pw - s) / 2; pw = ph = s; }
  const L = Math.log10;
  const X = v => m.l + (v - o.x0) / (o.x1 - o.x0) * pw;
  const Y = o.logY ? v => m.t + (1 - (L(v) - L(o.y0)) / (L(o.y1) - L(o.y0))) * ph
                   : v => m.t + (1 - (v - o.y0) / (o.y1 - o.y0)) * ph;
  ctx.lineWidth = 1;
  if (o.logY) {                                    // rejilla menor 2..9 por década
    ctx.strokeStyle = GRID_MINOR;
    for (let e = Math.floor(L(o.y0)); e < Math.ceil(L(o.y1)); e++)
      for (let k = 2; k < 10; k++) {
        const v = k * Math.pow(10, e);
        if (v <= o.y0 || v >= o.y1) continue;
        ctx.beginPath(); ctx.moveTo(m.l, Y(v)); ctx.lineTo(m.l + pw, Y(v)); ctx.stroke();
      }
  }
  ctx.font = '11.5px system-ui';
  ctx.fillStyle = MUTED;
  ctx.strokeStyle = GRID;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (const v of o.yt) {
    ctx.beginPath(); ctx.moveTo(m.l, Y(v)); ctx.lineTo(m.l + pw, Y(v)); ctx.stroke();
    ctx.fillText(o.yfmt ? o.yfmt(v) : v, m.l - 7, Y(v));
  }
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (const v of o.xt) {
    ctx.beginPath(); ctx.moveTo(X(v), m.t); ctx.lineTo(X(v), m.t + ph); ctx.stroke();
    ctx.fillText(o.xfmt ? o.xfmt(v) : v, X(v), m.t + ph + 6);
  }
  ctx.strokeStyle = AXIS;
  ctx.strokeRect(m.l + 0.5, m.t + 0.5, pw - 1, ph - 1);
  ctx.fillStyle = INK; ctx.font = '12px system-ui';
  if (o.xlab) { ctx.textBaseline = 'bottom'; ctx.fillText(o.xlab, m.l + pw / 2, g.h - 4); }
  if (o.ylab) {
    ctx.save(); ctx.translate(13, m.t + ph / 2); ctx.rotate(-Math.PI / 2);
    ctx.textBaseline = 'middle'; ctx.fillText(o.ylab, 0, 0); ctx.restore();
  }
  const clip = () => { ctx.save(); ctx.beginPath(); ctx.rect(m.l, m.t, pw, ph); ctx.clip(); };
  return { X, Y, m, pw, ph, clip };
}

function marker(ctx, shape, x, y, r, color, hollow) {
  ctx.beginPath();
  if (shape === 'square') ctx.rect(x - r * 0.88, y - r * 0.88, r * 1.76, r * 1.76);
  else if (shape === 'tri') { ctx.moveTo(x, y - r * 1.2); ctx.lineTo(x + r * 1.1, y + r * 0.8); ctx.lineTo(x - r * 1.1, y + r * 0.8); ctx.closePath(); }
  else if (shape === 'tridown') { ctx.moveTo(x, y + r * 1.2); ctx.lineTo(x + r * 1.1, y - r * 0.8); ctx.lineTo(x - r * 1.1, y - r * 0.8); ctx.closePath(); }
  else if (shape === 'dia') { ctx.moveTo(x, y - r * 1.25); ctx.lineTo(x + r * 1.25, y); ctx.lineTo(x, y + r * 1.25); ctx.lineTo(x - r * 1.25, y); ctx.closePath(); }
  else ctx.arc(x, y, r, 0, 2 * Math.PI);
  if (hollow) { ctx.fillStyle = C.plot; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = color; ctx.stroke(); }
  else { ctx.lineWidth = 2; ctx.strokeStyle = C.plot; ctx.stroke(); ctx.fillStyle = color; ctx.fill(); }
}
function polyline(ctx, pts, color, width = 2, dash = []) {
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.setLineDash(dash); ctx.lineWidth = width; ctx.strokeStyle = color; ctx.lineJoin = 'round';
  ctx.stroke(); ctx.setLineDash([]);
}
const range = (a, b, s) => { const r = []; for (let v = a; v <= b + 1e-9; v += s) r.push(+v.toFixed(6)); return r; };
const decades = (a, b) => { const r = []; for (let e = Math.round(Math.log10(a)); e <= Math.round(Math.log10(b)); e++) r.push(Math.pow(10, e)); return r; };
const expFmt = v => '10' + String(Math.round(Math.log10(v))).split('').map(c => SUP[c]).join('');

// ----- Arquitectura: respuesta al impulso vs. CP -----
function drawTaps() {
  const g = prep('taps'); if (!g) return;
  const norm = t => { const e = Math.sqrt(t.reduce((s, x) => s + x[1] * x[1] + x[2] * x[2], 0)); return t.map(([d, a, b]) => [d, Math.hypot(a, b) / e]); };
  const ax = axes(g, { x0: -1, x1: 25, y0: 0, y1: 1, xt: [0, 4, 8, 12, 16, 20, 24], yt: [0, 0.25, 0.5, 0.75, 1], xlab: 'retardo (muestras)', ylab: '|h[l]|', yfmt: v => v.toFixed(2) });
  const { ctx } = g;
  ctx.fillStyle = 'rgba(54,110,160,.28)';
  ctx.fillRect(ax.X(0), ax.m.t, ax.X(CP) - ax.X(0), ax.ph);
  ctx.fillStyle = INK; ctx.font = '12px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  ctx.fillText('CP = 16 muestras', ax.X(0) + 6, ax.m.t + 6);
  for (const [taps, col, shape, off, name] of [[norm(TAPS_MULTI), C.s1, 'circle', -0.22, 'Multitrayecto'], [norm(TAPS_ISI), C.s3, 'square', 0.22, 'Eco ISI']]) {
    for (const [d, a] of taps) {
      const x = ax.X(d + off), y = ax.Y(a);
      ctx.beginPath(); ctx.moveTo(x, ax.Y(0)); ctx.lineTo(x, y); ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.stroke();
      marker(ctx, shape, x, y, 5, col);
      hits.taps.push({ x, y, html: `<b>${name}</b><br><span class="k">Retardo:</span> ${d} muestras<br><span class="k">|h|:</span> ${a.toFixed(3)}${d > CP ? '<br>Supera el CP → ISI' : ''}` });
    }
  }
  const x22 = ax.X(22 + 0.22);
  ctx.fillStyle = INK; ctx.textAlign = 'right';
  ctx.fillText('22 > 16 → ISI', x22 - 8, ax.Y(0.5));
}

// ----- Arquitectura: |H[k]| del canal multitrayecto -----
function drawHfreq() {
  const g = prep('hfreq'); if (!g) return;
  const db = H_MULTI.map(h => 20 * Math.log10(h));
  const ax = axes(g, { x0: 0, x1: 63, y0: -12, y1: 6, xt: [0, 8, 16, 24, 32, 40, 48, 56, 63], yt: [-12, -9, -6, -3, 0, 3, 6], xlab: 'subportadora k', ylab: '|H[k]| (dB)' });
  const { ctx } = g;
  ctx.strokeStyle = '#4b6b8c'; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(ax.X(0), ax.Y(0)); ctx.lineTo(ax.X(63), ax.Y(0)); ctx.stroke(); ctx.setLineDash([]);
  polyline(ctx, db.map((v, k) => [ax.X(k), ax.Y(v)]), C.s1, 2);
  db.forEach((v, k) => hits.hfreq.push({ x: ax.X(k), y: ax.Y(v), html: `<b>Subportadora ${k}</b><br><span class="k">|H[k]|:</span> ${v.toFixed(2)} dB<br><span class="k">SNR efectiva:</span> ${v >= 0 ? '+' : ''}${v.toFixed(1)} dB` }));
  const kmin = db.indexOf(Math.min(...db));
  marker(ctx, 'circle', ax.X(kmin), ax.Y(db[kmin]), 4.5, C.s1);
  ctx.fillStyle = INK; ctx.font = '12px system-ui'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  ctx.fillText(`nulo: ${db[kmin].toFixed(1)} dB (k = ${kmin})`, ax.X(kmin) - 10, ax.Y(db[kmin]));
}
// ----- Monitor: constelación -----
function drawQAM() {
  const g = prep('qam'); if (!g) return;
  const p = latest?.points;
  if (!Array.isArray(p) || !p.length) { placeholder(g, 'Esperando puntos I/Q reales'); $('qam-tag').textContent = 'SIN DATOS'; return; }
  const lim = 1.6, t = [-1.5, -1, -0.5, 0, 0.5, 1, 1.5];
  const ax = axes(g, { x0: -lim, x1: lim, y0: -lim, y1: lim, xt: t, yt: t, square: true, xlab: 'I (en fase)', ylab: 'Q (cuadratura)', ml: 50 });
  const { ctx } = g;
  const m = parseEsc(latest.scenario).map || '16QAM', kb = MAPEOS[m].k;
  ctx.strokeStyle = '#5a7c9c'; ctx.setLineDash([5, 4]); ctx.lineWidth = 1;
  for (const v of umbralesEje(m)) {
    ctx.beginPath(); ctx.moveTo(ax.X(v), ax.Y(-lim)); ctx.lineTo(ax.X(v), ax.Y(lim)); ctx.stroke();
    if (m !== 'BPSK') { ctx.beginPath(); ctx.moveTo(ax.X(-lim), ax.Y(v)); ctx.lineTo(ax.X(lim), ax.Y(v)); ctx.stroke(); }
  }
  ctx.setLineDash([]);
  ctx.strokeStyle = '#6f8fae'; ctx.lineWidth = 1.5;
  const tam = m === '64QAM' ? 3 : 5;
  for (const i of nivelesEje(m)) for (const q of (m === 'BPSK' ? [0] : nivelesEje(m))) ctx.strokeRect(ax.X(i) - tam, ax.Y(q) - tam, 2 * tam, 2 * tam);

  const tx = simbolosTx(latest.seq, m);
  const cl = v => Math.max(-lim, Math.min(lim, v));
  let err = 0;
  ax.clip();
  p.forEach((pt, k) => {
    if (!Array.isArray(pt) || pt.length < 2) return;
    const [I, Q] = [Number(pt[0]), Number(pt[1])];
    if (!Number.isFinite(I + Q)) return;
    const got = demapearJS(I, Q, m), ok = got === tx[k][2];
    const x = ax.X(cl(I)), y = ax.Y(cl(Q));
    if (!ok) {
      err++;
      ctx.beginPath(); ctx.moveTo(ax.X(tx[k][0]), ax.Y(tx[k][1])); ctx.lineTo(x, y);
      ctx.strokeStyle = 'rgba(229,84,75,.55)'; ctx.lineWidth = 1.2; ctx.stroke();
      ctx.strokeStyle = C.bad; ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.moveTo(x - 4.5, y - 4.5); ctx.lineTo(x + 4.5, y + 4.5); ctx.moveTo(x + 4.5, y - 4.5); ctx.lineTo(x - 4.5, y + 4.5); ctx.stroke();
    } else marker(ctx, 'circle', x, y, m === '64QAM' ? 3 : 4, C.s1);
    const bits = b => b.toString(2).padStart(kb, '0');
    hits.qam.push({ x, y, html: `<b>Subportadora ${k}</b><br><span class="k">Recibido:</span> ${I.toFixed(3)} ${Q < 0 ? '−' : '+'} j${Math.abs(Q).toFixed(3)}<br><span class="k">Enviado:</span> ${bits(tx[k][2])}  <span class="k">Decidido:</span> ${bits(got)}<br>${ok ? 'Decisión correcta' : 'Error de símbolo'}` });
  });
  ctx.restore();
  $('qam-tag').textContent = `${MAPEOS[m].nombre} · ${err} ERROR${err === 1 ? '' : 'ES'} DE SÍMBOLO`;
}

// ----- Monitor: señal OFDM con prefijo cíclico -----
// ----- Monitor (monoportadora): diagrama de ojo a la salida del filtro RX -----
function curvaSuave(ctx, pts) {                    // Catmull-Rom -> Bezier
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    ctx.bezierCurveTo(p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6, p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6, p2[0], p2[1]);
  }
}
function drawOjo(p) {
  const g = prep('wave'); if (!g) return;
  $('wave-title').textContent = 'Diagrama de ojo (salida del filtro RX)';
  $('wave-legend').innerHTML = `<span><i class="sw line" style="background:var(--s1)"></i>Trazas de 2T (componente I)</span><span><i class="sw dash"></i>Umbrales de decisión</span><span><i class="sw dot"></i>Instante de muestreo t = kT${p.tau ? ' + τ' : ''}</span>`;
  $('papr').textContent = '—';
  const series = [latest?.waveform, ...ojoRecords.filter(r => r.id !== latest?.id).map(r => r.waveform)]
    .filter(w => Array.isArray(w) && w.length >= 9).map(w => w.map(Number));
  if (!series.length) { placeholder(g, 'Esperando la salida del filtro RX'); $('wave-tag').textContent = 'SIN DATOS'; return; }
  const ax = axes(g, { x0: -1, x1: 1, y0: -1.6, y1: 1.6, xt: [-1, -0.5, 0, 0.5, 1], yt: [-1.5, -1, -0.5, 0, 0.5, 1, 1.5],
    xlab: 't − kT (en periodos T)', ylab: 'amplitud I', xfmt: v => (v === 0 ? 'kT' : `${v > 0 ? '+' : '−'}${Math.abs(v) === 1 ? '' : Math.abs(v) === 0.5 ? '½' : Math.abs(v)}T`), ml: 50 });
  const { ctx } = g;
  ax.clip();
  ctx.setLineDash([5, 4]); ctx.lineWidth = 1; ctx.strokeStyle = '#5a7c9c';
  for (const v of [-2 / R10, 0, 2 / R10]) { ctx.beginPath(); ctx.moveTo(ax.X(-1), ax.Y(v)); ctx.lineTo(ax.X(1), ax.Y(v)); ctx.stroke(); }
  ctx.setLineDash([]);
  let trazas = 0;
  ctx.strokeStyle = 'rgba(27,162,188,.42)'; ctx.lineWidth = 1.3;
  for (const w of series)
    for (let j = 1; 4 * j + 4 < w.length; j++) {     // ventanas de 2T centradas en cada kT
      const pts = [];
      for (let q = -4; q <= 4; q++) pts.push([ax.X(q / 4), ax.Y(Math.max(-1.6, Math.min(1.6, w[4 * j + q])))]);
      ctx.beginPath(); curvaSuave(ctx, pts); ctx.stroke(); trazas++;
    }
  const tm = p.tau / 4;
  ctx.setLineDash([2, 4]); ctx.lineWidth = 2; ctx.strokeStyle = C.bad;
  ctx.beginPath(); ctx.moveTo(ax.X(tm), ax.m.t); ctx.lineTo(ax.X(tm), ax.m.t + ax.ph); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = INK; ctx.font = '12px system-ui'; ctx.textBaseline = 'top';
  ctx.textAlign = tm > 0.2 ? 'right' : 'left';
  ctx.fillText(p.tau ? `muestreo en kT + ${['', 'T/4', 'T/2', '3T/4'][p.tau]}` : 'muestreo en kT (ojo abierto)', ax.X(tm) + (tm > 0.2 ? -6 : 6), ax.m.t + 6);
  ctx.restore();
  for (const lv of [-3, -1, 1, 3]) hits.wave.push({ x: ax.X(0), y: ax.Y(lv / R10), html: `<b>Nivel ideal</b> ${lv}/√10 = ${(lv / R10).toFixed(3)}<br>En t = kT las trazas deben pasar por los 4 niveles` });
  $('wave-tag').textContent = `${trazas} TRAZAS · ${series.length} REGISTRO${series.length === 1 ? '' : 'S'}`;
  $('wave-sub').textContent = `Monoportadora 16-QAM con coseno alzado (α = ${p.alfa.toFixed(2)}), ${p.sinFrx ? 'SIN filtro RX' : 'filtro RX acoplado'}. En t = kT el ojo ${pulsoIdeal(p) ? 'debe verse abierto en 4 niveles' : 'se cierra por la ISI'}.`;
}

function drawWave() {
  const pw = parseEsc(latest?.scenario);
  if (pw.mono) { drawOjo(pw); return; }
  $('wave-title').textContent = 'Señal OFDM en banda base';
  $('wave-legend').innerHTML = '<span><i class="sw line" style="background:var(--s1)"></i>I (parte real)</span><span><i class="sw line" style="background:var(--s2)"></i>Q (parte imaginaria)</span><span><i class="sw band"></i>Prefijo cíclico</span>';
  const g = prep('wave'); if (!g) return;
  const w = latest?.waveform;
  if (!Array.isArray(w) || w.length < 2) { placeholder(g, 'Esperando muestras OFDM reales'); $('wave-tag').textContent = 'SIN DATOS'; $('papr').textContent = '—'; return; }
  const pe = parseEsc(latest.scenario);
  const x = idft(simbolosTx(latest.seq, pe.map || '16QAM').map(([a, b]) => [a, b]));
  const pcm = !!pe.pcm || !!pe.txt;                 // con PCM o texto los bits no son PRBS: no se regenera
  const ok = !pcm && w.length === N && w.every((v, n) => Math.abs(Number(v) - x[n][0]) < 2e-4);
  let I, Q, n0;
  if (ok) {
    const conCP = [...x.slice(N - CP), ...x];
    I = conCP.map(v => v[0]); Q = conCP.map(v => v[1]); n0 = 0;
    $('papr').textContent = `${paprDB(x).toFixed(2)} dB`;
  } else {
    const r = w.map(Number);
    I = r.length === N ? [...r.slice(N - CP), ...r] : r;   // el CP es copia del final
    Q = null; n0 = r.length === N ? 0 : CP;
    $('papr').textContent = '—';
  }
  const peak = Math.max(0.05, ...I.map(Math.abs), ...(Q || []).map(Math.abs)) * 1.12;
  const yt = [-1, -0.5, 0, 0.5, 1].map(f => +(f * peak).toFixed(3));
  const ax = axes(g, { x0: 0, x1: N + CP - 1, y0: -peak, y1: peak, xt: [0, 16, 32, 48, 64, 79], yt, xlab: 'muestra n (0–15 = prefijo cíclico)', ylab: 'amplitud', yfmt: v => v.toFixed(2) });
  const { ctx } = g;
  ctx.fillStyle = 'rgba(54,110,160,.28)';
  ctx.fillRect(ax.X(0), ax.m.t, ax.X(CP) - ax.X(0), ax.ph);
  ctx.fillStyle = INK; ctx.font = '12px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  ctx.fillText('CP = copia de n = 64…79', ax.X(0) + 6, ax.m.t + 6);
  const pts = arr => arr.map((v, i) => [ax.X(i + n0), ax.Y(v)]);
  if (Q) polyline(ctx, pts(Q), C.s2, 1.8);
  polyline(ctx, pts(I), C.s1, 2.2);
  I.forEach((v, i) => hits.wave.push({ x: ax.X(i + n0), y: ax.Y(v), html: `<b>Muestra ${i + n0}</b>${i + n0 < CP ? ' (CP)' : ''}<br><span class="k">I:</span> ${v.toFixed(4)}${Q ? `<br><span class="k">Q:</span> ${Q[i].toFixed(4)}<br><span class="k">|x|²:</span> ${(v * v + Q[i] * Q[i]).toFixed(5)}` : ''}` }));
  $('wave-tag').textContent = ok ? 'TX REAL · VERIFICADO' : 'TX REAL';
  $('wave-sub').textContent = ok ? `Trama ${latest.seq}: la web regeneró el símbolo y coincide con la muestra publicada por el ESP32-S3`
    : pcm ? `Parte real del primer símbolo OFDM que transporta la carga útil (${pe.txt ? 'texto' : 'muestras PCM'}), antes del canal`
    : 'Componente real publicada por el ESP32-S3';
}

// ----- Monitor (PCM): señal original vs reconstruida -----
function pasosTiempo(T) {                          // ~6 marcas "redondas" entre 0 y T
  const bruto = T / 6, mag = Math.pow(10, Math.floor(Math.log10(bruto)));
  const paso = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= bruto) || bruto;
  return range(0, T, paso);
}
function drawSenal() {
  const g = prep('senal'); if (!g) return;
  const p = parseEsc(latest?.scenario), st = p.pcm ? statsPCM(latest.points) : null;
  if (!st) { placeholder(g, 'Esperando muestras PCM'); $('sig-tag').textContent = 'SIN DATOS'; return; }
  const { fs, n } = p.pcm, D = 2 / Math.pow(2, n), ms = i => i * 1000 / fs;
  const T = ms(st.v.length);
  const ax = axes(g, { x0: 0, x1: T, y0: -1.1, y1: 1.1, xt: pasosTiempo(T), yt: [-1, -0.5, 0, 0.5, 1],
    xlab: `tiempo (ms) · fs = ${fs} Hz · n = ${n} bits`, ylab: 'amplitud normalizada', xfmt: v => +v.toFixed(1), ml: 52 });
  const { ctx } = g;
  ax.clip();
  const esc = [];                                  // x̂: retención de orden cero (como el DAC)
  st.v.forEach(([, r], i) => { esc.push([ax.X(ms(i)), ax.Y(r)], [ax.X(ms(i + 1)), ax.Y(r)]); });
  polyline(ctx, esc, C.s2, 2);
  polyline(ctx, st.v.map(([a], i) => [ax.X(ms(i)), ax.Y(a)]), C.s1, 1.4);
  let malas = 0;
  st.v.forEach(([a, r], i) => {
    const x = ax.X(ms(i)), y = ax.Y(a), dañada = Math.abs(r - a) > D;
    marker(ctx, 'circle', x, y, 2.8, C.s1);
    if (dañada) {
      malas++;
      const yr = ax.Y(r);
      ctx.strokeStyle = C.bad; ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.moveTo(x - 4.5, yr - 4.5); ctx.lineTo(x + 4.5, yr + 4.5); ctx.moveTo(x + 4.5, yr - 4.5); ctx.lineTo(x - 4.5, yr + 4.5); ctx.stroke();
    }
    hits.senal.push({ x, y, html: `<b>Muestra ${i}</b> (t = ${ms(i).toFixed(2)} ms)<br><span class="k">x[n] original:</span> ${a.toFixed(4)}<br><span class="k">x̂[n] reconstruida:</span> ${r.toFixed(4)}<br><span class="k">Error:</span> ${(r - a).toFixed(4)}${dañada ? '<br>Error de bit en el canal' : ` (≤ Δ = ${D.toPrecision(3)})`}` });
  });
  ctx.restore();
  $('sig-tag').textContent = malas ? `${malas} MUESTRA${malas === 1 ? '' : 'S'} DAÑADA${malas === 1 ? '' : 'S'}` : 'SOLO ERROR DE CUANTIZACIÓN';
  $('sig-sub').textContent = `${st.v.length} muestras: ${p.pcm.fuente === 'ADC' ? 'señal del ADC (GPIO4)' : 'seno de prueba 50 Hz + 120 Hz'} muestreada en el ESP32-S3 y decodificada por el UNO R4 (${canalLabel(p)})`;
}

// ----- Monitor (PCM): espectro de las muestras (muestra el aliasing) -----
function drawEspectro() {
  const g = prep('espectro'); if (!g) return;
  const p = parseEsc(latest?.scenario), st = p.pcm ? statsPCM(latest.points) : null;
  if (!st) { placeholder(g, 'Esperando muestras PCM'); return; }
  const M = st.v.length, fs = p.pcm.fs, fN = fs / 2;
  const w = i => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (M - 1));
  const mag = [];
  for (let k = 0; k <= M / 2; k++) {
    let re = 0, im = 0;
    st.v.forEach(([a], i) => { const ang = -2 * Math.PI * k * i / M; re += a * w(i) * Math.cos(ang); im += a * w(i) * Math.sin(ang); });
    mag.push(Math.hypot(re, im));
  }
  const mx = Math.max(...mag, 1e-12);
  const dbv = mag.map(m => Math.max(-60, 20 * Math.log10(m / mx)));
  const ax = axes(g, { x0: 0, x1: fN, y0: -60, y1: 3, xt: pasosTiempo(fN), yt: [-60, -40, -20, 0], xlab: 'frecuencia (Hz)', ylab: '|X(f)| (dB)', xfmt: v => Math.round(v) });
  const { ctx } = g;
  ax.clip();
  const alias = f => Math.abs(f - fs * Math.round(f / fs));
  if (p.pcm.fuente === 'SENO') {
    ctx.font = '12px system-ui'; ctx.textBaseline = 'top';
    for (const f of TONOS) {
      const fa = alias(f), al = f > fN;
      ctx.setLineDash([3, 4]); ctx.lineWidth = 1.5; ctx.strokeStyle = al ? C.bad : '#9fb3c8';
      ctx.beginPath(); ctx.moveTo(ax.X(fa), ax.m.t); ctx.lineTo(ax.X(fa), ax.m.t + ax.ph); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = INK; ctx.textAlign = ax.X(fa) > ax.m.l + ax.pw - 160 ? 'right' : 'left';
      ctx.fillText(al ? `${f} Hz aparece en ${fa} Hz (alias)` : `${f} Hz`, ax.X(fa) + (ctx.textAlign === 'right' ? -6 : 6), ax.m.t + 6 + (f === 120 ? 18 : 0));
    }
  }
  polyline(ctx, dbv.map((v, k) => [ax.X(k * fs / M), ax.Y(v)]), C.s1, 2);
  dbv.forEach((v, k) => hits.espectro.push({ x: ax.X(k * fs / M), y: ax.Y(v), html: `<b>${(k * fs / M).toFixed(1)} Hz</b><br><span class="k">|X(f)|:</span> ${v.toFixed(1)} dB` }));
  ctx.restore();
  const hayAlias = p.pcm.fuente === 'SENO' && fs < 2 * FMAX;
  $('spec-tag').textContent = p.pcm.fuente !== 'SENO' ? `fs/2 = ${fN} Hz` : hayAlias ? 'ALIASING' : 'NYQUIST OK';
  $('spec-sub').textContent = hayAlias
    ? `fs = ${fs} Hz < 2·120 Hz: el tono de 120 Hz se pliega a ${alias(120)} Hz. Al reconstruir no se puede distinguir de un tono real.`
    : `|X(f)| de las ${M} muestras originales (ventana de Hann), de 0 a fs/2 = ${fN} Hz.`;
}

// ----- Arquitectura: H_T, H_R y P(f) -----
const alfaActual = () => (latest ? parseEsc(latest.scenario).alfa || 0.35 : 0.35);
function drawPf() {
  const g = prep('pf'); if (!g) return;
  const a = alfaActual();
  $('pf-tag').textContent = `α = ${a.toFixed(2).replace('.', ',')}`;
  const ax = axes(g, { x0: -1, x1: 1, y0: 0, y1: 1.15, xt: [-1, -0.5, 0, 0.5, 1], yt: [0, 0.25, 0.5, 0.75, 1], xlab: 'frecuencia f · T', ylab: 'magnitud', yfmt: v => v.toFixed(2), xfmt: v => String(v).replace('.', ',') });
  const { ctx } = g;
  ax.clip();
  ctx.setLineDash([5, 4]); ctx.lineWidth = 1.4; ctx.strokeStyle = '#c9d6e6';
  for (const f of [-0.5, 0.5]) { ctx.beginPath(); ctx.moveTo(ax.X(f), ax.m.t); ctx.lineTo(ax.X(f), ax.m.t + ax.ph); ctx.stroke(); }
  ctx.setLineDash([2, 4]); ctx.strokeStyle = '#7f95ad';
  for (const f of [-(1 + a) / 2, (1 + a) / 2]) { ctx.beginPath(); ctx.moveTo(ax.X(f), ax.m.t); ctx.lineTo(ax.X(f), ax.m.t + ax.ph); ctx.stroke(); }
  ctx.setLineDash([]);
  const fs = range(-1, 1, 0.005);
  polyline(ctx, fs.map(f => [ax.X(f), ax.Y(Math.sqrt(cosenoAlzadoF(f, a)))]), C.s2, 2);
  polyline(ctx, fs.map(f => [ax.X(f), ax.Y(cosenoAlzadoF(f, a))]), C.s1, 2.4);
  ctx.fillStyle = INK; ctx.font = '12px system-ui'; ctx.textBaseline = 'top';
  ctx.textAlign = 'right'; ctx.fillText('1/2T', ax.X(0.5) - 4, ax.m.t + 4);
  ctx.restore();
  for (let f = -1; f <= 1.0001; f += 0.05) hits.pf.push({ x: ax.X(f), y: ax.Y(cosenoAlzadoF(f, a)), html: `<b>f·T = ${f.toFixed(2)}</b><br><span class="k">|H<sub>T</sub>| = |H<sub>R</sub>|:</span> ${Math.sqrt(cosenoAlzadoF(f, a)).toFixed(3)}<br><span class="k">P(f):</span> ${cosenoAlzadoF(f, a).toFixed(3)}` });
}

// ----- Arquitectura: p(t) y criterio de Nyquist -----
function drawPt() {
  const g = prep('pt'); if (!g) return;
  const a = alfaActual(), r0 = raizCosenoAlzadoT(0, a);
  const ax = axes(g, { x0: -5, x1: 5, y0: -0.3, y1: 1.12, xt: range(-5, 5, 1), yt: [0, 0.5, 1], xlab: 't / T', ylab: 'amplitud', yfmt: v => String(v).replace('.', ','), xfmt: v => (v === 0 ? '0' : `${v}T`) });
  const { ctx } = g;
  ax.clip();
  ctx.strokeStyle = '#4b6b8c'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(ax.X(-5), ax.Y(0)); ctx.lineTo(ax.X(5), ax.Y(0)); ctx.stroke();
  const ts = range(-5, 5, 0.02);
  polyline(ctx, ts.map(t => [ax.X(t), ax.Y(raizCosenoAlzadoT(t, a) / r0)]), C.s2, 1.8);
  polyline(ctx, ts.map(t => [ax.X(t), ax.Y(cosenoAlzadoT(t, a))]), C.s1, 2.4);
  for (let k = -5; k <= 5; k++) {
    const pr = cosenoAlzadoT(k, a), hr = raizCosenoAlzadoT(k, a) / r0;
    marker(ctx, 'circle', ax.X(k), ax.Y(pr), 4.2, C.s1);
    if (k) marker(ctx, 'square', ax.X(k), ax.Y(hr), 3.4, C.s2);
    hits.pt.push({ x: ax.X(k), y: ax.Y(pr), html: `<b>t = ${k}T</b><br><span class="k">p(kT) coseno alzado:</span> ${Math.abs(pr) < 5e-4 ? '0' : pr.toFixed(3)}<br><span class="k">h<sub>T</sub>(kT) solo raíz:</span> ${hr.toFixed(3)}${k ? '' : '<br>Único valor no nulo: ISI cero'}` });
  }
  ctx.restore();
}

// ----- Análisis: SQNR vs bits por muestra -----
function drawSQNR() {
  const g = prep('sqnrcurve'); if (!g) return;
  $('sqnr-tag').textContent = pcmFilas.length ? `${pcmFilas.length} ESCENARIOS` : 'SIN DATOS';
  const ax = axes(g, { x0: 0, x1: 13, y0: 0, y1: 80, xt: range(0, 12, 2), yt: range(0, 80, 10), xlab: 'n (bits por muestra)', ylab: 'SNR de la señal (dB)' });
  const { ctx } = g;
  ax.clip();
  polyline(ctx, [[ax.X(0.5), ax.Y(sqnrTeo(PX_SENO, 0.5))], [ax.X(13), ax.Y(sqnrTeo(PX_SENO, 13))]], '#c9d6e6', 1.6, [6, 5]);
  for (const { p, st, pb } of pcmFilas) {
    const ideal = p.fam === 'IDEAL', y = Math.min(79, Number.isFinite(st.snr) ? st.snr : 79);
    const x = ax.X(p.pcm.n + (ideal ? 0 : 0.18)), yy = ax.Y(y);
    marker(ctx, ideal ? 'circle' : 'tri', x, yy, 5, ideal ? C.s1 : C.s3);
    hits.sqnrcurve.push({ x, y: yy, html: `<b>PCM ${p.pcm.n} bits · ${p.pcm.fs} Hz</b><br><span class="k">Canal:</span> ${canalLabel(p)}<br><span class="k">SNR medida:</span> ${Number.isFinite(st.snr) ? st.snr.toFixed(1) : '∞'} dB<br><span class="k">SQNR teórica:</span> ${sqnrTeo(st.px, p.pcm.n).toFixed(1)} dB${ideal ? '' : `<br><span class="k">Teoría con Pb = ${sci(pb)}:</span> ${snrPCMTeo(st.px, p.pcm.n, pb).toFixed(1)} dB`}` });
  }
  ctx.restore();
}

// ----- Análisis: BER vs Eb/N0 -----
function drawBER() {
  const g = prep('bercurve'); if (!g) return;
  const res = resumen().filter(r => r.p.eb != null && pulsoIdeal(r.p) && r.p.alfa === 0.35 && r.p.map === '16QAM');
  $('ber-tag').textContent = res.length ? `${res.length} PUNTOS MEDIDOS` : 'SIN DATOS';
  const x1 = 22, y0 = 1e-5, y1 = 1;
  const ax = axes(g, { x0: 0, x1, y0, y1, logY: true, xt: range(0, x1, 2), yt: decades(y0, y1), yfmt: expFmt, xlab: 'Eb/N0 (dB)', ylab: 'BER' });
  const { ctx } = g;
  ax.clip();
  const ebs = range(0, x1, 0.25);
  const teo = [['AWGN_CSI', berAWGN], ['AWGN_LS', e => berAWGN(e - LS_DB)], ['MULTI_LS', e => berMultiZF(e - LS_DB)]];
  for (const [f, fn] of teo) polyline(ctx, ebs.map(e => [ax.X(e), ax.Y(Math.max(fn(e), 1e-9))]), C[FAM[f].color], 1.6, [6, 5]);

  const isi = res.filter(r => r.p.fam === 'ISI_LS' && r.ber > 0).sort((a, b) => b.total_bits - a.total_bits)[0];
  if (isi) {
    polyline(ctx, [[ax.X(0), ax.Y(isi.ber)], [ax.X(x1), ax.Y(isi.ber)]], C.bad, 2, [2, 4]);
    ctx.fillStyle = INK; ctx.font = '12px system-ui'; ctx.textAlign = 'right'; ctx.textBaseline = 'top';
    ctx.fillText(`Piso por ISI (eco de 22 > CP, medido a ${isi.p.eb} dB): ${sci(isi.ber)}`, ax.X(19.2), ax.Y(isi.ber) + 5);
    hits.bercurve.push({ x: ax.X(x1) - 30, y: ax.Y(isi.ber), html: `<b>${FAM.ISI_LS.label}</b><br><span class="k">Eb/N0:</span> ${isi.p.eb} dB<br><span class="k">BER:</span> ${sci(isi.ber)}<br>Subir la SNR no la reduce: el eco supera el CP` });
  }
  for (const f of ['AWGN_CSI', 'AWGN_LS', 'MULTI_LS', 'MULTI_NOEQ', 'MONO_AWGN_CSI']) {
    const pts = res.filter(r => r.p.fam === f).sort((a, b) => a.p.eb - b.p.eb);
    if (!pts.length) continue;
    const col = C[FAM[f].color];
    const xy = pts.map(r => [ax.X(r.p.eb), ax.Y(r.ber > 0 ? r.ber : 1 / r.total_bits)]);
    if (xy.length > 1) polyline(ctx, xy, col, 1.4);
    pts.forEach((r, i) => {
      const [x, y] = xy[i], bt = berTeorica(r.p);
      marker(ctx, FAM[f].shape, x, y, 5, col, r.ber === 0);
      hits.bercurve.push({ x, y, html: `<b>${FAM[f].label}</b><br><span class="k">Eb/N0:</span> ${r.p.eb} dB<br><span class="k">BER medida:</span> ${r.ber > 0 ? sci(r.ber) : `0 (cota &lt; ${sci(1 / r.total_bits)})`}${bt ? `<br><span class="k">BER teórica:</span> ${bt.aprox ? '≈ ' : ''}${sci(bt.v)}` : ''}<br><span class="k">${intf(r.bit_errors)} errores en ${intf(r.total_bits)} bits</span>` });
    });
    const [lx, ly] = xy[xy.length - 1];
    const dy = f === 'MONO_AWGN_CSI' ? 13 : f === 'AWGN_CSI' ? -11 : 0;   // CSI y Mono terminan juntas
    const izq = lx > ax.X(x1) - 120;
    ctx.fillStyle = INK; ctx.font = '12px system-ui'; ctx.textAlign = izq ? 'right' : 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(FAM[f].short, lx + (izq ? -10 : 10), ly + dy);
  }
  ctx.restore();
}

// ----- Análisis: BER por modulación -----
const MOD_SERIES = { BPSK: ['s1', 'circle'], QPSK: ['s2', 'square'], '16QAM': ['s3', 'tri'], '64QAM': ['s4', 'tridown'] };
function drawMod() {
  const g = prep('modcurve'); if (!g) return;
  const res = resumen().filter(r => r.p.fam === 'AWGN_CSI' && pulsoIdeal(r.p) && r.p.alfa === 0.35 && r.p.eb != null);
  $('mod-tag').textContent = res.length ? `${res.length} PUNTOS MEDIDOS` : 'SIN DATOS';
  const x1 = 18, y0 = 1e-5, y1 = 1;
  const ax = axes(g, { x0: 0, x1, y0, y1, logY: true, xt: range(0, x1, 2), yt: decades(y0, y1), yfmt: expFmt, xlab: 'Eb/N0 (dB)', ylab: 'BER' });
  const { ctx } = g;
  ax.clip();
  const ebs = range(0, x1, 0.2);
  for (const m of ['BPSK', '16QAM', '64QAM'])     // BPSK y QPSK comparten la misma curva teórica
    polyline(ctx, ebs.map(e => [ax.X(e), ax.Y(Math.max(berMod(m, e), 1e-9))]), C[MOD_SERIES[m][0]], 1.6, [6, 5]);
  for (const m of ['BPSK', 'QPSK', '16QAM', '64QAM']) {
    const pts = res.filter(r => r.p.map === m).sort((a, b) => a.p.eb - b.p.eb);
    if (!pts.length) continue;
    const [col, shape] = MOD_SERIES[m];
    const xy = pts.map(r => [ax.X(r.p.eb), ax.Y(r.ber > 0 ? r.ber : 1 / r.total_bits)]);
    if (xy.length > 1) polyline(ctx, xy, C[col], 1.4);
    pts.forEach((r, i) => {
      marker(ctx, shape, xy[i][0], xy[i][1], 5, C[col], r.ber === 0);
      hits.modcurve.push({ x: xy[i][0], y: xy[i][1], html: `<b>${MAPEOS[m].nombre}</b> (${MAPEOS[m].k} bit/símbolo)<br><span class="k">Eb/N0:</span> ${r.p.eb} dB<br><span class="k">BER medida:</span> ${r.ber > 0 ? sci(r.ber) : `0 (&lt; ${sci(1 / r.total_bits)})`}<br><span class="k">BER teórica:</span> ${sci(berMod(m, r.p.eb))}<br><span class="k">${intf(r.bit_errors)} errores en ${intf(r.total_bits)} bits</span>` });
    });
    const [lx, ly] = xy[xy.length - 1];
    ctx.fillStyle = INK; ctx.font = '12px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(MAPEOS[m].nombre, lx + 10, ly + (m === 'QPSK' ? 12 : m === 'BPSK' ? -10 : 0));
  }
  ctx.restore();
}

// ----- Análisis: EVM (dB) vs Eb/N0 -----
function drawEVM() {
  const g = prep('evmcurve'); if (!g) return;
  const res = resumen().filter(r => r.p.eb != null && ['AWGN_CSI', 'AWGN_LS', 'MULTI_LS'].includes(r.p.fam) && pulsoIdeal(r.p) && r.p.map === '16QAM' && r.evm > 0);
  $('evm-tag').textContent = res.length ? `${res.length} PUNTOS` : 'SIN DATOS';
  const x1 = 22;
  const ax = axes(g, { x0: 0, x1, y0: -30, y1: 5, xt: range(0, x1, 4), yt: [-30, -25, -20, -15, -10, -5, 0, 5], xlab: 'Eb/N0 (dB)', ylab: 'EVM (dB)' });
  const { ctx } = g;
  ax.clip();
  polyline(ctx, [[ax.X(0), ax.Y(-ES_EB_DB)], [ax.X(x1), ax.Y(-(x1 + ES_EB_DB))]], C.s1, 1.6, [6, 5]);
  for (const f of ['AWGN_CSI', 'AWGN_LS', 'MULTI_LS']) {
    const pts = res.filter(r => r.p.fam === f).sort((a, b) => a.p.eb - b.p.eb);
    if (!pts.length) continue;
    const xy = pts.map(r => [ax.X(r.p.eb), ax.Y(Math.min(5, 20 * Math.log10(r.evm / 100)))]);
    if (xy.length > 1) polyline(ctx, xy, C[FAM[f].color], 1.4);
    pts.forEach((r, i) => {
      marker(ctx, FAM[f].shape, xy[i][0], xy[i][1], 5, C[FAM[f].color]);
      const et = evmTeorica(r.p);
      hits.evmcurve.push({ x: xy[i][0], y: xy[i][1], html: `<b>${FAM[f].label}</b><br><span class="k">Eb/N0:</span> ${r.p.eb} dB<br><span class="k">EVM:</span> ${fixed(r.evm)} % (${(20 * Math.log10(r.evm / 100)).toFixed(1)} dB)${et ? `<br><span class="k">Teoría:</span> ${fixed(et)} %` : ''}` });
    });
  }
  ctx.restore();
}

// ----- Análisis: CCDF del PAPR (simulación con el generador del TX) -----
let ccdfCache = null;
function calcularCCDF() {
  const M = 3000, paprs = new Float64Array(M);
  for (let s = 1; s <= M; s++) paprs[s - 1] = paprDB(idft(simbolosTx(s)));
  const gam = range(3, 12, 0.05);
  return { M, gam, emp: gam.map(gm => paprs.reduce((c, v) => c + (v > gm), 0) / M),
    teo: gam.map(gm => 1 - Math.pow(1 - Math.exp(-lin(gm)), N)) };
}
function drawCCDF() {
  const g = prep('ccdf'); if (!g) return;
  ccdfCache = ccdfCache || calcularCCDF();
  const { gam, emp, teo, M } = ccdfCache;
  const ax = axes(g, { x0: 3, x1: 12, y0: 1e-3, y1: 1, logY: true, xt: range(3, 12, 1), yt: decades(1e-3, 1), yfmt: expFmt, xlab: 'γ (dB)', ylab: 'P(PAPR > γ)' });
  const { ctx } = g;
  ax.clip();
  polyline(ctx, gam.map((v, i) => [ax.X(v), ax.Y(Math.max(teo[i], 1e-6))]), '#c9d6e6', 1.6, [6, 5]);
  const val = gam.map((v, i) => [v, emp[i]]).filter(([, e]) => e > 0);
  polyline(ctx, val.map(([v, e]) => [ax.X(v), ax.Y(e)]), C.s1, 2.2);
  ctx.restore();
  gam.forEach((v, i) => hits.ccdf.push({ x: ax.X(v), y: ax.Y(Math.max(emp[i] || 1 / M, 1e-3)), html: `<b>γ = ${v.toFixed(2)} dB</b><br><span class="k">Simulada:</span> ${emp[i] ? sci(emp[i]) : `&lt; ${sci(1 / M)}`}<br><span class="k">Teórica:</span> ${sci(teo[i])}` }));
}

function drawAll() {
  const p = currentPage();
  if (p === 'arquitectura') { drawPf(); drawPt(); drawTaps(); drawHfreq(); }
  if (p === 'monitor') { drawQAM(); drawWave(); drawSenal(); drawEspectro(); }
  if (p === 'analisis') { drawSQNR(); drawMod(); drawBER(); drawEVM(); drawCCDF(); }
  if (p === 'laboratorio') labDibujar();
}

// Tooltip: punto más cercano (o por eje X en series temporales)
function bindHover(id) {
  const c = $(id), tip = $('tip');
  const move = e => {
    const r = c.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
    let best = null, bd = hitMode[id] === 'x' ? 12 : 16;
    for (const h of hits[id] || []) {
      const d = hitMode[id] === 'x' ? Math.abs(h.x - px) : Math.hypot(h.x - px, h.y - py);
      if (d < bd) { bd = d; best = h; }
    }
    if (!best) { tip.classList.remove('on'); return; }
    tip.innerHTML = best.html;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let tx = e.clientX + 14, ty = e.clientY + 14;
    if (tx + tw > innerWidth - 8) tx = e.clientX - tw - 14;
    if (ty + th > innerHeight - 8) ty = e.clientY - th - 14;
    tip.style.left = tx + 'px'; tip.style.top = ty + 'px';
    tip.classList.add('on');
  };
  c.addEventListener('pointermove', move);
  c.addEventListener('pointerdown', move);
  c.addEventListener('pointerleave', () => tip.classList.remove('on'));
}
['pf', 'pt', 'taps', 'hfreq', 'qam', 'wave', 'senal', 'espectro', 'sqnrcurve', 'modcurve', 'bercurve', 'evmcurve', 'ccdf', 'labconst', 'labeye'].forEach(bindHover);

// ---------------------------------------------------------------------
//  Laboratorio virtual: el modelo banda base de la diapositiva, en el navegador
//  {xk} -> h_T (raíz de coseno alzado) -> h_C -> + n(t) -> h_R (acoplado) -> t = kT + τ -> detector
// ---------------------------------------------------------------------
const LAB = { L: 8, SPAN: 6, K: 600, err: 0, bits: 0, e2: 0, r2: 0, clave: '', g: null, pausa: false, ultimo: null, t: 0 };
function randn() { let u = 0; while (!u) u = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random()); }
function labLeer() {
  return { m: $('lab-mod').value, eb: +$('lab-eb').value, a: +$('lab-a').value, tau: +$('lab-tau').value,
           frx: $('lab-frx').checked, canal: $('lab-canal').value };
}
function labPaso() {
  const c = labLeer(), { L, SPAN, K } = LAB, NTL = 2 * SPAN * L + 1, D = SPAN * L;
  const clave = JSON.stringify(c);
  if (clave !== LAB.clave) {                       // cambió la configuración: se reinicia la BER
    LAB.clave = clave; LAB.err = LAB.bits = LAB.e2 = LAB.r2 = 0;
    const g = Array.from({ length: NTL }, (_, n) => raizCosenoAlzadoT((n - D) / L, c.a));
    const e = Math.sqrt(g.reduce((s, v) => s + v * v, 0));
    LAB.g = g.map(v => v / e);
  }
  const g = LAB.g, k = MAPEOS[c.m].k, M = K * L + 2 * (NTL - 1);
  // 1) Fuente y mapeo Gray
  const v = Array.from({ length: K }, () => Math.floor(Math.random() * (1 << k)));
  const x = v.map(b => mapearJS(b, c.m));
  // 2) Filtro TX
  const sI = new Float64Array(M), sQ = new Float64Array(M);
  for (let j = 0; j < K; j++) for (let i = 0; i < NTL; i++) { sI[j * L + i] += x[j][0] * g[i]; sQ[j * L + i] += x[j][1] * g[i]; }
  // 3) Canal: ecos en 3T y 7T (los mismos del firmware), normalizado a energía 1
  let rI = sI, rQ = sQ;
  if (c.canal === 'multi') {
    rI = new Float64Array(M); rQ = new Float64Array(M);
    const en = Math.sqrt(TAPS_MULTI.reduce((s, t) => s + t[1] * t[1] + t[2] * t[2], 0));
    for (const [d, hr, hi] of TAPS_MULTI) for (let n = d * L; n < M; n++) {
      rI[n] += (hr * sI[n - d * L] - hi * sQ[n - d * L]) / en; rQ[n] += (hr * sQ[n - d * L] + hi * sI[n - d * L]) / en;
    }
  }
  // 4) AWGN: σ² = Es / (k·Eb/N0) por muestra; el filtro RX de energía 1 la conserva en t = kT
  const sd = Math.sqrt(1 / (k * lin(c.eb)) / 2);
  for (let n = 0; n < M; n++) { rI[n] += sd * randn(); rQ[n] += sd * randn(); }
  // 5) Filtro RX y muestreo en t = kT + τ
  const tauS = Math.round(c.tau * L), gc = g[D];
  const salida = m => { if (!c.frx) return [rI[m + D] / gc, rQ[m + D] / gc];
    let a = 0, b = 0; for (let i = 0; i < NTL; i++) { a += g[i] * rI[m + i]; b += g[i] * rQ[m + i]; } return [a, b]; };
  const y = [], err = [];
  for (let j = 0; j < K; j++) {
    const [I, Q] = salida(j * L + tauS), got = demapearJS(I, Q, c.m), dif = got ^ v[j];
    let e = 0; for (let b = 0; b < k; b++) e += (dif >> b) & 1;
    LAB.err += e; LAB.bits += k; LAB.e2 += (I - x[j][0]) ** 2 + (Q - x[j][1]) ** 2; LAB.r2 += x[j][0] ** 2 + x[j][1] ** 2;
    y.push([I, Q, got === v[j], v[j], got]);
  }
  // 6) Ojo: salida del filtro RX (I) con L muestras por T, tramos de 2T centrados en kT
  const ojo = [];
  for (let j = 10; j < 70; j++) { const tr = []; for (let q = -L; q <= L; q++) tr.push(salida(j * L + q)[0]); ojo.push(tr); }
  LAB.ultimo = { c, y: y.slice(0, 400), ojo, tauS };
}
function labDibujar() {
  const r = LAB.ultimo; if (!r) return;
  const { c } = r, ber = LAB.bits ? LAB.err / LAB.bits : 0, ideal = c.frx && c.tau === 0 && c.canal === 'awgn';
  $('lab-eb-v').textContent = `${c.eb.toFixed(1)} dB`; $('lab-a-v').textContent = c.a.toFixed(2);
  $('lab-tau-v').textContent = c.tau ? `${['', 'T/8', 'T/4', '3T/8', 'T/2'][Math.round(c.tau * 8)]}` : '0';
  $('lab-ber').textContent = LAB.err ? sci(ber) : `0`;
  $('lab-ber-sub').textContent = `${intf(LAB.err)} errores en ${intf(LAB.bits)} bits${LAB.err ? '' : ` (BER < ${sci(1 / LAB.bits)})`}`;
  $('lab-bert').textContent = ideal ? sci(berMod(c.m, c.eb)) : 'no aplica';
  $('lab-bert-sub').textContent = ideal ? 'Filtro acoplado, sin ISI' : 'Hay ISI: la fórmula supone que no la hay';
  const evm = 100 * Math.sqrt(LAB.e2 / LAB.r2);
  $('lab-evm').textContent = `${evm.toFixed(1)} %`;
  $('lab-evm-sub').textContent = ideal ? `Teoría: ${evmTeo(c.eb, MAPEOS[c.m].k).toFixed(1)} %` : 'Incluye la ISI';
  $('lab-bw').textContent = `${((1 + c.a) / 2).toFixed(2).replace('.', ',')}/T`;
  // Constelación
  const g = prep('labconst');
  if (g) {
    const lim = 1.6, t = [-1.5, -1, -0.5, 0, 0.5, 1, 1.5];
    const ax = axes(g, { x0: -lim, x1: lim, y0: -lim, y1: lim, xt: t, yt: t, square: true, xlab: 'I (en fase)', ylab: 'Q (cuadratura)', ml: 50 });
    const { ctx } = g;
    ctx.strokeStyle = '#5a7c9c'; ctx.setLineDash([5, 4]); ctx.lineWidth = 1;
    for (const u of umbralesEje(c.m)) { ctx.beginPath(); ctx.moveTo(ax.X(u), ax.Y(-lim)); ctx.lineTo(ax.X(u), ax.Y(lim)); ctx.stroke();
      if (c.m !== 'BPSK') { ctx.beginPath(); ctx.moveTo(ax.X(-lim), ax.Y(u)); ctx.lineTo(ax.X(lim), ax.Y(u)); ctx.stroke(); } }
    ctx.setLineDash([]); ax.clip();
    let malos = 0; const cl = u => Math.max(-lim, Math.min(lim, u)), r0 = c.m === '64QAM' ? 2.2 : 3;
    r.y.forEach(([I, Q, ok, sent, got], i) => {
      const px = ax.X(cl(I)), py = ax.Y(cl(Q));
      if (ok) marker(ctx, 'circle', px, py, r0, C.s1);
      else { malos++; ctx.strokeStyle = C.bad; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(px - 4, py - 4); ctx.lineTo(px + 4, py + 4); ctx.moveTo(px + 4, py - 4); ctx.lineTo(px - 4, py + 4); ctx.stroke(); }
      if (i < 150) hits.labconst.push({ x: px, y: py, html: `<b>y<sub>k</sub></b> = ${I.toFixed(3)} ${Q < 0 ? '−' : '+'} j${Math.abs(Q).toFixed(3)}<br><span class="k">Enviado:</span> ${sent.toString(2).padStart(MAPEOS[c.m].k, '0')} <span class="k">Decidido:</span> ${got.toString(2).padStart(MAPEOS[c.m].k, '0')}` });
    });
    ctx.restore();
    $('lab-const-tag').textContent = `${MAPEOS[c.m].nombre} · ${malos} ERRORES / ${r.y.length}`;
  }
  // Ojo
  const ge = prep('labeye');
  if (ge) {
    const ax = axes(ge, { x0: -1, x1: 1, y0: -1.6, y1: 1.6, xt: [-1, -0.5, 0, 0.5, 1], yt: [-1.5, -1, -0.5, 0, 0.5, 1, 1.5], xlab: 't − kT (en periodos T)', ylab: 'amplitud I', ml: 50,
      xfmt: u => (u === 0 ? 'kT' : `${u > 0 ? '+' : '−'}${Math.abs(u) === 1 ? '' : '½'}T`) });
    const { ctx } = ge;
    ax.clip();
    ctx.setLineDash([5, 4]); ctx.strokeStyle = '#5a7c9c'; ctx.lineWidth = 1;
    for (const u of umbralesEje(c.m)) { ctx.beginPath(); ctx.moveTo(ax.X(-1), ax.Y(u)); ctx.lineTo(ax.X(1), ax.Y(u)); ctx.stroke(); }
    ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(27,162,188,.35)'; ctx.lineWidth = 1.2;
    for (const tr of r.ojo) { ctx.beginPath(); curvaSuave(ctx, tr.map((u, q) => [ax.X((q - LAB.L) / LAB.L), ax.Y(Math.max(-1.6, Math.min(1.6, u)))])); ctx.stroke(); }
    const tm = r.tauS / LAB.L;
    ctx.setLineDash([2, 4]); ctx.lineWidth = 2; ctx.strokeStyle = C.bad;
    ctx.beginPath(); ctx.moveTo(ax.X(tm), ax.m.t); ctx.lineTo(ax.X(tm), ax.m.t + ax.ph); ctx.stroke(); ctx.setLineDash([]);
    ctx.restore();
    for (const lv of nivelesEje(c.m)) hits.labeye.push({ x: ax.X(0), y: ax.Y(lv), html: `<b>Nivel ideal</b> ${lv.toFixed(3)}<br>En t = kT las trazas deben pasar por aquí` });
    $('lab-eye-tag').textContent = ideal ? 'SIN ISI EN kT' : c.tau ? 'ERROR DE SINCRONISMO' : !c.frx ? 'SIN FILTRO ACOPLADO' : 'ISI DEL CANAL';
  }
}
function labBucle(ts) {
  requestAnimationFrame(labBucle);
  if (currentPage() !== 'laboratorio' || LAB.pausa || ts - LAB.t < 160) return;
  LAB.t = ts; labPaso(); labDibujar();
}
['lab-mod', 'lab-eb', 'lab-a', 'lab-tau', 'lab-frx', 'lab-canal'].forEach(id => $(id).addEventListener('input', () => { labPaso(); labDibujar(); }));
$('lab-pausa').onclick = e => { LAB.pausa = !LAB.pausa; e.target.textContent = LAB.pausa ? 'Continuar' : 'Pausar'; };
$('lab-reset').onclick = () => { LAB.clave = ''; labPaso(); labDibujar(); };
requestAnimationFrame(labBucle);

// ---------------------------------------------------------------------
//  Exportación CSV
// ---------------------------------------------------------------------
function descargar(nombre, filas) {
  const blob = new Blob(['\uFEFF' + filas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = nombre; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function csvRegistros() {
  if (!history.length) return alert('No hay registros para exportar.');
  descargar('OFDM_UNP_mediciones.csv', ['fecha_utc,escenario,trama,validas,invalidas,bits_evaluados,bits_erroneos,ber,evm_porcentaje',
    ...history.map(r => [r.created_at, r.scenario, r.seq, r.valid_frames, r.invalid_frames, r.total_bits, r.bit_errors, berOf(r) ?? '', r.evm].join(','))]);
}
function csvResumen() {
  const res = resumen();
  if (!res.length) return alert('No hay registros para exportar.');
  descargar('OFDM_UNP_curvas_BER_EVM.csv', ['escenario,familia,ebn0_db,bits,errores,ber_medida,ber_teorica,ber_teorica_aproximada,evm_porcentaje,evm_teorica_porcentaje',
    ...res.map(r => { const bt = berTeorica(r.p), et = evmTeorica(r.p);
      return [r.scenario, r.p.fam, r.p.eb ?? '', r.total_bits, r.bit_errors, r.ber, bt ? bt.v : '', bt ? (bt.aprox ? 'si' : 'no') : '', r.evm, et ?? ''].join(','); })]);
}

// ---------------------------------------------------------------------
//  Arranque
// ---------------------------------------------------------------------
$('refresh').onclick = fetchData;
$('csv').onclick = csvRegistros;
$('csv2').onclick = csvResumen;
let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(drawAll, 120); });
navigate();
if (configured) fetchData();
else setState('offline', 'Configura app.js para conectar la web a los datos de Supabase.');
setInterval(fetchData, Math.max(4000, cfg.refreshMs || 5000));
