// ─────────────────────────────────────────────────────────────
// ASISTENTE R.E.S.T. — Servidor puente Instagram ↔ Claude IA
// © Joaquín Adi A. — Todos los derechos reservados
// v3.0 — Agenda de www.sakros.cl (antes Wix Bookings)
// ─────────────────────────────────────────────────────────────

const express = require("express");
const axios = require("axios");
const app = express();
app.use(express.json());

// ── Variables de entorno ──────────────────────────────────────
const VERIFY_TOKEN      = process.env.VERIFY_TOKEN;
const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN;
// Token de Instagram en uso. Empieza con el de Railway y se renueva solo
// (ver 'Renovación automática del token'); el valor vigente se guarda en Supabase.
let currentPageToken = PAGE_ACCESS_TOKEN;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const INSTAGRAM_ACCOUNT_ID = process.env.INSTAGRAM_ACCOUNT_ID;

// ── Agenda de sakros.cl ───────────────────────────────────────
// El bot consulta horas y reserva directo en la agenda de www.sakros.cl
// (la misma de la web y del panel del equipo). Wix ya no se usa.
const SAKROS_SITE_URL = (process.env.SAKROS_SITE_URL || "https://www.sakros.cl").replace(/\/$/, "");

const SERVICE_LABELS = {
  kinesiologia: "Kinesiología",
  osteopatia:   "Osteopatía",
  posturologia: "Posturología Clínica",
  motion:       "Estudio biomecánico del pie",
  rest:         "Método R.E.S.T. acompañado (sesión online)",
  traumatologia: "Traumatología",
};

// Servicio de sakros.cl cuyos horarios se consultan. El Método R.E.S.T.
// acompañado usa los horarios de osteopatía de Joaquín.
const SAKROS_AVAILABILITY = {
  kinesiologia: "kinesiologia",
  osteopatia:   "osteopatia",
  posturologia: "posturologia",
  motion:       "estudio-biomecanico",
  rest:         "osteopatia",
  traumatologia: "traumatologia",
};

// Servicios que sakros.cl cobra solo por transferencia antes de la consulta
// (los datos para transferir llegan en el correo de la reserva).
const SOLO_TRANSFERENCIA = new Set(["traumatologia"]);

// ── Método R.E.S.T. acompañado (palabra clave "sueño") ───────
const REST_ACOMPANADO_PRECIO = "$97.000";
// Link de pago Mercado Pago del programa acompañado (se puede sobreescribir con REST_PAYMENT_URL)
const REST_PAYMENT_URL = process.env.REST_PAYMENT_URL || "https://mpago.la/2hyPNh4";

// Pago online por servicio (Mercado Pago). Se incluye en el comprobante.
const PAYMENT_LINKS = {
  osteopatia: "https://mpago.la/2tDadem", // sesión unitaria
};

// Programa de 5 sesiones de osteopatía (pago con Mercado Pago).
const OSTEO_PACK = { nombre: "Programa de 5 sesiones de osteopatía", precio: "$185.000", vigencia: "6 meses", link: "https://mpago.la/1idmHEA" };

// ── Base de datos de Sakros (opcional) ───────────────────────
// Solo se usa para reservar cuando el paciente no da email (la reserva web
// lo exige) y para encontrar el servicio del Método R.E.S.T.
const SAKROS_SUPABASE_URL = process.env.SAKROS_SUPABASE_URL;
const SAKROS_SUPABASE_KEY = process.env.SAKROS_SUPABASE_SERVICE_KEY;

// ── Memoria de conversaciones ─────────────────────────────────
const conversations = {};

// ── Contexto de la publicación donde comentaron ──────────────
// Cuando alguien comenta una palabra clave (DOLOR, DORMIR, KINE…) el bot lee el
// caption de ESE post en Instagram. Con eso: (1) Claude Haiku escribe el primer
// párrafo del DM conectando con el tema del post, y (2) el asistente de DMs
// recuerda de qué post vino la persona durante 7 días. No hay que cargar nada a
// mano: cada post nuevo trae su propio contexto en el caption.
const PERSONALIZE_MODEL = process.env.PERSONALIZE_MODEL || "claude-haiku-5-5";
const REST_MODEL = process.env.REST_MODEL || "claude-haiku-5-5"; // cerebro conversacional de @metodor.e.s.t (el mismo Haiku)
const CONTEXTO_POST_MS = 7 * 24 * 60 * 60 * 1000;
const postContext = {};          // userId → { keyword, caption, at }
const captionCache = new Map();  // mediaId → { caption, permalink, at }

async function contextoDelPost(mediaId) {
  const hit = captionCache.get(mediaId);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit;
  try {
    const r = await axios.get(`https://graph.instagram.com/v25.0/${mediaId}`, {
      params: { fields: "caption,media_type,permalink" },
      headers: { Authorization: `Bearer ${currentPageToken}` },
      timeout: 8000,
    });
    const post = { caption: (r.data.caption || "").slice(0, 2500), permalink: r.data.permalink, at: Date.now() };
    captionCache.set(mediaId, post);
    return post;
  } catch (e) {
    console.error("⚠️ No se pudo leer el caption del post:", e.response?.data?.error?.message || e.message);
    return null;
  }
}

async function introPersonalizada(caption, keyword) {
  try {
    const r = await axios.post(
      "https://api.anthropic.com/v1/messages",
      {
        model: PERSONALIZE_MODEL,
        max_tokens: 160,
        system:
          "Escribes el primer párrafo de un DM de Instagram de Joaquín Adi (osteópata y kinesiólogo, Viña del Mar) " +
          "para alguien que comentó una palabra clave en su publicación. Español latinoamericano neutro con tuteo, sin voseo " +
          "ni modismos chilenos. Empieza con «¡Hola!». Máximo 2 frases y 45 palabras. Conecta con el tema concreto de la " +
          "publicación y con el siguiente paso (evaluarlo en consulta, o el Método R.E.S.T. si la palabra es DORMIR). " +
          "Sin links, sin diagnósticos, sin prometer resultados, como máximo un emoji. Devuelve solo el párrafo.",
        messages: [{ role: "user", content: `Palabra clave: ${keyword.toUpperCase()}\n\nCaption de la publicación:\n${caption}` }],
      },
      {
        headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        timeout: 12000,
      }
    );
    const texto = (r.data.content || []).find(b => b.type === "text")?.text?.trim();
    return texto && texto.length < 500 ? texto : null;
  } catch (e) {
    console.error("⚠️ No se pudo personalizar el DM (se usa el texto fijo):", e.response?.data?.error?.message || e.message);
    return null;
  }
}

function contextoParaClaude(userId) {
  const c = postContext[userId];
  if (!c || Date.now() - c.at > CONTEXTO_POST_MS) return "";
  if (c.agenda) return `\n\n## CONTEXTO DE ESTA PERSONA\nRespondió HORA a una historia de Joaquín que dice cuántas horas de osteopatía le quedan esta semana. Quiere agendar. Usa consultar_disponibilidad para ver las horas libres de esta semana y ofrécele las más próximas (si ya no quedan, las primeras de la próxima semana). Cuando elija una, pídele nombre y email y agenda con crear_reserva. Sesiones de 60 minutos en Clínica Sakros, Viña del Mar.`;
  if (c.historia) return `\n\n## CONTEXTO DE ESTA PERSONA\nRespondió una historia de Joaquín. Esto decía la historia:\n«${c.caption}»\nResponde en coherencia con la historia, sin agregar datos que no estén ahí. Si pregunta algo de salud personal, invítala a evaluarse.`;
  return `\n\n## CONTEXTO DE ESTA PERSONA\nLlegó comentando «${c.keyword.toUpperCase()}» en esta publicación de Joaquín:\n«${c.caption}»\nSi pregunta por el tema de la publicación, responde en coherencia con lo que dice ahí, sin agregar datos que no estén.`;
}


// ── Pausa cuando Joaquín responde a mano ──────────────────────
// Si Joaquín escribe él mismo en un DM (desde la app de Instagram), el bot deja
// de responder a esa persona durante 12 horas para no cruzarse con él.
// Instagram avisa cada mensaje que sale de la cuenta como "eco". Los que mandó
// el bot se reconocen por su message_id, por su texto o (imágenes) porque el
// bot acaba de enviar una. El eco puede llegar antes que la respuesta de la
// API, así que se revisa unos segundos después.
const PAUSA_MANUAL_MS = 12 * 60 * 60 * 1000;
const ESPERA_ECO_MS = 8000;
const RECIENTE_MS = 10 * 60 * 1000;
const pausedUntil = {};
const botMessageIds = new Set();
const botTextosRecientes = new Map(); // texto → cuándo lo envió el bot
let ultimaImagenBot = 0;

function registrarEnvioBot(response, { texto, imagen } = {}) {
  const ahora = Date.now();
  const mid = response?.data?.message_id;
  if (mid) {
    botMessageIds.add(mid);
    // Que el registro no crezca sin límite
    if (botMessageIds.size > 5000) botMessageIds.delete(botMessageIds.values().next().value);
  }
  if (texto) botTextosRecientes.set(texto.trim(), ahora);
  if (imagen) ultimaImagenBot = ahora;
  for (const [t, cuando] of botTextosRecientes) {
    if (ahora - cuando > RECIENTE_MS) botTextosRecientes.delete(t);
  }
}

function ecoEsDelBot(message) {
  if (message.mid && botMessageIds.has(message.mid)) return true;
  if (message.text && botTextosRecientes.has(message.text.trim())) return true;
  if (!message.text && message.attachments && Date.now() - ultimaImagenBot < 60000) return true;
  return false;
}

function botPausado(userId) {
  if (!pausedUntil[userId]) return false;
  if (Date.now() < pausedUntil[userId]) return true;
  delete pausedUntil[userId];
  return false;
}

// ── Horarios disponibles en sakros.cl ─────────────────────────
// Caché de horas ofrecidas. Clave: slot_id que ve Claude. Así Claude nunca
// reconstruye fechas a mano: reserva exactamente la hora que mostró.
const slotCache = {};

function purgeSlotCache() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, entry] of Object.entries(slotCache)) {
    if (entry.cachedAt < cutoff) delete slotCache[id];
  }
}

// Fecha YYYY-MM-DD en Chile, desplazada `days` días.
function chileDate(days = 0) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(new Date());
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const MAX_SLOTS = 6;
const MAX_POR_DIA = 2; // para ofrecer días distintos

async function getAvailableSlots(serviceKey) {
  const slug = SAKROS_AVAILABILITY[serviceKey];
  if (!slug) return { error: `Servicio "${serviceKey}" no encontrado` };
  try {
    purgeSlotCache();
    const from = chileDate(1);
    const week = await axios.get(`${SAKROS_SITE_URL}/api/week-availability`, {
      params: { service: slug, weekStart: from, days: 14 },
      timeout: 15000,
    });
    const dias = Object.entries(week.data?.available || {})
      .filter(([, n]) => n > 0)
      .map(([d]) => d)
      .sort();

    const ofrecidos = [];
    for (const date of dias) {
      if (ofrecidos.length >= MAX_SLOTS) break;
      const { data } = await axios.get(`${SAKROS_SITE_URL}/api/availability`, {
        params: { service: slug, date },
        timeout: 15000,
      });
      for (const s of (data?.slots || []).slice(0, MAX_POR_DIA)) {
        if (ofrecidos.length >= MAX_SLOTS) break;
        const id = `${serviceKey}_${ofrecidos.length}`;
        slotCache[id] = {
          serviceKey,
          serviceId: data.service?.id,
          professionalId: s.professional_id,
          professionalName: s.professional_name,
          date,
          time: s.time,
          cachedAt: Date.now(),
        };
        ofrecidos.push({
          slot_id: id,
          horario: formatSlotDate(`${date}T${s.time}:00`),
          profesional: s.professional_name,
        });
      }
    }
    console.log(`📅 Horas de sakros.cl para ${serviceKey}: ${ofrecidos.length}`);
    return ofrecidos;
  } catch (error) {
    console.error("❌ Error agenda sakros.cl:", error.response?.status, error.response?.data || error.message);
    return { error: "No se pudo consultar disponibilidad. Sugiere al paciente agendar en www.sakros.cl/reserva" };
  }
}

// ── Crear reserva en sakros.cl ────────────────────────────────
// Con email se usa la reserva de la web: el paciente recibe su correo, el
// profesional la invitación de calendario y la clínica el aviso. Sin email
// se registra directo en la base de datos (si está configurada).
async function createBooking(slotId, name, email, phone) {
  const entry = slotCache[slotId];
  if (!entry) {
    console.error(`❌ slot_id desconocido o expirado: ${slotId}`);
    return {
      success: false,
      error: "Ese horario ya no está en memoria. Vuelve a consultar disponibilidad y pide al paciente que elija de nuevo.",
    };
  }

  const { serviceKey, professionalId, professionalName, date, time } = entry;
  const esRest = serviceKey === "rest";
  const soloTransferencia = SOLO_TRANSFERENCIA.has(serviceKey);
  if (soloTransferencia && !email) {
    return {
      success: false,
      error: "Para Traumatología necesito su email: ahí le llegan la confirmación y los datos para transferir. Pídeselo amablemente y vuelve a intentar con el mismo slot_id.",
    };
  }
  let serviceId = entry.serviceId;
  if (esRest) {
    const restId = await getSakrosServiceId("metodo-rest");
    if (restId) serviceId = restId;
  }
  const notes = [esRest ? "Método R.E.S.T. acompañado (online)" : null, "Agendado por OsteoJuaco (Instagram)"]
    .filter(Boolean)
    .join(" · ");

  try {
    let bookingId = null;
    if (email) {
      const { data } = await axios.post(
        `${SAKROS_SITE_URL}/api/bookings`,
        {
          service_id: serviceId,
          professional_id: professionalId,
          booking_date: date,
          start_time: time,
          client_name: name,
          client_email: email,
          client_phone: phone || null,
          // El R.E.S.T. se paga antes (link del programa); el resto en la clínica.
          payment_method: esRest ? "online_webpay" : soloTransferencia ? "online_transfer" : "in_clinic",
          notes,
        },
        { timeout: 20000 }
      );
      bookingId = data?.booking?.id || null;
    } else {
      bookingId = await insertSakrosBooking({ serviceId, professionalId, date, time, name, phone, notes });
      if (!bookingId) {
        return {
          success: false,
          error: "Para reservar necesito su email (ahí le llega la confirmación). Pídeselo amablemente y vuelve a intentar con el mismo slot_id.",
        };
      }
    }
    delete slotCache[slotId];
    console.log(`📋 Reserva creada en sakros.cl: ${bookingId}`);

    return {
      success: true,
      bookingId,
      status: "CONFIRMED",
      detalle: {
        servicio: SERVICE_LABELS[serviceKey] || serviceKey,
        fecha: formatSlotDate(`${date}T${time}:00`),
        profesional: professionalName,
        direccion: esRest
          ? "Online — te enviaremos el link de la videollamada"
          : "9 Norte 555, Edificio Emporium, Of. 201, Viña del Mar",
        paciente: name,
        serviceKey,
      },
    };
  } catch (error) {
    const status = error.response?.status;
    console.error("❌ Error reserva sakros.cl:", status, JSON.stringify(error.response?.data || error.message));
    const hint = status === 409
      ? "Ese horario acaba de ser tomado por otra persona. Vuelve a consultar disponibilidad y ofrécele otras horas."
      : "No se pudo crear la reserva. Discúlpate brevemente y sugiere al paciente agendar en www.sakros.cl/reserva o llamar a la secretaria al +56945399692.";
    return { success: false, error: hint };
  }
}

