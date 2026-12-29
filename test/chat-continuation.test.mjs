import assert from 'node:assert/strict'
import test from 'node:test'
import { onProvider, foldChatMessages, countChatTurns } from '../pirten-continuation.middleware.js'

const DEFAULT_OPTIONS = { enabled: true, foldEnabled: true, triggerTurns: 90, maxRetainedTurns: 14 }

function msg(role, content, extra = {}) {
  return { role, content, ...extra }
}

function history(turns, offset = 0) {
  const result = []
  for (let turn = offset; turn < turns + offset; turn += 1) {
    result.push(msg('user', 'user-' + turn))
    result.push(msg('assistant', 'assistant-' + turn))
  }
  return result
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function run(body, { provider = 'pirten-2', protocol = 'chat', options = {} } = {}) {
  const before = structuredClone(body)
  deepFreeze(body)
  const result = onProvider(body, { provider: { id: provider }, protocol, options: { ...DEFAULT_OPTIONS, ...options } })
  assert.ok(!(result instanceof Promise), 'onProvider must be synchronous')
  assert.deepEqual(body, before, 'the original request must not change')
  if (result !== undefined) assert.notEqual(result, body, 'a changed request must be a new body')
  return result
}

function strings(value, found = []) {
  if (typeof value === 'string') found.push(value)
  else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) strings(child, found)
  }
  return found
}

function assertRecoverable(body, originalText) {
  const escaped = JSON.stringify(originalText).slice(1, -1)
  assert.ok(strings(body).some((text) => text.includes(originalText) || text.includes(escaped)),
    'original value must survive without truncation: ' + originalText.slice(0, 100))
}

function assertChatToolPairs(messages, pending = new Set()) {
  const calls = new Set()
  for (const item of messages) {
    if (item.role === 'assistant' && Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        assert.equal(calls.has(call.id), false, 'duplicate retained call ' + call.id)
        calls.add(call.id)
      }
    }
    if (item.role === 'tool') {
      assert.ok(calls.has(item.tool_call_id), 'orphaned retained tool result ' + item.tool_call_id)
      calls.delete(item.tool_call_id)
    }
  }
  assert.deepEqual(calls, pending)
}

test('chat: foldEnabled false keeps full history and never folds by default', () => {
  assert.equal(run({ messages: history(100) }, { options: { foldEnabled: false } }), undefined)
  assert.equal(onProvider({ messages: history(100) }, { provider: { id: 'pirten-2' }, protocol: 'chat', options: {} }), undefined)
})

test('chat: redaction covers reasoning parts, top-level system and credential assignments', () => {
  const fakeKey = 'sk-proj-TestKey1234567890'
  const assignment = 'my passwd = "Supersecret123456"'
  const body = {
    model: 'gemini-4-neon-high',
    system: 'top system key ' + fakeKey,
    messages: [
      msg('assistant', [{ type: 'reasoning', text: 'reasoning had ' + fakeKey }, { type: 'text', text: 'answer ' + assignment }]),
      msg('user', 'use token=abcd1234567890'),
    ],
  }
  const result = run(body)
  assert.ok(result)
  assert.equal(result.system, 'top system key [REDACTED_KEY]')
  assert.equal(result.messages[0].content[0].text, 'reasoning had [REDACTED_KEY]')
  assert.equal(result.messages[0].content[1].text.includes('Supersecret123456'), false)
  assert.match(result.messages[0].content[1].text, /\[REDACTED_CREDENTIAL\]/)
  assert.equal(result.messages[1].content.includes('abcd1234567890'), false)
  assert.match(result.messages[1].content, /\[REDACTED_CREDENTIAL\]/)
})

test('chat: eighty-nine assistant turns leave the request untouched', () => {
  assert.equal(run({ model: 'gemini-4-neon-high', messages: history(89) }), undefined)
})

test('chat: full history folds to one checkpoint and fourteen recent turns', () => {
  const messages = [msg('system', 'system instructions'), ...history(100)]
  const result = run({ model: 'gemini-4-neon-high', messages, stream: true }, { options: { triggerTurns: 90 } })
  assert.ok(result)
  assert.deepEqual(result.messages[0], messages[0], 'leading system stays untouched')
  const checkpoint = result.messages[1]
  assert.equal(checkpoint.role, 'user')
  assert.equal(typeof checkpoint.content, 'string')
  assert.match(checkpoint.content, /pirten-continuation-checkpoint/)
  assert.equal(countChatTurns(result.messages), 14)
  assert.equal(result.messages.at(-1).content, 'assistant-99')
  for (let turn = 0; turn < 100; turn += 1) {
    assertRecoverable(result, 'user-' + turn)
    assertRecoverable(result, 'assistant-' + turn)
  }
})

