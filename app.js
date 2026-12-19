// Cinta: lleva entrenos de series en una cinta FTMS y graba la sesión para importarla en COROS.
// Órdenes que se mandan a la cinta: 0x00 (pedir control) y 0x02 (fijar velocidad), probadas el 2026-11-06,
// y 0x03 (inclinación) solo si un entreno la pide; 0x08 (pausa/parada) solo con el botón «Pausa» (desde el 2026-12-15,
// pedido por él: el telefonillo, el niño). Arrancar y seguir se hacen SIEMPRE con el botón de la cinta. La pausa la
// detecta la app al ver la velocidad a 0, la pare quien la pare: el botón de la cinta o el de la app.
import { crearFIT } from "./fit.js";
import { decidir, entreSeries, objetivoPulso } from "./control_pulso.js";

const $ = id => document.getElementById(id);
const P = new URLSearchParams(location.search);
const SIMULAR = P.has("simular");
const ACEL = SIMULAR ? Number(P.get("x") || 1) : 1;      // solo en simulación: acelera el reloj
const T0 = Date.now();
const ahora = () => T0 + (Date.now() - T0) * ACEL;

// ---------- utilidades ----------
const coma = (x, d = 1) => x.toFixed(d).replace(".", ",");
const mmss = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(r).padStart(2, "0"); };
const ritmoDeKmh = v => v > 0.5 ? mmss(3600 / v) : "–";
const kmhDeRitmo = r => { const [m, s] = r.split(":").map(Number); return 3600 / (m * 60 + s); };
const r1 = v => Math.round(v * 10) / 10;
const limitar = v => Math.min(18, Math.max(1, r1(v)));
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const guardar = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { aviso("No se pudo guardar en el móvil: " + e.message, true); return false; } };
const leer = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };

function aviso(t, malo) {
  const el = $("aviso"); el.textContent = t; el.className = malo ? "mal" : "ok"; el.hidden = false;
  clearTimeout(aviso.t); aviso.t = setTimeout(() => el.hidden = true, malo ? 8000 : 3500);
}

// ---------- sonido y vibración ----------
let audio = null;
function pitido(ms = 120, hz = 880) {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = hz; g.gain.value = 0.25; o.connect(g); g.connect(audio.destination);
    o.start(); o.stop(audio.currentTime + ms / 1000);
  } catch {}
}
const vibrar = p => { try { navigator.vibrate && navigator.vibrate(p); } catch {} };

// ---------- pantalla encendida ----------
let bloqueo = null;
async function pantallaEncendida() {
  if (!("wakeLock" in navigator)) return;
  try { if (!bloqueo || bloqueo.released) bloqueo = await navigator.wakeLock.request("screen"); } catch {}
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") pantallaEncendida(); });
// La lista se bajaba solo al abrir la app: si Android la tenía en segundo plano, o ese momento no había red, un entreno
// nuevo no salía (11-12, el 10×3′ por pulso). Al volver a la app, si está en la pantalla de inicio, se vuelve a bajar.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !document.getElementById("inicio").hidden) cargarBiblioteca();
});

// ---------- la cinta ----------
function leerTreadmillData(dv) {
  const f = dv.getUint16(0, true); let i = 2; const r = {};
  if (!(f & 1)) { r.vel = dv.getUint16(i, true) / 100; i += 2; }
  if (f & 2) i += 2;
  if (f & 4) { r.dist = dv.getUint16(i, true) + (dv.getUint8(i + 2) << 16); i += 3; }
  if (f & 8) { r.incl = dv.getInt16(i, true) / 10; i += 4; }
  if (f & 16) i += 4;
  if (f & 32) i += 1;
  if (f & 64) i += 1;
  if (f & 128) i += 5;
  if (f & 256) { r.fc = dv.getUint8(i); i += 1; }
  return r;
}