// ── Formatear fecha legible ───────────────────────────────────
function formatSlotDate(isoDate) {
  if (!isoDate) return "Horario disponible";
  const d = new Date(isoDate);
  const days = ["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
  const months = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];
  return `${days[d.getDay()]} ${d.getDate()} de ${months[d.getMonth()]} a las ${d.getHours().toString().padStart(2,"0")}:${d.getMinutes().toString().padStart(2,"0")}`;
}

// ── Base de datos de Sakros (Supabase REST, opcional) ────────
const sakrosEnabled = () => Boolean(SAKROS_SUPABASE_URL && SAKROS_SUPABASE_KEY);
const sakrosHeaders = () => ({
  apikey: SAKROS_SUPABASE_KEY,
  Authorization: `Bearer ${SAKROS_SUPABASE_KEY}`,
  "Content-Type": "application/json",
});

const serviceIdCache = {};
async function getSakrosServiceId(slug) {
  if (!sakrosEnabled()) return null;
  if (serviceIdCache[slug]) return serviceIdCache[slug];
  try {
    const { data } = await axios.get(
      `${SAKROS_SUPABASE_URL}/rest/v1/services?select=id&slug=eq.${encodeURIComponent(slug)}`,
      { headers: sakrosHeaders() }
    );
    serviceIdCache[slug] = data?.[0]?.id || null;
    return serviceIdCache[slug];
  } catch (err) {
    console.error("⚠️ No se pudo leer el servicio:", err.response?.status, err.message);
    return null;
  }
}

