import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fetchPirtenQuality,
  loadQualityToken,
  matchQualitySessions,
  normalizeQualityPayload,
  qualityVerdictLabel,
} from '../lib/quality.mjs'

test('loadQualityToken reads env, raw token files and JSON token files without leaking values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-quality-token-'))
  try {
    const rawFile = join(dir, 'raw-token')
    await writeFile(rawFile, 'raw-token-value\n')
    const jsonFile = join(dir, 'token.json')
    await writeFile(jsonFile, JSON.stringify({ auth_token: 'json-token-value', token_expires_at: 1893456000000, user_agent: 'BoundBrowser/1.0' }))
    assert.deepEqual(loadQualityToken({ tokenFile: join(dir, 'missing'), env: {} }), null)
    assert.equal(loadQualityToken({ tokenFile: rawFile, env: {} }).token, 'raw-token-value')
    const parsed = loadQualityToken({ tokenFile: jsonFile, env: {} })
    assert.equal(parsed.token, 'json-token-value')
    assert.equal(parsed.expiresAt, 1893456000000)
    assert.equal(parsed.userAgent, 'BoundBrowser/1.0')
    assert.equal(parsed.source, 'file')
    const fromEnv = loadQualityToken({ tokenFile: jsonFile, env: { PIRTEN_QUALITY_TOKEN: 'env-token-value', PIRTEN_QUALITY_USER_AGENT: 'EnvBrowser/1.0' } })
    assert.equal(fromEnv.token, 'env-token-value')
    assert.equal(fromEnv.userAgent, 'EnvBrowser/1.0')
    assert.equal(fromEnv.source, 'env')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('normalizeQualityPayload strips tokens, merges duplicate rows and keeps safe summary fields', () => {
  const row = {
    recorded_at: '2027-01-01T14:17:47Z',
    judged_at: '2027-01-01T14:17:47Z',
    deadline: '2027-01-02T14:17:47Z',
    verdict: 'fail',
    pre_retract_status: 'fail',
    adoption: '不予采用',
    user_turns: 1,
    assistant_turns: 16,
    current_context: { user: 1, assistant: 15 },
    reason_code: 'few_user_turns',
    reason_label: '您的有效提问轮数不足',
    reason_hint: '至少需要 2 轮用户交互',
    all_reasons: [{ code: 'few_user_turns', label: '您的有效提问轮数不足', hint: '至少需要 2 轮用户交互' }],
    retract_token: 'super-secret-retract-token',
    retract_hint: 'secret hint',
  }
  const normalized = normalizeQualityPayload({
    summary: {
      passed: 50,
      failed: 8,
      judged: 58,
      in_progress: 1,
      pass_rate_pct: 86.2,
      min_user_turns: 2,
      min_assistant_turns: 15,
      max_assistant_turns: 100,
      max_session_calls: 100,
      export_cooling_hours: 24,
      unrelated_secret: 'hidden',
    },
    recent: [row],
    retractable: [row, { ...row, verdict: 'pass', user_turns: 2, assistant_turns: 32, recorded_at: '2027-01-01T14:18:00Z' }],
  })
  assert.equal(normalized.rows.length, 2)
  assert.equal(normalized.rows[0].recordedAt, '2027-01-01T14:18:00Z')
  assert.equal(normalized.rows[1].reasonLabel, '您的有效提问轮数不足')
  assert.equal(normalized.rows[1].currentContext.user, 1)
  const serialized = JSON.stringify(normalized)
  assert.equal(serialized.includes('retract_token'), false)
  assert.equal(serialized.includes('super-secret-retract-token'), false)
  assert.equal(serialized.includes('unrelated_secret'), false)
  assert.equal(normalized.summary.passed, 50)
  assert.equal(normalized.summary.passRatePct, 86.2)
  assert.equal(normalized.summary.minUserTurns, 2)
  assert.equal(normalized.summary.exportCoolingHours, 24)
})

test('fetchPirtenQuality sends bearer auth from memory and reports expired and rate-limited states', async () => {
  const seen = []
  const okFetch = async (url, options) => {
    seen.push({ url, options })
    return new Response(JSON.stringify({
      summary: { passed: 1, failed: 0, judged: 1, in_progress: 0, pass_rate_pct: 100 },
      recent: [{ recorded_at: '2027-01-01T14:17:47Z', verdict: 'pass', user_turns: 2, assistant_turns: 16, retract_token: 'secret-token' }],
      retractable: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const ok = await fetchPirtenQuality({ token: 'site-token', userAgent: 'BoundBrowser/1.0', baseUrl: 'https://free.pirten.com', fetchImpl: okFetch })
  assert.equal(ok.status, 'ok')
  assert.equal(seen[0].url, 'https://free.pirten.com/contribute/quality')
  assert.equal(seen[0].options.headers.authorization, 'Bearer site-token')
  assert.equal(seen[0].options.headers['user-agent'], 'BoundBrowser/1.0')
  assert.equal(JSON.stringify(ok).includes('site-token'), false)
  assert.equal(JSON.stringify(ok).includes('secret-token'), false)
  assert.equal(ok.rows[0].verdictLabel, undefined)

  const expired = await fetchPirtenQuality({
    token: 'site-token',
    fetchImpl: async () => new Response('{}', { status: 401 }),
  })
  assert.equal(expired.status, 'expired')
  assert.equal(JSON.stringify(expired).includes('site-token'), false)
  const limited = await fetchPirtenQuality({
    token: 'site-token',
    fetchImpl: async () => new Response('{}', { status: 429 }),
  })
  assert.equal(limited.status, 'rate_limited')
  const unconfigured = await fetchPirtenQuality({ token: '' })
  assert.equal(unconfigured.status, 'unconfigured')
})

test('matchQualitySessions pairs by last request time and uses user message count as a tie breaker', () => {
  const rows = [
    { recordedAt: '2027-01-01T14:10:01Z', verdict: 'pass', userTurns: 2, assistantTurns: 20, currentContext: null, reasonLabel: '', reasonHint: '', reasons: [] },
    { recordedAt: '2027-01-01T14:10:02Z', verdict: 'fail', userTurns: 4, assistantTurns: 10, currentContext: null, reasonLabel: '助手回复轮数不足', reasonHint: '至少需要 15 轮', reasons: [] },
  ]
  const items = [
    { lastAt: '2027-01-01T14:09:20Z', lastEndAt: '2027-01-01T14:10:01Z', userCount: 2, firstAt: '2027-01-01T14:00:00Z' },
    { lastAt: '2027-01-01T14:09:21Z', lastEndAt: '2027-01-01T14:10:02Z', userCount: 4, firstAt: '2027-01-01T14:00:01Z' },
    { lastAt: '2027-01-01T13:00:00Z', lastEndAt: '2027-01-01T13:00:05Z', userCount: 2, firstAt: '2027-01-01T12:50:00Z' },
  ]
  const matches = matchQualitySessions(items, rows)
  assert.equal(matches[0].row.verdict, 'pass')
  assert.equal(matches[1].row.verdict, 'fail')
  assert.equal(matches[0].userMatch, true)
  assert.equal(matches[1].userMatch, true)
  assert.equal(matches[2], null)
  assert.equal(qualityVerdictLabel({ verdict: 'pass' }), '合格')
  assert.equal(qualityVerdictLabel({ verdict: 'fail' }), '未通过')
  assert.equal(qualityVerdictLabel({ verdict: 'pending' }), '判定中')
  assert.equal(qualityVerdictLabel({ verdict: 'covered' }), '不计入判定')
  assert.equal(qualityVerdictLabel({ verdict: 'fail', retracted: true }), '已撤回')
  assert.equal(qualityVerdictLabel(null), '未匹配')
})