class CintaBLE {
  constructor() { this.dato = {}; this.cola = Promise.resolve(); this.conControl = false; this.conectada = false; this.alCambiar = () => {}; }
  async conectar() {
    this.disp = await navigator.bluetooth.requestDevice({ filters: [{ services: [0x1826] }, { namePrefix: "REEBOK" }], optionalServices: [0x1826] });
    this.disp.addEventListener("gattserverdisconnected", () => { this.conectada = false; this.conControl = false; this.alCambiar(); });
    await this.abrir();
  }
  async abrir() {
    const srv = await this.disp.gatt.connect();
    const ftms = await srv.getPrimaryService(0x1826);
    const td = await ftms.getCharacteristic(0x2ACD);
    td.addEventListener("characteristicvaluechanged", e => { Object.assign(this.dato, leerTreadmillData(e.target.value)); this.dato.t = ahora(); });
    await td.startNotifications();
    this.cp = await ftms.getCharacteristic(0x2AD9);
    this.cp.addEventListener("characteristicvaluechanged", e => {
      const v = e.target.value;
      if (v.getUint8(0) !== 0x80) return;
      const op = v.getUint8(1), cod = v.getUint8(2);
      if (this.espera && this.espera.op === op) { this.espera.ok(cod); this.espera = null; return; }
      if (cod !== 0x01) aviso(`La cinta rechazó la orden ${op} (código ${cod})`, true);
    });
    await this.cp.startNotifications();
    this.conectada = true; this.alCambiar();
  }
  async reconectar() { if (this.disp && !this.conectada) await this.abrir(); }
  escribir(bytes) {
    this.cola = this.cola.then(() => this.cp.writeValueWithResponse(new Uint8Array(bytes))).catch(e => aviso("Orden a la cinta: " + e.message, true));
    return this.cola;
  }
  async control() { if (!this.conControl) { await this.escribir([0x00]); this.conControl = true; } }
  async velocidad(kmh) { if (!this.conectada) return; await this.control(); const v = Math.round(limitar(kmh) * 100); await this.escribir([0x02, v & 255, v >> 8]); }
  async inclinacion(p) { if (!this.conectada) return; await this.control(); const v = Math.round(Math.min(15, Math.max(0, p)) * 10); await this.escribir([0x03, v & 255, (v >> 8) & 255]); }
  // Manda una orden y espera su respuesta (código FTMS: 1 hecho, 2 no la admite, 3 parámetro malo, 4 falló, 5 sin
  // control). null si no contesta en 3 s.
  async orden(bytes) {
    await this.control();
    const r = new Promise(ok => { this.espera = { op: bytes[0], ok }; setTimeout(() => { if (this.espera && this.espera.op === bytes[0]) { this.espera = null; ok(null); } }, 3000); });
    await this.escribir(bytes);
    return r;
  }
  // Pausa (0x08 0x02) y, si no la admite, parada (0x08 0x01). Si se para, el contador de distancia puede volver a 0:
  // distSesion ya suma sus avances. Sin probar en la Reebok: la primera vez, con él encima (2026-12-15).
  async parar() {
    if (!this.conectada) return null;
    const c = await this.orden([0x08, 0x02]);
    return c === 0x01 ? c : await this.orden([0x08, 0x01]);
  }
  get nombre() { return this.disp ? this.disp.name : ""; }
}

// Cinta de mentira para probar sin aparato (?simular). Acelera a 1 km/h por segundo, como la de verdad.
class CintaSimulada {
  constructor() { this.dato = { vel: 0, dist: 0, incl: 0 }; this.obj = 0; this.conectada = false; this.alCambiar = () => {}; this.d = 0; }
  async conectar() {
    this.conectada = true; this.alCambiar(); let t = ahora();
    setInterval(() => {
      const n = ahora(), dt = (n - t) / 1000; t = n;
      const v = this.dato.vel, paso = 1 * dt;
      this.dato.vel = r1(Math.abs(this.obj - v) <= paso ? this.obj : v + Math.sign(this.obj - v) * paso);
      this.d += this.dato.vel / 3.6 * dt; this.dato.dist = Math.floor(this.d); this.dato.t = n;
    }, 500 / ACEL);
  }
  async reconectar() {}
  async velocidad(kmh) { this.obj = limitar(kmh); }
  async inclinacion(p) { this.dato.incl = p; }
  botonCinta(kmh) { this.obj = kmh; }          // simula los botones físicos (arrancar / parar)
  async parar() { if (P.get("parar") === "no") return 2; this.obj = 0; return 1; }   // ?simular&parar=no: no la admite
  get nombre() { return "Cinta simulada"; }
}

// ---------- el pulso ----------
class PulsoBLE {
  constructor() { this.fc = null; this.conectado = false; this.alCambiar = () => {}; }
  async conectar() {
    this.disp = await navigator.bluetooth.requestDevice({ filters: [{ services: ["heart_rate"] }] });
    this.disp.addEventListener("gattserverdisconnected", () => { this.conectado = false; this.fc = null; this.alCambiar(); setTimeout(() => this.reconectar(), 2000); });
    await this.abrir();
  }
  async abrir() {
    const srv = await this.disp.gatt.connect();
    const c = await (await srv.getPrimaryService("heart_rate")).getCharacteristic("heart_rate_measurement");
    c.addEventListener("characteristicvaluechanged", e => { const v = e.target.value; this.fc = (v.getUint8(0) & 1) ? v.getUint16(1, true) : v.getUint8(1); this.tfc = ahora(); });
    await c.startNotifications(); this.conectado = true; this.alCambiar();
  }
  async reconectar() { try { if (!this.conectado) await this.abrir(); } catch { setTimeout(() => this.reconectar(), 3000); } }
  get valor() { return this.fc && ahora() - this.tfc < 5000 ? this.fc : null; }
  get nombre() { return this.disp ? this.disp.name : ""; }
}
class PulsoSimulado {
  constructor() { this.conectado = false; this.alCambiar = () => {}; }
  async conectar() { this.conectado = true; this.alCambiar(); }
  // Pulso de mentira con inercia (35 s al subir, 50 al bajar), +6 de «sótano» y deriva por encima de 13 km/h.
  get valor() {
    const t = ahora(), dt = Math.min(5, (t - (this.t || t)) / 1000); this.t = t;
    const v = cinta.dato.vel || 0; this.fc = this.fc || 70; this.der = Math.max(0, (this.der || 0) + (v > 13 ? 0.45 : -0.3) * dt / 60);
    const ss = v > 0 ? 48 + 8 * v + 6 + Number(P.get("calor") || 0) + this.der : 70;   // &calor=-20: pulso más bajo
    this.fc += (ss - this.fc) * Math.min(1, dt / (ss > this.fc ? 35 : 50));
    return Math.round(this.fc);
  }
  get nombre() { return "Pulso simulado"; }
}

