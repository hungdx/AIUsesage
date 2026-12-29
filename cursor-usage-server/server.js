import express from "express";
import cors from "cors";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "data.json");
const PORT = process.env.PORT || 3333;

const app = express();
app.use(cors()); // cho phép extension (chrome-extension://...) gọi vào
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ===== Persist đơn giản ra file JSON, load lại mỗi lần server start =====
function loadData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  } catch {
    return {}; // chưa có file hoặc file lỗi -> bắt đầu rỗng
  }
}

function saveData(data) {
  fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2), (err) => {
    if (err) console.error("[server] Lỗi ghi data.json:", err);
  });
}

let store = loadData();

const MS_PER_DAY = 86400000;
const RESET_BUFFER_DAYS = 5;
const CODEX_NOTIFY_THRESHOLD = 100;
const CODEX_NOTIFY_CHECK_MS = 5000;
const RESET_WINDOW_TOLERANCE_MS = 60000;

const WINDOWS_NOTIFY_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$title = $env:NOTIFY_TITLE
$body = $env:NOTIFY_BODY
$soundPath = 'C:\\Windows\\Media\\Windows Notify System Generic.wav'
if (-not (Test-Path $soundPath)) { $soundPath = 'C:\\Windows\\Media\\notify.wav' }

try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $escTitle = [System.Security.SecurityElement]::Escape($title)
  $escBody = [System.Security.SecurityElement]::Escape($body)
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml("<toast duration=\`"long\`"><visual><binding template=\`"ToastText02\`"><text id=\`"1\`">$escTitle</text><text id=\`"2\`">$escBody</text></binding></visual><audio silent=\`"true\`"/></toast>")
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $ni = New-Object System.Windows.Forms.NotifyIcon
  $ni.Icon = [System.Drawing.SystemIcons]::Information
  $ni.BalloonTipTitle = $title
  $ni.BalloonTipText = $body
  $ni.Visible = $true
  $ni.ShowBalloonTip(8000)
  Start-Sleep -Seconds 2
  $ni.Dispose()
}

if (Test-Path $soundPath) {
  $player = New-Object System.Media.SoundPlayer $soundPath
  $player.PlaySync()
} else {
  [System.Media.SystemSounds]::Exclamation.Play()
  Start-Sleep -Milliseconds 600
}
`.trim();

function sendSystemNotification(title, body) {
  if (process.platform !== "win32") {
    console.warn("[notify] System notification chỉ hỗ trợ Windows");
    return Promise.resolve({ ok: false, error: "Unsupported platform" });
  }

  const encoded = Buffer.from(WINDOWS_NOTIFY_PS_SCRIPT, "utf16le").toString("base64");
  return new Promise((resolve) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      {
        env: { ...process.env, NOTIFY_TITLE: title, NOTIFY_BODY: body },
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      }
    );

    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      console.error("[notify] Lỗi chạy PowerShell:", err);
      resolve({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ ok: true });
      } else {
        const msg = stderr.trim() || `PowerShell exit code ${code}`;
        console.error("[notify] Lỗi gửi notification:", msg);
        resolve({ ok: false, error: msg });
      }
    });
  });
}

function isSameResetWindow(firstReset, secondReset) {
  if (!firstReset || !secondReset) return false;
  const firstTime = new Date(firstReset).getTime();
  const secondTime = new Date(secondReset).getTime();
  if (Number.isNaN(firstTime) || Number.isNaN(secondTime)) {
    return firstReset === secondReset;
  }
  return Math.abs(firstTime - secondTime) < RESET_WINDOW_TOLERANCE_MS;
}

function notifyCodexReset(entry, reason = "timer") {
  const account = entry?.email || entry?.user || "Codex";
  const title = "Codex đã reset!";
  const body = `${account} đã reset hạn mức — có thể tiếp tục sử dụng.`;
  console.log(`[notify] ${title} ${account} (${reason})`);
  return sendSystemNotification(title, body);
}

function initializeCodexNotifyState() {
  const nowMs = Date.now();
  for (const entry of Object.values(store)) {
    if (normalizeProvider(entry.provider) !== "codex" || !entry.reset) continue;
    const resetTime = new Date(entry.reset).getTime();
    if (!Number.isNaN(resetTime) && resetTime <= nowMs && !entry.lastNotifiedReset) {
      entry.lastNotifiedReset = entry.reset;
    }
  }
}

