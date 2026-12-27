// ================================================================
//  IoTMesh — Render Backend (Node.js)
//  Reads Firebase alert flags → sends Telegram to all subscribers
//  Also serves OTA firmware upload API (GitHub Releases backed)
// ================================================================
require("dotenv").config();

const admin   = require("firebase-admin");
const axios   = require("axios");
const http    = require("http");
const express = require("express");
const cors    = require("cors");
const multer  = require("multer");
const path    = require("path");
const { parseVoiceCommand } = require("./voiceCommands");

// ── Config (Render env vars) ──────────────────────────────────
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const FIREBASE_URL = process.env.FIREBASE_URL;
const SERVICE_ACCOUNT = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}");

// ── IoTMesh CR / Voice STT config (Render env vars) ───────────
const STT_API_KEY   = process.env.STT_API_KEY || "";
const STT_API_URL   = process.env.STT_API_URL || "https://api.groq.com/openai/v1/audio/transcriptions";
const STT_MODEL     = process.env.STT_MODEL   || "whisper-large-v3-turbo";
const ROBOT_API_KEY = process.env.ROBOT_API_KEY || "";
const WLED_URL      = process.env.WLED_URL || "http://192.168.29.40";

// ── OTA / GitHub config (Render env vars) ────────────────────
// GITHUB_TOKEN   — PAT with `repo` scope
// GITHUB_OWNER   — GitHub username or org
// GITHUB_REPO    — firmware release repo name
// ALLOWED_ORIGIN — frontend URL for CORS (optional, defaults to *)
const GITHUB_TOKEN   = process.env.GITHUB_TOKEN   || "";
const GITHUB_OWNER   = process.env.GITHUB_OWNER   || "";
const GITHUB_REPO    = process.env.GITHUB_REPO    || "";
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";
const GITHUB_API     = "https://api.github.com";
// ── Firebase Admin ────────────────────────────────────────────
admin.initializeApp({
  credential: admin.credential.cert(SERVICE_ACCOUNT),
  databaseURL: FIREBASE_URL,
});
const db = admin.database();
// ── Alert config ──────────────────────────────────────────────
const ALERT_CFG = {
  GAS: { emoji: "🚨", title: "Gas Alert", msgFn: (v) => `High gas level: ${v} PPM (threshold: 300 PPM)` },
  DOOR: { emoji: "🚪", title: "Door Alert", msgFn: () => `Door has been opened` },
  POWER: { emoji: "⚡", title: "Power Alert", msgFn: (v) => `Power switched to ${v == 0 ? "Inverter 🔋" : "Grid 🔌"}` },
  BATT: { emoji: "🔋", title: "Battery Alert", msgFn: (v) => `Low battery: ${v}%` },
  IGNITION: { emoji: "🔥", title: "Ignition Fired", msgFn: () => `Admin triggered ignition sequence` },
  HUMIDITY: { emoji: "💧", title: "Humidity Alert", msgFn: (v) => `Humidity out of range: ${v}% (normal: 30–70%)` },
  WEATHER: { emoji: "🌦️", title: "Weather Update", msgFn: () => null },  // custom handler below
  TIMER: { emoji: "⏱️", title: "Timer Completed", msgFn: (v) => v || "Timer action executed" },
  SCHEDULE: { emoji: "⏰", title: "Schedule Executed", msgFn: (v) => v || "Scheduled routine triggered" },
};
// ── Thresholds for monitoring ──────────────────────────────────
const LOW_BATT_THRESHOLD = 20;   // %
const HIGH_GAS_THRESHOLD = 300;  // PPM
const HIGH_HUM_THRESHOLD = 70;   // %
const LOW_HUM_THRESHOLD = 30;   // %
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
    console.log(`[Telegram] Sent to ${chatId}`);
  } catch (e) {
    console.error(`[Telegram Error] ${chatId}: ${e.message}`);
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
    await db.ref("/home/alerts/logs").push({
      alert_type: type,                   // raw key: GAS, DOOR, POWER, BATT, IGNITION
      message: stripHtml(message),
      severity,
      sensor_value: sensorValue,
      room: "room1",
      acknowledged: false,
      timestamp: Date.now(),
    });
    console.log(`[AlertLog] Log saved: [${severity}] ${type}`);
  } catch (e) {
    console.error("[AlertLog Error] saveAlertLog failed:", e.message);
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
  console.log(`[Alert] ${type}: alerting ${subs.length} subscribers`);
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
  console.log(`[Weather] Weather broadcast to ${subs.length} subscribers: ${prediction}`);
  for (const id of subs) {
    await sendTelegram(id, msg);
    await new Promise(r => setTimeout(r, 300));
  }
}
async function runWeatherPrediction() {
  try {
    // Read latest pressure from Firebase live sensor path
    const snap = await db.ref("/home/sensor/pressure").get();
    if (!snap.exists()) {
      console.log("[Weather] No pressure data yet");
      return;
    }
    const pressure = parseFloat(snap.val());
    // Validate — BMP180 range is roughly 300–1100 hPa
    if (isNaN(pressure) || pressure < 800 || pressure > 1100) {
      console.log(`[Weather] Invalid pressure ${pressure}`);
      return;
    }
    // Push into circular buffer
    pressureBuf.push({ value: pressure, time: new Date().toISOString() });
    if (pressureBuf.length > WEATHER_BUF_SIZE) {
      pressureBuf.shift();   // remove oldest to keep size = 6
    }
    console.log(`[Weather] Pressure sample ${pressureBuf.length}/${WEATHER_BUF_SIZE} = ${pressure.toFixed(1)} hPa`);
    // Need full buffer before predicting
    if (pressureBuf.length < WEATHER_BUF_SIZE) {
      console.log(`[Weather] Filling buffer (${pressureBuf.length}/${WEATHER_BUF_SIZE})`);
      return;
    }
    const oldest = pressureBuf[0].value;
    const latest = pressureBuf[pressureBuf.length - 1].value;
    const trend = latest - oldest;
    const prediction = getPrediction(trend);
    console.log(`[Weather] Trend: ${trend >= 0 ? "+" : ""}${trend.toFixed(1)} hPa -> ${prediction}`);
    // Only broadcast if prediction changed
    if (prediction === lastPrediction) {
      console.log("[Weather] Same prediction, skipping broadcast");
      return;
    }
    lastPrediction = prediction;
    await broadcastWeather(trend, prediction);
    // Also write to Firebase so the frontend can display current weather
    await db.ref("/home/weather").set({
      trend: parseFloat(trend.toFixed(2)),
      prediction,
      latest_hpa: parseFloat(latest.toFixed(1)),
      oldest_hpa: parseFloat(oldest.toFixed(1)),
      samples: pressureBuf.length,
      updated_at: new Date().toISOString(),
      timestamp: admin.database.ServerValue.TIMESTAMP,
    });
    console.log("[Weather] Weather written to Firebase");
  } catch (e) {
    console.error("[Weather Error] Weather prediction error:", e.message);
  }
}
// ================================================================
//  Automation Engine
//  Reads rules from /home/automations, evaluates conditions
//  against live sensor data, and writes to /home/room1/controls.
//  Runs server-side so automations work 24/7 without a browser.
// ================================================================
// ── Device key → Firebase control path mapping ───────────────
function getFirebaseControlTarget(key) {
  // Room 1: light, fan, switch, fanspeed
  if (key === "room1Light") return { path: "/home/room1/controls", property: "light" };
  if (key === "room1Fan") return { path: "/home/room1/controls", property: "fan" };
  if (key === "room1Switch") return { path: "/home/room1/controls", property: "switch" };
  if (key === "room1FanSpeed") return { path: "/home/room1/controls", property: "fanspeed" };

  // Room 2: light, fan, switch, fanspeed
  if (key === "room2Light") return { path: "/home/room2/controls", property: "light" };
  if (key === "room2Fan") return { path: "/home/room2/controls", property: "fan" };
  if (key === "room2Switch") return { path: "/home/room2/controls", property: "switch" };
  if (key === "room2FanSpeed") return { path: "/home/room2/controls", property: "fanspeed" };

  // Room 3: light, fan, switch, fanspeed
  if (key === "room3Light") return { path: "/home/room3/controls", property: "light" };
  if (key === "room3Fan") return { path: "/home/room3/controls", property: "fan" };
  if (key === "room3Switch") return { path: "/home/room3/controls", property: "switch" };
  if (key === "room3FanSpeed") return { path: "/home/room3/controls", property: "fanspeed" };

  // Common Area: light, fan, fanspeed, refrigerator, tv
  if (key === "lobbyLight") return { path: "/home/commonarea/controls", property: "light" };
  if (key === "lobbyFan") return { path: "/home/commonarea/controls", property: "fan" };
  if (key === "lobbyFanSpeed") return { path: "/home/commonarea/controls", property: "fanspeed" };
  if (key === "refrigerator") return { path: "/home/commonarea/controls", property: "refrigerator" };
  if (key === "lobbyTV") return { path: "/home/commonarea/controls", property: "tv" };

  // Relay: relay1, relay2, relay3, relay4
  if (key === "relay1") return { path: "/home/relay/controls", property: "relay1" };
  if (key === "relay2") return { path: "/home/relay/controls", property: "relay2" };
  if (key === "relay3") return { path: "/home/relay/controls", property: "relay3" };
  if (key === "relay4") return { path: "/home/relay/controls", property: "relay4" };

  // Security / System modes
  if (key === "lock" || key === "motion" || key === "nightMode") {
    return { path: "/security/controls", property: key };
  }

  return { path: "/home/room1/controls", property: key };
}

