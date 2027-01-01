/** Read-only Pirten quality API client and local session matcher.
 * Credentials are only read from the environment or a private local file
 * (default: ~/.config/magpie/pirten-continuation/quality-token), never from
 * source code, snapshots, logs or the plugin page.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_QUALITY_BASE = 'https://free.pirten.com'
export const DEFAULT_QUALITY_TOKEN_FILE = join(homedir(), '.config', 'magpie', 'pirten-continuation', 'quality-token')
export const DEFAULT_QUALITY_REFRESH_MS = 30000
const MAX_TOKEN_FILE_BYTES = 16 * 1024
const QUALITY_PATH = '/contribute/quality'

function numberOrZero(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function stringOrEmpty(value) {
  return typeof value === 'string' ? value : ''
}

function scalarFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const out = {}
  for (const [key, value] of Object.entries(input)) {
    if (/token|secret|password|credential/i.test(key)) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value
    else if (Array.isArray(value) && value.every(item => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')) out[key] = value.slice(0, 100)
  }
  return out
}

function normalizeReason(reason) {
  if (!reason || typeof reason !== 'object') return null
  return {
    code: stringOrEmpty(reason.code),
    label: stringOrEmpty(reason.label),
    hint: stringOrEmpty(reason.hint),
  }
}

function normalizeQualityTier(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return {
    compute: stringOrEmpty(input.compute),
    overflow: input.overflow === true,
    tier: stringOrEmpty(input.tier),
    active: input.active === true,
    passRatePct: numberOrNull(input.pass_rate_pct),
    judged: numberOrZero(input.judged),
    passed: numberOrZero(input.passed),
    concurrency: numberOrZero(input.concurrency),
    baseUsd: numberOrNull(input.base_usd),
    spentInWindow: numberOrNull(input.spent_in_window),
    stepUsd: numberOrNull(input.step_usd),
    pretriggerAt80pct: numberOrNull(input.pretrigger_at_80pct),
    graceBufferUsd: numberOrNull(input.grace_buffer_usd),
    graceRemainingUsd: numberOrNull(input.grace_remaining_usd),
    reviewState: stringOrEmpty(input.review_state),
    entitlements: Array.isArray(input.entitlements) ? input.entitlements.filter(item => typeof item === 'string').slice(0, 50) : [],
  }
}

function normalizeDollarWindow(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const key of ['G', 'D', 'P', 'U', 'E', 'X']) {
    if (input[key] !== undefined) out[key] = numberOrNull(input[key]) ?? 0
  }
  return out
}

function normalizeDollarV1(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return {
    mode: stringOrEmpty(input.mode),
    ready: input.ready === true,
    windowNano: normalizeDollarWindow(input.window_nano),
    asOfUs: numberOrNull(input.as_of_us),
    previous: numberOrZero(input.previous),
    proposed: numberOrZero(input.proposed),
    diff: stringOrEmpty(input.diff),
    trialLive: input.trial_live === true,
    trial: stringOrEmpty(input.trial),
    newNano: normalizeDollarWindow(input.new_nano),
    remainingNano: numberOrNull(input.remaining_nano),
    nextReleaseUs: numberOrNull(input.next_release_us),
  }
}

function normalizePolicyHelp(input) {
  if (!Array.isArray(input)) return []
  return input
    .map(item => {
      if (!item || typeof item !== 'object') return null
      return {
        title: stringOrEmpty(item.Title ?? item.title),
        text: stringOrEmpty(item.Text ?? item.text),
      }
    })
    .filter(Boolean)
    .slice(0, 20)
}

/** Strip opaque retract/advisory tokens and keep only display-safe fields. */
export function normalizeQualityRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const current = row.current_context && typeof row.current_context === 'object'
    ? {
        user: numberOrZero(row.current_context.user),
        assistant: numberOrZero(row.current_context.assistant),
      }
    : null
  const reasons = Array.isArray(row.all_reasons)
    ? row.all_reasons.map(normalizeReason).filter(Boolean).slice(0, 8)
    : []
  return {
    recordedAt: stringOrEmpty(row.recorded_at),
    judgedAt: stringOrEmpty(row.judged_at),
    deadline: stringOrEmpty(row.deadline),
    verdict: stringOrEmpty(row.verdict),
    preRetractStatus: stringOrEmpty(row.pre_retract_status),
    adoption: stringOrEmpty(row.adoption),
    userTurns: numberOrZero(row.user_turns),
    assistantTurns: numberOrZero(row.assistant_turns),
    currentContext: current,
    reasonCode: stringOrEmpty(row.reason_code),
    reasonLabel: stringOrEmpty(row.reason_label),
    reasonHint: stringOrEmpty(row.reason_hint),
    reasons,
    tip: stringOrEmpty(row.tip),
    canRetract: row.can_retract === true,
    retractHint: stringOrEmpty(row.retract_hint),
    retracted: row.retracted === true,
    purged: row.purged === true,
    exported: row.exported === true,
    openingReply: row.opening_reply === true,
  }
}

