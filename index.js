// ================================================================
//  IoTMesh — ESP8266  (Telegram-free, cloud-backend version)
//  - Reads sensor packet from Arduino Nano via SoftwareSerial
//  - Sends relay commands back to Arduino
//  - Pushes live data + history to Firebase
//  - Alert detection: writes alert flags to Firebase only
//    (Telegram is handled by the Render backend, not here)
// ================================================================
console.log("🚀 IoTMesh backend starting...");
#include <ESP8266WiFi.h>
#include <FirebaseESP8266.h>
#include <SoftwareSerial.h>
#include <WiFiServer.h>

// ── Telnet debug ──────────────────────────────────────────────
WiFiServer telnetServer(23);
WiFiClient telnetClient;
#define LOG(msg) telnetLog(msg)

void telnetLog(const String &msg) {
  Serial.println(msg);
  if (telnetClient && telnetClient.connected())
    telnetClient.println(msg);
}
void telnetLog(const IPAddress &ip) { telnetLog(ip.toString()); }

// ── Serial2 (RX=D6, TX=D7) ───────────────────────────────────
#define RX_PIN D6
#define TX_PIN D7
SoftwareSerial Serial2(RX_PIN, TX_PIN);

// ── WiFi ─────────────────────────────────────────────────────
#define WIFI_SSID "BAJPAI_2.4Ghz"
#define WIFI_PASS "44444422"

// ── Firebase ─────────────────────────────────────────────────
#define FIREBASE_HOST "iotmesh-4123-default-rtdb.firebaseio.com"
#define FIREBASE_AUTH "test123"
FirebaseData fb;

const String LIVE_PATH    = "/home/room1/sensor";
const String CONTROL_PATH = "/home/room1/controls";
const String HISTORY_PATH = "/home/room1/history/h24";
const String ALERT_PATH   = "/home/room1/alerts/flags";   // backend reads this

// ── Output pins ───────────────────────────────────────────────
#define PIN_LIGHT  D1
#define PIN_FAN    D2
#define PIN_FRIDGE D3
#define PIN_TV     D5
#define PIN_LED    D4

// ── Sensor globals ────────────────────────────────────────────
float tDHT = 0, tBMP = 0, hum = 0, pVal = 0, mqVal = 0;
float battV = 0;
int   battP = 0, powerPin = -1, doorPin = 0;
int   hr = 0, mn = 0, sc = 0, dy = 0, mo = 0, yr = 0;

// ── Alert state (ESP-side dedup — no Telegram here) ───────────
bool  gasAlert  = false;
bool  doorAlert = false;
bool  battAlert = false;
int   lastPower = -1;

unsigned long lastGasTime  = 0;
unsigned long lastDoorTime = 0;
unsigned long lastPowTime  = 0;
unsigned long lastBattTime = 0;
const unsigned long COOLDOWN   = 60000UL;
const unsigned long HISTORY_MS = 60000UL;
unsigned long lastHistoryMs    = 0;

// ── Helpers ───────────────────────────────────────────────────
String timeStr() {
  char buf[20];
  snprintf(buf, sizeof(buf), "%02d:%02d:%02d %02d-%02d-%d",
           hr, mn, sc, dy, mo, yr);
  return String(buf);
}

// ── Send command to Arduino LCD ───────────────────────────────
void notifyArduino(const char *type, const char *line1, const char *line2 = "") {
  String cmd = "[";
  cmd += type; cmd += ":"; cmd += line1;
  if (line2[0] != '\0') { cmd += "|"; cmd += line2; }
  cmd += "]";
  Serial2.println(cmd);
  LOG("📟 Arduino: " + cmd);
}

void clearArduino() { Serial2.println("[CLEAR:]"); }

// ── Write alert flag to Firebase (backend reads + sends Telegram) ──
// Path: /home/room1/alerts/flags/{type}
// Fields: active (bool), value, timestamp (server), time (string)
void setAlertFlag(const String &type, bool active, float value = -1) {
  String path = ALERT_PATH + "/" + type;
  FirebaseJson json;
  json.set("active",           active);
  json.set("value",            value);
  json.set("time",             timeStr());
  json.set("timestamp/.sv",    "timestamp");

  if (Firebase.setJSON(fb, path, json)) {
    LOG((active ? "🚨 Flag SET: " : "✅ Flag CLEAR: ") + type);
  } else {
    LOG("❌ Flag write failed: " + fb.errorReason());
  }
  yield();
}