const DEVICE_LABELS = {
  room1Light: "Room 1 Ceiling Light",
  room1Fan: "Room 1 Fan",
  room1Switch: "Room 1 Switch",
  room2Light: "Room 2 Ceiling Light",
  room2Fan: "Room 2 Fan",
  room2Switch: "Room 2 Switch",
  room3Light: "Room 3 Ceiling Light",
  room3Fan: "Room 3 Fan",
  room3Switch: "Room 3 Switch",
  lobbyLight: "Lobby Light",
  lobbyFan: "Lobby Fan",
  lobbyTV: "Living Room TV",
  refrigerator: "Refrigerator",
  relay1: "Relay 1",
  relay2: "Relay 2",
  relay3: "Relay 3",
  relay4: "Relay 4",
  lock: "Door Lock",
  motion: "Motion Sensor Alarm",
  nightMode: "Night Mode",
};

const SWITCH_COMMAND_TTL_MS = 15000;

function switchChannel(deviceKey) {
  if (!Object.prototype.hasOwnProperty.call(DEVICE_LABELS, deviceKey)) {
    throw new Error("Unknown switch " + deviceKey);
  }
  const { path, property } = getFirebaseControlTarget(deviceKey);
  const node = path.split("/").at(-2);
  return { node, property };
}

function createDeviceCommand(deviceKey, value, speed) {
  const { node, property } = switchChannel(deviceKey);
  const commandRef = db.ref(`/switchControl/${node}/commands/${property}`);
  const issuedAt = Date.now();
  const cmd = { id: commandRef.push().key, value: Boolean(value), issuedAt, expiresAt: issuedAt + SWITCH_COMMAND_TTL_MS };
  if (property === "fan" && typeof speed === "number" && Number.isInteger(speed) && speed >= 0 && speed <= 5) {
    cmd.speed = speed;
    cmd.value = speed > 0;
  }
  return cmd;
}

function confirmDeviceCommand(deviceKey, command, send) {
  const { node, property } = switchChannel(deviceKey);
  const ackRef = db.ref(`/switchControl/${node}/reports/${property}Ack`);
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timeout);
      ackRef.off("value", onReport);
      if (error) reject(error);
      else resolve();
    };
    const onReport = (snapshot) => {
      const ack = snapshot.val();
      if (ack?.commandId !== command.id) return;
      if (ack.outcome === "applied") finish();
      if (ack.outcome === "rejected") finish(new Error("Device rejected the command"));
    };
    // Allow a resumed scheduler to read an acknowledgment already in Firebase.
    const timeout = setTimeout(() => finish(new Error("No confirmation from device")),
      Math.max(2000, command.expiresAt - Date.now()));
    ackRef.on("value", onReport, finish);
    if (send && command.expiresAt > Date.now()) {
      db.ref(`/switchControl/${node}/commands/${property}`).set(command).catch(finish);
    }
  });
}

function setDeviceState(deviceKey, value, speed) {
  return confirmDeviceCommand(deviceKey, createDeviceCommand(deviceKey, value, speed), true);
}

