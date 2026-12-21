#!/usr/bin/env node
const { normalizeEncoder, normalizeTune } = require('./server/encoding-options');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { spawnEncoder } = require('./server/encoder-process');
const db = require('./server/db');
const { QueueAppendError, discoverAppendableFiles } = require('./server/queue-append');
const { QueueInspectionStore } = require('./server/queue-inspections');
const {
  allSourcesSelected,
  finalOutputPath,
  stagingOutputPath,
  isPreservedSourceOutput,
  resolveDeleteSource,
} = require('./server/delete-source-policy');
const { ActiveQueueOrderError, reorderActiveQueue } = require('./server/active-queue-order');
const { chooseStartQueue } = require('./server/start-queue');
const { createStaticFileServer } = require('./server/static');
const { writeVersionFileAtomic } = require('./server/app-version');
const { createQueueModel } = require('./server/queue-model');
const { createMediaProbe } = require('./server/media-probe');
const { createEncodingMath } = require('./server/encoding-math');
const { createHttpRouter } = require('./server/http-router');
const { blendEtaSeconds, createLiveProgressEta } = require('./server/progress-eta');
const { APP_CONFIG } = require('./server/app-config');

const PORT = APP_CONFIG.runtime.port;
const REMOTE_USERNAME = APP_CONFIG.access.authorizedUsername;
const serveFile = createStaticFileServer({
  root: path.join(__dirname, "public"),
  canAccessAdmin: isLocalAdminRequest,
  mimeTypes: {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  },
});
const VIDEO_EXTS = new Set(APP_CONFIG.media.videoExtensions);
const SSE_CLIENTS = new Set();
const QUEUE_PREVIEW_LIMIT = APP_CONFIG.queue.previewLimit;
const MACHINE_NAME = os.hostname();
const MAX_EVENT_MESSAGE_LENGTH = APP_CONFIG.limits.eventMessageLength;
const queueInspections = new QueueInspectionStore();

const DEFAULTS = APP_CONFIG.encodingDefaults;

const queueModel = createQueueModel({
  defaults: DEFAULTS,
  expandHome,
  fs,
  path,
  resolveDeleteSource,
});
const {
  clampNonNegative,
  createQueueItem,
  defaultConfig,
  mergePersistedQueuePlan,
  normalizeAudioTrack,
  normalizeAudioTracks,
  normalizeConfig,
  resolveAudioTrackByLanguage,
  serializeQueuePlanItems,
} = queueModel;
const { enrichQueueAudioTracks, probeMedia, statSize, walkFiles } = createMediaProbe({
  execFile,
  fs,
  path,
  videoExtensions: VIDEO_EXTS,
  isPreservedSourceOutput,
  normalizeAudioTracks,
  ffprobeMaxBufferBytes: APP_CONFIG.media.ffprobeMaxBufferBytes,
  defaultConcurrency: APP_CONFIG.queue.audioProbeConcurrency,
});
const { computeTargetSizeMb, computeVideoKbps } = createEncodingMath({
  defaults: DEFAULTS,
  clampNonNegative,
});

let currentChild = null;
let stopRequested = false;
let stopAfterCurrentRequested = false;
let pauseRequested = false;
let runnerPromise = null;
let scanInProgress = false;
let activeRunId = null;
let activeUserId = null;
let activeQueuePath = null;
let shutdownInProgress = false;
let lastBatchSummary = null;
let lastCpuSample = null;
let lastCpuUsagePct = null;
const liveProgressEta = createLiveProgressEta(APP_CONFIG.eta);
const PROC_CLK_TCK = APP_CONFIG.runtime.processClockTicks;

