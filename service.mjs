// Magpie Bun plugin host entrypoint — export ONLY the plugin factory function.
import http from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRelay } from './lib/relay.mjs'
import { createMediaConverter } from './lib/media.mjs'
import { buildSnapshot, writeDataScriptAtomic } from './lib/status-snapshot.mjs'
import { DEFAULT_QUALITY_BASE, DEFAULT_QUALITY_REFRESH_MS, DEFAULT_QUALITY_TOKEN_FILE, fetchPirtenQuality, loadQualityToken } from './lib/quality.mjs'

const SERVICE_NAME = 'magpie-pirten-continuation'
const HERE = dirname(fileURLToPath(import.meta.url))
const DATA_JS_PATH = join(HERE, 'page', 'data.js')
const DEFAULT_UPSTREAM = 'https://free.pirten.com/v1'
const DEFAULT_GEMINI_BASE = 'https://api.pirten.com/v1beta'
const DEFAULT_PORT = 18886
const DEFAULT_ROTATE_EVERY = 0
const DEFAULT_WARN_TURNS = 80
const DEFAULT_VISION_MODE = 'cache'

function normalizeServiceOptions(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const num = (val, fallback, min, max) => {
    const n = val === undefined ? fallback : Number(val)
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback
  }
  const visionMode = ['off', 'cache', 'ocr', 'magpie', 'auto'].includes(source.visionMode) ? source.visionMode : DEFAULT_VISION_MODE
  const upstreamBase = typeof source.upstreamBase === 'string' && source.upstreamBase.trim() ? source.upstreamBase.trim() : DEFAULT_UPSTREAM
  const geminiBase = typeof source.geminiBase === 'string' && source.geminiBase.trim() ? source.geminiBase.trim() : DEFAULT_GEMINI_BASE
  let upstreamLabel = `${DEFAULT_UPSTREAM}/responses`
  try {
    const u = new URL(upstreamBase)
    upstreamLabel = `${u.origin}${u.pathname.replace(/\/+$/, '') || '/v1'}/responses`
  } catch { /* relay will validate */ }
  return {
    enabled: source.enabled !== false,
    triggerTurns: num(source.triggerTurns, 90, 2, 99),
    maxRetainedTurns: num(source.maxRetainedTurns, 14, 1, 98),
    rotateEvery: num(source.rotateEvery, DEFAULT_ROTATE_EVERY, 0, 99),
    warnTurns: num(source.warnTurns, DEFAULT_WARN_TURNS, 1, 99),
    foldEnabled: source.foldEnabled === true,
    port: num(source.port, DEFAULT_PORT, 1, 65535),
    visionMode,
    upstreamBase,
    geminiBase,
    upstreamLabel,
    stripContinuationFields: source.stripContinuationFields === true,
    rotatePromptCacheKey: source.rotatePromptCacheKey === true,
    qualityApiBase: typeof source.qualityApiBase === 'string' && source.qualityApiBase.trim()
      ? source.qualityApiBase.trim()
      : DEFAULT_QUALITY_BASE,
    qualityTokenFile: typeof source.qualityTokenFile === 'string' && source.qualityTokenFile.trim()
      ? source.qualityTokenFile.trim()
      : DEFAULT_QUALITY_TOKEN_FILE,
    qualityRefreshMs: num(source.qualityRefreshMs, DEFAULT_QUALITY_REFRESH_MS, 10000, 600000),
    stateFile: typeof source.stateFile === 'string' && source.stateFile.trim()
      ? source.stateFile.trim()
      : join(homedir(), '.config', 'magpie', 'pirten-continuation', 'sessions.json'),
    mediaCacheDir: typeof source.mediaCacheDir === 'string' && source.mediaCacheDir.trim()
      ? source.mediaCacheDir.trim()
      : join(homedir(), '.config', 'magpie', 'pirten-continuation', 'media'),
  }
}

function probeHealth(port) {
  return new Promise(resolveProbe => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 500 }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { if (body.length < 4096) body += chunk })
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body)
          if (res.statusCode === 200 && parsed && parsed.service === SERVICE_NAME && parsed.ready === true) {
            resolveProbe(parsed)
            return
          }
        } catch { /* not our service */ }
        resolveProbe(null)
      })
    })
    req.on('timeout', () => { req.destroy(); resolveProbe(null) })
    req.on('error', () => resolveProbe(null))
  })
}

let activeController = null