// ── Execute parsed voice intent across IoTMesh devices ────────
async function executeParsedVoiceIntent(parsed, source = "robot") {
  const switchResults = [];
  if (parsed.matched && !parsed.blocked && Array.isArray(parsed.switches) && parsed.switches.length > 0) {
    await Promise.all(parsed.switches.map(async (sw) => {
      try {
        await setDeviceState(sw.device, sw.value, sw.speed);
        switchResults.push({ device: sw.device, value: sw.value, ok: true });
      } catch (err) {
        switchResults.push({ device: sw.device, value: sw.value, ok: false, error: err.message });
      }
    }));
  }

  // Persist last voice command for dashboard visibility
  try {
    await db.ref("/home/robot/cr/lastVoice").set({
      source,
      transcript: parsed.transcript,
      label: parsed.label,
      reply: parsed.reply,
      matched: parsed.matched,
      blocked: parsed.blocked,
      mood: parsed.mood,
      timestamp: Date.now(),
    });
  } catch (e) {
    console.warn("[VOICE] Failed to save lastVoice:", e.message);
  }

  const allSwitchesOk = switchResults.every((r) => r.ok);
  const ok = parsed.matched && !parsed.blocked && allSwitchesOk;
  let reply = parsed.reply;
  if (switchResults.length > 0 && !allSwitchesOk) {
    const failedCount = switchResults.filter((r) => !r.ok).length;
    reply = `${parsed.label} (${failedCount} unconf)`;
  }

  return {
    ok,
    matched: parsed.matched,
    blocked: parsed.blocked,
    transcript: parsed.transcript,
    label: parsed.label,
    reply,
    mood: parsed.blocked ? "angry" : (ok ? parsed.mood : (switchResults.length > 0 ? "warning" : parsed.mood)),
    switchResults,
    robotAction: parsed.robotAction || null,
    localActions: parsed.localActions || [],
  };
}