const cinta = SIMULAR ? new CintaSimulada() : new CintaBLE();
const pulso = SIMULAR ? new PulsoSimulado() : new PulsoBLE();

// ---------- biblioteca ----------
const NOMBRE_TIPO = { calentamiento: "Calentamiento", serie: "Serie", recuperacion: "Recuperación", calma: "Vuelta a la calma", cuesta: "Cuesta", rodaje: "Rodaje" };

// Salida rápida (2026-11-25, por él: lo vio en un Zwift de umbral). Solo el 1.er bloque de una repetición: arranca
// «mas_kmh» por encima durante «s» segundos y el control por pulso no lo toca hasta entonces (el freno de emergencia,
// sí). En el 2×10′ del 23-11 el 1.er bloque subió el pulso 142→171 en 10′ sin entrar en la zona (≥173) ni un minuto;
// el 2.º, que arrancó más rápido y caliente, pasó ~8′ en zona. En cinta manda el pulso, y el pulso llega tarde.
function salidaDe(p, i) {
  const r = p.pulso && p.pulso.salida;
  return r && i === 1 ? { mas: r.mas_kmh, s: r.s } : null;
}

function expandir(entreno) {
  const lista = [];
  const meter = (p, i, n) => {
    const kmh = p.ritmo ? limitar(kmhDeRitmo(p.ritmo)) : p.kmh ? limitar(p.kmh) : null;
    const base = NOMBRE_TIPO[p.tipo] || p.tipo || "Paso";
    lista.push({
      nombre: p.nombre || (n > 1 && ["serie", "recuperacion", "cuesta"].includes(p.tipo) ? `${base} ${i}/${n}` : base),
      tipo: p.tipo, kmh, incl: p.incl ?? null, libre: !!p.libre,
      s: p.min ? p.min * 60 : p.s || null, m: p.m || null,
      heredar: !!p.heredar,
      pulso: p.pulso ? {
        fin: Array.isArray(p.pulso.fin) ? p.pulso.fin[Math.min(i, p.pulso.fin.length) - 1] : p.pulso.fin,
        vmax: p.pulso.rapido ? Math.floor(kmhDeRitmo(p.pulso.rapido) * 10) / 10 : 18,
        vmin: p.pulso.lento ? Math.ceil(kmhDeRitmo(p.pulso.lento) * 10) / 10 : 1,
        desde: Math.max(p.pulso.desde_s ?? 120, salidaDe(p, i)?.s ?? 0),
        techo: p.pulso.techo ?? null,
        deriva: p.pulso.deriva ?? null,
        entre: !!p.pulso.entre,
      } : null,
      salida: salidaDe(p, i),
    });
  };
  const recorrer = (pasos, i, n) => pasos.forEach(p => {
    if (p.repetir) for (let k = 1; k <= p.repetir; k++) recorrer(p.pasos, k, p.repetir);
    else meter(p, i, n);
  });
  recorrer(entreno.pasos, 1, 1);
  return lista;
}

function duracionEstimada(pasos) {
  let s = 0, libres = 0;
  for (const p of pasos) { if (p.libre) libres++; else if (p.s) s += p.s; else if (p.m && p.kmh) s += p.m / (p.kmh / 3.6); }
  return Math.round(s / 60) + " min" + (libres ? " + " + libres + " libre" + (libres > 1 ? "s" : "") : "");
}

function describirPaso(p) {
  const dur = p.libre ? "libre" : p.s ? mmss(p.s) : p.m ? (p.m >= 1000 ? coma(p.m / 1000, 2) + " km" : p.m + " m") : "";
  const int = p.kmh ? `${p.heredar ? "desde " : ""}${coma(p.kmh)} km/h · ${ritmoDeKmh(p.kmh)}/km` : "a tu aire";
  const sal = p.salida && p.kmh ? ` · sale a ${coma(p.kmh + p.salida.mas)} (${ritmoDeKmh(p.kmh + p.salida.mas)}) ${Math.round(p.salida.s / 60)}′` : "";
  const fc = p.pulso ? `${sal} · por pulso: acaba en ${p.pulso.fin} (entre ${ritmoDeKmh(p.pulso.vmax)} y ${ritmoDeKmh(p.pulso.vmin)})` : "";
  return `${dur} · ${int}${p.incl ? " · " + p.incl + " %" : ""}${fc}`;
}

let entrenos = [];
async function cargarBiblioteca() {
  try {
    const r = await fetch("entrenos.json", { cache: "no-store" });
    entrenos = (await r.json()).entrenos;
    guardar("cinta.biblioteca", entrenos);
  } catch { entrenos = leer("cinta.biblioteca", []); if (entrenos.length) aviso("Sin conexión: uso la última biblioteca descargada", true); }
  pintarInicio();
}

// ---------- pantallas ----------
function mostrar(id) { for (const s of document.querySelectorAll("section")) s.hidden = s.id !== id; window.scrollTo(0, 0); }