function rowIdentity(row) {
  return [
    row.recordedAt,
    row.judgedAt,
    row.userTurns,
    row.assistantTurns,
    row.verdict,
    row.reasonCode,
  ].join('|')
}

export function normalizeQualityPayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const recent = (Array.isArray(data.recent) ? data.recent : []).map(normalizeQualityRow).filter(row => row && row.recordedAt).slice(0, 100)
  const retractable = (Array.isArray(data.retractable) ? data.retractable : []).map(normalizeQualityRow).filter(row => row && row.recordedAt).slice(0, 200)
  const rowsByKey = new Map()
  for (const source of [recent, retractable]) {
    for (const row of source) {
      const key = rowIdentity(row)
      const existing = rowsByKey.get(key)
      if (!existing || (row.retracted ? 1 : 0) + (row.adoption ? 1 : 0) > (existing.retracted ? 1 : 0) + (existing.adoption ? 1 : 0)) {
        rowsByKey.set(key, row)
      }
    }
  }
  const rows = Array.from(rowsByKey.values()).sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))
  const summaryIn = data.summary && typeof data.summary === 'object' && !Array.isArray(data.summary) ? data.summary : {}
  const summary = {
    pendingOptInCount: numberOrZero(summaryIn.pending_opt_in_count),
    passRatePct: numberOrNull(summaryIn.pass_rate_pct),
    passed: numberOrZero(summaryIn.passed),
    realPassed: numberOrZero(summaryIn.real_passed),
    failed: numberOrZero(summaryIn.failed),
    judged: numberOrZero(summaryIn.judged),
    shortExempt: numberOrZero(summaryIn.short_exempt),
    inProgress: numberOrZero(summaryIn.in_progress),
    concurrency: numberOrZero(summaryIn.concurrency),
    concurrencyMin: numberOrZero(summaryIn.concurrency_min),
    concurrencyMax: numberOrZero(summaryIn.concurrency_max),
    concurrencyStep: numberOrZero(summaryIn.concurrency_step),
    minJudged: numberOrZero(summaryIn.min_judged),
    passPercent: numberOrZero(summaryIn.pass_percent),
    holdPercent: numberOrZero(summaryIn.hold_percent),
    parallelFastUpRate: numberOrZero(summaryIn.parallel_fast_up_rate),
    parallelFastUpJump: numberOrZero(summaryIn.parallel_fast_up_jump),
    parallelFastMax: numberOrZero(summaryIn.parallel_fast_max),
    shortFreePercent: numberOrZero(summaryIn.short_free_percent),
    parallelRule: stringOrEmpty(summaryIn.parallel_rule),
    minUserTurns: numberOrZero(summaryIn.min_user_turns),
    minAssistantTurns: numberOrZero(summaryIn.min_assistant_turns),
    maxAssistantTurns: numberOrZero(summaryIn.max_assistant_turns),
    maxSessionCalls: numberOrZero(summaryIn.max_session_calls),
    geminiMaxAssistantTurns: numberOrZero(summaryIn.gemini_max_assistant_turns),
    geminiMaxSessionCalls: numberOrZero(summaryIn.gemini_max_session_calls),
    exportCoolingHours: numberOrZero(summaryIn.export_cooling_hours),
    sessionLimit: stringOrEmpty(summaryIn.session_limit),
    status: stringOrEmpty(summaryIn.status),
    nextUpgradeNeed: stringOrEmpty(summaryIn.next_upgrade_need),
    suspendWarning: stringOrEmpty(summaryIn.suspend_warning),
    qualityTier: normalizeQualityTier(summaryIn.quality_tier),
    dollarV1: normalizeDollarV1(summaryIn.dollar_v1),
    policyHelp: normalizePolicyHelp(summaryIn.policy_help),
  }
  const noticeIn = data.access_notice && typeof data.access_notice === 'object' && !Array.isArray(data.access_notice) ? data.access_notice : null
  const accessNotice = noticeIn
    ? {
        code: stringOrEmpty(noticeIn.code),
        at: numberOrNull(noticeIn.at),
        hint: stringOrEmpty(noticeIn.hint),
      }
    : null
  const reasonCounts = (Array.isArray(data.reason_counts) ? data.reason_counts : [])
    .map(item => {
      if (!item || typeof item !== 'object') return null
      return {
        code: stringOrEmpty(item.code),
        label: stringOrEmpty(item.label),
        hint: stringOrEmpty(item.hint),
        count: numberOrZero(item.count),
      }
    })
    .filter(Boolean)
    .slice(0, 50)
  return {
    rows,
    recent,
    retractable,
    summary,
    accessNotice,
    quota: scalarFields(data.quota),
    personal4q: scalarFields(data.personal_4q),
    reasonCounts,
  }
}