// ── Speech-to-Text via OpenAI-compatible Whisper API ──────────
async function transcribeWavBuffer(wavBuffer) {
  if (!STT_API_KEY) {
    const err = new Error("STT_API_KEY is not configured on backend");
    err.status = 503;
    throw err;
  }
  const form = new FormData();
  form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "command.wav");
  form.append("model", STT_MODEL);
  form.append("language", "en");
  form.append("response_format", "json");

  const resp = await fetch(STT_API_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${STT_API_KEY}` },
    body: form,
  });
  if (!resp.ok) {
    const detail = await resp.text();
    const err = new Error(`STT HTTP ${resp.status}: ${detail.slice(0, 160)}`);
    err.status = 502;
    throw err;
  }
  const data = await resp.json();
  return String(data.text || "").trim();
}

// ================================================================
//  Automation Engine
//  Reads rules from /home/automations, evaluates conditions
//  against live sensor data, and writes to Firebase control paths.
//  Runs server-side so automations work 24/7 without a browser.
// ================================================================
let automationRules = [];            // in-memory cache of rules
const automationsInFlight = new Set();
let lastAutomationActions = {};      // dedup: ruleId -> JSON of last-executed actions
let latestSensorSnapshot = null;     // latest sensor data for evaluation

// ── Watch automation rules from Firebase ─────────────────────
function watchAutomationRules() {
  db.ref("/home/automations").on("value", (snap) => {
    if (!snap.exists()) {
      automationRules = [];
      console.log("[Automations] No rules found");
      return;
    }
    const data = snap.val();
    const rules = Object.values(data).map((rule) => ({
      ...rule,
      conditions: rule.conditions
        ? (Array.isArray(rule.conditions) ? rule.conditions : Object.values(rule.conditions))
        : [],
      actions: rule.actions
        ? (Array.isArray(rule.actions) ? rule.actions : Object.values(rule.actions))
        : [],
    }));
    automationRules = rules;
    console.log(`[Automations] Loaded ${rules.length} rule(s)`);
    // Re-evaluate immediately with latest sensor data
    if (latestSensorSnapshot) {
      evaluateAutomations(latestSensorSnapshot);
    }
  });
  console.log("[Automations] Watching /home/automations");
}

// ── Evaluate a single condition against sensor data ──────────
function evalCondition(condition, sensor) {
  const raw = sensor[condition.sensor];
  if (raw === undefined || raw === null) return false;
  const sensorVal = (typeof raw === "boolean") ? raw : Number(raw);
  let targetVal;
  if (condition.value === "true") targetVal = true;
  else if (condition.value === "false") targetVal = false;
  else targetVal = Number(condition.value);
  switch (condition.operator) {
    case ">": return sensorVal > targetVal;
    case "<": return sensorVal < targetVal;
    case ">=": return sensorVal >= targetVal;
    case "<=": return sensorVal <= targetVal;
    case "==": return sensorVal == targetVal;
    case "!=": return sensorVal != targetVal;
    default: return false;
  }
}

// ── Evaluate all enabled rules and execute actions ───────────
async function evaluateAutomations(sensor) {
  for (const rule of automationRules) {
    if (automationsInFlight.has(rule.id)) continue;
    try {
      if (!rule.enabled) continue;
      if (!rule.conditions || rule.conditions.length === 0) continue;
      if (!rule.actions || rule.actions.length === 0) continue;
      const allMet = rule.conditions.every((c) => evalCondition(c, sensor));
      if (allMet) {
        const actionKey = JSON.stringify(rule.actions);
        if (lastAutomationActions[rule.id] === actionKey) continue;

        automationsInFlight.add(rule.id);
        lastAutomationActions[rule.id] = actionKey;
        const descList = [];
        let allConfirmed = true;
        for (const a of rule.actions) {
          const val = (a.action === "on");
          const devLabel = DEVICE_LABELS[a.device] || a.device;
          try {
            await setDeviceState(a.device, val);
            descList.push(`${devLabel} ${val ? "ON" : "OFF"}`);
          } catch (error) {
            allConfirmed = false;
            descList.push(`${devLabel}: no confirmation`);
            console.warn("[Automations]", error.message);
          }
        }
        const actionDesc = descList.join(", ");
        console.log(`[Automations] Automation fired: "${rule.name || rule.id}" -> ${actionDesc}`);
        
        // Send Telegram notification for automation trigger
        const time = new Date().toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" });
        const msg =
          `<b>🤖 IoTMesh — Automation Triggered</b>\n` +
          `Rule: <b>${rule.name || "Unnamed"}</b>\n` +
          `Actions: <code>${actionDesc}</code>\n` +
          `Time: <code>${time}</code>`;
        await saveAlertLog("AUTOMATION", msg, allConfirmed ? "info" : "warning", null);
        const subs = await getSubscribers();
        for (const id of subs) {
          await sendTelegram(id, msg);
          await new Promise(r => setTimeout(r, 300));
        }
      } else {
        // Conditions no longer met — clear dedup so rule can fire again next time
        if (lastAutomationActions[rule.id]) {
          delete lastAutomationActions[rule.id];
        }
      }
    } catch (e) {
      console.error(`[Automations Error] Automation error for rule "${rule.name || rule.id}":`, e.message);
    } finally {
      automationsInFlight.delete(rule.id);
    }
  }
}

// ================================================================
//  Timer & Scheduling Engine (Render 24/7 Execution)
//  Reads timers & schedules from /home/schedules.
//  Evaluates countdowns & recurring/one-time clock schedules.
//  Executes state changes and sends Telegram notifications.
// ================================================================
let activeSchedules = {};          // in-memory map: id -> scheduleItem
const schedulesInFlight = new Set();

function watchTimersAndSchedules() {
  db.ref("/home/schedules").on("value", (snap) => {
    if (!snap.exists()) {
      activeSchedules = {};
      console.log("[Scheduler] No schedules or timers configured in Firebase");
      return;
    }
    const val = snap.val() || {};
    activeSchedules = val;
    const total = Object.keys(val).length;
    const timersCount = Object.values(val).filter((s) => s.type === "timer" && s.status === "active").length;
    const schedCount = Object.values(val).filter((s) => s.type === "schedule" && s.enabled !== false).length;
    console.log(`[Scheduler] Loaded ${total} schedule entries (${timersCount} active timers, ${schedCount} active routines)`);
  });
  console.log("[Scheduler] Watching /home/schedules");
}

function dueScheduleKey(id, item, now) {
  if (!item?.device || item.enabled === false) return null;
  if (item.type === "timer") {
    return item.status === "active" && item.targetTimestamp && now >= item.targetTimestamp
      ? `timer_${item.targetTimestamp}` : null;
  }
  if (item.type !== "schedule" || item.enabled !== true || !item.time) return null;

  const istDate = new Date(new Date(now).toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const hhmm = `${String(istDate.getHours()).padStart(2, "0")}:${String(istDate.getMinutes()).padStart(2, "0")}`;
  if (item.time !== hhmm) return null;
  const date = `${istDate.getFullYear()}-${String(istDate.getMonth() + 1).padStart(2, "0")}-${String(istDate.getDate()).padStart(2, "0")}`;
  const weekday = istDate.getDay();
  let dayMatches;
  if (item.specificDate) dayMatches = item.specificDate === date;
  else if (Array.isArray(item.days) && item.days.length) dayMatches = item.days.includes(weekday);
  else if (item.repeatType === "weekdays") dayMatches = weekday >= 1 && weekday <= 5;
  else if (item.repeatType === "weekends") dayMatches = weekday === 0 || weekday === 6;
  else dayMatches = !item.repeatType || item.repeatType === "everyday" || item.repeatType === "once";
  return dayMatches ? `${id}_${date}_${hhmm}` : null;
}

async function executeDueSchedule(id, item, key, now) {
  const scheduleRef = db.ref(`/home/schedules/${id}`);
  let run = item.pendingRun;
  let send = false;
  if (!run) {
    run = {
      key,
      device: item.device,
      command: createDeviceCommand(item.device, item.action === "on"),
    };
    const claim = await scheduleRef.transaction((current) => {
      if (!current || current.pendingRun || current.lastRunKey === key ||
          current.device !== item.device || current.action !== item.action ||
          dueScheduleKey(id, current, now) !== key) return;
      return { ...current, pendingRun: run };
    });
    if (!claim.committed) return;
    send = true;
  }

  let confirmed = false;
  try {
    await confirmDeviceCommand(run.device, run.command, send);
    confirmed = true;
  } catch (error) {
    console.warn(`[Scheduler] ${id}: ${error.message}`);
  }

  const completion = await scheduleRef.transaction((current) => {
    if (current?.pendingRun?.command?.id !== run.command.id) return;
    const { pendingRun, ...next } = current;
    if (next.enabled === false || next.status === "cancelled") return next;
    next.lastRun = Date.now();
    next.lastRunKey = run.key;
    next.lastRunResult = confirmed ? "confirmed" : "unconfirmed";
    if (next.type === "timer" || next.repeatType === "once" || next.specificDate) {
      next.status = confirmed ? "completed" : "unconfirmed";
      next.enabled = false;
      if (confirmed) next.completedAt = next.lastRun;
    }
    return next;
  });

  if (!completion.committed) return;
  const final = completion.snapshot.val();
  if (final.lastRunKey !== run.key || final.notification === false) return;
  const isTimer = final.type === "timer";
  const kind = isTimer ? "Timer" : "Scheduled routine";
  const label = DEVICE_LABELS[run.device] || run.device;
  const requested = run.command.value ? "ON" : "OFF";
  const result = confirmed ? `${label} confirmed ${requested}` : `${label} did not confirm ${requested}`;
  const msg = `<b>IoTMesh · ${kind} ${confirmed ? "confirmed" : "unconfirmed"}</b>\n${final.name || id}\n${result}\n${nowIST()}`;
  await saveAlertLog(isTimer ? "TIMER" : "SCHEDULE", msg, confirmed ? "info" : "warning", null);
  for (const subscriber of await getSubscribers()) {
    await sendTelegram(subscriber, msg);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function checkTimersAndSchedules() {
  const now = Date.now();
  for (const [id, item] of Object.entries(activeSchedules)) {
    if (!item || schedulesInFlight.has(id)) continue;
    const key = dueScheduleKey(id, item, now);
    if (!item.pendingRun && (!key || item.lastRunKey === key)) continue;
    schedulesInFlight.add(id);
    executeDueSchedule(id, item, key, now)
      .catch((error) => console.error(`[Scheduler] ${id}: ${error.message}`))
      .finally(() => schedulesInFlight.delete(id));
  }
}

function watchAlerts() {
  const ref = db.ref("/home/alerts/flags");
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
      console.log(`[Alert] Cleared: ${type}`);
    }
  };
  ref.on("child_added", handle);
  ref.on("child_changed", handle);
  console.log("[Alerts] Watching /home/alerts/flags");
}
// ── Watch battery, power, gas & humidity from /home/sensor ──
// Single listener on the sensor path the ESP updates.
// Tracks previous values — alerts only fire on actual change.
let lastBatteryPercent = null;   // dedup battery alerts
let batteryAlertActive = false;  // tracks if low-batt flag is set
let gasAlertActive = false;  // tracks if high-gas flag is set
let humidityAlertActive = false; // tracks if humidity-out-of-range flag is set
function watchBatteryAndPower() {
  db.ref("/home/sensor").on("value", async (snap) => {
    try {
      if (!snap.exists()) return;
      const sensor = snap.val();
      // ── Automation engine: update snapshot & evaluate rules ──
      latestSensorSnapshot = sensor;
      evaluateAutomations(sensor);
      // ── Battery ──
      const percent = parseInt(sensor.batteryPercent);
      const voltage = sensor.batteryVoltage != null
        ? parseFloat(sensor.batteryVoltage).toFixed(1)
        : "—";
      if (!isNaN(percent) && percent !== lastBatteryPercent) {
        lastBatteryPercent = percent;
        if (percent <= LOW_BATT_THRESHOLD && !batteryAlertActive) {
          batteryAlertActive = true;
          await db.ref("/home/alerts/flags/BATT").set({
            active: true,
            value: percent,
            voltage,
            timestamp: Date.now()
          });
          console.log(`[Sensor] Low battery alert: ${percent}% | ${voltage}V`);
        } else if (percent > LOW_BATT_THRESHOLD && batteryAlertActive) {
          batteryAlertActive = false;
          await db.ref("/home/alerts/flags/BATT").set({
            active: false,
            value: percent,
            timestamp: Date.now()
          });
          console.log(`[Sensor] Battery recovered: ${percent}%`);
        }
      }
      // ── Power ──
      const power = parseInt(sensor.power);
      if (!isNaN(power)) {
        if (lastPowerState !== null && lastPowerState !== power) {
          await db.ref("/home/alerts/flags/POWER").set({
            active: true,
            value: power,
            timestamp: Date.now()
          });
          console.log(`[Sensor] Power switched: ${power === 1 ? "Grid" : "Inverter"}`);
          // Reset flag after 5s so sentState clears and next switch fires too
          setTimeout(async () => {
            try {
              await db.ref("/home/alerts/flags/POWER").set({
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
          await db.ref("/home/alerts/flags/GAS").set({
            active: true,
            value: Math.round(gas),
            timestamp: Date.now()
          });
          console.log(`[Sensor] High gas alert: ${gas.toFixed(1)} PPM`);
        } else if (gas <= HIGH_GAS_THRESHOLD && gasAlertActive) {
          gasAlertActive = false;
          await db.ref("/home/alerts/flags/GAS").set({
            active: false,
            value: Math.round(gas),
            timestamp: Date.now()
          });
          console.log(`[Sensor] Gas cleared: ${gas.toFixed(1)} PPM`);
        }
      }
      // ── Humidity ──
      const humidity = parseFloat(sensor.humidity);
      if (!isNaN(humidity)) {
        const outOfRange = humidity < LOW_HUM_THRESHOLD || humidity > HIGH_HUM_THRESHOLD;
        if (outOfRange && !humidityAlertActive) {
          humidityAlertActive = true;
          await db.ref("/home/alerts/flags/HUMIDITY").set({
            active: true,
            value: Math.round(humidity),
            timestamp: Date.now()
          });
          console.log(`[Sensor] Humidity out of range: ${humidity.toFixed(1)}%`);
        } else if (!outOfRange && humidityAlertActive) {
          humidityAlertActive = false;
          await db.ref("/home/alerts/flags/HUMIDITY").set({
            active: false,
            value: Math.round(humidity),
            timestamp: Date.now()
          });
          console.log(`[Sensor] Humidity recovered: ${humidity.toFixed(1)}%`);
        }
      }
    } catch (e) {
      console.error("[Sensor Error] Sensor listener error:", e.message);
    }
  });
  console.log("[Sensor] Watching /home/sensor (battery + power + gas + humidity + automations)");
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
      console.log("[Ignition] Special Ignition Triggered!");
      const msg =
        `<b>🔥 IoTMesh — Emergency Ignition</b>\n` +
        `Special ignition triggered manually\n` +
        `Time: <code>${new Date().toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" })}</code>`;
      await saveAlertLog("IGNITION", msg, "critical", null);
      const subs = await getSubscribers();
      console.log(`[Ignition] Alerting ${subs.length} subscribers`);
      for (const id of subs) {
        await sendTelegram(id, msg);
        await new Promise(r => setTimeout(r, 300));
      }
      // Reset after trigger
      await ref.set(0);
    }
    lastIgnitionState = value;
  } catch (e) {
    console.error("[Ignition Error] Ignition check error:", e.message);
  }
}
// ================================================================
//  Voice Command Listener (Telegram group → Firebase control)
//  ── Authorized group: VOICE_GROUP_ID env var (set on Render)
//  ── Commands sent by IFTTT or manually in IoTMesh voice group
//  ── Does NOT affect the alert broadcasting system above
// ================================================================
// Authorized voice-control group chat ID (set as Render env var)
// e.g.  VOICE_GROUP_ID=-1001234567890
// If not set, private DMs to the bot are still processed.
const VOICE_GROUP_ID = process.env.VOICE_GROUP_ID
  ? String(process.env.VOICE_GROUP_ID)
  : null;