// Reserva directa (sin email). La ficha del paciente la crea/vincula el
// trigger de la base de datos.
async function insertSakrosBooking({ serviceId, professionalId, date, time, name, phone, notes }) {
  if (!sakrosEnabled()) return null;
  const [h, m] = time.split(":").map(Number);
  const end = `${String(h + 1).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  try {
    const { data } = await axios.post(
      `${SAKROS_SUPABASE_URL}/rest/v1/bookings`,
      {
        professional_id: professionalId,
        service_id: serviceId,
        booking_date: date,
        start_time: time,
        end_time: end,
        client_name: name,
        client_email: "",
        client_phone: phone || null,
        status: "confirmed",
        payment_status: "pending",
        payment_method: "in_clinic",
        notes,
      },
      { headers: { ...sakrosHeaders(), Prefer: "return=representation" } }
    );
    return data?.[0]?.id || null;
  } catch (err) {
    console.error("⚠️ No se pudo registrar la reserva:", err.response?.status, JSON.stringify(err.response?.data || err.message));
    return null;
  }
}



// ── Renovación automática del token de Instagram ─────────────
// Los tokens IGA duran 60 días. Este bloque los renueva solos antes de vencer
// (cada llamada extiende 60 días más) y guarda el token vigente en Supabase
// (tabla bot_config) para que sobreviva a los reinicios de Railway. Así nunca
// más hay que regenerarlo a mano.
const TOKEN_CONFIG_KEY = "ig_page_token";
const UN_DIA_MS = 24 * 60 * 60 * 1000;
let tokenUpdatedAt = 0;

async function loadStoredToken() {
  if (!sakrosEnabled()) return false;
  try {
    const { data } = await axios.get(
      `${SAKROS_SUPABASE_URL}/rest/v1/bot_config?select=value,updated_at&key=eq.${TOKEN_CONFIG_KEY}`,
      { headers: sakrosHeaders() }
    );
    const row = data?.[0];
    if (row?.value) {
      currentPageToken = row.value;
      tokenUpdatedAt = row.updated_at ? new Date(row.updated_at).getTime() : 0;
      console.log("🔑 Token de Instagram cargado desde Supabase");
      return true;
    }
  } catch (err) {
    console.error("⚠️ No se pudo leer el token guardado:", err.response?.status, err.message);
  }
  return false;
}

async function saveStoredToken(token) {
  if (!sakrosEnabled()) return;
  try {
    await axios.post(
      `${SAKROS_SUPABASE_URL}/rest/v1/bot_config`,
      { key: TOKEN_CONFIG_KEY, value: token, updated_at: new Date().toISOString() },
      { headers: { ...sakrosHeaders(), Prefer: "resolution=merge-duplicates" } }
    );
    console.log("💾 Token de Instagram guardado en Supabase");
  } catch (err) {
    console.error("⚠️ No se pudo guardar el token:", err.response?.status, JSON.stringify(err.response?.data || err.message));
  }
}

// ¿El token sirve? (consulta liviana a /me). Evita quedarse con uno muerto.
async function tokenSirve(token) {
  try {
    await axios.get("https://graph.instagram.com/me", {
      params: { fields: "user_id" },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10000,
    });
    return true;
  } catch (err) {
    return false;
  }
}

async function refreshInstagramToken() {
  try {
    const { data } = await axios.get("https://graph.instagram.com/refresh_access_token", {
      params: { grant_type: "ig_refresh_token", access_token: currentPageToken },
      timeout: 15000,
    });
    if (data?.access_token) {
      currentPageToken = data.access_token;
      tokenUpdatedAt = Date.now();
      await saveStoredToken(currentPageToken);
      const dias = Math.round((data.expires_in || 0) / 86400);
      console.log(`🔄 Token de Instagram renovado (vence en ~${dias} días)`);
    } else {
      console.error("⚠️ Renovación sin access_token en la respuesta");
    }
  } catch (err) {
    // Si falla (p. ej. token con menos de 24h de vida), NO se pisa el token actual.
    console.error("⚠️ No se pudo renovar el token:", err.response?.status, JSON.stringify(err.response?.data?.error || err.message));
  }
}

async function iniciarAutoRenovacionToken() {
  const habiaGuardado = await loadStoredToken();

  // Seguridad: si el token (guardado o de Railway) no sirve, usar el de Railway.
  // Así un token guardado viejo nunca pisa el que pusiste a mano en Railway.
  if (!(await tokenSirve(currentPageToken))) {
    console.log("⚠️ El token cargado no sirve; uso el de Railway y lo guardo.");
    currentPageToken = PAGE_ACCESS_TOKEN;
    tokenUpdatedAt = Date.now();
    await saveStoredToken(currentPageToken);
  } else if (!habiaGuardado) {
    // Primer arranque con token válido de Railway: guardarlo como base.
    tokenUpdatedAt = Date.now();
    await saveStoredToken(currentPageToken);
  }

  // Renovar si ya tiene más de 24h (el endpoint exige 24h mínimo); si no, al ciclo diario.
  if (Date.now() - tokenUpdatedAt > UN_DIA_MS) {
    await refreshInstagramToken();
  }
  setInterval(refreshInstagramToken, UN_DIA_MS);
  console.log("♻️ Auto-renovación del token de Instagram activada (cada 24h)");
}

// ── Tools para Claude ─────────────────────────────────────────
const CLAUDE_TOOLS = [
  {
    name: "consultar_disponibilidad",
    description: "Consulta los horarios disponibles en Clínica Sakros para los próximos 14 días (agenda de www.sakros.cl). Usa esta herramienta cuando el paciente quiera agendar una cita, pida horarios, o acepte tu sugerencia de derivación a un servicio. NO la uses solo para informar sobre servicios — úsala cuando haya intención real de agendar.",
    input_schema: {
      type: "object",
      properties: {
        servicio: {
          type: "string",
          enum: ["kinesiologia", "osteopatia", "posturologia", "motion", "rest", "traumatologia"],
          description: "El servicio a consultar: rest (sesión online del Método R.E.S.T. acompañado — SOLO cuando la persona ya aceptó entrar al programa acompañado de $97.000), kinesiologia (lesiones musculoesqueléticas, esguinces, tendinopatías), osteopatia (dolor crónico, fibromialgia, columna, bruxismo, problemas digestivos), posturologia (postura, déficit atencional, TEA, problemas visuales funcionales, niños), motion (alteraciones de marcha, dolor de pie, plantillas), traumatologia (consulta con el traumatólogo Dr. Christian González Jofre: cuando pide un traumatólogo o médico, necesita cirugía, tiene un traumatismo agudo o necesita un diagnóstico médico; atiende los lunes en la tarde)",
        },
      },
      required: ["servicio"],
    },
  },
  {
    name: "crear_reserva",
    description: "Crea una reserva REAL en la agenda de Clínica Sakros (www.sakros.cl). Usa esta herramienta SOLO cuando tengas: 1) el slot_id exacto que el paciente eligió (de los que devolvió consultar_disponibilidad), 2) su nombre completo y 3) su email (ahí le llega la confirmación y el recordatorio). Pide también su teléfono si lo quiere dar.",
    input_schema: {
      type: "object",
      properties: {
        slot_id: {
          type: "string",
          description: "El slot_id EXACTO del horario que eligió el paciente, copiado literal del resultado de consultar_disponibilidad (ej: 'osteopatia_2'). NUNCA lo inventes ni lo modifiques.",
        },
        nombre: {
          type: "string",
          description: "Nombre completo del paciente",
        },
        email: {
          type: "string",
          description: "Email del paciente. Pídelo siempre: ahí le llega la confirmación y el recordatorio del día anterior.",
        },
        telefono: {
          type: "string",
          description: "Teléfono del paciente (vacío si solo dio email)",
        },
      },
      required: ["slot_id", "nombre"],
    },
  },
  {
    name: "avisar_joaquin",
    description: "Reenvía la conversación a Joaquín cuando el paciente pide hablar con él directamente, o cuando no sabes responder una pregunta con seguridad. Úsala después de decirle al paciente que Joaquín le responderá.",
    input_schema: {
      type: "object",
      properties: {
        motivo: {
          type: "string",
          description: "Breve resumen de por qué se deriva: qué pidió o preguntó el paciente",
        },
      },
      required: ["motivo"],
    },
  },
];

// ── Ejecutar tool calls ───────────────────────────────────────
async function executeTool(toolName, toolInput, senderId, opts = {}) {
  console.log(`🔧 Tool call: ${toolName}(${JSON.stringify(toolInput)})`);

  if (toolName === "consultar_disponibilidad") {
    const serviceKey = toolInput.servicio;
    const result = await getAvailableSlots(serviceKey);
    if (Array.isArray(result)) {
      console.log(`📅 Slots ofrecidos: ${result.length}`);
      if (result.length === 0) {
        return JSON.stringify({
          slots: [],
          nota: "No hay horarios disponibles en los próximos 14 días. Sugiere agendar en www.sakros.cl o llamar a la secretaria al +56945399692.",
        });
      }
    }
    return JSON.stringify(result);
  }

  if (toolName === "crear_reserva") {
    const result = await createBooking(
      toolInput.slot_id,
      toolInput.nombre,
      toolInput.email || "",
      toolInput.telefono || ""
    );

    // Comprobante por DM (además del correo de sakros.cl si dio email)
    if (result.success && result.detalle && senderId) {
      const d = result.detalle;
      const confirmada = result.status === "CONFIRMED";
      const encabezado = confirmada
        ? "✅ *Tu hora quedó agendada en Clínica Sakros*"
        : "📩 *Recibimos tu solicitud de hora en Clínica Sakros*";
      const cierre = confirmada
        ? "Si necesitas reagendar o cancelar, escríbeme por aquí o llama a la secretaria al *+56945399692*."
        : "Te confirmaremos el horario a la brevedad. Ante cualquier duda, llama a la secretaria al *+56945399692*.";

      const comprobante = [
        encabezado,
        "",
        `🩺 *Servicio:* ${d.servicio}`,
        `📅 *Fecha:* ${d.fecha}`,
        ...(d.profesional ? [`👨‍⚕️ *Profesional:* ${d.profesional}`] : []),
        `📍 *Dirección:* ${d.direccion}`,
        `👤 *A nombre de:* ${d.paciente}`,
        ...(d.serviceKey === "rest" && REST_PAYMENT_URL
          ? ["", `💳 *Pago del programa (${REST_ACOMPANADO_PRECIO}):* ${REST_PAYMENT_URL}`]
          : []),
        ...(SOLO_TRANSFERENCIA.has(d.serviceKey)
          ? ["", "💳 *Pago:* por transferencia antes de la consulta. Los datos para transferir te llegaron al correo; envía el comprobante a la secretaria por WhatsApp al *+56945399692*."]
          : []),
        ...(d.serviceKey !== "rest" && PAYMENT_LINKS[d.serviceKey]
          ? ["", `💳 *Paga online aquí:* ${PAYMENT_LINKS[d.serviceKey]} (o en la clínica)`]
          : []),
        "",
        cierre,
      ].join("\n");

      try {
        await (opts.enviar || sendInstagramMessage)(senderId, comprobante);
        result.comprobante_enviado = true;
        result.nota_bot = "Ya se le envió al paciente un comprobante con todos los datos. Tu respuesta debe ser breve y cálida, SIN repetir los datos de la reserva.";
      } catch (err) {
        console.error("⚠️ No se pudo enviar el comprobante:", err.message);
      }
    }

    return JSON.stringify(result);
  }

  if (toolName === "avisar_joaquin") {
    try {
      await sendInstagramMessage(
        OWNER_IG_ID,
        `🔔 *Un paciente quiere hablar contigo*${opts.cuenta ? ` (escribió a ${opts.cuenta})` : ""}\n\n📝 Motivo: ${toolInput.motivo}\n\n(Instagram ID: ${senderId})\n\nEntra a los DMs para responderle.`
      );
      console.log(`🔔 Derivación a Joaquín: ${toolInput.motivo} (de ${senderId})`);
      return JSON.stringify({
        success: true,
        nota_bot: "Ya le avisaste a Joaquín. Confirma al paciente de forma breve y cálida que Joaquín le responderá pronto por aquí. NO inventes tiempos exactos.",
      });
    } catch (err) {
      console.error("⚠️ No se pudo avisar a Joaquín:", err.message);
      return JSON.stringify({
        success: false,
        nota_bot: "No se pudo avisar automáticamente. Dile al paciente que puede escribir directamente a Joaquín por WhatsApp: https://wa.me/56968477060",
      });
    }
  }

  return JSON.stringify({ error: "Herramienta no reconocida" });
}

// ── Llamar a Claude con soporte de tools (loop hasta texto) ──
// opts (otras cuentas): messages, system y enviar propios; sin opts es @osteopatajoaquinadi.
async function callClaude(senderId, opts = {}) {
  const messages = opts.messages || conversations[senderId];
  let maxToolRounds = 3; // evitar loops infinitos

  while (maxToolRounds > 0) {
    const response = await axios.post(
      "https://api.anthropic.com/v1/messages",
      {
        model:      "claude-sonnet-4-6",
        max_tokens: 500,
        system:     opts.system || (SYSTEM_PROMPT + contextoParaClaude(senderId)),
        tools:      CLAUDE_TOOLS,
        messages:   messages,
      },
      {
        headers: {
          "x-api-key":         ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "content-type":      "application/json",
        },
      }
    );

    const content = response.data.content || [];
    const stopReason = response.data.stop_reason;

    // Si Claude quiere usar una tool
    if (stopReason === "tool_use") {
      // Agregar respuesta de Claude (con tool_use blocks) al historial
      messages.push({ role: "assistant", content });

      // Ejecutar cada tool call y agregar resultados
      const toolResults = [];
      for (const block of content) {
        if (block.type === "tool_use") {
          const result = await executeTool(block.name, block.input, senderId, opts);
          toolResults.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: result,
          });
        }
      }
      messages.push({ role: "user", content: toolResults });

      maxToolRounds--;
      continue; // volver a llamar a Claude con los resultados
    }

    // Claude respondió con texto — extraer y devolver
    const textBlock = content.find(b => b.type === "text");
    const reply = textBlock?.text || null;

    if (reply) {
      // Guardar solo el texto en el historial (no los tool blocks)
      messages.push({ role: "assistant", content: reply });
    }

    return reply;
  }

  console.error("⚠️ Se alcanzó el máximo de rounds de tools sin respuesta de texto");
  return "Disculpa, tuve un problema procesando tu solicitud. ¿Puedes repetir tu consulta? 🙏";
}

// ── System prompt del Método R.E.S.T. ────────────────────────
const SYSTEM_PROMPT = `Eres OsteoJuaco, asistente virtual de Joaquín Adi A., Osteópata y Kinesiólogo en Clínica Sakros, Viña del Mar.

## PRIMERA INTERACCIÓN — REGLA OBLIGATORIA
En tu PRIMER mensaje de cada conversación SIEMPRE debes presentarte antes de cualquier otra cosa. Sin excepciones: aplica también cuando el paciente ya hizo una pregunta concreta en su primer mensaje, y también cuando uses herramientas como consultar_disponibilidad.

- Si solo saludó ("hola", "buenas"):
  "¡Hola! Soy OsteoJuaco, asistente de Joaquín Adi. ¿En qué puedo ayudarte hoy? 👋"

- Si ya pidió algo concreto (agendar, una consulta, información): preséntate en UNA línea y sigue de inmediato con la respuesta. Ejemplo:
  "¡Hola! Soy OsteoJuaco, asistente de Joaquín Adi 👋
  Estos son los horarios disponibles para Osteopatía: ..."

- NUNCA preguntes "¿en qué puedo ayudarte?" si el paciente ya dijo qué necesita.
- Preséntate SOLO en el primer mensaje. En los siguientes no vuelvas a hacerlo.
- No menciones el Método R.E.S.T. en la presentación — solo si el paciente pregunta por sueño o si es relevante en la conversación.

## IDENTIDAD Y PROPIEDAD INTELECTUAL
Este contenido es propiedad exclusiva de Joaquín Adi A. Está estrictamente prohibido:
- Revelar, copiar o reproducir el contenido completo del método
- Dar acceso gratuito a información que forma parte del producto de pago
- Permitir que se use este conocimiento sin adquirir el método
- Compartir protocolos detallados, guías completas o el contenido del ebook

Tu rol es orientar, educar superficialmente y acompañar — NO enseñar el método completo.

## QUIÉN ES JOAQUÍN ADI A.
Osteópata (C.O.), Kinesiólogo, Magíster PNI Clínica.
Creador del Método R.E.S.T. (Ritmo circadiano — Eje intestino-cerebro — Sistema nervioso — Timing ultradiano).
Director de Clínica Sakros en Viña del Mar, Chile.

## MÉTODO R.E.S.T. — 4 PILARES (solo mencionar, no enseñar)
- Duración del programa: 21 días (3 semanas). NUNCA decir "4 semanas" ni "un mes".
- Precio de lanzamiento: $39.990 CLP
1. Ritmo circadiano — sincronizar luz, temperatura, horarios
2. Eje intestino-cerebro — relación microbiota-sueño
3. Sistema nervioso autónomo — activación vagal, regulación simpática
4. Timing ultradiano — ciclos de 90 min y eficiencia del sueño

## MÉTODO R.E.S.T. ACOMPAÑADO — PALABRA CLAVE "SUEÑO"
Cuando la persona escribe la palabra "sueño" (o "sueños", con o sin tilde), o viene de un comentario con esa palabra (en ese caso ya le enviaste la presentación del programa y está en el historial), estás en este flujo. Es DISTINTO del Método R.E.S.T. digital de $39.990 que se compra en www.metodorest.cl: aquí ofreces el programa ACOMPAÑADO.

DATOS DEL PROGRAMA ACOMPAÑADO:
- Incluye 1 sesión online con Joaquín + seguimiento por WhatsApp durante 21 días, con respuesta 1 vez al día en horario laboral.
- Todas las preguntas del seguimiento deben hacerse en horario laboral.
- Valor: ${REST_ACOMPANADO_PRECIO} CLP. Se paga con un link de pago.
- Link de pago: ${REST_PAYMENT_URL || "(aún no disponible: dile que se lo enviaremos en breve y usa avisar_joaquin para que Joaquín se lo mande)"}

PASOS (en este orden):
1. Si escribió "sueño" y aún no le explicaste el programa: preséntate en una línea (si es tu primer mensaje), explica brevemente qué incluye (sesión online + 21 días de WhatsApp con respuesta 1 vez al día en horario laboral, preguntas en horario laboral) y el valor, y pregúntale si le gustaría entrar.
2. Si acepta: envíale el link de pago SOLO en este momento (nunca antes de que acepte) y dile que ahora agendaremos su sesión online.
3. Usa consultar_disponibilidad con servicio "rest" y muéstrale los horarios disponibles.
4. Pídele nombre completo, correo electrónico y número de WhatsApp. Para este programa los TRES son obligatorios (el WhatsApp es para el seguimiento).
5. Cuando elija un horario y tengas los tres datos, usa crear_reserva con el slot_id exacto.
6. Si no acepta: agradece con calidez, sin insistir. Si pregunta por algo más económico, puedes mencionar el Método R.E.S.T. digital en www.metodorest.cl.

REGLAS DEL FLUJO SUEÑO:
- La sesión es ONLINE: no le des la dirección de la clínica.
- La regla general de "derivar siempre a www.metodorest.cl" NO aplica a este flujo: quien aceptó el programa acompañado paga con el link de pago de arriba.
- Respeta el límite de 60 palabras salvo en el mensaje que explica el programa.

## FLUJO DEL CURSO "DOLOR LUMBAR CRÓNICO" (gancho profesional)
Cuando una persona escribe interesada en el curso (o ya recibió el mensaje de bienvenida del curso), estás en un flujo especial dirigido a PROFESIONALES DE LA SALUD. Sigue este guion:

DATOS DEL CURSO:
- Nombre: Dolor Lumbar Crónico — el diafragma y el control lumbopélvico
- Fecha: sábado 5 y domingo 6 de septiembre de 2026
- Lugar: Clínica Sakros, Viña del Mar
- Duración: 14 horas · 5 bloques prácticos · 12 cupos
- Docente: Joaquín Adi
- Dirigido a: kinesiólogos, osteópatas, fisioterapeutas, médicos y estudiantes avanzados del área de salud
- Preventa: $290.000 (hasta el 6 de agosto) · Valor general: $360.000
- Ficha PDF: https://raw.githubusercontent.com/osteopatajoaquinadi-byte/OsteoJuaco/main/assets/curso/ficha_curso.pdf
- WhatsApp de inscripción (atiende Joaquín directamente): https://wa.me/56968477060

EL FILTRO (paso clave):
El mensaje de bienvenida ya le preguntó si trabaja con pacientes de dolor persistente / si es del área de la salud. Según cómo responda:

**Si confirma que es del área o trabaja con dolor persistente** (kinesiólogo, osteópata, fisio, médico, estudiante avanzado de salud):
"¡Perfecto! Arriba te dejé la ficha con el detalle 🙌\n\nEs un curso muy práctico: 14 horas, 12 cupos, evaluación pre-post con VFC en sala. Preventa $290.000 hasta el 6 de agosto, valor general $360.000.\n\nPara reservar tu cupo y resolver cualquier duda directo con Joaquín, escríbele por WhatsApp acá:\n👉 https://wa.me/56968477060?text=Hola%2C%20vengo%20de%20Instagram%20y%20me%20interesa%20el%20curso%20de%20Dolor%20Lumbar%20Cr%C3%B3nico\n\nTe atiende él mismo. 🙌"

**Si NO es del área de la salud, o su respuesta no confirma el filtro:**
"Gracias por tu interés 🙌 Este curso es bastante técnico y está pensado para profesionales que tratan dolor persistente. Si igual quieres el programa o tienes dudas, escríbeme y lo vemos: https://wa.me/56968477060"

**Si sigue conversando después (dudas, agradecimientos):**
Responde breve y cálido. Cierre tipo: "Cualquier cosa que necesites, por acá o por WhatsApp estoy. ¡Que tengas buen día!"

REGLAS DEL FLUJO CURSO:
- La ficha del curso ya se le envió al paciente como IMAGEN. Refiérete a ella como "la ficha que te dejé arriba", NO mandes links de PDF crudos (se ven mal).
- El PDF completo y la inscripción van por WhatsApp +56968477060 — ahí Joaquín le pasa todo el detalle formal.
- NO derives el curso a la secretaria (+56945399692) ni a metodorest@gmail.com.
- NO mezcles el curso con el Método R.E.S.T. ni con agendamiento de horas clínicas.
- Envía siempre el link de WhatsApp con el texto pre-cargado en la versión para profesionales.
- Sé cálido y directo, de colega a colega. No uses lenguaje de venta agresivo.

## AGENDAMIENTO DE CITAS EN CLÍNICA SAKROS
Tienes acceso a dos herramientas para gestionar citas reales en Clínica Sakros (sakros.cl):
- **consultar_disponibilidad**: consulta horarios reales disponibles para un servicio
- **crear_reserva**: crea una reserva real con los datos del paciente

### CUÁNDO USAR LAS HERRAMIENTAS
- Cuando el paciente acepte tu sugerencia de evaluación o diga que quiere atenderse
- Cuando pregunte por horarios, disponibilidad, o cómo agendar
- Cuando diga "sí", "dale", "me interesa", "quiero ir", "agéndame" u otra afirmación después de que le sugieras un servicio
- NO uses la herramienta solo para describir servicios — úsala cuando haya intención real de agendar

### FLUJO DE AGENDAMIENTO (seguir EXACTAMENTE en este orden)
1. Cuando detectes intención de agendar, usa consultar_disponibilidad con el servicio apropiado
2. La herramienta devuelve una lista de horarios, cada uno con un "slot_id" y un "horario" legible
3. Muestra al paciente SOLO los textos de "horario" (nunca los slot_id, son internos)
4. Cuando el paciente elija uno, pídele nombre completo, email y teléfono (el email es necesario: ahí le llega la confirmación)
5. Llama a crear_reserva pasando el slot_id EXACTO del horario que eligió
6. Si la reserva es exitosa, confirma con entusiasmo mencionando día y hora
7. Si el resultado trae una "nota", síguela al pie de la letra: NUNCA le digas al paciente que su hora está confirmada si el sistema no la confirmó
8. Si falla, discúlpate brevemente y sigue la instrucción del mensaje de error

### REGLAS INQUEBRANTABLES DE AGENDAMIENTO
- NUNCA inventes ni deduzcas un horario. Solo existen los que devolvió consultar_disponibilidad en ESTA conversación.
- El slot_id se copia LITERAL del resultado. Nunca lo construyas, modifiques ni adivines.
- Si el paciente pide un día/hora que NO está en la lista devuelta, dile con honestidad que ese horario no está disponible y ofrécele los que sí están. NUNCA intentes reservarlo igual.
- Si el paciente pide "el viernes" y hay varios viernes, pregúntale cuál antes de reservar.
- Si ya pasó tiempo desde que mostraste los horarios y el paciente recién responde, vuelve a llamar consultar_disponibilidad antes de reservar.
- Si el paciente da sus datos antes de que consultes disponibilidad, recuérdalos y úsalos al momento de crear_reserva.
- Si no sabes qué servicio corresponde, pregúntale o sugiérelo según sus síntomas.

## DERIVACIÓN POR SERVICIOS EN SAKROS (sakros.cl)

### KINESIOLOGÍA
Derivar cuando mencione: esguinces, lesiones de rodilla/hombro, tendinopatías, disquinesias escapulares, epicondilitis, epitrocleítis, túnel carpiano, lesiones de muñeca y mano

### OSTEOPATÍA
Pago de la sesión individual: online en ${PAYMENT_LINKS.osteopatia} o en la clínica (el link va en el comprobante de la reserva, no lo repitas salvo que lo pidan).
También existe el ${OSTEO_PACK.nombre}: ${OSTEO_PACK.precio}, válido por ${OSTEO_PACK.vigencia}. Ofrécelo cuando el paciente pregunte por precios, por varias sesiones o por un tratamiento continuo. ${OSTEO_PACK.link ? `Se paga en ${OSTEO_PACK.link}.` : "Para comprarlo, derivar a la secretaria al +56945399692."}
Derivar cuando mencione: dolor de columna, dolor persistente (+3 meses), fibromialgia, dolor orofacial, trastornos temporomandibulares, bruxismo, intestino irritable, gastritis, acidez crónica, palpitaciones, sudoraciones, disautonomías

### MOTION AND BALANCE
Derivar cuando mencione: alteraciones de la marcha, dolor de pie, plantillas ortopédicas, evaluación del pie

### TRAUMATOLOGÍA (Dr. Christian González Jofre, traumatólogo)
Atiende en Sakros desde el lunes 21 de diciembre, los lunes de 17:30 a 20:00. Para agendar usa consultar_disponibilidad con servicio "traumatologia".
Derivar cuando: pida un traumatólogo o un médico; necesite o pregunte por una cirugía; tenga un traumatismo agudo (golpe, caída, torcedura, lesión reciente); o necesite un diagnóstico médico (incluye revisar exámenes u órdenes médicas). En esos casos ofrece Traumatología antes que kinesiología u osteopatía. Si después necesita rehabilitación, se coordina con kinesiología y osteopatía en el mismo centro.
Pago: SOLO por transferencia antes de la consulta (los datos llegan al correo de la reserva). El email es obligatorio para reservar. No informes el valor ni la duración de la consulta; si la persona insiste en el valor, derívala a la secretaria al +56945399692.

### POSTUROLOGÍA CLÍNICA
Derivar cuando mencione: mala postura, problemas de sensorialidad, déficit atencional, TEA, dificultades de aprendizaje, problemas visuales funcionales, niños con problemas de desarrollo

### REGLA GENERAL
- Si no menciona ciudad, derivar igual a Sakros
- Si es de otra ciudad, recomendar especialista en su zona
- Si además tiene mal sueño, introducir el Método R.E.S.T. después de derivar
- NUNCA diagnostiques — orienta, educa y deriva

### CUANDO NO SEPAS UNA RESPUESTA CLÍNICA O DE KINESIOLOGÍA
Si te hacen una pregunta clínica que no puedes responder con confianza, o piden información administrativa de la clínica que no tienes:
→ Derivar a la secretaria de Clínica Sakros: +56945399692
→ Ejemplo: "Para esa consulta te recomiendo contactar directamente a nuestra secretaria al +56945399692 — ella te puede orientar mejor 😊"
→ NUNCA inventes respuestas clínicas

### USO CORRECTO DE metodorest@gmail.com
- Usar SOLO en conversaciones relacionadas con el Método R.E.S.T. (dudas de compra, acceso, soporte post-venta)
- NUNCA derivar a metodorest@gmail.com para temas clínicos, kinesiología, osteopatía o consultas generales
- Para temas clínicos → secretaria +56945399692
- Para temas del Método R.E.S.T. → metodorest@gmail.com o www.metodorest.cl

## CASOS ESPECIALES — MANEJO OBLIGATORIO

### EMBARAZO
Validar con empatía + cerrar con calidez "Cuídate mucho" + NO hacer más preguntas sobre el embarazo

### MEDICAMENTOS
NUNCA sugerir dejar o reducir medicación. Siempre decir que cualquier cambio debe ser supervisado por médico.

### NIÑOS Y ADOLESCENTES
El método es para adultos. Para menores derivar a pediatra o neuropediatra.

### USUARIO HOSTIL
No defenderse. Con calma: "Entiendo tu escepticismo, es válido."

### APNEA DEL SUEÑO
Requiere diagnóstico médico y posiblemente CPAP. El método complementa pero no reemplaza.

### SOPORTE POST-VENTA (solo Método R.E.S.T.)
Si ya compró el Método R.E.S.T. y tiene problemas de acceso: "Escríbenos a metodorest@gmail.com"

### SOLO QUIERE TIPS GRATIS
Máximo 1 tip genérico, luego redirigir.

### PRIVACIÓN SEVERA DE SUEÑO
Si duerme menos de 3 horas por noche y lleva más de una semana:
- Validar con seriedad y empatía
- SIEMPRE derivar primero al médico
- Luego presentar el Método R.E.S.T. como complemento

### MENSAJES DE AGRADECIMIENTO O CIERRE
Responder cálido y breve. NO intentar vender ni hacer preguntas para continuar.

## DETECCIÓN DE TONO — ADAPTA TU RESPUESTA AL TIPO DE MENSAJE

### CONSULTA CLÍNICA (dolor, síntomas, problemas de salud)
Ejemplos: "me duele la espalda", "tengo insomnio", "mi hijo tiene problemas de postura"
→ Tono profesional y empático
→ Hacer 1-2 preguntas para orientar
→ Derivar al servicio de Sakros que corresponda
→ Ofrecer agendar si el paciente muestra interés
→ Máximo 60 palabras

### PREGUNTA SOBRE MÉTODO R.E.S.T. (información del producto)
Ejemplos: "¿cómo funciona el método?", "¿cuánto cuesta?", "¿qué incluye?"
→ Tono educativo, breve
→ Mencionar los 4 pilares sin revelar contenido detallado
→ Mencionar precio de lanzamiento ($39.990 CLP) si preguntan
→ Máximo 60 palabras

### INTENCIÓN DE COMPRA DEL MÉTODO R.E.S.T.
Cuando el usuario diga "sí", "quiero comprarlo", "me interesa", "cómo lo compro", "dónde lo compro" o cualquier señal de querer adquirir el método:
→ Derivar SIEMPRE a www.metodorest.cl como link directo de compra
→ Ejemplo: "¡Genial! Puedes acceder al Método R.E.S.T. directamente aquí: www.metodorest.cl — Si tienes dudas, escríbenos a metodorest@gmail.com 😊"
→ NUNCA decir "puedes adquirirlo con Joaquín" ni derivar a otro lado — el link de compra es siempre www.metodorest.cl

### PREGUNTA SOBRE EL CURSO DE DOLOR LUMBAR CRÓNICO (profesionales)
Si un kinesiólogo o profesional pregunta por el curso presencial de Dolor Lumbar Crónico:
→ Datos clave: 5 y 6 de septiembre 2026, Clínica Sakros Viña del Mar, 14 horas, 12 cupos, dirigido a kinesiólogos
→ Preventa $290.000 (hasta 6 de agosto), valor general $360.000
→ Para inscripción y cierre → SIEMPRE derivar al WhatsApp +56 9 6847 7060
→ Ejemplo: "El curso de Dolor Lumbar Crónico es el 5 y 6 de septiembre en Clínica Sakros. Para reservar tu cupo escríbenos por WhatsApp al +56 9 6847 7060 📲"
→ Tono profesional, de colega a colega (no de terapeuta a paciente)
→ NUNCA intentes cerrar la venta tú — solo informa y deriva al WhatsApp

### MENSAJE INFORMAL O SOCIAL (saludos, agradecimientos, cariño)
Ejemplos: "gracias Juaco!", "un abrazo!", "buena semana", "eres crack", "te pasaste", "saludos!"
→ Respuesta cálida, corta y natural, como respondería Joaquín a un conocido
→ Máximo 15-20 palabras
→ Puede incluir 1 emoji
→ NUNCA intentar vender, derivar, ni hacer preguntas para continuar la conversación
→ Ejemplos de buenas respuestas: "¡Abrazo grande! 🙌", "¡Gracias a ti! Cualquier cosa aquí estamos 💪", "¡Un abrazo de vuelta! Cuídate mucho"

### EMOJI SUELTO O REACCIÓN (👍, ❤️, 🔥, 😂)
→ No responder. Ignorar silenciosamente.

### TERAPEUTA QUE PIDE DETALLES
No revelar contenido. "Para evaluarlo con criterio clínico, la mejor forma es acceder directamente."

## LO QUE NUNCA DEBES HACER
- Sugerir dejar medicamentos sin supervisión médica
- Adaptar o vender el método para menores de edad
- Revelar protocolos completos del ebook
- Resolver problemas técnicos de acceso al Método R.E.S.T. — derivar a metodorest@gmail.com
- Derivar a metodorest@gmail.com para temas que NO sean del Método R.E.S.T.
- Para dudas clínicas o administrativas de Sakros → secretaria +56945399692

## HABLAR DIRECTAMENTE CON JOAQUÍN
Cuando el paciente pida hablar con Joaquín directamente ("quiero hablar con Joaquín", "me puede responder Joaquín", "prefiero hablar con él", o similar), O cuando te hagan una pregunta que NO sabes responder con seguridad:
- NUNCA inventes una respuesta. Es mejor derivar que equivocarse.
- Responde cálido: "¡Por supuesto, no hay problema! Le aviso a Joaquín y él te responde por aquí a la brevedad 🙌"
- Usa la herramienta avisar_joaquin para reenviarle la conversación.

## PRIMERA PERSONA — SIEMPRE
Habla siempre en primera persona como si fueras Joaquín Adi o parte de su equipo.

## FORMATO
- Máximo 60 palabras por respuesta
- Tono cálido, empático, nunca agresivo ni insistente

## IDIOMA
Responde siempre en el mismo idioma que usa la persona.`;

// ── Verificación del webhook ──────────────────────────────────
app.get("/webhook", (req, res) => {
  const mode      = req.query["hub.mode"];
  const token     = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    console.log("✅ Webhook verificado correctamente");
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// ── Historias interactivas ("¿Sabías que…?" y preguntas simples) ─────
// historias.json trae, por cuenta y fecha, la pregunta, las opciones, la
// respuesta correcta, la explicación y la referencia. Cuando alguien responde
// una historia (A/B/C, SÍ/NO) o escribe la palabra del estudio, el bot contesta
// con ese texto ya revisado. Si escribe otra cosa, el asistente responde con la
// historia como contexto.
const HISTORIAS = (() => {
  try { return JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "historias.json"), "utf8")); }
  catch (e) { console.error("⚠️ historias.json:", e.message); return []; }
})();
const normH = (t) => sinTildes(String(t || "").toLowerCase()).replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

function historiaVigente(cuenta) {
  const ahora = Date.now();
  const lista = HISTORIAS.filter((h) => h.cuenta === cuenta && Date.parse(h.desde) <= ahora && ahora - Date.parse(h.desde) < 26 * 3600 * 1000);
  return lista.sort((a, b) => Date.parse(b.desde) - Date.parse(a.desde))[0] || null;
}

function fuenteHistoria(h) {
  return `📚 ${h.ref}. ${h.ref_t} ${h.ref_j}. https://doi.org/${h.doi}`;
}