// ── Also log to alerts/logs (append, never overwrite) ─────────
void pushAlertLog(const String &type, const String &message, float value) {
  String severity = "info";
  if (type == "GAS" || type == "IGNITION") severity = "critical";
  else if (type == "DOOR" || type == "BATT") severity = "warning";

  FirebaseJson json;
  json.set("alert_type",    type);
  json.set("message",       message);
  json.set("sensor_value",  value);
  json.set("severity",      severity);
  json.set("timestamp/.sv", "timestamp");
  json.set("time",          timeStr());

  if (!Firebase.pushJSON(fb, "/home/room1/alerts/logs", json)) {
    LOG("❌ Log push failed: " + fb.errorReason());
  }
  yield();
}

// ── Parse sensor packet from Arduino ─────────────────────────
// Format: <h;m;s;d;mo;y;tDHT;hum;tBMP;pres;mq;power;door;battV;battP>\n
void parseSensorData(String data) {
  String parts[16];
  int idx = 0;
  while (idx < 16) {
    int p = data.indexOf(';');
    if (p == -1) { parts[idx++] = data; break; }
    parts[idx++] = data.substring(0, p);
    data = data.substring(p + 1);
  }
  if (idx != 15) { LOG("❌ Bad packet: " + String(idx) + " fields"); return; }

  hr = parts[0].toInt(); mn = parts[1].toInt(); sc = parts[2].toInt();
  dy = parts[3].toInt(); mo = parts[4].toInt(); yr = parts[5].toInt();
  tDHT  = parts[6].toFloat();  hum   = parts[7].toFloat();
  tBMP  = parts[8].toFloat();  pVal  = parts[9].toFloat();
  mqVal = parts[10].toFloat(); powerPin = parts[11].toInt();
  doorPin = parts[12].toInt(); battV = parts[13].toFloat();
  battP   = parts[14].toInt();

  updateLiveData();
}

// ── Push live sensor data ─────────────────────────────────────
void updateLiveData() {
  FirebaseJson json;
  json.set("temperature",    tDHT);
  json.set("temperatureBMP", tBMP);
  json.set("humidity",       hum);
  json.set("pressure",       pVal);
  json.set("gas",            mqVal);
  json.set("power",          powerPin);
  json.set("door",           doorPin);
  json.set("batteryVoltage", battV);
  json.set("batteryPercent", battP);
  json.set("last_update",    timeStr());

  if (Firebase.setJSON(fb, LIVE_PATH, json)) {
    LOG("🔥 Live pushed");
  } else {
    LOG("❌ Live push: " + fb.errorReason());
  }
  yield();
}

// ── Alert threshold checks ────────────────────────────────────
// ESP only sets flags + logs. Backend sends Telegram.
void checkAlerts() {
  unsigned long now = millis();

  // GAS
  if (mqVal > 300 && !gasAlert && now - lastGasTime > COOLDOWN) {
    char v[8]; snprintf(v, 8, "%d", (int)mqVal);
    setAlertFlag("GAS", true, mqVal);
    pushAlertLog("GAS", "High gas level detected", mqVal);
    notifyArduino("GAS", "! GAS ALERT !", v);
    gasAlert    = true;
    lastGasTime = now;
  }
  if (mqVal <= 280 && gasAlert) {
    gasAlert = false;
    setAlertFlag("GAS", false);
    clearArduino();
  }

  // DOOR
  if (doorPin == 1 && !doorAlert && now - lastDoorTime > COOLDOWN) {
    setAlertFlag("DOOR", true);
    pushAlertLog("DOOR", "Door opened", -1);
    notifyArduino("DOOR", "! DOOR OPEN !", "Check entrance");
    doorAlert    = true;
    lastDoorTime = now;
  }
  if (doorPin == 0 && doorAlert) {
    doorAlert = false;
    setAlertFlag("DOOR", false);
    clearArduino();
  }

  // POWER
  if (powerPin != lastPower && powerPin != -1 && now - lastPowTime > COOLDOWN) {
    bool inv = (powerPin == 0);
    setAlertFlag("POWER", true, powerPin);
    pushAlertLog("POWER", inv ? "Switched to Inverter" : "Switched to Grid", powerPin);
    notifyArduino("POWER", inv ? "-> Inverter" : "-> Grid", "Power changed");
    lastPower   = powerPin;
    lastPowTime = now;
  }

  // BATTERY
  if (battP <= 20 && !battAlert && now - lastBattTime > COOLDOWN) {
    setAlertFlag("BATT", true, battP);
    pushAlertLog("BATT", "Low battery", battP);
    char v[10]; snprintf(v, 10, "%d%%", battP);
    notifyArduino("BATT", "! LOW BATT !", v);
    battAlert    = true;
    lastBattTime = now;
  }
  if (battP >= 30 && battAlert) {
    battAlert = false;
    setAlertFlag("BATT", false);
    clearArduino();
  }
}