// ── Helper: current IST time string ──────────────────────────
function nowIST() {
  return new Date().toLocaleTimeString("en-IN", {
    hour12: false,
    timeZone: "Asia/Kolkata",
  });
}
// Voice intents are handled by the shared parser in ./voiceCommands.js
// ── Process one incoming message (uses shared voiceCommands parser) ──
async function processVoiceCommand(chatId, senderName, text) {
  const normalized = text.trim().replace(/\s+/g, " ");
  const parsed = parseVoiceCommand(normalized, { wledBaseUrl: WLED_URL });
  if (!parsed.matched) {
    console.log(`[VOICE] No match from ${senderName} (${chatId}): "${normalized}"`);
    return;
  }
  console.log(`[VOICE] Matched: "${parsed.label}" - from ${senderName} (${chatId})`);
  try {
    const outcome = await executeParsedVoiceIntent(parsed, `telegram:${senderName}`);
    if (parsed.robotAction) {
      await db.ref("/home/robot/cr/commands/pending").set({
        id: db.ref("/home/robot/cr/commands").push().key,
        ...parsed.robotAction,
        createdAt: Date.now(),
      });
    }
    const statusLine = outcome.ok ? `<b>${outcome.reply}</b>` : `⚠️ ${outcome.reply}`;
    await sendTelegram(
      chatId,
      `<b>🤖 IoTMesh — Voice Control</b>\n${statusLine}\nTime: <code>${nowIST()}</code>`
    );
  } catch (e) {
    console.error(`[VOICE Error] Handler error for "${parsed.label}": ${e.message}`);
    await sendTelegram(chatId, `❌ Failed to execute: <b>${parsed.label}</b>. Please try again.`);
  }
}
// -- Long-polling loop -------------------------------------------
let botUpdateOffset = 0;     // tracks last processed Telegram update_id
let pollActive = false; // single-instance guard -- prevents overlap on Render redeploys
// Clears any registered webhook before starting long-polling.
// Webhook + getUpdates at the same time = 409 Conflict.
async function clearWebhook() {
  try {
    await axios.post(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/deleteWebhook`,
      { drop_pending_updates: false }
    );
    console.log("[VOICE] Webhook cleared -- long-polling ready");
  } catch (e) {
    console.error(`[VOICE] deleteWebhook failed (non-fatal): ${e.message}`);
  }
}
async function pollBotUpdates() {
  // Guard: prevent two concurrent getUpdates calls on fast Render redeploys
  if (pollActive) return;
  pollActive = true;
  try {
    const res = await axios.get(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getUpdates`,
      { params: { offset: botUpdateOffset, timeout: 30 }, timeout: 35000 }
    );
    const updates = res.data?.result || [];
    for (const update of updates) {
      // Advance offset first -- never re-process even if handler throws
      botUpdateOffset = update.update_id + 1;
      const msg = update.message;
      if (!msg || !msg.text) continue;
      const fromChatId = String(msg.chat.id);
      const chatType = msg.chat.type;
      const senderName = msg.from?.username
        ? `@${msg.from.username}`
        : (msg.from?.first_name || "unknown");
      const text = msg.text;
      // Authorization gate: only accept group msgs from VOICE_GROUP_ID; DMs always pass
      if (VOICE_GROUP_ID && chatType !== "private" && fromChatId !== VOICE_GROUP_ID) {
        console.log(`[VOICE] REJECTED from unauthorised chat ${fromChatId} (${chatType}): "${text}"`);
        continue;
      }
      console.log(`[VOICE] INCOMING | chat: ${fromChatId} (${chatType}) | from: ${senderName} | "${text}"`);
      await processVoiceCommand(fromChatId, senderName, text);
    }
  } catch (e) {
    const status = e.response?.status;
    if (e.code === "ECONNABORTED" || e.code === "ETIMEDOUT") {
      // Normal long-poll expiry -- loop silently
    } else if (status === 409) {
      // 409: old Render instance still alive with an open getUpdates session.
      // Back off 5 s and retry -- it will clear on its own.
      console.warn("[VOICE] 409 Conflict -- another session open, retrying in 5 s...");
      pollActive = false;
      setTimeout(pollBotUpdates, 5000);
      return;
    } else {
      console.error(`[VOICE] Polling error: ${e.message}`);
    }
  }
  pollActive = false;
  setImmediate(pollBotUpdates);
}
// ================================================================
//  Security OTP — Password Reset via Telegram
//  Listens for /security/otp requests from the Security page.
//  Generates a 6-digit code, writes it to Firebase, sends to admin.
// ================================================================
function watchSecurityOtp() {
  db.ref("/security/otp").on("value", async (snap) => {
    try {
      if (!snap.exists()) return;
      const data = snap.val();
      // Only process new requests
      if (data.requested !== true) return;
      // Generate 6-digit code
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const expiresAt = Date.now() + 5 * 60 * 1000; // 5 minutes
      console.log(`[Security] OTP requested for: ${data.targetKey || "unknown"}`);
      // Write code back to Firebase (frontend will read this to verify)
      await db.ref("/security/otp").set({
        code,
        expiresAt,
        requested: false,
        targetKey: data.targetKey || null,
        timestamp: Date.now(),
      });
      // Send to admin Telegram
      const adminSnap = await db.ref("/telegram/admin/chatId").get();
      if (adminSnap.exists()) {
        const adminChatId = adminSnap.val();
        const time = new Date().toLocaleTimeString("en-IN", {
          hour12: false,
          timeZone: "Asia/Kolkata",
        });
        const msg =
          `<b>🔐 IoTMesh — Security Code</b>\n` +
          `Your password reset code:\n` +
          `<code>  ${code}  </code>\n\n` +
          `⏰ Expires in <b>5 minutes</b>\n` +
          `⚠️ Do not share this code\n` +
          `Time: <code>${time}</code>`;
        await sendTelegram(adminChatId, msg);
        console.log(`[Security] OTP sent to admin: ${adminChatId}`);
      } else {
        console.error("[Security Error] OTP: No admin chat ID found");
      }
    } catch (e) {
      console.error("[Security Error] Security OTP error:", e.message);
    }
  });
  console.log("[Security] Watching /security/otp");
}
// ================================================================
//  OTA Firmware Upload API  (Express + Multer)
//  POST /api/firmware/upload  — upload .bin → GitHub Release → Firebase
//  GET  /api/firmware/latest  — proxy read of ota/latest from Firebase
//  GET  /health               — Render health check
// ================================================================
// ── Express setup ────────────────────────────────────────────
const app = express();
const allowedOrigins = [
  ALLOWED_ORIGIN,
  "http://localhost:8080",
  "http://localhost:3000",
  "http://localhost:5173",
  "http://127.0.0.1:8080"
];
app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.indexOf(origin) !== -1 || origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:")) {
      return callback(null, true);
    }
    callback(new Error("Not allowed by CORS"));
  },
  methods: ["GET", "POST", "OPTIONS"],
  credentials: true
}));
app.use(express.json());
// ── Multer: memory storage, 16 MB cap, .bin only ─────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 16 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() !== ".bin") {
      return cb(new Error("Only .bin firmware files are accepted"));
    }
    cb(null, true);
  },
});
// ── GitHub helpers ────────────────────────────────────────────
function githubHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...extra,
  };
}
async function createGitHubRelease({ tag, name, body }) {
  const res = await axios.post(
    `${GITHUB_API}/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases`,
    { tag_name: tag, target_commitish: "main", name, body, draft: false, prerelease: false },
    { headers: githubHeaders({ "Content-Type": "application/json" }) }
  );
  return res.data;
}
async function uploadReleaseAsset({ uploadUrl, fileName, fileBuffer }) {
  const cleanUrl = uploadUrl.replace(/\{.*\}$/, "");
  const res = await axios.post(
    `${cleanUrl}?name=${encodeURIComponent(fileName)}`,
    fileBuffer,
    {
      headers: githubHeaders({
        "Content-Type": "application/octet-stream",
        "Content-Length": fileBuffer.length,
      }),
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    }
  );
  return res.data;
}
// ── Firebase OTA write helpers ────────────────────────────────
async function writeOtaLatest({ version, firmwareUrl, board, releaseNotes, uploadedAt, fileName, fileSize, releaseUrl }) {
  await db.ref("ota/latest").set({
    version,
    firmware_url: firmwareUrl,
    board,
    release_notes: releaseNotes,
    uploaded_at: uploadedAt,
  });

  // Also write to legacy ota/current for backward compatibility with older ESP32 firmware
  await db.ref("ota/current").set({
    active:     true,
    version,
    url:        firmwareUrl,
    fileName,
    fileSize,
    timestamp:  uploadedAt,
    board,
    releaseUrl,
  });
}
async function pushOtaHistory({ fileName, fileSize, version, notes, board, uploadedAt, uploadedBy, firmwareUrl, status }) {
  const newRef = db.ref("ota/history").push();
  await newRef.set({ fileName, fileSize, version, notes, board, uploadedAt, uploadedBy, firmwareUrl, status });
  return newRef.key;
}
// ── Routes ────────────────────────────────────────────────────
// Health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "IoTMesh Backend", timestamp: Date.now() });
});
// Keep-alive root (Render ping compatibility)
app.get("/", (_req, res) => res.send("IoTMesh OK\n"));
// GET /api/firmware/latest — proxy Firebase ota/latest
app.get("/api/firmware/latest", async (_req, res) => {
  try {
    const snap = await db.ref("ota/latest").once("value");
    if (!snap.exists()) return res.status(404).json({ error: "No firmware deployed yet" });
    res.json({ success: true, data: snap.val() });
  } catch (err) {
    console.error("[OTA] GET /api/firmware/latest error:", err.message);
    res.status(500).json({ error: "Failed to read Firebase", detail: err.message });
  }
});