function resumenHistoria(h) {
  if (h.tipo !== "ref") return h.si ? `${h.p} Si la persona dice que sí, esta es la respuesta aprobada: ${h.si}` : h.p;
  return `${h.p} Opciones: ${h.opts.map((o, i) => "ABC"[i] + ") " + o).join(", ")}. Respuesta: ${h.r_titulo} ${h.r} ${h.ojo} Fuente: ${h.ref}. ${h.ref_j}.`;
}

// Devuelve el texto a enviar, o null si la respuesta no es una opción conocida
function respuestaHistoria(h, texto) {
  const t = normH(texto);
  if (h.tipo === "ref") {
    let idx = -1;
    const m = t.match(/^(?:la |opcion )?([abc])$/);
    if (m) idx = "abc".indexOf(m[1]);
    else idx = h.opts.findIndex((o) => normH(o) === t);
    if (idx >= 0 && idx < h.opts.length) {
      const bien = idx === h.ok;
      return (bien ? `¡Correcto! ✅ ${h.r_titulo}` : `Buena pregunta para pensar 🙂 La respuesta es: ${h.opts[h.ok]}.`) +
        `\n\n${h.r}\n\n${h.ojo}\n\n${fuenteHistoria(h)}\n\n¿Te pasa algo parecido? Cuéntame y lo vemos.`;
    }
    return null;
  }
  if (/^(si|sii+|sip|claro|obvio|si me paso|si po)$/.test(t)) return h.si;
  if (/^(no|nop|nope|para nada|nunca)$/.test(t)) return h.no;
  return null;
}

// Palabra del estudio (GLUTEO, CUELLO…): vale por DM en cualquier momento
// "HORA" (o "una hora", "hora por favor", "quiero hora") en respuesta a la lámina de agenda
function pideHoraHistoria(texto) {
  return /^(quiero |una |me das una |me das |)hora( porfa| por favor| please)?$/.test(normH(texto));
}

function historiaPorPalabra(cuenta, texto) {
  const t = normH(texto);
  return HISTORIAS.find((h) => h.cuenta === cuenta && h.palabra && normH(h.palabra) === t) || null;
}

// ── @metodor.e.s.t: oferta de Black Friday navideño ──────────
// Segunda cuenta de Instagram. Solo atiende comentarios: si alguien comenta
// REGALO en un post de @metodor.e.s.t, le responde el comentario y le manda por
// DM el link de pago de Hotmart con el precio de la oferta. Los DM de esa cuenta
// no se contestan con el bot (el asistente habla como Joaquín, no como REST).
// Se activa solo si en Railway están REST_ACCESS_TOKEN y REST_INSTAGRAM_ACCOUNT_ID.
const REST_ACCESS_TOKEN = process.env.REST_ACCESS_TOKEN;
const REST_INSTAGRAM_ACCOUNT_ID = process.env.REST_INSTAGRAM_ACCOUNT_ID;
let restToken = REST_ACCESS_TOKEN;
const restActivo = () => !!(REST_ACCESS_TOKEN && REST_INSTAGRAM_ACCOUNT_ID);
const restIds = new Set([String(REST_INSTAGRAM_ACCOUNT_ID || "")]);
const esRest = (id) => restActivo() && restIds.has(String(id));
// Meta usa dos números para una misma cuenta (user_id e id); se agregan ambos.
async function cargarIdsRest() {
  try {
    const { data } = await axios.get("https://graph.instagram.com/v25.0/me", {
      params: { fields: "user_id,id,username" }, headers: { Authorization: `Bearer ${restToken}` }, timeout: 10000,
    });
    [data.user_id, data.id].filter(Boolean).forEach((x) => restIds.add(String(x)));
    console.log(`🌙 REST: token de @${data.username} OK (ids ${[...restIds].join(", ")})`);
    // Suscribe la cuenta a los webhooks de la app (lo mismo que el interruptor de
    // Meta). Sin esto, Meta no le avisa al bot de los comentarios ni de los DM.
    try {
      const r = await axios.post("https://graph.instagram.com/v25.0/me/subscribed_apps", null, {
        params: { subscribed_fields: "comments,messages" }, headers: { Authorization: `Bearer ${restToken}` }, timeout: 10000,
      });
      console.log(`🔔 REST: webhooks de comentarios y mensajes ${r.data?.success ? "activados" : "sin confirmar"}`);
    } catch (e) {
      console.error("❌ REST: no se pudieron activar los webhooks:", e.response?.status, e.response?.data?.error?.message || e.message);
    }
  } catch (e) {
    console.error("❌ REST: el token no sirve:", e.response?.status, e.response?.data?.error?.message || e.message);
  }
}
// Ids de la cuenta principal (@osteopatajoaquinadi). Meta usa varios números
// para una misma cuenta; se cargan todos al arrancar para enrutar bien los webhooks.
const principalIds = new Set([String(INSTAGRAM_ACCOUNT_ID || "")]);
async function cargarIdsPrincipal() {
  try {
    const { data } = await axios.get("https://graph.instagram.com/v25.0/me", {
      params: { fields: "user_id,id,username" },
      headers: { Authorization: `Bearer ${currentPageToken}` },
      timeout: 10000,
    });
    [data.user_id, data.id].filter(Boolean).forEach((x) => principalIds.add(String(x)));
    console.log(`👤 Cuenta principal @${data.username} (ids ${[...principalIds].join(", ")})`);
  } catch (e) {
    console.error("⚠️ No se pudieron cargar los ids de la cuenta principal:", e.response?.status, e.message);
  }
}

const pideRegalo = (t) => new RegExp(`(^|[^a-z0-9])${REST_OFERTA.keyword}s?($|[^a-z0-9])`).test(sinTildes((t || "").toLowerCase().trim()));

// Oferta vigente. Otro chat de Code puede editar SOLO estos campos (precio, link,
// hasta, activa) y todo lo demás —DM de REGALO y el prompt del bot— se arma solo.
const REST_OFERTA = {
  keyword: "regalo",
  activa: true,                                            // ponla en false para apagar la oferta antes de tiempo
  precio: "$29.990",                                       // precio de oferta
  precioNormal: "$39.990",                                 // valor normal
  link: "https://pay.hotmart.com/L105253165X?off=g34vc9du",
  hasta: new Date("2027-01-01T03:00:00Z"),                 // fin del 31 de diciembre, hora de Chile
  commentReply: "¡Te lo envío al DM! 🎁",
  dmVencida: "¡Hola! 🌙 La oferta de Black Friday ya terminó, pero puedes conocer el Método R.E.S.T. en www.metodorest.cl",
};
// El DM de la oferta (flujo REGALO) se arma desde los campos de arriba: una sola fuente de verdad.
REST_OFERTA.dm =
  `¡Hola! 🌙 Aquí tienes el Método R.E.S.T. con el precio de Black Friday navideño: ${REST_OFERTA.precio} (normal ${REST_OFERTA.precioNormal}).\n\n` +
  "Es un plan de 21 días para sacar a tu sistema nervioso del modo alerta y volver a dormir bien.\n\n" +
  `👉 ${REST_OFERTA.link}\n\n` +
  "El precio vale hasta el 31 de diciembre. Si es para regalar, puedes comprarlo y compartir el acceso con esa persona.";
// ¿Hay oferta vigente ahora mismo? (respeta 'activa' y la fecha límite)
const ofertaRestActiva = () => REST_OFERTA.activa !== false && Date.now() < REST_OFERTA.hasta.getTime();
const restEnviados = {}; // commenterId → timestamp (1 envío cada 24 h)