function pintarConexiones() {
  const bc = $("bCinta"), bp = $("bPulso");
  bc.className = cinta.conectada ? "hecho" : ""; bc.textContent = cinta.conectada ? "Cinta ✓ " + cinta.nombre : "Conectar cinta";
  bp.className = pulso.conectado ? "hecho" : ""; bp.textContent = pulso.conectado ? "Pulso ✓ " + pulso.nombre : "Conectar pulso";
  $("simBotones").hidden = !SIMULAR;
}
cinta.alCambiar = () => { pintarConexiones(); if (sesion && !cinta.conectada) alarmaDesconexion(); };
pulso.alCambiar = pintarConexiones;

function pintarInicio() {
  pintarConexiones();
  $("lista").innerHTML = entrenos.map((e, i) => {
    const pasos = expandir(e);
    return `<button class="entreno" data-i="${i}"><b>${esc(e.nombre)}</b><span>${duracionEstimada(pasos)} · ${pasos.length} pasos</span></button>`;
  }).join("") || `<p class="suave">La biblioteca está vacía.</p>`;
  for (const b of document.querySelectorAll(".entreno")) b.onclick = () => pintarDetalle(entrenos[b.dataset.i]);
  const ses = leer("cinta.sesiones", []);
  $("sesiones").innerHTML = ses.length ? ses.slice().reverse().map(s => {
    const f = new Date(s.inicio);
    return `<div class="sesion"><div><b>${esc(s.nombre)}</b><span>${f.toLocaleDateString("es-ES")} ${f.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })} · ${coma(conEscala(s).muestras.at(-1)[1] / 1000, 2)} km</span></div><button class="mini" data-id="${s.id}">FIT</button></div>`;
  }).join("") : `<p class="suave">Aún no hay sesiones.</p>`;
  for (const b of document.querySelectorAll(".sesion .mini")) b.onclick = () => descargarFIT(leer("cinta.sesiones", []).find(s => s.id == b.dataset.id));
  const pend = leer("cinta.encurso", null);
  $("recuperar").hidden = !pend;
  if (pend) $("recuperarTxt").textContent = `Hay una sesión sin guardar: ${pend.nombre}, ${new Date(pend.inicio).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })}.`;
  mostrar("inicio");
}

let elegido = null;
function pintarDetalle(e) {
  elegido = e; const pasos = expandir(e);
  $("dTitulo").textContent = e.nombre;
  $("dNota").textContent = e.nota || "";
  $("dPasos").innerHTML = pasos.map((p, i) => `<li><b>${esc(p.nombre)}</b><span>${describirPaso(p)}</span></li>`).join("");
  $("dTotal").textContent = duracionEstimada(pasos);
  mostrar("detalle");
}

// ---------- el entreno en marcha ----------
let sesion = null, motor = null;

function empezar() {
  if (!cinta.conectada) { aviso("Conecta antes la cinta", true); return; }
  if (!(cinta.dato.vel > 0)) { aviso("Arranca antes la cinta con su botón: la app la lleva desde ahí", true); return; }
  pitido(1, 440); pantallaEncendida();
  const pasos = expandir(elegido);
  const t = ahora();
  sesion = { id: t, nombre: elegido.nombre, inicio: t, muestras: [], vueltas: [], pausas: [], distBase: cinta.dato.dist ?? 0 };
  motor = { pasos, i: -1, bajada: (elegido.bajada_s ?? 20) * 1000, pausado: false, ceroDesde: null, activoPaso: 0, ultimo: t,
            pitado: 99, ultimaMuestra: 0, ultimoEnvio: 0, enviado: null, rampa: null, reaplicar: 0, terminado: false, distSim: 0,
            fcEstado: { ultimo: null }, velHeredada: null, velSuma: 0, velT: 0, ultAlarma: -1e9, motivo: "", trasPausa: 0 };
  sesion.ajustes = [];
  avanzar();
  mostrar("entreno");
  motor.reloj = setInterval(tick, 200 / ACEL);
}

function distSesion() {
  // La distancia la manda la cinta; si no la mandara, se integra la velocidad.
  // Su unidad NO se da por buena: la Reebok FR20z manda decámetros donde FTMS dice metros (09-11: 0,89 km en 50′ a
  // 10,9 km/h). Se compara con la velocidad integrada a partir de 150 m y, si sale ~10 veces menos, se multiplica.
  if (cinta.dato.dist === undefined) return motor.distSim;
  // Se SUMAN los avances del contador, no se resta un valor inicial: la cinta pone su contador a cero al pararla y
  // volver a arrancar. El 10-12 la sesión arrancó con el contador aún en 72 (la parte anterior), la cinta lo puso a 0
  // y la distancia se quedó en 0 hasta que volvió a pasar de 72: perdió 720 m de 4,8 km. Si el contador baja, es que se
  // reinició y se cuenta desde 0.
  const d = cinta.dato.dist, M = motor;
  if (M.contPrev === undefined) { M.contPrev = sesion.distBase; M.contSuma = 0; }
  if (d !== M.contPrev) { M.contSuma += d >= M.contPrev ? d - M.contPrev : d; M.contPrev = d; }
  const bruto = M.contSuma;
  if (!motor.escalaDist) {
    if (motor.distSim < 150) return motor.distSim;
    motor.escalaDist = bruto > 0 && bruto / motor.distSim < 0.3 ? 10 : 1;
  }
  return bruto * motor.escalaDist;
}

