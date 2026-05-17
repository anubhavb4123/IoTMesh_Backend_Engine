// ================================================================
//  IoTMesh — Render Backend (Node.js)
//  Reads Firebase alert flags → sends Telegram to all subscribers
// ================================================================

const admin = require("firebase-admin");
const axios = require("axios");
const http = require("http");

// ── Config (Render env vars) ──────────────────────────────────
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const FIREBASE_URL = process.env.FIREBASE_URL;
const SERVICE_ACCOUNT = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

// ── Firebase Admin ────────────────────────────────────────────
admin.initializeApp({
  credential: admin.credential.cert(SERVICE_ACCOUNT),
  databaseURL: FIREBASE_URL,
});
const db = admin.database();

// ── Alert config ──────────────────────────────────────────────
const ALERT_CFG = {
  GAS:      { emoji: "🚨", title: "Gas Alert",      msgFn: (v) => `High gas level: ${v} PPM (threshold: 300 PPM)` },
  DOOR:     { emoji: "🚪", title: "Door Alert",     msgFn: () => `Door has been opened` },
  POWER:    { emoji: "⚡", title: "Power Alert",    msgFn: (v) => `Power switched to ${v == 0 ? "Inverter 🔋" : "Grid 🔌"}` },
  BATT:     { emoji: "🔋", title: "Battery Alert",  msgFn: (v) => `Low battery: ${v}%` },
  IGNITION: { emoji: "🔥", title: "Ignition Fired", msgFn: () => `Admin triggered ignition sequence` },
  HUMIDITY: { emoji: "💧", title: "Humidity Alert", msgFn: (v) => `Humidity out of range: ${v}% (normal: 30–70%)` },
  WEATHER:  { emoji: "🌦️", title: "Weather Update", msgFn: () => null },  // custom handler below
};

// ── Thresholds for monitoring ──────────────────────────────────
const LOW_BATT_THRESHOLD  = 20;   // %
const HIGH_GAS_THRESHOLD  = 300;  // PPM
const HIGH_HUM_THRESHOLD  = 70;   // %
const LOW_HUM_THRESHOLD   = 30;   // %

// ── State for monitoring ───────────────────────────────────────
let lastPowerState = null;

// ── Weather prediction config ─────────────────────────────────
// Interval: every 10 min, uses pressure readings from Firebase sensor path
const WEATHER_INTERVAL_MS = 10 * 60 * 1000;   // 10 minutes
const WEATHER_BUF_SIZE = 6;                 // 6 samples = 1 hour window

let pressureBuf = [];   // circular buffer of {value, time}
let lastPrediction = null; // dedup — only send on change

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

