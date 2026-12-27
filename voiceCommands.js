// ================================================================
//  IoTMesh — Shared Voice Command Parser (Robot + Telegram)
//  Pure module with zero network/Firebase dependencies.
// ================================================================

const ALL_NON_SECURITY_DEVICES = [
  "room1Light", "room1Switch", "room1Fan",
  "room2Light", "room2Switch", "room2Fan",
  "room3Light", "room3Switch", "room3Fan",
  "lobbyLight", "lobbyFan", "lobbyTV", "refrigerator",
  "relay1", "relay2", "relay3", "relay4",
];

const ALL_LIGHT_DEVICES = [
  "room1Light", "room2Light", "room3Light", "lobbyLight",
];

const WLED_COLORS = {
  red: [255, 0, 0],
  green: [0, 255, 0],
  blue: [0, 100, 255],
  white: [255, 255, 255],
  warm: [255, 180, 90],
  orange: [255, 122, 0],
  yellow: [255, 220, 0],
  purple: [160, 32, 240],
  pink: [255, 64, 160],
  cyan: [0, 220, 255],
};

function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\w\s%]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function detectPowerAction(t) {
  const wantsOff =
    /\b(turn\s+off|switch\s+off|power\s+off|shut\s+down|shut\s+off|disable|off)\b/.test(t);
  const wantsOn =
    /\b(turn\s+on|switch\s+on|power\s+on|enable|on)\b/.test(t);
  if (wantsOff && !wantsOn) return false;
  if (wantsOn && !wantsOff) return true;
  // When both appear (rare), use whichever appears last
  const offIdx = Math.max(t.lastIndexOf(" off"), t.startsWith("off") ? 0 : -1);
  const onIdx = Math.max(t.lastIndexOf(" on"), t.startsWith("on") ? 0 : -1);
  if (offIdx > onIdx) return false;
  if (onIdx > offIdx) return true;
  return null;
}

function detectFanSpeed(t) {
  if (/\b(high|max|maximum|full|fast|speed\s*3|three)\b/.test(t)) return 3;
  if (/\b(medium|med|mid|half|speed\s*2|two)\b/.test(t)) return 2;
  if (/\b(low|slow|speed\s*1|one)\b/.test(t)) return 1;
  if (/\b(speed\s*0|zero)\b/.test(t)) return 0;
  return null;
}

function detectRoom(t) {
  if (/\b(room\s*1|room\s*one|bedroom\s*1|first\s+room)\b/.test(t)) return "room1";
  if (/\b(room\s*2|room\s*two|bedroom\s*2|second\s+room)\b/.test(t)) return "room2";
  if (/\b(room\s*3|room\s*three|bedroom\s*3|third\s+room|guest\s+room)\b/.test(t)) return "room3";
  if (/\b(lobby|porch|living\s*room|common|hall)\b/.test(t)) return "lobby";
  return null;
}

function roomLabel(prefix) {
  if (prefix === "room1") return "Room 1";
  if (prefix === "room2") return "Room 2";
  if (prefix === "room3") return "Room 3";
  return "Lobby";
}

function emptyResult(rawText) {
  return {
    matched: false,
    blocked: false,
    transcript: rawText,
    label: "",
    reply: "Not understood",
    mood: "disoriented",
    switches: [],
    robotAction: null,
    localActions: [],
  };
}

function makeWledAction(wledBaseUrl, body) {
  const base = String(wledBaseUrl || "http://192.168.29.40").replace(/\/+$/, "");
  return { type: "wled", url: `${base}/json/state`, body };
}

/**
 * Parse natural spoken or typed command into safe IoTMesh actions.
 * @param {string} rawText
 * @param {{ wledBaseUrl?: string }} [options]
 */