// ── Firebase controls → relay outputs ────────────────────────
void readAndControl() {
  struct { const char *key; uint8_t pin; } relays[] = {
    { "/lobbyLight",   PIN_LIGHT  },
    { "/lobbyFan",     PIN_FAN    },
    { "/refrigerator", PIN_FRIDGE },
    { "/lobbyTV",      PIN_TV     },
  };
  for (auto &r : relays) {
    if (Firebase.getBool(fb, CONTROL_PATH + r.key))
      digitalWrite(r.pin, fb.boolData() ? HIGH : LOW);
    yield();
  }

  // Ignition
  static bool ignitionLogged = false;
  if (Firebase.getInt(fb, "/special/ignition")) {
    int val = fb.intData();
    if (val == 1 && !ignitionLogged) {
      notifyArduino("ALERT", "!! IGNITION !!", "Triggered");
      setAlertFlag("IGNITION", true);
      pushAlertLog("IGNITION", "Ignition sequence triggered by admin", -1);
      ignitionLogged = true;
    }
    if (val == 0 && ignitionLogged) {
      ignitionLogged = false;
      setAlertFlag("IGNITION", false);
    }
  }
  yield();
}

// ── History ring buffer ───────────────────────────────────────
void pushHistory() {
  if (millis() - lastHistoryMs < HISTORY_MS) return;
  lastHistoryMs = millis();
  int index = hr * 60 + mn;
  FirebaseJson json;
  json.set("timestamp/.sv", "timestamp");
  json.set("temperature",    tDHT);
  json.set("temperatureBMP", tBMP);
  json.set("humidity",       hum);
  json.set("gas",            mqVal);
  json.set("pressure",       pVal);
  json.set("batteryPercent", battP);
  json.set("batteryVoltage", battV);
  if (!Firebase.setJSON(fb, HISTORY_PATH + "/" + String(index), json))
    LOG("❌ History: " + fb.errorReason());
  else
    LOG("📈 History @ " + String(index));
  yield();
}

// ── Setup ─────────────────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  Serial2.begin(9600);

  pinMode(PIN_LIGHT,  OUTPUT); digitalWrite(PIN_LIGHT,  HIGH);
  pinMode(PIN_FAN,    OUTPUT); digitalWrite(PIN_FAN,    HIGH);
  pinMode(PIN_FRIDGE, OUTPUT); digitalWrite(PIN_FRIDGE, HIGH);
  pinMode(PIN_TV,     OUTPUT); digitalWrite(PIN_TV,     HIGH);
  pinMode(PIN_LED,    OUTPUT); digitalWrite(PIN_LED,    HIGH);

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("📶 WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    digitalWrite(PIN_LED, LOW);  delay(150);
    digitalWrite(PIN_LED, HIGH); delay(150);
    Serial.print('.');
    yield();
  }
  digitalWrite(PIN_LED, LOW);
  LOG("\n✅ WiFi: " + WiFi.localIP().toString());

  telnetServer.begin();
  telnetServer.setNoDelay(true);
  LOG("📡 Telnet on :23");

  Firebase.begin(FIREBASE_HOST, FIREBASE_AUTH);
  Firebase.reconnectWiFi(true);
  fb.setBSSLBufferSize(512, 512);
  LOG("🔥 Firebase ready");

  // Signal Arduino we're live — no Telegram startup ping needed
  notifyArduino("INFO", "ESP Connected", "IoTMesh Ready");
}

// ── Loop ──────────────────────────────────────────────────────
void loop() {
  // Telnet
  if (telnetServer.hasClient()) {
    if (!telnetClient || !telnetClient.connected())
      telnetClient = telnetServer.available();
    else
      telnetServer.available().stop();
  }

  // Read Arduino serial
  static char incoming[128];
  static uint8_t pos = 0;
  while (Serial2.available()) {
    char c = Serial2.read();
    if (c == '\n') {
      incoming[pos] = '\0';
      String pkt = String(incoming); pkt.trim();
      pkt.replace("<", ""); pkt.replace(">", "");
      if (pkt.length() > 5) parseSensorData(pkt);
      pos = 0;
    } else if (pos < sizeof(incoming) - 1) {
      incoming[pos++] = c;
    }
  }

  static unsigned long lastCtrl = 0;
  if (millis() - lastCtrl > 1500) { lastCtrl = millis(); readAndControl(); }
  yield();

  pushHistory();
  yield();

  static unsigned long lastAlertChk = 0;
  if (millis() - lastAlertChk > 2000) { lastAlertChk = millis(); checkAlerts(); }
  yield();
}
