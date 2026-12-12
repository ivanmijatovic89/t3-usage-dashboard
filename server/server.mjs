// Local web server for the usage timeline.
//   GET  /             the page (web/index.html)
//   GET  /api/usage    the latest collected data (data/usage.json) plus nextUpdateAt
//   POST /api/refresh  runs the collector now and returns the fresh data
// It also runs the collector on a schedule: whenever the data is older than
// config.refreshHours (default 4). A manual refresh restarts that clock, and a run
// missed while the Mac slept happens soon after it wakes.
// Listens on 127.0.0.1 only.

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.USAGE_PORT ?? 4747);
const HOST = '127.0.0.1';
const CONFIG = path.join(ROOT, 'config.json');
let config;
try {
  config = JSON.parse(await fs.readFile(CONFIG, 'utf8'));
} catch (e) {
  console.error(e.code === 'ENOENT'
    ? `No config.json. Copy config.example.json to config.json and list your machines in it.`
    : `Can't read config.json: ${e.message}`);
  process.exit(1);
}
const DATA = path.resolve(ROOT, config.outputFile);
const PAGE = path.join(ROOT, 'web', 'index.html');
const COLLECTOR = path.join(ROOT, 'collector', 'collect.mjs');
const COLLECT_TIMEOUT_MS = 180_000;
const INTERVAL_MS = (config.refreshHours ?? 4) * 3_600_000;
const RETRY_MS = 15 * 60_000; // after a failed run, wait this long before trying again
let lastAttemptAt = 0;

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

// One collector run at a time; a second refresh request waits for the running one.
let running = null;
function runCollector() {
  if (!running) lastAttemptAt = Date.now();
  running ??= new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [COLLECTOR], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), COLLECT_TIMEOUT_MS);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      process.stdout.write(output);
      if (code === 0) resolve();
      else reject(new Error(`collector exited with ${code}`));
    });
  }).finally(() => { running = null; });
  return running;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

async function readData() {
  try { return await fs.readFile(DATA, 'utf8'); } catch { return null; }
}

// When the next scheduled run is due.
function nextUpdateAt(generatedAt) {
  const last = Date.parse(generatedAt ?? '') || 0;
  return Math.max(last + INTERVAL_MS, lastAttemptAt + RETRY_MS);
}

// The data file plus schedule info, as JSON text for the page.
async function usageResponse() {
  const text = await readData();
  const data = text ? JSON.parse(text) : { machines: [] };
  data.refreshHours = INTERVAL_MS / 3_600_000;
  data.refreshing = running !== null;
  data.nextUpdateAt = new Date(running ? Date.now() : nextUpdateAt(data.generatedAt)).toISOString();
  return JSON.stringify(data);
}

async function scheduleTick() {
  if (running) return;
  const text = await readData();
  let generatedAt = null;
  try { generatedAt = JSON.parse(text).generatedAt; } catch { /* no data yet */ }
  if (Date.now() < nextUpdateAt(generatedAt)) return;
  log('scheduled refresh');
  runCollector().catch((e) => log(`scheduled refresh failed: ${e.message}`));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, await fs.readFile(PAGE), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/usage') {
      return send(res, 200, await usageResponse());
    }
    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      // A custom header can't be sent cross-site without a preflight we never answer,
      // so other web pages can't trigger refreshes.
      if (req.headers['x-usage-dashboard'] !== '1') return send(res, 403, JSON.stringify({ error: 'Forbidden' }));
      log('refresh requested');
      try {
        await runCollector();
      } catch (e) {
        log(`refresh failed: ${e.message}`);
        return send(res, 500, JSON.stringify({ error: 'Refresh failed', data: JSON.parse(await usageResponse()) }));
      }
      return send(res, 200, await usageResponse());
    }
    send(res, 404, JSON.stringify({ error: 'Not found' }));
  } catch (e) {
    log(`error on ${req.method} ${url.pathname}: ${e.message}`);
    send(res, 500, JSON.stringify({ error: 'Server error' }));
  }
});

server.listen(PORT, HOST, () => log(`usage dashboard on http://localhost:${PORT}`));
scheduleTick();
setInterval(scheduleTick, 60_000);
