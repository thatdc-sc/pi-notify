/**
 * @ethantang1024/pi-notify — Focus-aware desktop notifications and sounds for Pi.
 *
 * Combines 100% reliable native OS delivery with DECSET 1004 terminal focus tracking:
 *   - Windows: PowerShell WinForms NotifyIcon (Shell Tray BalloonTip) + console beep.
 *   - Linux:   notify-send (D-Bus / Noctalia) + paplay.
 *   - Focus:   DECSET 1004 focus reporting (ESC [ ? 1004 h / l) for WezTerm, Windows Terminal, Kitty.
 *              Never spams when focused; alerts reliably when unfocused.
 *
 * Config (settings.json under "notify"):
 *   {
 *     "focusAware": true,          // Enable terminal focus detection (default true)
 *     "onComplete": true,          // Notify on task complete (only when unfocused if focusAware)
 *     "onError": true,             // Notify on error
 *     "onQuestion": true,          // Notify on question / input prompt (only when unfocused if focusAware)
 *     "sound": false,              // Play sound (default false)
 *     "volume": 0.4,               // Sound volume (Linux paplay)
 *     "minWorkMs": 2000,           // Minimum work duration in ms before qualifying for completion notification
 *     "minAwayMs": 1000,           // Minimum unfocused time in ms before alerting (debounce switch)
 *     "alwaysNotifyOnError": true, // Always alert on errors even when focused
 *     "clickSeconds": 20           // Windows: seconds the notification stays clickable; a click brings the terminal to the front (6 to 300)
 *   }
 */

import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join, basename } from "node:path";
import os from "node:os";

const ESC = "\x1b";

const DEFAULTS = {
  focusAware: true,
  onComplete: true,
  onError: true,
  onQuestion: true,
  sound: false,
  volume: 0.4,
  minWorkMs: 2000,
  minAwayMs: 1000,
  alwaysNotifyOnError: true,
  clickSeconds: 20,
};

/**
 * Read the `notify` settings key from settings.json, searching <cwd>/.pi →
 * ~/.pi/agent → ~/.pi/agents.
 */
export function readSettingsKey(cwd, key, trusted = false) {
  const home = os.homedir();
  const dirs = [
    ...(trusted ? [join(cwd || process.cwd(), ".pi")] : []),
    process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"),
    join(home, ".pi", "agents"),
  ];
  for (const dir of dirs) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
      const v = parsed?.[key];
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
      if (v !== undefined) {
        console.warn(
          `${key}: ${join(dir, "settings.json")} has a non-object "${key}" value — ignoring`,
        );
      }
    } catch {
      // missing or unreadable is fine, try next
    }
  }
  return undefined;
}

export function resolveConfig(user) {
  return { ...DEFAULTS, ...(user && typeof user === "object" ? user : {}) };
}

function hasBinary(name) {
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      /* continue */
    }
  }
  return false;
}

let backendCache;

export function detectBackend() {
  if (backendCache) return backendCache;
  if (process.platform === "win32") {
    backendCache = hasBinary("powershell.exe") ? "windows" : "terminal";
  } else if (process.platform === "darwin") {
    backendCache = hasBinary("osascript") ? "darwin" : "terminal";
  } else if (process.platform === "linux") {
    backendCache = hasBinary("notify-send") ? "linux" : "terminal";
  } else {
    backendCache = "terminal";
  }
  return backendCache;
}

function run(cmd, args, options = {}) {
  try {
    execFile(cmd, args, { timeout: 6000, ...options }, () => {});
  } catch {
    /* best-effort */
  }
}

export function sanitizeOsc(str) {
  return String(str).replace(/[\x00-\x1f\x7f]/g, "").replace(/;/g, ",");
}

