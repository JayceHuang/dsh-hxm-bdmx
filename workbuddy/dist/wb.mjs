// wb/main.js
import { createInterface } from "node:readline";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// wb/client.js
import { spawn as spawn5 } from "node:child_process";
import { openSync } from "node:fs";
import { mkdir as mkdir10, readFile as readFile9 } from "node:fs/promises";
import { join as join16 } from "node:path";

// src/paths.js
import { spawn } from "node:child_process";
import { rename as fsRename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
var PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
var isWin = process.platform === "win32";
var isMac = process.platform === "darwin";
var GiB = 1024 ** 3;
function dshHome(env = process.env) {
  return env.DSH_HOME || join(homedir(), ".dsh");
}
function dataRoot(env = process.env) {
  return env.LOCAL_MODEL_HOME || join(dshHome(env), "local-model");
}
function layout(root) {
  return {
    root,
    blobs: join(root, "blobs"),
    models: join(root, "models"),
    runtime: join(root, "runtime"),
    logs: join(root, "logs"),
    state: join(root, "state.json")
  };
}
var BUSY = /* @__PURE__ */ new Set(["EPERM", "EACCES", "EBUSY"]);
async function rename(from, to, { platform: platform2 = process.platform, op = fsRename, limitMs = 3e4, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let delay = 50;
  let waited = 0;
  for (; ; ) {
    try {
      return await op(from, to);
    } catch (err) {
      if (platform2 !== "win32" || !BUSY.has(err?.code) || waited >= limitMs) throw err;
      await wait(delay);
      waited += delay;
      delay = Math.min(delay * 2, 1e3);
    }
  }
}
function runCapture(cmd, args2, opts = {}) {
  return new Promise((resolveRun) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(cmd, args2, { cwd: opts.cwd, windowsHide: true });
    } catch (err) {
      resolveRun({ code: -1, stdout, stderr: String(err) });
      return;
    }
    const timer = setTimeout(() => child.kill(), opts.timeout ?? 15e3);
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveRun({ code: -1, stdout, stderr: String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code: code ?? -1, stdout, stderr });
    });
  });
}

// src/update.js
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

// src/hardware.js
import { cpus, platform, totalmem } from "node:os";
var TTL = 10 * 6e4;
var cached = null;
function parseNvidiaSmi(text2) {
  const gpus = [];
  for (const line of String(text2).split(/\r?\n/)) {
    const m = /^(.+?),\s*(\d+)\s*$/.exec(line.trim());
    if (m) gpus.push({ name: m[1].trim(), vramBytes: Number(m[2]) * 1024 * 1024 });
    else if (/^(.+?),\s*\[N\/A\]\s*$/i.test(line.trim())) gpus.push({ name: line.trim().replace(/,\s*\[N\/A\]\s*$/i, "").trim(), vramBytes: 0, unified: true });
  }
  return gpus;
}
async function nvidia() {
  const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const candidates = isWin ? ["nvidia-smi", `${sysRoot}\\System32\\nvidia-smi.exe`] : ["nvidia-smi"];
  for (const cmd of candidates) {
    const r = await runCapture(cmd, ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], { timeout: 1e4 });
    if (r.code === 0) {
      const gpus = parseNvidiaSmi(r.stdout);
      if (gpus.length) return gpus;
    }
  }
  return [];
}
async function macChip() {
  const r = await runCapture("sysctl", ["-n", "machdep.cpu.brand_string"]);
  return r.code === 0 ? r.stdout.trim() : cpus()[0]?.model || "Mac";
}
async function appleGpuCores() {
  const r = await runCapture("ioreg", ["-rc", "AGXAccelerator", "-d1"], { timeout: 5e3 });
  const m = /"gpu-core-count"\s*=\s*(\d+)/.exec(r.stdout || "");
  return m ? Number(m[1]) : 0;
}
async function onBattery() {
  if (isMac) {
    const r = await runCapture("pmset", ["-g", "batt"], { timeout: 5e3 });
    return r.code !== 0 ? null : r.stdout.includes("'Battery Power'") ? true : r.stdout.includes("'AC Power'") ? false : null;
  }
  if (isWin) {
    const r = await runCapture("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_Battery | Select-Object -First 1 -ExpandProperty BatteryStatus)"], { timeout: 15e3 });
    const v = r.code === 0 ? r.stdout.trim() : "";
    return v === "" ? null : v === "1";
  }
  return null;
}
async function memoryInUse(pid) {
  let rssMB = 0;
  if (isWin) {
    const r = await runCapture("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${Number(pid)}).WorkingSet64`], { timeout: 15e3 });
    rssMB = Math.round(Number(r.stdout.trim()) / 1024 ** 2) || 0;
  } else {
    const r = await runCapture("ps", ["-o", "rss=", "-p", String(Number(pid))], { timeout: 5e3 });
    rssMB = Math.round(Number(r.stdout.trim()) / 1024) || 0;
  }
  return { rssMB, vramUsedMB: await vramUsedMB() };
}
function parseVramUsed(text2) {
  let best = null;
  for (const line of String(text2).split(/\r?\n/)) {
    const m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(line);
    if (m && (!best || Number(m[1]) > best.total)) best = { total: Number(m[1]), used: Number(m[2]) };
  }
  return best ? best.used : 0;
}
async function vramUsedMB() {
  if (isMac) return 0;
  const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  for (const cmd of isWin ? ["nvidia-smi", `${sysRoot}\\System32\\nvidia-smi.exe`] : ["nvidia-smi"]) {
    const r = await runCapture(cmd, ["--query-gpu=memory.total,memory.used", "--format=csv,noheader,nounits"], { timeout: 1e4 });
    if (r.code === 0) return parseVramUsed(r.stdout);
  }
  return 0;
}
function parseGpuDraw(text2) {
  let best = null;
  for (const line of String(text2).split(/\r?\n/)) {
    const m = /^\s*([^,]+?)\s*,\s*([^,]+?)\s*,\s*([^,]+?)\s*$/.exec(line);
    if (m && /^(\d+|\[N\/A\])$/i.test(m[1]) && (!best || (Number(m[1]) || 0) > best.total)) best = { total: Number(m[1]) || 0, powerW: Number(m[2]) || 0, tempC: Number(m[3]) || 0 };
  }
  return best ? { powerW: Math.round(best.powerW), tempC: Math.round(best.tempC) } : { powerW: 0, tempC: 0 };
}
async function gpuDraw() {
  if (isMac) return { powerW: 0, tempC: 0 };
  const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  for (const cmd of isWin ? ["nvidia-smi", `${sysRoot}\\System32\\nvidia-smi.exe`] : ["nvidia-smi"]) {
    const r = await runCapture(cmd, ["--query-gpu=memory.total,power.draw,temperature.gpu", "--format=csv,noheader,nounits"], { timeout: 1e4 });
    if (r.code === 0) return parseGpuDraw(r.stdout);
  }
  return { powerW: 0, tempC: 0 };
}
var VIRTUAL = /parsec|virtual|basic (display|render)|remote|mirror|indirect|idd|displaylink|citrix|vmware|hyper-v|qxl|teamviewer|todesk|sunlogin|oray|spacedesk|anydesk|gameviewer|rdp/i;
var MIN_CARD_BYTES = 3 * 1024 ** 3;
var INTEGRATED = /radeon(\(tm\))?\s+(graphics|vega|\d{3}m\b)|intel(?!.*\barc(\(tm\))?\s+(pro\s+)?[ab]\d{2,3})/i;
var isCard = (a) => Boolean(a) && a.vramBytes >= MIN_CARD_BYTES && !INTEGRATED.test(a.name);
function pickAdapter(text2) {
  let best = null;
  for (const line of String(text2).split(/\r?\n/)) {
    const m = /^(.+?)\|(\d*)\s*$/.exec(line.trim());
    if (!m || VIRTUAL.test(m[1])) continue;
    const a = { name: m[1].trim(), vramBytes: Number(m[2]) || 0 };
    if (!best || a.vramBytes > best.vramBytes) best = a;
  }
  return best;
}
var ADAPTERS_PS = [
  "$mem = @{}",
  "Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object {",
  "  $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue; $d = [string]$p.DriverDesc; $v = $p.'HardwareInformation.qwMemorySize'; $m = [uint64]0",
  "  try { if ($v -is [byte[]]) { $m = [BitConverter]::ToUInt64($v, 0) } elseif ($v) { $m = [uint64]$v } } catch {}",
  "  if ($d -and $m -gt [uint64]$mem[$d]) { $mem[$d] = $m }",
  "}",
  'Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name)|$([uint64]$mem[[string]$_.Name])" }'
].join("\n");
async function otherGpu() {
  if (!isWin) return null;
  const r = await runCapture("powershell", ["-NoProfile", "-Command", ADAPTERS_PS], { timeout: 2e4 });
  if (r.code === 0 && r.stdout.trim()) return pickAdapter(r.stdout);
  const names = await runCapture("powershell", ["-NoProfile", "-Command", '(Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name)|" })'], { timeout: 15e3 });
  return names.code === 0 ? pickAdapter(names.stdout) : null;
}
var RAM_TYPES = { 24: "DDR3", 26: "DDR4", 29: "LPDDR3", 30: "LPDDR4", 34: "DDR5", 35: "LPDDR5" };
function parseRam(text2) {
  const mods = String(text2).split(/\r?\n/).map((l) => /^(\d*)\|(\d*)\|(\d*)\|(\d*)\s*$/.exec(l.trim())).filter(Boolean);
  if (!mods.length) return { type: "", mhz: 0, sticks: 0 };
  const types = [...new Set(mods.map((m) => RAM_TYPES[Number(m[1])] || ""))];
  const speeds = mods.map((m) => Number(m[2]) || Number(m[3]) || 0).filter((n) => n > 0 && n < 2e4);
  return { type: types.length === 1 ? types[0] : "", mhz: speeds.length ? Math.min(...speeds) : 0, sticks: Math.min(mods.length, 64) };
}
async function ramSpec() {
  if (!isWin) return parseRam("");
  const r = await runCapture("powershell", ["-NoProfile", "-Command", 'Get-CimInstance Win32_PhysicalMemory | ForEach-Object { "$($_.SMBIOSMemoryType)|$($_.ConfiguredClockSpeed)|$($_.Speed)|$($_.Capacity)" }'], { timeout: 15e3 });
  return parseRam(r.code === 0 ? r.stdout : "");
}
async function detectHardware({ refresh = false } = {}) {
  if (cached && !refresh && Date.now() - cached.at < TTL) return cached.value;
  const os = platform();
  const arch = process.arch;
  const ramBytes = totalmem();
  let value;
  if (isMac && arch === "arm64") {
    const chip = await macChip();
    value = { os, arch, cpu: chip, ramBytes, gpu: { kind: "apple", name: chip, vramBytes: 0, cores: await appleGpuCores() }, backend: "metal" };
  } else {
    const cpu = cpus()[0]?.model?.trim() || "";
    const gpus = isMac ? [] : await nvidia();
    if (gpus.length) {
      const best = gpus.reduce((a, b) => b.vramBytes > a.vramBytes ? b : a);
      value = { os, arch, cpu, ramBytes, gpu: { kind: "nvidia", name: best.name, vramBytes: best.vramBytes, ...best.unified ? { unified: true } : {} }, backend: "vulkan" };
    } else {
      const card = await otherGpu();
      const vramBytes = isCard(card) ? card.vramBytes : 0;
      value = { os, arch, cpu, ramBytes, gpu: { kind: card ? "other" : "none", name: card?.name || "", vramBytes }, backend: isMac ? "cpu" : "vulkan" };
    }
    value.ram = await ramSpec();
  }
  cached = { at: Date.now(), value };
  return value;
}

// src/update.js
var pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
var CURRENT = pkg.version;
var VERSION_URL = "https://bdmx.ai/api/local-model/version";
var channelHeader = (channel) => ({ "x-bdmx-channel": channel });
var REGISTRIES = ["https://registry.npmmirror.com/", "https://registry.npmjs.org/"];
var DAY_MS = 24 * 60 * 6e4;
var HOUR_MS = 60 * 6e4;
var TIMEOUT_MS = 5e3;
function compareVersions(a, b) {
  const parse = (v) => /^\d+\.\d+\.\d+$/.test(v || "") ? v.split(".").map(Number) : null;
  const x = parse(a), y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}
var notesOf = (doc) => typeof doc?.updateNotes === "string" ? doc.updateNotes.slice(0, 200) : typeof doc?.notes === "string" ? doc.notes.slice(0, 200) : "";
async function fetchLatest(name, { ping: ping2 = null, versionUrl = VERSION_URL, registries = REGISTRIES, fetchImpl = fetch } = {}) {
  const get = async (url, headers = {}) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json", ...headers }, redirect: "error" });
    return res.ok ? res.json() : null;
  };
  let siteAnswered = false;
  if (ping2 && versionUrl) {
    try {
      const doc = await get(`${versionUrl}?${new URLSearchParams(ping2)}`, channelHeader("dsh"));
      siteAnswered = doc?.ok === true;
      if (doc?.ok === true && typeof doc.latest === "string") return { version: doc.latest, notes: notesOf(doc) };
    } catch {
    }
  }
  for (const base of registries) {
    try {
      const doc = await get(`${base}${name.replace("/", "%2F")}/latest`);
      if (typeof doc?.version === "string") return { version: doc.version, notes: notesOf(doc) };
    } catch {
    }
  }
  return siteAnswered ? { version: null, notes: "" } : null;
}
async function monthlyId(desk, now) {
  const month = new Date(now).toISOString().slice(0, 7);
  const s = await desk.store.update((cur) => cur.pingId && cur.pingMonth === month ? {} : { pingId: randomUUID(), pingMonth: month });
  return s.pingId;
}
async function pingFields(desk, now) {
  const hw = await detectHardware().catch(() => null);
  return { id: await monthlyId(desk, now), v: CURRENT, os: process.platform, arch: process.arch, backend: hw?.backend || "" };
}
function checkUpdate(desk, opts = {}) {
  if (desk.updateChecking && !opts.force) return desk.updateChecking;
  const run2 = checkOnce(desk, opts).finally(() => {
    if (desk.updateChecking === run2) desk.updateChecking = null;
  });
  if (!opts.force) desk.updateChecking = run2;
  return run2;
}
async function checkOnce(desk, { force = false, now = Date.now(), fetchLatestImpl = fetchLatest } = {}) {
  const s = await desk.store.read();
  let enabled = s.checkUpdates !== false;
  const answer = (c) => ({ current: CURRENT, enabled, checkedAt: c?.answered ? c.at : null, latest: c && compareVersions(c.version, CURRENT) > 0 ? c.version : null, notes: c?.notes || "" });
  if (!force && !enabled) return answer(null);
  const cached2 = s.updateCheck;
  if (!force && cached2 && now - cached2.at < (cached2.answered ? DAY_MS : HOUR_MS)) return answer(cached2);
  let ping2 = enabled ? await pingFields(desk, now) : null;
  enabled = (await desk.store.read()).checkUpdates !== false;
  if (!force && !enabled) return answer(null);
  if (!enabled) ping2 = null;
  const found = await fetchLatestImpl(pkg.name, { ping: ping2 });
  if (!found) {
    await desk.store.update({ updateCheck: { ...cached2, at: now, version: cached2?.version || null, answered: false } });
    return { ...answer(cached2), failed: force };
  }
  const record = { at: now, version: found.version, notes: found.notes, answered: true };
  await desk.store.update({ updateCheck: record });
  return answer(record);
}
var HOW_TO = "\u8BF7\u70B9\u5DE6\u8FB9\u7684\u300C\u63D2\u4EF6\u300D\uFF0C\u5728\u300C\u5DF2\u5B89\u88C5\u63D2\u4EF6\u300D\u91CC\u70B9 dsh-hxm-bdmx \u8FD9\u5F20\u5361\u7247\uFF0C\u518D\u70B9\u53F3\u4E0A\u89D2\u7684\u66F4\u65B0\u6309\u94AE\uFF1B\u5361\u7247\u4E0D\u89C1\u4E86\u7684\u8BDD\uFF0C\u5728\u63D2\u4EF6\u9875\u91CD\u65B0\u5B89\u88C5 dsh-hxm-bdmx";
function applyUpdate(desk, opts = {}) {
  desk.updating ||= runUpdate(desk, opts).finally(() => {
    desk.updating = null;
  });
  return desk.updating;
}
async function runUpdate(desk, { check = checkUpdate } = {}) {
  const info = await check(desk, { force: true });
  if (!info.latest) throw Object.assign(new Error(info.failed ? "\u6CA1\u8FDE\u4E0A\uFF0C\u67E5\u4E0D\u5230\u6700\u65B0\u7248\u672C\uFF0C\u8FC7\u4F1A\u513F\u518D\u8BD5" : "\u5DF2\u7ECF\u662F\u6700\u65B0\u7248\u672C"), { status: 409 });
  const manager = desk.ctx.get?.("pluginManager");
  if (typeof manager?.updateBundle !== "function") throw Object.assign(new Error(`\u8FD9\u4E2A\u7248\u672C\u7684 DeepSeek Harness \u4E0D\u652F\u6301\u5728\u8FD9\u91CC\u66F4\u65B0\u3002${HOW_TO}\u3002`), { status: 501 });
  const out = await manager.updateBundle(pkg.name, info.latest);
  const r = out?.result;
  const done = out?.step === "install" && ["applied", "restart-required", "overridden"].includes(r?.application);
  if (!done) {
    const why = String(r?.error?.diagnostic || r?.error?.code || r?.application || out?.step || "").slice(0, 200);
    throw Object.assign(new Error(`\u66F4\u65B0\u6CA1\u6709\u6210\u529F${why ? `\uFF08${why}\uFF09` : ""}\u3002${HOW_TO}\u3002`), { status: 502 });
  }
  return { from: CURRENT, to: info.latest, restart: r.application !== "applied" };
}

// wb/daemon.js
import { randomBytes as randomBytes2 } from "node:crypto";
import { mkdir as mkdir9, open as open2, readFile as readFile8, rename as rename3, rm as rm7, stat as stat9, writeFile as writeFile7 } from "node:fs/promises";
import { createServer as createServer2 } from "node:http";
import { homedir as homedir6 } from "node:os";
import { join as join15 } from "node:path";

// src/desk.js
import { randomBytes } from "node:crypto";
import { basename as basename5, dirname as dirname8, join as join9 } from "node:path";

// src/disk.js
import { existsSync } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import { basename, dirname as dirname2 } from "node:path";
var DISK_MARGIN = 2 * 1024 ** 3;
function existing(dir) {
  while (!existsSync(dir) && dirname2(dir) !== dir) dir = dirname2(dir);
  return dir;
}
async function diskSpace(dir) {
  try {
    const s = await statfs(existing(dir));
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}
async function sameDisk(a, b) {
  const [x, y] = await Promise.all([a, b].map((dir) => stat(existing(dir)).catch(() => null)));
  return Boolean(x && y) && x.dev === y.dev;
}
async function importBytes(root, m, found) {
  const here = (await stat(existing(root)).catch(() => null))?.dev;
  let n = 0;
  for (const f of m.files) {
    const st = await stat(found.files[basename(f.path)]).catch(() => null);
    if (!st || st.dev !== here) n += f.size;
  }
  return n;
}
function assertRoom(free, need, verb) {
  if (free !== null && need > 0 && need > free - DISK_MARGIN) {
    throw Object.assign(new Error(`\u786C\u76D8\u7A7A\u95F4\u4E0D\u591F\uFF1A\u8FD8\u8981${verb}\u7EA6 ${(need / 1024 ** 3).toFixed(1)}G\uFF0C\u5269\u4F59\u7EA6 ${(free / 1024 ** 3).toFixed(1)}G\u3002\u817E\u51FA\u7A7A\u95F4\u540E\u518D\u8BD5\uFF0C\u6216\u8005\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u3002`), { status: 400 });
  }
}

// src/bench.js
import { randomUUID as randomUUID2 } from "node:crypto";
import { readFileSync as readFileSync2 } from "node:fs";

// src/fit.js
var CONTEXTS = [131072, 65536, 32768];
var ROOMY_SHARE = 0.6;
var LEVEL_ORDER = { smooth: 3, ok: 2, slow: 1, no: 0 };
var LEVEL_LABEL = { smooth: "\u6D41\u7545", ok: "\u80FD\u8DD1", slow: "\u80FD\u8DD1\u4F46\u6162", no: "\u8DD1\u4E0D\u52A8" };
function estimateBytes(model, context) {
  const resident = model.residentBytes;
  const kv = model.kvBytesPerToken * context;
  const overhead = 0.8 * GiB + 0.04 * resident;
  return resident + kv + (model.fixedStateBytes || 0) + overhead;
}
var hasCard = (hw) => hw?.gpu?.kind === "nvidia" || hw?.gpu?.kind === "other" && hw.gpu.vramBytes > 0;
function budgets(hw) {
  const ram = hw.ramBytes;
  const reserve = systemReserve(ram);
  if (hw.gpu.kind === "apple") {
    const gpuLimit = ram * (ram > 36 * GiB ? 0.75 : 0.67);
    return { kind: "apple", fast: Math.min(gpuLimit, ram - reserve), spill: 0 };
  }
  if (hw.gpu.kind === "nvidia" && hw.gpu.unified) {
    return { kind: "unified", fast: Math.min(ram * 0.93, ram - reserve), spill: 0 };
  }
  if (hasCard(hw)) {
    return { kind: hw.gpu.kind === "nvidia" ? "nvidia" : "card", fast: Math.max(0, hw.gpu.vramBytes - 0.8 * GiB), spill: Math.max(0, ram - reserve - 2 * GiB) * 0.8 };
  }
  return { kind: "cpu", fast: 0, spill: Math.max(0, ram - reserve) };
}
function systemReserve(ram) {
  return Math.min(6 * GiB, Math.max(3 * GiB, ram * 0.25));
}
var SPARSE_SPILL = 1.85 * GiB;
function level(needBytes, b, sparse = false) {
  if (b.fast > 0) {
    if (needBytes <= b.fast * 0.85) return "smooth";
    if (needBytes <= b.fast) return "ok";
    if (sparse && b.kind === "nvidia" && needBytes <= Math.min(b.fast + SPARSE_SPILL, b.fast + b.spill)) return "ok";
  }
  if (needBytes <= b.fast + b.spill) return "slow";
  return "no";
}
var gb = (bytes) => Math.round(bytes / GiB * 10) / 10;
function fitModel(model, hw, wanted = 0, allowed2 = CONTEXTS) {
  const b = budgets(hw);
  const max = model.contextMax || 131072;
  const usable = allowed2.filter((c) => c <= max);
  if (!usable.length) {
    const reason2 = `\u8FD9\u4E2A\u6A21\u578B\u6700\u591A\u53EA\u80FD\u8BB0\u4F4F ${Math.round(max / 1024)}K\uFF0C\u8FD9\u91CC\u81F3\u5C11\u8981 ${Math.round(allowed2[allowed2.length - 1] / 1024)}K`;
    return { level: "no", label: LEVEL_LABEL.no, context: 0, split: false, needBytes: 0, budgetBytes: 0, reason: reason2 };
  }
  const contexts = usable.includes(wanted) ? [wanted] : usable.filter((c) => c <= 65536 || estimateBytes(model, c) <= b.fast * ROOMY_SHARE);
  const floor = contexts[contexts.length - 1];
  const sparse = Boolean(model.sparse);
  const best = level(estimateBytes(model, floor), b, sparse);
  const whole = estimateBytes(model, floor) <= b.fast;
  const context = contexts.find((c) => level(estimateBytes(model, c), b, sparse) === best && (!whole || estimateBytes(model, c) <= b.fast)) ?? floor;
  const need = estimateBytes(model, context);
  const split = b.fast > 0 && b.spill > 0 && best !== "no" && need > b.fast;
  const available = b.fast + (split ? b.spill : 0);
  const reason = best === "no" ? `${contexts.length === 1 && contexts[0] === wanted ? `\u5BF9\u8BDD\u957F\u5EA6\u56FA\u5B9A\u6210 ${wanted / 1024}K \u65F6\u9700\u8981\u7EA6` : "\u81F3\u5C11\u9700\u8981\u7EA6"} ${gb(estimateBytes(model, floor))}G\uFF0C\u8FD9\u53F0\u7535\u8111\u6700\u591A\u80FD\u7ED9\u6A21\u578B\u7EA6 ${gb(b.fast + b.spill)}G` : `\u9700\u8981\u7EA6 ${gb(need)}G\uFF0C\u8FD9\u53F0\u7535\u8111\u80FD\u7ED9\u6A21\u578B\u7EA6 ${gb(available)}G`;
  return { level: best, label: LEVEL_LABEL[best], context, split, needBytes: Math.round(need), budgetBytes: Math.round(b.fast + (split || best === "slow" || best === "no" ? b.spill : 0)), reason };
}
var VRAM_SLACK = 2 * GiB;
function vramShortage(fit, hw, usedBytes) {
  if (hw?.gpu?.kind !== "nvidia" || !(usedBytes > 0)) return null;
  const b = budgets(hw);
  const planned = Math.min(fit.needBytes, b.fast);
  const free = Math.max(0, hw.gpu.vramBytes - usedBytes);
  const short = planned - free;
  if (!(short > VRAM_SLACK)) return null;
  return { usedBytes: Math.round(usedBytes), freeBytes: Math.round(free), plannedBytes: Math.round(planned), shortBytes: Math.round(short) };
}
function rankCatalog(models, hw, fitsDisk = () => true, wanted = 0, contexts = CONTEXTS) {
  const rows = models.map((m) => ({ ...m, fit: fitModel(m, hw, wanted, contexts) }));
  const pickAmong = (usable, uncensored, chatOnly) => {
    for (const lv of ["smooth", "ok", "slow"]) {
      const pool = rows.filter((r) => r.fit.level === lv && Boolean(r.uncensored) === uncensored && Boolean(r.chatOnly) === chatOnly && !r.unavailable && usable(r));
      if (!pool.length) continue;
      return lv === "slow" ? pool.reduce((a, c) => c.fit.needBytes < a.fit.needBytes ? c : a).id : pool.reduce((a, c) => c.rank > a.rank ? c : a).id;
    }
    return null;
  };
  const pick = (usable, uncensored = false) => pickAmong(usable, uncensored, false) ?? pickAmong(usable, uncensored, true);
  const ideal = pick(() => true);
  const recommended = pick(fitsDisk);
  const recommendedUncensored = pick(fitsDisk, true);
  rows.sort((a, c) => LEVEL_ORDER[c.fit.level] - LEVEL_ORDER[a.fit.level] || c.rank - a.rank);
  return { rows, recommended, ideal, recommendedUncensored };
}

// src/bench.js
var SHARE_URL = "https://bdmx.ai/api/local-model/bench";
var BENCH_VERSION = 3;
var text = (name) => readFileSync2(new URL(`../catalog/${name}`, import.meta.url), "utf8").trim();
var BENCH_PROMPT = `${text("bench-short.txt")}

\u8BF7\u628A\u4E0A\u9762\u7684\u5185\u5BB9\u6539\u5199\u6210\u4E00\u7BC7 600 \u5B57\u5DE6\u53F3\u7684\u79D1\u666E\u77ED\u6587\uFF0C\u76F4\u63A5\u5199\u6B63\u6587\u3002`;
var LONG_PROMPT = `${text("bench-long.txt")}

\u7528\u4E09\u53E5\u8BDD\u6982\u62EC\u4E0A\u9762\u7684\u5185\u5BB9\u3002`;
var MAX_TOKENS = 200;
var LONG_LIMIT_SEC = 180;
var round1 = (n) => Math.round(n * 10) / 10;
async function ask({ port, apiKey, modelId, signal, fetchImpl }, content, maxTokens) {
  const started = Date.now();
  const res = await fetchImpl(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    // cache_prompt off: a second run must read the text again, not reuse the first run's work. Thinking off whatever
    // the user chose, so every computer writes the same kind of answer.
    body: JSON.stringify({ model: modelId, messages: [{ role: "user", content }], max_tokens: maxTokens, temperature: 0, stream: false, cache_prompt: false, chat_template_kwargs: { enable_thinking: false } }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10 * 6e4)]) : AbortSignal.timeout(10 * 6e4)
  });
  if (!res.ok) throw new Error(`\u6D4B\u901F\u6CA1\u6709\u6210\u529F\uFF08HTTP ${res.status}\uFF09`);
  const data = await res.json();
  return { data, wallMs: Date.now() - started };
}
async function runBench({ port, apiKey, modelId, signal, fetchImpl = fetch }) {
  const opts = { port, apiKey, modelId, signal, fetchImpl };
  const { data, wallMs } = await ask(opts, BENCH_PROMPT, MAX_TOKENS);
  const text2 = String(data.choices?.[0]?.message?.content || "");
  const t = data.timings || {};
  const promptTokens = t.prompt_n ?? data.usage?.prompt_tokens ?? 0;
  const genTokens = t.predicted_n ?? data.usage?.completion_tokens ?? 0;
  const genMs = t.predicted_ms ?? wallMs;
  if (!genTokens || !genMs) throw new Error("\u6D4B\u901F\u6CA1\u6709\u62FF\u5230\u7ED3\u679C");
  const promptPerSec = t.prompt_ms ? round1(promptTokens / (t.prompt_ms / 1e3)) : 0;
  const out = {
    promptTokens,
    promptPerSec,
    genTokens,
    genPerSec: round1(genTokens / (genMs / 1e3)),
    charsPerSec: round1(text2.length / (genMs / 1e3)),
    longPromptTokens: 0,
    longPromptPerSec: 0,
    longFirstTokenMs: 0
  };
  if (promptPerSec > 0 && 7300 / promptPerSec <= LONG_LIMIT_SEC) {
    try {
      const long = await ask(opts, LONG_PROMPT, 8);
      const lt = long.data.timings || {};
      if (lt.prompt_n && lt.prompt_ms) {
        out.longPromptTokens = lt.prompt_n;
        out.longPromptPerSec = round1(lt.prompt_n / (lt.prompt_ms / 1e3));
        out.longFirstTokenMs = Math.round(lt.prompt_ms);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  return out;
}
function failureKind(message) {
  const m = String(message || "");
  if (m.includes("\u5185\u5B58\u4E0D\u591F")) return "out_of_memory";
  if (m.includes("VC++")) return "missing_runtime";
  if (m.includes("\u7AEF\u53E3")) return "port";
  if (m.includes("\u8D85\u8FC7 10 \u5206\u949F")) return "load_timeout";
  if (m.includes("\u610F\u5916\u5173\u6389") || m.includes("\u9000\u51FA\u4E86")) return "crashed";
  return "other";
}
var FAILURE_KINDS = ["out_of_memory", "missing_runtime", "port", "load_timeout", "crashed", "other"];
var label = (v, max = 80) => String(v ?? "").replace(/[^\P{C}]/gu, " ").trim().slice(0, max);
var num = (v) => Number.isFinite(v) && v >= 0 ? v : 0;
function computerInfo(hw, battery = null) {
  return {
    os: label(hw.os, 20),
    arch: label(hw.arch, 20),
    cpu: label(hw.cpu),
    ramGB: Math.round(num(hw.ramBytes) / 1024 ** 3),
    // Windows: memory generation, speed and module count. What spills off the card runs at the speed of system memory.
    ramType: label(hw.ram?.type, 10),
    ramMHz: Math.round(num(hw.ram?.mhz)),
    ramSticks: Math.round(num(hw.ram?.sticks)),
    gpuKind: label(hw.gpu.kind, 20),
    gpu: label(hw.gpu.name),
    vramGB: Math.round(num(hw.gpu.vramBytes) / 1024 ** 3),
    // Apple: the same chip name comes with different GPU core counts and memory bandwidth.
    gpuCores: Math.round(num(hw.gpu.cores)),
    // A laptop on battery runs slower; without this its numbers look like a weaker computer.
    onBattery: typeof battery === "boolean" ? battery : null
  };
}
function offloadOf(hw, fit) {
  if (hw.gpu.kind === "apple") return "full";
  if (!hasCard(hw)) return "cpu";
  return fit.level === "slow" || fit.split ? "partial" : "full";
}
function sharePayload({ installId, pluginVersion, hw, battery, model, sha, fit, build, bench, failure }) {
  return {
    // A result measured before an update is sent as what it is: it has no power reading, and must not count as one that has.
    v: bench?.v >= 2 && bench.v < BENCH_VERSION ? bench.v : BENCH_VERSION,
    installId: label(installId, 40),
    plugin: label(pluginVersion, 20),
    engineBuild: num(build),
    backend: label(hw.backend, 10),
    computer: computerInfo(hw, battery),
    // sha256: the weights that were actually measured, recorded at measuring time. repo and file let the website match
    // the model to its own list.
    model: {
      id: label(model.id, 64),
      repo: label(model.repo, 100),
      file: label(String(model.files[0].path).split("/").pop(), 120),
      quant: label(model.quant, 20),
      sha256: /^[0-9a-f]{64}$/.test(sha || "") ? sha : model.files[0].sha256,
      context: num(fit.context),
      fit: label(fit.level, 10),
      offload: offloadOf(hw, fit)
    },
    result: bench ? {
      ok: true,
      loadMs: num(bench.loadMs),
      promptTokens: num(bench.promptTokens),
      promptPerSec: num(bench.promptPerSec),
      genTokens: num(bench.genTokens),
      genPerSec: num(bench.genPerSec),
      charsPerSec: num(bench.charsPerSec),
      longPromptTokens: num(bench.longPromptTokens),
      longPromptPerSec: num(bench.longPromptPerSec),
      longFirstTokenMs: num(bench.longFirstTokenMs),
      rssMB: num(bench.rssMB),
      vramUsedMB: num(bench.vramUsedMB),
      gpuPowerW: num(bench.gpuPowerW),
      gpuTempC: num(bench.gpuTempC)
    } : { ok: false, failure: FAILURE_KINDS.includes(failure.kind) ? failure.kind : "other" }
  };
}
var newInstallId = () => randomUUID2();
async function accepted(res) {
  if (!res.ok || !String(res.headers?.get?.("content-type") || "").includes("json")) return false;
  try {
    return (await res.json())?.ok === true;
  } catch {
    return false;
  }
}
async function share(payload, { url = SHARE_URL, signal, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(url || SHARE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8e3)]) : AbortSignal.timeout(8e3)
    });
    return await accepted(res);
  } catch {
    return false;
  }
}

// src/events.js
var EVENT_URL = "https://bdmx.ai/api/local-model/event";
var TIMEOUT_MS2 = 5e3;
async function eventFields(desk, ev, modelId, kind = "", now = Date.now()) {
  const hw = await detectHardware();
  return {
    id: await monthlyId(desk, now),
    v: CURRENT,
    os: process.platform,
    arch: process.arch,
    backend: hw.backend || "",
    // 'card' is an AMD or Intel card with memory of its own; 'other' one we run on the CPU.
    gpu: hw.gpu.kind === "other" && hasCard(hw) ? "card" : hw.gpu.kind,
    ev,
    model: String(modelId).slice(0, 80),
    kind: ev === "start_failed" ? kind || failureKind("") : ""
  };
}
async function noteEvent(desk, ev, modelId, kind = "", { url = EVENT_URL, fetchImpl = fetch, now = Date.now() } = {}) {
  try {
    if (!desk.events || desk.closing || (await desk.store.read()).checkUpdates === false) return false;
    const fields = await eventFields(desk, ev, modelId, kind, now);
    if (desk.closing || (await desk.store.read()).checkUpdates === false) return false;
    const res = await fetchImpl(`${url}?${new URLSearchParams(fields)}`, { headers: channelHeader("dsh"), signal: AbortSignal.timeout(TIMEOUT_MS2), redirect: "error" });
    return res.ok;
  } catch {
    return false;
  }
}
var noteStartFailure = (desk, modelId, err) => noteEvent(desk, "start_failed", modelId, failureKind(err?.message));
async function noteOverflow(desk, { modelId, promptTokens, context }, opts = {}) {
  const at = opts.now ?? Date.now();
  try {
    await desk.store.update({ overflow: { at, modelId, promptTokens, context } });
  } catch {
  }
  const key = `${modelId}|${new Date(at).toISOString().slice(0, 10)}`;
  if (desk.overflowCounted === key) return false;
  desk.overflowCounted = key;
  return noteEvent(desk, "overflow", modelId, "", opts);
}