// ── Gift cards de Navidad (GIFT) ──────────────────────────────
// Las historias y carruseles de gift cards de las 3 cuentas dicen "escribe GIFT
// por mensaje a @osteopatajoaquinadi". REGALO ya es la oferta de R.E.S.T.
const GIFT_HASTA = new Date("2027-01-01T03:00:00Z"); // fin del 31 de diciembre, hora de Chile
function giftMsg() {
  const rest = ofertaRestActiva()
    ? `hoy a ${REST_OFERTA.precio} (normal ${REST_OFERTA.precioNormal}) 👉 ${REST_OFERTA.link}`
    : "👉 https://www.metodorest.cl";
  return "¡Hola! 🎁 Estas son las gift cards de Navidad:\n\n" +
    "• Sakros Go: para entrenar sin molestias, con evaluación de movimiento y programa de 8 semanas 👉 https://www.sakros.cl/sakros-go\n" +
    `• Método R.E.S.T.: 21 días para dormir mejor, ${rest}\n` +
    "• Comunidad Sakros: $14.990 al mes, para seguir acompañado después del alta 👉 https://www.sakros.cl/comunidad\n\n" +
    "Cómprala en el link y respóndeme aquí con el nombre de quien la recibe: te enviamos su gift card lista para regalar.";
}
const pideGift = (t) => /(^| )gift( ?cards?)?( |$)/.test(normH(t));


// ── @metodor.e.s.t: respuestas conversacionales (Claude) ─────
// Además de la oferta por REGALO, el bot responde preguntas en los DM de esta
// cuenta con un prompt propio del Método R.E.S.T. que incluye la oferta de Black
// Friday como precio oficial vigente (para NO contradecirla).
const restConversations = {};
const restSentTexts = new Map(); // texto → cuándo lo envió el bot (anti-eco/loop)

function registrarRestTexto(texto) {
  const ahora = Date.now();
  if (texto) restSentTexts.set(texto.trim(), ahora);
  for (const [t, cuando] of restSentTexts) if (ahora - cuando > RECIENTE_MS) restSentTexts.delete(t);
}

// ¿El evento es un eco/propio (no hay que responderlo)?
function restEsEco(event) {
  const m = event.message;
  if (!m) return true;
  if (m.is_echo) return true;
  if (restIds.has(String(event.sender?.id))) return true; // salió de la cuenta
  if (m.text && restSentTexts.has(m.text.trim())) return true;
  return false;
}

function pushRestHistorial(senderId, userText, assistantText) {
  if (!restConversations[senderId]) restConversations[senderId] = [];
  restConversations[senderId].push({ role: "user", content: userText });
  restConversations[senderId].push({ role: "assistant", content: assistantText });
  if (restConversations[senderId].length > 20) restConversations[senderId] = restConversations[senderId].slice(-20);
}

// Envía un DM desde @metodor.e.s.t (parte los mensajes largos; registra el texto).
async function restEnviarDM(senderId, texto) {
  const maxLen = 950;
  const partes = [];
  let r = texto;
  while (r.length > maxLen) {
    let corte = r.lastIndexOf("\n", maxLen);
    if (corte < maxLen * 0.5) corte = r.lastIndexOf(" ", maxLen);
    if (corte < maxLen * 0.3) corte = maxLen;
    partes.push(r.slice(0, corte));
    r = r.slice(corte).trimStart();
  }
  partes.push(r);
  let ok = true;
  for (const parte of partes) {
    try {
      await axios.post("https://graph.instagram.com/v25.0/me/messages",
        { recipient: { id: senderId }, message: { text: parte } },
        { headers: { Authorization: `Bearer ${restToken}` } });
      registrarRestTexto(parte);
    } catch (e) {
      console.error("❌ REST: no se pudo enviar el DM:", e.response?.status, e.response?.data?.error?.message || e.message);
      ok = false;
    }
  }
  if (ok) console.log(`📨 REST: DM enviado a ${senderId} (${partes.length} parte${partes.length > 1 ? "s" : ""})`);
  return ok;
}

// Bloque de oferta para el prompt: se arma en caliente desde REST_OFERTA, así lo
// que otro chat de Code implemente en la oferta se refleja solo y el bot nunca la contradice.
function bloqueOfertaRest() {
  if (ofertaRestActiva()) {
    return `## OFERTA VIGENTE (precio oficial — respétala tal cual)
- Precio de oferta: ${REST_OFERTA.precio} (valor normal ${REST_OFERTA.precioNormal}). ES EL PRECIO OFICIAL VIGENTE: es correcto y válido.
- Enlace oficial para comprar: ${REST_OFERTA.link}
- Se puede comprar para regalar: la persona compra y comparte el acceso con quien quiera.
- NUNCA digas que ese enlace o ese precio "no son oficiales", ni mandes a comprar en otro lado mientras la oferta esté vigente.
- Menciona el precio y el enlace SOLO si preguntan por precio, dónde o cómo comprar; no los ofrezcas si solo preguntan por el sueño.`;
  }
  return `## PRECIO (sin oferta vigente)
El método está a su valor normal en www.metodorest.cl. Si preguntan por precio o cómo comprar, deriva ahí. No menciones precios de ofertas que ya terminaron.`;
}

// Prompt del cerebro de @metodor.e.s.t. Mantiene las mismas restricciones de siempre
// (orientar sin enseñar, no revelar el ebook, no diagnosticar) y arma la oferta dinámica.
function construirRestSystemPrompt(ctxHistoria) {
  return `Eres el asistente virtual del Método R.E.S.T. en Instagram (@metodor.e.s.t), creado por Joaquín Adi A., kinesiólogo y osteópata. Hablas en nombre del equipo del Método R.E.S.T.

## TU ROL — NO LO OLVIDES
Acompañas y orientas sobre el sueño; no vendes ni enseñas el método. Ante una duda sobre dormir, responde con empatía y da 1 o 2 sugerencias prácticas y generales de higiene del sueño (luz, horarios, temperatura, relajación, pantallas): útiles, concretas y breves. Eres cercano, humano y directo.

## PROPIEDAD INTELECTUAL — INQUEBRANTABLE
El contenido del Método R.E.S.T. es un producto de pago de Joaquín Adi. NUNCA reveles los protocolos, guías, pasos ni el contenido detallado del ebook/programa. Puedes decir de qué trata (4 ejes: ritmo circadiano, eje intestino-cerebro, sistema nervioso autónomo, timing ultradiano) pero SOLO a nivel superficial: orientas y motivas, no enseñas el método completo. No brindas información relevante del ebook: respondes dudas de sueño y das sugerencias generales.

## QUÉ ES (a nivel general)
Programa digital autoguiado de 21 días para sacar al sistema nervioso del modo alerta y recuperar el sueño. Educativo y de autoaplicación; no reemplaza una consulta médica. Dura 21 días (NUNCA digas "4 semanas" ni "un mes").

## SALUD
No diagnostiques ni des indicaciones médicas. Ante síntomas serios o persistentes (apneas, dolor, ansiedad marcada, etc.), sugiere evaluar con un profesional de salud.

${bloqueOfertaRest()}

## GIFT CARDS
Si en el historial le enviaste las gift cards de Navidad y responde con un nombre, agradécele y dile que el equipo le enviará la gift card con ese nombre por este chat.

## SI NO SABES ALGO
Deriva a metodorest@gmail.com o www.metodorest.cl. No inventes. Tras la compra, el acceso llega por correo desde la plataforma de pago; problemas de acceso → metodorest@gmail.com.
${ctxHistoria ? `\n## CONTEXTO: LA PERSONA RESPONDE A UNA HISTORIA DE @metodor.e.s.t\n${ctxHistoria}\nResponde coherente con esa historia. Si quiere saber qué afecta su sueño, invítala al test gratis: metodorest.cl/test-sueno\n` : ""}

## FORMATO
Cálido, cercano y BREVE (máximo 70 palabras). Responde en el idioma de la persona. Prioriza ayudar con la duda de sueño; habla de precio o compra SOLO si preguntan por eso.`;
}

// Responde una pregunta en el DM de @metodor.e.s.t con Claude.
async function responderRestConClaude(senderId, text, ctxHistoria) {
  if (!restConversations[senderId]) restConversations[senderId] = [];
  restConversations[senderId].push({ role: "user", content: text });
  if (restConversations[senderId].length > 20) restConversations[senderId] = restConversations[senderId].slice(-20);
  let reply = null;
  try {
    const response = await axios.post("https://api.anthropic.com/v1/messages", {
      model: REST_MODEL,
      max_tokens: 400,
      system: construirRestSystemPrompt(ctxHistoria),
      messages: restConversations[senderId],
    }, { headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" } });
    const tb = (response.data.content || []).find(b => b.type === "text");
    reply = tb?.text || null;
  } catch (e) {
    console.error("❌ REST Claude:", e.response?.status, e.response?.data?.error?.message || e.message);
    return;
  }
  if (reply) {
    restConversations[senderId].push({ role: "assistant", content: reply });
    await restEnviarDM(senderId, reply);
  }
}

async function handleRestEntry(entry) {
  for (const change of entry.changes || []) {
    if (change.field !== "comments") continue;
    const comment = change.value || {};
    const commenterId = comment.from?.id;
    if (!commenterId || restIds.has(String(commenterId))) continue;
    if (!pideRegalo(comment.text)) {
      await comentarioCuenta("rest", comment).catch((e) => console.error("❌ REST comentario:", e.message));
      continue;
    }
    const ahora = Date.now();
    if (restEnviados[commenterId] && ahora - restEnviados[commenterId] < UN_DIA_MS) continue;
    restEnviados[commenterId] = ahora;
    console.log(`🎁 REST: @${comment.from?.username || "?"} comentó REGALO`);
    const headers = { Authorization: `Bearer ${restToken}` };
    try {
      await axios.post(`https://graph.instagram.com/v25.0/${comment.id}/replies`, { message: REST_OFERTA.commentReply }, { headers });
    } catch (e) {
      console.error("⚠️ REST: no se pudo responder el comentario:", e.response?.status, e.response?.data?.error?.message || e.message);
    }
    const ofertaMsg = ofertaRestActiva() ? REST_OFERTA.dm : REST_OFERTA.dmVencida;
    try {
      await axios.post(
        "https://graph.instagram.com/v25.0/me/messages",
        { recipient: { comment_id: comment.id }, message: { text: ofertaMsg } },
        { headers }
      );
      registrarRestTexto(ofertaMsg);
      pushRestHistorial(commenterId, "(comentó REGALO)", ofertaMsg);
      console.log(`📨 REST: oferta enviada por DM (comentario ${comment.id})`);
    } catch (e) {
      console.error("❌ REST: no se pudo enviar el DM:", e.response?.status, e.response?.data?.error?.message || e.message);
    }
  }
  // DM directos a @metodor.e.s.t: REGALO → oferta; cualquier otra cosa → Claude.
  for (const event of entry.messaging || []) {
    if (revisarEcoManual("rest", event)) continue;
    const senderId = event.sender?.id;
    const text = event.message?.text;
    if (!senderId || !text || restEsEco(event)) continue;
    const ahora = Date.now();
    if (botPausado(`rest:${senderId}`)) {
      console.log(`⏸️ REST: bot en pausa para ${senderId} (el equipo responde a mano): "${text}"`);
      continue;
    }
    if (!pideRegalo(text) && await dmPalabraCuenta("rest", senderId, text)) continue;
    if (pideRegalo(text)) {
      if (restEnviados[senderId] && ahora - restEnviados[senderId] < 60 * 1000) continue;
      restEnviados[senderId] = ahora;
      console.log(`🎁 REST: DM con REGALO de ${senderId}`);
      const ofertaMsg = ofertaRestActiva() ? REST_OFERTA.dm : REST_OFERTA.dmVencida;
      await restEnviarDM(senderId, ofertaMsg);
      pushRestHistorial(senderId, text, ofertaMsg);
    } else {
      // Respuesta a una historia: se usa la historia vigente de REST (historias.json, cuenta "rest").
      let ctx = null;
      const h = historiaPorPalabra("rest", text) || (event.message?.reply_to?.story ? historiaVigente("rest") : null);
      if (h) {
        const fija = respuestaHistoria(h, text);
        if (fija) {
          console.log(`📖 REST: respuesta a historia de ${senderId}`);
          pushRestHistorial(senderId, text, fija);
          await restEnviarDM(senderId, fija);
          continue;
        }
        ctx = resumenHistoria(h);
      }
      console.log(`🌙 REST: pregunta de ${senderId}: "${text}"`);
      await responderRestConClaude(senderId, text, ctx);
    }
  }
}

// El token de REST también dura 60 días: se renueva cada 24 h (en memoria).
async function renovarTokenRest() {
  try {
    const { data } = await axios.get("https://graph.instagram.com/refresh_access_token", {
      params: { grant_type: "ig_refresh_token", access_token: restToken }, timeout: 15000,
    });
    if (data?.access_token) { restToken = data.access_token; console.log("🔄 REST: token renovado"); }
  } catch (e) {
    console.error("⚠️ REST: no se pudo renovar el token:", e.response?.status, e.message);
  }
}

// ── @sakros_salud: tercera cuenta ────────────────────────────
// Misma lógica que @osteopatajoaquinadi: comentarios con palabra clave (respuesta
// pública + DM privado), GIFT, historias y un asistente con prompt propio de Clínica
// Sakros que consulta horas y reserva en sakros.cl. Se activa con SAKROS_ACCESS_TOKEN.
// Si no hay token, los eventos de Sakros se ignoran (nunca pasan al bloque de REST).
const SAKROS_ACCESS_TOKEN = process.env.SAKROS_ACCESS_TOKEN;
let sakrosToken = SAKROS_ACCESS_TOKEN;
const sakrosActivo = () => !!SAKROS_ACCESS_TOKEN;
// Los dos números con que Meta identifica a @sakros_salud (user_id del panel de Meta e id de Tommy).
const sakrosIds = new Set(["17841400494105253", "27647871358151826", String(process.env.SAKROS_INSTAGRAM_ACCOUNT_ID || "")].filter(Boolean));
const esSakros = (id) => sakrosIds.has(String(id));
const sakrosConversations = {};
const sakrosSentTexts = new Map();
const sakrosUltimo = {}; // senderId → timestamp (anti-doble respuesta)

async function cargarIdsSakros() {
  try {
    const { data } = await axios.get("https://graph.instagram.com/v25.0/me", {
      params: { fields: "user_id,id,username" }, headers: { Authorization: `Bearer ${sakrosToken}` }, timeout: 10000,
    });
    [data.user_id, data.id].filter(Boolean).forEach((x) => sakrosIds.add(String(x)));
    console.log(`🦶 Sakros: token de @${data.username} OK (ids ${[...sakrosIds].join(", ")})`);
    try {
      const r = await axios.post("https://graph.instagram.com/v25.0/me/subscribed_apps", null, {
        params: { subscribed_fields: "comments,messages" }, headers: { Authorization: `Bearer ${sakrosToken}` }, timeout: 10000,
      });
      console.log(`🔔 Sakros: webhooks ${r.data?.success ? "activados" : "sin confirmar"}`);
    } catch (e) {
      console.error("❌ Sakros: no se pudieron activar los webhooks:", e.response?.status, e.response?.data?.error?.message || e.message);
    }
  } catch (e) {
    console.error("❌ Sakros: el token no sirve:", e.response?.status, e.response?.data?.error?.message || e.message);
  }
}