// Helper to print and return detailed GitHub API errors
function handleGitHubError(err, phase, res) {
  const status = err.response?.status || 502;
  const data = err.response?.data || null;
  const headers = err.response?.headers || null;
  const message = err.message;
  const stack = err.stack;

  console.error(`\n[GitHub API Error] Phase: ${phase}`);
  console.error(`- Status: ${status}`);
  console.error(`- Message: ${message}`);
  console.error("- Response Data:", JSON.stringify(data, null, 2));
  console.error("- Response Headers:", JSON.stringify(headers, null, 2));
  console.error(`- Stack Trace:\n${stack}\n`);

  return res.status(status === "N/A" || typeof status !== "number" ? 502 : status).json({
    error: `GitHub API error during ${phase}`,
    phase,
    message,
    status,
    data,
    headers,
    stack
  });
}

// POST /api/firmware/upload — validate → GitHub Release → Firebase
app.post("/api/firmware/upload", upload.single("file"), async (req, res) => {
  const startTime = Date.now();
  console.log("\n[OTA Upload] ── New request ───────────────────────────");
  // 1. Validate required fields
  const { version, board, notes = "", uploadedBy = "Unknown" } = req.body;
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  if (!version || !/^\d+\.\d+\.\d+$/.test(version.trim())) {
    return res.status(400).json({ error: "Invalid version format. Use semantic versioning (e.g. 2.1.0)" });
  }
  if (!board || !["ESP32", "ESP8266"].includes(board.trim())) {
    return res.status(400).json({ error: "Invalid board. Must be ESP32 or ESP8266" });
  }
  if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) {
    console.error("[OTA Upload] Missing GitHub env vars");
    return res.status(500).json({ error: "Server GitHub configuration missing" });
  }
  const cleanVersion = version.trim();
  const cleanBoard = board.trim();
  const cleanNotes = notes.trim();
  const fileName = req.file.originalname;
  const fileSize = req.file.size;
  const fileBuffer = req.file.buffer;
  const uploadedAt = Date.now();
  const releaseTag = `v${cleanVersion}-${cleanBoard.toLowerCase()}`;
  const releaseName = `IoTMesh Firmware v${cleanVersion} (${cleanBoard})`;
  console.log(`[OTA Upload] File: ${fileName} (${(fileSize / 1024).toFixed(1)} KB) | v${cleanVersion} | ${cleanBoard}`);
  
  // 2. Create GitHub Release
  let release;
  try {
    console.log(`[OTA Upload] Creating GitHub Release: ${releaseTag}`);
    release = await createGitHubRelease({
      tag: releaseTag,
      name: releaseName,
      body: cleanNotes || `IoTMesh firmware ${cleanVersion} for ${cleanBoard}`,
    });
    console.log(`[OTA Upload] Release created: ${release.html_url}`);
  } catch (err) {
    if (err.response?.status === 422) {
      // Tag already exists — fetch the existing release
      try {
        console.log(`[OTA Upload] Tag ${releaseTag} already exists, fetching release...`);
        const existing = await axios.get(
          `${GITHUB_API}/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tags/${releaseTag}`,
          { headers: githubHeaders() }
        );
        release = existing.data;
        console.log(`[OTA Upload] Existing release fetched: ${release.html_url}`);
      } catch (fetchErr) {
        return handleGitHubError(fetchErr, "fetching existing GitHub release", res);
      }
    } else {
      return handleGitHubError(err, "creating GitHub release", res);
    }
  }
  
  // 3. Upload .bin as release asset
  let asset;
  try {
    console.log(`[OTA Upload] Uploading ${fileName} to release...`);
    asset = await uploadReleaseAsset({ uploadUrl: release.upload_url, fileName, fileBuffer });
    console.log(`[OTA Upload] Asset URL: ${asset.browser_download_url}`);
  } catch (err) {
    return handleGitHubError(err, "uploading release asset to GitHub", res);
  }
  const firmwareUrl = asset.browser_download_url;
  // 4. Write ota/latest & ota/current to Firebase
  try {
    await writeOtaLatest({
      version: cleanVersion,
      firmwareUrl,
      board: cleanBoard,
      releaseNotes: cleanNotes,
      uploadedAt,
      fileName,
      fileSize,
      releaseUrl: release.html_url
    });
    console.log("[OTA Upload] ota/latest & ota/current written to Firebase");
  } catch (err) {
    console.error("[OTA Upload] Firebase write failed:", err.message);
    return res.status(207).json({ warning: "Uploaded to GitHub but Firebase update failed", firmwareUrl, version: cleanVersion, detail: err.message });
  }
  // 5. Push history record (non-fatal)
  let historyId;
  try {
    historyId = await pushOtaHistory({ fileName, fileSize, version: cleanVersion, notes: cleanNotes, board: cleanBoard, uploadedAt, uploadedBy, firmwareUrl, status: "deployed" });
  } catch (err) {
    console.warn("[OTA Upload] History push failed (non-fatal):", err.message);
  }
  console.log(`[OTA Upload] Done in ${Date.now() - startTime}ms\n`);
  return res.status(200).json({
    success: true, version: cleanVersion, board: cleanBoard, firmwareUrl,
    releaseUrl: release.html_url, releaseTag, fileName, fileSize,
    notes: cleanNotes, uploadedAt, historyId: historyId || null,
  });
});
// ── Auth helper for ESP32 robot endpoints ─────────────────────
function checkRobotKey(req, res, next) {
  if (!ROBOT_API_KEY) return next();
  const supplied = req.header("x-robot-key") || "";
  if (supplied !== ROBOT_API_KEY) {
    return res.status(401).json({ ok: false, error: "Invalid robot key" });
  }
  return next();
}