function stopActiveChild(signal = 'SIGINT') {
  if (!currentChild) return false;
  try {
    if (currentChild.pid) {
      process.kill(-currentChild.pid, signal);
    } else {
      currentChild.kill(signal);
    }
    return true;
  } catch {
    try {
      currentChild.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
}

function forceStopActiveChild() {
  if (!currentChild) return;
  const child = currentChild;
  stopActiveChild('SIGINT');
  setTimeout(() => {
    if (currentChild === child) stopActiveChild('SIGKILL');
  }, APP_CONFIG.timing.forceKillDelayMs).unref();
}

function shutdownServer(exitCode = 0) {
  if (shutdownInProgress) return;
  shutdownInProgress = true;
  stopRequested = true;
  stopAfterCurrentRequested = false;
  pauseRequested = false;
  state.stopRequested = true;
  state.stopAfterCurrent = false;
  state.paused = false;
  forceStopActiveChild();
  server.close(() => {
    process.exit(exitCode);
  });
  setTimeout(() => process.exit(exitCode), APP_CONFIG.timing.shutdownForceExitDelayMs).unref();
}

function getPersistedConfig(userId) {
  const stored = db.getUserSettings(userId, MACHINE_NAME) || {};
  return normalizeConfig(stored);
}

function saveQueuePlan(userId, config, queue = state.queue) {
  const items = serializeQueuePlanItems(queue);
  if (!items.length) {
    db.clearUserQueuePlan(userId, MACHINE_NAME);
    return [];
  }
  db.saveUserQueuePlan(userId, MACHINE_NAME, config?.sourceRoot || '', items);
  return items;
}

function syncGlobalDeleteSource(userId, fallback = state.config?.deleteSource) {
  const nextValue = allSourcesSelected(state.queue, fallback);
  const changed = state.config.deleteSource !== nextValue;
  state.config.deleteSource = nextValue;
  if (changed) db.saveUserSettings(userId, MACHINE_NAME, state.config);
  return state.config.deleteSource;
}

function getPersistedQueuePlan(userId, config = getPersistedConfig(userId)) {
  const plan = db.getUserQueuePlan(userId, MACHINE_NAME);
  if (!plan || !Array.isArray(plan.queue) || !plan.queue.length) return [];
  const sourceRoot = expandHome(plan.sourceRoot || config.sourceRoot || DEFAULTS.sourceRoot);
  const cleaned = plan.queue
    .filter(item => item && item.fullPath)
    .map(item => {
      const fullPath = expandHome(item.fullPath);
      return {
        fullPath,
        encoder: normalizeEncoder(item.encoder || config.encoder || DEFAULTS.encoder),
        tune: normalizeTune(item.tune || config.tune || DEFAULTS.tune),
        saveTo: expandHome(item.saveTo || path.dirname(fullPath)),
        audioTrack: normalizeAudioTrack(item.audioTrack, 0),
        audioTracks: normalizeAudioTracks(item.audioTracks),
        deleteSource: item.deleteSource === true,
        status: item.status === 'failed' ? 'failed' : 'pending',
      };
    })
    .filter(item => fs.existsSync(item.fullPath));
  if (cleaned.length !== plan.queue.length || sourceRoot !== plan.sourceRoot) {
    if (cleaned.length) db.saveUserQueuePlan(userId, MACHINE_NAME, sourceRoot, cleaned);
    else db.clearUserQueuePlan(userId, MACHINE_NAME);
  }
  return cleaned.map((item, index) => createQueueItem(item.fullPath, index + 1, config, item));
}

function parseProcStat(statText) {
  const endName = statText.lastIndexOf(')');
  if (endName < 0) return null;
  const fields = statText.slice(endName + 2).trim().split(/\s+/);
  return {
    pgrp: Number(fields[2]),
    utimeTicks: Number(fields[11]) || 0,
    stimeTicks: Number(fields[12]) || 0,
  };
}

function activeProcessGroupCpuMicros(pgid) {
  const targetPgid = Number(pgid);
  if (!Number.isFinite(targetPgid) || targetPgid <= 0) return 0;
  let totalTicks = 0;
  let procEntries = [];
  try {
    procEntries = fs.readdirSync('/proc', { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of procEntries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    try {
      const stat = parseProcStat(fs.readFileSync(`/proc/${entry.name}/stat`, 'utf8'));
      if (stat && stat.pgrp === targetPgid) {
        totalTicks += stat.utimeTicks + stat.stimeTicks;
      }
    } catch {
      // Processes can exit while /proc is being scanned.
    }
  }
  return totalTicks * (1000000 / PROC_CLK_TCK);
}

function hydrateIdleStateForUser(userId, config = getPersistedConfig(userId)) {
  if (state.active) return;
  resetState(config);
  state.scan.sourceRoot = config.sourceRoot;
  state.scan.outRoot = config.outRoot;
  const queueItems = getPersistedQueuePlan(userId, config);
  if (queueItems.length) {
    state.scan.found = queueItems.length;
    state.counts.total = queueItems.length;
    loadQueueItems(queueItems, config);
  }
  syncGlobalDeleteSource(userId, config.deleteSource);
  computeDerivedTotals();
}

function runtimeStats() {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  const nodeCpuMicros = Number(cpu.user || 0) + Number(cpu.system || 0);
  const nowMicros = Number(process.hrtime.bigint() / 1000n);
  const elapsedMicros = lastCpuSample ? nowMicros - lastCpuSample.atMicros : 0;
  const childPid = currentChild?.pid;
  if (!lastCpuSample || elapsedMicros >= APP_CONFIG.timing.cpuSampleIntervalMs * 1000) {
    const childMicros = childPid ? activeProcessGroupCpuMicros(childPid) : 0;
    if (lastCpuSample) {
      const priorChildMicros = lastCpuSample.childPid === childPid ? lastCpuSample.childMicros : 0;
      const cpuDeltaMicros = Math.max(0, nodeCpuMicros - lastCpuSample.nodeMicros)
        + Math.max(0, childMicros - priorChildMicros);
      const cpuCapacity = Math.max(1, os.cpus().length);
      lastCpuUsagePct = Math.min(100, (cpuDeltaMicros / (elapsedMicros * cpuCapacity)) * 100);
    }
    lastCpuSample = { atMicros: nowMicros, nodeMicros: nodeCpuMicros, childPid, childMicros };
  }
  const childCpuMicros = lastCpuSample.childPid === childPid ? lastCpuSample.childMicros : 0;
  return {
    memory: {
      heapUsedBytes: Number(memory.heapUsed || 0),
      heapTotalBytes: Number(memory.heapTotal || 0),
      rssBytes: Number(memory.rss || 0),
    },
    cpu: {
      usagePct: lastCpuUsagePct,
      userSeconds: Number(cpu.user || 0) / 1000000,
      systemSeconds: Number(cpu.system || 0) / 1000000,
      childSeconds: childCpuMicros / 1000000,
    },
  };
}

function createState() {
  const runtime = runtimeStats();
  return {
    app: {
      name: APP_CONFIG.identity.name,
      dashboardLabel: APP_CONFIG.identity.dashboardLabel,
      footerBrand: APP_CONFIG.identity.footerBrand,
      version: db.getAppVersion('N/A'),
      remoteUsername: REMOTE_USERNAME,
      machineName: MACHINE_NAME,
      cpuCount: os.cpus().length,
      memory: runtime.memory,
      cpu: runtime.cpu,
    },
    status: 'idle',
    message: 'Ready.',
    config: defaultConfig(),
    startedAt: null,
    finishedAt: null,
    active: false,
    stopRequested: false,
    stopAfterCurrent: false,
    paused: false,
    scan: {
      sourceRoot: '',
      outRoot: '',
      found: 0,
      inProgress: false,
      phase: null,
      discovered: 0,
      processed: 0,
      total: 0,
    },
    currentFile: null,
    queue: [],
    queueInfo: { total: 0, visible: 0, hidden: 0 },
    recentCompleted: [],
    recentEvents: [],
    counts: {
      total: 0,
      encoded: 0,
      skipped: 0,
      failed: 0,
      completed: 0,
    },
    totals: {
      sourceBytes: 0,
      outputBytes: 0,
      savingsBytes: 0,
      savingsPct: null,
      averageSavingsBytes: null,
      averageSavingsLabel: 'N/A',
      encodeSeconds: 0,
      videoSeconds: 0,
      completedSpeedX: null,
      currentSpeedX: null,
      averageBitrateKbps: null,
    },
    progress: {
      overallPct: 0,
      remainingSeconds: null,
      etaIso: null,
    },
    lifetime: {
      runsTotal: 0,
      runsDone: 0,
      runsStopped: 0,
      runsError: 0,
      filesTotal: 0,
      encodedTotal: 0,
      skippedTotal: 0,
      failedTotal: 0,
      sourceBytes: 0,
      outputBytes: 0,
      savingsBytes: 0,
      savingsPct: null,
      averageSavingsBytes: null,
      completedSpeedX: null,
      averageBitrateKbps: null,
      averageFilesPerRun: null,
      encodeSeconds: 0,
      videoSeconds: 0,
      firstStartedAt: null,
      lastFinishedAt: null,
    },
    viewer: null,
  };
}

let state = createState();
state.lifetime = db.getLifetimeStats();

function buildQueuePreview(queue) {
  const running = queue.filter(item => item.status === 'running');
  const pendingish = queue.filter(item => item.status !== 'encoded');
  const completedTail = queue.filter(item => item.status === 'encoded').slice(-4);
  const visible = [];
  const seen = new Set();

  for (const item of [...running, ...pendingish, ...completedTail]) {
    if (visible.length >= QUEUE_PREVIEW_LIMIT) break;
    if (seen.has(item.fullPath)) continue;
    visible.push(item);
    seen.add(item.fullPath);
  }

  for (const item of queue) {
    if (visible.length >= QUEUE_PREVIEW_LIMIT) break;
    if (seen.has(item.fullPath)) continue;
    visible.push(item);
    seen.add(item.fullPath);
  }

  return visible;
}

function getPublicQueue() {
  return state.active
    ? (state.queue || []).filter(item => !['encoded', 'skipped', 'failed', 'stopped'].includes(item.status))
    : (state.queue || []);
}

function clonePublicState(configOverride = null) {
  const runtime = runtimeStats();
  const publicQueue = getPublicQueue();
  const queuePreview = buildQueuePreview(publicQueue);
  const summaryOverlay = !state.active && lastBatchSummary
    ? {
        counts: { ...state.counts, ...lastBatchSummary.counts },
        totals: { ...state.totals, ...lastBatchSummary.totals },
        progress: { ...state.progress, ...lastBatchSummary.progress },
        recentCompleted: [...(lastBatchSummary.recentCompleted || [])],
        recentEvents: [...(lastBatchSummary.recentEvents || [])],
      }
    : null;
  return {
    ...state,
    ...(summaryOverlay || {}),
    app: {
      ...(state.app || {}),
      memory: runtime.memory,
      cpu: runtime.cpu,
    },
    config: configOverride || state.config,
    queue: queuePreview,
    queueInfo: {
      total: publicQueue.length,
      visible: queuePreview.length,
      hidden: Math.max(0, publicQueue.length - queuePreview.length),
    },
    lifetime: state.lifetime,
  };
}

function resetState(config) {
  state = createState();
  liveProgressEta.reset();
  state.config = { ...defaultConfig(), ...config };
  state.lifetime = db.getLifetimeStats();
}

function captureLastBatchSummary() {
  if (!['done', 'stopped', 'error'].includes(state.status)) return;
  if (!Number(state.counts?.completed || 0)) return;
  lastBatchSummary = {
    counts: { ...state.counts },
    totals: { ...state.totals },
    progress: { ...state.progress },
    recentCompleted: [...(state.recentCompleted || [])],
    recentEvents: [...(state.recentEvents || [])],
  };
}

function publish() {
  if (SSE_CLIENTS.size === 0) return;
  const payload = `data: ${JSON.stringify(clonePublicState())}\n\n`;
  for (const client of SSE_CLIENTS) {
    if (client.authorized && (!activeUserId || client.userId === activeUserId)) {
      client.res.write(payload);
    }
  }
}

function pushEvent(message, kind = 'info') {
  const safeMessage = summarizeEventMessage(message);
  state.recentEvents.push({
    time: new Date().toISOString(),
    kind,
    message: safeMessage,
  });
  state.message = safeMessage;
  publish();
}

function summarizeEventMessage(message) {
  const raw = String(message || '').replace(/\s+/g, ' ').trim();
  if (raw.length <= MAX_EVENT_MESSAGE_LENGTH) return raw;
  return `${raw.slice(0, MAX_EVENT_MESSAGE_LENGTH - 1).trim()}…`;
}

function summarizeFfmpegError(stderr, fallback = 'ffmpeg failed') {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const decodeErrors = lines.filter(line => (
    /Invalid data found when processing input/i.test(line)
    || /Invalid NAL unit size/i.test(line)
    || /Error splitting the input into NAL units/i.test(line)
    || /missing picture in access unit/i.test(line)
    || /SEI type .* truncated/i.test(line)
  ));
  if (decodeErrors.length) {
    return 'Input video appears corrupt or malformed: ffmpeg could not decode the H.264 stream.';
  }
  const usefulLine = [...lines].reverse().find(line => !/^Last message repeated \d+ times$/i.test(line));
  return summarizeEventMessage(usefulLine || fallback);
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function isLocalAdminRequest(req) {
  const loopbackAddresses = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
  if (!loopbackAddresses.includes(req.socket?.remoteAddress)) return false;
  const proxyHeaders = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];
  if (proxyHeaders.some(name => req.headers[name])) return false;
  try {
    const hostname = new URL(`http://${req.headers.host}`).hostname;
    return ["localhost", "127.0.0.1", "[::1]", "[::ffff:7f00:1]"].includes(hostname);
  } catch {
    return false;
  }
}

function authorizeLocalAdmin(req, res) {
  if (!isLocalAdminRequest(req)) {
    send(res, 404, { error: "Not found" });
    return false;
  }
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function tokenFromReq(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  const url = new URL(req.url, `http://${req.headers.host}`);
  return url.searchParams.get('token');
}

async function authenticate(req, res) {
  const token = tokenFromReq(req);
  if (!token) {
    send(res, 401, { error: 'Unauthorized' });
    return null;
  }
  const session = db.getSession(token);
  if (!session) {
    send(res, 401, { error: 'Unauthorized' });
    return null;
  }
  return session;
}

function authorizeApp(session, res) {
  if (!session || session.username !== REMOTE_USERNAME) {
    send(res, 403, {
      error: `Access denied. Only ${REMOTE_USERNAME} can use this app right now.`,
      allowedUsername: REMOTE_USERNAME,
    });
    return false;
  }
  return true;
}

function expandHome(input) {
  if (!input || input === '.') return process.cwd();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  if (input === '~') return os.homedir();
  return path.resolve(input);
}

function toDisplayPath(resolvedPath, rawInput = '') {
  const home = os.homedir();
  if (rawInput.startsWith('~/') || rawInput === '~') {
    if (resolvedPath === home) return '~';
    if (resolvedPath.startsWith(`${home}${path.sep}`)) return `~/${resolvedPath.slice(home.length + 1)}`;
  }
  return resolvedPath;
}

async function listPathSuggestions(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return [];
  const expanded = expandHome(raw);
  let baseDir = expanded;
  let prefix = '';
  try {
    const stat = await fs.promises.stat(expanded);
    if (!stat.isDirectory()) {
      baseDir = path.dirname(expanded);
      prefix = path.basename(expanded);
    }
  } catch {
    baseDir = path.dirname(expanded);
    prefix = path.basename(expanded);
  }
  if (!baseDir) return [];
  let entries = [];
  try {
    entries = await fs.promises.readdir(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const prefixLower = prefix.toLowerCase();
  return entries
    .filter(entry => entry.isDirectory())
    .filter(entry => !prefixLower || entry.name.toLowerCase().startsWith(prefixLower))
    .map(entry => toDisplayPath(path.join(baseDir, entry.name), raw))
    .sort((a, b) => a.localeCompare(b));
}

function floorInt(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.floor(num) : fallback;
}

function clampFraction(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function getCurrentFileCompletionFraction(current) {
  if (!current) return 0;
  if (current.phase === 'moving') return 0;
  if (current.phase === 'done') return 1;

  const duration = Math.max(0, Number(current.durationSeconds) || 0);
  const output = Math.max(0, Number(current.outputSeconds) || 0);
  const fractionalPassProgress = duration > 0
    ? clampFraction(output / duration)
    : clampFraction(Number(current.fileProgressPct || 0) / 100);

  const passMatch = String(current.passLabel || '').match(/^(\d+)\/(\d+)$/);
  if (!passMatch) return fractionalPassProgress;

  const passNumber = Math.max(1, Number(passMatch[1]) || 1);
  const totalPasses = Math.max(1, Number(passMatch[2]) || 1);
  const completedPasses = Math.min(totalPasses - 1, Math.max(0, passNumber - 1));
  return clampFraction((completedPasses + fractionalPassProgress) / totalPasses);
}

function estimateCurrentFileRemainingSeconds(current) {
  if (!current || current.fileRemainingSeconds == null) return null;
  const currentPassRemaining = Math.max(0, Math.round(Number(current.fileRemainingSeconds) || 0));
  const passMatch = String(current.passLabel || '').match(/^(\d+)\/(\d+)$/);
  if (!passMatch) return currentPassRemaining;

  const passNumber = Math.max(1, Number(passMatch[1]) || 1);
  const totalPasses = Math.max(1, Number(passMatch[2]) || 1);
  const remainingFullPasses = Math.max(0, totalPasses - passNumber);
  if (!remainingFullPasses) return currentPassRemaining;

  const speedValue = Number(current.smoothedSpeedX) || parseFloat(String(current.speed || '').replace('x', ''));
  const duration = Math.max(0, Number(current.durationSeconds) || 0);
  if (!Number.isFinite(speedValue) || speedValue <= 0 || duration <= 0) return currentPassRemaining;
  return currentPassRemaining + Math.round((duration / speedValue) * remainingFullPasses);
}

function computeDerivedTotals() {
  state.counts.completed = state.counts.encoded + state.counts.skipped + state.counts.failed;
  state.totals.savingsBytes = state.totals.sourceBytes - state.totals.outputBytes;
  state.totals.savingsPct = state.totals.sourceBytes > 0
    ? (state.totals.savingsBytes / state.totals.sourceBytes) * 100
    : null;
  state.totals.averageSavingsBytes = state.counts.encoded > 0
    ? Math.trunc(state.totals.savingsBytes / state.counts.encoded)
    : null;
  if (state.totals.averageSavingsBytes === null) {
    state.totals.averageSavingsLabel = 'N/A';
  } else if (state.totals.averageSavingsBytes >= 0) {
    state.totals.averageSavingsLabel = `average savings/file: ${formatSizeBytes(state.totals.averageSavingsBytes)}`;
  } else {
    state.totals.averageSavingsLabel = `average loss/file: ${formatSizeBytes(Math.abs(state.totals.averageSavingsBytes))}`;
  }
  state.totals.completedSpeedX = state.totals.encodeSeconds > 0
    ? state.totals.videoSeconds / state.totals.encodeSeconds
    : null;
  state.totals.currentSpeedX = state.totals.completedSpeedX;
  state.totals.averageBitrateKbps = state.totals.videoSeconds > 0
    ? (state.totals.outputBytes * 8 / 1000) / state.totals.videoSeconds
    : null;
  const inFlightFraction = getCurrentFileCompletionFraction(state.currentFile);
  const effectiveCompleted = Math.min(state.counts.total, state.counts.completed + inFlightFraction);
  state.progress.overallPct = state.counts.total > 0
    ? (effectiveCompleted / state.counts.total) * 100
    : 0;
  const isLiveEncoding = state.active && state.currentFile?.phase === 'encoding';
  if (!isLiveEncoding) liveProgressEta.pause();
  const liveEtaSeconds = isLiveEncoding ? liveProgressEta.observe(state.progress.overallPct) : null;
  const currentIndex = Number(state.currentFile?.index || 0);
  const currentTotal = Number(state.currentFile?.total || state.counts.total || 0);
  const isFinalFilePhase = state.active && currentTotal > 0 && currentIndex >= currentTotal;
  if (isFinalFilePhase) {
    const passMatch = String(state.currentFile?.passLabel || '').match(/^(\d+)\/(\d+)$/);
    const onlyFileStillOnFirstPass = currentTotal === 1
      && passMatch
      && Number(passMatch[1]) < Number(passMatch[2]);
    const etaSeconds = onlyFileStillOnFirstPass ? null : estimateCurrentFileRemainingSeconds(state.currentFile);
    if (etaSeconds != null) {
      state.progress.remainingSeconds = etaSeconds;
      state.progress.etaIso = new Date(Date.now() + etaSeconds * 1000).toISOString();
    } else {
      state.progress.remainingSeconds = null;
      state.progress.etaIso = null;
    }
  } else if (state.counts.encoded > 0 && state.active) {
    const avgPerFile = state.totals.encodeSeconds / state.counts.encoded;
    const remaining = Math.max(0, state.counts.total - effectiveCompleted);
    const completedFileEtaSeconds = Math.max(0, Math.round(avgPerFile * remaining));
    const etaSeconds = blendEtaSeconds(liveEtaSeconds, completedFileEtaSeconds, state.counts.encoded);
    state.progress.remainingSeconds = etaSeconds;
    state.progress.etaIso = new Date(Date.now() + etaSeconds * 1000).toISOString();
  } else if (liveEtaSeconds != null && state.active) {
    state.progress.remainingSeconds = liveEtaSeconds;
    state.progress.etaIso = new Date(Date.now() + liveEtaSeconds * 1000).toISOString();
  } else if (!state.active) {
    state.progress.remainingSeconds = 0;
    state.progress.etaIso = new Date().toISOString();
  } else {
    state.progress.remainingSeconds = null;
    state.progress.etaIso = null;
  }
}

function formatSizeBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  const MB = 1000000;
  const GB = 1024 * MB;
  const TB = 1024 * GB;
  if (value >= TB) return `${(value / TB).toFixed(3)} TB`;
  if (value >= GB) return `${(value / GB).toFixed(2)} GB`;
  return `${(value / MB).toFixed(1)} MB`;
}

function summarizeQueue(files, config = state.config) {
  state.queue = files.map((filePath, index) => createQueueItem(filePath, index + 1, config));
  state.queueInfo = { total: state.queue.length, visible: Math.min(state.queue.length, QUEUE_PREVIEW_LIMIT), hidden: Math.max(0, state.queue.length - QUEUE_PREVIEW_LIMIT) };
}

function loadQueueItems(items, config = state.config) {
  state.queue = (items || []).map((item, index) => createQueueItem(item.fullPath, index + 1, config, item));
  state.queueInfo = { total: state.queue.length, visible: Math.min(state.queue.length, QUEUE_PREVIEW_LIMIT), hidden: Math.max(0, state.queue.length - QUEUE_PREVIEW_LIMIT) };
}

function updateQueueItem(filePath, status, extra = null) {
  const item = state.queue.find(entry => entry.fullPath === filePath);
  if (!item) return;
  item.status = status;
  if (extra && typeof extra === 'object') Object.assign(item, extra);
}

function markCompletion(filePath, status) {
  updateQueueItem(filePath, status);
  if (status === 'encoded') {
    state.recentCompleted.push(path.basename(filePath));
  }
}

function persistActiveQueuePlan() {
  if (!activeUserId || !state.config?.sourceRoot) return;
  saveQueuePlan(activeUserId, state.config, state.queue);
}

function createCurrentFile(index, total, inputPath, stagePath, srcSize, durationSeconds, totalFrames, sizeMb, vbKbps, encoder, saveTo, audioTrack, tune) {
  return {
    index,
    total,
    name: path.basename(inputPath),
    path: path.dirname(inputPath),
    inputPath,
    stagePath,
    passLabel: '1/2',
    durationSeconds,
    outputSeconds: 0,
    phase: 'encoding',
    fileProgressPct: 0,
    speed: 'N/A',
    smoothedSpeedX: null,
    fps: 'N/A',
    frame: 'N/A',
    totalFrames: totalFrames ?? 'N/A',
    fileRemainingSeconds: null,
    finishTimeIso: null,
    srcSizeBytes: srcSize,
    fileSizeBytes: 0,
    savingsBytes: 0,
    savingsPct: null,
    targetSizeMb: sizeMb,
    estimatedSizeMb: sizeMb,
    estimatedSavingsPct: srcSize > 0 ? ((srcSize - sizeMb * 1000000) / srcSize) * 100 : null,
    bitrateKbps: vbKbps,
    encoder,
    tune,
    saveTo,
    audioTrack,
  };
}

function updateCurrentFileProgress() {
  const current = state.currentFile;
  if (!current) return;
  if (current.phase === 'moving') return;
  const duration = Math.max(0, Number(current.durationSeconds) || 0);
  const output = Math.max(0, Number(current.outputSeconds) || 0);
  current.fileProgressPct = duration > 0 ? Math.min(100, (output / duration) * 100) : 0;
  const speedValue = parseFloat(String(current.speed).replace('x', ''));
  current.fileRemainingSeconds = Number.isFinite(speedValue) && speedValue > 0
    ? Math.max(0, Math.round((duration - output) / speedValue))
    : null;
  current.finishTimeIso = current.fileRemainingSeconds !== null
    ? new Date(Date.now() + current.fileRemainingSeconds * 1000).toISOString()
    : null;
  current.fileSizeBytes = statSize(current.stagePath);
  current.savingsBytes = current.srcSizeBytes - current.fileSizeBytes;
  current.savingsPct = current.srcSizeBytes > 0
    ? (current.savingsBytes / current.srcSizeBytes) * 100
    : null;
  current.bitrateKbps = output > 0
    ? (current.fileSizeBytes * 8 / 1000) / output
    : current.bitrateKbps;
}

function updateCurrentFileMoveProgress(copiedBytes, totalBytes) {
  const current = state.currentFile;
  if (!current) return;
  current.phase = 'moving';
  current.outputSeconds = current.durationSeconds;
  current.fileProgressPct = totalBytes > 0 ? Math.min(100, (copiedBytes / totalBytes) * 100) : 0;
  current.fileRemainingSeconds = null;
  current.finishTimeIso = null;
}

function parseProgressChunk(chunk, currentFile) {
  const lines = chunk.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx);
    const val = line.slice(idx + 1);
    switch (key) {
      case 'out_time_ms':
        currentFile.outputSeconds = Math.floor(Number(val || 0) / 1000000);
        break;
      case 'speed': {
        currentFile.speed = val || 'N/A';
        const parsedSpeed = parseFloat(String(val || '').replace('x', ''));
        if (Number.isFinite(parsedSpeed) && parsedSpeed > 0) {
          currentFile.smoothedSpeedX = currentFile.smoothedSpeedX == null
            ? parsedSpeed
            : ((currentFile.smoothedSpeedX * 0.82) + (parsedSpeed * 0.18));
        }
        break;
      }
      case 'fps':
        currentFile.fps = val || 'N/A';
        break;
      case 'frame':
        currentFile.frame = val || 'N/A';
        break;
      default:
        break;
    }
  }
  updateCurrentFileProgress();
  computeDerivedTotals();
  publish();
}

function buildFfmpegArgs({ inputPath, stagePath, vbKbps, config, pass, passlog, audioTrack }) {
  const audioStreamIndex = normalizeAudioTrack(audioTrack, 0);
  const args = [
    '-y',
    '-hide_banner',
    '-v', config.ffmpegLoglevel,
    '-i', inputPath,
    '-map', '0:v:0',
  ];

  if (pass === 2) {
    args.push('-map', `0:a:${audioStreamIndex}?`);
  }

  args.push(
    '-map_metadata', '-1',
    '-map_chapters', '-1',
    '-sn',
    '-c:v', normalizeEncoder(config.encoder) === 'x264' ? 'libx264' : 'libx265',
    '-preset', config.preset,
    '-profile:v', normalizeEncoder(config.encoder) === 'x264' ? 'high' : 'main10',
    '-pix_fmt', normalizeEncoder(config.encoder) === 'x264' ? 'yuv420p' : 'yuv420p10le',
    '-tag:v', normalizeEncoder(config.encoder) === 'x264' ? 'avc1' : 'hvc1',
    '-b:v', `${vbKbps}k`
  );

  if (Number(config.encThreads) > 0) {
    args.push('-threads', String(Number(config.encThreads)));
  }

  if (normalizeEncoder(config.encoder) === 'x264') {
    const tune = normalizeTune(config.tune);
    if (tune !== 'none') args.push('-tune', tune);
    args.push('-pass', String(pass), '-passlogfile', passlog);
  } else {
    // x265 owns its two-pass statistics.
    const statsPath = passlog.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
    args.push('-x265-params', `pass=${pass}:stats=${statsPath}:aq-mode=3`);
  }

  if (pass === 1) {
    args.push('-f', 'mp4', '-an', '/dev/null');
  } else {
    args.push(
      '-movflags', '+faststart',
      '-c:a', 'aac',
      '-b:a', `${config.audioKbit}k`,
      '-ac', '2',
      stagePath,
    );
  }

  args.push('-progress', 'pipe:1', '-nostats');
  return args;
}

function runFfmpegPass(pass, context) {
  return new Promise((resolve, reject) => {
    const { inputPath, stagePath, vbKbps, config, passlog, audioTrack } = context;
    state.currentFile.passLabel = `${pass}/2`;
    // Pass one ends at a full duration. Clear it before announcing pass two so
    // overall progress stays continuous instead of briefly jumping ahead.
    if (pass > 1) {
      state.currentFile.outputSeconds = 0;
      state.currentFile.fileProgressPct = 0;
      state.currentFile.fileRemainingSeconds = null;
      state.currentFile.finishTimeIso = null;
    }
    liveProgressEta.pause();
    computeDerivedTotals();
    publish();

    const args = buildFfmpegArgs({ inputPath, stagePath, vbKbps, config, pass, passlog, audioTrack });
    const child = spawnEncoder(args, config);
    currentChild = child;

    let stdoutBuffer = '';
    let stderrBuffer = '';

    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk.toString();
      const lastNewline = stdoutBuffer.lastIndexOf('\n');
      if (lastNewline !== -1) {
        const completeLines = stdoutBuffer.slice(0, lastNewline);
        stdoutBuffer = stdoutBuffer.slice(lastNewline + 1);
        parseProgressChunk(completeLines, state.currentFile);
      }
      if (stdoutBuffer.length > APP_CONFIG.media.ffmpegStdoutBufferLimit) {
        stdoutBuffer = stdoutBuffer.slice(-APP_CONFIG.media.ffmpegStdoutBufferRetain);
      }
    });

    child.stderr.on('data', chunk => {
      stderrBuffer += chunk.toString();
      if (stderrBuffer.length > APP_CONFIG.media.ffmpegStderrBufferLimit) {
        stderrBuffer = stderrBuffer.slice(-APP_CONFIG.media.ffmpegStderrBufferLimit);
      }
    });

    child.on('error', reject);
    child.on('close', code => {
      if (currentChild === child) currentChild = null;
      if (stdoutBuffer.trim()) {
        parseProgressChunk(stdoutBuffer, state.currentFile);
      }
      if (code === 0) {
        resolve();
      } else if (stopRequested && !stopAfterCurrentRequested) {
        reject(new Error('stopped'));
      } else {
        reject(new Error(summarizeFfmpegError(stderrBuffer, `ffmpeg exited with code ${code}`)));
      }
    });
  });
}

async function ensureDir(dirPath) {
  await fs.promises.mkdir(dirPath, { recursive: true });
}

async function removeIfExists(filePath) {
  try {
    await fs.promises.unlink(filePath);
  } catch {}
}

async function cleanupPasslog(base) {
  await Promise.all([
    ...['', '.cutree', '.temp', '.cutree.temp'].map(suffix => removeIfExists(`${base}${suffix}`)),
    removeIfExists(`${base}-0.log`),
    removeIfExists(`${base}-0.log.mbtree`),
    removeIfExists(`${base}.log`),
    removeIfExists(`${base}.mbtree`),
  ]);
}

function copyFileWithProgress(sourcePath, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    let copiedBytes = 0;
    let finished = false;
    let lastReportedAt = 0;
    const readStream = fs.createReadStream(sourcePath);
    const writeStream = fs.createWriteStream(destPath);

    function cleanupAndReject(error) {
      if (finished) return;
      finished = true;
      readStream.destroy();
      writeStream.destroy();
      reject(error);
    }

    readStream.on('data', chunk => {
      copiedBytes += chunk.length;
      if (onProgress) {
        const now = Date.now();
        if ((now - lastReportedAt) >= APP_CONFIG.media.promotionProgressIntervalMs) {
          lastReportedAt = now;
          onProgress(copiedBytes);
        }
      }
      if (stopRequested && !stopAfterCurrentRequested) {
        cleanupAndReject(new Error('stopped'));
      }
    });

    readStream.on('error', cleanupAndReject);
    writeStream.on('error', cleanupAndReject);
    writeStream.on('close', () => {
      if (finished) return;
      finished = true;
      if (onProgress) onProgress(copiedBytes, true);
      resolve();
    });

    readStream.pipe(writeStream);
  });
}

async function promoteStageFile(stagePath, finalPath, onProgress = null) {
  try {
    await fs.promises.rename(stagePath, finalPath);
    return;
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error;
  }

  const tempPath = `${finalPath}.part-${process.pid}-${Date.now()}`;
  await ensureDir(path.dirname(finalPath));
  const totalBytes = (await fs.promises.stat(stagePath)).size;
  try {
    if (onProgress) onProgress(0, totalBytes);
    await copyFileWithProgress(stagePath, tempPath, copiedBytes => onProgress && onProgress(copiedBytes, totalBytes));
    await fs.promises.rename(tempPath, finalPath);
    await fs.promises.unlink(stagePath);
    if (onProgress) onProgress(totalBytes, totalBytes);
  } catch (error) {
    await removeIfExists(tempPath);
    throw error;
  }
}

async function pruneEmptySourceDirs(startDir, sourceRoot) {
  let currentDir = path.resolve(startDir);
  const rootDir = path.resolve(sourceRoot);

  while (currentDir.startsWith(`${rootDir}${path.sep}`)) {
    try {
      await fs.promises.rmdir(currentDir);
    } catch (error) {
      if (error && (error.code === 'ENOTEMPTY' || error.code === 'ENOENT')) {
        return;
      }
      throw error;
    }
    currentDir = path.dirname(currentDir);
  }
}

function snapshotForDb() {
  return {
    status: state.status,
    sourceRoot: state.scan.sourceRoot || state.config.sourceRoot,
    outRoot: state.scan.outRoot || state.config.outRoot,
    totalFiles: state.counts.total,
    encoded: state.counts.encoded,
    skipped: state.counts.skipped,
    failed: state.counts.failed,
    sourceBytes: state.totals.sourceBytes,
    outputBytes: state.totals.outputBytes,
    savingsBytes: state.totals.savingsBytes,
    encodeSeconds: state.totals.encodeSeconds,
    videoSeconds: state.totals.videoSeconds,
    startedAt: state.startedAt ? Math.floor(new Date(state.startedAt).getTime() / 1000) : Math.floor(Date.now() / 1000),
    finishedAt: state.finishedAt ? Math.floor(new Date(state.finishedAt).getTime() / 1000) : null,
  };
}

function persistRun() {
  if (!activeRunId) return;
  computeDerivedTotals();
  db.updateJobRun(activeRunId, snapshotForDb());
  state.lifetime = db.getLifetimeStats();
}

async function encodeFile(queueItem, index, total, config) {
  if (stopRequested) throw new Error('stopped');

  const filePath = queueItem.fullPath;
  const effectiveEncoder = normalizeEncoder(queueItem.encoder || config.encoder || DEFAULTS.encoder);
  const effectiveTune = normalizeTune(queueItem.tune || config.tune || DEFAULTS.tune);
  const destinationDir = expandHome(queueItem.saveTo || path.dirname(filePath));
  const audioTrack = normalizeAudioTrack(queueItem.audioTrack, 0);
  const rel = path.relative(config.sourceRoot, filePath);
  const relNoExt = rel.replace(path.extname(rel), '');
  const outDir = path.join(config.outRoot, path.dirname(rel));
  const stagePath = stagingOutputPath(config.outRoot, rel);
  const srcDir = path.dirname(filePath);
  const baseNoExt = path.basename(relNoExt);
  const deleteSource = queueItem.deleteSource === true;
  const finalPath = finalOutputPath({
    sourcePath: filePath,
    destinationDir,
    baseName: baseNoExt,
    deleteSource,
    sourcePaths: state.queue.map(item => item.fullPath),
  });

  await ensureDir(outDir);
  await ensureDir(destinationDir);

  if (fs.existsSync(finalPath)) {
    const finalStat = fs.statSync(finalPath);
    const srcStat = fs.statSync(filePath);
    if (finalStat.mtimeMs > srcStat.mtimeMs) {
      state.counts.skipped += 1;
      markCompletion(filePath, 'skipped');
      persistActiveQueuePlan();
      computeDerivedTotals();
      persistRun();
      pushEvent(`Skipped newer destination: ${finalPath}`, 'warn');
      return;
    }
  }

  const srcSize = statSize(filePath);
  let probe;
  try {
    probe = await probeMedia(filePath);
  } catch (error) {
    state.counts.failed += 1;
    updateQueueItem(filePath, 'failed');
    persistActiveQueuePlan();
    computeDerivedTotals();
    persistRun();
    pushEvent(`Failed ${path.basename(filePath)}: ${error.message}`, 'error');
    return;
  }
  if (!probe.durationSeconds || probe.durationSeconds <= 0) {
    state.counts.skipped += 1;
    markCompletion(filePath, 'skipped');
    persistActiveQueuePlan();
    computeDerivedTotals();
    persistRun();
    pushEvent(`Skipped unreadable duration: ${filePath}`, 'warn');
    return;
  }

  const sizeMb = computeTargetSizeMb(probe.durationSeconds, config);
  const vbKbps = computeVideoKbps(sizeMb, probe.durationSeconds, config);
  const passlog = path.join(os.tmpdir(), `ffpass_${Date.now()}_${Math.random().toString(16).slice(2)}`);
  const fileStarted = Date.now();

  state.currentFile = createCurrentFile(index, total, filePath, stagePath, srcSize, probe.durationSeconds, probe.totalFrames, sizeMb, vbKbps, effectiveEncoder, destinationDir, audioTrack, effectiveTune);
  updateQueueItem(filePath, 'running', { encoder: effectiveEncoder, tune: effectiveTune, saveTo: destinationDir, audioTrack });
  publish();
  pushEvent(`Processing ${index}/${total}: ${path.basename(filePath)}`);

  try {
    const fileConfig = { ...config, encoder: effectiveEncoder, tune: effectiveTune };
    await runFfmpegPass(1, { inputPath: filePath, stagePath, vbKbps, config: fileConfig, passlog, audioTrack });
    if (stopRequested) throw new Error('stopped');
    await runFfmpegPass(2, { inputPath: filePath, stagePath, vbKbps, config: fileConfig, passlog, audioTrack });

    const stageStat = fs.existsSync(stagePath) ? fs.statSync(stagePath) : null;
    if (!stageStat || stageStat.size <= 0) {
      throw new Error(`Staged output missing: ${stagePath}`);
    }

    const newSize = stageStat.size;
    const moveProgress = (copiedBytes, totalBytes) => {
      updateCurrentFileMoveProgress(copiedBytes, totalBytes);
      publish();
    };

    if (path.extname(filePath).toLowerCase() === '.mp4' && finalPath === filePath) {
      await promoteStageFile(stagePath, filePath, moveProgress);
      state.currentFile.stagePath = filePath;
    } else {
      await promoteStageFile(stagePath, finalPath, moveProgress);
      if (deleteSource && finalPath !== filePath) {
        await fs.promises.unlink(filePath);
        await pruneEmptySourceDirs(srcDir, config.sourceRoot);
      }
      state.currentFile.stagePath = finalPath;
    }
    state.currentFile.phase = 'done';
    state.currentFile.fileProgressPct = 100;

    state.totals.sourceBytes += srcSize;
    state.totals.outputBytes += newSize;
    state.totals.encodeSeconds += Math.max(0, Math.round((Date.now() - fileStarted) / 1000));
    state.totals.videoSeconds += probe.durationSeconds;
    state.counts.encoded += 1;
    markCompletion(filePath, 'encoded');
    persistActiveQueuePlan();
    updateCurrentFileProgress();
    updateQueueItem(filePath, 'encoded');
    computeDerivedTotals();
    persistRun();
    pushEvent(`Encoded ${path.basename(filePath)} to ${formatSizeBytes(newSize)}`, 'success');
  } catch (error) {
    if (String(error.message) === 'stopped' || (stopRequested && !stopAfterCurrentRequested)) {
      updateQueueItem(filePath, 'stopped');
      throw error;
    }
    state.counts.failed += 1;
    updateQueueItem(filePath, 'failed');
    persistActiveQueuePlan();
    computeDerivedTotals();
    persistRun();
    pushEvent(`Failed ${path.basename(filePath)}: ${error.message}`, 'error');
  } finally {
    await cleanupPasslog(passlog);
    await removeIfExists(stagePath);
  }
}

async function runJob(rawConfig, session, queueItems) {
  const config = normalizeConfig(rawConfig);
  lastBatchSummary = null;

  resetState(config);
  stopRequested = false;
  stopAfterCurrentRequested = false;
  pauseRequested = false;
  activeUserId = session.user_id;
  state.viewer = { username: session.username, canUseApp: true };
  state.active = true;
  state.stopRequested = false;
  state.stopAfterCurrent = false;
  state.paused = false;
  state.status = 'scanning';
  state.startedAt = new Date().toISOString();
  state.scan.sourceRoot = config.sourceRoot;
  state.scan.outRoot = config.outRoot;
  activeRunId = db.createJobRun(session.user_id, snapshotForDb());
  computeDerivedTotals();
  pushEvent(`Scanning ${config.sourceRoot}...`);

  try {
    const queueSeed = Array.isArray(queueItems) ? queueItems.map(item => ({ ...item })) : [];
    state.scan.found = queueSeed.length;
    state.counts.total = queueSeed.length;
    loadQueueItems(queueSeed, config);
    syncGlobalDeleteSource(session.user_id, config.deleteSource);
    saveQueuePlan(session.user_id, state.config, state.queue);
    computeDerivedTotals();
    persistRun();
    publish();

    if (!queueSeed.length) {
      state.status = 'done';
      state.active = false;
      state.finishedAt = new Date().toISOString();
      saveQueuePlan(session.user_id, config, state.queue);
      persistRun();
      pushEvent('No matching video files found.', 'warn');
      return;
    }

    state.status = 'running';
    persistRun();
    pushEvent(`Found ${queueSeed.length} file(s). Starting encode job.`);

    for (let i = 0; i < state.queue.length; i += 1) {
      if (stopRequested) throw new Error('stopped');
      if (stopAfterCurrentRequested) throw new Error('stopped-after-current');
      activeQueuePath = state.queue[i].fullPath;
      await encodeFile(state.queue[i], i + 1, state.queue.length, config);
      if (stopAfterCurrentRequested) throw new Error('stopped-after-current');
    }

    state.status = 'done';
    state.active = false;
    state.stopRequested = false;
    state.stopAfterCurrent = false;
    state.paused = false;
    state.finishedAt = new Date().toISOString();
    if (state.currentFile) state.currentFile.passLabel = 'Done';
    updateCurrentFileProgress();
    saveQueuePlan(session.user_id, config, state.queue);
    computeDerivedTotals();
    persistRun();
    pushEvent(`Job complete at ${new Date().toLocaleString()}.`, 'success');
    captureLastBatchSummary();
  } catch (error) {
    if (String(error.message) === 'stopped') {
      state.status = 'stopped';
      state.active = false;
      state.stopRequested = false;
      state.stopAfterCurrent = false;
      state.paused = false;
      state.finishedAt = new Date().toISOString();
      saveQueuePlan(session.user_id, config, state.queue);
      computeDerivedTotals();
      persistRun();
      pushEvent('Job stopped by user.', 'warn');
      captureLastBatchSummary();
      return;
    }
    if (String(error.message) === 'stopped-after-current') {
      state.status = 'stopped';
      state.active = false;
      state.stopRequested = false;
      state.stopAfterCurrent = false;
      state.paused = false;
      state.finishedAt = new Date().toISOString();
      saveQueuePlan(session.user_id, config, state.queue);
      computeDerivedTotals();
      persistRun();
      pushEvent('Job stopped after current file completed.', 'warn');
      captureLastBatchSummary();
      return;
    }
    state.status = 'error';
    state.active = false;
    state.stopRequested = false;
    state.stopAfterCurrent = false;
    state.paused = false;
    state.finishedAt = new Date().toISOString();
    saveQueuePlan(session.user_id, config, state.queue);
    computeDerivedTotals();
    persistRun();
    pushEvent(`Job aborted: ${error.message}`, 'error');
    captureLastBatchSummary();
  } finally {
    currentChild = null;
    activeQueuePath = null;
    pauseRequested = false;
    activeRunId = null;
    state.lifetime = db.getLifetimeStats();
    publish();
    activeUserId = null;
  }
}

async function handleRegister(req, res) {
  const { username, password } = await readBody(req);
  const cleanUsername = String(username || '').trim();
  if (!cleanUsername || !password) {
    send(res, 400, { error: 'Username and password required.' });
    return;
  }
  try {
    const user = await db.createUser(cleanUsername, password);
    const token = db.createSession(user.id);
    send(res, 200, {
      token,
      username: user.username,
      canUseApp: user.username === REMOTE_USERNAME,
      allowedUsername: REMOTE_USERNAME,
    });
  } catch (error) {
    send(res, 409, { error: error.message });
  }
}

async function handleLogin(req, res) {
  const { username, password } = await readBody(req);
  if (!username || !password) {
    send(res, 400, { error: 'Username and password required.' });
    return;
  }
  const user = await db.verifyUser(String(username).trim(), password);
  if (!user) {
    send(res, 401, { error: 'Invalid username or password.' });
    return;
  }
  const token = db.createSession(user.id);
  send(res, 200, {
    token,
    username: user.username,
    canUseApp: user.username === REMOTE_USERNAME,
    allowedUsername: REMOTE_USERNAME,
  });
}

async function handleMe(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  send(res, 200, {
    username: session.username,
    canUseApp: session.username === REMOTE_USERNAME,
    allowedUsername: REMOTE_USERNAME,
    config: getPersistedConfig(session.user_id),
    queueInfo: { total: getPersistedQueuePlan(session.user_id).length },
  });
}

function handleLogout(req, res) {
  const token = tokenFromReq(req);
  if (token) db.deleteSession(token);
  send(res, 200, { ok: true });
}

async function handleState(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  const config = (state.active && activeUserId === session.user_id) || scanInProgress
    ? state.config
    : getPersistedConfig(session.user_id);
  if (!state.active && !scanInProgress) hydrateIdleStateForUser(session.user_id, config);
  send(res, 200, {
    ...clonePublicState(config),
    viewer: {
      username: session.username,
      canUseApp: true,
    },
  });
}

async function handleScan(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (state.active || runnerPromise || scanInProgress) {
    send(res, 409, { error: scanInProgress ? 'The queue is already loading.' : 'Cannot rescan while a job is running.' });
    return;
  }
  const body = await readBody(req);
  const config = normalizeConfig(body);
  try {
    await fs.promises.access(config.sourceRoot);
  } catch {
    send(res, 400, { error: 'Source root does not exist.' });
    return;
  }
  if (state.active || runnerPromise || scanInProgress) {
    send(res, 409, { error: scanInProgress ? 'The queue is already loading.' : 'Cannot rescan while a job is running.' });
    return;
  }

  scanInProgress = true;
  state.scan = {
    ...state.scan,
    sourceRoot: config.sourceRoot,
    outRoot: config.outRoot,
    inProgress: true,
    phase: 'discovering',
    discovered: 0,
    processed: 0,
    total: 0,
  };
  state.config = { ...config };
  state.message = `Discovering files in ${config.sourceRoot}...`;
  publish();

  try {
    let lastScanUpdate = 0;
    const publishScanProgress = () => {
      const now = Date.now();
      if (now - lastScanUpdate < 160) return;
      lastScanUpdate = now;
      publish();
    };
    let discovered = 0;
    const files = (await walkFiles(config.sourceRoot, () => {
      discovered += 1;
      state.scan.discovered = discovered;
      if (discovered === 1 || discovered % 25 === 0) publishScanProgress();
    })).sort((a, b) => a.localeCompare(b));
    const persistedQueue = getPersistedQueuePlan(session.user_id, config).filter(item => item.fullPath.startsWith(`${config.sourceRoot}${path.sep}`) || item.fullPath === config.sourceRoot);
    const mergedQueue = mergePersistedQueuePlan(files, persistedQueue, config);
    state.scan.phase = 'inspecting';
    state.scan.total = mergedQueue.length;
    state.scan.processed = 0;
    publish();

    const publishEvery = Math.max(1, Math.ceil(mergedQueue.length / 100));
    await enrichQueueAudioTracks(mergedQueue, APP_CONFIG.queue.audioProbeConcurrency, () => {
      state.scan.processed += 1;
      if (state.scan.processed % publishEvery === 0) publishScanProgress();
    });
    resetState(config);
    state.scan.sourceRoot = config.sourceRoot;
    state.scan.outRoot = config.outRoot;
    state.scan.found = mergedQueue.length;
    state.counts.total = mergedQueue.length;
    loadQueueItems(mergedQueue, config);
    syncGlobalDeleteSource(session.user_id, config.deleteSource);
    computeDerivedTotals();
    db.saveUserSettings(session.user_id, MACHINE_NAME, state.config);
    saveQueuePlan(session.user_id, state.config, state.queue);
    pushEvent(mergedQueue.length ? `Loaded ${mergedQueue.length} file(s) for editing.` : 'No matching video files found.');
    send(res, 200, { ok: true, queue: state.queue, state: clonePublicState(state.config) });
  } catch (error) {
    state.scan.inProgress = false;
    state.scan.phase = null;
    state.message = `Unable to load queue: ${error.message}`;
    publish();
    send(res, 500, { error: state.message });
  } finally {
    scanInProgress = false;
  }
}

async function handleQueue(req, res, url = null) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (!state.active && !scanInProgress) hydrateIdleStateForUser(session.user_id);
  if (req.method === 'GET') {
    const publicQueue = getPublicQueue();
    const offset = Math.max(0, floorInt(url?.searchParams.get('offset'), 0));
    const hasLimit = Boolean(url?.searchParams.has('limit'));
    const rawLimit = hasLimit
      ? floorInt(url.searchParams.get('limit'), QUEUE_PREVIEW_LIMIT)
      : publicQueue.length;
    const limit = hasLimit ? Math.max(1, Math.min(APP_CONFIG.queue.apiPageLimit, rawLimit)) : publicQueue.length;
    const queue = publicQueue.slice(offset, offset + limit);
    send(res, 200, {
      queue,
      queueInfo: {
        total: publicQueue.length,
        visible: queue.length,
        offset,
        limit,
        hidden: Math.max(0, publicQueue.length - offset - queue.length),
      },
      state: clonePublicState(getPersistedConfig(session.user_id)),
    });
    return;
  }
  if (state.active || runnerPromise || scanInProgress) {
    send(res, 409, { error: 'Cannot edit the queue while a job is running or the queue is loading.' });
    return;
  }
  const body = await readBody(req);
  if (state.active || runnerPromise || scanInProgress) {
    send(res, 409, { error: 'The queue became active or started loading while this edit was pending.' });
    return;
  }
  const requestedOrder = Array.isArray(body.order) ? body.order.map(String) : [];
  if (requestedOrder.length) {
    if (requestedOrder.length !== state.queue.length) {
      send(res, 400, { error: 'Queue reorder size mismatch.' });
      return;
    }
    const currentPaths = state.queue.map(item => item.fullPath);
    const currentSet = new Set(currentPaths);
    if (new Set(requestedOrder).size !== requestedOrder.length || requestedOrder.some(filePath => !currentSet.has(filePath))) {
      send(res, 400, { error: 'Queue reorder entries do not match the current queue.' });
      return;
    }
    const byPath = new Map(state.queue.map(item => [item.fullPath, item]));
    state.queue = requestedOrder.map((filePath, index) => createQueueItem(filePath, index + 1, state.config, byPath.get(filePath)));
    state.queueInfo = { total: state.queue.length, visible: Math.min(state.queue.length, QUEUE_PREVIEW_LIMIT), hidden: Math.max(0, state.queue.length - QUEUE_PREVIEW_LIMIT) };
    saveQueuePlan(session.user_id, state.config, state.queue);
    publish();
    send(res, 200, { ok: true, queue: state.queue, state: clonePublicState(getPersistedConfig(session.user_id)) });
    return;
  }

  const filePaths = Array.isArray(body.filePaths) ? body.filePaths.map(String) : [];
  if (!filePaths.length) {
    send(res, 400, { error: 'No files were selected.' });
    return;
  }
  const removeSelected = Boolean(body.remove);
  if (removeSelected) {
    const wanted = new Set(filePaths);
    const nextQueue = state.queue.filter(item => !wanted.has(item.fullPath));
    const removed = state.queue.length - nextQueue.length;
    if (!removed) {
      send(res, 404, { error: 'Selected files were not found in the current queue.' });
      return;
    }
    state.queue = nextQueue.map((item, index) => createQueueItem(item.fullPath, index + 1, state.config, item));
    state.queueInfo = { total: state.queue.length, visible: Math.min(state.queue.length, QUEUE_PREVIEW_LIMIT), hidden: Math.max(0, state.queue.length - QUEUE_PREVIEW_LIMIT) };
    state.scan.found = state.queue.length;
    state.counts.total = state.queue.length;
    computeDerivedTotals();
    syncGlobalDeleteSource(session.user_id, state.config.deleteSource);
    saveQueuePlan(session.user_id, state.config, state.queue);
    publish();
    send(res, 200, { ok: true, queue: state.queue, state: clonePublicState(getPersistedConfig(session.user_id)) });
    return;
  }
  const hasEncoder = Object.prototype.hasOwnProperty.call(body, 'encoder');
  const hasTune = Object.prototype.hasOwnProperty.call(body, 'tune');
  const hasSaveTo = Object.prototype.hasOwnProperty.call(body, 'saveTo');
  const hasAudioTrack = Object.prototype.hasOwnProperty.call(body, 'audioTrack');
  if (!hasEncoder && !hasTune && !hasSaveTo && !hasAudioTrack) {
    send(res, 400, { error: 'Nothing to apply.' });
    return;
  }
  const wanted = new Set(filePaths);
  let updated = 0;
  for (const item of state.queue) {
    if (!wanted.has(item.fullPath)) continue;
    if (hasEncoder) {
      const rawEncoder = String(body.encoder || '').trim();
      item.encoder = normalizeEncoder(rawEncoder || state.config.encoder || DEFAULTS.encoder);
    }
    if (hasTune && item.encoder === 'x264') item.tune = normalizeTune(body.tune);
    if (hasSaveTo) {
      const rawSaveTo = String(body.saveTo || '').trim();
      item.saveTo = rawSaveTo ? expandHome(rawSaveTo) : path.dirname(item.fullPath);
    }
    if (hasAudioTrack) {
      const rawAudioTrack = String(body.audioTrack || '').trim();
      if (/^\d+$/.test(rawAudioTrack)) {
        const requestedAudioTrack = normalizeAudioTrack(rawAudioTrack, 0);
        item.audioTrack = normalizeAudioTracks(item.audioTracks)
          .some(track => track.index === requestedAudioTrack)
          ? requestedAudioTrack
          : 0;
      } else {
        item.audioTrack = resolveAudioTrackByLanguage(item, rawAudioTrack);
      }
    }
    updated += 1;
  }
  if (!updated) {
    send(res, 404, { error: 'Selected files were not found in the current queue.' });
    return;
  }
  saveQueuePlan(session.user_id, state.config, state.queue);
  publish();
  send(res, 200, { ok: true, queue: state.queue, state: clonePublicState(getPersistedConfig(session.user_id)) });
}