// Sesiones ya guardadas con la distancia de la cinta sin corregir: se recalcula la escala con su propia velocidad.
function conEscala(s) {
  let integrada = 0;
  for (let k = 1; k < s.muestras.length; k++) integrada += s.muestras[k][2] / 3.6 * (s.muestras[k][0] - s.muestras[k - 1][0]) / 1000;
  const d = s.muestras.at(-1)[1];
  if (!(integrada > 150 && d > 0 && d / integrada < 0.3)) return s;
  return { ...s, muestras: s.muestras.map(([t, dist, vel, fc]) => [t, dist * 10, vel, fc]) };
}

// ---------- pausas ----------
// Cada pausa es {ini, fin} en ms (fin null mientras dura). Empieza cuando la cinta llega a 0, no cuando la app se da
// cuenta (1,5 s después). No cuentan en el tiempo de las vueltas ni en el total: hasta el 2026-12-15 sí contaban, y una
// llamada al telefonillo de 2′ habría dejado esa serie 2′ más lenta en COROS.
function pausadoEntre(pausas, a, b, hasta = ahora()) {
  let ms = 0;
  for (const p of pausas || []) ms += Math.max(0, Math.min(b, p.fin ?? hasta) - Math.max(a, p.ini));
  return ms;
}

function avanzar() {
  const t = ahora(), M = motor;
  if (M.i >= 0) {
    const p = M.pasos[M.i];
    // La MEDIA del bloque, no la velocidad final (cambiado el 2026-11-23): el 2×10′ de ese día acabó el 1.º a 16,7 (el
    // raíl rápido, el pulso aún iba subiendo) con una media de 16,0; el 2.º arrancó a 16,7 y el pulso llegó a 181 con techo
    // 177. Con la media, el 2.º arranca donde el 1.º de verdad se corrió y el control afina desde ahí.
    if (p.pulso) {
      M.velHeredada = M.velT > 0 ? r1(M.velSuma / M.velT) : objetivo();
      // Series cortas: la corrección va entre series. Si la serie se cortó antes de tiempo, su pulso final no vale.
      if (p.pulso.entre && p.s && M.activoPaso >= p.s * 950) {
        const ult = sesion.muestras.slice(-10).map(x => x[3]).filter(x => x > 0);
        const fcFin = ult.length >= 5 ? Math.round(ult.reduce((a, b) => a + b) / ult.length) : null;
        const nueva = r1(M.velHeredada + entreSeries(fcFin, p.pulso.fin));
        // Los topes son para la corrección automática: si él la subió a mano por encima, su velocidad se respeta.
        M.velHeredada = Math.min(Math.max(p.pulso.vmax, M.velHeredada), Math.max(Math.min(p.pulso.vmin, M.velHeredada), nueva));
      }
    }
    sesion.vueltas.push({ inicio: M.inicioPaso, fin: t, nombre: p.nombre, disparo: p.libre ? "manual" : p.m ? "distancia" : "tiempo" });
  }
  M.i++;
  if (M.i >= M.pasos.length) return completar();
  const p = M.pasos[M.i], ant = M.pasos[M.i - 1];
  M.inicioPaso = t; M.activoPaso = 0; M.distInicioPaso = distSesion(); M.pitado = 99; M.ajuste = 0;
  M.rampa = null; M.fcEstado = { ultimo: null }; M.motivo = ""; M.velSuma = 0; M.velT = 0;
  // Un bloque con «heredar» empieza a la velocidad MEDIA del anterior controlado por pulso.
  if (p.heredar && p.kmh && M.velHeredada) M.ajuste = r1(M.velHeredada - p.kmh);
  else if (p.salida && p.kmh) M.ajuste = r1(p.salida.mas);
  if (p.kmh) {
    const meta = limitar(p.kmh + M.ajuste);
    const desde = cinta.dato.vel || (ant && ant.kmh) || meta;
    if (desde > meta + 0.15 && M.bajada > 0) M.rampa = { desde, hasta: p.kmh, t0: t };
    else mandar(meta);
  }
  if (p.incl !== null) cinta.inclinacion(p.incl);
  else if (ant && ant.incl) cinta.inclinacion(0);
  if (M.i > 0) { pitido(450, 660); vibrar([300]); }
  if (sesion) guardar("cinta.encurso", sesion);
}

function objetivo() {
  const p = motor.pasos[motor.i];
  if (!p || !p.kmh) return null;
  const v = limitar(p.kmh + motor.ajuste);
  return p.pulso ? Math.min(p.pulso.vmax, Math.max(p.pulso.vmin, v)) : v;
}

// Al volver de una pausa el pulso viene bajo: si el control lo leyera tal cual, subiría la velocidad hasta pasarse
// cuando el pulso se recupera. Durante 90 s solo vale el freno de emergencia.
const TRAS_PAUSA_MS = 90000;

function mandar(kmh) { motor.enviado = limitar(kmh); motor.ultimoEnvio = ahora(); cinta.velocidad(motor.enviado); }

