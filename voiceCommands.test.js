const test = require("node:test");
const assert = require("node:assert/strict");
const { parseVoiceCommand, ALL_NON_SECURITY_DEVICES } = require("./voiceCommands");

test("turns on default lobby light for unqualified command", () => {
  const res = parseVoiceCommand("Turn on the light!");
  assert.equal(res.matched, true);
  assert.deepEqual(res.switches, [{ device: "lobbyLight", value: true }]);
  assert.equal(res.mood, "happy");
});

test("turns off room 2 fan", () => {
  const res = parseVoiceCommand("turn off room 2 fan");
  assert.equal(res.matched, true);
  assert.deepEqual(res.switches, [{ device: "room2Fan", value: false, speed: 0 }]);
});

test("sets room 1 fan speed to medium", () => {
  const res = parseVoiceCommand("set room 1 fan to medium");
  assert.equal(res.matched, true);
  assert.deepEqual(res.switches, [{ device: "room1Fan", value: true, speed: 2 }]);
});

test("turn everything off disables all non-security devices and WLED", () => {
  const res = parseVoiceCommand("Turn everything off", { wledBaseUrl: "http://192.168.29.40" });
  assert.equal(res.matched, true);
  assert.equal(res.switches.length, ALL_NON_SECURITY_DEVICES.length);
  assert.ok(res.switches.every((s) => s.value === false));
  assert.ok(!res.switches.some((s) => s.device === "lock" || s.device === "nightMode"));
  assert.deepEqual(res.localActions, [
    { type: "wled", url: "http://192.168.29.40/json/state", body: { on: false } },
  ]);
});

test("controls WLED pixel LED strip with color and brightness", () => {
  const res = parseVoiceCommand("make led strip blue brightness 60%");
  assert.equal(res.matched, true);
  assert.equal(res.localActions.length, 1);
  assert.equal(res.localActions[0].url, "http://192.168.29.40/json/state");
  assert.equal(res.localActions[0].body.on, true);
  assert.equal(res.localActions[0].body.bri, 153);
  assert.deepEqual(res.localActions[0].body.seg[0].col[0], [0, 100, 255]);
});

test("controls relay 3", () => {
  const res = parseVoiceCommand("relay three on");
  assert.equal(res.matched, true);
  assert.deepEqual(res.switches, [{ device: "relay3", value: true }]);
});

test("blocks unlocking door via voice", () => {
  const res = parseVoiceCommand("unlock the door");
  assert.equal(res.matched, true);
  assert.equal(res.blocked, true);
  assert.equal(res.switches.length, 0);
  assert.equal(res.mood, "angry");
});

test("parses robot movement and auto mode commands", () => {
  assert.deepEqual(parseVoiceCommand("move forward").robotAction, {
    type: "move",
    value: "forward",
    durationMs: 1100,
  });
  assert.deepEqual(parseVoiceCommand("turn left").robotAction, {
    type: "move",
    value: "left",
    durationMs: 520,
  });
  assert.deepEqual(parseVoiceCommand("auto mode").robotAction, {
    type: "mode",
    value: "auto",
  });
  assert.deepEqual(parseVoiceCommand("stop").robotAction, {
    type: "stop",
    value: "stop",
  });
});

test("returns unmatched for unknown phrase", () => {
  const res = parseVoiceCommand("tell me a joke about bananas");
  assert.equal(res.matched, false);
  assert.equal(res.mood, "disoriented");
});