async function discoverActiveQueuePaths(rawPath) {
  const files = await discoverAppendableFiles({
    requestedPath: expandHome(rawPath),
    sourceRoot: state.config.sourceRoot,
    stagingRoot: state.config.outRoot,
    existingPaths: state.queue.map(item => item.fullPath),
    videoExtensions: VIDEO_EXTS,
  });
  return files.filter(filePath => !isPreservedSourceOutput(filePath));
}

async function handleQueueDeleteSource(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (state.active && activeUserId !== session.user_id) {
    send(res, 409, { error: 'Only the active batch owner can change source deletion.' });
    return;
  }

  if (scanInProgress) {
    send(res, 409, { error: 'Wait for the queue to finish loading before changing source deletion.' });
    return;
  }
  const requestedRunId = activeRunId;
  const body = await readBody(req);
  if (scanInProgress || activeRunId !== requestedRunId || (state.active && activeUserId !== session.user_id)) {
    send(res, 409, { error: 'The active batch or file changed while this request was pending.' });
    return;
  }
  const deleteSource = body.deleteSource === true;
  const applyAll = body.all === true;
  const filePaths = Array.isArray(body.filePaths) ? [...new Set(body.filePaths.map(String))] : [];
  if (!applyAll && !filePaths.length) {
    send(res, 400, { error: 'No files were selected.' });
    return;
  }
  if (state.active && (applyAll || filePaths.includes(activeQueuePath))) {
    send(res, 409, { error: 'Source deletion cannot be changed for the file currently encoding.' });
    return;
  }

  const wanted = new Set(filePaths);
  const editableQueue = state.active
    ? getPublicQueue().filter(item => item.fullPath !== activeQueuePath)
    : state.queue;
  if (!applyAll) {
    const matched = editableQueue.filter(item => wanted.has(item.fullPath));
    if (matched.length !== wanted.size) {
      send(res, 404, { error: 'One or more files were not found in the current queue.' });
      return;
    }
  }
  for (const item of editableQueue) {
    if (!applyAll && !wanted.has(item.fullPath)) continue;
    item.deleteSource = deleteSource;
  }
  syncGlobalDeleteSource(session.user_id, deleteSource);
  saveQueuePlan(session.user_id, state.config, state.queue);
  publish();
  send(res, 200, {
    ok: true,
    queue: state.active ? null : state.queue,
    state: clonePublicState(state.config),
  });
}