function tick() {
  const t = ahora(), M = motor, dt = t - M.ultimo; M.ultimo = t;
  if (M.terminado) return pintarEntreno();
  const v = cinta.dato.vel ?? 0;

  // Pausa: la detecta la app al ver la cinta parada (con su botón o con «Pausa»).
  if (v === 0 && cinta.conectada) {
    M.ceroDesde = M.ceroDesde || t;
    if (t - M.ceroDesde > 1500 && !M.pausado) { M.pausado = true; sesion.pausas.push({ ini: M.ceroDesde, fin: null }); vibrar([100, 100, 100]); guardar("cinta.encurso", sesion); }
  } else if (v > 0) {
    M.ceroDesde = null;
    if (M.pausado) {
      M.pausado = false; M.reaplicar = t + 2500; M.trasPausa = t + TRAS_PAUSA_MS;
      sesion.pausas.at(-1).fin = t; guardar("cinta.encurso", sesion);
    }
  }

  if (!M.pausado) {
    M.activoPaso += dt;
    M.distSim += v / 3.6 * dt / 1000;
    if (t - M.ultimaMuestra >= 1000) {
      M.ultimaMuestra = t;
      sesion.muestras.push([t, Math.round(distSesion() * 10) / 10, v, pulso.valor]);
      if (sesion.muestras.length % 10 === 0) guardar("cinta.encurso", sesion);
    }
  }

  const p = M.pasos[M.i];
  // Bajada progresiva: de la velocidad de la serie a la nueva, en línea recta durante «bajada_s».
  if (M.rampa && !M.pausado) {
    const f = Math.min(1, (t - M.rampa.t0) / M.bajada);
    const vObj = r1(M.rampa.desde + (M.rampa.hasta + M.ajuste - M.rampa.desde) * f);
    if (vObj !== M.enviado && t - M.ultimoEnvio >= 450) mandar(vObj);
    if (f >= 1) { M.rampa = null; mandar(objetivo()); }
  }
  if (M.reaplicar && t >= M.reaplicar) { M.reaplicar = 0; if (objetivo()) mandar(objetivo()); }

  // Control por pulso: la velocidad la lleva el pulso (control_pulso.js).
  if (p.pulso && p.kmh && !M.rampa && !M.pausado) {
    M.velSuma += objetivo() * dt; M.velT += dt;
    const ult = sesion.muestras.slice(-10).map(x => x[3]).filter(x => x > 0);
    const fcMed = ult.length >= 5 ? Math.round(ult.reduce((a, b) => a + b) / ult.length) : null;
    const r = decidir({ t: t / 1000, tPaso: M.activoPaso / 1000, durPaso: p.s || 600, fc: fcMed, vel: objetivo(),
                        fin: p.pulso.fin, vmax: p.pulso.vmax, vmin: p.pulso.vmin, desde: p.pulso.desde, techo: p.pulso.techo,
                        deriva: p.pulso.deriva ?? undefined }, M.fcEstado);
    const freno = p.pulso.techo != null ? Math.min(p.pulso.fin + 3, p.pulso.techo + 1) : p.pulso.fin + 3;
    if (r.delta && t < M.trasPausa && !(r.delta < 0 && fcMed >= freno)) { r.delta = 0; r.alarma = false; }
    if (r.delta) {
      M.ajuste = r1(M.ajuste + r.delta); mandar(objetivo()); M.fcEstado.ultimo = t / 1000; M.motivo = r.motivo;
      sesion.ajustes.push([t, objetivo(), fcMed]);
    }
    if (r.alarma && t - M.ultAlarma > 30000) {
      M.ultAlarma = t; pitido(300, 520); setTimeout(() => pitido(300, 520), 450); vibrar([300, 150, 300]);
      aviso("Pulso alto incluso al ritmo más lento previsto: si lo ves, baja tú o para", true);
    }
  }

  // ¿Se acabó el paso?
  let falta = null;
  if (p.s) falta = p.s - M.activoPaso / 1000;
  else if (p.m) falta = (p.m - (distSesion() - M.distInicioPaso)) / Math.max(v / 3.6, 0.5);
  if (falta !== null && !M.pausado) {
    const seg = Math.ceil(falta);
    if (seg <= 3 && seg >= 1 && seg < M.pitado) { M.pitado = seg; pitido(110, 880); }
    if (p.s ? falta <= 0 : distSesion() - M.distInicioPaso >= p.m) avanzar();
  }
  pintarEntreno();
}

