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

function stringOrEmpty(value) {
  return typeof value === 'string' ? value : ''
}

function normalizeReason(reason) {
  if (!reason || typeof reason !== 'object') return null
  return {
    code: stringOrEmpty(reason.code),
    label: stringOrEmpty(reason.label),
    hint: stringOrEmpty(reason.hint),
  }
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
  const rowsByKey = new Map()
  for (const source of [Array.isArray(data.recent) ? data.recent : [], Array.isArray(data.retractable) ? data.retractable : []]) {
    for (const raw of source) {
      const row = normalizeQualityRow(raw)
      if (!row || !row.recordedAt) continue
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
    passed: numberOrZero(summaryIn.passed),
    failed: numberOrZero(summaryIn.failed),
    judged: numberOrZero(summaryIn.judged),
    inProgress: numberOrZero(summaryIn.in_progress),
    passRatePct: Number.isFinite(Number(summaryIn.pass_rate_pct)) ? Number(summaryIn.pass_rate_pct) : null,
    minUserTurns: numberOrZero(summaryIn.min_user_turns),
    minAssistantTurns: numberOrZero(summaryIn.min_assistant_turns),
    maxAssistantTurns: numberOrZero(summaryIn.max_assistant_turns),
    maxSessionCalls: numberOrZero(summaryIn.max_session_calls),
    geminiMaxAssistantTurns: numberOrZero(summaryIn.gemini_max_assistant_turns),
    geminiMaxSessionCalls: numberOrZero(summaryIn.gemini_max_session_calls),
    exportCoolingHours: numberOrZero(summaryIn.export_cooling_hours),
  }
  return { rows, summary }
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

export async function fetchPirtenQuality({
  token,
  userAgent = '',
  baseUrl = DEFAULT_QUALITY_BASE,
  timeoutMs = 15000,
  fetchImpl = fetch,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    return { status: 'unconfigured', message: '未配置只读判卷令牌', rows: [], summary: null }
  }
  let url
  try {
    url = new URL(QUALITY_PATH, baseUrl).href
  } catch {
    return { status: 'error', message: '判卷接口地址无效', rows: [], summary: null }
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
    return { status: 'error', message: timedOut ? '判卷接口请求超时' : '判卷接口网络不可用', rows: [], summary: null }
  }
  if (response.status === 401 || response.status === 403) {
    return { status: 'expired', message: '判卷登录令牌已失效，请在浏览器重新登录并更新 quality-token', rows: [], summary: null }
  }
  if (response.status === 429) {
    return { status: 'rate_limited', message: '判卷接口请求过于频繁，稍后自动重试', rows: [], summary: null }
  }
  if (!response.ok) {
    return { status: 'error', message: `判卷接口返回 HTTP ${response.status}`, rows: [], summary: null }
  }
  let data
  try {
    data = await response.json()
  } catch {
    return { status: 'error', message: '判卷接口返回了无效 JSON', rows: [], summary: null }
  }
  const normalized = normalizeQualityPayload(data)
  if (!normalized) {
    return { status: 'error', message: '判卷接口返回结构不符合预期', rows: [], summary: null }
  }
  return { status: 'ok', message: '', rows: normalized.rows, summary: normalized.summary }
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