// ── Alert log helpers ────────────────────────────────────────
function stripHtml(str) {
  return str
    .replace(/<[^>]+>/g, "")   // remove all HTML tags
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function getSeverity(type) {
  if (["GAS", "IGNITION"].includes(type)) return "critical";
  if (["POWER", "BATT", "HUMIDITY"].includes(type)) return "warning";
  return "info";
}

async function saveAlertLog(type, message, severity, sensorValue = null) {
  try {
    await db.ref("/home/room1/alerts/logs").push({
      alert_type: type,                   // raw key: GAS, DOOR, POWER, BATT, IGNITION
      message: stripHtml(message),
      severity,
      sensor_value: sensorValue,
      room: "room1",
      acknowledged: false,
      timestamp: Date.now(),
    });
    console.log(`📋 Log saved: [${severity}] ${type}`);
  } catch (e) {
    console.error("❌ saveAlertLog failed:", e.message);
  }
}

// ── Alert broadcast ───────────────────────────────────────────
async function alertAll(type, data, timestamp) {
  const cfg = ALERT_CFG[type];
  if (!cfg) return;

  const time = timestamp
    ? new Date(timestamp).toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" })
    : new Date().toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" });

  let msg;
  if (type === "WEATHER") {
    // Special format: trend + prediction
    const trend = typeof data === "object" ? data.trend : data;
    const pred = typeof data === "object" ? data.prediction : "—";
    const sign = trend > 0 ? "+" : "";
    msg = `<b>🌦️ IoTMesh — Weather Update</b>\n` +
      `📊 Pressure Trend: <code>${sign}${Number(trend).toFixed(1)} hPa</code>\n` +
      `🌦️ Prediction: <b>${pred}</b>\n` +
      `Time: <code>${time}</code>`;
  } else {
    const value = typeof data === "object" ? data.value : data;
    msg = `<b>${cfg.emoji} IoTMesh — ${cfg.title}</b>\n` +
      `${cfg.msgFn(value)}\n` +
      `Time: <code>${time}</code>`;
  }

  // Save to Firebase logs before sending Telegram
  const value = typeof data === "object" ? data.value : data;
  await saveAlertLog(type, msg, getSeverity(type), typeof value === "number" ? value : null);

  const subs = await getSubscribers();
  console.log(`📢 ${type}: alerting ${subs.length} subscribers`);
  for (const id of subs) {
    await sendTelegram(id, msg);
    await new Promise(r => setTimeout(r, 300));
  }
}

// ── Weather prediction helpers ───────────────────────────────
function getPrediction(trend) {
  if (trend <= -4) return "Strong Rain Prediction 🌧️⚠️";
  if (trend > -4 && trend <= -2) return "Possible Rain 🌦️";
  if (trend > -2 && trend < 2) return "Stable Weather ⛅";
  if (trend >= 3) return "Clear Weather ☀️";
  return "Slight Weather Change ⛅";
}

async function broadcastWeather(trend, prediction) {
  const trendStr = (trend >= 0 ? "+" : "") + trend.toFixed(1);
  const msg =
    `<b>🌤️ IoTMesh — Weather Update</b>
` +
    `📊 Pressure Trend: <code>${trendStr} hPa</code> (1 hour)
` +
    `🌦️ Prediction: <b>${prediction}</b>
` +
    `Time: <code>${new Date().toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" })}</code>`;

  await saveAlertLog("WEATHER", msg, "info", null);

  const subs = await getSubscribers();
  console.log(`🌤️ Weather broadcast to ${subs.length} subscribers: ${prediction}`);
  for (const id of subs) {
    await sendTelegram(id, msg);
    await new Promise(r => setTimeout(r, 300));
  }
}

async function runWeatherPrediction() {
  try {
    // Read latest pressure from Firebase live sensor path
    const snap = await db.ref("/home/room1/sensor/pressure").get();
    if (!snap.exists()) {
      console.log("⚠️ Weather: no pressure data yet");
      return;
    }

    const pressure = parseFloat(snap.val());

    // Validate — BMP180 range is roughly 300–1100 hPa
    if (isNaN(pressure) || pressure < 800 || pressure > 1100) {
      console.log(`⚠️ Weather: invalid pressure ${pressure}`);
      return;
    }

    // Push into circular buffer
    pressureBuf.push({ value: pressure, time: new Date().toISOString() });
    if (pressureBuf.length > WEATHER_BUF_SIZE) {
      pressureBuf.shift();   // remove oldest to keep size = 6
    }

    console.log(`🌡️ Pressure sample ${pressureBuf.length}/${WEATHER_BUF_SIZE} = ${pressure.toFixed(1)} hPa`);

    // Need full buffer before predicting
    if (pressureBuf.length < WEATHER_BUF_SIZE) {
      console.log(`⏳ Weather: filling buffer (${pressureBuf.length}/${WEATHER_BUF_SIZE})`);
      return;
    }

    const oldest = pressureBuf[0].value;
    const latest = pressureBuf[pressureBuf.length - 1].value;
    const trend = latest - oldest;
    const prediction = getPrediction(trend);

    console.log(`📊 Trend: ${trend >= 0 ? "+" : ""}${trend.toFixed(1)} hPa → ${prediction}`);

    // Only broadcast if prediction changed
    if (prediction === lastPrediction) {
      console.log("🔁 Same prediction, skipping broadcast");
      return;
    }

    lastPrediction = prediction;
    await broadcastWeather(trend, prediction);

    // Also write to Firebase so the frontend can display current weather
    await db.ref("/home/room1/weather").set({
      trend: parseFloat(trend.toFixed(2)),
      prediction,
      latest_hpa: parseFloat(latest.toFixed(1)),
      oldest_hpa: parseFloat(oldest.toFixed(1)),
      samples: pressureBuf.length,
      updated_at: new Date().toISOString(),
      timestamp: admin.database.ServerValue.TIMESTAMP,
    });
    console.log("💾 Weather written to Firebase");

  } catch (e) {
    console.error("❌ Weather prediction error:", e.message);
  }
}

// ── Watch Firebase flags ──────────────────────────────────────
function watchAlerts() {
  const ref = db.ref("/home/room1/alerts/flags");

  const handle = async (snap) => {
    const type = snap.key?.toUpperCase();
    const data = snap.val();
    if (!type || !data) return;

    // IGNITION is handled exclusively via /home/special/ignition
    if (type === "IGNITION") return;

    if (data.active === true && !sentState[type]) {
      sentState[type] = true;
      // Pass full data object so WEATHER handler can access trend + prediction
      await alertAll(type, data, data.timestamp);
    }
    if (data.active === false && sentState[type]) {
      sentState[type] = false;
      console.log(`✅ Cleared: ${type}`);
    }
  };

  ref.on("child_added", handle);
  ref.on("child_changed", handle);
  console.log("👂 Watching /home/room1/alerts/flags");
}

// ── Watch battery, power, gas & humidity from /home/room1/sensor ─
// Single listener on the sensor path the ESP updates.
// Tracks previous values — alerts only fire on actual change.
let lastBatteryPercent = null;   // dedup battery alerts
let batteryAlertActive = false;  // tracks if low-batt flag is set
let gasAlertActive     = false;  // tracks if high-gas flag is set
let humidityAlertActive = false; // tracks if humidity-out-of-range flag is set

function watchBatteryAndPower() {
  db.ref("/home/room1/sensor").on("value", async (snap) => {
    try {
      if (!snap.exists()) return;
      const sensor = snap.val();

      // ── Battery ──
      const percent = parseInt(sensor.batteryPercent);
      const voltage = sensor.batteryVoltage != null
        ? parseFloat(sensor.batteryVoltage).toFixed(1)
        : "—";

      if (!isNaN(percent) && percent !== lastBatteryPercent) {
        lastBatteryPercent = percent;

        if (percent <= LOW_BATT_THRESHOLD && !batteryAlertActive) {
          batteryAlertActive = true;
          await db.ref("/home/room1/alerts/flags/BATT").set({
            active: true,
            value: percent,
            voltage,
            timestamp: Date.now()
          });
          console.log(`🔋 Low battery alert: ${percent}% | ${voltage}V`);
        } else if (percent > LOW_BATT_THRESHOLD && batteryAlertActive) {
          batteryAlertActive = false;
          await db.ref("/home/room1/alerts/flags/BATT").set({
            active: false,
            value: percent,
            timestamp: Date.now()
          });
          console.log(`🔋 Battery recovered: ${percent}%`);
        }
      }

      // ── Power ──
      const power = parseInt(sensor.power);
      if (!isNaN(power)) {
        if (lastPowerState !== null && lastPowerState !== power) {
          await db.ref("/home/room1/alerts/flags/POWER").set({
            active: true,
            value: power,
            timestamp: Date.now()
          });
          console.log(`⚡ Power switched: ${power === 1 ? "Grid 🔌" : "Inverter 🔋"}`);
          // Reset flag after 5s so sentState clears and next switch fires too
          setTimeout(async () => {
            try {
              await db.ref("/home/room1/alerts/flags/POWER").set({
                active: false,
                value: power,
                timestamp: Date.now()
              });
            } catch (e) { /* ignore */ }
          }, 5000);
        }
        lastPowerState = power;
      }

      // ── Gas ──
      const gas = parseFloat(sensor.gas);
      if (!isNaN(gas)) {
        if (gas > HIGH_GAS_THRESHOLD && !gasAlertActive) {
          gasAlertActive = true;
          await db.ref("/home/room1/alerts/flags/GAS").set({
            active: true,
            value: Math.round(gas),
            timestamp: Date.now()
          });
          console.log(`🚨 High gas alert: ${gas.toFixed(1)} PPM`);
        } else if (gas <= HIGH_GAS_THRESHOLD && gasAlertActive) {
          gasAlertActive = false;
          await db.ref("/home/room1/alerts/flags/GAS").set({
            active: false,
            value: Math.round(gas),
            timestamp: Date.now()
          });
          console.log(`✅ Gas cleared: ${gas.toFixed(1)} PPM`);
        }
      }

      // ── Humidity ──
      const humidity = parseFloat(sensor.humidity);
      if (!isNaN(humidity)) {
        const outOfRange = humidity < LOW_HUM_THRESHOLD || humidity > HIGH_HUM_THRESHOLD;
        if (outOfRange && !humidityAlertActive) {
          humidityAlertActive = true;
          await db.ref("/home/room1/alerts/flags/HUMIDITY").set({
            active: true,
            value: Math.round(humidity),
            timestamp: Date.now()
          });
          console.log(`💧 Humidity out of range: ${humidity.toFixed(1)}%`);
        } else if (!outOfRange && humidityAlertActive) {
          humidityAlertActive = false;
          await db.ref("/home/room1/alerts/flags/HUMIDITY").set({
            active: false,
            value: Math.round(humidity),
            timestamp: Date.now()
          });
          console.log(`✅ Humidity recovered: ${humidity.toFixed(1)}%`);
        }
      }

    } catch (e) {
      console.error("❌ Sensor listener error:", e.message);
    }
  });
  console.log("👂 Watching /home/room1/sensor (battery + power + gas + humidity)");
}

// ── Watch Special Ignition Trigger ────────────────────────────
let lastIgnitionState = 0;

async function checkSpecialIgnition() {
  try {
    const ref = db.ref("/special/ignition");
    const snap = await ref.get();

    if (!snap.exists()) return;

    const value = Number(snap.val());

    // Trigger ONLY when 0 → 1
    if (value === 1 && lastIgnitionState !== 1) {
      console.log("🔥 Special Ignition Triggered!");

      const msg =
        `<b>🔥 IoTMesh — Emergency Ignition</b>\n` +
        `Special ignition triggered manually\n` +
        `Time: <code>${new Date().toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" })}</code>`;

      await saveAlertLog("IGNITION", msg, "critical", null);

      const subs = await getSubscribers();
      console.log(`📢 IGNITION: alerting ${subs.length} subscribers`);

      for (const id of subs) {
        await sendTelegram(id, msg);
        await new Promise(r => setTimeout(r, 300));
      }

      // Reset after trigger
      await ref.set(0);
    }

    lastIgnitionState = value;

  } catch (e) {
    console.error("❌ Ignition check error:", e.message);
  }
}

// ── Bot Command Listener (long polling) ──────────────────────
// Listens for incoming messages sent to the bot.
// Currently supported commands:
//   "lobby light" → toggles /home/room1/lights/lobby (0 ↔ 1)

let botUpdateOffset = 0;  // tracks last processed Telegram update ID

async function processBotMessage(chatId, text) {
  const cmd = text.trim().toLowerCase();

  if (cmd === "lobby light") {
    try {
      // Read current lobby light state from Firebase
      const snap = await db.ref("/home/room1/lights/lobby").get();
      const currentState = snap.exists() ? Number(snap.val()) : 0;
      const newState = currentState === 1 ? 0 : 1;  // toggle

      // Write new state to Firebase
      await db.ref("/home/room1/lights/lobby").set(newState);

      const stateLabel = newState === 1 ? "ON 💡" : "OFF 🌑";
      console.log(`💡 Lobby light toggled → ${stateLabel} (by chat ${chatId})`);

      await sendTelegram(
        chatId,
        `<b>💡 IoTMesh — Lobby Light</b>\nLobby light turned <b>${stateLabel}</b>\nTime: <code>${new Date().toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" })}</code>`
      );
    } catch (e) {
      console.error("❌ Lobby light toggle error:", e.message);
      await sendTelegram(chatId, "❌ Failed to toggle lobby light. Please try again.");
    }
    return;
  }

  // Unknown command — ignore silently (no spam reply)
  console.log(`💬 Unhandled bot message from ${chatId}: "${text}"`);
}

async function pollBotUpdates() {
  try {
    const res = await axios.get(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getUpdates`,
      { params: { offset: botUpdateOffset, timeout: 30 }, timeout: 35000 }
    );

    const updates = res.data?.result || [];
    for (const update of updates) {
      // Always advance offset so we don't re-process
      botUpdateOffset = update.update_id + 1;

      const msg = update.message;
      if (!msg || !msg.text) continue;   // ignore non-text updates

      const chatId = String(msg.chat.id);
      const text   = msg.text;

      console.log(`📨 Bot message from ${chatId}: "${text}"`);
      await processBotMessage(chatId, text);
    }
  } catch (e) {
    // Timeout errors are normal with long polling — just keep going
    if (e.code !== "ECONNABORTED" && e.code !== "ETIMEDOUT") {
      console.error("❌ Bot polling error:", e.message);
    }
  }

  // Schedule next poll immediately — creates a continuous loop
  setImmediate(pollBotUpdates);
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
      `<b>✅ IoTMesh Backend Online</b>\nAlert system running\nTime: <code>${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</code>`
    );
  }
  watchAlerts();

  // Watch battery & power via real-time Firebase listeners
  watchBatteryAndPower();

  setInterval(checkSpecialIgnition, 3000);

  setInterval(async () => {
    try {
      await axios.get(`https://iotmesh-telegram-alerts-service.onrender.com`);
      console.log("🔁 Self ping OK");
    } catch (e) {
      console.log("❌ Self ping failed");
    }
  }, 5 * 60 * 1000); // 5 min

  // Start weather prediction loop — runs every 10 minutes
  console.log("🌤️ Weather prediction started (every 10 min)");
  runWeatherPrediction();  // run once immediately on start
  setInterval(runWeatherPrediction, WEATHER_INTERVAL_MS);

  // Start bot message listener (long polling)
  console.log("🤖 Bot command listener started");
  pollBotUpdates();
})();