function pintarEntreno() {
  const M = motor, p = M.pasos[Math.min(M.i, M.pasos.length - 1)], v = cinta.dato.vel ?? 0, fc = pulso.valor;
  if (M.terminado) {
    $("ePaso").textContent = "Entreno completado";
    $("eQueda").textContent = "✓";
    $("eObj").textContent = "Para la cinta con su botón y pulsa «Guardar»";
  } else {
    $("ePaso").textContent = `${p.nombre}`;
    $("eNum").textContent = `paso ${M.i + 1} de ${M.pasos.length}`;
    if (p.libre) $("eQueda").textContent = mmss(M.activoPaso / 1000);
    else if (p.s) $("eQueda").textContent = mmss(p.s - M.activoPaso / 1000);
    else $("eQueda").textContent = Math.max(0, Math.round(p.m - (distSesion() - M.distInicioPaso))) + " m";
    const o = objetivo();
    $("eObj").textContent = M.pausado ? `EN PAUSA ${mmss(t0Pausa() ? (ahora() - t0Pausa()) / 1000 : 0)} · arranca la cinta con su botón para seguir`
      : o && p.pulso ? `${coma(o)} km/h · ${ritmoDeKmh(o)}/km · por pulso → ${Math.round(objetivoPulso(p.pulso.fin, M.activoPaso / 1000, p.s || 600, p.pulso.desde, p.pulso.deriva ?? undefined))}${M.rampa ? " · bajando…" : ""}`
      : o ? `Objetivo ${coma(o)} km/h · ${ritmoDeKmh(o)}/km${M.rampa ? " · bajando…" : ""}${M.ajuste ? ` (ajuste ${M.ajuste > 0 ? "+" : ""}${coma(M.ajuste)})` : ""}`
      : p.libre ? "Libre · pulsa «Siguiente» cuando acabes" : "A tu aire";
    const sig = M.pasos[M.i + 1];
    $("eSig").textContent = sig ? `Después: ${sig.nombre} · ${describirPaso(sig)}` : "Último paso";
  }
  $("eVel").textContent = coma(v);
  $("eRitmo").textContent = ritmoDeKmh(v);
  $("eFc").textContent = fc ?? "–";
  $("eDist").textContent = coma(distSesion() / 1000, 2);
  const fin = M.tFin || ahora();
  $("eTotal").textContent = mmss((fin - sesion.inicio - pausadoEntre(sesion.pausas, sesion.inicio, fin)) / 1000);
  $("entreno").classList.toggle("pausa", M.pausado);
  $("bPausa").hidden = M.terminado || M.pausado;
  $("bTerminar").textContent = M.terminado ? "Guardar" : $("bTerminar").dataset.armado ? "¿Seguro? Pulsa otra vez" : "Terminar";
  $("bSig").disabled = M.terminado;
}

function t0Pausa() { const u = sesion.pausas.at(-1); return u && u.fin == null ? u.ini : null; }

function completar() {
  motor.terminado = true; motor.tFin = ahora(); pitido(800, 990); vibrar([400, 150, 400]);
  // Al acabar, la cinta baja sola a paso de andar: él no tiene que mirar el móvil. Pararla, con su botón.
  if (cinta.conectada && (cinta.dato.vel || 0) > 6) mandar(6.0);
  guardar("cinta.encurso", sesion);
}

function cerrarSesion() {
  clearInterval(motor.reloj);
  const ab = sesion.pausas.at(-1); if (ab && ab.fin == null) ab.fin = ahora();   // terminó estando en pausa
  if (!motor.terminado) {
    const p = motor.pasos[motor.i];
    sesion.vueltas.push({ inicio: motor.inicioPaso, fin: ahora(), nombre: p.nombre, disparo: "manual" });
  }
  const s = { id: sesion.id, nombre: sesion.nombre, inicio: sesion.inicio, muestras: sesion.muestras, vueltas: sesion.vueltas, pausas: sesion.pausas, ajustes: sesion.ajustes || [] };
  if (s.muestras.length < 2) { aviso("Sesión demasiado corta: no se guarda", true); localStorage.removeItem("cinta.encurso"); sesion = null; return pintarInicio(); }
  const todas = leer("cinta.sesiones", []); todas.push(s);
  if (guardar("cinta.sesiones", todas.slice(-15))) localStorage.removeItem("cinta.encurso");
  sesion = null; motor = null;
  pintarFinal(s);
}

function alarmaDesconexion() {
  aviso("¡CINTA DESCONECTADA! Sigue a la última velocidad: usa sus botones", true);
  pitido(900, 330); vibrar([600, 200, 600, 200, 600]);
  const intento = async () => {
    if (!sesion || cinta.conectada) return;
    try { await cinta.reconectar(); aviso("Cinta reconectada"); if (motor && objetivo()) mandar(objetivo()); }
    catch { setTimeout(intento, 2000); }
  };
  setTimeout(intento, 1500);
}

// ---------- final y archivo para COROS ----------
function vueltasResumen(s) {
  return s.vueltas.map(v => {
    const m = s.muestras.filter(x => x[0] > v.inicio && x[0] <= v.fin);
    const antes = s.muestras.filter(x => x[0] <= v.inicio).pop();
    const d = m.length ? m.at(-1)[1] - (antes ? antes[1] : 0) : 0;
    const fcs = m.map(x => x[3]).filter(Boolean);
    const seg = (v.fin - v.inicio - pausadoEntre(s.pausas, v.inicio, v.fin, v.fin)) / 1000;
    return { nombre: v.nombre, seg, d, ritmo: d > 0 ? mmss(seg / (d / 1000)) : "–", fc: fcs.length ? Math.round(fcs.reduce((a, b) => a + b) / fcs.length) : "–" };
  });
}

function pintarFinal(s) {
  s = conEscala(s);
  const tf = s.muestras.at(-1)[0], d = s.muestras.at(-1)[1], seg = (tf - s.inicio - pausadoEntre(s.pausas, s.inicio, tf, tf)) / 1000;
  const fcs = s.muestras.map(x => x[3]).filter(Boolean);
  $("fResumen").innerHTML = `<div><b>${mmss(seg)}</b><span>tiempo</span></div><div><b>${coma(d / 1000, 2)}</b><span>km</span></div>
    <div><b>${d > 0 ? mmss(seg / (d / 1000)) : "–"}</b><span>/km medio</span></div><div><b>${fcs.length ? Math.round(fcs.reduce((a, b) => a + b) / fcs.length) : "–"}</b><span>ppm medio</span></div>`;
  $("fVueltas").innerHTML = vueltasResumen(s).map(v => `<tr><td>${esc(v.nombre)}</td><td>${mmss(v.seg)}</td><td>${coma(v.d / 1000, 2)}</td><td>${v.ritmo}</td><td>${v.fc}</td></tr>`).join("");
  $("bFit").onclick = () => descargarFIT(s);
  mostrar("final");
}

