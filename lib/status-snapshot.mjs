/** Builds a monitoring snapshot for the Magpie plugin page.
 * Contains counters, timings, raw relay session IDs and the first 15 chars of
 * the first user message; never prompts beyond that, credentials or aliases.
 */
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, fsyncSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { classifySessionLimitMessage, SENSITIVE_BLOCKED_RE } from './relay.mjs'
import { matchQualitySessions, qualityVerdictLabel } from './quality.mjs'

const USAGE_TAIL_BYTES = 2 * 1024 * 1024
const CACHED_MEDIA_RE = /^[a-f0-9]{64}\.(png|jpg|webp|gif|bmp|tiff|mp3|wav|ogg|opus|flac|aac|m4a|webm|mp4|mov|mkv|avi|mpeg|pdf|txt|md|csv|json|xml|zip|docx|xlsx|pptx)$/
const MAX_USAGE_EVENTS = 15

function classifyError(status, err) {
  const msg = String(err || '')
  if (status >= 200 && status < 300) return 'ok'
  if (status === 499) return 'cancelled'
  if (status === 403) return 'no_subscription'
  const limitKind = classifySessionLimitMessage(msg)
  if (limitKind) return limitKind
  if (SENSITIVE_BLOCKED_RE.test(msg)) return 'sensitive_blocked'
  if (/本站只收文本/.test(msg)) return 'image_blocked'
  if (status >= 400) return 'other_err'
  return 'unknown'
}

function readJsonTail(filePath, maxBytes = USAGE_TAIL_BYTES) {
  if (!existsSync(filePath)) return []
  let size = 0
  try { size = statSync(filePath).size } catch { return [] }
  if (size <= 0) return []
  const start = Math.max(0, size - maxBytes)
  const buf = Buffer.alloc(size - start)
  let fd
  try {
    fd = openSync(filePath, 'r')
    const bytesRead = requireReadSync(fd, buf, start)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const lines = text.split('\n')
    if (start > 0) lines.shift()
    return lines
  } catch {
    return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function requireReadSync(fd, buf, position) {
  let offset = 0
  while (offset < buf.length) {
    const n = readSync(fd, buf, offset, buf.length - offset, position + offset)
    if (n <= 0) break
    offset += n
  }
  return offset
}

function readSessionsSummary(stateFile, warnTurns = 80, qualityRows = null, usageIndex = null) {
  if (!existsSync(stateFile)) return { total: 0, maxCount: 0, warnTurns, items: [], matched: 0 }
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (!raw || raw.version !== 1 || !raw.sessions || typeof raw.sessions !== 'object') {
      return { total: 0, maxCount: 0, warnTurns, items: [], matched: 0 }
    }
    const items = []
    const target = warnTurns > 0 ? warnTurns : 80
    let maxCount = 0
    for (const [key, row] of Object.entries(raw.sessions)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !row || !Number.isSafeInteger(row.count) || row.count < 0) continue
      if (row.count > maxCount) maxCount = row.count
      const ratio = Math.min(1.5, row.count / target)
      const backfill = usageIndex instanceof Map ? usageIndex.get(key) : null
      const sessionId = typeof row.sessionId === 'string' && row.sessionId
        ? row.sessionId
        : (backfill?.sessionId || '')
      const firstAt = typeof row.firstAt === 'string' && row.firstAt
        ? row.firstAt
        : (backfill?.firstAt || '')
      const lastAt = typeof row.lastAt === 'string' && row.lastAt
        ? row.lastAt
        : (backfill?.lastAt || '')
      items.push({
        idShort: key.slice(0, 8),
        sessionId,
        firstMessage: typeof row.firstMessage === 'string' ? row.firstMessage : '',
        userCount: Number.isSafeInteger(row.userCount) ? row.userCount : null,
        count: row.count,
        warnTurns: target,
        remaining: Math.max(0, target - row.count),
        ratio: Number(ratio.toFixed(3)),
        state: row.count >= target ? 'rotate' : row.count >= Math.floor(target * 0.8) ? 'near' : 'ok',
        firstAt,
        lastAt,
        lastEndAt: typeof row.lastEndAt === 'string' ? row.lastEndAt : '',
      })
    }
    items.sort((a, b) => {
      const at = Date.parse(a.lastAt)
      const bt = Date.parse(b.lastAt)
      const av = Number.isFinite(at) ? at : 0
      const bv = Number.isFinite(bt) ? bt : 0
      if (av !== bv) return bv - av
      return b.count - a.count
    })
    const rows = Array.isArray(qualityRows) && qualityRows.length > 0 ? qualityRows : null
    const matches = rows ? matchQualitySessions(items, rows) : new Array(items.length).fill(null)
    let matched = 0
    items.forEach((item, index) => {
      const match = matches[index]
      if (!match) {
        item.quality = { matched: false, verdictLabel: '未匹配' }
        return
      }
      matched++
      const row = match.row
      item.quality = {
        matched: true,
        verdict: row.verdict,
        verdictLabel: qualityVerdictLabel(row),
        adoption: row.adoption,
        reasonLabel: row.reasonLabel || row.reasons?.[0]?.label || '',
        reasonHint: row.reasonHint || row.reasons?.[0]?.hint || '',
        reasons: Array.isArray(row.reasons) ? row.reasons : [],
        recordedAt: row.recordedAt,
        judgedAt: row.judgedAt,
        deadline: row.deadline,
        userTurns: row.userTurns,
        assistantTurns: row.assistantTurns,
        currentContext: row.currentContext,
        retracted: row.retracted === true,
      }
    })
    return { total: items.length, maxCount, warnTurns: target, items: items.slice(0, 50), matched, suggestWrapUp: maxCount >= target }
  } catch {
    return { total: 0, maxCount: 0, warnTurns, items: [], matched: 0 }
  }
}