function parseTokenFile(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return null
  if (!trimmed.startsWith('{')) return { token: trimmed, expiresAt: 0, userAgent: '' }
  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object') return null
    const token = typeof parsed.auth_token === 'string'
      ? parsed.auth_token.trim()
      : typeof parsed.token === 'string' ? parsed.token.trim() : ''
    if (!token) return null
    const rawExpires = Number(parsed.token_expires_at ?? parsed.expires_at ?? 0)
    const expiresAt = Number.isFinite(rawExpires) && rawExpires > 0
      ? (rawExpires > 1e12 ? rawExpires : rawExpires * 1000)
      : 0
    const userAgent = typeof parsed.user_agent === 'string'
      ? parsed.user_agent.trim()
      : typeof parsed.userAgent === 'string' ? parsed.userAgent.trim() : ''
    return { token, expiresAt, userAgent }
  } catch {
    return null
  }
}

/** Load the site access token without ever logging it. */
export function loadQualityToken({ tokenFile = DEFAULT_QUALITY_TOKEN_FILE, env = process.env } = {}) {
  const envToken = typeof env?.PIRTEN_QUALITY_TOKEN === 'string' ? env.PIRTEN_QUALITY_TOKEN.trim() : ''
  const envUserAgent = typeof env?.PIRTEN_QUALITY_USER_AGENT === 'string' ? env.PIRTEN_QUALITY_USER_AGENT.trim() : ''
  if (envToken) return { token: envToken, expiresAt: 0, userAgent: envUserAgent, source: 'env' }
  try {
    if (!tokenFile || !existsSync(tokenFile)) return null
    const info = statSync(tokenFile)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_TOKEN_FILE_BYTES) return null
    const parsed = parseTokenFile(readFileSync(tokenFile, 'utf8'))
    return parsed ? { ...parsed, userAgent: envUserAgent || parsed.userAgent || '', source: 'file' } : null
  } catch {
    return null
  }
}

function emptyQuality(status, message) {
  return {
    status,
    message,
    rows: [],
    recent: [],
    retractable: [],
    summary: null,
    accessNotice: null,
    quota: null,
    personal4q: null,
    reasonCounts: [],
  }
}