function descargarFIT(s) {
  s = conEscala(s);
  const fit = crearFIT({
    inicio: s.inicio, nombre: s.nombre,
    muestras: s.muestras.map(([t, dist, vel, fc]) => ({ t, dist, vel, fc })),
    vueltas: s.vueltas, pausas: s.pausas || [],
  });
  const f = new Date(s.inicio), dia = f.toISOString().slice(0, 10);
  const nombre = `Cinta ${dia} ${s.nombre}.fit`.replace(/[\/\\:*?"<>|]/g, "-");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([fit], { type: "application/octet-stream" })); a.download = nombre; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  const kb = fit.length / 1024;
  aviso(kb < 20 ? `Descargado (${coma(kb)} KB). Ojo: COROS dice rechazar archivos de menos de 20 KB` : `Descargado: ${nombre} (${Math.round(kb)} KB)`, kb < 20);
}

// ---------- botones ----------
$("bCinta").onclick = async () => {
  if (!SIMULAR && !navigator.bluetooth) return aviso("Este navegador no tiene Bluetooth: ábrela en Chrome de Android", true);
  try { await cinta.conectar(); pantallaEncendida(); } catch (e) { if (e.name !== "NotFoundError") aviso("Cinta: " + e.message, true); }
};
$("bPulso").onclick = async () => {
  if (!SIMULAR && !navigator.bluetooth) return aviso("Este navegador no tiene Bluetooth", true);
  try { await pulso.conectar(); } catch (e) { if (e.name !== "NotFoundError") aviso("Pulso: " + e.message, true); }
};
$("bEmpezar").onclick = empezar;
$("bVolver").onclick = pintarInicio;
$("bSig").onclick = () => { if (motor && !motor.terminado) avanzar(); };
// Si toca él, el control por pulso espera 40 s antes de volver a corregir.
const aMano = d => { if (!objetivo()) return; motor.ajuste = r1(motor.ajuste + d); motor.fcEstado.ultimo = ahora() / 1000; if (!motor.rampa) mandar(objetivo()); };
// «Pausa» (2026-12-15, pedido por él): le pide a la cinta que se pare. La pausa en sí la marca la cinta al llegar a 0,
// como con su botón. Si la cinta no admite la orden, se dice y manda su botón.
$("bPausa").onclick = async () => {
  if (!motor || motor.terminado || motor.pausado) return;
  const b = $("bPausa"); b.disabled = true; b.textContent = "Parando la cinta…";
  const c = await cinta.parar();
  if (c !== 0x01) aviso(c == null ? "La cinta no contesta: párala con su botón" : `La cinta no deja pararla desde el móvil (código ${c}): usa su botón`, true);
  else setTimeout(() => { if (motor && !motor.pausado && (cinta.dato.vel || 0) > 0) aviso("La cinta sigue en marcha: párala con su botón", true); }, 8000);
  b.disabled = false; b.textContent = "Pausa";
};
$("bMenos").onclick = () => aMano(-0.1);
$("bMas").onclick = () => aMano(0.1);
$("bTerminar").onclick = () => {
  const b = $("bTerminar");
  if (motor.terminado || b.dataset.armado) { delete b.dataset.armado; return cerrarSesion(); }
  b.dataset.armado = "1"; setTimeout(() => delete b.dataset.armado, 4000);
};
$("bInicio").onclick = pintarInicio;
$("bRecGuardar").onclick = () => {
  const s = leer("cinta.encurso", null); if (!s) return;
  if (s.muestras.length < 2) { localStorage.removeItem("cinta.encurso"); return pintarInicio(); }
  // La última vuelta quedó abierta al cortarse: se cierra en la última muestra grabada.
  const finUlt = s.vueltas.length ? s.vueltas.at(-1).fin : s.inicio, tUlt = s.muestras.at(-1)[0];
  const ab = (s.pausas || []).at(-1); if (ab && ab.fin == null) ab.fin = tUlt;
  if (tUlt > finUlt) s.vueltas.push({ inicio: finUlt, fin: tUlt, nombre: "Hasta el corte", disparo: "manual" });
  const todas = leer("cinta.sesiones", []); if (!todas.some(x => x.id === s.id)) todas.push({ id: s.id, nombre: s.nombre, inicio: s.inicio, muestras: s.muestras, vueltas: s.vueltas, pausas: s.pausas || [] });
  if (guardar("cinta.sesiones", todas.slice(-15))) localStorage.removeItem("cinta.encurso");
  pintarInicio();
};
$("bRecDescartar").onclick = () => { if (confirm("¿Descartar la sesión sin guardar?")) { localStorage.removeItem("cinta.encurso"); pintarInicio(); } };
if (SIMULAR) {
  $("simArrancar").onclick = () => cinta.botonCinta(3);
  $("simParar").onclick = () => cinta.botonCinta(0);
}

if ("serviceWorker" in navigator && !SIMULAR) navigator.serviceWorker.register("sw.js");
cargarBiblioteca();