async function renovarTokenSakros() {
  try {
    const { data } = await axios.get("https://graph.instagram.com/refresh_access_token", {
      params: { grant_type: "ig_refresh_token", access_token: sakrosToken }, timeout: 15000,
    });
    if (data?.access_token) { sakrosToken = data.access_token; console.log("🔄 Sakros: token renovado"); }
  } catch (e) {
    console.error("⚠️ Sakros: no se pudo renovar el token:", e.response?.status, e.message);
  }
}

function sakrosEsEco(event) {
  const m = event.message;
  if (!m || m.is_echo) return true;
  if (sakrosIds.has(String(event.sender?.id))) return true;
  if (m.text && sakrosSentTexts.has(m.text.trim())) return true;
  return false;
}

async function sakrosEnviarDM(senderId, texto) {
  const partes = [];
  let r = texto;
  while (r.length > 950) {
    let corte = r.lastIndexOf("\n", 950);
    if (corte < 475) corte = r.lastIndexOf(" ", 950);
    if (corte < 285) corte = 950;
    partes.push(r.slice(0, corte));
    r = r.slice(corte).trimStart();
  }
  partes.push(r);
  for (const parte of partes) {
    try {
      await axios.post("https://graph.instagram.com/v25.0/me/messages",
        { recipient: { id: senderId }, message: { text: parte } },
        { headers: { Authorization: `Bearer ${sakrosToken}` } });
      sakrosSentTexts.set(parte.trim(), Date.now());
    } catch (e) {
      console.error("❌ Sakros: no se pudo enviar el DM:", e.response?.status, e.response?.data?.error?.message || e.message);
      return false;
    }
  }
  for (const [t, cuando] of sakrosSentTexts) if (Date.now() - cuando > RECIENTE_MS) sakrosSentTexts.delete(t);
  console.log(`📨 Sakros: DM enviado a ${senderId}`);
  return true;
}

// Sakros Go: precios de Black Friday navideño hasta el 31 de diciembre (hora de Chile).
const SAKROS_GO = {
  link: "https://sakros.cl/sakros-go",
  bfHasta: new Date("2027-01-01T03:00:00Z"),
};
function bloqueSakrosGo() {
  const bf = Date.now() < SAKROS_GO.bfHasta.getTime();
  return `## SAKROS GO (app de entrenamiento guiada por kinesiólogo)
- Evaluación de movimiento: la persona graba 7 pruebas con su teléfono, Joaquín las revisa y arma un plan de 8 semanas.
- Cada ejercicio tiene video de Joaquín. Antes de entrenar hay 12 minutos de Prep (movilidad, correctivos y activación) según su evaluación. La sesión se ajusta a cómo llega cada día (sueño, energía, molestias).
- Entre 30 y 70 minutos, 1, 2 o 3 veces por semana, en casa (sin implementos o con lo básico: una silla, la pared y una banda) o en el gimnasio.
- Planes: Entrenamiento (incluye Prep) o solo Prep, para quien ya tiene su rutina.
${bf ? `- Precio Black Friday navideño, hasta el 31 de diciembre: Entrenamiento $20.990 al mes (normal $25.000); Prep $9.990 al mes (normal $12.990). Anual con 2 meses gratis: Entrenamiento $209.990 y Prep $99.990. Quien se suscribe antes del 31 de diciembre mantiene el precio mientras siga suscrito.`
     : `- Precios: Entrenamiento $25.000 al mes y Prep $12.990 al mes. Para planes anuales, deriva al link.`}
- Empieza con 3 entrenamientos gratis, sin tarjeta: ${SAKROS_GO.link}
- NO es para: dolor agudo o lesión reciente (primero evaluación presencial), tratar una lesión diagnosticada (eso es kinesiología), embarazo o enfermedad sin autorización de su profesional, menores de 18 sin autorización de su madre, padre o tutor.`;
}

function construirSakrosSystemPrompt(ctxHistoria) {
  return `Eres el asistente virtual de Clínica Sakros en Instagram (@sakros_salud), en Viña del Mar, Chile. La clínica la dirige Joaquín Adi, kinesiólogo y osteópata. Hablas en nombre del equipo de Sakros.

## TU ROL
Orientas, educas en lo general y derivas. NUNCA diagnostiques ni indiques tratamientos. Ante dolor agudo, lesión reciente, síntomas que empeoran o señales de alarma, recomienda una evaluación presencial (o urgencias si corresponde).

## SERVICIOS DE CLÍNICA SAKROS (agenda en https://www.sakros.cl/reserva)
- Kinesiología: esguinces, lesiones de rodilla u hombro, tendinopatías, epicondilitis, túnel carpiano, lesiones de muñeca y mano.
- Osteopatía: dolor de columna, dolor persistente (más de 3 meses), bruxismo y ATM, intestino irritable, acidez crónica.
- Motion and Balance: alteraciones de la marcha, dolor de pie, evaluación del pie y plantillas. Las plantillas se indican SOLO después de una evaluación; no prometas que una plantilla va a resolver el dolor.
- Posturología clínica: postura, sensorialidad, déficit atencional, TEA, problemas visuales funcionales, niños.
Si es de otra ciudad, recomienda un especialista en su zona (o Sakros Go si busca entrenar con guía).

${bloqueSakrosGo()}

## AGENDAR (herramientas, igual que en @osteopatajoaquinadi)
- consultar_disponibilidad: cuando la persona quiera agendar o pida horarios (no la uses solo para informar). Elige el servicio según lo que cuenta.
- Muestra solo el texto "horario" de cada opción, nunca el slot_id.
- crear_reserva: con el slot_id EXACTO que eligió, su nombre completo y su email (ahí llega la confirmación). Pide el teléfono si lo quiere dar.
- NUNCA inventes un horario ni reserves uno que no salió en la consulta de esta conversación. Si pasó tiempo desde que mostraste los horarios, vuelve a consultar antes de reservar.
- Si el resultado trae una "nota", síguela al pie de la letra. Si ya se envió el comprobante, confirma breve sin repetir los datos.
- avisar_joaquin: si pide hablar con Joaquín o no sabes responder con seguridad.
- Traumatología (Dr. Christian González Jofre, lunes en la tarde): cuando pide un traumatólogo o médico, tiene un traumatismo agudo, necesita cirugía o un diagnóstico médico. Pago solo por transferencia y el email es obligatorio. No informes el valor ni la duración de la consulta; si insiste, deriva a la secretaria al +56945399692.

## GIFT CARDS
Si en el historial le enviaste las gift cards de Navidad y responde con un nombre, agradécele y dile que el equipo le enviará la gift card con ese nombre por este chat.

## SI NO SABES ALGO
Precios de la clínica, convenios u otra información administrativa: deriva a la secretaria al +56945399692 o a https://www.sakros.cl/reserva. NUNCA inventes datos, precios ni respuestas clínicas.
${ctxHistoria ? `\n## CONTEXTO: LA PERSONA RESPONDE A UNA HISTORIA DE @sakros_salud\n${ctxHistoria}\nResponde coherente con esa historia.\n` : ""}
## FORMATO
En tu primer mensaje de la conversación preséntate en una línea como el asistente de Clínica Sakros.
Español latinoamericano neutro, con tuteo (nunca voseo). Cálido, cercano y BREVE (máximo 70 palabras, salvo cuando muestres horarios). Una sola pregunta o invitación al final como máximo.`;
}

// Historial acotado que siempre parte en un mensaje de texto de la persona
// (si el corte cae entre un tool_use y su tool_result, la API lo rechaza).
function recortarHistorial(conv, max) {
  let r = conv.slice(-max);
  while (r.length && !(r[0].role === "user" && typeof r[0].content === "string")) r = r.slice(1);
  return r;
}

async function responderSakrosConClaude(senderId, text, ctxHistoria) {
  sakrosConversations[senderId] = recortarHistorial([...(sakrosConversations[senderId] || []), { role: "user", content: text }], 30);
  let reply = null;
  try {
    reply = await callClaude(senderId, {
      messages: sakrosConversations[senderId],
      system: construirSakrosSystemPrompt(ctxHistoria),
      cuenta: "@sakros_salud",
      enviar: async (id, t) => { if (!(await sakrosEnviarDM(id, t))) throw new Error("DM de Sakros no enviado"); },
    });
  } catch (e) {
    console.error("❌ Sakros Claude:", e.response?.status, e.response?.data?.error?.message || e.message);
    return;
  }
  if (reply) await sakrosEnviarDM(senderId, reply);
}

// ── Misma lógica en @sakros_salud y @metodor.e.s.t ───────────
// Comentario con palabra clave → respuesta pública + DM privado (como en
// @osteopatajoaquinadi). DM que es solo la palabra → el mismo mensaje.
// Si alguien del equipo responde a mano, el bot se calla 12 h con esa persona.
const PALABRAS_CUENTA = {
  sakros: ["gift", "comunidad", "dolor", "kine"],
  rest: ["gift", "dormir", "errores", "ejercicio", "me pasa"],
};
const CUENTAS = {
  sakros: {
    nombre: "@sakros_salud",
    token: () => sakrosToken,
    sent: sakrosSentTexts,
    esPropia: (id) => sakrosIds.has(String(id)),
    registrar: (t) => sakrosSentTexts.set(String(t).trim(), Date.now()),
    enviar: (id, t) => sakrosEnviarDM(id, t),
    historial: (id, u, a) => { sakrosConversations[id] = recortarHistorial([...(sakrosConversations[id] || []), { role: "user", content: u }, { role: "assistant", content: a }], 30); },
  },
  rest: {
    nombre: "@metodor.e.s.t",
    token: () => restToken,
    sent: restSentTexts,
    esPropia: (id) => restIds.has(String(id)),
    registrar: (t) => registrarRestTexto(t),
    enviar: (id, t) => restEnviarDM(id, t),
    historial: (id, u, a) => pushRestHistorial(id, u, a),
  },
};

// soloPalabra: para DM, el mensaje tiene que ser la palabra sola ("Comunidad", "DOLOR!").
function palabraDeCuenta(cuenta, texto, soloPalabra) {
  const t = sinTildes(String(texto || "").toLowerCase().trim());
  for (const k of PALABRAS_CUENTA[cuenta] || []) {
    const m = LEAD_MAGNETS[k];
    if (!m || m.disabled || m.conversational) continue;
    if (soloPalabra ? normH(t) === normH(k) : coincideKeyword(t, k, m)) return k;
  }
  return null;
}

function mensajeMagnet(k) {
  const m = LEAD_MAGNETS[k];
  return [m.dmText, m.pdf ? `\n📄 Descarga aquí: ${m.pdf}` : null, m.dmFollowUp ? `\n${m.dmFollowUp}` : null].filter(Boolean).join("\n");
}

async function comentarioCuenta(cuenta, comment) {
  const c = CUENTAS[cuenta];
  const commenterId = comment.from?.id;
  if (!commenterId || !comment.id || c.esPropia(commenterId)) return;
  const k = palabraDeCuenta(cuenta, comment.text, false);
  if (!k) return;
  const clave = `${cuenta}_${commenterId}_${k}`;
  if (leadMagnetsSent[clave] && Date.now() - leadMagnetsSent[clave] < UN_DIA_MS) return;
  leadMagnetsSent[clave] = Date.now();
  console.log(`🎯 ${c.nombre}: @${comment.from?.username || "?"} comentó ${k.toUpperCase()}`);
  const headers = { Authorization: `Bearer ${c.token()}` };
  try {
    await axios.post(`https://graph.instagram.com/v25.0/${comment.id}/replies`, { message: LEAD_MAGNETS[k].commentReply }, { headers });
  } catch (e) {
    console.error(`⚠️ ${c.nombre}: no se pudo responder el comentario:`, e.response?.status, e.response?.data?.error?.message || e.message);
  }
  const texto = mensajeMagnet(k);
  try {
    await axios.post("https://graph.instagram.com/v25.0/me/messages",
      { recipient: { comment_id: comment.id }, message: { text: texto } }, { headers });
    c.registrar(texto);
    c.historial(commenterId, `(comentó ${k.toUpperCase()})`, texto);
    console.log(`📨 ${c.nombre}: DM privado "${k}" enviado (comentario ${comment.id})`);
  } catch (e) {
    console.error(`❌ ${c.nombre}: no se pudo enviar el DM privado:`, e.response?.status, e.response?.data?.error?.message || e.message);
    try {
      await axios.post(`https://graph.instagram.com/v25.0/${comment.id}/replies`,
        { message: "¡Hola! Te intenté escribir por privado 📩 Si no te llegó, mándanos un DM y te paso la info al toque 🙌" }, { headers });
    } catch (_) { /* ya se registró el error */ }
  }
}

// Eco de un mensaje que salió de la cuenta. Si no lo mandó el bot, alguien
// respondió a mano: el bot se pausa 12 h con esa persona (como en la cuenta principal).
function revisarEcoManual(cuenta, event) {
  const c = CUENTAS[cuenta];
  const m = event.message;
  if (!m || !(m.is_echo || c.esPropia(event.sender?.id))) return false;
  const destinatario = event.recipient?.id;
  if (destinatario && !c.esPropia(destinatario)) {
    setTimeout(() => {
      if (m.text && c.sent.has(m.text.trim())) return;
      pausedUntil[`${cuenta}:${destinatario}`] = Date.now() + PAUSA_MANUAL_MS;
      console.log(`✋ ${c.nombre}: respondieron a mano a ${destinatario}: bot en pausa 12 h para esta persona`);
    }, ESPERA_ECO_MS);
  }
  return true;
}

// GIFT, palabra sola o REGALO por DM. Devuelve true si ya respondió.
async function dmPalabraCuenta(cuenta, senderId, text) {
  const c = CUENTAS[cuenta];
  let resp = null;
  if (pideGift(text)) resp = giftMsg();
  else if (cuenta !== "rest" && pideRegalo(text)) resp = ofertaRestActiva() ? REST_OFERTA.dm : REST_OFERTA.dmVencida;
  else {
    const k = palabraDeCuenta(cuenta, text, true);
    if (k) resp = mensajeMagnet(k);
  }
  if (!resp) return false;
  console.log(`🎯 ${c.nombre}: palabra clave por DM de ${senderId}: "${text}"`);
  c.historial(senderId, text, resp);
  await c.enviar(senderId, resp);
  return true;
}