export function appleScriptEscape(str) {
  return String(str).replace(/["\\]/g, "\\$&");
}

const TOAST_TITLE_ENV = "PI_NOTIFY_TITLE";
const TOAST_BODY_ENV = "PI_NOTIFY_BODY";

const TOAST_CLICK_ENV = "PI_NOTIFY_CLICK_SECONDS";

/**
 * The PowerShell script that shows the balloon tip, then waits for a click on it and brings the
 * terminal window to the front (restoring it when minimised).
 *
 * It is a constant: the title, the body and the wait are read from environment variables and
 * never become part of the script text. Interpolating text into a single-quoted string is not
 * safe, because PowerShell also accepts the typographic quotes U+2018, U+2019, U+201A and U+201B
 * as string delimiters, so text such as a prompt title could close the string and run as code.
 * The script contains no double quotes, so it survives being passed as one `-Command` argument.
 *
 * The terminal window is the root owner of the console window; when that is not a visible window
 * (older consoles), it is the main window of the nearest ancestor process that has one.
 */
export function toastScript() {
  const dll = (name) => `$d + '${name}' + $q + ')] public static extern `;
  return [
    "[System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms') > $null",
    "$n = New-Object System.Windows.Forms.NotifyIcon",
    "$n.Icon = [System.Drawing.SystemIcons]::Information",
    "$n.Visible = $true",
    "$global:piClicked = $false",
    "$n.add_BalloonTipClicked({ $global:piClicked = $true })",
    `$n.ShowBalloonTip(5000, $env:${TOAST_TITLE_ENV}, $env:${TOAST_BODY_ENV}, 'Info')`,
    "$q = [char]34",
    "$d = '[System.Runtime.InteropServices.DllImport(' + $q",
    "$sig = " + [
      dll("kernel32.dll") + "System.IntPtr GetConsoleWindow(); '",
      dll("user32.dll") + "System.IntPtr GetAncestor(System.IntPtr hWnd, uint flags); '",
      dll("user32.dll") + "bool IsWindowVisible(System.IntPtr hWnd); '",
      dll("user32.dll") + "bool IsIconic(System.IntPtr hWnd); '",
      dll("user32.dll") + "bool ShowWindow(System.IntPtr hWnd, int cmd); '",
      dll("user32.dll") + "bool SetForegroundWindow(System.IntPtr hWnd);'",
    ].join(" + "),
    "Add-Type -Namespace PiNotifyClick -Name Win32 -MemberDefinition $sig",
    "$w = [PiNotifyClick.Win32]::GetAncestor([PiNotifyClick.Win32]::GetConsoleWindow(), 3)",
    "if (-not [PiNotifyClick.Win32]::IsWindowVisible($w)) { $w = [System.IntPtr]::Zero; $parents = @{}; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { $parents[[int]$_.ProcessId] = [int]$_.ParentProcessId }; $id = $parents[$PID]; $seen = @(); while ($id -and $seen -notcontains $id) { $seen += $id; $h = (Get-Process -Id $id -ErrorAction SilentlyContinue).MainWindowHandle; if ($h -and $h -ne 0) { $w = $h; break }; $id = $parents[$id] } }",
    `$end = (Get-Date).AddSeconds([int]$env:${TOAST_CLICK_ENV})`,
    "while (-not $global:piClicked -and (Get-Date) -lt $end) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }",
    "if ($global:piClicked -and $w -ne [System.IntPtr]::Zero) { if ([PiNotifyClick.Win32]::IsIconic($w)) { [void][PiNotifyClick.Win32]::ShowWindow($w, 9) }; [void][PiNotifyClick.Win32]::SetForegroundWindow($w) }",
    "$n.Dispose()",
  ].join("; ");
}

/** Seconds the Windows notification stays clickable: an integer from 6 to 300, 20 when not a number. */
export function clickSeconds(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(300, Math.max(6, n)) : 20;
}

/** Plain text for a balloon tip: no control characters, capped at the length Windows displays, never empty. */
function toastText(value, maxLength) {
  const text = String(value).replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, maxLength);
  return text || " ";
}

/** The environment variables that carry the title, the body and the click wait to `toastScript()`. */
export function toastEnv(title, body, seconds) {
  return {
    [TOAST_TITLE_ENV]: toastText(title, 63),
    [TOAST_BODY_ENV]: toastText(body, 255),
    [TOAST_CLICK_ENV]: String(clickSeconds(seconds)),
  };
}

function notifyOSC777(title, body) {
  if (!process.stdout || !process.stdout.isTTY) return;
  try {
    process.stdout.write(`\x1b]777;notify;${sanitizeOsc(title)};${sanitizeOsc(body)}\x07`);
  } catch {
    /* best-effort */
  }
}

function notifyOSC99(title, body) {
  if (!process.stdout || !process.stdout.isTTY) return;
  try {
    process.stdout.write(`\x1b]99;i=1:d=0;${sanitizeOsc(title)}\x1b\\`);
    process.stdout.write(`\x1b]99;i=1:p=body;${sanitizeOsc(body)}\x1b\\`);
  } catch {
    /* best-effort */
  }
}

export function notify(title, body, backend = detectBackend(), options = {}) {
  switch (backend) {
    case "windows": {
      // The script stays alive while the notification is clickable, so the timeout covers that wait.
      const seconds = clickSeconds(options.clickSeconds);
      run("powershell.exe", ["-NoProfile", "-Command", toastScript()], {
        env: { ...process.env, ...toastEnv(title, body, seconds) },
        timeout: (seconds + 15) * 1000,
      });
      return;
    }
    case "linux":
      run("notify-send", ["-a", "Pi", "--", String(title), String(body)]);
      return;
    case "darwin":
      run("osascript", ["-e", `display notification "${appleScriptEscape(body)}" with title "${appleScriptEscape(title)}"`]);
      return;
    case "terminal":
    default:
      if (process.env.KITTY_WINDOW_ID) notifyOSC99(title, body);
      else notifyOSC777(title, body);
  }
}

export function playSound(volume, backend = detectBackend()) {
  const v = Math.min(1, Math.max(0, Number(volume) || 0));
  switch (backend) {
    case "windows":
      run("powershell.exe", ["-NoProfile", "-Command", "[console]::beep(800, 300)"]);
      return;
    case "linux": {
      const soundFile = "/usr/share/sounds/freedesktop/stereo/complete.oga";
      if (hasBinary("paplay")) {
        run("paplay", ["--volume=" + Math.round(v * 65536), soundFile]);
      } else if (hasBinary("pw-play")) {
        run("pw-play", ["--volume=" + v, soundFile]);
      } else if (hasBinary("aplay")) {
        run("aplay", ["-q", "/usr/share/sounds/alsa/Front_Center.wav"]);
      } else {
        try {
          if (process.stdout && process.stdout.isTTY) process.stdout.write("\x07");
        } catch {
          /* best-effort */
        }
      }
      return;
    }
    case "darwin":
      run("afplay", ["/System/Library/Sounds/Glass.aiff"]);
      return;
    case "terminal":
    default:
      try {
        if (process.stdout && process.stdout.isTTY) process.stdout.write("\x07");
      } catch {
        /* best-effort */
      }
  }
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

// ── Focus Tracking ──────────────────────────────────────────────────────────

export function initialFocusState() {
  return {
    focused: true,
    gotFocusEvent: false,
    unfocusedAt: undefined,
    focusInCount: 0,
    focusOutCount: 0,
    lastFocusEventAt: undefined,
  };
}

/**
 * Strip FocusIn (\x1b[I) and FocusOut (\x1b[O) escape sequences from input data.
 * Updates state accordingly.
 */
export function scanFocusInput(data, state, now = Date.now()) {
  if (typeof data !== "string" || data.startsWith(`${ESC}[200~`)) return undefined;
  let out = "";
  let last = 0;
  let found = false;
  for (let i = 0; i < data.length; i++) {
    if (data.startsWith(`${ESC}[I`, i)) {
      state.focused = true;
      state.gotFocusEvent = true;
      state.unfocusedAt = undefined;
      state.focusInCount = (state.focusInCount || 0) + 1;
      state.lastFocusEventAt = now;
      out += data.slice(last, i);
      last = i + 3;
      i += 2;
      found = true;
    } else if (data.startsWith(`${ESC}[O`, i)) {
      if (state.focused || state.unfocusedAt === undefined) {
        state.unfocusedAt = now;
      }
      state.focused = false;
      state.gotFocusEvent = true;
      state.focusOutCount = (state.focusOutCount || 0) + 1;
      state.lastFocusEventAt = now;
      out += data.slice(last, i);
      last = i + 3;
      i += 2;
      found = true;
    }
  }
  if (!found) return undefined;
  out += data.slice(last);
  return out.length === 0 ? null : out;
}

/**
 * PowerShell script that prints FOCUSED when the foreground window belongs to an ancestor of this
 * process (the terminal application Pi runs in) and UNFOCUSED otherwise. It is a constant and
 * contains no double quotes, so it survives being passed as a single `-Command` argument.
 */
export function foregroundScript() {
  return [
    "$q = [char]34",
    "$sig = '[System.Runtime.InteropServices.DllImport(' + $q + 'user32.dll' + $q + ')] public static extern System.IntPtr GetForegroundWindow(); [System.Runtime.InteropServices.DllImport(' + $q + 'user32.dll' + $q + ')] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint processId);'",
    "Add-Type -MemberDefinition $sig -Name Win32 -Namespace PiNotifyFocus",
    "[uint32]$fg = 0",
    "[void][PiNotifyFocus.Win32]::GetWindowThreadProcessId([PiNotifyFocus.Win32]::GetForegroundWindow(), [ref]$fg)",
    "$parents = @{}",
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { $parents[[int]$_.ProcessId] = [int]$_.ParentProcessId }",
    "$id = $PID",
    "$chain = @()",
    "while ($id -and $chain -notcontains $id) { $chain += $id; $id = $parents[$id] }",
    "if ($chain -contains [int]$fg) { 'FOCUSED' } else { 'UNFOCUSED' }",
  ].join("; ");
}

/** Read the output of `foregroundScript()`: true (focused), false (unfocused) or null (no answer). */
export function parseForegroundOutput(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (last === "FOCUSED") return true;
  if (last === "UNFOCUSED") return false;
  return null;
}

/**
 * Ask Windows whether the terminal application is in the foreground. Pi's fullscreen TUI consumes
 * the DECSET 1004 focus reports before extensions see them, so on Windows this is the only
 * reliable source there. Resolves to null when PowerShell fails or takes too long.
 */
export function windowsForegroundFocus() {
  return new Promise((resolve) => {
    try {
      execFile("powershell.exe", ["-NoProfile", "-Command", foregroundScript()], { timeout: 8000 }, (err, out) => {
        resolve(err ? null : parseForegroundOutput(out));
      });
    } catch {
      resolve(null);
    }
  });
}

function tmuxFocused() {
  return new Promise((resolve) => {
    if (!process.env.TMUX) return resolve(null);
    const target = process.env.TMUX_PANE ? ["-t", process.env.TMUX_PANE] : [];
    execFile("tmux", ["display-message", "-p", ...target, "#{window_active_clients}"], { timeout: 1000 }, (err, out) => {
      resolve(!err && out.trim() === "0" ? false : null);
    });
  });
}

function writeTty(data) {
  try {
    if (process.stdout && process.stdout.isTTY) {
      process.stdout.write(data);
    }
  } catch {
    /* best-effort */
  }
}

/**
 * What a focus-aware notification does for a given focus reading: `true` (focused) keeps quiet,
 * `false` (unfocused) and `null` (the terminal never reported focus) both notify.
 */
export function focusVerdict(isFocused) {
  if (isFocused === true) return { send: false, label: "FOCUSED" };
  if (isFocused === false) return { send: true, label: "UNFOCUSED" };
  return { send: true, label: "UNKNOWN" };
}

/** Parse `/notify test [seconds]`: the delay in ms (0 = immediate), or undefined when the argument is invalid. */
export function parseTestDelay(arg) {
  const text = String(arg ?? "").trim();
  if (text === "") return 0;
  if (!/^\d{1,3}$/.test(text)) return undefined;
  const seconds = Number(text);
  return seconds >= 1 && seconds <= 120 ? seconds * 1000 : undefined;
}

/** One-line summary of the focus reports received so far, for `/notify check`. */
export function describeFocusEvents(state, now = Date.now()) {
  const total = (state.focusInCount || 0) + (state.focusOutCount || 0);
  if (total === 0) return "none received";
  const last = state.lastFocusEventAt === undefined ? "n/a" : `${Math.round((now - state.lastFocusEventAt) / 1000)}s ago`;
  return `${state.focusInCount || 0} in / ${state.focusOutCount || 0} out (last: ${last})`;
}

// ── Extension Factory ───────────────────────────────────────────────────────

export default function notifyExtension(pi, opts = {}) {
  const doNotify = opts.notify || notify;
  const doSound = opts.playSound || playSound;

  pi.registerFlag("no-notify", {
    description: "Disable pi-notify desktop notifications and sounds",
    type: "boolean",
  });

  let noNotify = false;
  try {
    noNotify = Boolean(pi.getFlag("no-notify"));
  } catch {
    noNotify = false;
  }

  let cfg = resolveConfig(undefined);
  const refreshConfig = (cwd, trusted) => {
    try {
      cfg = resolveConfig(readSettingsKey(cwd, "notify", trusted));
    } catch {
      cfg = resolveConfig(undefined);
    }
  };

  const focus = initialFocusState();
  let focusEnabled = false;
  let hasTypedInput = false;
  let unsubscribeInput;
  let startMs = 0;
  let toolCalls = 0;
  let errors = 0;
  let erroredThisTurn = false;

  const probeForeground = opts.foregroundFocus || (process.platform === "win32" ? windowsForegroundFocus : undefined);

  /** The current focus reading and where it came from. `focused` is null when nothing can tell. */
  const readFocus = async () => {
    // Focus reports from the terminal are exact, when they reach us.
    if (focus.gotFocusEvent) return { focused: focus.focused, source: "terminal focus reports" };
    // Without them (Pi's fullscreen TUI consumes them), ask the OS where it is possible.
    if (probeForeground) {
      const foreground = await probeForeground();
      if (foreground === true || foreground === false) return { focused: foreground, source: "foreground window" };
      // The probe exists but gave no answer: treat focus as unknown, so the notification is sent.
      return { focused: null, source: "foreground window (no answer)" };
    }
    if (hasTypedInput) return { focused: focus.focused, source: "typed input" };
    if (process.env.TMUX) {
      const tmux = await tmuxFocused();
      if (tmux !== null) return { focused: tmux, source: "tmux" };
    }
    return { focused: null, source: "none" }; // Unknown focus (e.g. unsupported terminal)
  };

  const getTerminalFocus = async () => (await readFocus()).focused;

  const fire = (title, body, eventKind) => {
    try {
      if (noNotify) return;
      if (eventKind === "complete" && !cfg.onComplete) return;
      if (eventKind === "error" && !cfg.onError) return;
      if (eventKind === "question" && !cfg.onQuestion) return;

      try {
        doNotify(title, body, undefined, { clickSeconds: cfg.clickSeconds });
      } catch {
        /* best-effort */
      }
      if (cfg.sound) {
        try {
          doSound(cfg.volume);
        } catch {
          /* best-effort */
        }
      }
    } catch {
      /* best-effort */
    }
  };

  const enableFocusReporting = (ctx) => {
    if (ctx.mode !== "tui" || focusEnabled) return;
    writeTty(`${ESC}[?1004h`);
    focusEnabled = true;

    unsubscribeInput?.();
    if (typeof ctx.ui?.onTerminalInput === "function") {
      unsubscribeInput = ctx.ui.onTerminalInput((data) => {
        const stripped = scanFocusInput(data, focus);
        if (stripped === null) {
          return { consume: true };
        }
        if (stripped !== undefined) {
          return { data: stripped };
        }
        // User is typing -> definitely focused
        hasTypedInput = true;
        focus.focused = true;
        focus.unfocusedAt = undefined;
        return undefined;
      });
    }
  };

  const disableFocusReporting = () => {
    if (!focusEnabled) return;
    writeTty(`${ESC}[?1004l`);
    focusEnabled = false;
    unsubscribeInput?.();
    unsubscribeInput = undefined;
    Object.assign(focus, initialFocusState());
    hasTypedInput = false;
  };

  process.on("exit", disableFocusReporting);

  // ── Lifecycle Hooks ────────────────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    erroredThisTurn = false;
    startMs = 0;
    toolCalls = 0;
    errors = 0;
    refreshConfig(ctx?.cwd || process.cwd(), ctx?.isProjectTrusted?.() === true);
    if (cfg.focusAware) {
      enableFocusReporting(ctx);
    }
  });

  pi.on("session_shutdown", () => {
    disableFocusReporting();
  });

  pi.on("turn_start", () => {
    erroredThisTurn = false;
    startMs = Date.now();
    toolCalls = 0;
    errors = 0;
  });

  pi.on("tool_result", (event) => {
    toolCalls++;
    if (event?.isError) {
      errors++;
      if (erroredThisTurn) return;
      if (!noNotify && cfg.onError !== false) {
        erroredThisTurn = true;
      }

      // Check focus awareness for errors
      if (cfg.focusAware && !cfg.alwaysNotifyOnError && focus.gotFocusEvent && focus.focused) {
        // Suppressed because user is focused and alwaysNotifyOnError is false
        return;
      }

      fire("Pi", "An error occurred", "error");
    }
  });

  pi.on("ui_prompt_start", async (event) => {
    if (!cfg.onQuestion) return;

    // In focusAware mode, only notify if user is NOT focused on terminal
    if (cfg.focusAware) {
      const isFocused = await getTerminalFocus();
      if (isFocused === true) {
        // User is already looking at the terminal prompt, do not alert
        return;
      }
    }

    const title = typeof event?.title === "string" && event.title ? event.title : "waiting for your input";
    fire("Pi", `Question: ${title}`, "question");
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (erroredThisTurn) return;
    if (!cfg.onComplete) return;

    const dur = startMs ? Date.now() - startMs : 0;
    if (dur < cfg.minWorkMs && toolCalls === 0) {
      // Too fast and no tool work, skip notification
      return;
    }

    if (cfg.focusAware) {
      const isFocused = await getTerminalFocus();
      if (isFocused === true) {
        // User is looking right at the terminal, keep quiet!
        return;
      }

      // If user just switched away, ensure minAwayMs
      if (focus.gotFocusEvent && focus.unfocusedAt !== undefined) {
        const awayMs = Date.now() - focus.unfocusedAt;
        if (awayMs < cfg.minAwayMs) {
          // Debounce: wait the remaining away time
          setTimeout(async () => {
            const currentFocus = await getTerminalFocus();
            if (currentFocus === false) {
              const baseDir = ctx?.cwd ? basename(ctx.cwd) : "";
              const title = baseDir ? `Pi (${baseDir})` : "Pi";
              fire(title, `Task complete (${formatDuration(dur)})`, "complete");
            }
          }, cfg.minAwayMs - awayMs).unref?.();
          return;
        }
      }
    }

    const baseDir = ctx?.cwd ? basename(ctx.cwd) : "";
    const title = baseDir ? `Pi (${baseDir})` : "Pi";
    fire(title, `Task complete (${formatDuration(dur)})`, "complete");
  });

  // ── Slash Command ─────────────────────────────────────────────────────────

  pi.registerCommand("notify", {
    description: "Check focus state or trigger a test notification: /notify [check|test [seconds]]",
    getArgumentCompletions: (prefix) => {
      const items = [
        { value: "check", label: "check", description: "Show current focus and configuration status" },
        { value: "test", label: "test", description: "Send an immediate test desktop notification" },
        { value: "test 10", label: "test 10", description: "Focus-aware test: wait 10s, then notify only if the terminal is not focused" },
      ].filter((i) => i.value.startsWith(prefix));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const action = (args || "").trim() || "check";
      if (action === "test" || action.startsWith("test ")) {
        const delayMs = parseTestDelay(action.slice(4));
        if (delayMs === undefined) {
          ctx.ui?.notify?.("Usage: /notify test [seconds], with seconds from 1 to 120", "warning");
          return;
        }
        const backend = detectBackend();
        if (delayMs === 0) {
          fire("Pi Test", "Desktop notification and sound verified successfully!", "complete");
          ctx.ui?.notify?.(`Test notification dispatched via [${backend}] backend.`, "info");
          return;
        }
        // Delayed test: the same decision a real question or completion takes, after the delay.
        const seconds = delayMs / 1000;
        ctx.ui?.notify?.(`Focus-aware test in ${seconds}s: switch to another window now to get the notification.`, "info");
        setTimeout(async () => {
          const reading = cfg.focusAware ? await readFocus() : undefined;
          const verdict = reading ? focusVerdict(reading.focused) : { send: true, label: "NOT CHECKED (focusAware is off)" };
          const source = reading ? ` Source: ${reading.source}.` : "";
          if (verdict.send) fire("Pi Test", `Focus-aware test: terminal ${verdict.label}`, "complete");
          const outcome = verdict.send ? `notification sent via [${backend}] backend` : "notification suppressed";
          ctx.ui?.notify?.(`Focus-aware test after ${seconds}s: terminal ${verdict.label}, ${outcome}.${source} Focus events: ${describeFocusEvents(focus)}.`, "info");
        }, delayMs).unref?.();
        return;
      }
      if (action !== "check") {
        ctx.ui?.notify?.("Usage: /notify [check|test [seconds]]", "warning");
        return;
      }

      const reading = await readFocus();
      const f = reading.focused;
      const focusText = f === true ? "FOCUSED (quiet mode)" : f === false ? "UNFOCUSED (alert active)" : "UNKNOWN (fallback)";
      const awayText = focus.unfocusedAt ? `${Math.round((Date.now() - focus.unfocusedAt) / 1000)}s ago` : "n/a";
      const backend = detectBackend();
      const statusMsg = `Backend: ${backend} | Focus: ${focusText} (away: ${awayText}) | source: ${reading.source} | focus events: ${describeFocusEvents(focus)} | focusAware: ${cfg.focusAware} | sound: ${cfg.sound}`;
      ctx.ui?.notify?.(statusMsg, "info");
    },
  });
}