async function startMonitorService(rawOptions = {}) {
  if (activeController) return activeController
  const config = normalizeServiceOptions(rawOptions)
  let recentEvents = []
  let relay = null
  let relayReused = false
  let timer = null
  let qualityTimer = null
  const emptyQualityFields = { rows: [], recent: [], retractable: [], summary: null, accessNotice: null, quota: null, personal4q: null, reasonCounts: [] }
  let qualityInFlight = false
  let qualityState = { status: 'unconfigured', message: '未配置只读判卷令牌', fetchedAt: '', ...emptyQualityFields }
  let lastRemoteStatus = null
  let writePending = false

  const flushSnapshot = (statusOverride = null) => {
    if (writePending) return
    writePending = true
    try {
      const snapshot = buildSnapshot({
        relayStatus: statusOverride ?? relay?.status ?? lastRemoteStatus,
        recentEvents,
        config,
        stateFile: config.stateFile,
        mediaCacheDir: config.mediaCacheDir,
        relayReused,
        quality: qualityState,
      })
      writeDataScriptAtomic(DATA_JS_PATH, snapshot)
    } catch {
      // Snapshot failure must never break request proxying.
    } finally {
      writePending = false
    }
  }

  const refreshQuality = async () => {
    if (qualityInFlight) return
    qualityInFlight = true
    try {
      const loaded = loadQualityToken({ tokenFile: config.qualityTokenFile })
      if (!loaded) {
        qualityState = { status: 'unconfigured', message: '未配置只读判卷令牌', fetchedAt: '', ...emptyQualityFields }
      } else if (loaded.expiresAt && loaded.expiresAt <= Date.now()) {
        qualityState = { status: 'expired', message: '判卷登录令牌已过期，请在浏览器重新登录并更新 quality-token', fetchedAt: '', ...emptyQualityFields }
      } else {
        const result = await fetchPirtenQuality({
          token: loaded.token,
          userAgent: loaded.userAgent,
          baseUrl: config.qualityApiBase,
        })
        const { status, message, ...fields } = result
        if (status === 'ok') {
          qualityState = { status: 'ok', message: '', fetchedAt: new Date().toISOString(), ...fields }
        } else if (status === 'error' || status === 'rate_limited') {
          qualityState = { ...qualityState, status, message }
        } else {
          qualityState = { status, message, fetchedAt: '', ...emptyQualityFields }
        }
      }
      flushSnapshot()
    } catch {
      // Quality lookup must never break proxying or page generation.
    } finally {
      qualityInFlight = false
    }
  }

  const isTransientHandoffError = (err) => {
    const code = err?.code
    const msg = String(err?.message || '')
    return code === 'EADDRINUSE'
      || /relay state is already in use|relay state lock is already held or being reclaimed|relay state lock changed/.test(msg)
  }

  const attachOrStart = async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const existing = await probeHealth(config.port)
      if (existing) {
        relayReused = true
        lastRemoteStatus = existing
        recentEvents = Array.isArray(existing.recentEvents) ? existing.recentEvents : []
        flushSnapshot(existing)
        return
      }
      if (!config.enabled) {
        flushSnapshot({ ready: false, port: config.port })
        return
      }
      const mediaConverter = createMediaConverter({
        mode: config.visionMode,
        mediaCacheDir: config.mediaCacheDir,
      })
      const candidate = createRelay({
        upstreamBase: config.upstreamBase,
        geminiBase: config.geminiBase,
        port: config.port,
        rotateEvery: config.rotateEvery,
        stateFile: config.stateFile,
        mediaConverter,
        onEvent(event) {
          recentEvents.unshift(event)
          if (recentEvents.length > 30) recentEvents.length = 30
          flushSnapshot()
        },
      })
      try {
        await candidate.start()
        relay = candidate
        flushSnapshot()
        return
      } catch (err) {
        if (!isTransientHandoffError(err) || attempt === 7) throw err
        await new Promise(resolveWait => setTimeout(resolveWait, 400))
      }
    }
  }

  await attachOrStart()
  void refreshQuality()
  qualityTimer = setInterval(() => { void refreshQuality() }, config.qualityRefreshMs)
  qualityTimer.unref?.()

  timer = setInterval(async () => {
    if (relayReused) {
      const health = await probeHealth(config.port)
      if (health) {
        lastRemoteStatus = health
        if (Array.isArray(health.recentEvents)) recentEvents = health.recentEvents
      }
      flushSnapshot(health ?? { ready: false, port: config.port })
    } else {
      flushSnapshot()
    }
  }, 3000)
  timer.unref?.()

  activeController = {
    port: relay?.status?.port ?? config.port,
    reused: relayReused,
    async close() {
      if (timer) { clearInterval(timer); timer = null }
      if (qualityTimer) { clearInterval(qualityTimer); qualityTimer = null }
      if (relay) await relay.close()
      activeController = null
    },
  }
  return activeController
}

export const PirtenContinuation = async (_input, options) => {
  try {
    await startMonitorService(options)
  } catch (err) {
    console.warn(`[magpie-pirten-continuation] relay warning: ${err?.message || err}`)
  }
  return {}
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const svc = await startMonitorService({})
  console.log(`magpie-pirten-continuation relay ${svc.reused ? 'reused' : 'listening'} on http://127.0.0.1:${svc.port}`)
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, async () => {
      try { await svc.close() } finally { process.exit(0) }
    })
  }
}