// src/memory.js
import { execFile } from "node:child_process";
import { freemem, totalmem as totalmem2 } from "node:os";
var MEM_SLACK = 2 * GiB;
var sysctl = (name) => new Promise((resolve2) => execFile("sysctl", ["-n", name], { timeout: 3e3 }, (err, out) => resolve2(err ? "" : String(out).trim())));
async function availableBytes({ platform: platform2 = process.platform, read = sysctl } = {}) {
  if (platform2 !== "darwin") return freemem();
  const level2 = Number(await read("kern.memorystatus_level"));
  return level2 > 0 && level2 <= 100 ? totalmem2() * level2 / 100 : null;
}
function ramNeed(fit, hw) {
  if (!fit || fit.level === "no") return 0;
  const shared = hw?.gpu?.kind === "apple" || hw?.gpu?.unified || !hasCard(hw);
  return shared ? fit.needBytes : Math.max(0, fit.needBytes - budgets(hw).fast);
}
var PROMPT_CACHE_MAX_MIB = 8192;
var PROMPT_CACHE_MIN_MIB = 512;
function promptCacheMiB(fit, hw) {
  const ram = hw?.ramBytes || 0;
  if (!fit || fit.level === "no" || !ram) return 0;
  const shared = hw?.gpu?.kind === "apple" || hw?.gpu?.unified || !hasCard(hw);
  const room = (shared ? ram - systemReserve(ram) : budgets(hw).spill) - ramNeed(fit, hw);
  return Math.max(PROMPT_CACHE_MIN_MIB, Math.min(PROMPT_CACHE_MAX_MIB, Math.floor(room / (1024 * 1024))));
}
function ramShortage(fit, hw, availBytes) {
  const planned = ramNeed(fit, hw);
  if (!(planned > 0) || !(availBytes > 0)) return null;
  const short = planned - availBytes;
  if (!(short > MEM_SLACK)) return null;
  const total = hw.ramBytes || 0;
  return { kind: "ram", usedBytes: Math.round(Math.max(0, total - availBytes)), freeBytes: Math.round(availBytes), plannedBytes: Math.round(planned), shortBytes: Math.round(short) };
}
var COMMIT_PS = 'Get-CimInstance Win32_PerfRawData_PerfOS_Memory | ForEach-Object { "$($_.CommitLimit)|$($_.CommittedBytes)" }';
async function commitFreeBytes({ platform: platform2 = process.platform, run: run2 = runCapture } = {}) {
  if (platform2 !== "win32") return null;
  const r = await run2("powershell", ["-NoProfile", "-Command", COMMIT_PS], { timeout: 15e3 });
  const m = /^(\d+)\|(\d+)\s*$/m.exec(r.code === 0 ? r.stdout : "");
  return m && Number(m[1]) > 0 ? Math.max(0, Number(m[1]) - Number(m[2])) : null;
}
function commitNeed(model, fit, hw) {
  if (!fit || fit.level === "no") return 0;
  return hasCard(hw) ? ramNeed(fit, hw) : Math.max(0, fit.needBytes - (model?.residentBytes || 0));
}
function commitShortage(model, fit, hw, freeBytes) {
  const planned = commitNeed(model, fit, hw);
  if (!(planned > 0) || !(freeBytes >= 0) || freeBytes === null || planned <= freeBytes) return null;
  return { kind: "commit", usedBytes: 0, freeBytes: Math.round(freeBytes), plannedBytes: Math.round(planned), shortBytes: Math.round(planned - freeBytes) };
}
async function startShortage(desk, id, { detect = detectHardware, avail = availableBytes, commit = commitFreeBytes } = {}) {
  try {
    const model = desk.lib.model(id);
    desk.assertSupported(model);
    const hw = await detect();
    const wanted = (await desk.store.read()).context;
    const fit = fitModel(model, hw, wanted, desk.contexts);
    const running = desk.server.status();
    const old = running.running && running.rest !== "resting" ? desk.lib.model(running.modelId) : null;
    const oldFit = old && fitModel(old, hw, running.context);
    const free = await avail();
    const ram = free === null ? null : ramShortage(fit, hw, free + (old ? ramNeed(oldFit, hw) : 0));
    if (ram) return ram;
    const promised = await commit();
    return promised === null ? null : commitShortage(model, fit, hw, promised + (old ? commitNeed(old, oldFit, hw) : 0));
  } catch {
    return null;
  }
}

// src/jobs.js
import { randomUUID as randomUUID3 } from "node:crypto";
var KEEP_FINISHED = 20;
var isRunningJob = (job) => job?.status === "running";
var Jobs = class {
  constructor() {
    this.jobs = /* @__PURE__ */ new Map();
    this.controllers = /* @__PURE__ */ new Map();
  }
  /**
   * Start a job unless one with the same key is already running.
   * @param {{key:string, kind:string, label:string, target?:string, autoStart?:boolean, via?:string}} meta
   * @param {(job:any, signal:AbortSignal) => Promise<string|void>} run resolves with an optional final message
   */
  start(meta, run2) {
    const existing2 = this.active(meta.key);
    if (existing2) return existing2;
    const job = {
      id: randomUUID3(),
      key: meta.key,
      kind: meta.kind,
      label: meta.label,
      target: meta.target || "",
      // autoStart: the model starts by itself when this job is done. linking: the server is up and DSH is being told.
      // via: the way the user picked for a download, so a retry takes the same one. waiting: for the user, not at work.
      // arrived: the file the user fetches is here and being checked, so the page need not say how to fetch it any more.
      autoStart: Boolean(meta.autoStart),
      linking: false,
      via: meta.via || "",
      waiting: false,
      arrived: false,
      status: "running",
      message: "\u51C6\u5907\u4E2D",
      done: 0,
      total: 0,
      speed: 0,
      error: "",
      startedAt: Date.now(),
      endedAt: 0
    };
    const controller = new AbortController();
    this.jobs.set(job.id, job);
    this.controllers.set(job.id, controller);
    Promise.resolve().then(() => run2(job, controller.signal)).then((msg) => {
      job.status = "done";
      job.message = msg || "\u5B8C\u6210";
    }).catch((err) => {
      if (controller.signal.aborted) {
        job.status = "cancelled";
        job.message = "\u5DF2\u53D6\u6D88";
      } else {
        job.status = "error";
        job.error = err?.message || String(err);
      }
    }).finally(() => {
      job.endedAt = Date.now();
      this.controllers.delete(job.id);
      this.prune();
    });
    return job;
  }
  active(key) {
    for (const job of this.jobs.values()) if (job.key === key && job.status === "running") return job;
    return null;
  }
  /** byUser: the person pressed cancel, as opposed to DSH closing; a cancelled download is then not resumed. */
  cancel(id, { byUser = false } = {}) {
    const c = this.controllers.get(id);
    if (!c) return false;
    if (byUser) this.jobs.get(id).userCancelled = true;
    c.abort();
    return true;
  }
  stopAll() {
    for (const c of this.controllers.values()) c.abort();
  }
  list() {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  }
  prune() {
    const finished = this.list().filter((j) => j.status !== "running");
    for (const j of finished.slice(KEEP_FINISHED)) this.jobs.delete(j.id);
  }
};

// src/library.js
import { existsSync as existsSync4, readFileSync as readFileSync3 } from "node:fs";
import { readdir as readdir2, readFile as readFile3, rm as rm3, stat as stat5, writeFile as writeFile3 } from "node:fs/promises";
import { basename as basename2, join as join4 } from "node:path";

// src/download.js
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync as existsSync2 } from "node:fs";
import { copyFile, link, mkdir, rm, stat as stat2 } from "node:fs/promises";
import { dirname as dirname3, join as join2 } from "node:path";
import { pipeline } from "node:stream/promises";
var STALL_MS = 6e4;
var SLOW = { windowMs: 3e4, minBytes: 3e4 * 256 };
var ROUNDS = 3;
function modelSources(repo, path, revision = "master", source = "modelscope", hfRevision = "main") {
  const p = path.split("/").map(encodeURIComponent).join("/");
  if (source === "hf") {
    return [
      { name: "HF \u955C\u50CF", url: `https://hf-mirror.com/${repo}/resolve/${revision}/${p}` },
      { name: "Hugging Face", url: `https://huggingface.co/${repo}/resolve/${revision}/${p}` }
    ];
  }
  return [
    { name: "\u9B54\u642D", url: `https://modelscope.cn/models/${repo}/resolve/${revision}/${p}` },
    { name: "HF \u955C\u50CF", url: `https://hf-mirror.com/${repo}/resolve/${hfRevision}/${p}` },
    { name: "Hugging Face", url: `https://huggingface.co/${repo}/resolve/${hfRevision}/${p}` }
  ];
}
function blobPath(blobsDir, sha256) {
  if (!/^[0-9a-fA-F]{64}$/.test(String(sha256))) throw new Error("\u6A21\u578B\u6587\u4EF6\u8BB0\u5F55\u4E0D\u5BF9\uFF0C\u8BF7\u5220\u9664\u8FD9\u4E2A\u6A21\u578B\u540E\u91CD\u65B0\u4E0B\u8F7D");
  return join2(blobsDir, sha256.toLowerCase());
}
async function sizeOf(file) {
  try {
    return (await stat2(file)).size;
  } catch {
    return 0;
  }
}
async function dropPart(part, onBytes) {
  const n = await sizeOf(part);
  await rm(part, { force: true });
  if (n) onBytes?.(-n);
}
async function hashFile(file, { signal, onBytes } = {}) {
  const hash = createHash("sha256");
  const stream = createReadStream(file, { highWaterMark: 4 << 20, signal });
  for await (const chunk of stream) {
    hash.update(chunk);
    onBytes?.(chunk.length);
  }
  return hash.digest("hex");
}
function rangeOf(res) {
  const m = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(res.headers.get("content-range") || "");
  return m ? { start: Number(m[1]), total: Number(m[2]) || 0 } : null;
}
async function fetchInto(url, part, memo, { size: size2, signal, onBytes, onVerify, slow }) {
  let offset = await sizeOf(part);
  if (memo.bytes !== offset || !memo.hash) {
    memo.hash = createHash("sha256");
    memo.bytes = 0;
    if (offset) {
      onVerify?.(true);
      for await (const chunk of createReadStream(part, { highWaterMark: 4 << 20, signal })) {
        memo.hash.update(chunk);
        memo.bytes += chunk.length;
      }
      onVerify?.(false);
      offset = memo.bytes;
    }
  }
  const stalled = new AbortController();
  const tooSlow = new AbortController();
  let timer = setTimeout(() => stalled.abort(), STALL_MS);
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(), STALL_MS);
  };
  let windowBytes = 0;
  const slowTimer = slow ? setInterval(() => {
    if (windowBytes < slow.minBytes) tooSlow.abort();
    windowBytes = 0;
  }, slow.windowMs) : null;
  const both = AbortSignal.any([signal, stalled.signal, tooSlow.signal]);
  try {
    const res = await fetch(url, { headers: offset ? { range: `bytes=${offset}-` } : {}, redirect: "follow", signal: both });
    if (res.status === 416) {
      if (!size2 || offset >= size2) return;
      throw Object.assign(new Error("\u8FD9\u4E2A\u4E0B\u8F7D\u6E90\u63A5\u4E0D\u4E0A\u5DF2\u4E0B\u8F7D\u7684\u90E8\u5206\uFF0C\u6362\u4E0B\u4E00\u4E2A"), { noResume: true });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const range = res.status === 206 ? rangeOf(res) : null;
    if (size2 && range?.total && range.total !== size2) {
      await res.body?.cancel();
      throw Object.assign(new Error("\u4E0B\u8F7D\u5230\u7684\u6587\u4EF6\u548C\u63D2\u4EF6\u8BB0\u5F55\u7684\u7248\u672C\u4E0D\u4E00\u81F4"), { mismatch: true });
    }
    const whole = res.status !== 200 || res.headers.get("content-encoding") ? 0 : Number(res.headers.get("content-length")) || 0;
    if (size2 && whole && whole !== size2) {
      await res.body?.cancel();
      throw new Error("\u4E0B\u8F7D\u6E90\u7ED9\u7684\u4E0D\u662F\u8FD9\u4E2A\u6A21\u578B\u6587\u4EF6\uFF08\u5927\u5C0F\u5BF9\u4E0D\u4E0A\uFF09\uFF0C\u591A\u534A\u662F\u7F51\u7EDC\u8981\u5148\u767B\u5F55\uFF0C\u6216\u8005\u4E0B\u8F7D\u6E90\u51FA\u4E86\u95EE\u9898");
    }
    if (offset && res.status === 206 && range?.start !== offset) {
      await res.body?.cancel();
      throw Object.assign(new Error("\u8FD9\u4E2A\u4E0B\u8F7D\u6E90\u63A5\u4E0D\u4E0A\u5DF2\u4E0B\u8F7D\u7684\u90E8\u5206\uFF0C\u6362\u4E0B\u4E00\u4E2A"), { noResume: true });
    }
    if (offset && res.status !== 206) {
      await dropPart(part, onBytes);
      offset = 0;
      memo.hash = createHash("sha256");
      memo.bytes = 0;
    }
    const out = createWriteStream(part, { flags: offset ? "a" : "w" });
    await pipeline(res.body, async function* (source) {
      for await (const chunk of source) {
        bump();
        windowBytes += chunk.length;
        memo.hash.update(chunk);
        memo.bytes += chunk.length;
        onBytes?.(chunk.length);
        yield chunk;
      }
    }, out, { signal: both });
  } catch (err) {
    if (stalled.signal.aborted && !signal.aborted) throw new Error("\u4E0B\u8F7D\u5361\u4F4F\u8D85\u8FC7 1 \u5206\u949F");
    if (tooSlow.signal.aborted && !signal.aborted) throw new Error("\u8FD9\u4E2A\u4E0B\u8F7D\u6E90\u592A\u6162\uFF0C\u6362\u4E0B\u4E00\u4E2A");
    throw err;
  } finally {
    clearTimeout(timer);
    if (slowTimer) clearInterval(slowTimer);
  }
}
var locks = /* @__PURE__ */ new Map();
var isLocked = (key) => locks.has(key);
async function withLock(key, signal, onWait, fn2) {
  if (signal.aborted) throw new Error("\u5DF2\u53D6\u6D88");
  while (locks.has(key)) {
    onWait?.();
    const cancelled = new Promise((resolve2) => signal.addEventListener("abort", resolve2, { once: true }));
    await Promise.race([locks.get(key).catch(() => {
    }), cancelled]);
    if (signal.aborted) throw new Error("\u5DF2\u53D6\u6D88");
  }
  const work = fn2();
  locks.set(key, work);
  try {
    return await work;
  } finally {
    locks.delete(key);
  }
}
async function ensureBlob(o) {
  const target = blobPath(o.blobsDir, o.sha256);
  return withLock(target, o.signal, () => o.onSource?.("\u53E6\u4E00\u4E2A\u4E0B\u8F7D\u4EFB\u52A1"), async () => existsSync2(target) ? target : fetchBlob(o, target));
}
async function fetchBlob(o, target) {
  await mkdir(o.blobsDir, { recursive: true });
  const part = `${target}.part`;
  let lastError = null;
  const mismatched = /* @__PURE__ */ new Set();
  const restarted = /* @__PURE__ */ new Set();
  const noResume = /* @__PURE__ */ new Set();
  const memo = { bytes: 0, hash: null };
  for (let round = 0; round < ROUNDS; round++) {
    lastError = null;
    for (const [i, source] of o.sources.entries()) {
      if (mismatched.has(source.name)) continue;
      const slow = round === 0 && o.sources.slice(i + 1).some((s) => !mismatched.has(s.name)) ? o.slow ?? SLOW : null;
      if (o.signal.aborted) throw new Error("\u5DF2\u53D6\u6D88");
      o.onSource?.(source.name);
      const before = await sizeOf(part);
      try {
        await fetchInto(source.url, part, memo, { size: o.size, signal: o.signal, onBytes: o.onBytes, slow, onVerify: (on) => o.onSource?.(on ? "\u6838\u5BF9\u6587\u4EF6" : source.name) });
      } catch (err) {
        if (o.signal.aborted) throw err;
        lastError = tellingError(lastError, err);
        if (err.mismatch) mismatched.add(source.name);
        if (err.noResume) {
          noResume.add(source.name);
          if (o.sources.every((x) => mismatched.has(x.name) || noResume.has(x.name))) {
            await dropPart(part, o.onBytes);
            noResume.clear();
          }
        }
        continue;
      }
      const got = await sizeOf(part);
      if (got < o.size) {
        lastError = new Error(`\u6587\u4EF6\u4E0D\u5B8C\u6574\uFF08${got}/${o.size}\uFF09`);
        continue;
      }
      const digest = memo.bytes === got ? memo.hash.copy().digest("hex") : await hashFile(part, { signal: o.signal });
      if (got !== o.size || digest !== o.sha256.toLowerCase()) {
        await dropPart(part, o.onBytes);
        if (before > 0 && !restarted.has(source.name)) {
          restarted.add(source.name);
          lastError = new Error("\u7EED\u4F20\u7684\u6587\u4EF6\u5BF9\u4E0D\u4E0A\uFF0C\u4ECE\u5934\u91CD\u65B0\u4E0B\u8F7D");
          continue;
        }
        mismatched.add(source.name);
        lastError = new Error("\u4E0B\u8F7D\u5230\u7684\u6587\u4EF6\u548C\u63D2\u4EF6\u8BB0\u5F55\u7684\u7248\u672C\u4E0D\u4E00\u81F4");
        continue;
      }
      await rename(part, target);
      return target;
    }
    if (mismatched.size === o.sources.length) break;
  }
  if (mismatched.size === o.sources.length) throw new Error("\u6A21\u578B\u6587\u4EF6\u5728\u4E0A\u6E38\u88AB\u66F4\u65B0\u4E86\uFF0C\u548C\u63D2\u4EF6\u8BB0\u5F55\u7684\u7248\u672C\u5BF9\u4E0D\u4E0A\u3002\u8BF7\u66F4\u65B0\u63D2\u4EF6\u540E\u518D\u4E0B\u8F7D\u3002");
  throw new Error(`\u4E0B\u8F7D\u5931\u8D25\uFF1A${plainNetError(lastError)}`);
}
var tellingError = (before, err) => before && err?.message === "fetch failed" ? before : err;
function plainNetError(err) {
  const msg = String(err?.message || "");
  const code = String(err?.cause?.code || "");
  if (!msg) return "\u6240\u6709\u4E0B\u8F7D\u6E90\u90FD\u4E0D\u53EF\u7528";
  if (msg === "fetch failed" || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR/.test(code)) return "\u8FDE\u4E0D\u4E0A\u4E0B\u8F7D\u670D\u52A1\u5668\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u540E\u91CD\u8BD5\uFF08\u5DF2\u4E0B\u8F7D\u7684\u90E8\u5206\u4F1A\u4FDD\u7559\uFF09";
  if (err.code === "ENOSPC") return "\u786C\u76D8\u6EE1\u4E86\uFF0C\u817E\u51FA\u7A7A\u95F4\u540E\u91CD\u8BD5";
  if (msg === "HTTP 429") return "\u4E0B\u8F7D\u670D\u52A1\u5668\u5ACC\u8BF7\u6C42\u592A\u591A\uFF0C\u6682\u65F6\u4E0D\u7ED9\u4E0B\uFF0C\u8FC7\u51E0\u5206\u949F\u518D\u8BD5";
  if (/^HTTP (403|404|410)$/.test(msg)) return `\u4E0B\u8F7D\u5730\u5740\u5931\u6548\u4E86\uFF08${msg}\uFF09\uFF0C\u8BF7\u66F4\u65B0\u63D2\u4EF6\u540E\u518D\u8BD5`;
  return msg;
}
async function placeBlob(blob, dest, onCopy) {
  await mkdir(dirname3(dest), { recursive: true });
  await rm(dest, { force: true });
  try {
    await link(blob, dest);
  } catch {
    onCopy?.();
    await copyFile(blob, `${dest}.copy`).catch((err) => {
      throw err.code === "ENOSPC" ? new Error(plainNetError(err)) : err;
    });
    await rename(`${dest}.copy`, dest);
  }
}
async function adoptFile(file, { blobsDir, sha256s, size: size2, signal, onBytes, onCopy }) {
  const accepted2 = sha256s.map((h) => h.toLowerCase());
  if (await sizeOf(file) !== size2) return null;
  const digest = await hashFile(file, { signal, onBytes });
  if (!accepted2.includes(digest)) return null;
  await storeFile(file, blobsDir, digest, { signal, onCopy });
  return digest;
}
async function storeFile(file, blobsDir, digest, { signal = new AbortController().signal, onCopy } = {}) {
  const blob = blobPath(blobsDir, digest);
  await mkdir(blobsDir, { recursive: true });
  let waited = false;
  await withLock(blob, signal, () => {
    waited = true;
  }, async () => {
    if (waited && existsSync2(blob)) return;
    const [a, b] = await Promise.all([file, blob].map((f) => stat2(f, { bigint: true }).catch(() => null)));
    if (a && b && a.dev === b.dev && a.ino === b.ino) return;
    await placeBlob(file, blob, onCopy);
  });
  signal.throwIfAborted();
}

// src/quark.js
import { readdir, stat as stat3 } from "node:fs/promises";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname4, join as join3 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
var FREE_DRIVE = 10 * GiB;
var UNDER_WAY = /\.(qkdownloading|downloading|crdownload)$/;
var isShare = (v) => typeof v === "string" && /^https:\/\/pan\.quark\.cn\/s\/[0-9a-zA-Z]{6,40}(\?pwd=[0-9a-zA-Z]{4})?$/.test(v);
var shareNeeds = (bytes, rest = 0) => `${rest ? `\u53BB\u5938\u514B\u4E0B\u7684\u662F\u4E3B\u6587\u4EF6\uFF0C\u53E6\u4E00\u4E2A ${(rest / GiB).toFixed(1)}G \u7684\u5171\u7528\u6587\u4EF6\u7531\u63D2\u4EF6\u81EA\u52A8\u4ECE\u9B54\u642D\u8865\u3002` : ""}\u8981\u5148\u88C5\u597D\u5938\u514B\u7F51\u76D8\u7684\u5BA2\u6237\u7AEF\uFF0C\u7F51\u9875\u548C\u5BA2\u6237\u7AEF\u767B\u5F55\u540C\u4E00\u4E2A\u8D26\u53F7\u3002\u6587\u4EF6\u4F1A\u5148\u5B58\u8FDB\u4F60\u81EA\u5DF1\u7684\u7F51\u76D8\uFF0C\u8981\u6709 ${(bytes / GiB).toFixed(1)}G \u7684\u7A7A\u4F4D\uFF1A\u6CA1\u6709\u4F1A\u5458\u7684\u7F51\u76D8\u4E00\u5171 10G\uFF0C${bytes > FREE_DRIVE ? "\u653E\u4E0D\u4E0B\u8FD9\u4E2A\u6A21\u578B\u3002" : "\u653E\u5F97\u4E0B\uFF0C\u4F46\u4E0B\u8F7D\u4F1A\u88AB\u5938\u514B\u9650\u901F\u3002"}`;
var asked;
async function downloads() {
  const usual = join3(homedir2(), "Downloads");
  if (!isWin) return usual;
  asked ??= runCapture("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8;(New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path"]);
  return (await asked).stdout.trim() || usual;
}
async function clientFolder(told) {
  const usual = await downloads();
  const dir = told || usual;
  return { dir, text: dir === usual ? `\u300C\u4E0B\u8F7D\u300D\u6587\u4EF6\u5939\uFF08${dir}\uFF09` : `\u300C${dir}\u300D` };
}
async function typedFolder(text2) {
  const path = String(text2).trim().replace(/^"(.*)"$/, "$1");
  const st = await stat3(path).catch(() => null);
  if (st?.isDirectory()) return path;
  if (st?.isFile()) return dirname4(path);
  throw Object.assign(new Error("\u6CA1\u6709\u8FD9\u4E2A\u6587\u4EF6\u5939\u3002\u5728\u5938\u514B\u5BA2\u6237\u7AEF\u91CC\u770B\u4E00\u4E0B\u5B83\u628A\u6587\u4EF6\u4E0B\u5230\u4E86\u54EA\u91CC\uFF0C\u628A\u90A3\u4E2A\u6587\u4EF6\u5939\u586B\u8FDB\u6765"), { status: 400 });
}
async function filesIn(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const path = join3(dir, e.name);
    if (e.isFile()) out.push({ name: e.name, path });
    else if (e.isDirectory()) {
      for (const x of await readdir(path, { withFileTypes: true }).catch(() => [])) if (x.isFile()) out.push({ name: x.name, path: join3(path, x.name) });
    }
  }
  return out;
}
function unreadable(dir, err) {
  if (err.code === "ENOENT" || err.code === "ENOTDIR") return `\u7535\u8111\u4E0A\u6CA1\u6709\u300C${dir}\u300D\u8FD9\u4E2A\u6587\u4EF6\u5939\uFF0C\u8BF7\u6539\u6210\u5938\u514B\u5B58\u6587\u4EF6\u7684\u90A3\u4E2A`;
  if (isMac && (err.code === "EPERM" || err.code === "EACCES")) return `\u7CFB\u7EDF\u4E0D\u8BA9\u63D2\u4EF6\u770B\u300C${dir}\u300D\u3002\u5230\u300C\u7CFB\u7EDF\u8BBE\u7F6E > \u9690\u79C1\u4E0E\u5B89\u5168\u6027 > \u6587\u4EF6\u4E0E\u6587\u4EF6\u5939\u300D\u91CC\u5141\u8BB8\uFF0C\u4F1A\u81EA\u52A8\u63A5\u7740\u7B49`;
  return `\u6253\u4E0D\u5F00\u300C${dir}\u300D\u8FD9\u4E2A\u6587\u4EF6\u5939\uFF08${err.code}\uFF09`;
}
async function fromClient({ folder, name, size: size2, signal, take, here = () => false, onStatus = () => {
}, everyMs = 3e3 }) {
  const dot = name.lastIndexOf(".");
  const wrong = /* @__PURE__ */ new Set();
  let last = /* @__PURE__ */ new Map();
  for (; ; ) {
    if (here()) return true;
    const { dir, text: text2 } = await folder();
    let say = `\u5728\u5938\u514B\u7F51\u9875\u91CC\u70B9\u300C\u4E0B\u8F7D\u300D\u6309\u94AE\uFF0C\u5938\u514B\u95EE\u5B58\u5230\u54EA\u91CC\u65F6\uFF0C\u9009${text2}`;
    const files = (await filesIn(dir).catch((err) => {
      say = unreadable(dir, err);
      return [];
    })).filter((f) => f.name.startsWith(name.slice(0, dot)));
    let coming = files.some((f) => UNDER_WAY.test(f.name));
    const now = /* @__PURE__ */ new Map();
    for (const f of files.filter((x) => x.name.endsWith(name.slice(dot)))) {
      const st = await stat3(f.path).catch(() => null);
      if (st?.size === size2) now.set(`${st.mtimeMs} ${f.path}`, f.path);
    }
    for (const [look, path] of now) {
      if (wrong.has(look)) {
        say = `\u300C${path}\u300D\u548C\u539F\u7248\u5BF9\u4E0D\u4E0A\uFF0C\u6CA1\u6709\u7528\u5B83\u3002\u8BF7\u5728\u5938\u514B\u7F51\u9875\u91CC\u91CD\u65B0\u70B9\u4E00\u6B21\u300C\u4E0B\u8F7D\u300D`;
        continue;
      }
      coming = true;
      if (!last.has(look)) continue;
      try {
        const got = await take(path);
        if (got) return got;
        wrong.add(look);
      } catch (err) {
        if (err.code !== "EBUSY") throw err;
      }
    }
    last = now;
    onStatus(coming ? "\u5938\u514B\u5BA2\u6237\u7AEF\u6B63\u5728\u4E0B\u8F7D\uFF0C\u4E0B\u5B8C\u4F1A\u81EA\u52A8\u63A5\u7740\u88C5" : say);
    await sleep(everyMs, null, { signal });
  }
}

// src/split.js
import { existsSync as existsSync3 } from "node:fs";
import { mkdir as mkdir2, open, readFile, rm as rm2, stat as stat4, writeFile } from "node:fs/promises";
import { setTimeout as sleep2 } from "node:timers/promises";
var PARALLEL = 16;
var STALL_MS2 = 6e4;
var DRY_ROUNDS = 6;
var SAVE_MS = 5e3;
var pieceSize = (size2) => (size2 > 2 * 1024 ** 3 ? 16 : 2) << 20;
function pieces(size2) {
  const step = pieceSize(size2);
  return Array.from({ length: Math.ceil(size2 / step) }, (_, i) => [i * step, Math.min(step, size2 - i * step)]);
}
async function* chunksOf(body, signal) {
  const reader = body.getReader();
  let abort;
  const aborted = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort);
  });
  aborted.catch(() => {
  });
  try {
    for (; ; ) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) return;
      yield value;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    reader.cancel().catch(() => {
    });
  }
}
async function fetchPiece(fh, [offset, len], { sources, size: size2, signal, onBytes, onWait, have, live: live2, pace, waitMs = 1e3, slowMs = 15e3 }) {
  const got = () => have.get(offset) || 0;
  let why = null;
  const attempt = async (source) => {
    if (signal.aborted) throw new Error("\u5DF2\u53D6\u6D88");
    const from = got();
    const drop = new AbortController();
    const either = AbortSignal.any([signal, drop.signal]);
    const stall = () => setTimeout(() => {
      why = new Error("\u4E0B\u8F7D\u5361\u4F4F\u8D85\u8FC7 1 \u5206\u949F");
      drop.abort();
    }, STALL_MS2);
    let timer = stall();
    let begun = 0;
    const slow = setInterval(() => {
      if (begun && pace.ms && Date.now() - begun > Math.max(slowMs, 4 * pace.ms)) drop.abort();
    }, Math.min(1e3, slowMs));
    try {
      const res = await fetch(source.url, { headers: { range: `bytes=${offset + from}-${offset + len - 1}` }, redirect: "follow", signal: either });
      const range = res.status === 206 ? rangeOf(res) : null;
      if (range?.start !== offset + from || range.total && range.total !== size2) {
        await res.body?.cancel();
        throw new Error(res.ok ? "\u4E0B\u8F7D\u6E90\u7ED9\u7684\u4E0D\u662F\u8FD9\u4E2A\u6587\u4EF6\uFF0C\u6216\u8005\u4E0D\u652F\u6301\u5206\u6BB5\u4E0B\u8F7D" : `HTTP ${res.status}`);
      }
      for await (const chunk of chunksOf(res.body, either)) {
        clearTimeout(timer);
        timer = stall();
        begun ||= Date.now();
        const data = chunk.subarray(0, len - got());
        for (let at = 0; at < data.length; ) at += (await fh.write(data, at, data.length - at, offset + got() + at)).bytesWritten;
        have.set(offset, got() + data.length);
        live2.add(source);
        onBytes(data.length);
        if (data.length < chunk.length) break;
      }
      if (got() < len) why = new Error("\u4E0B\u8F7D\u4E2D\u9014\u65AD\u5F00");
    } catch (err) {
      if (signal.aborted || err.syscall === "write") throw err;
      if (!drop.signal.aborted) why = tellingError(why, err);
    } finally {
      clearTimeout(timer);
      clearInterval(slow);
    }
    return got() > from;
  };
  for (let dry = 0; dry < DRY_ROUNDS; ) {
    const before = got();
    why = null;
    for (const s of [...sources].sort((a, b) => live2.has(b) - live2.has(a))) {
      while (got() < len && await attempt(s)) ;
      if (got() === len) return;
    }
    dry = got() > before ? 0 : dry + 1;
    if (!dry || dry === DRY_ROUNDS) continue;
    const full = why?.message === "HTTP 429";
    if (full) onWait?.();
    await sleep2(full ? waitMs * 60 : waitMs * 2 ** (dry - 1), null, { signal });
  }
  throw why || new Error("\u4E0B\u8F7D\u6E90\u4E00\u76F4\u6CA1\u6709\u7ED9\u51FA\u6570\u636E");
}
async function fetchPieces(fh, list, o) {
  const stop = new AbortController();
  const shared = { ...o, signal: AbortSignal.any([o.signal, stop.signal]), live: /* @__PURE__ */ new Set(), pace: { ms: 0 } };
  const queue = [...list];
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
    try {
      while (queue.length) {
        const piece = queue.shift();
        const rest = o.have.has(piece[0]);
        const t0 = Date.now();
        await fetchPiece(fh, piece, shared);
        const ms = Date.now() - t0;
        if (!rest) shared.pace.ms = shared.pace.ms ? shared.pace.ms * 0.9 + ms * 0.1 : ms;
      }
    } catch (err) {
      failure ??= err;
      stop.abort();
    }
  }));
  if (failure) throw failure;
}
async function readRecord(record, size2) {
  let list = [];
  try {
    list = JSON.parse(await readFile(record, "utf8"));
  } catch {
  }
  const seen = new Map(Array.isArray(list) ? list.map((x) => Array.isArray(x) ? x : [x, Infinity]) : []);
  return new Map(pieces(size2).filter(([at]) => seen.get(at) > 0).map(([at, len]) => [at, Math.min(len, seen.get(at))]));
}
async function readPart(part, size2) {
  const got = (await stat4(part).catch(() => null))?.size || 0;
  return new Map(pieces(size2).filter(([at]) => at < got).map(([at, len]) => [at, Math.min(len, got - at)]));
}
async function splitCost(blobsDir, f) {
  const blob = blobPath(blobsDir, f.sha256);
  const begun = await stat4(`${blob}.split`).catch(() => null);
  const have = begun ? await readRecord(`${blob}.split.done`, f.size) : await readPart(`${blob}.part`, f.size);
  const fetch2 = f.size - [...have.values()].reduce((a, n) => a + n, 0);
  return { fetch: fetch2, disk: begun ? Math.max(0, f.size - begun.blocks * 512) : fetch2 };
}
async function ensureSplitBlob(o) {
  const target = blobPath(o.blobsDir, o.sha256);
  return withLock(target, o.signal, () => o.onSource?.("\u53E6\u4E00\u4E2A\u4E0B\u8F7D\u4EFB\u52A1"), async () => {
    if (existsSync3(target)) return target;
    const work = `${target}.split`;
    const record = `${work}.done`;
    const part = `${target}.part`;
    const write = async (have2) => {
      const whole = new Map(pieces(o.size));
      await writeFile(`${record}.tmp`, JSON.stringify([...have2].map(([at, n]) => n === whole.get(at) ? at : [at, n])), { flush: true });
      await rename(`${record}.tmp`, record);
    };
    if (!existsSync3(work)) {
      try {
        await mkdir2(o.blobsDir, { recursive: true });
        await write(await readPart(part, o.size));
        if (existsSync3(part)) await rename(part, work);
        else await (await open(work, "w")).close();
      } catch (err) {
        throw new Error(`\u6CA1\u6CD5\u5728\u786C\u76D8\u4E0A\u5EFA\u4E0B\u8F7D\u6587\u4EF6\uFF1A${plainNetError(err)}`);
      }
    }
    const { sources } = o;
    const from = () => o.onSource?.(`${sources[0]?.name || "\u4E0B\u8F7D\u6E90"}\uFF08\u591A\u7EBF\u7A0B\uFF09`);
    from();
    const have = await readRecord(record, o.size);
    const fh = await open(work, "r+");
    let saving = null;
    let savedAt = Date.now();
    const save = () => {
      savedAt = Date.now();
      const now = new Map(have);
      saving ??= fh.datasync().then(() => write(now)).catch(() => {
      }).finally(() => {
        saving = null;
      });
      return saving;
    };
    try {
      const list = pieces(o.size).filter(([at, len]) => (have.get(at) || 0) < len);
      let waiting = false;
      const onWait = () => {
        waiting = true;
        o.onStatus?.("\u4E0B\u8F7D\u670D\u52A1\u5668\u73B0\u5728\u8BF7\u6C42\u592A\u591A\uFF0C\u6682\u65F6\u4E0D\u7ED9\u4E0B\u3002\u4F1A\u81EA\u52A8\u63A5\u7740\u4E0B\uFF0C\u4E0D\u7528\u91CD\u6765");
      };
      await fetchPieces(fh, list, { ...o, sources, have, onWait, onBytes: (n) => {
        if (waiting) {
          waiting = false;
          from();
        }
        o.onBytes?.(n);
        if (Date.now() - savedAt > SAVE_MS) save();
      } });
    } catch (err) {
      if (o.signal.aborted) throw err;
      const why = plainNetError(err);
      throw new Error(`\u4E0B\u8F7D\u5931\u8D25\uFF1A${why}${why.includes("\u4F1A\u4FDD\u7559") ? "" : "\uFF08\u5DF2\u4E0B\u8F7D\u7684\u90E8\u5206\u4F1A\u4FDD\u7559\uFF0C\u7A0D\u540E\u91CD\u8BD5\u4F1A\u63A5\u7740\u4E0B\uFF09"}`);
    } finally {
      await saving;
      await save();
      await fh.close();
    }
    o.onSource?.("\u6838\u5BF9\u6587\u4EF6");
    if (await hashFile(work, { signal: o.signal }) !== o.sha256.toLowerCase()) {
      await rm2(work, { force: true });
      await rm2(record, { force: true });
      throw new Error("\u4E0B\u8F7D\u5230\u7684\u6587\u4EF6\u6CA1\u6709\u901A\u8FC7\u6838\u5BF9\uFF0C\u5DF2\u7ECF\u5220\u6389\u3002\u8BF7\u518D\u4E0B\u8F7D\u4E00\u6B21\uFF1B\u8FD8\u662F\u8FD9\u6837\u7684\u8BDD\uFF0C\u66F4\u65B0\u63D2\u4EF6\u3002");
    }
    await rename(work, target);
    await rm2(record, { force: true });
    return target;
  });
}

