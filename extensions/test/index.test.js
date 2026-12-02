import test from "node:test";
import assert from "node:assert/strict";
import {
  scanFocusInput,
  initialFocusState,
  resolveConfig,
  toastScript,
  toastEnv,
  clickSeconds,
  focusVerdict,
  parseTestDelay,
  describeFocusEvents,
  foregroundScript,
  parseForegroundOutput,
  detectBackend,
} from "../index.js";

test("resolveConfig applies defaults", () => {
  const cfg = resolveConfig({});
  assert.equal(cfg.focusAware, true);
  assert.equal(cfg.onComplete, true);
  assert.equal(cfg.onError, true);
  assert.equal(cfg.onQuestion, true);
  assert.equal(cfg.sound, false);
  assert.equal(cfg.minWorkMs, 2000);
});

test("resolveConfig overrides defaults", () => {
  const cfg = resolveConfig({ onComplete: false, sound: true, minWorkMs: 5000 });
  assert.equal(cfg.onComplete, false);
  assert.equal(cfg.sound, true);
  assert.equal(cfg.minWorkMs, 5000);
  assert.equal(cfg.onError, true);
});

test("scanFocusInput detects FocusOut (\\x1b[O)", () => {
  const state = initialFocusState();
  assert.equal(state.focused, true);

  const res = scanFocusInput("\x1b[O", state, 12345);
  assert.equal(res, null); // completely consumed
  assert.equal(state.focused, false);
  assert.equal(state.gotFocusEvent, true);
  assert.equal(state.unfocusedAt, 12345);
});

test("scanFocusInput detects FocusIn (\\x1b[I)", () => {
  const state = { focused: false, gotFocusEvent: true, unfocusedAt: 1000 };

  const res = scanFocusInput("\x1b[I", state);
  assert.equal(res, null); // completely consumed
  assert.equal(state.focused, true);
  assert.equal(state.gotFocusEvent, true);
  assert.equal(state.unfocusedAt, undefined);
});

test("scanFocusInput preserves regular user input while stripping focus sequences", () => {
  const state = initialFocusState();
  const input = "hello \x1b[Oworld";
  const res = scanFocusInput(input, state);
  assert.equal(res, "hello world");
  assert.equal(state.focused, false);
});

test("scanFocusInput ignores normal text without focus sequences", () => {
  const state = initialFocusState();
  const res = scanFocusInput("git commit -m 'test'", state);
  assert.equal(res, undefined); // unchanged
  assert.equal(state.gotFocusEvent, false);
});

test("toastScript never contains the title or body", () => {
  const script = toastScript("Pi's Alert", "It\u2019s done'); Write-Output INJECTED; #");
  assert.equal(script, toastScript());
  assert.doesNotMatch(script, /Alert|done|INJECTED/);
  assert.match(script, /\$env:PI_NOTIFY_TITLE, \$env:PI_NOTIFY_BODY/);
  assert.match(script, /System\.Windows\.Forms\.NotifyIcon/);
});

test("toastEnv carries the text unchanged, quotes included", () => {
  const env = toastEnv("Pi's Alert", "It\u2019s done");
  assert.deepEqual(env, { PI_NOTIFY_TITLE: "Pi's Alert", PI_NOTIFY_BODY: "It\u2019s done", PI_NOTIFY_CLICK_SECONDS: "20" });
});

test("toastEnv strips control characters, caps the length and is never empty", () => {
  const env = toastEnv("a\nb\x00c", "x".repeat(1000));
  assert.equal(env.PI_NOTIFY_TITLE, "a b c");
  assert.equal(env.PI_NOTIFY_BODY.length, 255);
  assert.equal(toastEnv("", "").PI_NOTIFY_BODY, " ");
});

test("detectBackend identifies windows on win32", () => {
  if (process.platform === "win32") {
    assert.equal(detectBackend(), "windows");
  }
});

test("scanFocusInput counts focus reports and records the last one", () => {
  const state = initialFocusState();
  assert.equal(describeFocusEvents(state), "none received");
  scanFocusInput("\x1b[O", state, 1000);
  scanFocusInput("\x1b[I", state, 3000);
  scanFocusInput("\x1b[O", state, 5000);
  assert.equal(state.focusOutCount, 2);
  assert.equal(state.focusInCount, 1);
  assert.equal(state.lastFocusEventAt, 5000);
  assert.equal(describeFocusEvents(state, 9000), "1 in / 2 out (last: 4s ago)");
});

test("focusVerdict notifies unless the terminal is known to be focused", () => {
  assert.deepEqual(focusVerdict(true), { send: false, label: "FOCUSED" });
  assert.deepEqual(focusVerdict(false), { send: true, label: "UNFOCUSED" });
  assert.deepEqual(focusVerdict(null), { send: true, label: "UNKNOWN" });
});

test("parseTestDelay accepts 1 to 120 seconds and rejects anything else", () => {
  assert.equal(parseTestDelay(""), 0);
  assert.equal(parseTestDelay(undefined), 0);
  assert.equal(parseTestDelay(" 10"), 10000);
  assert.equal(parseTestDelay("120"), 120000);
  for (const bad of ["0", "121", "-5", "1.5", "abc", "10s"]) assert.equal(parseTestDelay(bad), undefined);
});

test("foregroundScript is a single line without double quotes", () => {
  const script = foregroundScript();
  assert.doesNotMatch(script, /["\r\n]/);
  assert.match(script, /GetForegroundWindow/);
  assert.match(script, /'FOCUSED'.*'UNFOCUSED'/);
});

test("parseForegroundOutput reads the last line and is null for anything else", () => {
  assert.equal(parseForegroundOutput("FOCUSED\r\n"), true);
  assert.equal(parseForegroundOutput("UNFOCUSED\n"), false);
  assert.equal(parseForegroundOutput("WARNING: something\r\nUNFOCUSED\r\n"), false);
  assert.equal(parseForegroundOutput(""), null);
  assert.equal(parseForegroundOutput(undefined), null);
  assert.equal(parseForegroundOutput("Add-Type : error"), null);
});

test("toastScript is one line without double quotes and handles the click", () => {
  const script = toastScript();
  assert.doesNotMatch(script, /["\r\n]/);
  assert.match(script, /add_BalloonTipClicked/);
  assert.match(script, /SetForegroundWindow/);
  assert.match(script, /\$env:PI_NOTIFY_CLICK_SECONDS/);
});

test("clickSeconds keeps the wait between 6 and 300 seconds", () => {
  assert.equal(clickSeconds(undefined), 20);
  assert.equal(clickSeconds("abc"), 20);
  assert.equal(clickSeconds(0), 6);
  assert.equal(clickSeconds(45), 45);
  assert.equal(clickSeconds("30"), 30);
  assert.equal(clickSeconds(100000), 300);
  assert.equal(toastEnv("t", "b", 45).PI_NOTIFY_CLICK_SECONDS, "45");
});