async function handleQueueInspect(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (!state.active || !runnerPromise || activeUserId !== session.user_id) {
    send(res, 409, { error: 'Files can only be appended to your active batch.' });
    return;
  }

  const inspectionRunId = activeRunId;
  const body = await readBody(req);
  if (!state.active || !runnerPromise || activeUserId !== session.user_id || activeRunId !== inspectionRunId) {
    send(res, 409, { error: 'The active batch changed before inspection began.' });
    return;
  }
  const rawPath = String(body.path || '').trim();
  if (!rawPath) {
    send(res, 400, { error: 'A file or folder path is required.' });
    return;
  }

  let uniquePaths;
  try {
    uniquePaths = await discoverActiveQueuePaths(rawPath);
  } catch (error) {
    const status = error instanceof QueueAppendError ? error.status : 500;
    send(res, status, { error: error.message || 'Unable to inspect the requested path.' });
    return;
  }

  if (!state.active || !runnerPromise || activeUserId !== session.user_id || activeRunId !== inspectionRunId) {
    send(res, 409, { error: 'The active batch ended before the files could be added.' });
    return;
  }

  const items = uniquePaths.map((filePath, index) => createQueueItem(
    filePath,
    index + 1,
    state.config,
    { saveTo: path.dirname(filePath) },
  ));
  await enrichQueueAudioTracks(items);
  if (!state.active || !runnerPromise || activeUserId !== session.user_id || activeRunId !== inspectionRunId) {
    send(res, 409, { error: 'The active batch ended while the files were being inspected.' });
    return;
  }
  if (!items.length) {
    send(res, 200, { ok: true, inspectionId: null, found: 0, items: [] });
    return;
  }
  const inspectionId = queueInspections.create(session.user_id, {
    sourceRoot: state.config.sourceRoot,
    runId: inspectionRunId,
    items,
  });
  send(res, 200, { ok: true, inspectionId, found: items.length, items });
}