function readMediaCacheSummary(mediaDir) {
  if (!existsSync(mediaDir)) return { count: 0, totalKB: 0 }
  try {
    let count = 0
    let totalBytes = 0
    for (const name of readdirSync(mediaDir)) {
      if (!CACHED_MEDIA_RE.test(name)) continue
      const info = lstatSync(join(mediaDir, name))
      if (!info.isFile() || info.isSymbolicLink()) continue
      count++
      totalBytes += info.size
    }
    return { count, totalKB: Math.round(totalBytes / 1024) }
  } catch {
    return { count: 0, totalKB: 0 }
  }
}

function readUsageSummary(usageFile, providerIds = ['pirten', 'pirten-2']) {
  const providerSet = new Set(Array.isArray(providerIds) && providerIds.length > 0 ? providerIds : ['pirten', 'pirten-2'])
  const counts = { total: 0, ok: 0, session100: 0, context250k: 0, sensitiveBlocked: 0, imageBlocked: 0, noSub403: 0, cancelled: 0, otherErr: 0 }
  const recent = []
  const sessionIndex = new Map()
  const lines = readJsonTail(usageFile)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    let d
    try { d = JSON.parse(line) } catch { continue }
    if (!providerSet.has(d.provider)) continue
    if (typeof d.session === 'string' && d.session) {
      const key = createHash('sha256').update(d.session).digest('hex')
      const at = typeof d.t === 'string' ? d.t : ''
      const existing = sessionIndex.get(key)
      if (!existing) {
        sessionIndex.set(key, { sessionId: d.session, firstAt: at, lastAt: at })
      } else if (at) {
        if (!existing.firstAt || Date.parse(at) < Date.parse(existing.firstAt)) existing.firstAt = at
        if (!existing.lastAt || Date.parse(at) > Date.parse(existing.lastAt)) existing.lastAt = at
      }
    }
    counts.total++
    const status = Number(d.status) || 0
    const category = classifyError(status, d.err || d.error)
    if (category === 'ok') counts.ok++
    else if (category === 'session_100') counts.session100++
    else if (category === 'context_250k') counts.context250k++
    else if (category === 'sensitive_blocked') counts.sensitiveBlocked++
    else if (category === 'image_blocked') counts.imageBlocked++
    else if (category === 'no_subscription') counts.noSub403++
    else if (category === 'cancelled') counts.cancelled++
    else counts.otherErr++
    if (recent.length < MAX_USAGE_EVENTS) {
      recent.push({
        time: typeof d.t === 'string' ? d.t : '',
        status,
        category,
        ms: typeof d.ms === 'number' && Number.isFinite(d.ms) ? Math.round(d.ms) : null,
        imageBytes: Number(d.up_parts?.images) || 0,
        upBytes: Number(d.up_bytes) || 0,
        sessionShort: typeof d.session === 'string' ? d.session.slice(0, 8) : '',
      })
    }
  }
  return { counts, recent, sessionIndex }
}