test('chat: inline images are extracted to checkpoint attachments instead of JSON text', () => {
  const imgUrl = 'data:image/png;base64,' + 'B'.repeat(2048)
  const imagePart = { type: 'image_url', image_url: { url: imgUrl, detail: 'high' } }
  const messages = history(100)
  messages[0] = msg('user', [{ type: 'text', text: 'look at this screenshot' }, imagePart])
  const result = run({ messages })
  assert.ok(result)
  const checkpoint = result.messages[0]
  assert.equal(checkpoint.role, 'user')
  assert.ok(Array.isArray(checkpoint.content))
  assert.equal(checkpoint.content[0].type, 'text')
  assert.equal(checkpoint.content[0].text.includes('B'.repeat(2048)), false, 'raw base64 must not bloat checkpoint text')
  assert.match(checkpoint.content[0].text, /archived_attachment_index/)
  assert.deepEqual(checkpoint.content[1], imagePart)
  assert.equal(countChatTurns(result.messages), 14)
})

test('chat: tool calls and results stay paired across the fold boundary', () => {
  const messages = []
  for (let cycle = 0; cycle < 50; cycle += 1) {
    messages.push(msg('user', 'cycle-user-' + cycle))
    messages.push(msg('assistant', '', {
      tool_calls: [
        { id: 'call-a-' + cycle, type: 'function', function: { name: 'read_a', arguments: '{"cycle":' + cycle + ',"which":"a"}' } },
        { id: 'call-b-' + cycle, type: 'function', function: { name: 'read_b', arguments: '{"cycle":' + cycle + ',"which":"b"}' } },
      ],
    }))
    messages.push(msg('tool', 'result-a-' + cycle, { tool_call_id: 'call-a-' + cycle, name: 'read_a' }))
    messages.push(msg('tool', 'result-b-' + cycle, { tool_call_id: 'call-b-' + cycle, name: 'read_b' }))
    messages.push(msg('assistant', 'cycle-done-' + cycle))
  }
  assert.equal(foldChatMessages(messages, {})?.beforeTurns, 100)
  const result = run({ messages })
  assert.ok(result)
  assertChatToolPairs(result.messages)
  const retained = countChatTurns(result.messages)
  assert.ok(retained >= 14 && retained <= 16, 'safe cut should retain about fourteen turns; got ' + retained)
  for (let cycle = 0; cycle < 50; cycle += 1) {
    for (const text of ['cycle-user-', 'result-a-', 'result-b-', 'cycle-done-']) assertRecoverable(result, text + cycle)
    assertRecoverable(result, '{"cycle":' + cycle + ',"which":"a"}')
  }
})

test('chat: a late developer update with too few following turns folds older history and stays top-level', () => {
  const late = msg('developer', '<command_sessions>running 4242</command_sessions>')
  const messages = [...history(95), late, ...history(5, 95)]
  const result = run({ messages })
  assert.ok(result)
  assert.equal(result.messages[0].role, 'user')
  assert.match(result.messages[0].content, /pirten-continuation-checkpoint/)
  assert.equal(result.messages[0].content.includes('<command_sessions>'), false)
  assert.deepEqual(result.messages.filter((item) => item.role === 'developer'), [late])
  assert.equal(countChatTurns(result.messages), 14)
  assert.deepEqual(result.messages.slice(-28), messages.slice(-28))
  for (let turn = 0; turn < 100; turn += 1) {
    assertRecoverable(result, 'user-' + turn)
    assertRecoverable(result, 'assistant-' + turn)
  }
})