function parseVoiceCommand(rawText, options = {}) {
  const wledBaseUrl = options.wledBaseUrl || "http://192.168.29.40";
  const t = normalize(rawText);
  if (!t) {
    return { ...emptyResult(""), reply: "No speech" };
  }

  // ── 1. Safety guardrail: never unlock door / disarm night mode by voice ──
  if (
    (/\b(unlock|open)\b/.test(t) && /\b(door|lock)\b/.test(t)) ||
    (/\b(off|disable|disarm|stop)\b/.test(t) && /\b(night\s*mode|alarm)\b/.test(t))
  ) {
    return {
      ...emptyResult(rawText),
      matched: true,
      blocked: true,
      label: "Security Lock Protected",
      reply: "PIN required for lock",
      mood: "angry",
    };
  }

  // ── 2. Global "turn everything off" / "all lights off" ──────────────────
  if (/\b(turn\s+everything\s+off|everything\s+off|all\s+off|all\s+devices\s+off|all\s+appliances\s+off|turn\s+off\s+all|turn\s+off\s+everything)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "All Appliances OFF",
      reply: "All OFF",
      mood: "sleepy",
      switches: ALL_NON_SECURITY_DEVICES.map((device) => ({ device, value: false })),
      localActions: [makeWledAction(wledBaseUrl, { on: false })],
    };
  }

  if (/\b(all\s+lights?\s+off|lights?\s+all\s+off)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "All Lights OFF",
      reply: "All lights OFF",
      mood: "sleepy",
      switches: ALL_LIGHT_DEVICES.map((device) => ({ device, value: false })),
      localActions: [makeWledAction(wledBaseUrl, { on: false })],
    };
  }

  if (/\b(all\s+lights?\s+on)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "All Lights ON",
      reply: "All lights ON",
      mood: "happy",
      switches: ALL_LIGHT_DEVICES.map((device) => ({ device, value: true })),
    };
  }

  // ── 3. Greetings & Mood / Expression commands ───────────────────────────
  if (/^(hi|hello|hey|hey\s+robot|hello\s+robot|hi\s+iotmesh|hello\s+iotmesh)$/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "Greeting",
      reply: "Hello!",
      mood: "excited",
    };
  }
  if (/\b(be\s+happy|smile|good\s+robot|good\s+job)\b/.test(t)) {
    return { ...emptyResult(rawText), matched: true, label: "Mood Happy", reply: "Happy!", mood: "happy", robotAction: { type: "mood", value: "happy", durationMs: 4000 } };
  }
  if (/\b(wink)\b/.test(t)) {
    return { ...emptyResult(rawText), matched: true, label: "Mood Wink", reply: "Wink!", mood: "wink_left", robotAction: { type: "mood", value: "wink_left", durationMs: 2500 } };
  }
  if (/\b(go\s+to\s+sleep|sleep\s+mode|sleepy|nap)\b/.test(t)) {
    return { ...emptyResult(rawText), matched: true, label: "Sleep Mode", reply: "Sleepy...", mood: "sleepy", robotAction: { type: "stop", value: "stop" } };
  }

  // ── 4. Robot movement & mode commands ───────────────────────────────────
  if (/\b(auto\s*mode|wander|patrol|roam)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "Auto Mode",
      reply: "Auto mode ON",
      mood: "excited",
      robotAction: { type: "mode", value: "auto" },
    };
  }
  if (/\b(manual\s*mode|standby|idle\s*mode)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "Manual Mode",
      reply: "Manual mode",
      mood: "normal",
      robotAction: { type: "mode", value: "idle" },
    };
  }
  if (/\b(stop|halt|freeze|brake)\b/.test(t) && !/\b(fan|light|tv|relay|fridge|refrigerator|led)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "Robot Stop",
      reply: "Stopped",
      mood: "normal",
      robotAction: { type: "stop", value: "stop" },
    };
  }
  if (/\b(move\s+forward|go\s+forward|come\s+here|drive\s+forward|forward)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "Robot Forward",
      reply: "Moving forward",
      mood: "focused",
      robotAction: { type: "move", value: "forward", durationMs: 1100 },
    };
  }
  if (/\b(move\s+back|go\s+back|backward|backwards|reverse)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "Robot Backward",
      reply: "Moving back",
      mood: "look_down",
      robotAction: { type: "move", value: "backward", durationMs: 1000 },
    };
  }
  if (/\b(turn\s+left|go\s+left|left)\b/.test(t) && !/\b(light|fan|relay|led)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "Robot Left",
      reply: "Turning left",
      mood: "left_signal",
      robotAction: { type: "move", value: "left", durationMs: 520 },
    };
  }
  if (/\b(turn\s+right|go\s+right|right)\b/.test(t) && !/\b(light|fan|relay|led)\b/.test(t)) {
    return {
      ...emptyResult(rawText),
      matched: true,
      label: "Robot Right",
      reply: "Turning right",
      mood: "right_signal",
      robotAction: { type: "move", value: "right", durationMs: 520 },
    };
  }

  // ── 5. WLED Pixel LED Strip (executed by robot over local LAN) ──────────
  if (/\b(wled|pixel\s+led|led\s+strip|strip|leds?)\b/.test(t)) {
    const power = detectPowerAction(t);
    const body = {};
    const colorName = Object.keys(WLED_COLORS).find((c) => new RegExp(`\\b${c}\\b`).test(t));
    const briMatch = t.match(/\b(?:brightness|bri|dim\s+to)\s*(\d{1,3})\s*%?\b/);

    if (colorName) {
      body.on = true;
      body.seg = [{ id: 0, col: [WLED_COLORS[colorName]] }];
    }
    if (briMatch) {
      const pct = Math.max(1, Math.min(100, Number(briMatch[1])));
      body.on = true;
      body.bri = Math.round((pct / 100) * 255);
    }
    if (power === false) {
      return {
        ...emptyResult(rawText),
        matched: true,
        label: "Pixel LED OFF",
        reply: "LED strip OFF",
        mood: "sleepy",
        localActions: [makeWledAction(wledBaseUrl, { on: false })],
      };
    }
    if (Object.keys(body).length === 0 && power === true) {
      body.on = true;
    }
    if (Object.keys(body).length > 0) {
      const desc = colorName ? `LED ${colorName}` : briMatch ? `LED ${briMatch[1]}%` : "LED strip ON";
      return {
        ...emptyResult(rawText),
        matched: true,
        label: desc,
        reply: desc,
        mood: "happy",
        localActions: [makeWledAction(wledBaseUrl, body)],
      };
    }
  }

  // ── 6. Relay bank (relay 1–4) ───────────────────────────────────────────
  const relayMatch = t.match(/\brelay\s*([1-4]|one|two|three|four)\b/);
  if (relayMatch) {
    const wordMap = { one: "1", two: "2", three: "3", four: "4" };
    const idx = wordMap[relayMatch[1]] || relayMatch[1];
    const power = detectPowerAction(t);
    if (power !== null) {
      const device = `relay${idx}`;
      return {
        ...emptyResult(rawText),
        matched: true,
        label: `Relay ${idx} ${power ? "ON" : "OFF"}`,
        reply: `Relay ${idx} ${power ? "ON" : "OFF"}`,
        mood: power ? "happy" : "normal",
        switches: [{ device, value: power }],
      };
    }
  }

  // ── 7. TV & Refrigerator ────────────────────────────────────────────────
  if (/\b(tv|television)\b/.test(t)) {
    const power = detectPowerAction(t);
    if (power !== null) {
      return {
        ...emptyResult(rawText),
        matched: true,
        label: `Lobby TV ${power ? "ON" : "OFF"}`,
        reply: `TV ${power ? "ON" : "OFF"}`,
        mood: power ? "happy" : "normal",
        switches: [{ device: "lobbyTV", value: power }],
      };
    }
  }

  if (/\b(fridge|refrigerator)\b/.test(t)) {
    const power = detectPowerAction(t);
    if (power !== null) {
      return {
        ...emptyResult(rawText),
        matched: true,
        label: `Refrigerator ${power ? "ON" : "OFF"}`,
        reply: `Fridge ${power ? "ON" : "OFF"}`,
        mood: power ? "happy" : "normal",
        switches: [{ device: "refrigerator", value: power }],
      };
    }
  }

  // ── 8. Room & Lobby Fan / Light / Switch ────────────────────────────────
  const room = detectRoom(t) || "lobby";
  const power = detectPowerAction(t);

  if (/\bfan\b/.test(t)) {
    const speed = detectFanSpeed(t);
    const device = `${room}Fan`;
    if (power === false || speed === 0) {
      return {
        ...emptyResult(rawText),
        matched: true,
        label: `${roomLabel(room)} Fan OFF`,
        reply: `${roomLabel(room)} fan OFF`,
        mood: "normal",
        switches: [{ device, value: false, speed: 0 }],
      };
    }
    if (speed !== null) {
      return {
        ...emptyResult(rawText),
        matched: true,
        label: `${roomLabel(room)} Fan Speed ${speed}`,
        reply: `${roomLabel(room)} fan ${speed}`,
        mood: "happy",
        switches: [{ device, value: true, speed }],
      };
    }
    if (power === true) {
      return {
        ...emptyResult(rawText),
        matched: true,
        label: `${roomLabel(room)} Fan ON`,
        reply: `${roomLabel(room)} fan ON`,
        mood: "happy",
        switches: [{ device, value: true }],
      };
    }
  }

  if (/\b(light|lights|lamp|bulb)\b/.test(t) && power !== null) {
    const device = `${room}Light`;
    return {
      ...emptyResult(rawText),
      matched: true,
      label: `${roomLabel(room)} Light ${power ? "ON" : "OFF"}`,
      reply: `${roomLabel(room)} light ${power ? "ON" : "OFF"}`,
      mood: power ? "happy" : "normal",
      switches: [{ device, value: power }],
    };
  }

  if (/\bswitch\b/.test(t) && power !== null) {
    const switchRoom = room === "lobby" ? "room1" : room;
    const device = `${switchRoom}Switch`;
    return {
      ...emptyResult(rawText),
      matched: true,
      label: `${roomLabel(switchRoom)} Switch ${power ? "ON" : "OFF"}`,
      reply: `${roomLabel(switchRoom)} sw ${power ? "ON" : "OFF"}`,
      mood: power ? "happy" : "normal",
      switches: [{ device, value: power }],
    };
  }

  return emptyResult(rawText);
}

module.exports = {
  ALL_NON_SECURITY_DEVICES,
  ALL_LIGHT_DEVICES,
  WLED_COLORS,
  parseVoiceCommand,
};