// Allow /api/voice/text from robot (X-Robot-Key) or signed-in Firebase web user (Bearer token)
async function checkVoiceTextAuth(req, res, next) {
  if (!ROBOT_API_KEY) return next();
  if (req.header("x-robot-key") === ROBOT_API_KEY) return next();
  const authHeader = req.header("authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    try {
      await admin.auth().verifyIdToken(authHeader.slice(7));
      return next();
    } catch {
      return res.status(401).json({ ok: false, error: "Invalid auth token" });
    }
  }
  return res.status(401).json({ ok: false, error: "Unauthorized" });
}

// POST /api/voice/command — raw WAV audio from ESP32 INMP441 -> STT -> IoTMesh control
app.post(
  "/api/voice/command",
  checkRobotKey,
  express.raw({ type: ["audio/wav", "application/octet-stream"], limit: "2mb" }),
  async (req, res) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length < 100) {
        return res.status(400).json({ ok: false, error: "Empty audio payload" });
      }
      const transcript = await transcribeWavBuffer(req.body);
      const parsed = parseVoiceCommand(transcript, { wledBaseUrl: WLED_URL });
      const outcome = await executeParsedVoiceIntent(parsed, req.header("x-robot-id") || "cr");
      return res.json(outcome);
    } catch (err) {
      console.error("[VOICE API]", err.message);
      return res.status(err.status || 500).json({ ok: false, error: err.message, mood: "warning" });
    }
  }
);