export async function fetchPirtenQuality({
  token,
  userAgent = '',
  baseUrl = DEFAULT_QUALITY_BASE,
  timeoutMs = 15000,
  fetchImpl = fetch,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    return emptyQuality('unconfigured', '未配置只读判卷令牌')
  }
  let url
  try {
    url = new URL(QUALITY_PATH, baseUrl).href
  } catch {
    return emptyQuality('error', '判卷接口地址无效')
  }
  const headers = {
    accept: 'application/json',
    authorization: 'Bearer ' + token,
    'x-lang': 'zh',
  }
  if (typeof userAgent === 'string' && userAgent.trim()) headers['user-agent'] = userAgent.trim()
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15000)),
    })
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    return emptyQuality('error', timedOut ? '判卷接口请求超时' : '判卷接口网络不可用')
  }
  if (response.status === 401 || response.status === 403) {
    return emptyQuality('expired', '判卷登录令牌已失效，请在浏览器重新登录并更新 quality-token')
  }
  if (response.status === 429) {
    return emptyQuality('rate_limited', '判卷接口请求过于频繁，稍后自动重试')
  }
  if (!response.ok) {
    return emptyQuality('error', `判卷接口返回 HTTP ${response.status}`)
  }
  let data
  try {
    data = await response.json()
  } catch {
    return emptyQuality('error', '判卷接口返回了无效 JSON')
  }
  const normalized = normalizeQualityPayload(data)
  if (!normalized) {
    return emptyQuality('error', '判卷接口返回结构不符合预期')
  }
  return { status: 'ok', message: '', ...normalized }
}

export function qualityVerdictLabel(row) {
  if (!row) return '未匹配'
  if (row.retracted) return '已撤回'
  switch (row.verdict) {
    case 'pass': return '合格'
    case 'fail': return '未通过'
    case 'pending': return '判定中'
    case 'covered': return '不计入判定'
    default: return row.verdict || '未知'
  }
}

/** Match local relay sessions to Pirten judgment rows by last request time and user-message count. */
export function matchQualitySessions(items, rows, { windowMs = 120000, userMismatchPenaltyMs = 15000 } = {}) {
  const matches = new Array(items.length).fill(null)
  if (!Array.isArray(items) || items.length === 0 || !Array.isArray(rows) || rows.length === 0) return matches
  const toMs = (value) => {
    if (typeof value !== 'string' || !value) return NaN
    return Date.parse(value)
  }
  const candidates = rows.map((row, rowIndex) => ({ row, rowIndex, at: toMs(row.recordedAt) })).filter(c => Number.isFinite(c.at))
  const pairs = []
  items.forEach((item, itemIndex) => {
    const times = [toMs(item.lastAt), toMs(item.lastEndAt)].filter(Number.isFinite)
    if (times.length === 0) return
    const firstAt = toMs(item.firstAt)
    for (const candidate of candidates) {
      if (Number.isFinite(firstAt) && candidate.at < firstAt - 5000) continue
      const delta = Math.min(...times.map(time => Math.abs(time - candidate.at)))
      if (delta > windowMs) continue
      let score = delta
      let userMatch = null
      const localUser = Number(item.userCount) || 0
      if (localUser > 0) {
        const rowUser = Number(candidate.row.userTurns) || 0
        const contextUser = Number(candidate.row.currentContext?.user) || 0
        if (rowUser === localUser || contextUser === localUser) {
          userMatch = true
          score = Math.max(0, score - 5000)
        } else if (rowUser > 0 && contextUser > 0) {
          userMatch = false
          score += userMismatchPenaltyMs
        }
      }
      pairs.push({ itemIndex, row: candidate.row, rowIndex: candidate.rowIndex, delta, score, userMatch })
    }
  })
  pairs.sort((a, b) => a.score - b.score || a.delta - b.delta || b.rowIndex - a.rowIndex)
  const usedItems = new Set()
  const usedRows = new Set()
  for (const pair of pairs) {
    if (usedItems.has(pair.itemIndex) || usedRows.has(pair.rowIndex)) continue
    usedItems.add(pair.itemIndex)
    usedRows.add(pair.rowIndex)
    matches[pair.itemIndex] = {
      row: pair.row,
      deltaMs: Math.round(pair.delta),
      userMatch: pair.userMatch,
    }
  }
  return matches
}