function readProviderRoutingStatus(providersFile, relayPort) {
  if (!existsSync(providersFile)) return { routedToRelay: null, endpointLabel: '' }
  try {
    const parsed = JSON.parse(readFileSync(providersFile, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : Object.values(parsed || {})
    const pirten = list.find(item => item && item.id === 'pirten')
    if (!pirten) return { routedToRelay: false, endpointLabel: '未找到 pirten 供应商' }
    const rawUrl = String(pirten.responses || pirten.baseURL || pirten.url || '')
    let origin = ''
    try { const u = new URL(rawUrl); origin = `${u.origin}${u.pathname}` } catch { origin = '' }
    const expected = `http://127.0.0.1:${relayPort}`
    return { routedToRelay: origin.startsWith(expected), endpointLabel: origin }
  } catch {
    return { routedToRelay: null, endpointLabel: '' }
  }
}

export function buildSnapshot({
  relayStatus,
  recentEvents = [],
  config,
  stateFile = join(homedir(), '.config', 'magpie', 'pirten-continuation', 'sessions.json'),
  mediaCacheDir = join(homedir(), '.config', 'magpie', 'pirten-continuation', 'media'),
  usageFile = join(homedir(), '.config', 'magpie', 'usage.jsonl'),
  providersFile = join(homedir(), '.config', 'magpie', 'providers.json'),
  relayReused = false,
  quality = null,
}) {
  const rotateEvery = config.rotateEvery ?? 0
  const warnTurns = config.warnTurns ?? 80
  const routing = readProviderRoutingStatus(providersFile, relayStatus?.port ?? config.port ?? 18886)
  const qualityRows = quality && Array.isArray(quality.rows) ? quality.rows : null
  const usageSummary = readUsageSummary(usageFile, config.providerIds)
  const sessions = readSessionsSummary(stateFile, warnTurns, qualityRows, usageSummary.sessionIndex)
  return {
    service: 'magpie-pirten-continuation',
    generatedAt: new Date().toISOString(),
    relayReused,
    config: {
      enabled: config.enabled !== false,
      foldEnabled: config.foldEnabled === true,
      triggerTurns: config.triggerTurns ?? 90,
      maxRetainedTurns: config.maxRetainedTurns ?? 14,
      warnTurns,
      rotateEvery,
      port: relayStatus?.port ?? config.port ?? 18886,
      visionMode: config.visionMode ?? 'cache',
      stripContinuationFields: config.stripContinuationFields === true,
      rotatePromptCacheKey: config.rotatePromptCacheKey === true,
      upstreamLabel: config.upstreamLabel ?? 'https://free.pirten.com/v1/responses',
    },
    routing,
    relay: {
      ready: Boolean(relayStatus?.ready),
      port: relayStatus?.port ?? config.port ?? 18886,
      requests: Number(relayStatus?.requests) || 0,
      attempts: Number(relayStatus?.attempts) || 0,
      rotations: Number(relayStatus?.rotations) || 0,
      retries: Number(relayStatus?.retries) || 0,
      active: Number(relayStatus?.active) || 0,
      cancelled: Number(relayStatus?.cancelled) || 0,
      failed: Number(relayStatus?.failed) || 0,
      sessions: Number(relayStatus?.sessions) || 0,
      imagesConverted: Number(relayStatus?.imagesConverted) || 0,
      imagesCacheHits: Number(relayStatus?.imagesCacheHits) || 0,
      imagesFailed: Number(relayStatus?.imagesFailed) || 0,
      imagesSkipped: Number(relayStatus?.imagesSkipped) || 0,
    },
    quality: {
      status: typeof quality?.status === 'string' ? quality.status : 'unconfigured',
      message: typeof quality?.message === 'string' ? quality.message : '',
      fetchedAt: typeof quality?.fetchedAt === 'string' ? quality.fetchedAt : '',
      rows: qualityRows ? qualityRows.length : 0,
      items: qualityRows ? qualityRows.slice(0, 100) : [],
      recent: Array.isArray(quality?.recent) ? quality.recent : [],
      retractable: Array.isArray(quality?.retractable) ? quality.retractable : [],
      matched: sessions.matched ?? 0,
      summary: quality?.summary || null,
      accessNotice: quality?.accessNotice || null,
      quota: quality?.quota || null,
      personal4q: quality?.personal4q || null,
      reasonCounts: Array.isArray(quality?.reasonCounts) ? quality.reasonCounts : [],
    },
    sessions,
    mediaCache: readMediaCacheSummary(mediaCacheDir),
    recentRelayEvents: recentEvents.slice(0, 15),
    usage: { counts: usageSummary.counts, recent: usageSummary.recent },
  }
}

export function writeDataScriptAtomic(filePath, snapshot) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o755 })
  const safeJson = JSON.stringify(snapshot).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const payload = `globalThis.__PIRTEN_CONT_DATA__ = ${safeJson};\n`
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = openSync(tmpPath, 'wx', 0o644)
    writeFileSync(fd, payload, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmpPath, filePath)
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch {}
  }
}