function checkCodexResets(now = new Date()) {
  const nowMs = now.getTime();
  let changed = false;

  for (const entry of Object.values(store)) {
    if (normalizeProvider(entry.provider) !== "codex") continue;
    const percent = toNum(entry.percent);
    if (percent == null || percent < CODEX_NOTIFY_THRESHOLD) continue;
    if (!entry.reset) continue;

    const resetTime = new Date(entry.reset).getTime();
    if (Number.isNaN(resetTime) || resetTime > nowMs) continue;
    if (isSameResetWindow(entry.lastNotifiedReset, entry.reset)) continue;

    entry.lastNotifiedReset = entry.reset;
    changed = true;
    notifyCodexReset(entry, "reset time reached");
  }

  if (changed) saveData(store);
}

initializeCodexNotifyState();

function round2(n) {
  return Math.round(n * 100) / 100;
}

function formatPercent(value) {
  if (value == null || Number.isNaN(Number(value))) return null;
  return Number(value).toFixed(2);
}

function toNum(value) {
  if (value == null || Number.isNaN(Number(value))) return null;
  return Number(value);
}

function normalizeProvider(value) {
  const provider = String(value ?? "cursor").trim().toLowerCase();
  return provider === "codex" ? "codex" : "cursor";
}

function getUsageKey(provider, user) {
  return `${provider}:${user}`;
}

function getLocalDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function isSameCycle(firstReset, secondReset) {
  if (firstReset == null || secondReset == null) {
    return firstReset === secondReset;
  }

  const firstTime = new Date(firstReset).getTime();
  const secondTime = new Date(secondReset).getTime();
  return Number.isNaN(firstTime) || Number.isNaN(secondTime)
    ? firstReset === secondReset
    : firstTime === secondTime;
}

function trackDailyUsage(previousEntry, currentPercent, reset, now) {
  const today = getLocalDateKey(now);
  const dailyUsage = {
    ...(previousEntry?.dailyUsagePercentByDate ?? {}),
  };

  if (currentPercent != null) {
    dailyUsage[today] ??= 0;
    dailyUsage[today] = toNum(dailyUsage[today]) ?? 0;

    const tracking = previousEntry?.dailyUsageTracking;
    let previousDate = tracking?.date;
    let previousPercent = toNum(tracking?.percent);
    let previousReset = tracking?.reset;

    if (!tracking && previousEntry?.updatedAt) {
      const previousUpdatedAt = new Date(previousEntry.updatedAt);
      if (!Number.isNaN(previousUpdatedAt.getTime())) {
        previousDate = getLocalDateKey(previousUpdatedAt);
        previousPercent = toNum(
          resolveMainPercent(
            previousEntry.totalPercentUsed ?? previousEntry.percent,
            previousEntry.autoPercentUsed,
            previousEntry.apiPercentUsed
          )
        );
        previousReset = previousEntry.reset;
      }
    }

    // Delta since the last sample belongs to today, including the first
    // sample after midnight. Requiring previousDate === today dropped that
    // usage, so a new day was saved as 0 and yesterday never received it.
    if (
      previousDate &&
      previousPercent != null &&
      currentPercent >= previousPercent &&
      isSameCycle(previousReset, reset)
    ) {
      dailyUsage[today] = round2(
        dailyUsage[today] + currentPercent - previousPercent
      );
    }
  }

  const oldestDate = new Date(now);
  oldestDate.setDate(oldestDate.getDate() - 365);
  const oldestDateKey = getLocalDateKey(oldestDate);
  for (const date of Object.keys(dailyUsage)) {
    if (date < oldestDateKey) delete dailyUsage[date];
  }

  return {
    dailyUsagePercentByDate: dailyUsage,
    dailyUsageTracking:
      currentPercent == null
        ? previousEntry?.dailyUsageTracking ?? null
        : { date: today, percent: currentPercent, reset },
  };
}

/** Nếu chỉ Auto hoặc chỉ API đang có usage, dùng nó làm % chính; không thì dùng total */
function resolveMainPercent(totalPercentUsed, autoPercentUsed, apiPercentUsed) {
  const auto = toNum(autoPercentUsed);
  const api = toNum(apiPercentUsed);
  const total = toNum(totalPercentUsed);

  const hasAuto = auto != null && auto > 0;
  const hasApi = api != null && api > 0;

  if (hasAuto && !hasApi) return auto;
  if (hasApi && !hasAuto) return api;
  return total;
}