async function handleQueueAppend(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (!state.active || !runnerPromise || activeUserId !== session.user_id) {
    send(res, 409, { error: 'Files can only be appended to your active batch.' });
    return;
  }

  const body = await readBody(req);
  if (!state.active || !runnerPromise || activeUserId !== session.user_id) {
    send(res, 409, { error: 'The active batch ended before the files could be added.' });
    return;
  }
  const inspection = queueInspections.get(body.inspectionId, session.user_id, activeRunId);
  if (!inspection || inspection.sourceRoot !== state.config.sourceRoot) {
    send(res, 409, { error: 'The inspection expired or is no longer valid. Inspect the path again.' });
    return;
  }

  const currentPaths = new Set(state.queue.map(item => path.resolve(item.fullPath)));
  const inspectedItems = inspection.items.filter(item => fs.existsSync(item.fullPath));
  const requestedItems = Array.isArray(body.items) ? body.items : [];
  const inspectedByPath = new Map(inspectedItems.map(item => [item.fullPath, item]));
  const requestedPaths = requestedItems.map(item => String(item?.fullPath || ''));
  if (!requestedItems.length
    || new Set(requestedPaths).size !== requestedPaths.length
    || requestedPaths.some(filePath => !inspectedByPath.has(filePath))) {
    send(res, 400, { error: 'The configured files do not match the inspection.' });
    return;
  }

  const pendingRequestedItems = requestedItems
    .filter(item => !currentPaths.has(path.resolve(item.fullPath)));
  if (!pendingRequestedItems.length) {
    queueInspections.consume(body.inspectionId, session.user_id, activeRunId);
    send(res, 200, { ok: true, added: 0, state: clonePublicState(state.config) });
    return;
  }

  const newItems = pendingRequestedItems.map((requestedItem, index) => {
    const inspectedItem = inspectedByPath.get(requestedItem.fullPath);
    const rawEncoder = String(requestedItem.encoder || '').trim();
    const rawSaveTo = String(requestedItem.saveTo || '').trim();
    const rawAudioTrack = String(requestedItem.audioTrack || '').trim();
    const requestedAudioTrack = /^\d+$/.test(rawAudioTrack) ? normalizeAudioTrack(rawAudioTrack, 0) : null;
    return createQueueItem(
      requestedItem.fullPath,
      state.queue.length + index + 1,
      state.config,
      {
        encoder: normalizeEncoder(rawEncoder || state.config.encoder),
        tune: normalizeTune(requestedItem.tune || inspectedItem.tune || state.config.tune),
        saveTo: rawSaveTo || path.dirname(inspectedItem.fullPath),
        audioTrack: requestedAudioTrack == null
          ? resolveAudioTrackByLanguage(inspectedItem, rawAudioTrack)
          : (inspectedItem.audioTracks.some(track => track.index === requestedAudioTrack) ? requestedAudioTrack : 0),
        audioTracks: inspectedItem.audioTracks,
        deleteSource: requestedItem.deleteSource === true,
      },
    );
  });

  queueInspections.consume(body.inspectionId, session.user_id, activeRunId);
  state.queue.push(...newItems);
  syncGlobalDeleteSource(session.user_id, state.config.deleteSource);
  state.counts.total = state.queue.length;
  state.scan.found = state.queue.length;
  state.queueInfo = {
    total: state.queue.length,
    visible: Math.min(state.queue.length, QUEUE_PREVIEW_LIMIT),
    hidden: Math.max(0, state.queue.length - QUEUE_PREVIEW_LIMIT),
  };
  if (state.currentFile) state.currentFile.total = state.queue.length;
  computeDerivedTotals();
  saveQueuePlan(session.user_id, state.config, state.queue);
  persistRun();
  pushEvent(`Added ${newItems.length} file(s) to the active queue.`);

  send(res, 200, { ok: true, added: newItems.length, state: clonePublicState(state.config) });
}