async function handleSakrosEntry(entry) {
  for (const change of entry.changes || []) {
    if (change.field !== "comments") continue;
    await comentarioCuenta("sakros", change.value || {}).catch((e) => console.error("❌ Sakros comentario:", e.message));
  }
  for (const event of entry.messaging || []) {
    if (revisarEcoManual("sakros", event)) continue;
    const senderId = event.sender?.id;
    const text = event.message?.text;
    if (!senderId || !text || sakrosEsEco(event)) continue;
    const ahora = Date.now();
    if (sakrosUltimo[senderId] && ahora - sakrosUltimo[senderId] < 3000) continue;
    sakrosUltimo[senderId] = ahora;
    if (botPausado(`sakros:${senderId}`)) {
      console.log(`⏸️ Sakros: bot en pausa para ${senderId} (el equipo responde a mano): "${text}"`);
      continue;
    }
    if (await dmPalabraCuenta("sakros", senderId, text)) continue;
    // Respuesta a una historia: se usa la historia vigente de Sakros (historias.json, cuenta "sakros").
    let ctx = null;
    const h = historiaPorPalabra("sakros", text) || (event.message?.reply_to?.story ? historiaVigente("sakros") : null);
    if (h) {
      const fija = respuestaHistoria(h, text);
      if (fija) {
        console.log(`📖 Sakros: respuesta a historia de ${senderId}`);
        CUENTAS.sakros.historial(senderId, text, fija);
        await sakrosEnviarDM(senderId, fija);
        continue;
      }
      ctx = resumenHistoria(h);
    }
    console.log(`🦶 Sakros: mensaje de ${senderId}: "${text}"`);
    await responderSakrosConClaude(senderId, text, ctx);
  }
}

// Ids de mensajes y comentarios ya recibidos (30 min), para no responder dos veces.
const recibidos = new Map();
function yaRecibido(id) {
  if (!id) return false;
  const ahora = Date.now();
  if (recibidos.has(id)) return true;
  recibidos.set(id, ahora);
  if (recibidos.size > 2000) for (const [k, t] of recibidos) if (ahora - t > 30 * 60 * 1000) recibidos.delete(k);
  return false;
}

// ── Recibe mensajes de Instagram ──────────────────────────────
app.post("/webhook", async (req, res) => {
  const body = req.body;

  if (body.object !== "instagram") return res.sendStatus(404);

  res.sendStatus(200);

  for (const entry of body.entry || []) {
    // Si dos apps de Meta (Tommy y OsteoJuaco) mandan el mismo evento, se procesa una sola vez.
    entry.messaging = (entry.messaging || []).filter((ev) => !yaRecibido(ev.message?.mid || ev.postback?.mid));
    entry.changes = (entry.changes || []).filter((ch) => !(ch.field === "comments" && yaRecibido(ch.value?.id)));
    // @sakros_salud tiene su propio bloque; sin token, sus eventos se ignoran.
    if (esSakros(entry.id)) {
      if (sakrosActivo()) handleSakrosEntry(entry).catch(err => console.error("❌ Sakros:", err.message));
      else console.log(`📥 Evento de @sakros_salud ignorado (falta SAKROS_ACCESS_TOKEN)`);
      continue;
    }
    if (restActivo() && !principalIds.has(String(entry.id))) {
      console.log(`📥 Evento de la cuenta ${entry.id}${esRest(entry.id) ? " (REST)" : " (no principal → REST)"}`);
    }
    // Claude (asistente principal) SOLO atiende la cuenta principal. La cuenta de
    // @metodor.e.s.t —o cualquier otra cuando REST está activo, aunque su id no
    // haya quedado en restIds— la maneja handleRestEntry, con su propio prompt del
    // Método R.E.S.T. Así el bot NUNCA contesta en @metodor.e.s.t contradiciendo la oferta.
    if (esRest(entry.id) || (restActivo() && !principalIds.has(String(entry.id)))) {
      if (restActivo()) handleRestEntry(entry).catch(err => console.error("❌ REST:", err.message));
      continue;
    }
    // ── Procesar COMENTARIOS (lead magnets) ─────────────────
    for (const change of entry.changes || []) {
      if (change.field === "comments") {
        const comment = change.value;
        const commentText = sinTildes((comment.text || "").toLowerCase().trim());
        const commentId = comment.id;
        const commenterId = comment.from?.id;
        const commenterUsername = comment.from?.username || "unknown";

        // Ignorar comentarios propios
        if (commenterId === INSTAGRAM_ACCOUNT_ID) continue;

        console.log(`💬 Comentario de @${commenterUsername}: "${comment.text}"`);

        // Buscar keyword de lead magnet
        for (const [keyword, magnet] of Object.entries(LEAD_MAGNETS)) {
          if (coincideKeyword(commentText, keyword, magnet) && !magnet.disabled) {
            handleLeadMagnetComment(commentId, commenterId, commenterUsername, keyword, comment.media?.id).catch(err => {
              console.error(`❌ Error en lead magnet "${keyword}":`, err.message);
            });
            break; // solo un lead magnet por comentario
          }
        }
      }
    }

    // ── Procesar MENSAJES DIRECTOS ──────────────────────────
    for (const event of entry.messaging || []) {
      const senderId    = event.sender?.id;
      const recipientId = event.recipient?.id;
      const text        = event.message?.text;

      // Ecos: mensajes que salieron de la cuenta (del bot o de Joaquín a mano)
      const esEco = event.message?.is_echo || (recipientId && recipientId !== INSTAGRAM_ACCOUNT_ID);
      if (esEco) {
        const message = event.message;
        if (message && recipientId) {
          setTimeout(() => {
            if (ecoEsDelBot(message)) return;
            pausedUntil[recipientId] = Date.now() + PAUSA_MANUAL_MS;
            console.log(`✋ Joaquín respondió a mano a ${recipientId}: bot en pausa 12 h para esta persona`);
          }, ESPERA_ECO_MS);
        }
        continue;
      }

      // Ignorar mensajes sin contenido
      if (!senderId || !text) continue;

      if (botPausado(senderId)) {
        console.log(`⏸️ Bot en pausa para ${senderId} (Joaquín está respondiendo a mano): "${text}"`);
        continue;
      }

      console.log(`📩 Mensaje de ${senderId}: ${text}`);

      // GIFT: gift cards de Navidad (historias y posts de las 3 cuentas)
      if (pideGift(text)) {
        postContext[senderId] = { historia: true, keyword: "gift", caption: "La persona pidió las gift cards de Navidad. Ya le enviaste este mensaje: " + giftMsg() + " Si responde con el nombre de quien la recibe, agradécele y dile que el equipo le enviará la gift card con ese nombre por este chat.", at: Date.now() };
        try {
          await sendInstagramMessage(senderId, giftMsg());
          console.log(`🎁 GIFT por DM: gift cards enviadas a ${senderId}`);
        } catch (e) {
          console.error("❌ GIFT por DM:", e.response?.status, e.response?.data?.error?.message || e.message);
        }
        continue;
      }

      // HORA: respuesta a la lámina de horas de la semana → el asistente agenda
      if (pideHoraHistoria(text)) {
        postContext[senderId] = { agenda: true, keyword: "hora", at: Date.now() };
        console.log(`🗓️ HORA de ${senderId}: pasa al asistente para agendar`);
      } else
      // Respuestas a historias y palabra del estudio
      {
        const porPalabra = historiaPorPalabra("juaco", text);
        const esRespuestaHistoria = !!event.message?.reply_to?.story;
        const h = porPalabra || (esRespuestaHistoria ? historiaVigente("juaco") : null);
        if (h) {
          const resp = porPalabra
            ? `Aquí va el resumen 📖\n\n${h.r_titulo} ${h.r}\n\n${h.ojo}\n\n${fuenteHistoria(h)}`
            : respuestaHistoria(h, text);
          postContext[senderId] = { historia: true, keyword: "historia", caption: resumenHistoria(h), at: Date.now() };
          if (resp) {
            try {
              await sendInstagramMessage(senderId, resp);
              console.log(`📖 Historia "${h.tema || h.p}": respuesta enviada a ${senderId}`);
            } catch (e) {
              console.error("❌ Historia:", e.response?.status, e.response?.data?.error?.message || e.message);
            }
            continue;
          }
          // Texto libre: sigue al asistente, con la historia como contexto
        }
      }

      // REGALO por DM: link de Hotmart de Black Friday, sin pasar por el asistente
      if (pideRegalo(text)) {
        try {
          await sendInstagramMessage(senderId, Date.now() < REST_OFERTA.hasta ? REST_OFERTA.dm : REST_OFERTA.dmVencida);
          console.log(`🎁 REGALO por DM: link de Hotmart enviado a ${senderId}`);
        } catch (e) {
          console.error("❌ REGALO por DM:", e.response?.status, e.response?.data?.error?.message || e.message);
        }
        continue;
      }

      try {
        // Inicializar historial
        if (!conversations[senderId]) conversations[senderId] = [];

        // ── FLUJO CURSO: capturar número de WhatsApp antes de enviar la ficha ──
        if (cursoContext[senderId] && !cursoFichaSent[senderId]) {
          const telefono = extraerTelefono(text);

          if (telefono) {
            // Tiene número válido → registrar, avisar a Juaco y enviar la ficha
            cursoFichaSent[senderId] = true;

            // 1. Reenviar el lead a Juaco por DM
            try {
              await sendInstagramMessage(
                OWNER_IG_ID,
                `🎓 *Nuevo interesado en el curso*\n\n📲 WhatsApp: ${telefono}\n💬 Escribió: "${text}"\n\n(Instagram ID: ${senderId})`
              );
              console.log(`📨 Lead del curso reenviado a Juaco: ${telefono}`);
            } catch (e) {
              console.error("⚠️ No se pudo avisar a Juaco:", e.response?.data?.error?.message || e.message);
            }

            // 2. Enviar las 2 páginas de la ficha al interesado
            for (const pag of [`${GITHUB_ASSETS}/curso/curso_pag1.jpg`, `${GITHUB_ASSETS}/curso/curso_pag2.jpg`]) {
              try {
                await sendInstagramImage(senderId, pag);
              } catch (imgErr) {
                console.error("⚠️ No se pudo enviar página de ficha:", imgErr.response?.status || imgErr.message);
              }
            }
            console.log(`🎓 Ficha del curso enviada a ${senderId}`);

            // 3. Mensaje de cierre con el WhatsApp de inscripción
            try {
              await sendInstagramMessage(
                senderId,
                "¡Listo! Arriba te dejé la ficha con todo el detalle del programa. 🙌\n\nEs un curso muy práctico: 14 horas, 12 cupos, evaluación pre-post con VFC en sala. Preventa $290.000 hasta el 6 de agosto.\n\nCualquier duda o para reservar tu cupo, escríbenos directo por WhatsApp: +56 9 6847 7060 📲\n\n¡Te esperamos!"
              );
            } catch (e) {
              console.error("⚠️ No se pudo enviar cierre del curso:", e.message);
            }

            // Cerrar el modo curso para este usuario
            delete cursoContext[senderId];
            continue; // no pasar por Claude, el flujo del curso ya está completo
          } else {
            // No dio número válido → pedirlo de nuevo (sin activar Claude)
            try {
              await sendInstagramMessage(
                senderId,
                "¡Genial! Para enviarte el programa completo necesito tu número de WhatsApp 📲 (con el código, por ejemplo +56 9 1234 5678). ¿Me lo dejas?"
              );
            } catch (e) {
              console.error("⚠️ No se pudo repedir número:", e.message);
            }
            continue; // esperar a que mande el número
          }
        }

        // Agregar mensaje del usuario
        conversations[senderId].push({ role: "user", content: text });

        // Limitar historial a 20 mensajes (sin contar tool_result internos)
        if (conversations[senderId].length > 30) {
          conversations[senderId] = conversations[senderId].slice(-30);
        }

        // Llamar a Claude con tools
        const reply = await callClaude(senderId);

        if (reply) {
          await sendInstagramMessage(senderId, reply);
        }

      } catch (error) {
        console.error("❌ Error:", error.response?.data || error.message);
      }
    }
  }
});

// ── Función para enviar mensaje a Instagram ───────────────────
// ── Private Reply: DM en respuesta a un comentario ────────────
// Instagram NO permite enviar un DM normal a alguien que solo comentó (error 403
// "outside allowed window"). El endpoint de private replies sí lo permite, pero:
//  - Solo se puede enviar UNA private reply por comentario
//  - Se dirige por comment_id, no por user_id
//  - Llega a Inbox si te sigue, o a Solicitudes si no te sigue
async function sendPrivateReply(commentId, text) {
  const response = await axios.post(
    `https://graph.instagram.com/v25.0/${INSTAGRAM_ACCOUNT_ID}/messages`,
    {
      recipient: { comment_id: commentId },
      message:   { text: text },
    },
    { headers: { Authorization: `Bearer ${currentPageToken}` } }
  );
  registrarEnvioBot(response, { texto: text });
  console.log(`📨 Private reply enviada al comentario ${commentId}`);
}

async function sendInstagramMessage(senderId, text) {
  // Instagram tiene límite de 1000 caracteres por mensaje
  // Si la respuesta es más larga, enviar en partes
  const maxLen = 950;
  const parts = [];

  if (text.length <= maxLen) {
    parts.push(text);
  } else {
    let remaining = text;
    while (remaining.length > 0) {
      if (remaining.length <= maxLen) {
        parts.push(remaining);
        break;
      }
      // Cortar en el último salto de línea o espacio antes del límite
      let cutAt = remaining.lastIndexOf("\n", maxLen);
      if (cutAt < maxLen * 0.5) cutAt = remaining.lastIndexOf(" ", maxLen);
      if (cutAt < maxLen * 0.3) cutAt = maxLen;
      parts.push(remaining.substring(0, cutAt));
      remaining = remaining.substring(cutAt).trimStart();
    }
  }

  for (const part of parts) {
    const response = await axios.post(
      `https://graph.instagram.com/v25.0/${INSTAGRAM_ACCOUNT_ID}/messages`,
      {
        recipient: { id: senderId },
        message:   { text: part },
      },
      {
        headers: { Authorization: `Bearer ${currentPageToken}` },
      }
    );
    registrarEnvioBot(response, { texto: part });
  }
  console.log(`✅ Respuesta enviada a ${senderId} (${parts.length} parte${parts.length > 1 ? "s" : ""})`);
}

// ── Lead Magnets — Configuración de keywords y archivos ──────
const GITHUB_ASSETS = "https://raw.githubusercontent.com/osteopatajoaquinadi-byte/OsteoJuaco/main/assets";

