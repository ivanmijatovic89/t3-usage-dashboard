// Collects subscription usage limits from T3 Code on every machine in config.json.
//
// For each machine:
//   1. create a short-lived, read-only T3 key (t3 auth session issue)
//   2. send T3 the same "refresh limits" command its Usage screen sends
//   3. delete the key and read T3's provider cache files
// The result for all machines is written to one JSON file (config.outputFile).
// A machine that cannot be reached keeps its previous data, marked stale.
// Machines with "grok": true also get their SuperGrok weekly usage (see readGrok).

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'config.json');
let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
} catch (e) {
  console.error(e.code === 'ENOENT'
    ? `No config.json. Copy config.example.json to config.json and list your machines in it.`
    : `Can't read config.json: ${e.message}`);
  process.exit(1);
}
const OUTPUT = path.resolve(ROOT, config.outputFile);

const KEY_TTL = '5m';
const KEY_LABEL = 'usage-dashboard';
const SSH_TIMEOUT_MS = 60_000;
const REFRESH_TIMEOUT_MS = 90_000;
const RS = '\x1e'; // record separator between files
const US = '\x1f'; // unit separator between file name and content

const log = (machine, msg) => console.log(`${new Date().toISOString()} [${machine.id}] ${msg}`);

// Run a shell script on the machine: locally with /bin/sh, remotely over SSH.
function runOn(machine, script) {
  const [cmd, args] = machine.ssh
    ? ['/usr/bin/ssh', ['-o', 'RemoteCommand=none', '-o', 'RequestTTY=no', '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=10', machine.ssh, script]]
    : ['/bin/sh', ['-c', script]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: process.env.HOME } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out after ${SSH_TIMEOUT_MS / 1000}s`)); }, SSH_TIMEOUT_MS);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`exit ${code}: ${err.trim().split('\n').slice(-2).join(' ') || 'no output'}`));
    });
  });
}

// Step 1: read where T3 listens and create a short-lived read-only key.
async function issueKey(machine) {
  const out = await runOn(machine,
    `cat ~/.t3/userdata/server-runtime.json 2>/dev/null; printf '\\036'; ` +
    `${machine.t3} auth session issue --scope orchestration:read --ttl ${KEY_TTL} --label ${KEY_LABEL} --json`);
  const [runtimeText, keyText] = out.split(RS);
  let port = 3773;
  try { port = JSON.parse(runtimeText).port ?? port; } catch { /* T3 not running: keep default */ }
  const key = JSON.parse(keyText);
  if (!/^[0-9a-f-]{36}$/i.test(key.sessionId ?? '') || !key.token) throw new Error('t3 did not return a key');
  return { port, sessionId: key.sessionId, token: key.token };
}

// Step 2: ask T3 to refresh usage limits (what the Usage screen's refresh does).
function refreshLimits(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}/ws?orchestrationProtocol=2`, { headers: { authorization: `Bearer ${token}` } });
    const finish = (fn, value) => { clearTimeout(timer); try { ws.close(); } catch { /* already closed */ } fn(value); };
    const timer = setTimeout(() => finish(reject, new Error('T3 did not answer in time')), REFRESH_TIMEOUT_MS);
    ws.onopen = () => ws.send(JSON.stringify({
      _tag: 'Request', id: '1', tag: 'server.refreshProviders',
      payload: { limitsOnly: true, fresh: true }, headers: [],
    }));
    ws.onmessage = async (event) => {
      const text = typeof event.data === 'string' ? event.data : Buffer.from(await event.data.arrayBuffer()).toString('utf8');
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg._tag === 'Ping') { ws.send(JSON.stringify({ _tag: 'Pong' })); return; }
      if (msg._tag !== 'Exit' || msg.requestId !== '1') return;
      if (msg.exit?._tag === 'Success') finish(resolve);
      else finish(reject, new Error(`T3 refused the refresh: ${JSON.stringify(msg.exit).slice(0, 200)}`));
    };
    ws.onerror = (e) => finish(reject, new Error(`cannot reach T3 at ${url} (${e.message || 'connection error'})`));
    ws.onclose = (e) => finish(reject, new Error(`T3 closed the connection (${e.code})`));
  });
}

// Step 3: delete the key (if any) and read every provider cache file.
async function revokeAndRead(machine, sessionId) {
  const revoke = sessionId ? `${machine.t3} auth session revoke ${sessionId} >/dev/null 2>&1; ` : '';
  const out = await runOn(machine,
    `${revoke}printf '%s' "$(cat ~/.t3/usage-host-id 2>/dev/null)"; printf '\\036'; ` +
    `cd ~/.t3/caches && for f in *.json; do printf '%s\\037' "$f"; cat "$f"; printf '\\036'; done`);
  const [hostName, ...files] = out.split(RS);
  const accounts = [];
  for (const record of files) {
    const [file, content] = record.split(US);
    if (!file || !content) continue;
    let data;
    try { data = JSON.parse(content); } catch { continue; }
    const account = toAccount(file.replace(/\.json$/, ''), data);
    if (account) accounts.push(account);
  }
  return { hostName: hostName.trim() || null, accounts };
}