/** billingCycleEnd = cuối chu kỳ; bắt đầu = cùng ngày tháng trước */
function getCycleBounds(resetIso) {
  if (!resetIso) return null;
  const end = new Date(resetIso);
  if (Number.isNaN(end.getTime())) return null;

  const start = new Date(end);
  start.setDate(0); // Ngày cuối của tháng trước, giữ nguyên giờ reset.
  start.setDate(Math.min(end.getDate(), start.getDate()));
  return { start, end };
}

function computeCycleMetrics(percent, resetIso, now = new Date()) {
  const bounds = getCycleBounds(resetIso);
  if (!bounds || percent == null || Number.isNaN(Number(percent))) {
    return null;
  }

  const usage = Number(percent);
  const { start, end } = bounds;
  const totalDays = Math.max((end - start) / MS_PER_DAY, 1);
  const elapsedDays = Math.min(
    Math.max((now - start) / MS_PER_DAY, 0),
    totalDays
  );
  const remainingDays = Math.max((end - now) / MS_PER_DAY, 0);
  const remainingPercent = Math.max(100 - usage, 0);

  const currentAvgPercent =
    elapsedDays > 0 ? usage / elapsedDays : usage;

  // Giữ đủ quota cho cả thời gian tới reset và số ngày dự phòng.
  const allowedAvgPercent =
    remainingDays > 0 ? remainingPercent / (remainingDays + RESET_BUFFER_DAYS) : null;

  const allowedPercentNow = 100 * elapsedDays / (totalDays + RESET_BUFFER_DAYS);

  const isOverPace = remainingDays > 0 && usage > allowedPercentNow;

  return {
    cycleStart: start.toISOString(),
    cycleEnd: end.toISOString(),
    elapsedDays: round2(elapsedDays),
    totalDays: round2(totalDays),
    remainingDays: round2(remainingDays),
    remainingPercent: round2(remainingPercent),
    currentAvgPercent: round2(currentAvgPercent),
    allowedAvgPercent: allowedAvgPercent == null ? null : round2(allowedAvgPercent),
    allowedPercentNow: remainingDays > 0 ? round2(allowedPercentNow) : null,
    resetBufferDays: RESET_BUFFER_DAYS,
    isOverPace,
  };
}