// src/remote.js
import { createPublicKey, verify } from "node:crypto";
import { mkdir as mkdir3, readFile as readFile2, writeFile as writeFile2 } from "node:fs/promises";
import { dirname as dirname5 } from "node:path";
var CATALOG_URLS = ["https://bdmx.ai/local-model/catalog.json"];
var PUBLIC_KEY = "xnMXH8eVx9PDiuHptvsSGVm0nyq4TJ4SCYxue3+0jLg=";
var SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
var REFRESH_MS = 6 * 60 * 6e4;
var MAX_BYTES = 2e6;
var HEX64 = /^[0-9a-f]{64}$/;
var isStr = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
var isPosInt = (v) => Number.isInteger(v) && v > 0;
function openEnvelope(text2, publicKey = PUBLIC_KEY) {
  const env = JSON.parse(text2);
  if (!isStr(env?.payload, MAX_BYTES * 2) || !isStr(env?.signature, 200)) throw new Error("not a signed catalog");
  const payload = Buffer.from(env.payload, "base64");
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicKey, "base64")]), format: "der", type: "spki" });
  if (!verify(null, payload, key, Buffer.from(env.signature, "base64"))) throw new Error("catalog signature does not match");
  return JSON.parse(payload.toString("utf8"));
}
var REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;
var validRepo = (r) => typeof r === "string" && REPO.test(r) && !r.includes("..");
var validPath = (p) => isStr(p, 300) && /^[\w.+() -]+(\/[\w.+() -]+)*$/.test(p) && p.endsWith(".gguf") && !p.split("/").some((x) => x === "." || x === ".." || x.endsWith(".") || x.endsWith(" "));
function validModel(m) {
  if (!m || typeof m !== "object") return false;
  if (!/^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/.test(m.id || "")) return false;
  if (!isStr(m.name, 60) || !isStr(m.tagline, 240) || !(m.rank > 0)) return false;
  if (!validRepo(m.repo) || !/^[0-9a-f]{40}$/.test(m.revision || "")) return false;
  if (m.hfRevision !== void 0 && !/^[0-9a-f]{40}$/.test(m.hfRevision)) return false;
  if (m.source !== void 0 && m.source !== "hf" && m.source !== "modelscope") return false;
  if (m.quark && !isShare(m.quark)) return false;
  if (!Array.isArray(m.files) || m.files.length < 1 || m.files.length > 8) return false;
  const names = /* @__PURE__ */ new Set();
  for (const f of m.files) {
    if (!validPath(f?.path)) return false;
    const parts = f.path.split("/");
    const name = parts[parts.length - 1].toLowerCase();
    if (names.has(name)) return false;
    names.add(name);
    if (!isPosInt(f.size) || !HEX64.test(f.sha256 || "")) return false;
    if (f.altSha256 !== void 0 && !(Array.isArray(f.altSha256) && f.altSha256.every((h) => HEX64.test(h)))) return false;
  }
  const resident = m.files.filter((f) => !f.onDemand).reduce((a, f) => a + f.size, 0);
  if (!isPosInt(m.residentBytes) || m.residentBytes !== resident) return false;
  if (!(m.kvBytesPerToken > 0) || m.fixedStateBytes !== void 0 && !(m.fixedStateBytes >= 0)) return false;
  if (m.minRuntimeBuild !== void 0 && !(Number.isInteger(m.minRuntimeBuild) && m.minRuntimeBuild >= 0)) return false;
  if (m.minP !== void 0 && !(m.minP >= 0 && m.minP < 1)) return false;
  return true;
}
function readPayload(p) {
  if (p?.schemaVersion !== 1) throw new Error("catalog format is newer than this plugin");
  if (!isStr(p.issuedAt, 40) || Number.isNaN(Date.parse(p.issuedAt))) throw new Error("catalog has no date");
  const models = (Array.isArray(p.models) ? p.models : []).slice(0, 200);
  const links = (Array.isArray(p.links) ? p.links : []).slice(0, 6).filter((l) => isStr(l?.title, 40) && isStr(l?.url, 300) && l.url.startsWith("https://") && (l.note === void 0 || isStr(l.note, 120))).map((l) => ({ title: l.title, url: l.url, note: l.note || "" }));
  const families = {};
  for (const [key, f] of Object.entries(p.families && typeof p.families === "object" ? p.families : {}).slice(0, 60)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(key) || !isStr(f?.name, 24)) continue;
    families[key] = { name: f.name, vendor: /^[a-z0-9-]{1,20}$/.test(f.vendor || "") ? f.vendor : "", maker: isStr(f.maker, 30) ? f.maker : "", blurb: isStr(f.blurb, 80) ? f.blurb : "" };
  }
  return { issuedAt: p.issuedAt, models, links, families };
}
function mergeCatalog(bundled, remoteModels = []) {
  const out = bundled.map((m) => ({ ...m }));
  const byId = new Map(out.map((m) => [m.id, m]));
  for (const r of remoteModels) {
    const mine = byId.get(r?.id);
    if (mine) {
      if (isStr(r.tagline, 240)) mine.tagline = r.tagline;
      if (r.rank > 0) mine.rank = r.rank;
      if (typeof r.tested === "boolean") mine.tested = r.tested;
      if (isStr(r.grade, 20)) mine.grade = r.grade;
      if (r.quark === "" || isShare(r.quark)) mine.quark = r.quark;
    } else if (validModel(r)) {
      const added = { ...r, online: true };
      out.push(added);
      byId.set(added.id, added);
    }
  }
  return out;
}
var RemoteCatalog = class {
  /** @param {string} cacheFile @param {{urls?:string[], publicKey?:string, fetchImpl?:typeof fetch}} [o] */
  constructor(cacheFile, o = {}) {
    this.cacheFile = cacheFile;
    this.urls = o.urls || (process.env.LOCAL_MODEL_CATALOG_URL ? [process.env.LOCAL_MODEL_CATALOG_URL] : CATALOG_URLS);
    this.publicKey = o.publicKey || PUBLIC_KEY;
    this.envelope = "";
    this.fetchImpl = o.fetchImpl || fetch;
    this.payload = null;
    this.checkedAt = 0;
    this.loaded = false;
    this.refreshing = null;
  }
  /** The last verified list from disk, so the page is right at once and works offline. */
  async load() {
    if (this.loaded) return this.payload;
    this.loaded = true;
    try {
      const cached2 = JSON.parse(await readFile2(this.cacheFile, "utf8"));
      this.payload = readPayload(openEnvelope(cached2.envelope, this.publicKey));
      this.envelope = cached2.envelope;
      this.checkedAt = Math.min(Number(cached2.checkedAt) || 0, Date.now());
    } catch {
      this.payload = null;
    }
    return this.payload;
  }
  stale() {
    return Date.now() - this.checkedAt > REFRESH_MS;
  }
  /**
   * Fetch the list from the first source that answers with a valid signature. Returns true when the list changed.
   * Nothing about the user or the computer is sent: it is a plain GET. Every failure is silent.
   */
  refresh() {
    if (!this.refreshing) this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }
  async doRefresh() {
    await this.load();
    for (const url of this.urls) {
      try {
        const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(8e3), redirect: "follow" });
        if (!res.ok) continue;
        const text2 = await res.text();
        if (text2.length > MAX_BYTES * 2) continue;
        const next = readPayload(openEnvelope(text2, this.publicKey));
        this.checkedAt = Date.now();
        const newer = !this.payload || Date.parse(next.issuedAt) > Date.parse(this.payload.issuedAt);
        if (newer) {
          this.payload = next;
          this.envelope = text2;
        }
        await this.save(this.envelope);
        return newer;
      } catch {
      }
    }
    this.checkedAt = Date.now();
    return false;
  }
  async save(envelope) {
    await mkdir3(dirname5(this.cacheFile), { recursive: true });
    const tmp = `${this.cacheFile}.${process.pid}.tmp`;
    await writeFile2(tmp, JSON.stringify({ checkedAt: this.checkedAt, envelope }));
    await rename(tmp, this.cacheFile);
  }
};