test('chat: a late system barrier with enough following turns keeps its complete prefix unchanged', () => {
  const prefix = [msg('system', 'first'), ...history(20), msg('system', 'late system instruction')]
  const messages = [...prefix, ...history(100, 20)]
  const result = run({ messages })
  assert.ok(result)
  assert.deepEqual(result.messages.slice(0, prefix.length), prefix)
  assert.equal(result.messages[prefix.length].role, 'user')
  assert.match(result.messages[prefix.length].content, /pirten-continuation-checkpoint/)
  assert.equal(countChatTurns(result.messages), 20 + 14)
  for (let turn = 0; turn < 100; turn += 1) {
    assertRecoverable(result, 'user-' + (20 + turn))
    assertRecoverable(result, 'assistant-' + (20 + turn))
  }
})

test('chat: unknown roles, malformed content or orphan tool results make folding a conservative no-op', () => {
  const unknown = history(100)
  unknown.splice(20, 0, { role: 'function', name: 'legacy', content: 'old-style' })
  assert.equal(run({ messages: unknown }), undefined)

  const badContent = history(100)
  badContent[0] = msg('user', [{ type: 'text', text: 42 }])
  assert.equal(run({ messages: badContent }), undefined)

  const orphan = history(100)
  orphan.splice(10, 0, msg('tool', 'orphan', { tool_call_id: 'missing-call' }))
  assert.equal(run({ messages: orphan }), undefined)

  const duplicate = history(100)
  duplicate.unshift(
    msg('assistant', null, { tool_calls: [{ id: 'dup', type: 'function', function: { name: 'x', arguments: '{}' } }] }),
    msg('tool', 'one', { tool_call_id: 'dup' }),
    msg('assistant', null, { tool_calls: [{ id: 'dup', type: 'function', function: { name: 'x', arguments: '{}' } }] }),
    msg('tool', 'two', { tool_call_id: 'dup' }),
  )
  assert.equal(run({ messages: duplicate }), undefined)
})

test('chat: assistant messages with null content and tool calls are valid and fold', () => {
  const messages = [msg('system', 's')]
  for (let turn = 0; turn < 100; turn += 1) {
    messages.push(msg('user', 'u-' + turn))
    messages.push(msg('assistant', null, { tool_calls: [{ id: 'c-' + turn, type: 'function', function: { name: 'do', arguments: '{"turn":' + turn + '}' } }] }))
    messages.push(msg('tool', 'out-' + turn, { tool_call_id: 'c-' + turn }))
  }
  const result = run({ messages })
  assert.ok(result)
  assertChatToolPairs(result.messages)
  const cp = result.messages[1]
  assert.match(cp.content, /pirten-continuation-checkpoint/)
  for (let turn = 0; turn < 100; turn += 1) assertRecoverable(result, 'out-' + turn)
})

test('chat: outbound redaction masks text, content parts, reasoning and tool arguments without touching opaque fields', () => {
  const secret = 'sk-proj-TestKey1234567890'
  const body = {
    model: 'gemini-4-neon-high',
    messages: [
      msg('system', 'keep disk-usage and ' + secret),
      msg('user', [{ type: 'text', text: 'token ' + secret }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + secret } }]),
      msg('assistant', 'visible ' + secret, {
        reasoning_content: 'thinking ' + secret,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{"key":"' + secret + '"}' } }],
      }),
      msg('tool', 'tool saw ' + secret, { tool_call_id: 'c1' }),
    ],
  }
  const result = run(body)
  assert.ok(result)
  assert.equal(result.messages[0].content, 'keep disk-usage and [REDACTED_KEY]')
  assert.equal(result.messages[1].content[0].text, 'token [REDACTED_KEY]')
  assert.equal(result.messages[1].content[1].image_url.url, 'data:image/png;base64,' + secret)
  assert.equal(result.messages[2].content, 'visible [REDACTED_KEY]')
  assert.equal(result.messages[2].reasoning_content, 'thinking [REDACTED_KEY]')
  assert.equal(JSON.parse(result.messages[2].tool_calls[0].function.arguments).key, '[REDACTED_KEY]')
  assert.equal(result.messages[3].content, 'tool saw [REDACTED_KEY]')
})

test('chat: only Chat protocol on configured provider ids is handled', () => {
  const body = { messages: history(100) }
  assert.equal(run(body, { provider: 'unrelated' }), undefined)
  assert.equal(run(body, { protocol: 'responses' }), undefined)
  assert.equal(run(body, { options: { enabled: false } }), undefined)
  assert.ok(run(body, { provider: 'pirten' }))
})