function formatTimeUntilReset(remainingMs) {
  if (remainingMs == null || Number.isNaN(remainingMs)) return null;
  if (remainingMs <= 0) return "Đã reset";
  if (remainingMs < 60000) return `${Math.ceil(remainingMs / 1000)}s`;

  const totalMinutes = Math.floor(remainingMs / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  return parts.join(" ") || "0m";
}

function computeCodexMetrics(percent, resetIso, now = new Date()) {
  const usage = toNum(percent);
  const remainingPercent =
    usage != null ? round2(Math.max(100 - usage, 0)) : null;

  const end = resetIso ? new Date(resetIso) : null;
  const hasValidReset = end && !Number.isNaN(end.getTime());
  const rawRemainingMs = hasValidReset ? end.getTime() - now.getTime() : null;
  const remainingMs =
    rawRemainingMs != null ? Math.max(rawRemainingMs, 0) : null;
  const isResetDue = rawRemainingMs != null ? rawRemainingMs <= 0 : false;

  return {
    remainingPercent,
    remainingMs,
    remainingMinutes:
      remainingMs != null ? Math.floor(remainingMs / 60000) : null,
    timeUntilReset: formatTimeUntilReset(rawRemainingMs),
    isResetDue,
    isOverPace: false,
  };
}

function enrichUsage(entry) {
  if (!entry) return entry;

  const {
    dailyUsagePercentByDate = {},
    dailyUsageTracking: _dailyUsageTracking,
    lastNotifiedReset: _lastNotifiedReset,
    ...publicEntry
  } = entry;
  const totalPercentUsed = formatPercent(entry.totalPercentUsed ?? entry.percent);
  const autoPercentUsed = formatPercent(entry.autoPercentUsed);
  const apiPercentUsed = formatPercent(entry.apiPercentUsed);
  const percent = formatPercent(
    resolveMainPercent(totalPercentUsed, autoPercentUsed, apiPercentUsed)
  );

  const formatted = {
    ...publicEntry,
    totalPercentUsed,
    percent,
    autoPercentUsed,
    apiPercentUsed,
  };

  const now = new Date();
  const provider = normalizeProvider(formatted.provider);
  const metrics =
    provider === "codex"
      ? computeCodexMetrics(formatted.percent, formatted.reset, now)
      : computeCycleMetrics(formatted.percent, formatted.reset, now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return {
    ...formatted,
    ...(metrics ?? {}),
    yesterdayUsagePercent: dailyUsagePercentByDate[getLocalDateKey(yesterday)] ?? null,
    todayUsagePercent: dailyUsagePercentByDate[getLocalDateKey(now)] ?? null,
  };
}

// ===== Routes =====

// Extension gọi vào đây mỗi khi fetch xong
app.post("/api/updateUsages", (req, res) => {
  const {
    user,
    provider: requestedProvider = "cursor",
    email,
    percent,
    reset,
    membershipType,
    autoPercentUsed,
    apiPercentUsed,
    breakdown,
  } = req.body ?? {};

  if (!user) {
    return res.status(400).json({ error: "Thiếu field 'user' trong body" });
  }

  const provider = normalizeProvider(requestedProvider);

  const totalPercentUsed = formatPercent(percent);
  const auto = formatPercent(autoPercentUsed);
  const api = formatPercent(apiPercentUsed);

  const updatedAt = new Date();
  const mainPercent = formatPercent(
    resolveMainPercent(totalPercentUsed, auto, api)
  );
  const usageKey = getUsageKey(provider, user);
  // Older Cursor records used the bare user name as their key. Reuse that
  // record on its first provider-aware update so history is retained.
  const legacyCursorEntry = provider === "cursor" ? store[user] : undefined;
  const previousEntry = store[usageKey] ?? legacyCursorEntry;
  const dailyUsage = trackDailyUsage(
    previousEntry,
    toNum(mainPercent),
    reset ?? null,
    updatedAt
  );

  let lastNotifiedReset = previousEntry?.lastNotifiedReset ?? null;
  let notifyResetNow = false;

  if (provider === "codex" && previousEntry) {
    const prevPercent = toNum(previousEntry.percent);
    const nextPercent = toNum(mainPercent);
    const prevReset = previousEntry.reset ?? null;

    if (
      prevPercent != null &&
      prevPercent >= CODEX_NOTIFY_THRESHOLD &&
      nextPercent != null &&
      nextPercent < CODEX_NOTIFY_THRESHOLD &&
      !isSameResetWindow(lastNotifiedReset, prevReset)
    ) {
      lastNotifiedReset = prevReset ?? updatedAt.toISOString();
      notifyResetNow = true;
    }
  }

  store[usageKey] = {
    user,
    provider,
    email: email ?? null,
    totalPercentUsed,
    percent: mainPercent,
    reset: reset ?? null,
    membershipType: membershipType ?? null,
    autoPercentUsed: auto,
    apiPercentUsed: api,
    breakdown: breakdown ?? null,
    updatedAt: updatedAt.toISOString(),
    lastNotifiedReset,
    ...dailyUsage,
  };

  if (legacyCursorEntry && usageKey !== user) {
    delete store[user];
  }

  saveData(store);

  if (notifyResetNow) {
    notifyCodexReset(store[usageKey], "usage reset");
  } else if (provider === "codex") {
    checkCodexResets(updatedAt);
  }

  const enriched = enrichUsage(store[usageKey]);
  const note =
    provider === "codex"
      ? enriched.timeUntilReset
        ? ` (reset in ${enriched.timeUntilReset})`
        : ""
      : enriched.isOverPace
        ? ` ⚠ vượt pace (${enriched.percent}% > ${enriched.allowedPercentNow}% cho phép)`
        : "";
  console.log(
    `[updateUsages] ${provider}:${user}: ${enriched.percent}% (total ${totalPercentUsed}%, reset ${reset})${note}`
  );
  res.json({ ok: true, user, provider, data: enriched });
});

// Lấy toàn bộ data (dashboard dùng cái này)
app.get("/api/usages", (_req, res) => {
  const enriched = Object.fromEntries(
    Object.entries(store).map(([user, entry]) => [user, enrichUsage(entry)])
  );
  res.json(enriched);
});

app.post("/api/notify/test", async (req, res) => {
  const user = req.body?.user || "codex";
  const result = await notifyCodexReset({ user }, "manual test");
  if (!result.ok) {
    return res.status(500).json({ ok: false, error: result.error });
  }
  res.json({ ok: true });
});

// Lấy data của 1 user cụ thể
app.get("/api/usages/:user", (req, res) => {
  const data = store[req.params.user];
  if (!data) return res.status(404).json({ error: "Không tìm thấy user này" });
  res.json(enrichUsage(data));
});

setInterval(() => checkCodexResets(), CODEX_NOTIFY_CHECK_MS);

app.listen(PORT, () => {
  console.log(`Cursor usage server đang chạy tại http://localhost:${PORT}`);
  console.log(`Dashboard: http://localhost:${PORT}`);
});