function toAccount(driver, data) {
  const auth = data.auth ?? {};
  const limits = data.usageLimits ?? {};
  const windows = (limits.windows ?? []).map((w) => ({
    id: w.id, kind: w.kind, label: w.label,
    usedPercent: w.usedPercent, resetsAt: w.resetsAt ?? null, windowDurationMins: w.windowDurationMins ?? null,
  }));
  if (auth.status !== 'authenticated' && windows.length === 0) return null;
  return {
    driver,
    provider: data.displayName ?? driver,
    plan: auth.label ?? auth.type ?? null,
    email: auth.email ?? null,
    signedIn: auth.status === 'authenticated',
    checkedAt: limits.checkedAt ?? null,
    windows,
    resetCredits: limits.resetCredits ?? null,
  };
}

// SuperGrok (Grok Bot's subscription): T3 can't read it, so ask Cursor's server directly,
// the same internal call Grok Bot makes (GetSandUsageStatus). It uses the Grok Build CLI's
// sign-in from the macOS Keychain (same account as Grok Bot). Read-only; the login is
// never written anywhere. Only for the machine the collector runs on.
const GROK_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetSandUsageStatus';

function keychainLogin() {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', 'cursor-access-token', '-a', 'cursor-user', '-w'],
      { timeout: 15_000 }, (err, stdout) => {
        if (err || !stdout.trim()) reject(new Error('Grok Build is not signed in (run "agent login" in Terminal)'));
        else resolve(stdout.trim());
      });
  });
}

async function readGrok(machine, previousAccount) {
  const checkedAt = new Date().toISOString();
  try {
    const login = await keychainLogin();
    const res = await fetch(GROK_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${login}`, 'content-type': 'application/json', 'connect-protocol-version': '1' },
      body: '{}',
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401 || res.status === 403) throw new Error('Grok Build sign-in expired (run "agent login" in Terminal)');
    if (!res.ok) throw new Error(`Grok server answered HTTP ${res.status}`);
    const u = await res.json();
    const start = Date.parse(u.currentPeriodStart);
    const end = Date.parse(u.nextResetTimestampUtc);
    if (!Number.isFinite(u.usagePercent) || !Number.isFinite(end)) throw new Error('Grok server sent no weekly usage');
    let email = null;
    try {
      email = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.cursor', 'cli-config.json'), 'utf8')).authInfo?.email ?? null;
    } catch { /* no email, fine */ }
    log(machine, `grok: ${u.usagePercent.toFixed(1)}% used`);
    return {
      driver: 'grok',
      provider: 'Grok',
      plan: u.grokPlanLabel ?? null,
      email,
      signedIn: true,
      checkedAt,
      windows: [{
        id: 'weekly', kind: 'weekly', label: 'Weekly',
        usedPercent: u.usagePercent,
        resetsAt: new Date(end).toISOString(),
        windowDurationMins: Number.isFinite(start) && end > start ? Math.round((end - start) / 6e4) : 10080,
      }],
      resetCredits: null,
    };
  } catch (e) {
    log(machine, `grok failed: ${e.message}`);
    // keep the last numbers we had, marked as old
    return previousAccount ? { ...previousAccount, error: e.message } : null;
  }
}

async function collect(machine, previous) {
  const result = await collectT3(machine, previous);
  if (machine.grok && !machine.ssh) {
    const grok = await readGrok(machine, previous?.accounts?.find((a) => a.driver === 'grok'));
    result.accounts = [...result.accounts.filter((a) => a.driver !== 'grok'), ...(grok ? [grok] : [])];
  }
  return result;
}

async function collectT3(machine, previous) {
  const base = { id: machine.id, name: machine.name, collectedAt: new Date().toISOString() };
  let key = null;
  let refreshError = null;
  try {
    key = await issueKey(machine);
    await refreshLimits(`ws://${machine.wsHost}:${key.port}`, key.token);
    log(machine, 'refreshed');
  } catch (e) {
    refreshError = e.message;
    log(machine, `refresh failed: ${e.message}`);
  }
  try {
    const { hostName, accounts } = await revokeAndRead(machine, key?.sessionId);
    log(machine, `read ${accounts.length} account(s)`);
    return { ...base, hostName, status: refreshError ? 'stale' : 'ok', refreshError, accounts };
  } catch (e) {
    log(machine, `unreachable: ${e.message}`);
    return {
      ...base, hostName: previous?.hostName ?? null, status: 'offline',
      refreshError: refreshError ?? e.message, readError: e.message,
      lastSuccessAt: previous?.status === 'ok' ? previous.collectedAt : previous?.lastSuccessAt ?? null,
      accounts: previous?.accounts ?? [],
    };
  }
}

function readPrevious() {
  try { return JSON.parse(fs.readFileSync(OUTPUT, 'utf8')); } catch { return null; }
}

const previous = readPrevious();
const machines = await Promise.all(config.machines.map((m) =>
  collect(m, previous?.machines?.find((p) => p.id === m.id))));

const snapshot = { generatedAt: new Date().toISOString(), machines };
fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
const tmp = `${OUTPUT}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2));
fs.renameSync(tmp, OUTPUT);
console.log(`${snapshot.generatedAt} wrote ${path.relative(ROOT, OUTPUT)}: ` +
  machines.map((m) => `${m.id}=${m.status}`).join(', '));