async function handleActiveQueueOrder(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (!state.active || !runnerPromise || activeUserId !== session.user_id || !activeQueuePath) {
    send(res, 409, { error: 'The active queue is not currently reorderable.' });
    return;
  }

  const requestedRunId = activeRunId;
  const body = await readBody(req);
  if (!state.active || activeRunId !== requestedRunId) {
    send(res, 409, { error: 'The active batch or file changed while this request was pending.' });
    return;
  }
  const requestedOrder = Array.isArray(body.order) ? body.order.map(String) : [];
  try {
    state.queue = reorderActiveQueue({
      queue: state.queue,
      publicPaths: getPublicQueue().map(item => item.fullPath),
      activePath: activeQueuePath,
      requestedOrder,
    });
  } catch (error) {
    const status = error instanceof ActiveQueueOrderError ? error.status : 500;
    send(res, status, { error: error.message || 'Unable to reorder the active queue.' });
    return;
  }
  saveQueuePlan(session.user_id, state.config, state.queue);
  persistRun();
  pushEvent('Reordered pending files in the active queue.');
  send(res, 200, { ok: true, state: clonePublicState(state.config) });
}

async function handleStart(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (state.active || runnerPromise || scanInProgress) {
    send(res, 409, { error: scanInProgress ? 'Wait for the queue to finish loading.' : 'A job is already running.' });
    return;
  }
  const body = await readBody(req);
  const config = normalizeConfig(body);
  try {
    await fs.promises.access(config.sourceRoot);
  } catch {
    send(res, 400, { error: 'Source root does not exist.' });
    return;
  }
  if (state.active || runnerPromise || scanInProgress) {
    send(res, 409, { error: 'A job or queue scan started while this request was pending.' });
    return;
  }
  db.saveUserSettings(session.user_id, MACHINE_NAME, config);
  const persistedPlan = db.getUserQueuePlan(session.user_id, MACHINE_NAME);
  const persistedQueue = persistedPlan ? getPersistedQueuePlan(session.user_id, config) : [];
  const queuedItems = chooseStartQueue({
    requestedSourceRoot: config.sourceRoot,
    persistedSourceRoot: persistedPlan?.sourceRoot,
    persistedQueue,
    currentSourceRoot: state.scan.sourceRoot,
    currentQueue: state.queue,
  });
  if (!queuedItems.length) {
    send(res, 400, { error: 'The queue is empty. Load files before starting an encode job.' });
    return;
  }
  runnerPromise = runJob(config, session, queuedItems).finally(() => {
    runnerPromise = null;
  });
  send(res, 200, { ok: true, state: clonePublicState(config) });
}