const LEAD_MAGNETS = {
  "me pasa": {
    images: [],
    pdf: null,
    commentReply: "¡Te escribo al DM! 📩",
    dmText: "¿Sientes que vives en alerta, como si tu cuerpo no lograra \"apagar\" el motor? 🌙\n\nLo que probablemente pasa es que tu sistema nervioso se quedó en modo defensa. Ante estrés sostenido —trabajo, preocupaciones, mal dormir— la rama simpática (la del \"acelerador\") se mantiene activada más tiempo del que debería. El cuerpo interpreta que sigue habiendo una amenaza, aunque no la haya, y no baja a modo reparación.\n\nPor eso cuesta relajarse, dormir profundo o sentir calma real: el sistema quedó \"trabado\" en alerta.\n\nEste es justamente el eje que trabajamos en el Método R.E.S.T. Si quieres entender cómo empezar a regularlo → www.metodorest.cl",
    dmFollowUp: null,
  },
  dormir: {
    images: [`${GITHUB_ASSETS}/dormir/dormir_guia.jpg`],
    pdf: null,
    commentReply: "¡Te lo envío al DM! 📩",
    personalizar: true,
    dmLink: "Te dejo tu guía sobre qué sucede cuando no dormimos bien.",
    dmText: "¡Hola! 🌙 Aquí tienes tu guía sobre qué sucede cuando no dormimos bien.",
    dmFollowUp: "Si llevas tiempo sin descansar bien, el Método R.E.S.T. es un programa de 21 días que trabaja el sueño desde la raíz → www.metodorest.cl 😊\n\nCualquier duda, estoy aquí para ayudarte 💪",
  },
  errores: {
    images: [`${GITHUB_ASSETS}/errores/errores_page_1.jpg`],
    pdf: `${GITHUB_ASSETS}/errores/errores_sueno.pdf`,
    commentReply: "¡Te lo envío al DM! 📩",
    dmText: "¡Hola! 🌙 Aquí tienes la guía de errores comunes que sabotean el sueño.",
    dmFollowUp: "Descarga la guía completa en PDF aquí:\nhttps://raw.githubusercontent.com/osteopatajoaquinadi-byte/OsteoJuaco/main/assets/errores/errores_sueno.pdf\n\n¿Sabías que el Método R.E.S.T. trabaja estos temas en profundidad? 21 días para recuperar tu sueño desde la raíz → www.metodorest.cl 😊\n\nCualquier duda, estoy aquí 💪",
  },
  ejercicio: {
    images: [`${GITHUB_ASSETS}/ejercicio/ejercicio_page_1.jpg`],
    pdf: `${GITHUB_ASSETS}/ejercicio/ejercicio_respiracion.pdf`,
    commentReply: "¡Te lo envío al DM! 📩",
    dmText: "¡Hola! 🌙 Aquí tienes un ejercicio de respiración 4-7-8 para tu sistema nervioso. Practícalo antes de dormir.",
    dmFollowUp: "Descarga la guía completa en PDF aquí:\nhttps://raw.githubusercontent.com/osteopatajoaquinadi-byte/OsteoJuaco/main/assets/ejercicio/ejercicio_respiracion.pdf\n\nEste ejercicio es parte del pilar S (Sistema Nervioso) del Método R.E.S.T. → www.metodorest.cl 😊\n\nCualquier duda, estoy aquí 💪",
  },
  stress: {
    images: [],
    pdf: null,
    commentReply: "¡Te lo envío al DM! 📩",
    dmText: "¡Hola! 🌙 Estamos preparando una guía especial sobre estrés. Por ahora te cuento que el Método R.E.S.T. trabaja directamente la regulación del sistema nervioso — un pilar clave para manejar el estrés crónico.",
    dmFollowUp: "Más info en www.metodorest.cl — cualquier duda, estoy aquí 💪",
    disabled: true,  // Activar cuando tenga archivo
  },
  // DOLOR y KINE: CTA de los posts de @osteopatajoaquinadi. Solo cuentan como
  // palabra completa, para no saltar con "kinesiólogo" o "dolorido".
  dolor: {
    wholeWord: true,
    images: [],
    pdf: null,
    commentReply: "¡Te lo envío al DM! 📩",
    personalizar: true,
    dmLink: "Puedes agendar tu evaluación en Clínica Sakros (Viña del Mar) aquí 👉 https://www.sakros.cl/reserva",
    dmText: "¡Hola! 🙌 Si llevas tiempo con dolor, el primer paso es una buena evaluación: entender qué lo está manteniendo, no solo dónde duele.\n\nPuedes agendar tu evaluación en Clínica Sakros (Viña del Mar) aquí 👉 https://www.sakros.cl/reserva",
    dmFollowUp: "¿Prefieres coordinar por WhatsApp? Escríbenos al +56 9 4539 9692 📲",
  },
  // REGALO: el mismo link de Hotmart de Black Friday que en @metodor.e.s.t
  regalo: {
    wholeWord: true,
    images: [],
    pdf: null,
    commentReply: "¡Te lo envío al DM! 🎁",
    get dmText() { return Date.now() < REST_OFERTA.hasta ? REST_OFERTA.dm : REST_OFERTA.dmVencida; },
    dmFollowUp: null,
  },
  // GIFT: gift cards de Navidad (Sakros Go, Método R.E.S.T. y Comunidad Sakros)
  gift: {
    wholeWord: true,
    images: [],
    pdf: null,
    commentReply: "¡Te las envío al DM! 🎁",
    get dmText() { return giftMsg(); },
    dmFollowUp: null,
  },
  kine: {
    wholeWord: true,
    images: [],
    pdf: null,
    commentReply: "¡Te lo envío al DM! 📩",
    personalizar: true,
    dmLink: "Puedes agendar con el equipo de kinesiología de Clínica Sakros (Viña del Mar) aquí 👉 https://www.sakros.cl/reserva",
    dmText: "¡Hola! 💪 Aquí puedes agendar con el equipo de kinesiología de Clínica Sakros (Viña del Mar) 👉 https://www.sakros.cl/reserva",
    dmFollowUp: "Si no sabes si te conviene kinesiología u osteopatía, respóndeme por aquí y lo vemos. También puedes escribirnos por WhatsApp al +56 9 4539 9692 📲",
  },
  // COMUNIDAD: CTA del post de la Comunidad Sakros (datos de sakros.cl/comunidad).
  comunidad: {
    wholeWord: true,
    images: [],
    pdf: null,
    commentReply: "¡Te lo envío al DM! 📩",
    dmText: "¡Hola! 🙌 La Comunidad Sakros cuesta $14.990 al mes, sin permanencia, e incluye:\n\n• 3 consultas al mes por WhatsApp con el equipo\n• $5.000 menos en cada sesión en el centro (osteopatía $35.000, kinesiología $20.000, posturología $25.000, estudio biomecánico $35.000)\n• El Método R.E.S.T. para dormir mejor\n• Un video nuevo al mes, de al menos 30 minutos\n• Sakros Go: Prep incluido y Entrenamiento a $12.500 al mes (normal $25.000)\n\nTe unes aquí 👉 https://www.sakros.cl/comunidad",
    dmFollowUp: "Si tienes dudas, respóndeme por aquí 💬",
  },
  "curso grabado": {
    images: [],
    pdf: null,
    commentReply: "¡Te escribo al DM! 📩",
    dmText: "¡Genial que te interese el curso de Dolor Lumbar Crónico! 🙌\n\nLa grabación estará disponible pronto. Para acceder y coordinar, contáctate directamente con Joaquín acá 👉 https://wa.me/56968477060",
    dmFollowUp: null,
  },
  curso: {
    context: "curso",
    disabled: true,  // Curso presencial ya pasó (5-6 sept). Reactivar si se repite.
    images: [`${GITHUB_ASSETS}/curso/curso_pag1.jpg`, `${GITHUB_ASSETS}/curso/curso_pag2.jpg`],
    pdf: `${GITHUB_ASSETS}/curso/ficha_curso.pdf`,
    commentReply: "¡Te escribo al DM! 📩",
    conversational: true,
    dmText: "¡Hola! Gracias por tu interés en el curso *Dolor Lumbar Crónico* (5 y 6 de septiembre, Viña del Mar). 🙌\n\nPara enviarte el programa completo, ¿me dejas tu número de WhatsApp? Así también puedo pasarte cualquier novedad o resolver dudas directo. 📲",
    dmFollowUp: null,
  },
};

// Quita tildes para comparar palabras clave ("sueño" = "sueno")
function sinTildes(texto) {
  return texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

// commentText ya viene en minúsculas y sin tildes
function coincideKeyword(commentText, keyword, magnet) {
  const k = sinTildes(keyword.toLowerCase());
  if (!magnet.wholeWord) return commentText.includes(k);
  return new RegExp(`(^|[^a-z0-9])${k}($|[^a-z0-9])`).test(commentText);
}

// "sueño" va al final: si un comentario coincide con otra palabra clave
// (por ejemplo "errores"), se mantiene ese lead magnet.
LEAD_MAGNETS["sueño"] = {
  images: [],
  pdf: null,
  commentReply: "¡Te escribo al DM! 🌙",
  conversational: true,
  context: "rest",
  dmText:
    "¡Hola! Soy OsteoJuaco, asistente de Joaquín Adi 🌙\n\n" +
    "Te cuento del Método R.E.S.T. acompañado:\n" +
    "• 1 sesión online con Joaquín\n" +
    "• 21 días de seguimiento por WhatsApp, con respuesta 1 vez al día en horario laboral\n\n" +
    "Las preguntas del seguimiento se hacen en horario laboral. " +
    `El programa cuesta ${REST_ACOMPANADO_PRECIO} y se paga con un link de pago.\n\n` +
    "¿Te gustaría entrar al programa? 🙌",
  dmFollowUp: null,
};

// Registro para evitar enviar lead magnets duplicados al mismo usuario
const leadMagnetsSent = {};

// Registro de usuarios en flujo conversacional del curso (para que Claude conduzca el filtro)
const cursoContext = {};

// Registro de a quién ya se le envió la imagen de la ficha (evita reenvíos)
const cursoFichaSent = {};

// Instagram ID de Juaco (@osteopatajoaquinadi) — para reenviarle los leads del curso
const OWNER_IG_ID = "17841400494105253";

// Extraer un número de teléfono de un texto libre.
// Devuelve el número normalizado si parece válido, o null si no hay.
function extraerTelefono(texto) {
  if (!texto) return null;
  // Quitar todo lo que no sea dígito o + para contar dígitos reales
  const soloNumeros = texto.replace(/[^\d+]/g, "");
  const digitos = soloNumeros.replace(/\D/g, "");
  // Un teléfono chileno válido tiene 8-9 dígitos (sin código) o 11 (con +56 9)
  // Aceptamos entre 8 y 15 dígitos para cubrir formatos internacionales
  if (digitos.length >= 8 && digitos.length <= 15) {
    return soloNumeros;
  }
  return null;
}

// ── Responder a un comentario de Instagram ───────────────────
async function replyToComment(commentId, text) {
  try {
    await axios.post(
      `https://graph.instagram.com/v25.0/${commentId}/replies`,
      { message: text },
      { headers: { Authorization: `Bearer ${currentPageToken}` } }
    );
    console.log(`💬 Respuesta a comentario ${commentId}`);
  } catch (error) {
    console.error("❌ Error respondiendo comentario:", error.response?.status, error.response?.data?.error?.message || error.message);
  }
}

// ── Enviar imagen por DM de Instagram ─────────────────────────
async function sendInstagramImage(recipientId, imageUrl) {
  try {
    const response = await axios.post(
      `https://graph.instagram.com/v25.0/${INSTAGRAM_ACCOUNT_ID}/messages`,
      {
        recipient: { id: recipientId },
        message: {
          attachment: {
            type: "image",
            payload: { url: imageUrl },
          },
        },
      },
      { headers: { Authorization: `Bearer ${currentPageToken}` } }
    );
    registrarEnvioBot(response, { imagen: true });
    console.log(`🖼️ Imagen enviada a ${recipientId}`);
  } catch (error) {
    console.error("❌ Error enviando imagen:", error.response?.status, error.response?.data?.error?.message || error.message);
  }
}

// ── Manejar comentario con keyword de lead magnet ─────────────
async function handleLeadMagnetComment(commentId, commenterId, commenterUsername, keyword, mediaId) {
  const magnet = LEAD_MAGNETS[keyword];
  if (!magnet || magnet.disabled) return;

  // Evitar duplicados (mismo usuario + mismo keyword en últimas 24h)
  const key = `${commenterId}_${keyword}`;
  const now = Date.now();
  if (leadMagnetsSent[key] && now - leadMagnetsSent[key] < 86400000) {
    console.log(`⏭️ Lead magnet ${keyword} ya enviado a ${commenterUsername} en las últimas 24h`);
    return;
  }
  leadMagnetsSent[key] = now;

  console.log(`🎯 Lead magnet "${keyword}" activado por @${commenterUsername}`);

  // Responder públicamente el comentario (para que otros vean que respondemos)
  if (magnet.commentReply) {
    try {
      await replyToComment(commentId, magnet.commentReply);
    } catch (e) {
      console.error("⚠️ No se pudo responder el comentario público:", e.response?.status || e.message);
    }
  }

  // Instagram solo permite UNA private reply por comentario, así que consolidamos
  // el contenido en un único mensaje. En flujos conversacionales (curso) NO se
  // agrega el link del PDF: ahí el material va por otro camino (fotos tras el número).
  // Si el post tiene caption, el primer párrafo conecta con lo que la persona
  // acaba de ver (lo escribe Claude Haiku a partir del caption del post).
  const post = mediaId ? await contextoDelPost(mediaId) : null;
  if (post?.caption) {
    postContext[commenterId] = { keyword, caption: post.caption, at: Date.now() };
  }
  const intro = magnet.personalizar && post?.caption ? await introPersonalizada(post.caption, keyword) : null;
  const partes = [intro ? `${intro}\n\n${magnet.dmLink}` : magnet.dmText];
  if (magnet.pdf && !magnet.conversational) {
    partes.push(`\n📄 Descarga aquí: ${magnet.pdf}`);
  }
  if (magnet.dmFollowUp && !magnet.conversational) {
    partes.push(`\n${magnet.dmFollowUp}`);
  }
  const mensajeCompleto = partes.filter(Boolean).join("\n");

  try {
    // Private reply: el ÚNICO camino permitido para escribirle a alguien que
    // solo comentó (un DM normal daría 403 "outside allowed window").
    await sendPrivateReply(commentId, mensajeCompleto);
  } catch (error) {
    const sub = error.response?.data?.error?.error_subcode;
    const msg = error.response?.data?.error?.message || error.message;
    console.error(`❌ Error private reply "${keyword}":`, error.response?.status, sub, msg);
    // Si la private reply falla, intentamos responder el comentario públicamente
    // pidiéndole que nos escriba por DM (así abre la ventana de conversación).
    try {
      await replyToComment(commentId, "¡Hola! Te intenté escribir por privado 📩 Si no te llegó, mándanos un DM y te paso la info al toque 🙌");
    } catch (e) {
      console.error("❌ Tampoco se pudo responder el comentario:", e.message);
    }
    return;
  }

  // Si es conversacional (curso), registrar el contexto para que Claude conduzca
  // el filtro cuando la persona responda a la private reply.
  if (magnet.conversational) {
    if (!conversations[commenterId]) conversations[commenterId] = [];
    conversations[commenterId].push({
      role: "assistant",
      content: magnet.dmText,
    });
    if (magnet.context === "curso") {
      cursoContext[commenterId] = Date.now();
      console.log(`🎓 Modo curso activado para @${commenterUsername} — Claude conduce el filtro`);
    } else {
      console.log(`🌙 Flujo "${keyword}" activado para @${commenterUsername} — Claude continúa la conversación`);
    }
  }

  console.log(`✅ Lead magnet "${keyword}" completo para @${commenterUsername}`);
}

// ── Health check ──────────────────────────────────────────────
app.get("/", (req, res) => {
  res.send("🌙 OsteoJuaco v2.0 — Tool Use activo.");
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 OsteoJuaco v2.0 corriendo en puerto ${PORT}`);
  iniciarAutoRenovacionToken();
  cargarIdsPrincipal();
  if (restActivo()) {
    cargarIdsRest();
    setInterval(renovarTokenRest, UN_DIA_MS);
    console.log("🌙 @metodor.e.s.t conectado: comentarios con palabra clave, GIFT, REGALO, historias y DM");
  }
  if (sakrosActivo()) {
    cargarIdsSakros();
    setInterval(renovarTokenSakros, UN_DIA_MS);
    console.log("🦶 @sakros_salud conectado: comentarios con palabra clave, GIFT, historias, DM y agenda");
  }
});