// POST /api/voice/text — typed or simulated voice command (testing + dashboard)
app.post("/api/voice/text", checkVoiceTextAuth, async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    const source = String(req.body?.source || "api").slice(0, 40);
    if (!text) return res.status(400).json({ ok: false, error: "Missing text" });
    const parsed = parseVoiceCommand(text, { wledBaseUrl: WLED_URL });
    const outcome = await executeParsedVoiceIntent(parsed, source);
    // If triggered from dashboard/API (not robot itself), queue robotAction for robot poll pickup
    if (outcome.robotAction && !source.startsWith("robot")) {
      await db.ref("/home/robot/cr/commands/pending").set({
        id: db.ref("/home/robot/cr/commands").push().key,
        ...outcome.robotAction,
        createdAt: Date.now(),
      });
    }
    return res.json(outcome);
  } catch (err) {
    console.error("[VOICE TEXT API]", err.message);
    return res.status(500).json({ ok: false, error: err.message, mood: "warning" });
  }
});

// POST /api/robot/cr/telemetry — ESP32 robot heartbeat + pops pending command atomically
app.post("/api/robot/cr/telemetry", checkRobotKey, async (req, res) => {
  try {
    const body = req.body || {};
    const now = Date.now();
    await db.ref("/home/robot/cr/status").set({
      online: true,
      id: String(body.id || "cr"),
      fw: String(body.fw || ""),
      mode: String(body.mode || "idle"),
      move: String(body.move || "stop"),
      mood: String(body.mood || "normal"),
      ip: String(body.ip || ""),
      rssi: Number.isFinite(Number(body.rssi)) ? Number(body.rssi) : null,
      uptime: Number.isFinite(Number(body.uptime)) ? Number(body.uptime) : 0,
      freeHeap: Number.isFinite(Number(body.freeHeap)) ? Number(body.freeHeap) : 0,
      frontObstacle: Boolean(body.frontObstacle),
      backObstacle: Boolean(body.backObstacle),
      edgeDetected: Boolean(body.edgeDetected),
      lastTranscript: String(body.lastTranscript || ""),
      lastReply: String(body.lastReply || ""),
      serverTimestamp: admin.database.ServerValue.TIMESTAMP,
      lastSeenEpoch: Math.floor(now / 1000),
    });

    // Atomically dequeue one pending command for the robot
    let captured = null;
    const pendingRef = db.ref("/home/robot/cr/commands/pending");
    const tx = await pendingRef.transaction((current) => {
      captured = current || null;
      return current ? null : current;
    });
    const command = tx.committed ? captured : null;

    return res.json({ ok: true, command });
  } catch (err) {
    console.error("[Robot Telemetry]", err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Global multer error handler
app.use((err, _req, res, _next) => {
  console.error("[Server Error]", err.message);
  if (err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "File too large. Max 16 MB." });
  res.status(400).json({ error: err.message || "Unexpected error" });
});
// ── Keep-alive HTTP (Render requires a port) ──────────────────
app.listen(process.env.PORT || 3000, () => {
  console.log(`HTTP server listening on port ${process.env.PORT || 3000}`);
});
// ── Startup ───────────────────────────────────────────────────
(async () => {
  console.log("[System] IoTMesh backend starting...");
  const adminSnap = await db.ref("/telegram/admin/chatId").get();
  if (adminSnap.exists()) {
    await sendTelegram(adminSnap.val(),
      `<b>✅ IoTMesh Backend Online</b>\nAlert system running\nTime: <code>${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</code>`
    );
  }
  watchAlerts();
  // Watch battery & power via real-time Firebase listeners
  watchBatteryAndPower();
  // Watch automation rules from Firebase and evaluate on sensor changes
  watchAutomationRules();
  // Watch timers and schedules from Firebase and execute 24/7 on Render
  watchTimersAndSchedules();
  setInterval(checkTimersAndSchedules, 1000);
  // Watch security OTP requests
  watchSecurityOtp();
  setInterval(checkSpecialIgnition, 3000);
  setInterval(async () => {
    try {
      await axios.get(`https://iotmesh-telegram-alerts-service.onrender.com`);
      console.log("[System] Self ping OK");
    } catch (e) {
      console.log("[System] Self ping failed");
    }
  }, 5 * 60 * 1000); // 5 min
  // Start weather prediction loop — runs every 10 minutes
  console.log("[Weather] Weather prediction started (every 10 min)");
  runWeatherPrediction();  // run once immediately on start
  setInterval(runWeatherPrediction, WEATHER_INTERVAL_MS);
  // Start bot message listener (long polling)
  console.log("[Bot] Bot command listener started");
  pollBotUpdates();
})();