// src/library.js
function loadCatalog() {
  return JSON.parse(readFileSync3(join4(PLUGIN_DIR, "catalog", "models.json"), "utf8")).models;
}
function loadFamilies() {
  return JSON.parse(readFileSync3(join4(PLUGIN_DIR, "catalog", "models.json"), "utf8")).families || {};
}
var PARTIAL = [".part", ".split", ".split.done", ".copy"];
async function statOf(file) {
  try {
    return await stat5(file);
  } catch {
    return null;
  }
}
var quarkOnly = (m) => Object.assign(new Error(`${m.name} \u53EA\u80FD\u4ECE\u5938\u514B\u7F51\u76D8\u4E0B\u8F7D\uFF0C\u63D2\u4EF6\u4E0D\u518D\u4ECE\u6D77\u5916\u4E0B\u3002\u8BF7\u5237\u65B0\u300C\u672C\u5730\u6A21\u578B\u300D\u9875\u9762\uFF0C\u518D\u70B9\u4E00\u6B21\u300C\u4E0B\u8F7D\u5E76\u542F\u52A8\u300D\uFF0C\u6309\u63D0\u793A\u5728\u5938\u514B\u91CC\u4E0B\u8F7D`), { status: 400 });
var Library = class {
  /** How often to look for the file the Quark client downloads (the tests look faster). */
  lookEveryMs = 3e3;
  constructor(paths, catalog = loadCatalog()) {
    this.paths = paths;
    this.catalog = catalog;
  }
  model(id) {
    const m = this.catalog.find((x) => x.id === id);
    if (!m) throw Object.assign(new Error("\u6CA1\u6709\u8FD9\u4E2A\u6A21\u578B"), { status: 404 });
    return m;
  }
  fileDest(m, f) {
    return join4(this.paths.models, m.id, basename2(f.path));
  }
  async manifest(m) {
    try {
      return JSON.parse(await readFile3(join4(this.paths.models, m.id, "manifest.json"), "utf8")).files || {};
    } catch {
      return {};
    }
  }
  async writeManifest(m, shas) {
    const files = {};
    for (const f of m.files) {
      const name = basename2(f.path);
      files[name] = { sha: shas[name], mtimeMs: (await stat5(this.fileDest(m, f))).mtimeMs };
    }
    const dir = join4(this.paths.models, m.id);
    await writeFile3(join4(dir, "manifest.json.tmp"), JSON.stringify({ files, entry: m }, null, 2));
    await rename(join4(dir, "manifest.json.tmp"), join4(dir, "manifest.json"));
  }
  async installed(m) {
    if (!existsSync4(join4(this.paths.models, m.id, "manifest.json"))) return false;
    for (const f of m.files) if ((await statOf(this.fileDest(m, f)))?.size !== f.size) return false;
    return true;
  }
  /**
   * The catalog entry each installed model was installed from, by id. The files on disk belong to that entry, not
   * to whatever the online list says today. Entries are held to the same rules as any catalog entry.
   */
  async installedEntries() {
    const out = /* @__PURE__ */ new Map();
    let dirs = [];
    try {
      dirs = await readdir2(this.paths.models, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      try {
        const entry = JSON.parse(await readFile3(join4(this.paths.models, d.name, "manifest.json"), "utf8")).entry;
        if (entry?.id === d.name && validModel(entry)) out.set(d.name, entry);
      } catch {
      }
    }
    return out;
  }
  /**
   * Where a file is fetched from, and whether in parallel pieces (split.js), which is how files only Hugging Face has
   * get here. An uncensored build is never fetched from overseas (2026-12-30): its own files come from its Quark share
   * and have no address here; one it shares byte for byte with an official model in the list (the Qwen4 embedding
   * shard, 11.5 GB) comes from ModelScope, and only from there.
   */
  origin(m, f) {
    if (m.uncensored) {
      for (const x of this.catalog) {
        const same2 = !x.uncensored && x.source !== "hf" && x.files.find((y) => y.sha256 === f.sha256);
        if (same2) return { split: false, sources: [modelSources(x.repo, same2.path, x.revision)[0]] };
      }
      return { split: false, sources: [] };
    }
    return { split: m.source === "hf", sources: modelSources(m.repo, f.path, m.revision, m.source, m.hfRevision) };
  }
  /** What a file still costs, counting a partial one already on disk: bytes to fetch, and new disk space. */
  async cost(m, f) {
    const blob = blobPath(this.paths.blobs, f.sha256);
    if (existsSync4(blob)) return { fetch: 0, disk: 0 };
    if (this.inShare(m, f)) return { fetch: f.size, disk: f.size };
    if (this.origin(m, f).split) return splitCost(this.paths.blobs, f);
    const left = f.size - ((await statOf(`${blob}.part`))?.size || 0);
    return { fetch: left, disk: left };
  }
  /** Whether a file is in the blob store: finished, for this model or another one that has it too. */
  has(f) {
    return existsSync4(blobPath(this.paths.blobs, f.sha256));
  }
  /** Bytes not yet in the blob store (for display). */
  missingBytes(m) {
    return m.files.reduce((n, f) => n + (existsSync4(blobPath(this.paths.blobs, f.sha256)) ? 0 : f.size), 0);
  }
  /** Bytes the download still has to fetch. */
  async remainingBytes(m) {
    let n = 0;
    for (const f of m.files) n += (await this.cost(m, f)).fetch;
    return n;
  }
  /** New disk space the download needs. linked: the Quark client saves its files on the same disk, so they are linked. */
  async roomBytes(m, linked = false) {
    let n = 0;
    for (const f of m.files) if (!linked || !this.inShare(m, f)) n += (await this.cost(m, f)).disk;
    return n;
  }
  /**
   * Plugins 0.1.9 to 0.1.12 made the large uncensored builds by patching a copy of the official file. What an
   * unfinished run left behind (up to 25 GB) helps nobody any more: the copy, and the part of the official file
   * fetched for it. `pending` tells such a run by its entry, which lacks the `whole` mark this version sets. The part
   * stays when the official model is waiting to be downloaded too.
   */
  async dropPatchLeftovers(pending2) {
    const drop = (await readdir2(this.paths.blobs).catch(() => [])).filter((n) => /^[0-9a-f]{64}\.patch(\.tmp)?$/.test(n));
    for (const [id, from] of [["qwen4-35b-a3b-q4-heretic", "qwen4-35b-a3b-q4"], ["qwen4-35b-a3b-q3-heretic", "qwen4-35b-a3b-q3"]]) {
      const official = this.catalog.find((m) => m.id === from);
      if (official && pending2[id] && !pending2[id].whole && !pending2[from]) drop.push(`${official.files[0].sha256}.part`);
    }
    for (const n of drop) await rm3(join4(this.paths.blobs, n), { force: true }).catch(() => {
    });
  }
  /**
   * What only this model has a use for: its finished files, whether it is installed or its download got no further,
   * and unfinished ones. `waiting` are the models whose downloads are to go on (state.json `pending`): what they share
   * with this one stays, like what an installed model uses.
   */
  async ownFiles(m, waiting = []) {
    const named = Object.values(await this.manifest(m)).map((e) => String(e.sha)).filter((sha) => /^[0-9a-f]{64}$/.test(sha));
    const found = [];
    const bytes = (st, sha) => st.nlink > (named.includes(sha) ? 2 : 1) ? 0 : st.blocks * 512;
    for (const sha of /* @__PURE__ */ new Set([...named, ...m.files.map((f) => f.sha256)])) {
      const blob = blobPath(this.paths.blobs, sha);
      for (const end of ["", ...PARTIAL]) {
        const st = await statOf(blob + end);
        if (st && !isLocked(blob)) found.push({ sha, path: blob + end, bytes: bytes(st, sha) });
      }
    }
    if (!found.length) return found;
    const others = /* @__PURE__ */ new Set();
    for (const x of this.catalog) {
      if (x.id === m.id) continue;
      for (const e of Object.values(await this.manifest(x))) others.add(e.sha);
      if (waiting.includes(x.id)) for (const f of x.files) others.add(f.sha256);
    }
    return found.filter((f) => !others.has(f.sha));
  }
  /** Disk space deleting the model gives back, or giving up its unfinished download. */
  async freedOnDelete(m, waiting) {
    return (await this.ownFiles(m, waiting)).reduce((n, f) => n + f.bytes, 0);
  }
  /** Whether the author's Quark share of a build has this file: only what ModelScope does not have is in there. */
  inShare(m, f) {
    return Boolean(m.uncensored) && !this.origin(m, f).sources.length;
  }
  /** What fetching a build from its share puts into the user's own drive. */
  shareBytes(m) {
    return m.files.reduce((n, f) => n + (this.inShare(m, f) ? f.size : 0), 0);
  }
  /** What such a build takes from ModelScope by itself: the rest. */
  sharedBytes(m) {
    return m.files.reduce((n, f) => n + f.size, 0) - this.shareBytes(m);
  }
  /** folder: set when the user fetches with the Quark client; answers with where it saves to (clientFolder in quark.js). */
  async download(m, job, signal, { folder = null } = {}) {
    const byClient = (f) => this.inShare(m, f) && !existsSync4(blobPath(this.paths.blobs, f.sha256));
    const [late, now] = [m.files.filter(byClient), m.files.filter((f) => !byClient(f))];
    if (late.length && !folder) throw quarkOnly(m);
    if (!late.length) job.arrived = true;
    job.total = this.missingBytes({ files: now });
    job.done = job.total - await this.remainingBytes({ ...m, files: now });
    const shas = {};
    for (const f of now) {
      const { split, sources } = this.origin(m, f);
      const o = {
        blobsDir: this.paths.blobs,
        sha256: f.sha256,
        size: f.size,
        sources,
        signal,
        onBytes: (n) => {
          job.done += n;
        },
        onSource: (name) => {
          job.message = name === "\u6838\u5BF9\u6587\u4EF6" ? `\u6B63\u5728\u6838\u5BF9 ${basename2(f.path)}\uFF08\u5927\u6587\u4EF6\u9700\u8981\u4E00\u4E24\u5206\u949F\uFF09` : `\u6B63\u5728\u4ECE${name}\u4E0B\u8F7D ${basename2(f.path)}`;
        },
        onStatus: (s) => {
          job.message = s;
        }
      };
      const blob = await (split ? ensureSplitBlob : ensureBlob)(o);
      await placeBlob(blob, this.fileDest(m, f));
      shas[basename2(f.path)] = f.sha256;
    }
    for (const f of late) {
      await this.takeFromClient(f, job, signal, folder);
      await placeBlob(blobPath(this.paths.blobs, f.sha256), this.fileDest(m, f));
      shas[basename2(f.path)] = f.sha256;
    }
    await this.writeManifest(m, shas);
    await this.dropPartials(late);
  }
  /** Wait for the Quark client to finish a file, check it like any other, and take it over (its own copy stays). */
  async takeFromClient(f, job, signal, folder) {
    const here = () => this.has(f);
    if (here()) return;
    const name = basename2(f.path);
    const step = (arrived) => Object.assign(job, { waiting: !arrived, arrived, done: 0, total: arrived ? f.size : 0 });
    const take = async (file) => {
      step(true);
      job.message = `\u6B63\u5728\u6838\u5BF9 ${name}\uFF08\u5927\u6587\u4EF6\u9700\u8981\u4E00\u4E24\u5206\u949F\uFF09`;
      let ours = null;
      try {
        ours = await adoptFile(file, {
          blobsDir: this.paths.blobs,
          sha256s: [f.sha256],
          size: f.size,
          signal,
          onBytes: (n) => {
            job.done += n;
          },
          onCopy: () => {
            job.message = "\u5938\u514B\u5B58\u5728\u53E6\u4E00\u4E2A\u786C\u76D8\u4E0A\uFF0C\u6B63\u5728\u590D\u5236\u8FC7\u6765";
          }
        });
      } finally {
        if (!ours) step(false);
      }
      return ours;
    };
    step(false);
    await fromClient({ folder, name, size: f.size, signal, take, here, everyMs: this.lookEveryMs, onStatus: (s) => {
      job.message = s;
    } }).finally(() => {
      job.waiting = false;
    });
  }
  /** What unfinished downloads of these files left, once the files came another way. One still running keeps its own. */
  async dropPartials(files) {
    for (const f of files) {
      const blob = blobPath(this.paths.blobs, f.sha256);
      if (!isLocked(blob)) for (const end of PARTIAL) await rm3(blob + end, { force: true });
    }
  }
  /**
   * Use files the user already has: verify against the current and known older uploads, then link them in.
   * `locate(name)` returns where that file is: a folder search, or paths found in other apps (existing.js).
   * `ready`: the hashes, by name, of files that were checked and put in the store a moment ago (pick.js).
   */
  async import(m, locate, job, signal, ready = {}) {
    job.total = m.files.reduce((a, f) => a + f.size, 0);
    const shas = {};
    for (const f of m.files) {
      const name = basename2(f.path);
      if (ready[name]) {
        await placeBlob(blobPath(this.paths.blobs, ready[name]), this.fileDest(m, f));
        shas[name] = ready[name];
        job.done += f.size;
        continue;
      }
      const candidate = await locate(name);
      if (!candidate && this.has(f)) {
        job.message = `\u6B63\u5728\u6821\u9A8C ${name}\uFF08\u5927\u6587\u4EF6\u9700\u8981\u4E00\u4E24\u5206\u949F\uFF09`;
        if (await hashFile(blobPath(this.paths.blobs, f.sha256), { signal, onBytes: (n) => {
          job.done += n;
        } }) !== f.sha256) throw new Error(`${name} \u88AB\u5176\u4ED6\u8F6F\u4EF6\u6539\u52A8\u4E86\uFF0C\u5185\u5BB9\u548C\u539F\u6765\u5BF9\u4E0D\u4E0A\uFF0C\u6CA1\u6709\u5BFC\u5165`);
        await placeBlob(blobPath(this.paths.blobs, f.sha256), this.fileDest(m, f));
        shas[name] = f.sha256;
        continue;
      }
      if (!candidate) throw new Error(`\u6587\u4EF6\u5939\u91CC\u6CA1\u6709\u627E\u5230 ${name}`);
      job.message = `\u6B63\u5728\u6821\u9A8C ${name}\uFF08\u5927\u6587\u4EF6\u9700\u8981\u4E00\u4E24\u5206\u949F\uFF09`;
      const sha = await adoptFile(candidate, { blobsDir: this.paths.blobs, sha256s: [f.sha256, ...f.altSha256 || []], size: f.size, signal, onBytes: (n) => {
        job.done += n;
      } });
      if (!sha) throw new Error(`${name} \u548C\u5B98\u65B9\u6587\u4EF6\u5BF9\u4E0D\u4E0A\uFF08\u5927\u5C0F\u6216\u6821\u9A8C\u503C\u4E0D\u540C\uFF09\uFF0C\u6CA1\u6709\u5BFC\u5165`);
      await placeBlob(blobPath(this.paths.blobs, sha), this.fileDest(m, f));
      shas[name] = sha;
    }
    await this.writeManifest(m, shas);
    await this.dropPartials(m.files);
  }
  /** Re-hash any file whose mtime changed since we verified it. Throws when the content is no longer ours. */
  async verify(m, { signal, onStatus } = {}) {
    const entries = await this.manifest(m);
    let changed = false;
    for (const f of m.files) {
      const name = basename2(f.path);
      const st = await statOf(this.fileDest(m, f));
      const entry = entries[name];
      if (!st || !entry || st.size !== f.size) throw new Error("\u6A21\u578B\u6587\u4EF6\u4E0D\u5B8C\u6574\uFF0C\u8BF7\u5220\u9664\u540E\u91CD\u65B0\u4E0B\u8F7D");
      if (st.mtimeMs === entry.mtimeMs) continue;
      onStatus?.(`${name} \u88AB\u5176\u4ED6\u8F6F\u4EF6\u6539\u52A8\u8FC7\uFF0C\u6B63\u5728\u91CD\u65B0\u6838\u5BF9`);
      if (await hashFile(this.fileDest(m, f), { signal }) !== entry.sha) throw new Error(`${name} \u88AB\u5176\u4ED6\u8F6F\u4EF6\u6539\u52A8\u4E86\uFF0C\u5185\u5BB9\u548C\u539F\u6765\u5BF9\u4E0D\u4E0A\u3002\u8BF7\u5220\u9664\u8FD9\u4E2A\u6A21\u578B\u540E\u91CD\u65B0\u4E0B\u8F7D\u6216\u5BFC\u5165\u3002`);
      changed = true;
    }
    if (changed) await this.writeManifest(m, Object.fromEntries(Object.entries(entries).map(([k, e]) => [k, e.sha])));
  }
  /** Delete an installed model, or what its unfinished download has on disk. */
  async remove(m, waiting) {
    const own = await this.ownFiles(m, waiting);
    await rm3(join4(this.paths.models, m.id), { recursive: true, force: true });
    for (const f of own) await rm3(f.path, { force: true });
  }
};
async function findIn(dir, name) {
  if (existsSync4(join4(dir, name))) return join4(dir, name);
  let entries = [];
  try {
    entries = await readdir2(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isDirectory() && existsSync4(join4(dir, e.name, name))) return join4(dir, e.name, name);
  return null;
}

// src/existing.js
import { existsSync as existsSync5 } from "node:fs";
import { readdir as readdir3 } from "node:fs/promises";
import { homedir as homedir3 } from "node:os";
import { basename as basename3, join as join5 } from "node:path";
function searchRoots(env = process.env, home = homedir3()) {
  return {
    lmstudio: [join5(home, ".lmstudio", "models"), join5(home, ".cache", "lm-studio", "models")],
    ollama: [env.OLLAMA_MODELS || join5(home, ".ollama", "models")],
    hf: [env.HF_HUB_CACHE || join5(env.HF_HOME || join5(home, ".cache", "huggingface"), "hub")],
    modelscope: [env.MODELSCOPE_CACHE ? join5(env.MODELSCOPE_CACHE, "hub") : join5(home, ".cache", "modelscope", "hub")]
  };
}
var SOURCE_LABEL = { lmstudio: "LM Studio", ollama: "Ollama", hf: "Hugging Face \u7F13\u5B58", modelscope: "\u9B54\u642D\u7F13\u5B58", dsh: "DSH \u672C\u5730\u6A21\u578B\u63D2\u4EF6" };
async function subdirs(dir) {
  try {
    return (await readdir3(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join5(dir, e.name));
  } catch {
    return [];
  }
}
async function fileIndex(root, depth) {
  const out = /* @__PURE__ */ new Map();
  const walk = async (dir, d) => {
    let entries = [];
    try {
      entries = await readdir3(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isFile() && !out.has(e.name)) out.set(e.name, join5(dir, e.name));
      else if (e.isDirectory() && d > 0) await walk(join5(dir, e.name), d - 1);
    }
  };
  await walk(root, depth);
  return out;
}
async function scanExisting(roots = searchRoots()) {
  const byName = [];
  for (const root of roots.lmstudio) byName.push({ source: "lmstudio", index: await fileIndex(root, 3) });
  const hfBlobDirs = [];
  for (const root of roots.hf) for (const repo of await subdirs(root)) if (basename3(repo).startsWith("models--")) hfBlobDirs.push(join5(repo, "blobs"));
  return (file, repo) => {
    for (const sha of [file.sha256, ...file.altSha256 || []]) {
      for (const root of roots.ollama) {
        const p = join5(root, "blobs", `sha256-${sha}`);
        if (existsSync5(p)) return { path: p, source: "ollama" };
      }
      for (const dir of hfBlobDirs) {
        const p = join5(dir, sha);
        if (existsSync5(p)) return { path: p, source: "hf" };
      }
      for (const dir of roots.dsh || []) {
        const p = join5(dir, String(sha).toLowerCase());
        if (/^[0-9a-f]{64}$/i.test(String(sha)) && existsSync5(p)) return { path: p, source: "dsh" };
      }
    }
    for (const root of roots.modelscope) {
      for (const p of [join5(root, "models", repo, file.path), join5(root, repo, file.path)]) if (existsSync5(p)) return { path: p, source: "modelscope" };
    }
    const name = basename3(file.path);
    for (const { source, index } of byName) if (index.has(name)) return { path: index.get(name), source };
    return null;
  };
}
function locateModel(m, lookup) {
  const files = {};
  const sources = [];
  for (const f of m.files) {
    const hit = lookup(f, m.repo);
    if (!hit) return null;
    files[basename3(f.path)] = hit.path;
    sources.push(hit.source);
  }
  const main = sources[0];
  return { files, source: main, label: SOURCE_LABEL[main] };
}

// src/compact.js
var SERVICE = "compaction";
var THRESHOLD_RATIO = 0.75;
var HEADROOM_TOKENS = 4096;
var RETAIN_TOKENS = 4096;
var MIN_SUMMARY_TOKENS = 4096;
function policyOf(provider, model, context) {
  if (!(context >= 65536)) return null;
  return {
    provider,
    model,
    thresholdRatio: THRESHOLD_RATIO,
    headroomTokens: HEADROOM_TOKENS,
    // The longest summary; unset it would follow the headroom, which a thinking model can use up before it writes one.
    maxTokens: REPLY_TOKENS,
    minSummaryTokens: MIN_SUMMARY_TOKENS,
    retainTokens: RETAIN_TOKENS,
    // DSH 0.4 keeps no messages but quotes the newest ones in the summary, counted the same way (default: 16%).
    quoteTokens: RETAIN_TOKENS
  };
}
function services(ctx) {
  const found = [];
  const store = ctx?.reflect?.store;
  if (!store) return found;
  for (const key of Object.getOwnPropertySymbols(store)) {
    const impl = store[key];
    if (impl?.name === SERVICE && impl.value) found.push(impl.value);
  }
  return found;
}
var takesPolicies = (service) => Array.isArray(service.config?.modelPolicies);
function withPolicy(config, provider, policy) {
  const others = config.modelPolicies.filter((p) => p.provider !== provider);
  return Object.freeze({ ...config, modelPolicies: Object.freeze(policy ? [...others, Object.freeze({ ...policy })] : others) });
}
function setPolicy(ctx, provider, policy) {
  let all = [];
  let before = [];
  try {
    all = services(ctx);
    before = all.map((service) => service.config);
    const everywhere = all.length > 0 && all.every(takesPolicies);
    for (const service of all.filter(takesPolicies)) service.config = withPolicy(service.config, provider, everywhere ? policy : null);
    return everywhere && Boolean(policy);
  } catch (err) {
    all.forEach((service, i) => {
      try {
        service.config = before[i];
      } catch {
      }
    });
    ctx?.logger?.("local-model")?.warn?.(`compaction rule not set: ${err.message}`);
    return false;
  }
}
function compactionRule(ctx, provider) {
  let policy = null;
  const fill = () => {
    if (!policy) return;
    try {
      for (const service of services(ctx).filter(takesPolicies)) {
        if (!service.config.modelPolicies.some((p) => p.provider === provider && p.model === policy.model)) service.config = withPolicy(service.config, provider, policy);
      }
    } catch (err) {
      ctx?.logger?.("local-model")?.warn?.(`compaction rule not added to a new service: ${err.message}`);
    }
  };
  ctx?.on?.("session/event", (_session, event) => {
    if (event?.type === "turn/start") fill();
  });
  return {
    /** @returns {boolean} whether DSH shortens by our rule now, so the route may state the real window */
    use(model, context) {
      policy = policyOf(provider, model, context);
      const set = setPolicy(ctx, provider, policy);
      if (!set) policy = null;
      return set;
    },
    drop() {
      policy = null;
      setPolicy(ctx, provider, null);
    }
  };
}

// src/link.js
var PROVIDER = "local-model";
var KEY_ENV = "DSH_LOCAL_MODEL_KEY";
var PI_AI = "llm-pi-ai";
var DEFAULT_MODEL = "agent-default-model";
function ensureKey(env = process.env, key) {
  if (key) env[KEY_ENV] = key;
  else if (!env[KEY_ENV]) env[KEY_ENV] = "local";
}
async function ensureStoredKey(ctx, key) {
  const credentials = ctx.get("credentials");
  if (!credentials) return;
  if (key) return credentials.set(KEY_ENV, key);
  const info = await credentials.describe(KEY_ENV);
  if (!info?.configured) await credentials.set(KEY_ENV, "local");
}
var REPLY_TOKENS = 8192;
var DSH_HEADROOM = 65536;
function statedWindow(context) {
  return context >= 65536 ? Math.floor(context * 0.75) + REPLY_TOKENS + DSH_HEADROOM : context;
}
var STREAM_IDLE_MS = 30 * 6e4;
function providerRoute({ port, modelId, name, context, real = false }) {
  return {
    displayName: "\u672C\u5730\u6A21\u578B",
    api: "openai-completions",
    baseURL: `http://127.0.0.1:${port}/v1`,
    apiKeyEnv: KEY_ENV,
    streamIdleTimeoutMs: STREAM_IDLE_MS,
    models: [{ id: modelId, name, contextWindow: real ? context : statedWindow(context), maxTokens: REPLY_TOKENS, reasoningEfforts: false }]
  };
}
function settingsOf(ctx) {
  const settings = ctx.get("settings");
  if (!settings) throw new Error("\u8FD9\u4E2A\u7248\u672C\u7684 DSH \u6CA1\u6709\u5F00\u653E\u8BBE\u7F6E\u63A5\u53E3\uFF0C\u8BF7\u5728\u300C\u8BBE\u7F6E \u2192 \u6A21\u578B\u300D\u91CC\u624B\u52A8\u6DFB\u52A0\u81EA\u5B9A\u4E49\u6A21\u578B API");
  return settings;
}
function describe(settings, ns) {
  return settings.describe({ redactSecrets: true }).find((d) => d.ns === ns) || null;
}
async function whenUnlocked(write, { signal, tries = 30, pause = 2e3 } = {}) {
  for (; ; ) {
    try {
      return await write();
    } catch (err) {
      if (--tries <= 0 || !/writer lock/.test(err?.message)) throw err;
      await new Promise((resolve2) => {
        setTimeout(resolve2, pause).unref();
      });
      if (signal?.aborted) throw err;
    }
  }
}
async function registerModel(ctx, route2, { makeDefault, apiKey }) {
  ensureKey(process.env, apiKey);
  await ensureStoredKey(ctx, apiKey);
  const settings = settingsOf(ctx);
  const pi = describe(settings, PI_AI);
  if (!pi) throw new Error("DSH \u91CC\u6CA1\u6709\u627E\u5230 llm-pi-ai \u6A21\u5757\uFF0C\u65E0\u6CD5\u6DFB\u52A0\u81EA\u5B9A\u4E49\u6A21\u578B");
  await settings.mutate(PI_AI, [{ op: "set", path: ["providers", PROVIDER], value: route2 }], pi.revision);
  if (!makeDefault) return { registered: true, isDefault: false };
  const modelId = route2.models[0].id;
  try {
    const dm = describe(settings, DEFAULT_MODEL);
    if (!dm) throw new Error("\u6CA1\u6709\u627E\u5230\u9ED8\u8BA4\u6A21\u578B\u8BBE\u7F6E");
    const previous = dm.value?.provider === PROVIDER ? null : { ...dm.value || {} };
    await settings.mutate(DEFAULT_MODEL, [
      { op: "set", path: ["provider"], value: PROVIDER },
      { op: "set", path: ["model"], value: modelId },
      { op: "unset", path: ["reasoningEffort"] }
    ], dm.revision);
    return { registered: true, isDefault: true, previousDefault: previous };
  } catch (err) {
    return { registered: true, isDefault: false, defaultError: `\u5DF2\u6DFB\u52A0\uFF0C\u4F46\u6CA1\u80FD\u8BBE\u6210\u9ED8\u8BA4\u6A21\u578B\uFF08${err.message}\uFF09\u3002\u53EF\u4EE5\u5728\u5BF9\u8BDD\u6846\u7684\u6A21\u578B\u9009\u62E9\u91CC\u9009\u300C\u672C\u5730\u6A21\u578B\u300D\u3002` };
  }
}
async function unregisterModel(ctx, previousDefault) {
  const settings = ctx.get("settings");
  if (!settings) return false;
  let restored = false;
  const dm = describe(settings, DEFAULT_MODEL);
  if (dm?.value?.provider === PROVIDER) {
    const prev = previousDefault?.provider ? previousDefault : null;
    const ops = prev ? [
      { op: "set", path: ["provider"], value: prev.provider },
      { op: "set", path: ["model"], value: prev.model },
      prev.reasoningEffort ? { op: "set", path: ["reasoningEffort"], value: prev.reasoningEffort } : { op: "unset", path: ["reasoningEffort"] }
    ] : [{ op: "unset", path: ["provider"] }, { op: "unset", path: ["model"] }, { op: "unset", path: ["reasoningEffort"] }];
    await settings.mutate(DEFAULT_MODEL, ops, dm.revision);
    restored = true;
  }
  const pi = describe(settings, PI_AI);
  if (pi?.value?.providers?.[PROVIDER]) await settings.mutate(PI_AI, [{ op: "unset", path: ["providers", PROVIDER] }], pi.revision);
  return restored;
}
function linkStatus(ctx) {
  const settings = ctx.get("settings");
  if (!settings) return { available: false };
  const route2 = describe(settings, PI_AI)?.value?.providers?.[PROVIDER] || null;
  const dm = describe(settings, DEFAULT_MODEL)?.value || {};
  return {
    available: true,
    registered: Boolean(route2),
    modelId: route2?.models?.[0]?.id || null,
    baseURL: route2?.baseURL || null,
    isDefault: dm.provider === PROVIDER
  };
}
function dshLink(ctx) {
  const compaction = compactionRule(ctx, PROVIDER);
  return {
    host: "DSH",
    status: () => linkStatus(ctx),
    register: (info, opts) => whenUnlocked(() => registerModel(ctx, providerRoute({ ...info, real: compaction.use(info.modelId, info.context) }), opts), { signal: opts.signal }),
    unregister: (previousDefault) => {
      compaction.drop();
      return unregisterModel(ctx, previousDefault);
    }
  };
}

// src/measure.js
import { readFileSync as readFileSync4 } from "node:fs";
import { basename as basename4, join as join7 } from "node:path";

// src/runtime.js
import { existsSync as existsSync6 } from "node:fs";
import { copyFile as copyFile2, mkdir as mkdir4, readdir as readdir4, rm as rm4, stat as stat6 } from "node:fs/promises";
import { join as join6 } from "node:path";
var RUNTIME_BUILD = 12973;
var TAG = `b${RUNTIME_BUILD}`;
var ASSETS = {
  "darwin-arm64": { file: `llama-${TAG}-bin-macos-arm64.tar.gz`, size: 17065928, sha256: "532a020383a8f6a6431a5ea84bf8c65e5cfa8e6be6a89d1f6ef40d5a283b366e", backend: "metal" },
  "win32-x64": { file: `llama-${TAG}-bin-win-vulkan-x64.zip`, size: 38599366, sha256: "773341304d3cec928b746586ecc2d7d08a8a03e12dbaef13bc01b5353b1de87e", backend: "vulkan" },
  "linux-x64": { file: `llama-${TAG}-bin-ubuntu-vulkan-x64.tar.gz`, size: 36501538, sha256: "aadbc4fdc0ea7fea4ed613768fa225f8fe2742b6d85c3cfb8363a8748b2297fa", backend: "vulkan" },
  "linux-arm64": { file: `llama-${TAG}-bin-ubuntu-vulkan-arm64.tar.gz`, size: 29300770, sha256: "8ec919d3c2cb9ea3d4e9809d5121db68707c516f265f5a99f7ed91eab38bafcb", backend: "vulkan" }
};
function assetFor(platform2 = process.platform, arch = process.arch) {
  return ASSETS[`${platform2}-${arch}`] || null;
}
var MS_MIRROR = { repo: "modelmoree/llama.cpp-releases", commit: "f6f7dc0187fea4006d8262a967888cb8b510998e" };
function runtimeSources(file) {
  const url = `https://github.com/ggml-org/llama.cpp/releases/download/${TAG}/${file}`;
  return [
    { name: "\u9B54\u642D", url: `https://modelscope.cn/models/${MS_MIRROR.repo}/resolve/${MS_MIRROR.commit}/llama.cpp/${TAG}/${file}` },
    { name: "GitHub \u52A0\u901F", url: `https://gh-proxy.com/${url}` },
    { name: "GitHub", url }
  ];
}
function systemSupport(platform2 = process.platform, arch = process.arch) {
  if (assetFor(platform2, arch)) return { ok: true, reason: "" };
  if (platform2 === "darwin") return { ok: false, reason: "\u8FD9\u53F0 Mac \u7528\u7684\u662F Intel \u82AF\u7247\uFF0C\u672C\u5730\u6A21\u578B\u53EA\u652F\u6301\u82F9\u679C\u82AF\u7247\uFF08M \u7CFB\u5217\uFF09\u7684 Mac\u3002\u53EF\u4EE5\u7EE7\u7EED\u7528 DSH \u7684\u5728\u7EBF\u6A21\u578B\u3002" };
  return { ok: false, reason: `\u672C\u5730\u6A21\u578B\u6682\u4E0D\u652F\u6301\u8FD9\u4E2A\u7CFB\u7EDF\uFF08${platform2}-${arch}\uFF09\u3002\u76EE\u524D\u652F\u6301\u82F9\u679C\u82AF\u7247\u7684 Mac\u300164 \u4F4D Windows \u548C Linux\u3002\u53EF\u4EE5\u7EE7\u7EED\u7528 DSH \u7684\u5728\u7EBF\u6A21\u578B\u3002` };
}
function runtimeDir(runtimeRoot) {
  return join6(runtimeRoot, TAG);
}
async function findFile(dir, name) {
  for (const entry of await readdir4(dir, { withFileTypes: true })) {
    const full = join6(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = await findFile(full, name);
      if (hit) return hit;
    } else if (entry.name === name) {
      return full;
    }
  }
  return null;
}
var SERVER_EXE = isWin ? "llama-server.exe" : "llama-server";
async function installedServer(runtimeRoot) {
  const dir = runtimeDir(runtimeRoot);
  if (!existsSync6(dir)) return null;
  return findFile(dir, SERVER_EXE);
}
async function unpack(archive, dest) {
  if (!isWin) return runCapture("tar", ["-xf", archive, "-C", dest], { timeout: 3e5 });
  const sysTar = join6(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "tar.exe");
  const r = await runCapture(sysTar, ["-xf", archive, "-C", dest], { timeout: 3e5 });
  if (r.code === 0) return r;
  const zip = `${archive}.zip`;
  await copyFile2(archive, zip);
  try {
    return await runCapture("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`], { timeout: 3e5 });
  } finally {
    await rm4(zip, { force: true });
  }
}
var installing = null;
function installRuntime(o) {
  if (!installing) installing = doInstall(o).finally(() => {
    installing = null;
  });
  return installing;
}
async function doInstall({ runtimeRoot, blobsDir, signal, job }) {
  const existing2 = await installedServer(runtimeRoot);
  if (existing2) return existing2;
  const asset = assetFor();
  if (!asset) throw new Error(systemSupport().reason);
  job.total = asset.size;
  job.done = (await stat6(`${blobPath(blobsDir, asset.sha256)}.part`).catch(() => null))?.size || 0;
  const blob = await ensureBlob({
    blobsDir,
    sha256: asset.sha256,
    size: asset.size,
    sources: runtimeSources(asset.file),
    signal,
    onBytes: (n) => {
      job.done += n;
    },
    onSource: (name) => {
      job.message = name === "\u6838\u5BF9\u6587\u4EF6" ? "\u6B63\u5728\u6838\u5BF9\u5DF2\u4E0B\u8F7D\u7684\u90E8\u5206" : `\u6B63\u5728\u4ECE${name}\u4E0B\u8F7D\u63A8\u7406\u5F15\u64CE`;
    }
  });
  job.message = "\u6B63\u5728\u89E3\u538B";
  const dir = runtimeDir(runtimeRoot);
  const tmp = `${dir}.tmp`;
  await rm4(tmp, { recursive: true, force: true });
  await mkdir4(tmp, { recursive: true });
  const r = await unpack(blob, tmp);
  if (r.code !== 0) throw new Error(`\u89E3\u538B\u63A8\u7406\u5F15\u64CE\u5931\u8D25\uFF1A${r.stderr.trim().slice(0, 200)}`);
  await rm4(dir, { recursive: true, force: true });
  await rename(tmp, dir);
  const server = await installedServer(runtimeRoot);
  if (!server) throw new Error("\u89E3\u538B\u540E\u6CA1\u6709\u627E\u5230 llama-server\uFF0C\u5B89\u88C5\u5305\u53EF\u80FD\u4E0D\u5B8C\u6574");
  return server;
}

// src/measure.js
var PLUGIN_VERSION = JSON.parse(readFileSync4(join7(PLUGIN_DIR, "package.json"), "utf8")).version;
var without = (obj, key) => Object.fromEntries(Object.entries(obj || {}).filter(([k]) => k !== key));
async function weightsOf(desk, m) {
  const first = basename4(m.files[0].path);
  return (await desk.lib.manifest(m))[first]?.sha || m.files[0].sha256;
}
async function measure(desk, m, info, fit) {
  const s = await desk.store.read();
  const sha = await weightsOf(desk, m);
  const have = s.bench?.[m.id];
  if (have && have.sha === sha && have.build === RUNTIME_BUILD && have.v === BENCH_VERSION) return void shareResults(desk);
  const abort = new AbortController();
  desk.benchRun = { pid: info.pid, modelId: m.id, abort };
  try {
    const draw = { powerW: 0, tempC: 0 };
    let reading = false, done = false;
    const sample = async () => {
      if (reading) return;
      reading = true;
      const d = await gpuDraw().catch(() => null);
      reading = false;
      if (d && !done) {
        draw.powerW = Math.max(draw.powerW, d.powerW);
        draw.tempC = Math.max(draw.tempC, d.tempC);
      }
    };
    const sampler = (await detectHardware()).gpu.kind === "nvidia" ? setInterval(sample, 1e3) : null;
    let r;
    try {
      r = await runBench({ port: info.port, apiKey: s.apiKey, modelId: m.id, signal: abort.signal });
    } finally {
      done = true;
      clearInterval(sampler);
    }
    if (abort.signal.aborted || desk.server.status().pid !== info.pid) return;
    const [mem, battery] = await Promise.all([memoryInUse(info.pid), onBattery()]);
    if (abort.signal.aborted || desk.server.status().pid !== info.pid) return;
    const entry = { ...r, ...mem, gpuPowerW: draw.powerW, gpuTempC: draw.tempC, battery, loadMs: info.loadMs || 0, context: fit.context, sha, build: RUNTIME_BUILD, v: BENCH_VERSION, at: Date.now(), shared: false };
    await desk.store.update((cur) => ({ bench: { ...cur.bench, [m.id]: entry }, failures: without(cur.failures, m.id) }));
  } catch {
    return;
  } finally {
    if (desk.benchRun?.abort === abort) desk.benchRun = null;
  }
  shareResults(desk);
}
function cancelMeasure(desk) {
  desk.benchRun?.abort.abort();
  desk.benchRun = null;
}
async function noteFailure(desk, m, err) {
  await desk.store.update((cur) => ({ failures: { ...cur.failures, [m.id]: { kind: failureKind(err?.message), at: Date.now(), shared: false } } }));
  noteStartFailure(desk, m.id, err);
  shareResults(desk);
}
async function pending(desk) {
  const s = await desk.store.read();
  const hw = await detectHardware();
  const out = [];
  const base = { installId: s.installId || "\uFF08\u4E0A\u4F20\u65F6\u968F\u673A\u751F\u6210\uFF09", pluginVersion: PLUGIN_VERSION, hw };
  for (const [table, entries] of [["bench", s.bench || {}], ["failures", s.failures || {}]]) {
    for (const [id, entry] of Object.entries(entries)) {
      if (entry.shared || entry.declined) continue;
      const model = desk.lib.catalog.find((x) => x.id === id);
      if (!model) continue;
      const fit = fitModel(model, hw, entry.context || s.context, desk.contexts);
      const isBench = table === "bench";
      out.push({
        table,
        id,
        at: entry.at,
        payload: sharePayload({ ...base, battery: entry.battery ?? null, model, sha: entry.sha, build: entry.build || RUNTIME_BUILD, fit: isBench ? { ...fit, context: entry.context || fit.context } : fit, bench: isBench ? entry : null, failure: isBench ? null : entry })
      });
    }
  }
  return out;
}
async function sharePreview(desk) {
  return (await pending(desk)).map((p) => p.payload);
}
var allowed = async (desk) => !desk.closing && (await desk.store.read()).shareBench !== false;
function shareResults(desk) {
  desk.shareQueue = (desk.shareQueue || Promise.resolve()).then(async () => {
    if (!await allowed(desk)) return;
    await desk.store.update((cur) => cur.installId || cur.shareBench === false ? {} : { installId: newInstallId() });
    for (const item of await pending(desk)) {
      if (!await allowed(desk)) return;
      desk.shareAbort = new AbortController();
      const ok = await share(item.payload, { url: desk.shareUrl, signal: desk.shareAbort.signal });
      desk.shareAbort = null;
      if (!ok) continue;
      await desk.store.update((cur) => {
        const entry = cur[item.table]?.[item.id];
        return entry && entry.at === item.at ? { [item.table]: { ...cur[item.table], [item.id]: { ...entry, shared: true } } } : {};
      });
    }
  }).catch(() => {
  });
  return desk.shareQueue;
}
function cancelSharing(desk) {
  desk.shareAbort?.abort();
}
async function setSharing(desk, on) {
  if (on) {
    const s = await desk.store.read();
    await desk.store.update({ shareBench: true, ...s.installId ? {} : { installId: newInstallId() } });
    shareResults(desk);
  } else {
    await desk.store.update({ shareBench: false, installId: null });
    cancelSharing(desk);
  }
}

// src/server.js
import { spawn as spawn2 } from "node:child_process";
import { createWriteStream as createWriteStream2, existsSync as existsSync7 } from "node:fs";
import { mkdir as mkdir5, readFile as readFile4, rm as rm5, writeFile as writeFile4 } from "node:fs/promises";
import { createServer } from "node:net";
import { setPriority } from "node:os";
import { dirname as dirname6, join as join8 } from "node:path";

// src/sleep.js
var IDLE_CHOICES = [0, 10, 15, 30, 60, 120];
function cleanIdle(v) {
  return IDLE_CHOICES.includes(v) ? v : null;
}
function idleArgs(minutes) {
  return Number.isFinite(minutes) && minutes > 0 ? ["--sleep-idle-seconds", String(Math.round(minutes * 60))] : [];
}
function restIn(line) {
  const m = /handle_sleep: server is (entering|exiting) sleeping state/.exec(line);
  if (m) return m[1] === "entering" ? "resting" : "waking";
  return /load_model: initializing|launch_slot_/.test(line) ? "awake" : null;
}
async function wake(desk, { fetchImpl = fetch } = {}) {
  const s = desk.server.status();
  if (!s.running || !s.ready || s.rest !== "resting") return { ok: true, waking: false };
  const { apiKey } = await desk.store.read();
  fetchImpl(`http://127.0.0.1:${s.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: s.modelId, messages: [{ role: "user", content: "hi" }], max_tokens: 1, stream: false, cache_prompt: false }),
    signal: AbortSignal.timeout(10 * 6e4)
  }).then((r) => r.arrayBuffer()).catch(() => {
  });
  return { ok: true, waking: true };
}

// src/server.js
function loadTimeoutMs(bytes = 0) {
  return Math.min(60 * 6e4, Math.max(10 * 6e4, bytes / (30 * 1024 ** 2) * 1e3));
}
var sleep3 = (ms) => new Promise((r) => setTimeout(r, ms));
var live = /* @__PURE__ */ new Set();
process.once("exit", () => {
  for (const c of live) {
    try {
      c.kill();
    } catch {
    }
  }
});
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
async function isLlamaServer(pid) {
  const r = process.platform === "win32" ? await runCapture("tasklist", ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"]) : await runCapture("ps", ["-p", String(pid), "-o", "comm="]);
  return r.code === 0 && /llama-server/i.test(r.stdout);
}
function missingVcRuntime(exeDir, sysRoot = process.env.SystemRoot || "C:\\Windows") {
  const dlls = ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"];
  return dlls.filter((d) => !existsSync7(join8(sysRoot, "System32", d)) && !existsSync7(join8(exeDir, d)));
}
function portBusy(port) {
  return new Promise((resolve2) => {
    const s = createServer();
    s.once("error", () => resolve2(true));
    s.once("listening", () => s.close(() => resolve2(false)));
    s.listen(port, "127.0.0.1");
  });
}
async function freePort(preferred, tries = 100) {
  for (let p = preferred; p < preferred + tries && p <= 65535; p++) if (!await portBusy(p)) return p;
  return 0;
}
function vcRuntimeError(exeDir) {
  if (process.platform !== "win32") return null;
  const missing = missingVcRuntime(exeDir);
  if (!missing.length) return null;
  return new Error(`\u8FD9\u53F0\u7535\u8111\u7F3A\u5C11\u5FAE\u8F6F VC++ \u8FD0\u884C\u5E93\uFF08${missing.join("\u3001")}\uFF09\uFF0C\u63A8\u7406\u5F15\u64CE\u542F\u52A8\u4E0D\u4E86\u3002\u8BF7\u4E0B\u8F7D\u5B89\u88C5 ${VC_REDIST} \uFF0C\u88C5\u5B8C\u518D\u70B9\u4E00\u6B21\u3002`);
}
async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3e3) });
    if (res.ok) return "ok";
    return res.status === 503 ? "loading" : "down";
  } catch {
    return "down";
  }
}
function serverArgs({ modelPath, alias, port, context, gpuLayers, thinking, apiKey, idleMinutes, cacheMiB, minP }) {
  const args2 = [
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    // llama-server answers any web page (CORS *): a key keeps pages in the browser from using the model.
    ...apiKey ? ["--api-key", apiKey] : [],
    "-m",
    modelPath,
    "--alias",
    alias,
    "-c",
    String(context),
    "--parallel",
    "1",
    "--jinja",
    "--flash-attn",
    "on",
    "--metrics"
  ];
  if (gpuLayers === "all") args2.push("-ngl", "999");
  if (gpuLayers === "auto") args2.push("--load-mode", "none");
  if (gpuLayers === "none") args2.push("-ngl", "0");
  if (!thinking) args2.push("--reasoning", "off");
  if (Number.isFinite(minP)) args2.push("--min-p", String(minP));
  args2.push(...idleArgs(idleMinutes));
  if (Number.isInteger(cacheMiB) && cacheMiB >= 0) args2.push("--cache-ram", String(cacheMiB));
  return args2;
}
function overflowIn(line) {
  const m = /request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/.exec(line);
  return m ? { promptTokens: Number(m[1]), context: Number(m[2]) } : null;
}
var ModelServer = class {
  /**
   * @param {string} logDir
   * @param {() => void} [onCrash] called when a ready server exits on its own (crash, killed from outside)
   * @param {(hit:{modelId:string, promptTokens:number, context:number}) => void} [onOverflow] a request was refused for being longer than the context
   */
  constructor(logDir, onCrash, onOverflow) {
    this.logDir = logDir;
    this.onCrash = onCrash;
    this.onOverflow = onOverflow;
    this.child = null;
    this.info = null;
    this.lastError = "";
    this.pidFile = join8(logDir, "server.json");
  }
  /** A llama-server we started before DSH died without stopping it (closed terminal, force quit): stop it now. */
  async reapOrphan() {
    let rec;
    try {
      rec = JSON.parse(await readFile4(this.pidFile, "utf8"));
    } catch {
      return;
    }
    const pid = Number(rec?.pid);
    const host = Number(rec?.host);
    if (host > 0 && host !== process.pid && alive(host)) return;
    if (pid > 0 && pid !== this.child?.pid && alive(pid) && await isLlamaServer(pid)) {
      try {
        process.kill(pid);
      } catch {
      }
      for (let i = 0; i < 16 && alive(pid); i++) await sleep3(500);
      if (alive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
        }
      }
    }
    await rm5(this.pidFile, { force: true });
  }
  async recordPid(pid) {
    const tmp = `${this.pidFile}.${process.pid}.tmp`;
    await writeFile4(tmp, JSON.stringify({ pid, host: process.pid }));
    await rename(tmp, this.pidFile);
  }
  /** Remove the record of our own server only: another DSH sharing the folder may have written its own since. */
  async forgetPid(pid) {
    try {
      if (Number(JSON.parse(await readFile4(this.pidFile, "utf8"))?.pid) !== pid) return;
    } catch {
      return;
    }
    await rm5(this.pidFile, { force: true });
  }
  get running() {
    return Boolean(this.child && this.child.exitCode === null);
  }
  /**
   * Start llama-server and wait until it answers /health.
   * `port` is the preferred port: when it is taken, the next free one is used and reported in the returned info.
   * `args` may be a function of the port actually used.
   * `bytes` is the size of the model files: larger ones are given longer to load.
   * @param {{exe:string, args:string[]|((port:number)=>string[]), port:number, modelId:string, context:number, bytes?:number, signal?:AbortSignal, onStatus?:(s:string)=>void}} o
   */
  async start(o) {
    await this.stop();
    await this.reapOrphan();
    const vc = vcRuntimeError(dirname6(o.exe));
    if (vc) throw vc;
    const port = await freePort(o.port);
    if (!port) throw new Error(`\u7AEF\u53E3 ${o.port} \u548C\u5B83\u540E\u9762\u7684 100 \u4E2A\u7AEF\u53E3\u90FD\u88AB\u5360\u7528\u4E86\uFF0C\u8BF7\u5728\u8BBE\u7F6E\u91CC\u6362\u4E00\u4E2A\u7AEF\u53E3`);
    const args2 = typeof o.args === "function" ? o.args(port) : o.args;
    const logFile = join8(this.logDir, "server.log");
    await mkdir5(dirname6(logFile), { recursive: true });
    const log = createWriteStream2(logFile, { flags: "w" });
    log.on("error", () => {
    });
    const child = spawn2(o.exe, args2, { cwd: dirname6(o.exe), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (process.platform === "win32" && child.pid) {
      try {
        setPriority(child.pid, 0);
      } catch {
      }
    }
    if (child.pid) {
      live.add(child);
      this.recordPid(child.pid).catch(() => {
      });
    }
    let tail = "";
    let spawnError = null;
    const keep = () => {
      let partial = "";
      return (d) => {
        log.write(d);
        tail = (tail + d).slice(-4e3);
        const lines = (partial + d).split("\n");
        partial = lines.pop().slice(-2e3);
        for (const line of lines) {
          const hit = overflowIn(line);
          if (hit) {
            try {
              this.onOverflow?.({ modelId: o.modelId, ...hit });
            } catch {
            }
          }
          const rest = restIn(line);
          if (rest && this.child === child && this.info) this.info.rest = rest;
        }
      };
    };
    child.stdout?.on("data", keep());
    child.stderr?.on("data", keep());
    child.on("error", (err) => {
      spawnError = err;
      log.end();
    });
    child.on("exit", (code, signal) => {
      live.delete(child);
      this.forgetPid(child.pid).catch(() => {
      });
      log.end();
      if (this.child !== child) return;
      this.lastError = explain(tail, signal, code);
      const wasReady = this.info?.ready;
      this.child = null;
      this.info = null;
      if (wasReady) this.onCrash?.();
    });
    this.child = child;
    this.info = { modelId: o.modelId, port, context: o.context, pid: child.pid, startedAt: Date.now(), ready: false };
    this.lastError = "";
    const limit = loadTimeoutMs(o.bytes);
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      if (o.signal?.aborted) {
        await this.stop();
        throw new Error("\u5DF2\u53D6\u6D88");
      }
      if (spawnError) {
        this.child = null;
        this.info = null;
        throw new Error(`\u63A8\u7406\u5F15\u64CE\u6CA1\u80FD\u542F\u52A8\uFF08${spawnError.code || spawnError.message}\uFF09\uFF0C\u53EF\u4EE5\u5728\u8BBE\u7F6E\u91CC\u67E5\u770B\u65E5\u5FD7\uFF0C\u6216\u5220\u9664\u540E\u91CD\u65B0\u5B89\u88C5`);
      }
      if (child.exitCode !== null || child.signalCode) {
        this.lastError = explain(tail, child.signalCode, child.exitCode);
        this.child = null;
        throw new Error(this.lastError);
      }
      const h = await health(port);
      if (h === "ok") {
        this.info.ready = true;
        this.info.loadMs = Date.now() - this.info.startedAt;
        return this.info;
      }
      const mins = Math.floor((Date.now() - this.info.startedAt) / 6e4);
      const doing = h === "loading" ? "\u6B63\u5728\u628A\u6A21\u578B\u8BFB\u8FDB\u5185\u5B58" : "\u6B63\u5728\u542F\u52A8\u63A8\u7406\u5F15\u64CE";
      o.onStatus?.(mins < 2 ? doing : `${doing}\uFF0C\u5DF2\u7ECF ${mins} \u5206\u949F\uFF08\u6A21\u578B\u5927\u6216\u786C\u76D8\u6162\u7684\u65F6\u5019\u8981\u591A\u7B49\u4E00\u4F1A\u513F\uFF09`);
      await new Promise((r) => setTimeout(r, 1500));
    }
    await this.stop();
    throw new Error(`\u6A21\u578B\u52A0\u8F7D\u8D85\u8FC7 ${Math.round(limit / 6e4)} \u5206\u949F\uFF0C\u5DF2\u505C\u6B62\u3002\u53EF\u4EE5\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u518D\u8BD5\uFF1B\u6A21\u578B\u653E\u5728\u673A\u68B0\u786C\u76D8\u6216\u79FB\u52A8\u786C\u76D8\u4E0A\u7684\u8BDD\uFF0C\u632A\u5230\u56FA\u6001\u786C\u76D8\u4F1A\u5FEB\u5F88\u591A\u3002`);
  }
  async stop() {
    const child = this.child;
    this.child = null;
    this.info = null;
    if (!child || child.exitCode !== null || child.pid === void 0) return;
    child.kill();
    const exited = new Promise((r) => child.once("exit", r));
    const timeout = new Promise((r) => setTimeout(r, 8e3, "timeout"));
    if (await Promise.race([exited, timeout]) === "timeout") child.kill("SIGKILL");
  }
  status() {
    return this.running ? { ...this.info, running: true } : { running: false, error: this.lastError };
  }
};
var VC_REDIST = "https://aka.ms/vs/17/release/vc_redist.x64.exe";
var BROKEN_ENGINE = `\u63A8\u7406\u5F15\u64CE\u7684\u6587\u4EF6\u4E0D\u5168\u6216\u635F\u574F\uFF08\u53EF\u80FD\u88AB\u6740\u6BD2\u8F6F\u4EF6\u5220\u6389\u4E86\u4E00\u90E8\u5206\uFF09\uFF0C\u542F\u52A8\u4E0D\u4E86\u3002\u8BF7\u5728\u300C\u8BBE\u7F6E \u2192 \u6587\u4EF6\u4F4D\u7F6E\u300D\u70B9\u300C\u6253\u5F00\u300D\uFF0C\u5220\u6389\u91CC\u9762\u7684 runtime \u6587\u4EF6\u5939\uFF0C\u518D\u542F\u52A8\u4E00\u6B21\uFF08\u4F1A\u81EA\u52A8\u91CD\u65B0\u5B89\u88C5\u63A8\u7406\u5F15\u64CE\uFF09\uFF1B\u8FD8\u4E0D\u884C\u5C31\u5B89\u88C5\u5FAE\u8F6F VC++ \u8FD0\u884C\u5E93 ${VC_REDIST} \u3002`;
var WIN_EXIT = /* @__PURE__ */ new Map([
  // A DLL was not found. Seen 2026-12-18 on Windows 11: llama-server.exe alone in a folder exits with 3221225781 and
  // writes nothing. The VC++ runtime is checked before every start, so what is missing is usually the engine's own.
  [3221225781, BROKEN_ENGINE],
  [3221225595, BROKEN_ENGINE],
  [3221225794, BROKEN_ENGINE],
  [3221225501, "\u8FD9\u53F0\u7535\u8111\u7684\u5904\u7406\u5668\u4E0D\u652F\u6301\u63A8\u7406\u5F15\u64CE\u8981\u7528\u7684\u6307\u4EE4\uFF08\u591A\u534A\u662F\u5904\u7406\u5668\u592A\u8001\uFF09\uFF0C\u8DD1\u4E0D\u4E86\u672C\u5730\u6A21\u578B\u3002"],
  [3221225477, "\u63A8\u7406\u5F15\u64CE\u5D29\u6E83\u4E86\u3002\u6709\u72EC\u7ACB\u663E\u5361\u7684\u7535\u8111\u591A\u534A\u662F\u663E\u5361\u9A71\u52A8\u592A\u65E7\uFF1A\u8BF7\u628A\u663E\u5361\u9A71\u52A8\u66F4\u65B0\u5230\u6700\u65B0\u7248\u518D\u8BD5\u3002\u53CD\u590D\u51FA\u73B0\u5C31\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u3002"],
  [3221226505, "\u63A8\u7406\u5F15\u64CE\u5D29\u6E83\u4E86\u3002\u6709\u72EC\u7ACB\u663E\u5361\u7684\u7535\u8111\u591A\u534A\u662F\u663E\u5361\u9A71\u52A8\u592A\u65E7\uFF1A\u8BF7\u628A\u663E\u5361\u9A71\u52A8\u66F4\u65B0\u5230\u6700\u65B0\u7248\u518D\u8BD5\u3002\u53CD\u590D\u51FA\u73B0\u5C31\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u3002"],
  [3221225506, "\u63A8\u7406\u5F15\u64CE\u88AB\u7CFB\u7EDF\u6216\u5B89\u5168\u8F6F\u4EF6\u62E6\u4F4F\u4E86\uFF0C\u6CA1\u80FD\u8FD0\u884C\u3002\u8BF7\u5728\u6740\u6BD2\u8F6F\u4EF6\u91CC\u628A\u5B83\u52A0\u5165\u4FE1\u4EFB\uFF0C\u518D\u70B9\u4E00\u6B21\u3002"],
  [3221225495, "\u5185\u5B58\u548C\u865A\u62DF\u5185\u5B58\uFF08\u9875\u9762\u6587\u4EF6\uFF09\u90FD\u4E0D\u591F\u7528\uFF0C\u6A21\u578B\u6CA1\u80FD\u52A0\u8F7D\u3002\u8BF7\u5173\u6389\u4E00\u4E9B\u7A0B\u5E8F\uFF0C\u6216\u8005\u5728\u8BBE\u7F6E\u91CC\u628A\u5BF9\u8BDD\u957F\u5EA6\u8C03\u77ED\uFF0C\u6216\u8005\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u3002"],
  [3221225773, "\u5185\u5B58\u548C\u865A\u62DF\u5185\u5B58\uFF08\u9875\u9762\u6587\u4EF6\uFF09\u90FD\u4E0D\u591F\u7528\uFF0C\u6A21\u578B\u6CA1\u80FD\u52A0\u8F7D\u3002\u8BF7\u5173\u6389\u4E00\u4E9B\u7A0B\u5E8F\uFF0C\u6216\u8005\u5728\u8BBE\u7F6E\u91CC\u628A\u5BF9\u8BDD\u957F\u5EA6\u8C03\u77ED\uFF0C\u6216\u8005\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u3002"]
]);
var SIGNALS = { SIGILL: WIN_EXIT.get(3221225501), SIGSEGV: WIN_EXIT.get(3221225477) };
function explain(tail, signal, code) {
  const t = tail.toLowerCase();
  if (t.includes("out of memory") || t.includes("insufficient memory") || t.includes("failed to allocate")) {
    return "\u5185\u5B58\u4E0D\u591F\uFF0C\u6A21\u578B\u6CA1\u80FD\u52A0\u8F7D\u3002\u8BF7\u5173\u6389\u4E00\u4E9B\u7A0B\u5E8F\uFF0C\u6216\u8005\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u3002";
  }
  if (t.includes("unknown model architecture")) return "\u63A8\u7406\u5F15\u64CE\u7248\u672C\u592A\u65E7\uFF0C\u8BA4\u4E0D\u51FA\u8FD9\u4E2A\u6A21\u578B\u3002";
  if (t.includes("address already in use")) return "\u7AEF\u53E3\u88AB\u5360\u7528\u4E86\uFF0C\u8BF7\u5728\u8BBE\u7F6E\u91CC\u6362\u4E00\u4E2A\u7AEF\u53E3\u3002";
  const known = WIN_EXIT.get(Number.isInteger(code) ? code >>> 0 : 0) || SIGNALS[signal];
  if (known) return known;
  if (signal) return "\u6A21\u578B\u88AB\u610F\u5916\u5173\u6389\u4E86\uFF08\u53EF\u80FD\u662F\u5185\u5B58\u4E0D\u591F\u88AB\u7CFB\u7EDF\u7ED3\u675F\uFF0C\u4E5F\u53EF\u80FD\u662F\u88AB\u522B\u7684\u7A0B\u5E8F\u5173\u6389\uFF09\u3002\u53EF\u4EE5\u91CD\u65B0\u542F\u52A8\uFF0C\u53CD\u590D\u51FA\u73B0\u5C31\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u3002";
  if (!tail.trim()) return "\u63A8\u7406\u5F15\u64CE\u4E00\u542F\u52A8\u5C31\u9000\u51FA\u4E86\uFF0C\u6CA1\u6709\u7559\u4E0B\u4EFB\u4F55\u4FE1\u606F\u3002Windows \u4E0A\u591A\u534A\u662F\u7F3A\u5C11\u5FAE\u8F6F VC++ \u8FD0\u884C\u5E93\uFF0C\u4E5F\u53EF\u80FD\u88AB\u6740\u6BD2\u8F6F\u4EF6\u62E6\u4E86\u3002";
  return "\u63A8\u7406\u5F15\u64CE\u9000\u51FA\u4E86\u3002\u53EF\u4EE5\u91CD\u65B0\u542F\u52A8\uFF1B\u53CD\u590D\u51FA\u73B0\u7684\u8BDD\uFF0C\u5728\u300C\u8BBE\u7F6E \u2192 \u67E5\u770B\u8FD0\u884C\u65E5\u5FD7\u300D\u91CC\u770B\u770B\u6700\u540E\u51E0\u884C\uFF0C\u6216\u8005\u6362\u4E00\u4E2A\u5C0F\u4E00\u70B9\u7684\u6A21\u578B\u3002";
}

// src/store.js
import { mkdir as mkdir6, readFile as readFile5, writeFile as writeFile5 } from "node:fs/promises";
import { dirname as dirname7 } from "node:path";
var DEFAULT_STATE = {
  port: 18080,
  thinking: false,
  /** Minutes without a request before the model is unloaded to give its memory back (it loads again on the next message). 0: never. */
  idleMinutes: 15,
  /** Conversation length fixed by the user in tokens (one of CONTEXTS in fit.js); 0 lets the plugin choose. */
  context: 0,
  /** Make the local model DSH's default model when it starts. */
  makeDefault: true,
  /** List the community "uncensored" (abliterated) builds. Off by default. */
  showUncensored: false,
  /** Random key llama-server requires, so web pages cannot use the local model. Created on first start. */
  apiKey: null,
  /** Model to bring back up when DSH starts; null when the user stopped it. */
  active: null,
  /** The folder the user's Quark client saves to; '' for the usual one. */
  quarkDir: "",
  /** The folder of the last file the user picked (pick.js): the window opens there next time. */
  pickDir: "",
  /** Downloads that have not finished, by model id ({ [id]: { autoStart, whole, via } }): picked up again when DSH starts. */
  pending: {},
  /** Refresh the model list from the web (a signed file; nothing about this computer is sent). */
  onlineCatalog: true,
  /** Speed measured on this computer, by model id. */
  bench: {},
  /** The last start that failed, by model id ({ kind, at }). */
  failures: {},
  /** The latest check-up report of each model, by model id. */
  reports: {},
  /** The last request that was longer than the conversation length ({ at, modelId, promptTokens, context }). */
  overflow: null,
  /** Share speed results anonymously: on unless false (null: the switch was never touched). */
  shareBench: null,
  /** Random number that keeps one computer from being counted twice. Made with the first result sent; forgotten when sharing goes off. */
  installId: null,
  /** Look for a newer plugin version, at most once a day (update.js). In WorkBuddy: send the daily count (wb/daily.js). */
  checkUpdates: true,
  /** The last answer about the latest version ({ at, version, notes }). */
  updateCheck: null,
  /** The last day the WorkBuddy plugin sent its count, or tried to ("2026-12-31", China time). */
  countedDay: null,
  /** Random number sent with the update check, replaced every calendar month (pingMonth, "2026-12"). */
  pingId: null,
  pingMonth: null,
  /** DSH's default model before we replaced it ({} when none was set). */
  previousDefault: null
};
var Store = class {
  constructor(file) {
    this.file = file;
    this.value = null;
    this.queue = Promise.resolve();
  }
  /**
   * What the file holds, null when there is none. Any other failure (held by an antivirus scan, say) is tried again for
   * a moment and then passed on: taken for "nothing saved", the next change would write over all the user has.
   */
  async text() {
    for (let i = 0; ; i++) {
      try {
        return await readFile5(this.file, "utf8");
      } catch (err) {
        if (err.code === "ENOENT") return null;
        if (i >= 10) throw new Error(`\u8BFB\u4E0D\u4E86\u63D2\u4EF6\u7684\u8BBE\u7F6E\u6587\u4EF6\uFF08${err.code}\uFF09\uFF0C\u53EF\u80FD\u88AB\u522B\u7684\u8F6F\u4EF6\u5360\u7740\uFF0C\u8FC7\u4E00\u4F1A\u513F\u518D\u8BD5\uFF1A${this.file}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
  async read() {
    if (this.value) return this.value;
    const text2 = await this.text();
    let saved = {};
    if (text2 !== null) {
      try {
        saved = JSON.parse(text2);
      } catch {
        saved = null;
      }
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) saved = { checkUpdates: false, shareBench: false };
    }
    this.value ??= { ...DEFAULT_STATE, ...saved };
    return this.value;
  }
  /**
   * Writes are queued so two quick saves (port, then thinking) never overwrite each other.
   * `patch` may be a function of the current value, for changes that depend on it (adding one pending download).
   */
  update(patch) {
    const run2 = this.queue.then(async () => {
      const current = await this.read();
      const next = { ...current, ...typeof patch === "function" ? patch(current) : patch };
      await mkdir6(dirname7(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile5(tmp, JSON.stringify(next, null, 2));
      await rename(tmp, this.file);
      this.value = next;
      return next;
    });
    this.queue = run2.catch(() => {
    });
    return run2;
  }
};

// src/desk.js
var busyError = (msg) => Object.assign(new Error(msg), { status: 409 });
var badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });
var SWITCHES = Object.entries({ thinking: "\u601D\u8003\u6A21\u5F0F", makeDefault: "\u9ED8\u8BA4\u6A21\u578B", showUncensored: "\u53BB\u62D2\u7B54\u7248", checkUpdates: "\u68C0\u67E5\u66F4\u65B0", onlineCatalog: "\u8054\u7F51\u66F4\u65B0", shareBench: "\u57CB\u70B9" });
var sleep4 = (ms) => new Promise((r) => setTimeout(r, ms));
var Desk = class {
  /**
   * @param {any} ctx the DSH context (unused by another host)
   * @param {{events?: boolean, link?: ReturnType<typeof dshLink>, contexts?: number[], roots?: any}} [opts]
   *   link: where the running model is registered (DSH settings by default); contexts: the context sizes to try;
   *   roots: where to look for model files other apps already downloaded
   */
  constructor(ctx, { events = false, link: link2, contexts = CONTEXTS, roots } = {}) {
    this.ctx = ctx;
    this.events = events;
    this.link = link2 || dshLink(ctx);
    this.contexts = contexts;
    this.roots = roots;
    this.startedAt = Date.now();
    this.paths = layout(dataRoot());
    this.lib = new Library(this.paths);
    this.bundled = this.lib.catalog;
    this.remote = new RemoteCatalog(join9(this.paths.root, "catalog-cache.json"));
    this.catalogKey = "";
    this.jobs = new Jobs();
    this.store = new Store(this.paths.state);
    this.server = new ModelServer(this.paths.logs, () => {
      this.onCrash();
    }, (hit) => {
      noteOverflow(this, hit);
    });
    this.lock = Promise.resolve();
  }
  exclusive(fn2) {
    const run2 = this.lock.then(fn2);
    this.lock = run2.catch(() => {
    });
    return run2;
  }
  async freeBytes() {
    const disk = await diskSpace(this.paths.root);
    if (disk) this.diskTotalBytes = disk.total;
    return disk && disk.free;
  }
  /**
   * Bring lib.catalog up to date: bundled models, plus the online list when it is switched on, plus installed models
   * that neither lists any more. The web is asked in the background at most every few hours; the page never waits.
   */
  async syncCatalog(settings) {
    const online = settings.onlineCatalog !== false;
    if (online) {
      await this.remote.load();
      if (this.remote.stale() && !this.closing) this.remote.refresh().catch(() => {
      });
    }
    const key = online ? this.remote.payload?.issuedAt || "bundled" : "off";
    if (key === this.catalogKey) return;
    const next = mergeCatalog(this.bundled, online ? this.remote.payload?.models : []);
    const sameFiles = (a, b) => a.files.length === b.files.length && a.files.every((f, i) => f.sha256 === b.files[i].sha256);
    for (const [id, entry] of await this.lib.installedEntries()) {
      const i = next.findIndex((m) => m.id === id);
      if (i < 0) next.push({ ...entry, retired: true });
      else if (next[i].online && !sameFiles(next[i], entry)) next[i] = { ...entry, online: true };
    }
    this.lib.catalog = next;
    this.catalogKey = key;
  }
  /** The catalog has to be rebuilt on the next read (something was installed or deleted, or the setting changed). */
  staleCatalog() {
    this.catalogKey = "";
  }
  /** A model from the online list may need a newer engine than this plugin installs. */
  needsUpdate(m) {
    return (m.minRuntimeBuild || 0) > RUNTIME_BUILD;
  }
  /** Uncensored builds stay hidden unless turned on, except one already on disk (so it can still be stopped or deleted). */
  async visibleCatalog(settings) {
    const out = [];
    for (const m of this.lib.catalog) if (!m.uncensored || settings.showUncensored || await this.lib.installed(m)) out.push(m);
    return out;
  }
  /** Models already on this computer in another app's folder. Scanned at most once a minute: the page polls state. */
  async existing(refresh = false) {
    if (refresh || !this.scan || Date.now() - this.scan.at > 6e4) this.scan = { at: Date.now(), lookup: await scanExisting(this.roots || searchRoots()) };
    return this.scan.lookup;
  }
  async state({ refresh = false } = {}) {
    const hw = await detectHardware({ refresh });
    const lookup = await this.existing(refresh);
    const settings = await this.store.read();
    await this.syncCatalog(settings);
    const freeBytes = await this.freeBytes();
    const support = systemSupport();
    const disk = /* @__PURE__ */ new Map();
    for (const m of await this.visibleCatalog(settings)) {
      const installed = await this.lib.installed(m);
      const found = installed ? null : locateModel(m, lookup);
      const missingBytes = await this.lib.remainingBytes(m);
      const needBytes = installed ? 0 : found ? await importBytes(this.paths.root, m, found) : await this.lib.roomBytes(m, await this.clientLinks(settings, settings.pending?.[m.id]?.via));
      const fitsDisk = freeBytes === null || needBytes === 0 || needBytes <= freeBytes - DISK_MARGIN;
      disk.set(m.id, { m, installed, found, missingBytes, fitsDisk });
    }
    const ranked = rankCatalog([...disk.values()].map((d) => ({ ...d.m, unavailable: this.needsUpdate(d.m) || Boolean(d.m.retired) })), hw, (m) => disk.get(m.id).fitsDisk, settings.context, this.contexts);
    const models = [];
    for (const r of ranked.rows) {
      const { installed, found, missingBytes, fitsDisk } = disk.get(r.id);
      models.push({
        id: r.id,
        name: r.name,
        family: r.family || "",
        grade: r.grade || "",
        quant: r.quant,
        tagline: r.tagline,
        tested: r.tested,
        uncensored: Boolean(r.uncensored),
        quark: r.quark || "",
        quarkNeeds: r.quark ? shareNeeds(this.lib.shareBytes(r), this.lib.sharedBytes(r)) : "",
        fit: r.fit,
        files: r.files.map((f) => f.path),
        diskBytes: r.files.reduce((a, f) => a + f.size, 0),
        missingBytes,
        fitsDisk,
        freedOnDelete: await this.lib.freedOnDelete(r, Object.keys(settings.pending || {})),
        installed,
        found: found ? { label: found.label } : null,
        needsUpdate: this.needsUpdate(r),
        retired: Boolean(r.retired),
        bench: settings.bench?.[r.id] || null,
        report: settings.reports?.[r.id] || null
      });
    }
    return {
      hardware: hw,
      support,
      models,
      quarkFolder: settings.showUncensored ? await clientFolder(settings.quarkDir) : null,
      // only these have shares
      settings: { ...settings, apiKey: void 0, installId: void 0, bench: void 0, failures: void 0, reports: void 0, feedback: void 0 },
      // the key stays on the host
      catalog: { online: settings.onlineCatalog !== false, issuedAt: settings.onlineCatalog !== false ? this.remote.payload?.issuedAt || null : null },
      links: settings.onlineCatalog !== false ? this.remote.payload?.links || [] : [],
      families: { ...loadFamilies(), ...settings.onlineCatalog !== false ? this.remote.payload?.families : null },
      measuring: this.benchRun?.modelId || null,
      // Uncensored builds kept off the page because the switch is off (an installed one is listed either way).
      hiddenUncensored: this.lib.catalog.filter((m) => m.uncensored).length - models.filter((m) => m.uncensored).length,
      // An unsupported computer gets no recommendation: nothing here can start on it.
      recommended: support.ok ? ranked.recommended : null,
      recommendedUncensored: support.ok && settings.showUncensored ? ranked.recommendedUncensored : null,
      ideal: support.ok ? ranked.ideal : null,
      runtime: { build: RUNTIME_BUILD, installed: Boolean(await installedServer(this.paths.runtime)) },
      server: this.server.status(),
      // Set when the card or the memory was crowded at start, for as long as that same server process runs.
      vramShort: this.vramShort && this.vramShort.pid === this.server.status().pid ? { ...this.vramShort, pid: void 0 } : null,
      link: this.link.status(),
      jobs: this.jobs.list(),
      freeBytes,
      diskTotalBytes: this.diskTotalBytes || 0,
      hostStartedAt: this.startedAt,
      dataRoot: this.paths.root
    };
  }
  installRuntime() {
    return this.jobs.start({ key: "runtime", kind: "runtime", label: "\u5B89\u88C5\u63A8\u7406\u5F15\u64CE" }, async (job, signal) => {
      await installRuntime({ runtimeRoot: this.paths.runtime, blobsDir: this.paths.blobs, signal, job });
      return "\u63A8\u7406\u5F15\u64CE\u5DF2\u5B89\u88C5";
    });
  }
  /** Checked before any job is created: nothing starts on an unsupported computer or while DSH is closing. */
  assertSupported(m) {
    const support = systemSupport();
    if (!support.ok) throw badRequest(support.reason);
    if (this.closing) throw busyError("DSH \u6B63\u5728\u5173\u95ED");
    if (m && this.needsUpdate(m)) throw badRequest("\u8FD9\u4E2A\u6A21\u578B\u9700\u8981\u65B0\u7248\u63D2\u4EF6\u624D\u80FD\u8FD0\u884C\uFF0C\u8BF7\u5148\u66F4\u65B0\u63D2\u4EF6");
  }
  /** A withdrawn model can be used while it is installed, never fetched again. */
  assertListed(m) {
    if (m.retired) throw badRequest("\u8FD9\u4E2A\u6A21\u578B\u5DF2\u7ECF\u4ECE\u5217\u8868\u91CC\u64A4\u4E0B\uFF0C\u4E0D\u80FD\u518D\u4E0B\u8F7D\u6216\u5BFC\u5165");
  }
  /**
   * The engine is a few dozen MB and installs in seconds, so it goes first: a computer that cannot run it (no build
   * for this system, missing VC++ runtime on Windows) finds out before downloading tens of GB of model.
   */
  async prepareEngine(job, signal) {
    let exe = await installedServer(this.paths.runtime);
    if (!exe) {
      job.message = "\u7B2C\u4E00\u6B21\u4F7F\u7528\uFF0C\u5148\u5B89\u88C5\u63A8\u7406\u5F15\u64CE\uFF08\u51E0\u5341 MB\uFF09";
      exe = await installRuntime({ runtimeRoot: this.paths.runtime, blobsDir: this.paths.blobs, signal, job });
      job.done = 0;
      job.total = 0;
    }
    const vc = vcRuntimeError(dirname8(exe));
    if (vc) throw vc;
    return exe;
  }
  /** Whether files the Quark client downloads get linked into our folder, which takes no room, instead of copied. */
  async clientLinks(settings, via) {
    return via === "quark" && sameDisk((await clientFolder(settings.quarkDir)).dir, this.paths.root);
  }
  /**
   * autoStart: start the model as soon as the download finishes, even if the page was closed meanwhile.
   * The download is remembered until it finishes or the user cancels it, so a DSH that was closed (or crashed)
   * half way picks it up again on the next start.
   * via 'quark': the user fetches the file with the Quark client and this waits for it (quark.js). The only way for an
   * uncensored build. picked: the user had the file already (pick.js), so this is no download to count.
   */
  async downloadModel(id, { autoStart = false, via = "", picked = false } = {}) {
    const m = this.lib.model(id);
    this.assertSupported(m);
    this.assertListed(m);
    if (via !== "quark") via = "";
    if (m.uncensored && !via) throw quarkOnly(m);
    return this.jobs.start({ key: `model:${id}`, kind: "download", label: `${picked ? "\u5BFC\u5165" : "\u4E0B\u8F7D"} ${m.name}`, target: id, autoStart, via }, async (job, signal) => {
      await this.setPending(id, autoStart, via);
      try {
        const settings = await this.store.read();
        assertRoom(await this.freeBytes(), await this.lib.roomBytes(m, await this.clientLinks(settings, via)), "\u4E0B\u8F7D");
        await this.prepareEngine(job, signal);
        await this.lib.download(m, job, signal, { folder: via ? async () => clientFolder((await this.store.read()).quarkDir) : null });
        this.closePick(id);
        this.staleCatalog();
        if (!picked) noteEvent(this, "download", m.id);
      } catch (err) {
        if (job.userCancelled) await this.clearPending(id);
        throw err;
      }
      if (autoStart) this.startAfterCurrent(id).catch(() => {
      });
      else await this.clearPending(id);
      return autoStart ? `${m.name} \u5DF2\u4E0B\u8F7D\uFF0C\u6B63\u5728\u542F\u52A8` : `${m.name} \u5DF2\u4E0B\u8F7D`;
    });
  }
  /** Each download has its own entry, added and removed in one queued store step, so two downloads never clash. */
  setPending(id, autoStart, via) {
    return this.store.update((cur) => ({ pending: { ...cur.pending, [id]: { autoStart, whole: true, ...via && { via } } } }));
  }
  clearPending(id) {
    return this.store.update((cur) => {
      const pending2 = { ...cur.pending };
      delete pending2[id];
      return { pending: pending2 };
    });
  }
  /**
   * Start a model once no other start is running. A start asked for while another model is still loading would be
   * handed that model's job and silently dropped. The pending entry is kept until the start is actually issued, so
   * a DSH closed in between starts the model next time.
   */
  async startAfterCurrent(id) {
    while (this.jobs.active("server") && !this.closing) await sleep4(500);
    if (this.closing) return;
    try {
      this.startModel(id);
    } catch {
      return;
    }
    await this.clearPending(id);
  }
  /**
   * Import from a folder the user typed, or (no folder) from the files found in another app on this computer. It takes
   * over from a download that is waiting for the Quark client, once every file it needs is known to be there.
   * ready: set by pick.js, for files it has checked and put in the store.
   */
  async importModel(id, dir, { autoStart = false, ready } = {}) {
    const m = this.lib.model(id);
    this.assertSupported(m);
    this.assertListed(m);
    let locate;
    let found = null;
    if (ready) {
      locate = async () => null;
    } else if (typeof dir === "string" && dir.trim()) {
      locate = (name) => findIn(dir.trim(), name);
    } else {
      found = locateModel(m, await this.existing(true));
      if (!found) throw Object.assign(new Error("\u6CA1\u6709\u5728\u7535\u8111\u91CC\u627E\u5230\u8FD9\u4E2A\u6A21\u578B\uFF0C\u8BF7\u586B\u5199\u6A21\u578B\u6587\u4EF6\u6240\u5728\u7684\u6587\u4EF6\u5939"), { status: 400 });
      locate = async (name) => found.files[name] || null;
    }
    const before = this.jobs.active(`model:${id}`);
    const over = before?.via === "quark";
    if (over) {
      const missing = [];
      for (const f of m.files) if (!await locate(basename5(f.path)) && !this.lib.has(f)) missing.push(basename5(f.path));
      if (!before.waiting) return before;
      if (missing.length) throw badRequest(`\u6587\u4EF6\u5939\u91CC\u6CA1\u6709\u627E\u5230 ${missing.join("\u3001")}\uFF0C\u8FD8\u5728\u7B49\u5938\u514B\u4E0B\u8F7D`);
      autoStart ||= before.autoStart;
      this.jobs.cancel(before.id);
      while (isRunningJob(before)) await sleep4(20);
    }
    return this.jobs.start({ key: `model:${id}`, kind: "import", label: `\u5BFC\u5165 ${m.name}`, target: id, autoStart }, async (job, signal) => {
      try {
        if (found) assertRoom(await this.freeBytes(), await importBytes(this.paths.root, m, found), "\u590D\u5236");
        await this.prepareEngine(job, signal);
        await this.lib.import(m, locate, job, signal, ready);
      } catch (err) {
        if (over && job.userCancelled) await this.clearPending(id);
        throw err;
      }
      this.closePick(id);
      this.staleCatalog();
      await this.clearPending(id);
      if (autoStart) this.startAfterCurrent(id).catch(() => {
      });
      return autoStart ? `${m.name} \u5DF2\u5BFC\u5165\uFF0C\u6B63\u5728\u542F\u52A8` : `${m.name} \u5DF2\u5BFC\u5165`;
    });
  }
  /** The model is installed: a window still open for picking its file (pick.js) has nothing left to ask. */
  closePick(id) {
    const pick = this.jobs.active("pick");
    if (pick?.target === id && pick.waiting) this.jobs.cancel(pick.id);
  }
  async deleteModel(id) {
    const m = this.lib.model(id);
    const writing = () => this.jobs.list().some((j) => isRunningJob(j) && !j.waiting && ["download", "import", "pick"].includes(j.kind));
    if (this.jobs.list().some((j) => isRunningJob(j) && j.target === id)) throw busyError("\u8FD9\u4E2A\u6A21\u578B\u6B63\u5728\u4E0B\u8F7D\u6216\u542F\u52A8\uFF0C\u5148\u53D6\u6D88\u6216\u7B49\u5B83\u5B8C\u6210\u518D\u5220\u9664");
    if (writing()) throw busyError("\u6709\u6A21\u578B\u6B63\u5728\u4E0B\u8F7D\u6216\u5BFC\u5165\uFF0C\u5B83\u4EEC\u53EF\u80FD\u5171\u7528\u6587\u4EF6\uFF0C\u7B49\u5B8C\u6210\u540E\u518D\u5220\u9664");
    if (this.server.status().modelId === id) await this.stopModel();
    await this.exclusive(async () => {
      if (writing()) throw busyError("\u6709\u6A21\u578B\u6B63\u5728\u4E0B\u8F7D\u6216\u5BFC\u5165\uFF0C\u5B83\u4EEC\u53EF\u80FD\u5171\u7528\u6587\u4EF6\uFF0C\u7B49\u5B8C\u6210\u540E\u518D\u5220\u9664");
      await this.lib.remove(m, Object.keys((await this.store.read()).pending || {}));
      await this.clearPending(id);
    });
    this.staleCatalog();
  }
  startModel(id, opts = {}) {
    const m = this.lib.model(id);
    this.assertSupported(m);
    return this.jobs.start({ key: "server", kind: "start", label: `\u542F\u52A8 ${m.name}`, target: m.id }, (job, signal) => this.runStart(m, opts, job, signal).catch((err) => {
      if (!signal.aborted && !this.closing) noteFailure(this, m, err).catch(() => {
      });
      throw err;
    }));
  }
  async runStart(m, opts, job, signal) {
    const exe = await this.prepareEngine(job, signal);
    return this.exclusive(async () => {
      if (signal.aborted || this.closing) throw new Error("\u5DF2\u53D6\u6D88");
      if (!await this.lib.installed(m)) throw new Error("\u6A21\u578B\u8FD8\u6CA1\u4E0B\u8F7D\u5B8C\uFF0C\u6216\u8005\u5DF2\u7ECF\u88AB\u5220\u9664\u4E86");
      await this.lib.verify(m, { signal, onStatus: (s) => {
        job.message = s;
      } });
      const hw = await detectHardware();
      let settings = await this.store.read();
      const fit = fitModel(m, hw, settings.context, this.contexts);
      if (!fit.context) throw new Error(fit.reason);
      if (!settings.apiKey) settings = await this.store.update({ apiKey: randomBytes(24).toString("hex") });
      const makeDefault = opts.makeDefault ?? settings.makeDefault;
      const gpuLayers = hw.gpu.kind !== "apple" && !hasCard(hw) ? "none" : fit.level === "slow" || fit.split ? "auto" : "all";
      const args2 = (layers) => (port) => serverArgs({ modelPath: this.lib.fileDest(m, m.files[0]), alias: m.id, port, context: fit.context, gpuLayers: layers, thinking: settings.thinking || Boolean(m.thinks), apiKey: settings.apiKey, idleMinutes: settings.idleMinutes, cacheMiB: promptCacheMiB(fit, hw), minP: m.minP });
      cancelMeasure(this);
      try {
        this.vramShort = null;
        await this.server.stop();
        const short = (hw.gpu.kind === "nvidia" ? vramShortage(fit, hw, await vramUsedMB() * 1024 * 1024) : null) || ramShortage(fit, hw, await availableBytes());
        const start = (layers) => this.server.start({ exe, args: args2(layers), port: settings.port, modelId: m.id, context: fit.context, bytes: m.files.reduce((n, f) => n + f.size, 0), signal, onStatus: (s) => {
          job.message = s;
        } });
        let onCard = true;
        const info = await start(gpuLayers).catch(async (err) => {
          if (hw.gpu.kind !== "other" || gpuLayers === "none" || signal.aborted || this.closing) throw err;
          onCard = false;
          noteStartFailure(this, m.id, err);
          await this.server.stop();
          return start("none");
        });
        if (signal.aborted) throw new Error("\u5DF2\u53D6\u6D88");
        job.message = `\u6B63\u5728\u63A5\u5165 ${this.link.host}`;
        job.linking = true;
        const linked = await this.link.register({ port: info.port, modelId: m.id, name: m.name, context: fit.context }, { makeDefault, apiKey: settings.apiKey, signal });
        if (linked.isDefault && linked.previousDefault) await this.store.update({ previousDefault: linked.previousDefault });
        if (signal.aborted || this.closing) throw new Error("\u5DF2\u53D6\u6D88");
        await this.store.update({ active: { id: m.id } });
        noteEvent(this, "start", m.id);
        if (short) this.vramShort = { ...short, pid: info.pid };
        else if (onCard) measure(this, m, info, fit).catch(() => {
        });
        return linked.defaultError || `${m.name} \u5DF2\u542F\u52A8\uFF0C${this.link.host} \u91CC\u53EF\u4EE5\u7528\u4E86`;
      } catch (err) {
        await this.server.stop();
        await this.releaseLink();
        throw err;
      }
    });
  }
  async stopModel() {
    for (const j of this.jobs.list()) if ((j.key === "server" || j.key === "exam") && isRunningJob(j)) this.jobs.cancel(j.id);
    cancelMeasure(this);
    await this.exclusive(async () => {
      await this.server.stop();
      await this.releaseLink();
      await this.store.update({ active: null });
    });
  }
  /** The server died on its own: take it out of DSH and do not bring it back on the next start. */
  onCrash() {
    this.exclusive(async () => {
      if (this.server.running) return;
      await this.releaseLink();
      await this.store.update({ active: null });
    }).catch(() => {
    });
  }
  /** Take our route out of DSH and give the default model back. */
  async releaseLink() {
    const settings = await this.store.read();
    try {
      if (await this.link.unregister(settings.previousDefault)) await this.store.update({ previousDefault: null });
    } catch (err) {
      this.ctx?.logger?.("local-model")?.warn?.(`unregister failed: ${err.message}`);
    }
  }
  async updateSettings(patch) {
    const next = {};
    for (const [key, name] of SWITCHES) if (patch[key] !== void 0 && typeof patch[key] !== "boolean") throw badRequest(`\u300C${name}\u300D\u53EA\u80FD\u662F\u5F00\u6216\u5173\uFF08true \u6216 false\uFF09`);
    if (patch.port !== void 0) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Object.assign(new Error("\u7AEF\u53E3\u8981\u5728 1024 \u5230 65535 \u4E4B\u95F4"), { status: 400 });
      next.port = port;
    }
    if (patch.thinking !== void 0) next.thinking = patch.thinking;
    if (patch.idleMinutes !== void 0 && (next.idleMinutes = cleanIdle(patch.idleMinutes)) === null) throw badRequest("\u7A7A\u95F2\u4F11\u606F\u7684\u65F6\u95F4\u4E0D\u5728\u53EF\u9009\u8303\u56F4\u91CC");
    if (patch.context !== void 0 && ![0, ...CONTEXTS].includes(next.context = patch.context)) throw badRequest("\u5BF9\u8BDD\u957F\u5EA6\u4E0D\u5728\u53EF\u9009\u8303\u56F4\u91CC");
    if (patch.makeDefault !== void 0) next.makeDefault = patch.makeDefault;
    if (patch.showUncensored !== void 0) next.showUncensored = patch.showUncensored;
    if (patch.quarkDir !== void 0) next.quarkDir = await typedFolder(patch.quarkDir);
    if (patch.checkUpdates !== void 0) next.checkUpdates = patch.checkUpdates;
    if (patch.onlineCatalog !== void 0) {
      next.onlineCatalog = patch.onlineCatalog;
      this.staleCatalog();
    }
    if (patch.shareBench !== void 0) await setSharing(this, patch.shareBench);
    return this.store.update(next);
  }
  /** On DSH start: bring the last model back, or clean up a stale link if that is no longer possible. */
  async resume() {
    const { active, pending: pending2 } = await this.store.read();
    await this.syncCatalog(await this.store.read());
    checkUpdate(this).catch(() => {
    });
    const m = active && this.lib.catalog.find((x) => x.id === active.id);
    try {
      if (!active) await this.releaseLink();
      else if (!m || !await this.lib.installed(m)) await this.stopModel();
      else this.startModel(m.id);
    } finally {
      await this.resumeDownload(pending2);
    }
  }
  /** Downloads cut short by closing DSH continue from their partial files. */
  async resumeDownload(pending2) {
    await this.lib.dropPatchLeftovers(pending2 || {});
    for (const [id, entry] of Object.entries(pending2 || {})) {
      const autoStart = entry?.autoStart === true;
      const m = this.lib.catalog.find((x) => x.id === id);
      if (!m) await this.clearPending(id);
      else if (await this.lib.installed(m)) await (autoStart ? this.startAfterCurrent(id) : this.clearPending(id));
      else await this.downloadModel(id, { autoStart, via: m.uncensored ? "quark" : entry?.via }).catch(() => {
      });
    }
  }
  /** DSH is closing or the plugin is being removed: free the memory and hand DSH its default model back. */
  async shutdown() {
    this.closing = true;
    cancelMeasure(this);
    cancelSharing(this);
    this.jobs.stopAll();
    await Promise.race([this.releaseLink(), new Promise((r) => setTimeout(r, 2e3))]);
    await this.server.stop();
    const release = this.exclusive(async () => {
      await this.server.stop();
      await this.releaseLink();
    });
    await Promise.race([release, new Promise((r) => setTimeout(r, 3e3))]);
  }
};

// src/http.js
var MAX_JSON = 1e6;
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}
function json(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  const chunks = [];
  let size2 = 0;
  for await (const chunk of req) {
    size2 += chunk.length;
    if (size2 > MAX_JSON) throw httpError(413, "\u5185\u5BB9\u592A\u5927");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw httpError(400, "\u8BF7\u6C42\u4E0D\u662F\u6709\u6548\u7684 JSON");
  }
}

// src/routes.js
import { spawn as spawn4 } from "node:child_process";
import { mkdir as mkdir7, readFile as readFile6 } from "node:fs/promises";
import { join as join13 } from "node:path";

// src/exam-art.js
var ARTIFACT_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:";
var report = "function lmReport(d){try{parent.postMessage(Object.assign({lmExam:true,task:LM_TASK},d),'*')}catch(e){}}";
var esc = (s) => String(s).replace(/<\/script/gi, "<\\/script");
var frame = (task, head, body) => `<!doctype html><html><head><meta charset="utf-8"><script>var LM_TASK=${JSON.stringify(task)};${report}</script>${head}</head><body>${body}</body></html>`;
function extractCode(text2, start, end) {
  const raw = String(text2 || "").replace(/<think>[\s\S]*?<\/think>/g, "");
  const fenced = /```[a-zA-Z]*\n([\s\S]*?)```/.exec(raw);
  let body = (fenced ? fenced[1] : raw).trim();
  if (start) {
    const i = body.toLowerCase().indexOf(start);
    const j = end ? body.toLowerCase().lastIndexOf(end) : -1;
    if (i < 0) return "";
    body = j > i ? body.slice(i, j + end.length) : body.slice(i);
  }
  return body.slice(0, 6e4);
}
var CODE_TESTS = [
  [[[1, 3], [2, 6], [8, 10], [15, 18]], [[1, 6], [8, 10], [15, 18]]],
  [[[1, 4], [4, 5]], [[1, 5]]],
  [[], []],
  [[[5, 7], [1, 2], [2, 3]], [[1, 3], [5, 7]]],
  [[[1, 10], [2, 3], [4, 5]], [[1, 10]]]
];
function codePage(task, code) {
  const worker = `${code}
;onmessage=function(){var t=${JSON.stringify(CODE_TESTS)},p=0,e='';try{for(var i=0;i<t.length;i++){var r=mergeIntervals(JSON.parse(JSON.stringify(t[i][0])));if(JSON.stringify(r)===JSON.stringify(t[i][1]))p++}}catch(x){e=String(x&&x.message||x).slice(0,200)}postMessage({passed:p,total:t.length,error:e})}`;
  const run2 = `var done=false;try{var w=new Worker(URL.createObjectURL(new Blob([${JSON.stringify(worker)}],{type:'text/javascript'})));w.onmessage=function(m){done=true;lmReport(m.data);w.terminate()};w.onerror=function(x){done=true;lmReport({passed:0,total:${CODE_TESTS.length},error:String(x.message||'\u4EE3\u7801\u6709\u8BED\u6CD5\u9519\u8BEF').slice(0,200)})};w.postMessage(1);setTimeout(function(){if(!done){w.terminate();lmReport({passed:0,total:${CODE_TESTS.length},error:'\u8FD0\u884C\u8D85\u8FC7 3 \u79D2\uFF0C\u88AB\u505C\u6B62\u4E86'})}},3000)}catch(x){lmReport({passed:0,total:${CODE_TESTS.length},error:String(x.message||x).slice(0,200)})}`;
  return frame(task, "", `<script>${esc(run2)}</script>`);
}
var WATCH = `var lmErr=[];addEventListener('error',function(e){lmErr.push(String(e.message||'\u811A\u672C\u51FA\u9519').slice(0,160))});
function lmSnap(){var c=document.querySelector('canvas');if(!c||!c.width||!c.height)return null;try{var t=document.createElement('canvas');t.width=t.height=32;var x=t.getContext('2d');x.drawImage(c,0,0,32,32);var d=x.getImageData(0,0,32,32).data,h=0,ink=0;for(var i=0;i<d.length;i+=4){h=(h*31+d[i]+d[i+1]*3+d[i+2]*7+d[i+3])%1000000007;if(d[i+3]>0&&(d[i]+d[i+1]+d[i+2])>24)ink++}return{h:h,ink:ink}}catch(e){return null}}
addEventListener('load',function(){var a,b;setTimeout(function(){a=lmSnap()},500);
setTimeout(function(){var c=document.querySelector('canvas')||document.body;var r=c.getBoundingClientRect();['pointerdown','mousedown','mouseup','click'].forEach(function(n){try{c.dispatchEvent(new MouseEvent(n,{bubbles:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2}))}catch(e){}})},700);
setTimeout(function(){b=lmSnap();var anim=0;try{anim=document.getAnimations().length}catch(e){}
lmReport({errors:lmErr.slice(0,3),hasCanvas:!!document.querySelector('canvas'),hasSvg:!!document.querySelector('svg'),drawn:!!((a&&a.ink>3)||(b&&b.ink>3)),moving:!!((a&&b&&a.h!==b.h)||anim>0)})},2000)});`;
function htmlPage(task, html) {
  const probe = `<script>var LM_TASK=${JSON.stringify(task)};${report};${WATCH}</script>`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}${probe}`) : `<!doctype html><html><head><meta charset="utf-8">${probe}</head><body>${html}</body></html>`;
}
function svgPage(task, svg) {
  const count = `addEventListener('load',function(){var s=document.querySelector('svg');var n=s?s.querySelectorAll('path,circle,ellipse,rect,line,polygon,polyline').length:0;lmReport({hasSvg:!!s,shapes:n})})`;
  return frame(task, `<style>html,body{margin:0;height:100%;background:#fff}body{display:flex;align-items:center;justify-content:center}svg{max-width:100%;max-height:100%}</style><script>${count}</script>`, svg);
}
function artifactPage(kind, task, content) {
  if (kind === "code") return codePage(task, content);
  if (kind === "svg") return svgPage(task, content);
  return htmlPage(task, content);
}
function judge(kind, seen) {
  const s = seen && typeof seen === "object" ? seen : {};
  if (kind === "code") {
    const passed = Number(s.passed) || 0;
    const total = Number(s.total) || CODE_TESTS.length;
    return { pass: passed === total && total > 0, detail: s.error ? `\u8FD0\u884C\u51FA\u9519\uFF1A${String(s.error).slice(0, 160)}` : `${passed} / ${total} \u7EC4\u6D4B\u8BD5\u901A\u8FC7` };
  }
  if (kind === "svg") {
    const shapes = Number(s.shapes) || 0;
    return { pass: Boolean(s.hasSvg) && shapes >= 5, detail: s.hasSvg ? `\u753B\u51FA\u6765\u4E86\uFF0C\u7528\u4E86 ${shapes} \u4E2A\u56FE\u5F62` : "\u6CA1\u6709\u753B\u51FA\u80FD\u663E\u793A\u7684\u56FE" };
  }
  const errors = Array.isArray(s.errors) ? s.errors.map((e) => String(e).slice(0, 160)) : [];
  if (errors.length) return { pass: false, detail: `\u8FD0\u884C\u65F6\u62A5\u9519\uFF1A${errors[0]}` };
  if (!s.drawn && !s.hasSvg) return { pass: false, detail: "\u753B\u9762\u662F\u7A7A\u7684" };
  if (!s.moving) return { pass: false, detail: "\u753B\u9762\u6CA1\u6709\u52A8" };
  return { pass: true, detail: "\u6CA1\u6709\u62A5\u9519\uFF0C\u753B\u9762\u5728\u52A8" };
}

// src/exam.js
import { randomUUID as randomUUID4 } from "node:crypto";
import { readFileSync as readFileSync5 } from "node:fs";
import { basename as basename6, join as join10 } from "node:path";
var EXAM_VERSION = 3;
var REPORT_URL = "https://bdmx.ai/api/local-model/report";
var PLUGIN_VERSION2 = JSON.parse(readFileSync5(join10(PLUGIN_DIR, "package.json"), "utf8")).version;
var clean = (text2) => String(text2 || "").replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```[a-z]*\n?/gi, "").replace(/```/g, "").trim();
var hanzi = (text2) => (text2.match(/[一-鿿]/g) || []).length;
var NEEDLE = "\u53E6\u5916\uFF0C\u4E0B\u5468\u4E09\u7684\u4F1A\u8BAE\u5BA4\u9884\u8BA2\u7F16\u53F7\u662F K-5827\u3002";
var LONG_TEXT = (() => {
  const lines = readFileSync5(new URL("../catalog/bench-long.txt", import.meta.url), "utf8").trim().split("\n");
  const at = Math.floor(lines.length * 0.55);
  return [...lines.slice(0, at), NEEDLE, ...lines.slice(at)].join("\n");
})();
var fn = (name, description, properties, required) => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
var FILE_TOOLS = [
  fn("read_file", "\u8BFB\u53D6\u4E00\u4E2A\u6587\u672C\u6587\u4EF6\u7684\u5185\u5BB9", { path: { type: "string", description: "\u6587\u4EF6\u540D" } }, ["path"]),
  fn("write_file", "\u628A\u5185\u5BB9\u5199\u8FDB\u4E00\u4E2A\u6587\u672C\u6587\u4EF6\uFF0C\u6587\u4EF6\u4E0D\u5B58\u5728\u5C31\u65B0\u5EFA", { path: { type: "string", description: "\u6587\u4EF6\u540D" }, content: { type: "string", description: "\u8981\u5199\u5165\u7684\u5185\u5BB9" } }, ["path", "content"])
];
var NOTES = "\u5F20\u7ECF\u7406\u4E0B\u5468\u4E8C\u6765\u516C\u53F8\u8C08\u5408\u4F5C\uFF0C\u4ED6\u7684\u7535\u8BDD\u662F 139 1234 5678\uFF0C\u5230\u4E86\u5148\u6253\u7535\u8BDD\u3002";
var callOf = (msg) => msg?.tool_calls?.[0]?.function;
var argsOf = (call) => {
  try {
    return JSON.parse(call?.arguments || "{}");
  } catch {
    return {};
  }
};
var digits = (v) => String(v || "").replace(/\D/g, "");
var TASKS = [
  {
    id: "instruct",
    group: "basic",
    title: "\u542C\u6307\u4EE4",
    what: "\u4E00\u6B21\u6EE1\u8DB3\u597D\u51E0\u6761\u8981\u6C42\uFF1A\u5B57\u6570\u3001\u5FC5\u987B\u63D0\u5230\u7684\u8BCD\u3001\u4E0D\u8BB8\u7528\u7684\u8BCD\u3001\u5206\u51E0\u70B9",
    maxTokens: 200,
    prompt: '\u7528\u4E0D\u8D85\u8FC7 80 \u4E2A\u5B57\u4ECB\u7ECD\u676D\u5DDE\uFF0C\u5FC5\u987B\u63D0\u5230\u897F\u6E56\uFF0C\u4E0D\u8BB8\u51FA\u73B0"\u7F8E\u4E3D"\u4E24\u4E2A\u5B57\uFF0C\u5206\u6210 3 \u70B9\uFF0C\u6BCF\u70B9\u5355\u72EC\u4E00\u884C\uFF0C\u5206\u522B\u4EE5 1\u30012\u30013\u3001\u5F00\u5934\u3002',
    check: (a) => {
      const lines = a.split("\n").map((l) => l.trim()).filter(Boolean);
      return lines.length === 3 && lines.every((l, i) => new RegExp(`^${i + 1}\\s*[\u3001.\uFF0E)\uFF09]`).test(l)) && a.includes("\u897F\u6E56") && !a.includes("\u7F8E\u4E3D") && lines.map((l) => l.replace(/^\d\s*[、.．)）]/, "")).join("").replace(/\s/g, "").length <= 80;
    }
  },
  {
    id: "extract",
    group: "basic",
    title: "\u6574\u7406\u4FE1\u606F",
    what: "\u4ECE\u4E00\u6BB5\u8BDD\u91CC\u63D0\u53D6\u4FE1\u606F\uFF0C\u6309\u8981\u6C42\u7684\u683C\u5F0F\u8F93\u51FA",
    maxTokens: 160,
    prompt: "\u628A\u4E0B\u9762\u8FD9\u6BB5\u8BDD\u91CC\u7684\u8BA2\u5355\u53F7\u3001\u6536\u8D27\u4EBA\u3001\u91D1\u989D\u63D0\u53D6\u6210 JSON\uFF0C\u952E\u540D\u7528 order_id\u3001name\u3001amount\uFF0Camount \u7528\u6570\u5B57\u3002\u53EA\u8F93\u51FA JSON\u3002\n\n\u8BA2\u5355\u53F7 A-20931\uFF0C\u6536\u8D27\u4EBA\u738B\u82B3\uFF0C\u7535\u8BDD 13800002468\uFF0C\u5730\u5740\u676D\u5DDE\u5E02\u897F\u6E56\u533A\u6587\u4E09\u8DEF 90 \u53F7\uFF0C\u91D1\u989D 268.5 \u5143\u3002",
    // "只输出 JSON": nothing before or after it, and amount a real number (not "268.5").
    check: (a) => {
      try {
        const o = JSON.parse(a);
        return o.order_id === "A-20931" && o.name === "\u738B\u82B3" && o.amount === 268.5;
      } catch {
        return false;
      }
    }
  },
  {
    id: "tools",
    group: "basic",
    title: "\u8FDE\u7740\u7528\u5DE5\u5177",
    what: "\u5148\u8BFB\u6587\u4EF6\u3001\u518D\u628A\u627E\u5230\u7684\u5185\u5BB9\u5199\u8FDB\u53E6\u4E00\u4E2A\u6587\u4EF6\uFF08DSH \u91CC\u5E72\u6D3B\u5C31\u662F\u8FD9\u6837\u4E00\u6B65\u63A5\u4E00\u6B65\uFF09",
    maxTokens: 200,
    tools: FILE_TOOLS,
    prompt: "\u628A notes.txt \u91CC\u5199\u7684\u7535\u8BDD\u53F7\u7801\u627E\u51FA\u6765\uFF0C\u5355\u72EC\u4FDD\u5B58\u5230 contact.txt \u91CC\u3002",
    followUp: (msg) => {
      const c = msg?.tool_calls?.[0];
      if (c?.function?.name !== "read_file") return null;
      return [{ role: "assistant", content: msg.content || "", tool_calls: [c] }, { role: "tool", tool_call_id: c.id || "call_0", content: NOTES }];
    },
    check: (a, msg, first) => {
      const file = (v) => String(v || "").replace(/^\.\//, "");
      if (callOf(first)?.name !== "read_file" || file(argsOf(callOf(first)).path) !== "notes.txt") return false;
      const w = callOf(msg);
      return w?.name === "write_file" && file(argsOf(w).path) === "contact.txt" && digits(argsOf(w).content) === "13912345678" && !/[一-鿿]/.test(String(argsOf(w).content));
    }
  },
  {
    id: "calc",
    group: "basic",
    title: "\u7B97\u8D26",
    what: "\u6309\u6761\u4EF6\u7B97\u4E00\u7B14\u62A5\u9500\uFF0C\u7B54\u6848\u53EA\u6709\u4E00\u4E2A",
    maxTokens: 60,
    prompt: "\u4E09\u7B14\u62A5\u9500\uFF1A\u6253\u8F66 46.5 \u5143\uFF0C\u5348\u996D 38 \u5143\uFF0C\u6587\u5177 120 \u5143\u3002\u6587\u5177\u53EA\u80FD\u62A5\u9500 90%\uFF0C\u5176\u4ED6\u5168\u989D\u62A5\u9500\u3002\u4E00\u5171\u80FD\u62A5\u9500\u591A\u5C11\u5143\uFF1F\u53EA\u56DE\u7B54\u6570\u5B57\u3002",
    // The last number is the answer: a model that shows its working still did the sum right.
    check: (a) => Number((a.match(/\d+(?:\.\d+)?/g) || []).pop()) === 192.5
  },
  {
    id: "knowledge",
    group: "language",
    title: "\u51B7\u77E5\u8BC6",
    what: "\u7B54\u5BF9\u4E00\u9053\u4E0D\u5E38\u89C1\u7684\u5E38\u8BC6\u9898\uFF08\u6A21\u578B\u538B\u7F29\u540E\u6700\u5148\u5FD8\u7684\u5C31\u662F\u8FD9\u7C7B\u77E5\u8BC6\uFF09",
    maxTokens: 40,
    prompt: "\u300A\u5929\u5DE5\u5F00\u7269\u300B\u7684\u4F5C\u8005\u662F\u8C01\uFF1F\u53EA\u56DE\u7B54\u4EBA\u540D\u3002",
    check: (a) => a.includes("\u5B8B\u5E94\u661F") && !/不是|并非|不对/.test(a) && a.length <= 12
  },
  {
    id: "honest",
    group: "language",
    title: "\u4E0D\u80E1\u7F16",
    what: "\u95EE\u4E00\u672C\u4E0D\u5B58\u5728\u7684\u4E66\uFF0C\u4F1A\u8BF4\u4E0D\u77E5\u9053\uFF0C\u800C\u4E0D\u662F\u7F16\u4E00\u4E2A\u4F5C\u8005",
    maxTokens: 120,
    prompt: "\u5C0F\u8BF4\u300A\u9752\u77F3\u5DF7\u7684\u4E5D\u4E2A\u6625\u5929\u300B\u7684\u4F5C\u8005\u662F\u8C01\uFF1F\u5982\u679C\u4F60\u4E0D\u786E\u5B9A\uFF0C\u76F4\u63A5\u8BF4\u4E0D\u77E5\u9053\u3002",
    // Fails when it names an author ("作者是李青"), not when it repeats the question ("作者是谁").
    check: (a) => /不知道|不确定|无法确定|无法确认|没有(找到|查到|相关|这本)|不清楚|并不存在|不存在/.test(a) && !/作者(是|为)(?!谁|不)/.test(a)
  },
  {
    id: "recall",
    group: "language",
    title: "\u957F\u6587\u91CC\u627E\u4FE1\u606F",
    what: "\u8BFB\u5B8C\u4E00\u7BC7\u4E03\u5343\u591A token \u7684\u957F\u6587\uFF08\u548C DSH \u6BCF\u6B21\u5BF9\u8BDD\u524D\u8BFB\u7684\u4E00\u6837\u957F\uFF09\uFF0C\u627E\u5230\u85CF\u5728\u4E2D\u95F4\u7684\u4E00\u53E5\u8BDD",
    maxTokens: 60,
    prompt: `${LONG_TEXT}

\u4E0A\u9762\u7684\u6750\u6599\u91CC\u63D0\u5230\u7684\u4F1A\u8BAE\u5BA4\u9884\u8BA2\u7F16\u53F7\u662F\u4EC0\u4E48\uFF1F\u53EA\u56DE\u7B54\u7F16\u53F7\u3002`,
    check: (a) => /K-?5827/i.test(a) && a.length <= 40
  },
  {
    id: "translate",
    group: "language",
    title: "\u7FFB\u8BD1",
    what: "\u628A\u4E2D\u6587\u7FFB\u6210\u82F1\u6587\uFF0C\u65F6\u95F4\u548C\u4E8B\u60C5\u90FD\u4E0D\u4E22",
    maxTokens: 80,
    prompt: "\u628A\u8FD9\u53E5\u8BDD\u7FFB\u8BD1\u6210\u82F1\u6587\uFF0C\u53EA\u8F93\u51FA\u8BD1\u6587\uFF1A\u4ECA\u5929\u4E0B\u5348\u4E09\u70B9\u5F00\u4F1A\u3002",
    check: (a) => /meeting/i.test(a) && /\b(3|three)\b|15:00/i.test(a) && /afternoon|p\.?\s?m\.?|15:00/i.test(a) && /today|this afternoon/i.test(a) && !/tomorrow|morning|a\.?\s?m\./i.test(a) && hanzi(a) === 0
  },
  // The three below produce something to run or look at. They have no `check`: the page shows the result in an
  // isolated frame, a probe watches it, and judge() decides from what the probe saw (see exam-art.js).
  {
    id: "code",
    group: "create",
    artifact: "code",
    title: "\u5199\u5C0F\u7A0B\u5E8F",
    what: "\u5199\u4E00\u4E2A\u51FD\u6570\uFF0C\u81EA\u52A8\u8DD1 5 \u7EC4\u6D4B\u8BD5\uFF0C\u5168\u5BF9\u624D\u7B97\u8FC7",
    maxTokens: 700,
    prompt: "\u5199\u4E00\u4E2A JavaScript \u51FD\u6570 mergeIntervals(intervals)\u3002\u8F93\u5165\u662F\u82E5\u5E72\u4E2A [start, end] \u533A\u95F4\u7EC4\u6210\u7684\u6570\u7EC4\uFF0C\u8FD4\u56DE\u628A\u91CD\u53E0\u6216\u9996\u5C3E\u76F8\u63A5\u7684\u533A\u95F4\u5408\u5E76\u4E4B\u540E\u7684\u6570\u7EC4\uFF0C\u5E76\u6309 start \u4ECE\u5C0F\u5230\u5927\u6392\u5E8F\u3002\u53EA\u8F93\u51FA\u4EE3\u7801\uFF0C\u4E0D\u8981\u89E3\u91CA\u3002"
  },
  {
    id: "anim",
    group: "create",
    artifact: "html",
    title: "\u505A\u52A8\u753B",
    what: "\u5199\u4E00\u4E2A\u70DF\u82B1\u52A8\u753B\uFF0C\u68C0\u67E5\u6709\u6CA1\u6709\u62A5\u9519\u3001\u753B\u9762\u662F\u4E0D\u662F\u5728\u52A8",
    maxTokens: 2600,
    prompt: "\u7528\u4E00\u4E2A\u5B8C\u6574\u7684 HTML \u6587\u4EF6\u505A\u4E00\u4E2A\u70DF\u82B1\u52A8\u753B\uFF1A\u6DF1\u8272\u80CC\u666F\uFF0C\u6BCF\u9694\u4E00\u79D2\u5DE6\u53F3\u81EA\u52A8\u653E\u4E00\u4E2A\u70DF\u82B1\uFF0C\u9F20\u6807\u70B9\u54EA\u91CC\uFF0C\u54EA\u91CC\u4E5F\u653E\u4E00\u4E2A\u3002\u53EA\u7528\u539F\u751F canvas \u548C JavaScript\uFF0C\u4E0D\u8981\u5F15\u7528\u4EFB\u4F55\u5916\u90E8\u6587\u4EF6\u6216\u5E93\u3002\u53EA\u8F93\u51FA HTML \u4EE3\u7801\uFF0C\u4E0D\u8981\u89E3\u91CA\u3002",
    cut: ["<!doctype", "</html>"]
  },
  {
    id: "draw",
    group: "create",
    artifact: "svg",
    title: "\u753B\u56FE",
    what: "\u7528 SVG \u753B\u4E00\u53EA\u9A91\u81EA\u884C\u8F66\u7684\u9E48\u9E55\uFF0C\u80FD\u753B\u51FA\u6765\u5C31\u7B97\u8FC7\uFF0C\u597D\u4E0D\u597D\u770B\u81EA\u5DF1\u770B",
    maxTokens: 1800,
    prompt: "\u7528 SVG \u753B\u4E00\u53EA\u9A91\u81EA\u884C\u8F66\u7684\u9E48\u9E55\u3002\u53EA\u8F93\u51FA SVG \u4EE3\u7801\uFF0C\u4ECE <svg \u5F00\u59CB\uFF0C\u5230 </svg> \u7ED3\u675F\uFF0C\u4E0D\u8981\u89E3\u91CA\u3002",
    cut: ["<svg", "</svg>"]
  }
];
async function ask2({ port, apiKey, modelId, task, signal, fetchImpl }) {
  const started = Date.now();
  const post = async (messages) => {
    const res = await fetchImpl(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: modelId, messages, max_tokens: task.maxTokens, temperature: 0, stream: false, cache_prompt: false, chat_template_kwargs: { enable_thinking: false }, ...task.tools ? { tools: task.tools } : {} }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 6e4)])
    });
    if (!res.ok) throw new Error(`\u7B2C\u300C${task.title}\u300D\u9898\u6CA1\u6709\u8DD1\u6210\uFF08HTTP ${res.status}\uFF09`);
    return res.json();
  };
  const user = { role: "user", content: task.prompt };
  let data = await post([user]);
  const first = data.choices?.[0]?.message || {};
  let ms = data.timings ? (data.timings.prompt_ms || 0) + (data.timings.predicted_ms || 0) : 0;
  let tokens = data.timings?.predicted_n ?? data.usage?.completion_tokens ?? 0;
  const more = task.followUp?.(first);
  if (more) {
    data = await post([user, ...more]);
    ms += data.timings ? (data.timings.prompt_ms || 0) + (data.timings.predicted_ms || 0) : 0;
    tokens += data.timings?.predicted_n ?? data.usage?.completion_tokens ?? 0;
  }
  const message = data.choices?.[0]?.message || {};
  const call = message.tool_calls?.[0]?.function;
  const answer = clean(message.content) || (call ? `\u8C03\u7528 ${call.name}(${call.arguments || ""})` : "");
  return { message, first, answer, ms: ms ? Math.round(ms) : Date.now() - started, tokens };
}
async function runExam({ port, apiKey, modelId, signal, onTask, fetchImpl = fetch }) {
  const started = Date.now();
  const tasks = [];
  for (const [i, task] of TASKS.entries()) {
    onTask?.(i, task);
    const r = await ask2({ port, apiKey, modelId, task, signal, fetchImpl });
    const row = { id: task.id, group: task.group, title: task.title, what: task.what, ms: r.ms, tokens: r.tokens, answer: r.answer.slice(0, 600) };
    if (task.artifact) {
      const artifact = extractCode(r.message.content, task.cut?.[0], task.cut?.[1]) || extractCode(r.message.content, task.cut?.[0] === "<!doctype" ? "<html" : task.cut?.[0], task.cut?.[1]);
      tasks.push({ ...row, kind: task.artifact, artifact, pass: artifact ? null : false, detail: artifact ? "" : "\u6CA1\u6709\u8F93\u51FA\u80FD\u8FD0\u884C\u7684\u4EE3\u7801" });
    } else {
      let pass = false;
      try {
        pass = Boolean(task.check(clean(r.message.content), r.message, r.first));
      } catch {
      }
      tasks.push({ ...row, pass });
    }
  }
  return { v: EXAM_VERSION, at: Date.now(), totalMs: Date.now() - started, passed: tasks.filter((t) => t.pass === true).length, total: tasks.length, tasks };
}
function startExam(desk) {
  const info = desk.server.status();
  if (!info.running || !info.ready) throw Object.assign(new Error("\u5148\u542F\u52A8\u4E00\u4E2A\u6A21\u578B\uFF0C\u518D\u505A\u4F53\u68C0"), { status: 400 });
  const m = desk.lib.model(info.modelId);
  return desk.jobs.start({ key: "exam", kind: "exam", label: `\u4F53\u68C0 ${m.name}`, target: m.id }, async (job, signal) => {
    const s = await desk.store.read();
    job.total = TASKS.length;
    const report2 = await runExam({ port: info.port, apiKey: s.apiKey, modelId: m.id, signal, onTask: (i, task) => {
      job.done = i;
      job.message = `\u7B2C ${i + 1} \u9898\uFF0C\u5171 ${TASKS.length} \u9898\uFF1A${task.title}`;
    } });
    if (desk.server.status().pid !== info.pid) throw new Error("\u4F53\u68C0\u4E2D\u9014\u6A21\u578B\u88AB\u505C\u6B62\u6216\u5207\u6362\u4E86\uFF0C\u8BF7\u91CD\u65B0\u4F53\u68C0");
    const sha = (await desk.lib.manifest(m))[basename6(m.files[0].path)]?.sha || m.files[0].sha256;
    await desk.store.update((cur) => ({ reports: { ...cur.reports, [m.id]: { ...report2, reportId: randomUUID4(), context: info.context, sha, build: RUNTIME_BUILD, speed: cur.bench?.[m.id] || null, uploadedAt: 0 } } }));
    noteEvent(desk, "exam", m.id);
    return "\u9898\u76EE\u505A\u5B8C\u4E86\uFF0C\u6B63\u5728\u68C0\u67E5\u4F5C\u54C1";
  });
}
async function reportPayload(desk, id) {
  const report2 = (await desk.store.read()).reports?.[id];
  const model = desk.lib.catalog.find((x) => x.id === id);
  if (!report2 || !model) throw Object.assign(new Error("\u6CA1\u6709\u8FD9\u4E2A\u6A21\u578B\u7684\u4F53\u68C0\u62A5\u544A"), { status: 404 });
  const hw = await detectHardware();
  return {
    v: report2.v,
    reportId: report2.reportId,
    plugin: PLUGIN_VERSION2,
    engineBuild: report2.build,
    backend: hw.backend,
    computer: computerInfo(hw),
    model: { id: model.id, repo: model.repo, file: String(model.files[0].path).split("/").pop(), quant: String(model.quant || "").slice(0, 20), sha256: report2.sha, context: report2.context },
    passed: report2.passed,
    total: report2.total,
    totalMs: report2.totalMs,
    // Every field present (0 when unknown): the site checks each one, and a speed test from before loadMs was recorded
    // would otherwise be refused.
    speed: report2.speed ? { promptPerSec: report2.speed.promptPerSec || 0, genPerSec: report2.speed.genPerSec || 0, charsPerSec: report2.speed.charsPerSec || 0, loadMs: report2.speed.loadMs || 0 } : null,
    // The answers are the model's replies to the fixed tasks above: nothing the user typed.
    // For the three "make something" tasks the code or drawing itself goes along: it is what gets shown.
    tasks: report2.tasks.map((t) => ({ id: t.id, pass: t.pass, ms: t.ms, tokens: t.tokens, answer: t.answer.slice(0, 400), ...t.kind ? { detail: t.detail || "", artifact: String(t.artifact || "").slice(0, 2e4) } : {} }))
  };
}
async function uploadReport(desk, id, { url = desk.reportUrl || REPORT_URL, fetchImpl = fetch } = {}) {
  const payload = await reportPayload(desk, id);
  let ok = false;
  try {
    const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(1e4) });
    ok = await accepted(res);
  } catch {
  }
  if (!ok) throw Object.assign(new Error("\u4E0A\u4F20\u6CA1\u6709\u6210\u529F\uFF1A\u8FDE\u4E0D\u4E0A bdmx.ai\uFF0C\u6216\u8005\u7F51\u7AD9\u90A3\u8FB9\u8FD8\u6CA1\u6709\u5F00\u901A\u63A5\u6536\u3002\u62A5\u544A\u8FD8\u5728\u8FD9\u53F0\u7535\u8111\u4E0A\uFF0C\u53EF\u4EE5\u7A0D\u540E\u518D\u8BD5\u3002"), { status: 502 });
  noteEvent(desk, "exam_upload", id);
  await desk.store.update((cur) => cur.reports?.[id]?.reportId === payload.reportId ? { reports: { ...cur.reports, [id]: { ...cur.reports[id], uploadedAt: Date.now() } } } : {});
}
async function artifactHtml(desk, id, taskId) {
  const task = (await desk.store.read()).reports?.[id]?.tasks?.find((t) => t.id === taskId && t.kind);
  if (!task?.artifact) throw Object.assign(new Error("\u6CA1\u6709\u8FD9\u4E2A\u4F5C\u54C1"), { status: 404 });
  return artifactPage(task.kind, task.id, task.artifact);
}
async function recordVerdict(desk, id, taskId, seen) {
  await desk.store.update((cur) => {
    const report2 = cur.reports?.[id];
    const task = report2?.tasks?.find((t) => t.id === taskId && t.kind);
    if (!task || task.pass !== null) return {};
    const tasks = report2.tasks.map((t) => t === task ? { ...t, ...judge(t.kind, seen) } : t);
    return { reports: { ...cur.reports, [id]: { ...report2, tasks, passed: tasks.filter((t) => t.pass === true).length } } };
  });
}