async function handleStop(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (!state.active) {
    send(res, 400, { error: 'No job is running.' });
    return;
  }
  stopRequested = true;
  stopAfterCurrentRequested = false;
  pauseRequested = false;
  state.stopRequested = true;
  state.stopAfterCurrent = false;
  state.paused = false;
  state.message = 'Stopping current job...';
  publish();
  stopActiveChild('SIGCONT');
  forceStopActiveChild();
  send(res, 200, { ok: true, state: clonePublicState(state.config) });
}

async function handlePauseToggle(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (!state.active) {
    send(res, 400, { error: 'No job is running.' });
    return;
  }
  if (stopRequested) {
    send(res, 409, { error: 'Stop already requested.' });
    return;
  }
  if (!currentChild || !currentChild.pid) {
    send(res, 409, { error: 'No active ffmpeg process is available.' });
    return;
  }
  const requestedRunId = activeRunId, requestedChild = currentChild;
  const body = await readBody(req);
  if (!state.active || stopRequested || activeRunId !== requestedRunId || currentChild !== requestedChild) {
    send(res, 409, { error: 'The active batch or file changed while this request was pending.' });
    return;
  }
  const enabled = body && Object.prototype.hasOwnProperty.call(body, 'enabled')
    ? Boolean(body.enabled)
    : !pauseRequested;
  const ok = stopActiveChild(enabled ? 'SIGSTOP' : 'SIGCONT');
  if (!ok) {
    send(res, 409, { error: `Unable to ${enabled ? 'pause' : 'resume'} the current job.` });
    return;
  }
  pauseRequested = enabled;
  state.paused = enabled;
  state.status = enabled ? 'paused' : 'running';
  state.message = enabled ? 'Batch paused.' : 'Batch resumed.';
  publish();
  send(res, 200, { ok: true, enabled, state: clonePublicState(state.config) });
}

