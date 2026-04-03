// ================================================================
//  IoTMesh — Render Backend (Node.js)
//  Reads Firebase alert flags → sends Telegram to all subscribers
// ================================================================
console.log("🚀 IoTMesh backend starting...");
const admin = require("firebase-admin");
const axios = require("axios");
const http  = require("http");

// ── Config (Render env vars) ──────────────────────────────────
const TELEGRAM_TOKEN     = process.env.TELEGRAM_TOKEN;
const FIREBASE_URL       = process.env.FIREBASE_URL;
const SERVICE_ACCOUNT    = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

// ── Firebase Admin ────────────────────────────────────────────
admin.initializeApp({
  credential:  admin.credential.cert(SERVICE_ACCOUNT),
  databaseURL: FIREBASE_URL,
});
const db = admin.database();

// ── Alert config ──────────────────────────────────────────────
const ALERT_CFG = {
  GAS:      { emoji: "🚨", title: "Gas Alert",      msgFn: (v) => `High gas level: ${v} PPM (limit: 300)` },
  DOOR:     { emoji: "🚪", title: "Door Alert",     msgFn: ()  => `Door has been opened`                  },
  POWER:    { emoji: "⚡", title: "Power Alert",    msgFn: (v) => `Power switched to ${v == 0 ? "Inverter 🔋" : "Grid 🔌"}` },
  BATT:     { emoji: "🔋", title: "Battery Alert",  msgFn: (v) => `Low battery: ${v}%`                   },
  IGNITION: { emoji: "🔥", title: "Ignition Fired", msgFn: ()  => `Admin triggered ignition sequence`     },
};

// In-memory dedup state
const sentState = {};

// ── Telegram ──────────────────────────────────────────────────
async function sendTelegram(chatId, message) {
  try {
    await axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
      chat_id: chatId, text: message, parse_mode: "HTML",
    });
    console.log(`📤 Sent to ${chatId}`);
  } catch (e) {
    console.error(`❌ Telegram ${chatId}: ${e.message}`);
  }
}

// ── Get all subscribers ───────────────────────────────────────
async function getSubscribers() {
  const ids = [];
  const adminSnap = await db.ref("/telegram/admin/chatId").get();
  if (adminSnap.exists()) ids.push(String(adminSnap.val()));

  const metaSnap = await db.ref("/telegram/subscribers/meta/nextIndex").get();
  if (metaSnap.exists()) {
    const total = metaSnap.val();
    for (let i = 0; i < total; i++) {
      const s = await db.ref(`/telegram/subscribers/list/${i}/chatId`).get();
      if (s.exists() && s.val()) ids.push(String(s.val()));
    }
  }
  return [...new Set(ids)];
}

// ── Alert broadcast ───────────────────────────────────────────
async function alertAll(type, value, timestamp) {
  const cfg = ALERT_CFG[type];
  if (!cfg) return;

  const time = timestamp
    ? new Date(timestamp).toLocaleTimeString("en-IN", { hour12: false })
    : new Date().toLocaleTimeString("en-IN", { hour12: false });

  const msg =
    `<b>${cfg.emoji} IoTMesh — ${cfg.title}</b>\n` +
    `${cfg.msgFn(value)}\n` +
    `Time: <code>${time}</code>`;

  const subs = await getSubscribers();
  console.log(`📢 ${type}: alerting ${subs.length} subscribers`);
  for (const id of subs) {
    await sendTelegram(id, msg);
    await new Promise(r => setTimeout(r, 300));
  }
}

// ── Watch Firebase flags ──────────────────────────────────────
function watchAlerts() {
  const ref = db.ref("/home/room1/alerts/flags");

  const handle = async (snap) => {
    const type = snap.key?.toUpperCase();
    const data = snap.val();
    if (!type || !data) return;

    if (data.active === true && !sentState[type]) {
      sentState[type] = true;
      await alertAll(type, data.value, data.timestamp);
    }
    if (data.active === false && sentState[type]) {
      sentState[type] = false;
      console.log(`✅ Cleared: ${type}`);
    }
  };

  ref.on("child_added",   handle);
  ref.on("child_changed", handle);
  console.log("👂 Watching /home/room1/alerts/flags");
}

// ── Keep-alive HTTP (Render requires a port) ──────────────────
http.createServer((_, res) => { res.writeHead(200); res.end("IoTMesh OK\n"); })
    .listen(process.env.PORT || 3000);

// ── Startup ───────────────────────────────────────────────────
(async () => {
  console.log("🚀 IoTMesh backend starting...");
  const adminSnap = await db.ref("/telegram/admin/chatId").get();
  if (adminSnap.exists()) {
    await sendTelegram(adminSnap.val(),
      `<b>✅ IoTMesh Backend Online</b>\nAlert system running\nTime: <code>${new Date().toLocaleString("en-IN")}</code>`
    );
  }
  watchAlerts();
})();