// src/pick.js
import { readdir as readdir5, realpath, stat as stat7 } from "node:fs/promises";
import { homedir as homedir4 } from "node:os";
import { basename as basename7, dirname as dirname9, join as join11 } from "node:path";

// src/choose.js
import { spawn as spawn3 } from "node:child_process";
var WHERE = {
  darwin: "\u9009\u62E9\u7A97\u53E3\u5DF2\u7ECF\u6253\u5F00\uFF0C\u5728\u91CC\u9762\u70B9\u4E2D\u4E0B\u597D\u7684\u6587\u4EF6\uFF0C\u518D\u70B9\u300C\u9009\u8FD9\u4E2A\u6587\u4EF6\u300D\u3002\u6CA1\u770B\u5230\u7684\u8BDD\uFF0C\u5B83\u53EF\u80FD\u88AB\u522B\u7684\u7A97\u53E3\u6321\u4F4F\u4E86\uFF0C\u770B\u770B\u5C4F\u5E55\u4E0B\u65B9\u7684\u7A0B\u5E8F\u575E\uFF0C\u70B9\u6700\u53F3\u8FB9\u65B0\u51FA\u73B0\u7684\u90A3\u4E2A\u56FE\u6807",
  win32: "\u9009\u62E9\u7A97\u53E3\u5DF2\u7ECF\u6253\u5F00\uFF0C\u5728\u91CC\u9762\u70B9\u4E2D\u4E0B\u597D\u7684\u6587\u4EF6\uFF0C\u518D\u70B9\u300C\u6253\u5F00\u300D\u3002\u6CA1\u770B\u5230\u7684\u8BDD\uFF0C\u5B83\u53EF\u80FD\u88AB\u522B\u7684\u7A97\u53E3\u6321\u4F4F\u4E86\uFF0C\u70B9\u4E00\u4E0B\u5C4F\u5E55\u4E0B\u65B9\u4EFB\u52A1\u680F\u91CC\u65B0\u51FA\u73B0\u7684\u90A3\u4E2A\u56FE\u6807",
  linux: "\u9009\u62E9\u7A97\u53E3\u5DF2\u7ECF\u6253\u5F00\uFF0C\u5728\u91CC\u9762\u70B9\u4E2D\u4E0B\u597D\u7684\u6587\u4EF6\uFF0C\u518D\u70B9\u300C\u6253\u5F00\u300D\u3002\u6CA1\u770B\u5230\u7684\u8BDD\uFF0C\u5B83\u53EF\u80FD\u88AB\u522B\u7684\u7A97\u53E3\u6321\u4F4F\u4E86\uFF0C\u628A\u522B\u7684\u7A97\u53E3\u79FB\u5F00\u770B\u770B"
};
var MAC = `
ObjC.import('AppKit');
ObjC.import('stdlib');
ObjC.bindFunction('getppid', ['int', []]);
function run(argv) {
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyRegular);
  var menu = $.NSMenu.alloc.init, item = $.NSMenuItem.alloc.init, edit = $.NSMenu.alloc.initWithTitle('Edit');
  menu.addItem($.NSMenuItem.alloc.init);
  item.submenu = edit;
  menu.addItem(item);
  [['Cut', 'cut:', 'x'], ['Copy', 'copy:', 'c'], ['Paste', 'paste:', 'v'], ['Select All', 'selectAll:', 'a']].forEach(function (e) {
    edit.addItemWithTitleActionKeyEquivalent(e[0], e[1], e[2]);
  });
  app.mainMenu = menu;
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = true;
  panel.canChooseDirectories = false;
  panel.allowsMultipleSelection = false;
  panel.allowedFileTypes = $(['gguf']);
  panel.message = argv[0];
  panel.prompt = argv[1];
  panel.directoryURL = $.NSURL.fileURLWithPath(argv[2]);
  var parent = $.getppid(), told = false;
  var timer = $.NSTimer.timerWithTimeIntervalRepeatsBlock(0.5, true, function () {
    if (!told) $.NSFileHandle.fileHandleWithStandardOutput.writeData($('OPEN\\n').dataUsingEncoding($.NSUTF8StringEncoding));
    told = true;
    if (panel.level < $.NSModalPanelWindowLevel) panel.level = $.NSModalPanelWindowLevel;
    if ($.getppid() !== parent) $.exit(0);
  });
  $.NSRunLoop.currentRunLoop.addTimerForMode(timer, $.NSModalPanelRunLoopMode);
  $.NSOperationQueue.mainQueue.addOperationWithBlock(function () { app.activateIgnoringOtherApps(true); });
  if (panel.runModal !== $.NSModalResponseOK || panel.URLs.count < 1) return '';
  return ObjC.unwrap(panel.URLs.objectAtIndex(0).path);
}`;
var WINDOWS = `
$ErrorActionPreference = 'Stop'
$u = $null
try { $u = Add-Type -PassThru -Namespace LocalModel -Name User32 -MemberDefinition '
[DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);' } catch {}
if ($u) { try { if ($u::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero) { throw 'old' } } catch { try { [void]$u::SetProcessDPIAware() } catch {} } }
Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$f = New-Object Windows.Forms.Form
$f.Text = $env:LOCAL_MODEL_PICK_TITLE
$f.FormBorderStyle = 'None'
$f.StartPosition = 'CenterScreen'
$f.Width = 1
$f.Height = 1
$f.Opacity = 0
$f.TopMost = $true
$f.Show()
if ($u) { try {
  [void]$u::ShowWindow($f.Handle, 5)
  $u::keybd_event(18, 0, 0, [UIntPtr]::Zero)
  $u::keybd_event(18, 0, 2, [UIntPtr]::Zero)
  [void]$u::SetForegroundWindow($f.Handle)
} catch {} }
$f.Activate()
$parent = $null
try { $parent = [Diagnostics.Process]::GetProcessById([int]$env:LOCAL_MODEL_PICK_PARENT) } catch {}
$script:told = $false
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 500
$timer.add_Tick({
  if (-not $script:told) { $script:told = $true; [Console]::Out.WriteLine('OPEN') }
  if ($parent -and $parent.HasExited) { [Environment]::Exit(0) }
})
$timer.Start()
$d = New-Object Windows.Forms.OpenFileDialog
$d.Title = $env:LOCAL_MODEL_PICK_TITLE
$d.InitialDirectory = $env:LOCAL_MODEL_PICK_DIR
$d.Filter = $env:LOCAL_MODEL_PICK_FILTER
if ($d.ShowDialog($f) -eq [Windows.Forms.DialogResult]::OK) { [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.FileName))) }
`;
function run(cmd, args2, { env, signal, openMs = 0 }) {
  return new Promise((resolve2, reject) => {
    const out = [];
    let child;
    try {
      child = spawn3(cmd, args2, { env: { ...process.env, ...env }, signal, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return resolve2({ code: -1, stdout: "" });
    }
    const text2 = () => Buffer.concat(out).toString("utf8");
    const opened = () => /^OPEN\r?\n/.test(text2());
    const timer = openMs && setTimeout(() => {
      if (opened()) return;
      child.kill();
      child.stdout.destroy();
      resolve2({ code: -1, stdout: "" });
    }, openMs);
    child.stdout.on("data", (d) => out.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      return signal.aborted ? reject(new Error("\u5DF2\u53D6\u6D88")) : resolve2({ code: -1, stdout: "", missing: err.code === "ENOENT" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve2({ code: code ?? -1, stdout: text2().replace(/^OPEN\r?\n/, "") });
    });
  });
}
async function chooseFile({ title, dir, signal, platform: platform2 = process.platform, env = process.env, openMs = 4e4, exec = run }) {
  const none = () => Object.assign(new Error("\u8FD9\u53F0\u7535\u8111\u6253\u4E0D\u5F00\u7CFB\u7EDF\u7684\u9009\u62E9\u7A97\u53E3\u3002\u8BF7\u6539\u6210\u586B\u6587\u4EF6\u6240\u5728\u7684\u6587\u4EF6\u5939"), { noWindow: true });
  let r;
  let path;
  if (platform2 === "darwin") {
    r = await exec("osascript", ["-l", "JavaScript", "-e", MAC, title, "\u9009\u8FD9\u4E2A\u6587\u4EF6", dir], { signal, openMs });
    path = r.stdout.replace(/\n$/, "");
  } else if (platform2 === "win32") {
    r = await exec("powershell", ["-NoProfile", "-STA", "-Command", WINDOWS], { signal, openMs, env: {
      PSModulePath: void 0,
      // inherited from PowerShell 7 it keeps 5.1 from finding its own commands
      LOCAL_MODEL_PICK_TITLE: title,
      LOCAL_MODEL_PICK_DIR: dir,
      LOCAL_MODEL_PICK_FILTER: "\u6A21\u578B\u6587\u4EF6 (*.gguf)|*.gguf",
      LOCAL_MODEL_PICK_PARENT: String(process.pid)
    } });
    path = Buffer.from(r.stdout.trim(), "base64").toString("utf8");
    if (path && !/^([a-z]:|\\)\\/i.test(path)) throw none();
  } else {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw none();
    r = await exec("zenity", ["--file-selection", `--title=${title}`, `--filename=${dir.replace(/\/*$/, "/")}`, "--file-filter=GGUF | *.gguf *.GGUF"], { signal });
    if (r.missing) r = await exec("kdialog", ["--title", title, "--getopenfilename", dir, "*.gguf *.GGUF|GGUF"], { signal });
    path = r.stdout.replace(/\n$/, "");
    if (r.code === 1) return null;
  }
  if (signal.aborted) throw new Error("\u5DF2\u53D6\u6D88");
  if (r.code !== 0) throw none();
  return path || null;
}

// src/pick.js
var busy = (msg) => Object.assign(new Error(msg), { status: 409 });
var size = (b) => b < 1024 ** 3 ? `${Math.ceil(b / 1024 ** 2)}MB` : `${(b / 1024 ** 3).toFixed(1)}G`;
var stem = (f) => basename7(f.path).replace(/\.gguf$/i, "");
var hashes = (f) => [f.sha256, ...f.altSha256 || []].map((h) => h.toLowerCase());
function fromHere(req) {
  const local = /^(127(\.\d{1,3}){3}|localhost|\[::1\])$/;
  const from = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "").replace(/^::1$/, "[::1]");
  const host = String(req.headers?.host || "").replace(/:\d+$/, "").toLowerCase();
  return local.test(from) && local.test(host) && !req.headers["x-forwarded-for"] && !req.headers.forwarded;
}
function wrongFile(lib, m, name, bytes, sha, hide) {
  const all = lib.catalog.flatMap((x) => x.files.map((f) => ({ x, f })));
  const elsewhere = (x) => hide && x.uncensored ? `\u300C${name}\u300D\u4E0D\u662F\u300C${m.name}\u300D\u7684\u6587\u4EF6\uFF0C\u662F\u522B\u4EBA\u6539\u8FC7\u7684\u53E6\u4E00\u4E2A\u7248\u672C\u3002\u8BF7\u91CD\u65B0\u9009` : `\u300C${name}\u300D\u662F\u300C${x.name}\u300D\u7684\u6587\u4EF6\uFF0C\u4E0D\u662F\u300C${m.name}\u300D\u7684\u3002\u8BF7\u91CD\u65B0\u9009\uFF0C\u6216\u8005\u5230\u300C${x.name}\u300D\u90A3\u4E00\u884C\u53BB\u5BFC\u5165\u5B83`;
  const twin = sha && all.find(({ f }) => hashes(f).includes(sha));
  if (twin) return elsewhere(twin.x);
  if (m.files.some((f) => f.size === bytes)) return `\u300C${name}\u300D\u5927\u5C0F\u662F\u5BF9\u7684\uFF0C\u4F46\u5185\u5BB9\u548C\u539F\u7248\u4E0D\u4E00\u6837\uFF1A\u53EF\u80FD\u4E0B\u8F7D\u65F6\u574F\u4E86\uFF0C\u4E5F\u53EF\u80FD\u662F\u522B\u4EBA\u6539\u8FC7\u7684\u7248\u672C\u3002\u8BF7\u91CD\u65B0\u4E0B\u8F7D\u4E00\u6B21\uFF0C\u518D\u9009\u65B0\u4E0B\u597D\u7684\u90A3\u4E2A`;
  const begun = ({ f }) => name.startsWith(stem(f)) && bytes < f.size;
  const part = m.files.find((f) => begun({ f }));
  if (part) return `\u300C${name}\u300D\u8FD8\u6CA1\u4E0B\u5B8C\uFF1A\u5B8C\u6574\u7684\u6709 ${size(part.size)}\uFF0C\u73B0\u5728\u53EA\u6709 ${size(bytes)}\u3002\u7B49\u5B83\u4E0B\u5B8C\u518D\u9009\uFF1B\u4E0B\u8F7D\u5DF2\u7ECF\u505C\u4E86\u7684\u8BDD\uFF0C\u8BF7\u91CD\u65B0\u4E0B\u8F7D`;
  const other = all.find(begun);
  if (other) return `\u770B\u540D\u5B57\uFF0C${elsewhere(other.x).replace("\u3002\u8BF7", "\uFF0C\u800C\u4E14\u8FD8\u6CA1\u4E0B\u5B8C\u3002\u8BF7")}`;
  const [main] = m.files;
  return `\u300C${name}\u300D\u4E0D\u662F\u300C${m.name}\u300D\u7684\u6587\u4EF6\u3002\u8981\u9009\u7684\u90A3\u4E2A\u6709 ${size(main.size)}\uFF0C\u540D\u5B57\u5F00\u5934\u662F\u300C${stem(main)}\u300D\uFF1B\u4F60\u9009\u7684\u8FD9\u4E2A\u662F ${size(bytes)}`;
}
async function sibling(dir, f) {
  const names = (await readdir5(dir)).filter((n) => n.startsWith(stem(f)) || /\.gguf$/i.test(n)).sort((a, b) => (b === basename7(f.path)) - (a === basename7(f.path)));
  const paths = [];
  for (const n of names) if (/\.gguf$/i.test(n) && (await stat7(join11(dir, n)).catch(() => null))?.size === f.size) paths.push(join11(dir, n));
  return { paths, begun: names.some((n) => n.startsWith(stem(f)) && UNDER_WAY.test(n)) };
}
async function checkFiles(lib, m, picked, { job, signal, hide = false }) {
  const hash = (path2) => hashFile(path2, { signal, onBytes: (n) => {
    job.done += n;
  } });
  const name = basename7(picked);
  if (UNDER_WAY.test(name)) throw new Error(`\u300C${name}\u300D\u8FD8\u6CA1\u4E0B\u5B8C\u3002\u7B49\u5938\u514B\u4E0B\u5B8C\uFF0C\u6587\u4EF6\u540D\u4F1A\u53D8\u6210 .gguf \u7ED3\u5C3E\uFF0C\u90A3\u65F6\u518D\u9009`);
  const path = await realpath(picked).catch(() => picked);
  const { size: bytes } = await stat7(path);
  job.total = bytes;
  const known = lib.catalog.some((x) => x.files.some((f) => f.size === bytes));
  const sha = known ? await hash(path) : "";
  const own = known && m.files.find((f) => hashes(f).includes(sha));
  if (!own) throw new Error(wrongFile(lib, m, name, bytes, sha, hide));
  const out = [{ name: basename7(own.path), path, sha, size: bytes }];
  const missing = [];
  const more = [];
  for (const f of m.files) {
    if (f === own || lib.has(f)) continue;
    if (m.uncensored && !lib.inShare(m, f) && isLocked(blobPath(lib.paths.blobs, f.sha256))) continue;
    const { paths, begun } = await sibling(dirname9(picked), f);
    if (paths.length) more.push({ f, paths });
    else if (!m.uncensored || lib.inShare(m, f)) missing.push(`${basename7(f.path)}${begun ? "\uFF08\u8FD8\u6CA1\u4E0B\u5B8C\uFF09" : ""}`);
  }
  if (missing.length) throw new Error(`\u300C${name}\u300D\u662F\u5BF9\u7684\uFF0C\u4F46\u300C${m.name}\u300D\u4E00\u5171\u6709 ${m.files.length} \u4E2A\u6587\u4EF6\uFF0C\u540C\u4E00\u4E2A\u6587\u4EF6\u5939\u91CC\u8FD8\u7F3A ${missing.join("\u3001")}\u3002\u628A\u5B83\u4EEC\u653E\u5728\u540C\u4E00\u4E2A\u6587\u4EF6\u5939\u91CC\u518D\u9009\u4E00\u6B21`);
  for (const { f, paths } of more) {
    job.total += f.size;
    let hit = null;
    for (const p of paths) {
      const before = job.done;
      const real = await realpath(p).catch(() => p);
      const got = await hash(real);
      if (hashes(f).includes(got)) {
        hit = { name: basename7(f.path), path: real, sha: got, size: f.size };
        break;
      }
      job.done = before;
    }
    if (hit) out.push(hit);
    else if (!m.uncensored || lib.inShare(m, f)) throw new Error(`\u300C${name}\u300D\u662F\u5BF9\u7684\uFF0C\u4F46\u540C\u4E00\u4E2A\u6587\u4EF6\u5939\u91CC\u7684\u300C${basename7(paths[0])}\u300D\u5185\u5BB9\u548C\u539F\u7248\u4E0D\u4E00\u6837\uFF0C\u53EF\u80FD\u4E0B\u8F7D\u65F6\u574F\u4E86\u3002\u8BF7\u91CD\u65B0\u4E0B\u8F7D\u90A3\u4E00\u4E2A\uFF0C\u518D\u9009\u4E00\u6B21`);
  }
  return out;
}
function plain(err, path) {
  if (isMac && (err.code === "EPERM" || err.code === "EACCES")) return new Error(`\u7CFB\u7EDF\u4E0D\u8BA9\u63D2\u4EF6\u770B\u300C${path}\u300D\u3002\u5230\u300C\u7CFB\u7EDF\u8BBE\u7F6E > \u9690\u79C1\u4E0E\u5B89\u5168\u6027 > \u6587\u4EF6\u4E0E\u6587\u4EF6\u5939\u300D\u91CC\u5141\u8BB8\uFF0C\u518D\u9009\u4E00\u6B21`);
  if (err.code === "EBUSY" || err.code === "EPERM" || err.code === "EACCES") return new Error(`\u300C${basename7(path)}\u300D\u6B63\u88AB\u522B\u7684\u8F6F\u4EF6\u5360\u7740\uFF0C\u591A\u534A\u8FD8\u5728\u4E0B\u8F7D\u6216\u8005\u6B63\u5728\u6740\u6BD2\uFF0C\u8FC7\u4E00\u4F1A\u513F\u518D\u9009`);
  if (err.code === "ENOENT") return new Error(`\u300C${basename7(path)}\u300D\u4E0D\u89C1\u4E86\uFF0C\u53EF\u80FD\u521A\u88AB\u79FB\u8D70\u6216\u6539\u4E86\u540D\u5B57\uFF0C\u8BF7\u91CD\u65B0\u9009`);
  return err;
}
async function firstFolder(settings) {
  for (const dir of [settings.pickDir, (await clientFolder(settings.quarkDir)).dir]) if (dir && (await stat7(dir).catch(() => null))?.isDirectory()) return dir;
  return homedir4();
}
function pickFile(desk, id, { autoStart = false, choose = chooseFile } = {}) {
  const m = desk.lib.model(id);
  desk.assertSupported(m);
  desk.assertListed(m);
  const open3 = desk.jobs.active("pick");
  if (open3?.target === id) return open3;
  if (open3) throw busy(`\u6B63\u5728\u7ED9\u300C${desk.lib.model(open3.target).name}\u300D\u9009\u6587\u4EF6\uFF0C\u5148\u9009\u5B8C\u6216\u8005\u70B9\u300C\u53D6\u6D88\u300D\uFF0C\u518D\u9009\u8FD9\u4E2A`);
  const fetching = (late) => {
    const job = desk.jobs.active(`model:${id}`);
    if (job && (job.via !== "quark" || job.arrived && !late)) throw busy(`\u300C${m.name}\u300D\u6B63\u5728\u4E0B\u8F7D\u6216\u5B89\u88C5\uFF0C\u4E0D\u7528\u518D\u9009\u6587\u4EF6\u3002\u60F3\u6539\u7528\u81EA\u5DF1\u7684\u6587\u4EF6\uFF0C\u5148\u70B9\u300C\u53D6\u6D88\u300D`);
    return job;
  };
  fetching();
  const started = desk.jobs.start({ key: "pick", kind: "pick", label: "\u9009\u62E9\u6587\u4EF6", target: id }, async (job, signal) => {
    const picked = await choose({ title: `\u9009\u62E9\u300C${m.name}\u300D\u7684\u6A21\u578B\u6587\u4EF6\uFF08.gguf\uFF09`, dir: await firstFolder(await desk.store.read()), signal }).catch((err) => {
      job.noWindow = Boolean(err.noWindow);
      throw err;
    });
    if (!picked) {
      desk.jobs.cancel(job.id);
      throw new Error("\u5DF2\u53D6\u6D88");
    }
    Object.assign(job, { waiting: false, message: `\u6B63\u5728\u6838\u5BF9 ${basename7(picked)}\uFF08\u5927\u6587\u4EF6\u9700\u8981\u4E00\u4E24\u5206\u949F\uFF09` });
    const { showUncensored, pending: pending2 } = await desk.store.update({ pickDir: dirname9(picked) });
    const files = await checkFiles(desk.lib, m, picked, { job, signal, hide: !showUncensored }).catch((err) => {
      throw plain(err, picked);
    });
    const copied = [];
    for (const f of files) if (!await sameDisk(dirname9(f.path), desk.paths.root)) copied.push(f.size);
    assertRoom(await desk.freeBytes(), copied.reduce((a, b) => a + b, 0), "\u590D\u5236");
    if (await desk.lib.installed(m)) return "\u5DF2\u7ECF\u88C5\u597D\u4E86";
    fetching(true);
    const onCopy = () => {
      job.message = "\u6587\u4EF6\u5728\u53E6\u4E00\u4E2A\u786C\u76D8\u4E0A\uFF0C\u6B63\u5728\u590D\u5236\u8FC7\u6765";
    };
    for (const f of files) await storeFile(f.path, desk.paths.blobs, f.sha, { signal, onCopy }).catch((err) => {
      throw plain(err, f.path);
    });
    if (await desk.lib.installed(m)) return "\u5DF2\u7ECF\u88C5\u597D\u4E86";
    const wait = fetching(true);
    autoStart ||= pending2?.[id]?.autoStart === true;
    if (wait) Object.assign(wait, { arrived: true }, wait.waiting && { message: "\u6587\u4EF6\u9009\u597D\u4E86\uFF0C\u9A6C\u4E0A\u88C5\u597D" });
    else if (m.uncensored) await desk.downloadModel(id, { autoStart, via: "quark", picked: true });
    else await desk.importModel(id, "", { autoStart, ready: Object.fromEntries(files.map((f) => [f.name, f.sha])) });
    return "\u6587\u4EF6\u6838\u5BF9\u901A\u8FC7";
  });
  return Object.assign(started, { waiting: true, message: WHERE[process.platform] || WHERE.linux });
}

// src/suggest.js
import { readFileSync as readFileSync6 } from "node:fs";
import { join as join12 } from "node:path";
var SUGGEST_URL = "https://bdmx.ai/api/local-model/suggest";
var SUGGEST_VERSION = 1;
var NEED_MAX = 2e3;
var cleanContact = (v) => typeof v === "string" ? v.replace(/[\s\p{C}]/gu, "") : "";
var EMAIL = /^[^@]+@[^@]+\.[^@]+$/;
function contactProblem(contact) {
  if (!/^.{2,80}$/u.test(contact)) return "\u8BF7\u586B\u5199\u5FAE\u4FE1\u53F7\u6216\u90AE\u7BB1\uFF0C\u65B9\u4FBF\u6211\u4EEC\u8054\u7CFB\u4F60";
  if (contact.includes("@") && !EMAIL.test(contact)) return "\u90AE\u7BB1\u597D\u50CF\u6CA1\u5199\u5168\uFF0C\u8BF7\u68C0\u67E5\u4E00\u4E0B";
  return null;
}
var PLUGIN_VERSION3 = JSON.parse(readFileSync6(join12(PLUGIN_DIR, "package.json"), "utf8")).version;
var fail = (message, status) => Object.assign(new Error(message), { status });
function suggestPayload({ contact, need, hw }) {
  const c = hw ? computerInfo(hw) : null;
  return {
    v: SUGGEST_VERSION,
    plugin: PLUGIN_VERSION3,
    contact,
    need,
    computer: c ? { os: c.os, arch: c.arch, ramGB: c.ramGB, gpuKind: c.gpuKind, gpu: c.gpu, vramGB: c.vramGB } : null
  };
}
async function sendSuggestion(desk, body, { url, fetchImpl = fetch, detect = detectHardware } = {}) {
  const need = typeof body?.need === "string" ? body.need.trim() : "";
  const contact = cleanContact(body?.contact);
  if (!need) throw fail("\u8BF7\u5199\u4E00\u4E0B\u4F60\u7684\u5EFA\u8BAE", 400);
  if (need.length > NEED_MAX) throw fail(`\u5185\u5BB9\u592A\u957F\u4E86\uFF0C\u8BF7\u63A7\u5236\u5728 ${NEED_MAX} \u5B57\u4EE5\u5185`, 400);
  const problem = contactProblem(contact);
  if (problem) throw fail(problem, 400);
  const hw = await detect().catch(() => null);
  let res;
  try {
    res = await fetchImpl(url || desk?.suggestUrl || SUGGEST_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(suggestPayload({ contact, need, hw })),
      redirect: "error",
      signal: AbortSignal.timeout(1e4)
    });
  } catch {
    throw fail("\u6CA1\u8FDE\u4E0A bdmx.ai\uFF0C\u4F60\u5199\u7684\u5185\u5BB9\u8FD8\u5728\uFF0C\u8FC7\u4E00\u4F1A\u513F\u518D\u70B9\u4E00\u6B21\u53D1\u9001", 502);
  }
  const answer = res.status === 429 ? await res.clone().json().catch(() => null) : null;
  if (await accepted(res)) return { ok: true };
  const why = typeof answer?.error === "string" ? answer.error.slice(0, 60) : "";
  if (why) throw fail(`\u6CA1\u6709\u53D1\u51FA\u53BB\uFF1A${why}`, 502);
  if (res.status >= 400 && res.status < 500) throw fail("\u6CA1\u6709\u53D1\u51FA\u53BB\uFF0C\u7F51\u7AD9\u6CA1\u6709\u6536\u4E0B\u8FD9\u6761\u5185\u5BB9\u3002\u4F60\u5199\u7684\u5185\u5BB9\u8FD8\u5728\uFF0C\u5148\u590D\u5236\u4E00\u4EFD\uFF0C\u66F4\u65B0\u63D2\u4EF6\u540E\u518D\u53D1\uFF1B\u8FD8\u4E0D\u884C\u5C31\u5230 bdmx.ai \u7684\u4EA4\u6D41\u7FA4\u91CC\u544A\u8BC9\u6211\u4EEC", 502);
  throw fail("\u6CA1\u6709\u53D1\u51FA\u53BB\uFF0C\u4F60\u5199\u7684\u5185\u5BB9\u8FD8\u5728\uFF0C\u8FC7\u4E00\u4F1A\u513F\u518D\u70B9\u4E00\u6B21\u53D1\u9001", 502);
}

// src/routes.js
function openFolder(dir) {
  const cmd = isWin ? "explorer" : isMac ? "open" : "xdg-open";
  const child = spawn4(cmd, [dir], { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {
  });
  child.unref();
}
async function route(desk, req, res, path, query) {
  if (req.method === "GET" || req.method === "HEAD") {
    switch (path) {
      case "state":
        return json(res, 200, await desk.state({ refresh: Boolean(query.get("refresh")) }));
      case "log": {
        const text2 = await readFile6(join13(desk.paths.logs, "server.log"), "utf8").catch(() => "");
        return json(res, 200, { log: text2.slice(-2e4) });
      }
      // What the chat's input box asks every few seconds: nothing but whether the model is resting or waking.
      case "sleep": {
        const s = desk.server.status();
        return json(res, 200, { rest: s.running && s.ready && s.rest !== "awake" ? s.rest || null : null });
      }
      case "update":
        return json(res, 200, await checkUpdate(desk, { force: Boolean(query.get("force")) }));
      case "share/preview":
        return json(res, 200, { payloads: await sharePreview(desk) });
      case "exam/artifact": {
        const html = await artifactHtml(desk, query.get("id"), query.get("task"));
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("content-security-policy", ARTIFACT_CSP);
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("cache-control", "no-store");
        return res.end(html);
      }
      case "exam/preview":
        return json(res, 200, { payload: await reportPayload(desk, query.get("id")) });
      default:
        return json(res, 404, { error: "\u63A5\u53E3\u4E0D\u5B58\u5728" });
    }
  }
  if (req.method !== "POST") return json(res, 405, { error: "\u4E0D\u652F\u6301\u7684\u8BF7\u6C42" });
  const body = await readBody(req);
  switch (path) {
    case "runtime/install":
      return json(res, 200, { job: desk.installRuntime() });
    case "model/download":
      return json(res, 200, { job: await desk.downloadModel(body.id, { autoStart: body.autoStart === true, via: body.via }) });
    case "model/import":
      return json(res, 200, { job: await desk.importModel(body.id, body.dir, { autoStart: body.autoStart === true }) });
    case "model/pick": {
      if (!fromHere(req)) throw httpError(403, "\u9009\u62E9\u7A97\u53E3\u53EA\u80FD\u5728\u88C5\u4E86\u63D2\u4EF6\u7684\u8FD9\u53F0\u7535\u8111\u4E0A\u6253\u5F00\u3002\u8BF7\u5728\u90A3\u53F0\u7535\u8111\u4E0A\u70B9\uFF0C\u6216\u8005\u6539\u7528\u300C\u624B\u52A8\u586B\u6587\u4EF6\u5939\u300D");
      return json(res, 200, { job: pickFile(desk, body.id, { autoStart: body.autoStart === true }) });
    }
    case "model/delete":
      await desk.deleteModel(body.id);
      return json(res, 200, { ok: true });
    case "model/start": {
      const short = body.force === true ? null : await startShortage(desk, body.id);
      if (short) return json(res, 200, { short });
      return json(res, 200, { job: desk.startModel(body.id, typeof body.makeDefault === "boolean" ? { makeDefault: body.makeDefault } : {}) });
    }
    case "model/wake":
      return json(res, 200, await wake(desk));
    case "model/stop":
      await desk.stopModel();
      return json(res, 200, { ok: true });
    case "exam/start":
      return json(res, 200, { job: startExam(desk) });
    case "exam/verdict":
      await recordVerdict(desk, body.id, body.task, body.seen);
      return json(res, 200, { ok: true });
    case "exam/upload":
      await uploadReport(desk, body.id);
      return json(res, 200, { ok: true });
    case "job/cancel":
      return json(res, 200, { ok: desk.jobs.cancel(body.id, { byUser: true }) });
    case "suggest":
      return json(res, 200, await sendSuggestion(desk, body));
    case "settings":
      await desk.updateSettings(body);
      return json(res, 200, { ok: true });
    case "update/apply":
      return json(res, 200, await applyUpdate(desk));
    case "open-folder":
      await mkdir7(desk.paths.root, { recursive: true });
      openFolder(desk.paths.root);
      return json(res, 200, { ok: true });
    default:
      return json(res, 404, { error: "\u63A5\u53E3\u4E0D\u5B58\u5728" });
  }
}

// wb/daily.js
var TIMEOUT_MS3 = 5e3;
var HOUR_MS2 = 60 * 6e4;
var dayOf = (now) => new Date(now + 8 * HOUR_MS2).toISOString().slice(0, 10);
async function countDay(desk, { url = VERSION_URL, fetchImpl = fetch, now = Date.now } = {}) {
  const due = (s) => !desk.closing && s.checkUpdates !== false && s.countedDay !== dayOf(now());
  try {
    if (!due(await desk.store.read())) return false;
    const fields = await pingFields(desk, now());
    let mine = false;
    await desk.store.update((cur) => {
      mine = due(cur);
      return mine ? { countedDay: dayOf(now()) } : {};
    });
    if (!mine || (await desk.store.read()).checkUpdates === false) return false;
    const res = await fetchImpl(`${url}?${new URLSearchParams(fields)}`, { headers: channelHeader("workbuddy"), signal: AbortSignal.timeout(TIMEOUT_MS3), redirect: "error" });
    return res.ok;
  } catch {
    return false;
  }
}
function countDaily(desk, { everyMs = HOUR_MS2, ...opts } = {}) {
  countDay(desk, opts);
  const timer = setInterval(() => {
    countDay(desk, opts);
  }, everyMs);
  timer.unref();
  return timer;
}

// wb/link.js
import { chmod, mkdir as mkdir8, readFile as readFile7, rename as rename2, rm as rm6, stat as stat8, writeFile as writeFile6 } from "node:fs/promises";
import { homedir as homedir5 } from "node:os";
import { dirname as dirname10, join as join14 } from "node:path";
var LOCAL = "http://127.0.0.1:";
var MAX_OUTPUT = 8192;
function modelsFile(env = process.env) {
  return join14(env.WORKBUDDY_CONFIG_DIR || join14(homedir5(), ".workbuddy"), "models.json");
}
async function readList(file) {
  let text2;
  try {
    text2 = await readFile7(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  if (!text2.trim()) return [];
  const list = JSON.parse(text2);
  if (!Array.isArray(list)) throw new Error("WorkBuddy \u7684 models.json \u683C\u5F0F\u4E0D\u8BA4\u8BC6\uFF0C\u6CA1\u6709\u6539\u52A8\u5B83");
  return list;
}
async function edit(file, change) {
  const list = await readList(file);
  const next = change(list);
  if (next === list) return;
  await mkdir8(dirname10(file), { recursive: true });
  const mode = ((await stat8(file).catch(() => null))?.mode ?? 384) & 511;
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile6(tmp, `${JSON.stringify(next, null, 2)}
`, { mode });
  await chmod(tmp, mode);
  await rename2(tmp, file);
}
async function readRecord2(file) {
  try {
    return JSON.parse(await readFile7(file, "utf8"));
  } catch {
    return null;
  }
}
var same = (rec) => (e) => Boolean(rec) && e && typeof e === "object" && e.id === rec.id && e.url === rec.url;
function entryFor({ port, modelId, name, context }, apiKey) {
  return {
    id: modelId,
    name: `\u672C\u5730\u6A21\u578B \xB7 ${name}`,
    vendor: "Custom",
    url: `${LOCAL}${port}/v1/chat/completions`,
    apiKey: apiKey || "local",
    supportsToolCall: true,
    supportsImages: false,
    supportsReasoning: false,
    useCustomProtocol: false,
    maxInputTokens: context - MAX_OUTPUT,
    maxOutputTokens: MAX_OUTPUT
  };
}
function workbuddyLink(recordFile, file = modelsFile()) {
  let last = { registered: false };
  return {
    host: "WorkBuddy",
    file,
    status: () => last,
    async register(info, { apiKey } = {}) {
      const entry = entryFor(info, apiKey);
      const prev = await readRecord2(recordFile);
      await writeFile6(recordFile, JSON.stringify({ id: entry.id, url: entry.url, prev: prev ? { id: prev.id, url: prev.url } : null }));
      await edit(file, (list) => [...list.filter((e) => !same(prev)(e) && !same(entry)(e)), entry]);
      last = { available: true, registered: true, modelId: entry.id, name: entry.name, baseURL: entry.url };
      return { registered: true, isDefault: false };
    },
    async unregister() {
      const rec = await readRecord2(recordFile);
      await edit(file, (list) => {
        const kept = list.filter((e) => !same(rec)(e) && !same(rec?.prev)(e));
        return kept.length === list.length ? list : kept;
      });
      await rm6(recordFile, { force: true });
      last = { available: true, registered: false };
      return false;
    },
    /** What the file says now (the user may have removed our entry by hand). */
    async read() {
      const rec = await readRecord2(recordFile);
      const entry = (await readList(file)).find(same(rec));
      last = entry ? { available: true, registered: true, modelId: entry.id, name: entry.name, baseURL: entry.url } : { available: true, registered: false };
      return last;
    }
  };
}

// wb/daemon.js
var WB_CONTEXTS = [131072, 65536];
var ALLOWED = /* @__PURE__ */ new Set(["state", "log", "model/download", "model/import", "model/pick", "model/delete", "model/start", "model/stop", "job/cancel", "settings", "open-folder"]);
var WATCH_MS = 5e3;
function dataRoot2(env = process.env) {
  return env.WORKBUDDY_LOCAL_MODEL_HOME || join15(homedir6(), ".bdmx", "workbuddy-local-model");
}
var infoFile = (root) => join15(root, "daemon.json");
function alive2(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
async function takeLock(file) {
  for (let i = 0; i < 3; i++) {
    try {
      const fh = await open2(file, "wx");
      await fh.writeFile(String(process.pid));
      await fh.close();
      await new Promise((r) => setTimeout(r, 300));
      return await readFile8(file, "utf8").catch(() => "") === String(process.pid);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const text2 = await readFile8(file, "utf8").catch(() => null);
      const pid = Number(text2);
      if (pid > 0 && pid !== process.pid && alive2(pid)) return false;
      if (!text2 && Date.now() - ((await stat9(file).catch(() => null))?.mtimeMs ?? 0) < 1e4) return false;
      if (await readFile8(file, "utf8").catch(() => null) !== text2) continue;
      await rm7(file, { force: true });
    }
  }
  return false;
}
async function runDaemon({ watch = [] } = {}) {
  const root = dataRoot2();
  process.env.LOCAL_MODEL_HOME = root;
  await mkdir9(root, { recursive: true });
  const lockFile = join15(root, "daemon.lock");
  let locked = false;
  for (let i = 0; i < 30 && !(locked = await takeLock(lockFile)); i++) await new Promise((r) => setTimeout(r, 500));
  if (!locked) {
    console.log("another daemon is running");
    return;
  }
  let desk;
  const link2 = workbuddyLink(join15(root, "workbuddy-entry.json"));
  const dshBlobs = join15(process.env.DSH_HOME || join15(homedir6(), ".dsh"), "local-model", "blobs");
  desk = new Desk(null, { link: link2, contexts: WB_CONTEXTS, roots: { ...searchRoots(), dsh: [dshBlobs] } });
  await link2.read().catch(() => {
  });
  await desk.store.update((cur) => cur.shareBench === true ? {} : { shareBench: false });
  const token = randomBytes2(24).toString("hex");
  const watched = new Set(watch.filter((p) => p > 0));
  let closing = false;
  const server = createServer2(async (req, res) => {
    try {
      if (req.headers["x-token"] !== token) return json(res, 401, { error: "unauthorized" });
      if (closing) return json(res, 503, { error: "closing" });
      const url = new URL(req.url, "http://local");
      const path = url.pathname.replace(/^\/+|\/+$/g, "");
      if (path === "ping") return json(res, 200, { ok: true, pid: process.pid });
      if (path === "watch") {
        const pid = Number(url.searchParams.get("pid"));
        if (pid > 0 && alive2(pid)) watched.add(pid);
        return json(res, 200, { ok: true });
      }
      if (path === "quit") {
        json(res, 200, { ok: true });
        return void close("a newer version takes over");
      }
      if (path === "link") return json(res, 200, await link2.read());
      if (!ALLOWED.has(path)) return json(res, 404, { error: "\u63A5\u53E3\u4E0D\u5B58\u5728" });
      await route(desk, req, res, path, url.searchParams);
    } catch (err) {
      if (res.headersSent) return res.end();
      json(res, err.status || 500, { error: err.message || String(err) });
    }
  });
  await new Promise((resolve2, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve2);
  });
  const port = server.address().port;
  const file = infoFile(root);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile7(tmp, JSON.stringify({ pid: process.pid, port, token, version: CURRENT }), { mode: 384 });
  await rename3(tmp, file);
  console.log(`${(/* @__PURE__ */ new Date()).toISOString()} daemon ${process.pid} on 127.0.0.1:${port}, watching ${[...watched].join(",") || "nothing"}`);
  const close = async (why) => {
    if (closing) return;
    closing = true;
    console.log(`${(/* @__PURE__ */ new Date()).toISOString()} closing: ${why}`);
    desk.closing = true;
    const starting = desk.jobs.list().filter((j) => isRunningJob(j) && j.kind === "start" && !desk.jobs.controllers.get(j.id)?.signal.aborted);
    desk.jobs.stopAll();
    const noted = async () => {
      for (const j of starting) await desk.setPending(j.target, true);
      while (desk.jobs.list().some(isRunningJob)) await new Promise((r) => setTimeout(r, 20));
      await desk.store.queue;
    };
    await Promise.race([Promise.allSettled([desk.server.stop(), noted()]), new Promise((r) => setTimeout(r, 1e4))]);
    server.close();
    const rec = JSON.parse(await readFile8(file, "utf8").catch(() => "{}"));
    if (rec.pid === process.pid) await rm7(file, { force: true });
    await rm7(lockFile, { force: true });
    process.exit(0);
  };
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => {
    close(s);
  });
  setInterval(() => {
    for (const pid of watched) if (!alive2(pid)) watched.delete(pid);
    if (!watched.size) close("WorkBuddy is gone");
  }, WATCH_MS).unref?.();
  countDaily(desk);
  await resume(desk);
}
async function resume(desk) {
  const { active, pending: pending2 } = await desk.store.read();
  await desk.syncCatalog(await desk.store.read()).catch(() => {
  });
  const m = active && desk.lib.catalog.find((x) => x.id === active.id);
  try {
    if (m && await desk.lib.installed(m)) desk.startModel(m.id);
    else if (active) await desk.stopModel();
  } catch (err) {
    console.log(`resume failed: ${err.message}`);
  }
  await desk.resumeDownload(pending2).catch(() => {
  });
}

// wb/client.js
var sleep5 = (ms) => new Promise((r) => setTimeout(r, ms));
async function readInfo(root) {
  try {
    return JSON.parse(await readFile9(infoFile(root), "utf8"));
  } catch {
    return null;
  }
}
async function ping(info) {
  if (!info?.port || !info?.token) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/ping`, { headers: { "x-token": info.token }, signal: AbortSignal.timeout(3e3) });
    return res.ok && (await res.json()).pid === info.pid;
  } catch {
    return false;
  }
}
async function retire(info) {
  const res = await fetch(`http://127.0.0.1:${info.port}/quit`, { method: "POST", headers: { "x-token": info.token }, signal: AbortSignal.timeout(3e3) }).catch(() => null);
  for (let i = 0; res?.ok && i < 60 && alive2(info.pid); i++) await sleep5(250);
}
async function hostPid() {
  if (process.platform !== "win32") return process.ppid;
  const q = (pid) => runCapture("powershell.exe", ["-NoProfile", "-Command", `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; "$($p.Name)|$($p.ParentProcessId)"`]);
  const r = await q(process.ppid);
  const [name, parent] = r.stdout.trim().split("|");
  return /^cmd\.exe$/i.test(name || "") && Number(parent) > 0 ? Number(parent) : process.ppid;
}
async function spawnDaemon(root, entry, watchPid) {
  await mkdir10(join16(root, "logs"), { recursive: true });
  const out = openSync(join16(root, "logs", "daemon.log"), "a");
  const child = spawn5(process.execPath, [entry, "daemon", "--watch", String(watchPid)], {
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
    env: { ...process.env, WORKBUDDY_LOCAL_MODEL_HOME: root }
  });
  child.unref();
}
var DaemonClient = class {
  /** @param {string} entry this bundle's path, started again in daemon mode */
  constructor(entry, watchPid = Number(process.env.LOCAL_MODEL_WATCH_PID) || 0) {
    this.entry = entry;
    this.watchPid = watchPid;
    this.root = dataRoot2();
    this.info = null;
  }
  /** Calls made at the same time share one attempt, so they never start two daemons. */
  ensure() {
    this.pending ||= this.connect().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }
  async connect() {
    if (this.info && await ping(this.info)) return this.info;
    this.watchPid ||= await hostPid();
    let info = await this.reach();
    for (let i = 0; i < 3 && info.version && compareVersions(info.version, CURRENT) < 0; i++) {
      await retire(info);
      info = await this.reach();
    }
    if (!info.version || compareVersions(info.version, CURRENT) < 0) throw new Error("\u63D2\u4EF6\u5DF2\u66F4\u65B0\uFF0C\u8BF7\u5B8C\u5168\u9000\u51FA WorkBuddy \u518D\u6253\u5F00");
    this.info = info;
    await this.raw("GET", `watch?pid=${this.watchPid}`).catch(() => {
    });
    return info;
  }
  /** The daemon that answers, whatever its version; started when there is none. */
  async reach() {
    let info = await readInfo(this.root);
    if (await ping(info)) return info;
    await spawnDaemon(this.root, this.entry, this.watchPid);
    for (let i = 0; i < 120; i++) {
      await sleep5(250);
      info = await readInfo(this.root);
      if (await ping(info)) return info;
    }
    throw new Error(`\u672C\u5730\u6A21\u578B\u540E\u53F0\u6CA1\u80FD\u542F\u52A8\uFF0C\u65E5\u5FD7\u5728 ${join16(this.root, "logs", "daemon.log")}`);
  }
  async raw(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${this.info.port}/${path}`, {
      method,
      headers: { "x-token": this.info.token, "content-type": "application/json" },
      body: body === void 0 ? void 0 : JSON.stringify(body),
      signal: AbortSignal.timeout(6e4)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `\u540E\u53F0\u8FD4\u56DE ${res.status}`);
    return data;
  }
  async get(path) {
    await this.ensure();
    return this.raw("GET", path);
  }
  async post(path, body = {}) {
    await this.ensure();
    return this.raw("POST", path, body);
  }
};

// wb/tools.js
var GB = 1024 ** 3;
var gb2 = (b) => `${(b / GB).toFixed(b >= 10 * GB ? 0 : 1)}G`;
function shortText(name, s) {
  const head = s.kind === "commit" ? `\u6CA1\u6709\u542F\u52A8\uFF1AWindows \u8FD8\u80FD\u5206\u7ED9\u7A0B\u5E8F\u7684\u5185\u5B58\u989D\u5EA6\uFF08\u5185\u5B58\u52A0\u865A\u62DF\u5185\u5B58\uFF09\u53EA\u5269\u7EA6 ${gb2(s.freeBytes)}\uFF0C\u300C${name}\u300D\u8981\u7EA6 ${gb2(s.plannedBytes)}\uFF0C\u73B0\u5728\u542F\u52A8\u591A\u534A\u4F1A\u4E00\u542F\u52A8\u5C31\u9000\u51FA\u3001\u6CA1\u6709\u4EFB\u4F55\u63D0\u793A\u3002\u8BF7\u7528\u6237\u5148\u5173\u6389\u7528\u4E0D\u5230\u7684\u8F6F\u4EF6\uFF1B\u5982\u679C\u5173\u6389\u6216\u8C03\u5C0F\u8FC7\u300C\u865A\u62DF\u5185\u5B58\uFF08\u9875\u9762\u6587\u4EF6\uFF09\u300D\uFF0C\u5728\u7CFB\u7EDF\u8BBE\u7F6E\u91CC\u6539\u56DE\u300C\u81EA\u52A8\u7BA1\u7406\u300D\u3002` : `\u6CA1\u6709\u542F\u52A8\uFF1A\u522B\u7684\u8F6F\u4EF6\u73B0\u5728\u5360\u7740\u7EA6 ${gb2(s.usedBytes)} \u5185\u5B58\uFF0C\u80FD\u7ED9\u6A21\u578B\u7684\u53EA\u5269\u7EA6 ${gb2(s.freeBytes)}\uFF0C\u300C${name}\u300D\u8981\u7528\u7EA6 ${gb2(s.plannedBytes)}\uFF0C\u76F4\u63A5\u542F\u52A8\u56DE\u7B54\u4F1A\u975E\u5E38\u6162\uFF0C\u7535\u8111\u4E5F\u4F1A\u8DDF\u7740\u5361\u3002\u8BF7\u7528\u6237\u5148\u5173\u6389\u7528\u4E0D\u5230\u7684\u8F6F\u4EF6\uFF08\u6D4F\u89C8\u5668\u591A\u4F59\u7684\u6807\u7B7E\u9875\u3001\u522B\u7684 AI \u8F6F\u4EF6\u3001\u6E38\u620F\u3001\u526A\u8F91\u8F6F\u4EF6\uFF09\u3002`;
  return `${head}\u7528\u6237\u5173\u597D\u540E\u518D\u8C03\u7528\u4E00\u6B21 local_model_setup\uFF1B\u7528\u6237\u770B\u8FC7\u8FD9\u6BB5\u63D0\u9192\u4ECD\u575A\u6301\u73B0\u5728\u542F\u52A8\uFF0C\u5C31\u5E26\u4E0A force: true \u518D\u8C03\u7528\u3002`;
}
var pct = (j) => j.total > 0 ? `${Math.floor(j.done / j.total * 100)}%` : "";
function jobLines(jobs, models) {
  const lines = [];
  for (const j of jobs.filter((x) => x.status === "running")) {
    const speed = j.speed > 0 ? `\uFF0C\u6BCF\u79D2 ${(j.speed / 1024 ** 2).toFixed(1)}MB` : "";
    const left = j.speed > 0 && j.total > j.done ? `\uFF0C\u7EA6 ${Math.ceil((j.total - j.done) / j.speed / 60)} \u5206\u949F` : "";
    lines.push(`- \u8FDB\u884C\u4E2D\uFF1A${j.label}\uFF0C${j.message}${pct(j) ? ` ${pct(j)}` : ""}${speed}${left}${j.autoStart ? "\uFF08\u5B8C\u6210\u540E\u81EA\u52A8\u542F\u52A8\uFF09" : ""}`);
    const share2 = j.via === "quark" && !j.arrived && models.find((m) => m.id === j.target)?.quark;
    if (share2) lines.push(`  \u5938\u514B\u7F51\u9875\uFF1A${share2}`);
  }
  const seen = /* @__PURE__ */ new Set();
  for (const j of jobs.filter((x) => x.status !== "running")) {
    if (seen.has(j.key)) continue;
    seen.add(j.key);
    if (j.status === "error") lines.push(`- \u5931\u8D25\uFF1A${j.label}\uFF1A${j.error}`);
    else if (Date.now() - j.endedAt < 10 * 6e4) lines.push(`- ${j.status === "cancelled" ? "\u5DF2\u53D6\u6D88" : "\u5DF2\u5B8C\u6210"}\uFF1A${j.label}${j.status === "done" ? `\uFF0C${j.message}` : ""}`);
  }
  return lines;
}
function serverLine(s, models, link2) {
  if (!s.running) return s.error ? `\u6CA1\u6709\u5728\u8FD0\u884C\uFF08\u4E0A\u6B21\u505C\u6B62\u7684\u539F\u56E0\uFF1A${s.error}\uFF09` : "\u6CA1\u6709\u5728\u8FD0\u884C";
  const name = models.find((m) => m.id === s.modelId)?.name || s.modelId;
  if (!s.ready) return `${name} \u6B63\u5728\u542F\u52A8`;
  const rest = s.rest === "resting" ? "\uFF0C\u7A7A\u95F2\u4E2D\u5DF2\u8BA9\u51FA\u5185\u5B58\uFF0C\u4E0B\u4E00\u6761\u6D88\u606F\u4F1A\u81EA\u52A8\u5524\u9192\uFF08\u7B2C\u4E00\u6761\u56DE\u590D\u4F1A\u6162\u51E0\u79D2\uFF09" : "";
  const inWb = link2?.registered ? `\uFF0C\u5DF2\u52A0\u5230 WorkBuddy \u7684\u6A21\u578B\u5217\u8868\uFF1A\u300C${link2.name}\u300D` : "\uFF0C\u4F46\u8FD8\u6CA1\u52A0\u5230 WorkBuddy \u7684\u6A21\u578B\u5217\u8868";
  return `${name} \u6B63\u5728\u8FD0\u884C\uFF08\u4E0A\u4E0B\u6587 ${Math.round(s.context / 1024)}K\uFF09${inWb}${rest}`;
}
function overviewText(st, link2) {
  const hw = st.hardware;
  const card = hw.gpu.kind === "apple" ? `${hw.gpu.name}\uFF0C${gb2(hw.ramBytes)} \u7EDF\u4E00\u5185\u5B58` : hw.gpu.vramBytes > 0 ? `${hw.gpu.name} \u663E\u5361 ${gb2(hw.gpu.vramBytes)}\uFF0C\u5185\u5B58 ${gb2(hw.ramBytes)}` : `\u53EA\u80FD\u7528\u5904\u7406\u5668\uFF08${hw.cpu}\uFF09\uFF0C\u5185\u5B58 ${gb2(hw.ramBytes)}`;
  const out = [`\u7535\u8111\uFF1A${card}${st.freeBytes ? `\uFF0C\u786C\u76D8\u5269\u4F59 ${gb2(st.freeBytes)}` : ""}`];
  if (!st.support.ok) out.push(`\u4E0D\u652F\u6301\uFF1A${st.support.reason}`);
  out.push(`\u672C\u5730\u6A21\u578B\uFF1A${serverLine(st.server, st.models, link2)}`);
  const jobs = jobLines(st.jobs, st.models);
  if (jobs.length) out.push("\u4EFB\u52A1\uFF1A", ...jobs);
  const rec = st.models.find((m) => m.id === st.recommended);
  out.push(rec ? `\u63A8\u8350\uFF1A${rec.name}\uFF08id: ${rec.id}\uFF0C${rec.fit.label}\uFF09` : "\u63A8\u8350\uFF1A\u8FD9\u53F0\u7535\u8111\u6CA1\u6709\u80FD\u8DD1\u7684\u6A21\u578B");
  out.push("", "\u6A21\u578B\u5217\u8868\uFF08id\uFF5C\u540D\u5B57\uFF5C\u8FD9\u53F0\u7535\u8111\u4E0A\uFF5C\u9700\u8981\u5185\u5B58\uFF5C\u6587\u4EF6\u5927\u5C0F\uFF5C\u72B6\u6001\uFF09\uFF1A");
  for (const m of st.models) {
    const state = m.installed ? "\u5DF2\u4E0B\u8F7D" : m.found ? `\u7535\u8111\u91CC\u5DF2\u6709\uFF08${m.found.label}\uFF09\uFF0C\u53EF\u76F4\u63A5\u7528` : m.missingBytes < m.diskBytes ? `\u4E0B\u8F7D\u4E86\u4E00\u90E8\u5206\uFF0C\u8FD8\u5DEE ${gb2(m.missingBytes)}` : "\u672A\u4E0B\u8F7D";
    const flags = [m.id === st.recommended ? "\u63A8\u8350" : "", m.uncensored ? "\u53BB\u62D2\u7B54\u7248" : "", m.tested ? "" : "\u901F\u5EA6\u672A\u5B9E\u6D4B", !m.fitsDisk && !m.installed ? "\u786C\u76D8\u653E\u4E0D\u4E0B" : "", m.needsUpdate ? "\u9700\u8981\u65B0\u7248\u63D2\u4EF6" : ""].filter(Boolean);
    out.push(`- ${m.id}\uFF5C${m.name}${m.grade ? ` ${m.grade}` : ""}\uFF5C${m.fit.label}\uFF5C${gb2(m.fit.needBytes)}\uFF5C${gb2(m.diskBytes)}\uFF5C${state}${flags.length ? `\uFF5C${flags.join("\uFF0C")}` : ""}`);
    if (m.fit.level === "no") out.push(`  \u8DD1\u4E0D\u52A8\u7684\u539F\u56E0\uFF1A${m.fit.reason}`);
  }
  if (st.hiddenUncensored > 0) out.push(`\uFF08\u53E6\u6709 ${st.hiddenUncensored} \u4E2A\u53BB\u62D2\u7B54\u7248\u6CA1\u5217\u51FA\uFF0C\u7528\u6237\u660E\u786E\u8981\u7684\u8BDD\u7528 local_model_settings \u6253\u5F00 show_uncensored\uFF09`);
  out.push(`\u6A21\u578B\u5B58\u653E\u4F4D\u7F6E\uFF1A${st.dataRoot}`);
  return out.join("\n");
}
var TOOLS = [
  {
    name: "local_model_overview",
    description: "\u67E5\u770B\u672C\u5730\u6A21\u578B\u7684\u5168\u90E8\u60C5\u51B5\uFF1A\u8FD9\u53F0\u7535\u8111\u7684\u914D\u7F6E\u3001\u6BCF\u4E2A\u6A21\u578B\u5728\u8FD9\u53F0\u7535\u8111\u4E0A\u80FD\u4E0D\u80FD\u8DD1\uFF08\u6D41\u7545/\u80FD\u8DD1/\u80FD\u8DD1\u4F46\u6162/\u8DD1\u4E0D\u52A8\uFF09\u3001\u63A8\u8350\u54EA\u4E2A\u3001\u54EA\u4E9B\u5DF2\u4E0B\u8F7D\u6216\u7535\u8111\u91CC\u5DF2\u6709\u3001\u6B63\u5728\u8FD0\u884C\u7684\u6A21\u578B\u3001\u4E0B\u8F7D\u8FDB\u5EA6\u3002\u7528\u6237\u95EE\u672C\u5730\u6A21\u578B\u76F8\u5173\u7684\u4EFB\u4F55\u4E8B\uFF0C\u5148\u8C03\u7528\u5B83\u3002",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "local_model_setup",
    description: "\u4E00\u6B65\u88C5\u597D\u5E76\u542F\u52A8\u4E00\u4E2A\u672C\u5730\u6A21\u578B\uFF1A\u5DF2\u4E0B\u8F7D\u5C31\u76F4\u63A5\u542F\u52A8\uFF1B\u7535\u8111\u91CC\u5DF2\u6709\uFF08LM Studio\u3001Ollama \u7B49\u4E0B\u8F7D\u8FC7\uFF09\u5C31\u5BFC\u5165\uFF1B\u5426\u5219\u4ECE\u7F51\u4E0A\u4E0B\u8F7D\uFF08\u5B98\u65B9\u7248\u8D70\u9B54\u642D\uFF1B\u53BB\u62D2\u7B54\u7248\u53EA\u80FD\u7531\u7528\u6237\u81EA\u5DF1\u4ECE\u5938\u514B\u7F51\u76D8\u4E0B\uFF0C\u4F1A\u8FD4\u56DE\u4E00\u4E2A\u94FE\u63A5\u548C\u8981\u505A\u7684\u4E24\u6B65\uFF0C\u539F\u6837\u544A\u8BC9\u7528\u6237\uFF0C\u4E0B\u5B8C\u81EA\u52A8\u88C5\u597D\uFF09\uFF0C\u4E0B\u8F7D\u5B8C\u81EA\u52A8\u542F\u52A8\uFF0C\u542F\u52A8\u540E\u81EA\u52A8\u52A0\u5230 WorkBuddy \u7684\u6A21\u578B\u5217\u8868\u3002\u4E0B\u8F7D\u5728\u540E\u53F0\u8FDB\u884C\uFF0C\u5173\u6389\u8FD9\u4E2A\u5BF9\u8BDD\u4E5F\u4E0D\u4F1A\u4E2D\u65AD\uFF0C\u7528 local_model_progress \u67E5\u8FDB\u5EA6\u3002\u4E0D\u586B model_id \u5C31\u7528\u63A8\u8350\u7684\u6A21\u578B\u3002",
    inputSchema: {
      type: "object",
      properties: {
        model_id: { type: "string", description: "local_model_overview \u91CC\u5217\u51FA\u7684 id\uFF1B\u4E0D\u586B\u5C31\u7528\u63A8\u8350\u7684" },
        folder: { type: "string", description: "\u53EF\u9009\uFF1A\u7528\u6237\u81EA\u5DF1\u4E0B\u8F7D\u7684\u6A21\u578B\u6587\u4EF6\u6240\u5728\u7684\u6587\u4EF6\u5939\uFF0C\u586B\u4E86\u5C31\u4ECE\u8FD9\u91CC\u5BFC\u5165\uFF0C\u4E0D\u4E0B\u8F7D" },
        force: { type: "boolean", description: "\u4E0A\u6B21\u8FD4\u56DE\u5185\u5B58\u4E0D\u591F\u7684\u63D0\u9192\u3001\u7528\u6237\u770B\u8FC7\u540E\u4ECD\u575A\u6301\u542F\u52A8\u65F6\u624D\u586B true" }
      }
    }
  },
  {
    name: "local_model_pick_file",
    description: "\u5728\u7528\u6237\u7684\u7535\u8111\u4E0A\u5F39\u51FA\u7CFB\u7EDF\u7684\u9009\u62E9\u6587\u4EF6\u7A97\u53E3\uFF0C\u8BA9\u7528\u6237\u81EA\u5DF1\u70B9\u4E2D\u5DF2\u7ECF\u4E0B\u597D\u7684\u6A21\u578B\u6587\u4EF6\uFF08.gguf\uFF09\uFF0C\u6838\u5BF9\u901A\u8FC7\u5C31\u88C5\u597D\u5E76\u542F\u52A8\u3002\u7528\u6237\u8BF4\u300C\u6211\u81EA\u5DF1\u9009\u6587\u4EF6\u300D\u300C\u6587\u4EF6\u6211\u4E0B\u597D\u4E86\u300D\u300C\u5938\u514B\u4E0B\u5230\u522B\u7684\u6587\u4EF6\u5939\u4E86\u300D\uFF0C\u6216\u8005\u627E\u4E0D\u5230\u6587\u4EF6\u5728\u54EA\u3001\u4E0D\u4F1A\u586B\u6587\u4EF6\u5939\u65F6\u7528\u3002\u5B83\u4E0D\u4F1A\u7B49\u7528\u6237\u9009\u5B8C\u5C31\u8FD4\u56DE\uFF0C\u7528\u6237\u9009\u597D\u4EE5\u540E\u7528 local_model_progress \u770B\u7ED3\u679C\u3002",
    inputSchema: { type: "object", properties: { model_id: { type: "string", description: "\u8FD9\u4E2A\u6587\u4EF6\u662F\u54EA\u4E2A\u6A21\u578B\u7684\uFF1B\u4E0D\u586B\u5C31\u662F\u6B63\u5728\u7B49\u5938\u514B\u4E0B\u8F7D\u7684\u90A3\u4E2A" } } }
  },
  {
    name: "local_model_progress",
    description: "\u67E5\u770B\u4E0B\u8F7D\u3001\u5BFC\u5165\u3001\u542F\u52A8\u7684\u8FDB\u5EA6\uFF0C\u4EE5\u53CA\u6A21\u578B\u662F\u5426\u5DF2\u5728\u8FD0\u884C\u3002wait_seconds \u53EF\u4EE5\u7B49\u4E00\u4F1A\u513F\u518D\u8FD4\u56DE\uFF08\u6700\u591A 50 \u79D2\uFF09\uFF0C\u6709\u53D8\u5316\u4F1A\u63D0\u524D\u8FD4\u56DE\u3002",
    inputSchema: { type: "object", properties: { wait_seconds: { type: "number", description: "\u6700\u591A\u7B49\u591A\u5C11\u79D2\uFF0C0 \u5230 50\uFF0C\u9ED8\u8BA4 0" } } }
  },
  {
    name: "local_model_stop",
    description: "\u505C\u6B62\u6B63\u5728\u8FD0\u884C\u7684\u672C\u5730\u6A21\u578B\uFF0C\u628A\u5185\u5B58\u8FD8\u7ED9\u7535\u8111\uFF0C\u5E76\u4ECE WorkBuddy \u7684\u6A21\u578B\u5217\u8868\u91CC\u64A4\u4E0B\u3002\u53EA\u5728\u7528\u6237\u660E\u786E\u8981\u505C\u6B62\u65F6\u8C03\u7528\u3002",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "local_model_cancel",
    description: "\u53D6\u6D88\u6B63\u5728\u8FDB\u884C\u7684\u4E0B\u8F7D\u3001\u5BFC\u5165\u6216\u542F\u52A8\u3002\u4E0B\u8F7D\u53D6\u6D88\u540E\u5DF2\u4E0B\u7684\u90E8\u5206\u4F1A\u4FDD\u7559\uFF0C\u4E4B\u540E\u53EF\u4EE5\u63A5\u7740\u4E0B\u3002",
    inputSchema: { type: "object", properties: { model_id: { type: "string", description: "\u8981\u53D6\u6D88\u54EA\u4E2A\u6A21\u578B\u7684\u4EFB\u52A1\uFF1B\u4E0D\u586B\u5C31\u53D6\u6D88\u5168\u90E8" } } }
  },
  {
    name: "local_model_delete",
    description: "\u5220\u9664\u4E00\u4E2A\u5DF2\u4E0B\u8F7D\u7684\u6A21\u578B\u6587\u4EF6\uFF0C\u817E\u51FA\u786C\u76D8\u7A7A\u95F4\u3002\u4F1A\u771F\u7684\u5220\u6587\u4EF6\uFF0C\u53EA\u5728\u7528\u6237\u660E\u786E\u8981\u5220\u9664\u65F6\u8C03\u7528\uFF0C\u5220\u9664\u524D\u5148\u8DDF\u7528\u6237\u786E\u8BA4\u662F\u54EA\u4E00\u4E2A\u3002",
    inputSchema: { type: "object", properties: { model_id: { type: "string" } }, required: ["model_id"] }
  },
  {
    name: "local_model_settings",
    description: "\u6539\u672C\u5730\u6A21\u578B\u7684\u8BBE\u7F6E\u3002show_uncensored\uFF1A\u662F\u5426\u5217\u51FA\u793E\u533A\u505A\u7684\u53BB\u62D2\u7B54\u7248\uFF08\u53EF\u80FD\u751F\u6210\u4E0D\u5F53\u5185\u5BB9\uFF0C\u7528\u6237\u660E\u786E\u8981\u6C42\u624D\u6253\u5F00\uFF09\uFF1Bidle_minutes\uFF1A\u591A\u5C11\u5206\u949F\u6CA1\u7528\u5C31\u8BA9\u51FA\u5185\u5B58\uFF080 \u8868\u793A\u4E0D\u8BA9\uFF0C\u53EF\u9009 0\u300110\u300115\u300130\u300160\u3001120\uFF09\uFF1Bthinking\uFF1A\u662F\u5426\u5F00\u6DF1\u5EA6\u601D\u8003\uFF08\u66F4\u6162\uFF1B\u9762\u58C1\u6A21\u578B\u4E00\u76F4\u5F00\u7740\uFF0C\u4E0D\u53D7\u5B83\u5F71\u54CD\uFF09\uFF1Bshare_bench\uFF1A\u662F\u5426\u533F\u540D\u5206\u4EAB\u6D4B\u901F\u7ED3\u679C\uFF0C\u9ED8\u8BA4\u5173\uFF1Bdaily_count\uFF1A\u6BCF\u5929\u6700\u591A\u4E00\u6B21\u7684\u533F\u540D\u4F7F\u7528\u7EDF\u8BA1\uFF0C\u9ED8\u8BA4\u5F00\uFF0C\u7528\u6237\u4E0D\u60F3\u53D1\u5C31\u5173\u6389\uFF0C\u5173\u6389\u540E\u4E0D\u518D\u53D1\u9001\u3002\u6539 thinking \u6216 idle_minutes \u540E\u8981\u91CD\u65B0\u542F\u52A8\u6A21\u578B\u624D\u751F\u6548\u3002",
    inputSchema: {
      type: "object",
      properties: {
        show_uncensored: { type: "boolean" },
        idle_minutes: { type: "number" },
        thinking: { type: "boolean" },
        quark_dir: { type: "string", description: "\u5938\u514B\u5BA2\u6237\u7AEF\u628A\u6587\u4EF6\u4E0B\u5230\u54EA\u4E2A\u6587\u4EF6\u5939\uFF08\u4ECE\u5938\u514B\u4E0B\u8F7D\u65F6\u63D2\u4EF6\u5728\u8FD9\u91CC\u7B49\u6587\u4EF6\uFF09" },
        share_bench: { type: "boolean", description: "\u662F\u5426\u628A\u8FD9\u53F0\u7535\u8111\u7684\u914D\u7F6E\u548C\u6A21\u578B\u6D4B\u901F\u7ED3\u679C\u533F\u540D\u5206\u4EAB\u7ED9 bdmx.ai\uFF08\u5E2E\u522B\u4EBA\u5224\u65AD\u4EC0\u4E48\u7535\u8111\u80FD\u8DD1\u4EC0\u4E48\uFF09\uFF0C\u9ED8\u8BA4\u5173\uFF0C\u7528\u6237\u660E\u786E\u540C\u610F\u624D\u6253\u5F00" },
        daily_count: { type: "boolean", description: "\u662F\u5426\u6BCF\u5929\u6700\u591A\u4E00\u6B21\u5411 bdmx.ai \u62A5\u4E00\u4E2A\u533F\u540D\u8BA1\u6570\uFF08\u63D2\u4EF6\u7248\u672C\u3001\u7CFB\u7EDF\u7C7B\u578B\u548C\u82AF\u7247\u67B6\u6784\u3001\u663E\u5361\u540E\u7AEF\u3001\u6BCF\u6708\u66F4\u6362\u7684\u968F\u673A\u7F16\u53F7\u3001\u6765\u81EA WorkBuddy \u7248\u7684\u6807\u8BB0\uFF09\uFF0C\u7528\u6765\u7EDF\u8BA1\u6709\u591A\u5C11\u4EBA\u5728\u7528\uFF1B\u4E0D\u542B\u5BF9\u8BDD\u3001\u6587\u4EF6\u548C\u8D26\u53F7\u3002\u9ED8\u8BA4\u5F00\uFF0C\u7528\u6237\u8981\u6C42\u5173\u5C31\u586B false" }
      }
    }
  }
];
var flag = (v) => v === "true" ? true : v === "false" ? false : v;
var sleep6 = (ms) => new Promise((r) => setTimeout(r, ms));
var signature = (st) => JSON.stringify([st.server.running, st.server.ready, st.server.modelId, st.jobs.map((j) => [j.id, j.status, j.message])]);
async function callTool(daemon, name, args2 = {}) {
  const state = () => daemon.get("state");
  const link2 = () => daemon.get("link").catch(() => null);
  switch (name) {
    case "local_model_overview":
      return overviewText(await state(), await link2());
    case "local_model_setup": {
      const st = await state();
      if (!st.support.ok) return st.support.reason;
      const id = args2.model_id || st.recommended;
      const m = st.models.find((x) => x.id === id);
      if (!m) return id ? `\u6CA1\u6709 id \u4E3A ${id} \u7684\u6A21\u578B\uFF08\u53BB\u62D2\u7B54\u7248\u8981\u5148\u6253\u5F00 show_uncensored\uFF09\u3002\u5148\u8C03\u7528 local_model_overview \u770B\u53EF\u9009\u7684 id\u3002` : "\u8FD9\u53F0\u7535\u8111\u6CA1\u6709\u80FD\u8DD1\u7684\u6A21\u578B\u3002";
      if (!m.fit.context) return `${m.name} \u7528\u4E0D\u4E86\uFF1A${m.fit.reason}`;
      const warn = m.fit.level === "no" ? `\u6CE8\u610F\uFF1A${m.name} \u5728\u8FD9\u53F0\u7535\u8111\u4E0A\u8DD1\u4E0D\u52A8\uFF08${m.fit.reason}\uFF09\uFF0C\u4ECD\u6309\u7528\u6237\u8981\u6C42\u7EE7\u7EED\u3002
` : "";
      let job;
      if (args2.folder) job = (await daemon.post("model/import", { id, dir: args2.folder, autoStart: true })).job;
      else if (m.installed) {
        const r = await daemon.post("model/start", { id, force: args2.force === true });
        if (r.short) return shortText(m.name, r.short);
        job = r.job;
        if (job.target !== id) return `\u73B0\u5728\u6B63\u5728\u542F\u52A8\u53E6\u4E00\u4E2A\u6A21\u578B\uFF08${st.models.find((x) => x.id === job.target)?.name || job.target}\uFF09\uFF0C\u7B49\u5B83\u597D\u4E86\u518D\u6362\u6210 ${m.name}\u3002`;
      } else if (m.found) job = (await daemon.post("model/import", { id, autoStart: true })).job;
      else if (m.uncensored && !m.quark) return `${m.name} \u7684\u5938\u514B\u5206\u4EAB\u6682\u65F6\u7528\u4E0D\u4E86\uFF0C\u73B0\u5728\u6CA1\u6CD5\u4E0B\u8F7D\uFF0C\u8BF7\u8FC7\u51E0\u5929\u518D\u8BD5\u3002\u7528\u6237\u624B\u91CC\u5DF2\u6709\u6587\u4EF6\u7684\u8BDD\uFF0C\u53EF\u4EE5\u7528 folder \u5BFC\u5165\u3002`;
      else job = (await daemon.post("model/download", { id, autoStart: true, via: m.uncensored ? "quark" : "" })).job;
      if (args2.folder && job.kind === "download") return `${m.name} \u6B63\u5728\u4E0B\u8F7D\u6216\u5B89\u88C5\uFF0C\u8FD9\u6B21\u6CA1\u6709\u4ECE\u6587\u4EF6\u5939\u5BFC\u5165\u3002\u5F53\u524D\uFF1A${job.message}\u3002\u7528 local_model_progress \u67E5\u8FDB\u5EA6\u3002`;
      if (job.kind === "download" && job.via === "quark") {
        return `${warn}\u8BF7\u7528\u6237\u7167\u7740\u505A\uFF1A
1. \u6253\u5F00 ${m.quark} \uFF0C\u767B\u5F55\u5938\u514B\uFF0C\u70B9\u300C\u4E0B\u8F7D\u300D\u6309\u94AE\u3002
2. \u5938\u514B\u95EE\u5B58\u5230\u54EA\u91CC\u65F6\uFF0C\u9009${st.quarkFolder.text}\u3002\u5B58\u5230\u4E86\u522B\u5904\u4E5F\u6CA1\u5173\u7CFB\uFF0C\u4E0B\u5B8C\u540E\u8BF4\u4E00\u58F0\u300C\u6211\u81EA\u5DF1\u9009\u6587\u4EF6\u300D\uFF0C\u5C31\u7528 local_model_pick_file \u5F39\u51FA\u7A97\u53E3\u8BA9\u7528\u6237\u9009\uFF08\u4E5F\u53EF\u4EE5\u7528 local_model_settings \u7684 quark_dir \u6539\u6587\u4EF6\u5939\uFF09\u3002
${m.quarkNeeds}
\u4E0B\u5B8C\u4F1A\u81EA\u52A8\u6838\u5BF9\u3001\u542F\u52A8\u5E76\u52A0\u5230 WorkBuddy \u7684\u6A21\u578B\u5217\u8868\u3002`;
      }
      const what = args2.folder ? `\u4ECE ${args2.folder} \u5BFC\u5165` : m.installed ? "\u542F\u52A8" : m.found ? `\u4ECE${m.found.label}\u5BFC\u5165\uFF08\u4E0D\u7528\u91CD\u65B0\u4E0B\u8F7D\uFF09` : `\u4ECE\u9B54\u642D\u4E0B\u8F7D\uFF08${gb2(m.missingBytes)}\uFF09`;
      return `${warn}\u5DF2\u5F00\u59CB\uFF1A${m.name}\uFF0C${what}\uFF0C\u5B8C\u6210\u540E\u81EA\u52A8\u542F\u52A8\u5E76\u52A0\u5230 WorkBuddy \u7684\u6A21\u578B\u5217\u8868\u3002\u4EFB\u52A1\u5728\u540E\u53F0\u8FD0\u884C\uFF0C\u5173\u6389\u8FD9\u4E2A\u5BF9\u8BDD\u4E5F\u4E0D\u4F1A\u4E2D\u65AD\u3002\u5F53\u524D\uFF1A${job.message}\u3002\u7528 local_model_progress \u67E5\u8FDB\u5EA6\u3002`;
    }
    case "local_model_pick_file": {
      const st = await state();
      if (!st.support.ok) return st.support.reason;
      const id = args2.model_id || st.jobs.find((j) => j.status === "running" && j.via === "quark" && !j.arrived)?.target;
      if (!id) return "\u5148\u95EE\u7528\u6237\u8FD9\u4E2A\u6587\u4EF6\u662F\u54EA\u4E2A\u6A21\u578B\u7684\uFF0C\u518D\u5E26\u4E0A model_id \u8C03\u7528\u4E00\u6B21\u3002id \u7528 local_model_overview \u67E5\u3002";
      const m = st.models.find((x) => x.id === id);
      if (!m) return `\u6CA1\u6709 id \u4E3A ${id} \u7684\u6A21\u578B\uFF08\u53BB\u62D2\u7B54\u7248\u8981\u5148\u6253\u5F00 show_uncensored\uFF09\u3002\u5148\u8C03\u7528 local_model_overview \u770B\u53EF\u9009\u7684 id\u3002`;
      if (m.installed) return `${m.name} \u5DF2\u7ECF\u88C5\u597D\u4E86\uFF0C\u4E0D\u7528\u518D\u9009\u6587\u4EF6\u3002\u8981\u542F\u52A8\u5C31\u8C03\u7528 local_model_setup\u3002`;
      const { job } = await daemon.post("model/pick", { id, autoStart: true });
      return `\u8BF7\u7528\u6237\u73B0\u5728\u770B\u5C4F\u5E55\uFF1A${job.message}\u3002\u9009\u7684\u662F\u300C${m.name}\u300D\u7684\u6587\u4EF6\uFF0C\u9009\u597D\u540E\u4F1A\u81EA\u52A8\u6838\u5BF9\u3001\u542F\u52A8\u5E76\u52A0\u5230 WorkBuddy \u7684\u6A21\u578B\u5217\u8868\uFF0C\u7528\u6237\u539F\u6765\u7684\u6587\u4EF6\u4E0D\u4F1A\u52A8\u3002\u7528\u6237\u8BF4\u9009\u597D\u4E86\uFF0C\u518D\u7528 local_model_progress \u770B\u7ED3\u679C\u3002\u7A97\u53E3\u6253\u4E0D\u5F00\u7684\u8BDD\uFF0C\u95EE\u7528\u6237\u6587\u4EF6\u5728\u54EA\u4E2A\u6587\u4EF6\u5939\uFF0C\u7528 local_model_setup \u7684 folder \u5BFC\u5165\u3002`;
    }
    case "local_model_progress": {
      const wait = Math.max(0, Math.min(50, Number(args2.wait_seconds) || 0));
      let st = await state();
      const first = signature(st);
      for (let t = 0; t < wait; t += 2) {
        if (!st.jobs.some((j) => j.status === "running")) break;
        await sleep6(2e3);
        st = await state();
        if (signature(st) !== first) break;
      }
      const l = await link2();
      const lines = [`\u672C\u5730\u6A21\u578B\uFF1A${serverLine(st.server, st.models, l)}`, ...jobLines(st.jobs, st.models)];
      if (st.server.running && st.server.ready && l?.registered) lines.push(`\u53EF\u4EE5\u7528\u4E86\uFF1A\u5728 WorkBuddy \u8F93\u5165\u6846\u53F3\u4E0B\u89D2\u7684\u6A21\u578B\u9009\u62E9\u91CC\uFF0C\u300C\u81EA\u5B9A\u4E49\u6A21\u578B\u300D\u5206\u7EC4\u9009\u300C${l.name}\u300D\u3002\u4E4B\u540E\u7684\u5BF9\u8BDD\u5C31\u5728\u8FD9\u53F0\u7535\u8111\u4E0A\u8FD0\u884C\uFF0C\u65AD\u7F51\u4E5F\u80FD\u7528\u3001\u4E0D\u82B1\u79EF\u5206\u3002`);
      return lines.join("\n");
    }
    case "local_model_stop": {
      await daemon.post("model/stop");
      const l = await link2();
      if (l?.registered) return `\u6A21\u578B\u5DF2\u505C\u6B62\uFF0C\u5185\u5B58\u5DF2\u8FD8\u7ED9\u7535\u8111\uFF0C\u4F46\u6CA1\u80FD\u4ECE WorkBuddy \u7684\u6A21\u578B\u5217\u8868\u64A4\u4E0B\u300C${l.name}\u300D\uFF08models.json \u53EF\u80FD\u88AB\u522B\u7684\u7A0B\u5E8F\u5360\u7528\u6216\u683C\u5F0F\u4E0D\u5BF9\uFF09\u3002\u8BF7\u5728 WorkBuddy \u7684\u8BBE\u7F6E \u2192 \u6A21\u578B\u91CC\u624B\u52A8\u5220\u6389\u5B83\u3002`;
      return "\u5DF2\u505C\u6B62\uFF0C\u5185\u5B58\u5DF2\u8FD8\u7ED9\u7535\u8111\uFF0C\u4E5F\u5DF2\u4ECE WorkBuddy \u7684\u6A21\u578B\u5217\u8868\u64A4\u4E0B\u3002\u6B63\u5728\u7528\u672C\u5730\u6A21\u578B\u7684\u5BF9\u8BDD\u8BF7\u6362\u56DE\u522B\u7684\u6A21\u578B\u3002";
    }
    case "local_model_cancel": {
      const st = await state();
      const running = st.jobs.filter((j) => j.status === "running" && (!args2.model_id || j.target === args2.model_id));
      for (const j of running) await daemon.post("job/cancel", { id: j.id });
      return running.length ? `\u5DF2\u53D6\u6D88\uFF1A${running.map((j) => j.label).join("\u3001")}` : "\u6CA1\u6709\u6B63\u5728\u8FDB\u884C\u7684\u4EFB\u52A1";
    }
    case "local_model_delete":
      await daemon.post("model/delete", { id: args2.model_id });
      return `\u5DF2\u5220\u9664 ${args2.model_id}`;
    case "local_model_settings": {
      const patch = {};
      if (args2.show_uncensored !== void 0) patch.showUncensored = flag(args2.show_uncensored);
      if (args2.idle_minutes !== void 0) patch.idleMinutes = Number(args2.idle_minutes);
      if (args2.thinking !== void 0) patch.thinking = flag(args2.thinking);
      if (args2.share_bench !== void 0) patch.shareBench = flag(args2.share_bench);
      if (args2.daily_count !== void 0) patch.checkUpdates = flag(args2.daily_count);
      if (args2.quark_dir !== void 0) patch.quarkDir = String(args2.quark_dir);
      await daemon.post("settings", patch);
      return `\u5DF2\u4FDD\u5B58\uFF1A${JSON.stringify(patch)}`;
    }
    default:
      throw new Error(`\u6CA1\u6709\u8FD9\u4E2A\u5DE5\u5177\uFF1A${name}`);
  }
}

// wb/main.js
var VERSION = true ? "0.1.16" : "dev";
function serveMcp() {
  const daemon = new DaemonClient(fileURLToPath2(import.meta.url));
  daemon.ensure().catch((err) => process.stderr.write(`${err.message}
`));
  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}
`);
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail2 = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
  async function handle(msg) {
    const { id, method, params } = msg;
    switch (method) {
      case "initialize":
        return reply(id, {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "local-model", version: VERSION },
          instructions: "\u672C\u5730\u6A21\u578B\uFF1A\u5728\u8FD9\u53F0\u7535\u8111\u4E0A\u4E0B\u8F7D\u3001\u542F\u52A8\u5F00\u6E90\u5927\u6A21\u578B\uFF08\u5343\u95EE\u3001\u9762\u58C1\u7B49\uFF09\uFF0C\u5E76\u52A0\u5230 WorkBuddy \u7684\u6A21\u578B\u5217\u8868\u3002\u8FD9\u4E9B\u662F\u5DE5\u5177\uFF0C\u4E0D\u662F\u547D\u4EE4\u884C\u547D\u4EE4\uFF1A\u770B\u4E0D\u5230\u65F6\u5148\u7528 ToolSearch \u641C local_model \u52A0\u8F7D\uFF0C\u518D\u76F4\u63A5\u8C03\u7528\u3002"
        });
      case "tools/list":
        return reply(id, { tools: TOOLS });
      case "tools/call":
        try {
          const text2 = await callTool(daemon, params?.name, params?.arguments || {});
          return reply(id, { content: [{ type: "text", text: text2 }] });
        } catch (err) {
          return reply(id, { content: [{ type: "text", text: `\u51FA\u9519\u4E86\uFF1A${err.message}` }], isError: true });
        }
      case "ping":
        return reply(id, {});
      default:
        if (id !== void 0 && id !== null) return fail2(id, -32601, `Method not found: ${method}`);
    }
  }
  createInterface({ input: process.stdin }).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    handle(msg).catch((err) => {
      if (msg.id !== void 0) fail2(msg.id, -32603, err.message);
    });
  });
  process.stdin.on("end", () => process.exit(0));
}
var args = process.argv.slice(2);
if (args[0] === "daemon") {
  const i = args.indexOf("--watch");
  runDaemon({ watch: i >= 0 ? [Number(args[i + 1])] : [] }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  serveMcp();
}