async function handleStopAfterCurrent(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (!state.active) {
    send(res, 400, { error: 'No job is running.' });
    return;
  }
  if (stopRequested) {
    send(res, 409, { error: 'Immediate stop already requested.' });
    return;
  }
  const requestedRunId = activeRunId;
  const body = await readBody(req);
  if (!state.active || stopRequested || activeRunId !== requestedRunId) {
    send(res, 409, { error: 'The active batch or file changed while this request was pending.' });
    return;
  }
  const enabled = body && Object.prototype.hasOwnProperty.call(body, 'enabled')
    ? Boolean(body.enabled)
    : true;
  stopAfterCurrentRequested = enabled;
  state.stopAfterCurrent = enabled;
  state.message = enabled ? 'Will stop after current file completes.' : 'Continuing batch after current file.';
  publish();
  send(res, 200, { ok: true, enabled, state: clonePublicState(state.config) });
}

async function handlePathSuggest(req, res, url) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  const suggestions = await listPathSuggestions(url.searchParams.get('q') || '');
  send(res, 200, { suggestions });
}

async function handleVacuum(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  if (!authorizeApp(session, res)) return;
  if (state.active || runnerPromise) {
    send(res, 409, { error: 'Cannot vacuum while a job is running.' });
    return;
  }
  db.vacuumDatabase();
  state.lifetime = db.getLifetimeStats();
  publish();
  send(res, 200, { ok: true, lifetime: state.lifetime });
}

function sanitizeAdminVersion(value) {
  const version = String(value || '').trim();
  if (!version) throw new Error('Version is required.');
  if (version.length > 40) throw new Error('Version must be 40 characters or fewer.');
  if (/[\p{C}\r\n]/u.test(version)) throw new Error('Version contains invalid characters.');
  return version;
}

function sanitizeAdminUsername(value) {
  const username = String(value || '').trim();
  if (!username) throw new Error('Username is required.');
  return username;
}

async function handleAdminState(req, res) {
  if (!authorizeLocalAdmin(req, res)) return;
  const runtime = runtimeStats();
  send(res, 200, {
    app: {
      name: state.app?.name || APP_CONFIG.identity.name,
      version: db.getAppVersion('N/A'),
      remoteUsername: REMOTE_USERNAME,
      machineName: MACHINE_NAME,
      cpuCount: os.cpus().length,
      memory: runtime.memory,
      cpu: runtime.cpu,
    },
    users: db.listUsers(),
  });
}

async function handleAdminCreateUser(req, res) {
  if (!authorizeLocalAdmin(req, res)) return;
  const body = await readBody(req);
  const username = sanitizeAdminUsername(body.username);
  const password = String(body.password || '');
  if (!password) {
    send(res, 400, { error: 'Password is required.' });
    return;
  }
  try {
    await db.createUser(username, password);
    send(res, 200, { ok: true, users: db.listUsers() });
  } catch (error) {
    send(res, 409, { error: error.message });
  }
}

async function handleAdminSetPassword(req, res) {
  if (!authorizeLocalAdmin(req, res)) return;
  const body = await readBody(req);
  const username = sanitizeAdminUsername(body.username);
  if (username === REMOTE_USERNAME) {
    send(res, 403, { error: `${REMOTE_USERNAME} cannot be modified from admin.` });
    return;
  }
  const password = String(body.password || '');
  if (!password) {
    send(res, 400, { error: 'Password is required.' });
    return;
  }
  try {
    await db.updateUserPassword(username, password);
    send(res, 200, { ok: true, users: db.listUsers() });
  } catch (error) {
    send(res, 404, { error: error.message });
  }
}

async function handleAdminDeleteUser(req, res) {
  if (!authorizeLocalAdmin(req, res)) return;
  const body = await readBody(req);
  const username = sanitizeAdminUsername(body.username);
  if (username === REMOTE_USERNAME) {
    send(res, 403, { error: `${REMOTE_USERNAME} cannot be deleted.` });
    return;
  }
  try {
    const changes = db.deleteUserByUsername(username);
    if (!changes) {
      send(res, 404, { error: 'User not found.' });
      return;
    }
    send(res, 200, { ok: true, users: db.listUsers() });
  } catch (error) {
    send(res, error.status || 500, { error: error.status ? error.message : 'Unable to delete the account.' });
  }
}

function saveManualAppVersion(version) {
  const previousVersion = db.getAppVersion('');
  db.setAppVersion(version);
  try {
    writeVersionFileAtomic(version);
  } catch (error) {
    if (previousVersion) db.setAppVersion(previousVersion);
    else db.clearAppVersion();
    throw error;
  }
  state.app.version = version;
  publish();
}

async function handleAdminVersion(req, res) {
  if (!authorizeLocalAdmin(req, res)) return;
  const body = await readBody(req);
  try {
    const version = sanitizeAdminVersion(body.version);
    saveManualAppVersion(version);
    send(res, 200, { ok: true, version });
  } catch (error) {
    send(res, 400, { error: error.message });
  }
}

async function handleAdminSettings(req, res) {
  if (!authorizeLocalAdmin(req, res)) return;
  const body = await readBody(req);
  if (body.key !== 'app_version') {
    send(res, 400, { error: 'Unsupported admin setting.' });
    return;
  }
  try {
    const version = sanitizeAdminVersion(body.value);
    saveManualAppVersion(version);
    send(res, 200, { ok: true, key: 'app_version', value: version, version });
  } catch (error) {
    send(res, 400, { error: error.message });
  }
}

async function handleEvents(req, res) {
  const session = await authenticate(req, res);
  if (!session) return;
  const authorized = session.username === REMOTE_USERNAME;
  if (!authorized) {
    send(res, 403, {
      error: `Access denied. Only ${REMOTE_USERNAME} can use this app right now.`,
      allowedUsername: REMOTE_USERNAME,
    });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  const config = (state.active && activeUserId === session.user_id) || scanInProgress
    ? state.config
    : getPersistedConfig(session.user_id);
  if (!state.active && !scanInProgress) hydrateIdleStateForUser(session.user_id, config);
  res.write(`data: ${JSON.stringify({
    ...clonePublicState(config),
    viewer: { username: session.username, canUseApp: true },
  })}\n\n`);
  const client = { res, userId: session.user_id, authorized: true };
  SSE_CLIENTS.add(client);
  req.on('close', () => {
    SSE_CLIENTS.delete(client);
  });
}

const dispatchRequest = createHttpRouter({
  send,
  serveFile,
  handlers: {
    activeQueueOrder: handleActiveQueueOrder,
    adminCreateUser: handleAdminCreateUser,
    adminDeleteUser: handleAdminDeleteUser,
    adminSetPassword: handleAdminSetPassword,
    adminSettings: handleAdminSettings,
    adminState: handleAdminState,
    adminVersion: handleAdminVersion,
    events: handleEvents,
    login: handleLogin,
    logout: handleLogout,
    me: handleMe,
    pathSuggest: handlePathSuggest,
    pauseToggle: handlePauseToggle,
    queue: handleQueue,
    queueAppend: handleQueueAppend,
    queueDeleteSource: handleQueueDeleteSource,
    queueInspect: handleQueueInspect,
    register: handleRegister,
    scan: handleScan,
    start: handleStart,
    state: handleState,
    stop: handleStop,
    stopAfterCurrent: handleStopAfterCurrent,
    vacuum: handleVacuum,
  },
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    await dispatchRequest(req, res, url);
  } catch (error) {
    console.error(error);
    send(res, 500, { error: error.message || 'Server error' });
  }
});

process.on('SIGINT', () => shutdownServer(130));
process.on('SIGTERM', () => shutdownServer(143));
process.on('exit', () => {
  forceStopActiveChild();
});

db.purgeExpiredSessions();

server.listen(PORT, () => {
  console.log(`FFmpeg webapp listening on http://localhost:${PORT}`);
});
