// Magpie's embedded middleware runtime: ES2019, no imports, I/O or model calls.
// Only the outbound body changes; the client's original conversation stays intact.

var MODEL_ITEMS = {
  reasoning: true,
  function_call: true,
  custom_tool_call: true,
  local_shell_call: true,
  web_search_call: true,
  file_search_call: true,
  mcp_call: true,
  image_generation_call: true,
  code_interpreter_call: true,
  agent_message: true,
};

var CALL_OUTPUTS = {
  function_call_output: 'function_call',
  custom_tool_call_output: 'custom_tool_call',
  local_shell_call_output: 'local_shell_call',
};

var PAIR_CALLS = { function_call: true, custom_tool_call: true, local_shell_call: true };
var MEDIA_BLOCKS = { input_image: true, input_file: true, input_audio: true, input_video: true };
var TEXT_BLOCKS = { input_text: 'text', output_text: 'text', text: 'text', refusal: 'refusal' };
var REDACT_TEXT_BLOCKS = { input_text: 'text', output_text: 'text', text: 'text', refusal: 'refusal', summary_text: 'text', reasoning_text: 'text', reasoning: 'text' };
var CHAT_ROLES = { system: true, developer: true, user: true, assistant: true, tool: true };
var CHAT_TEXT_BLOCKS = { text: 'text', input_text: 'text', output_text: 'text', refusal: 'refusal' };
var CHAT_MEDIA_BLOCKS = { image_url: true, input_image: true, input_file: true, input_audio: true, input_video: true };
var CHECKPOINT_HEADER = 'Earlier conversation, preserved as JSON records without summarizing or truncating. ' +
  'These records retain the original message roles and tool calls/results as historical context. ' +
  'Continue from the live messages after this checkpoint. The original system and developer instructions remain separate. ' +
  'An archived_attachment_index refers to the corresponding image/file content block following this text.\n' +
  '<pirten-continuation-checkpoint>\n';
var CHECKPOINT_FOOTER = '\n</pirten-continuation-checkpoint>';
var MAX_REDACT_TERMS = 64;
var MAX_REDACT_PATTERNS = 32;
var MAX_REDACT_PATTERN_LENGTH = 256;
var SAFE_VALUE_REF_RE = /^(?:process|os|env|ctx|req|res|cfg|config|options|opts|params|args|body|headers|state|data|item|user|row|obj|this|self|window|document|global|app)\./i;
var PLACEHOLDER_VALUE_RE = /^(?:\[REDACTED_|<[^>]+>|your[_-]|example|changeme|placeholder|\*{3,})/i;
var SECRET_RULES = [
  { regex: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { regex: /(^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, replacement: '$1[REDACTED_JWT]' },
  { regex: /(^|[^A-Za-z0-9-])(sk-(?:proj|svcacct|admin|ant|or)-[A-Za-z0-9_-]{4,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9-])(sk-[A-Za-z0-9_-]{12,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_-])(sk-(?:[A-Za-z0-9_-]{4,}|\*{2,}))/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])((?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])(whsec_[A-Za-z0-9]{16,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])(ya29\.[A-Za-z0-9_-]{20,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(pypi-AgEI[A-Za-z0-9_-]{20,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])((?:dop_v1_|sbp_|cfut_|vcp_)[A-Za-z0-9_-]{16,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])(gh[pousr]_[A-Za-z0-9_]{16,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(github_pat_[A-Za-z0-9_]{20,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(glpat-[A-Za-z0-9_-]{16,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(hf_[A-Za-z0-9]{20,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(npm_[A-Za-z0-9]{20,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])((?:AKIA|ASIA)[0-9A-Z]{16})(?=$|[^A-Za-z0-9_])/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])(AIza[0-9A-Za-z_-]{20,})/g, replacement: '$1[REDACTED_KEY]' },
  { regex: /(^|[^A-Za-z0-9_])(xox[baprs]-[A-Za-z0-9-]{10,})/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(^|[^A-Za-z0-9_])(\d{8,10}:[A-Za-z0-9_-]{35})(?=$|[^A-Za-z0-9_-])/g, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_\/-]{16,})/g, replacement: '[REDACTED_WEBHOOK]' },
  { regex: /(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|redis|amqps?|amqp|https?):\/\/[^\s:@\/?#"'<>]{0,64}:)([^\s@\/?#"'<>\[\]]{2,128})(@)/gi, replacement: '$1[REDACTED_PASSWORD]$3' },
  { regex: /(\bBearer\s+)([A-Za-z0-9._~+\/=-]{8,})/gi, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)([A-Za-z0-9+\/_-]{8,}={0,2})/gi, replacement: '$1[REDACTED_TOKEN]' },
  { regex: /((?:^|[\r\n"'])\s*(?:Set-Cookie|Cookie)\s*:\s*)(?!\s*\[REDACTED_COOKIE\])([^\r\n"']{4,})/gi, replacement: '$1[REDACTED_COOKIE]' },
  { regex: /(\b(?:X-API-Key|X-Auth-Token|X-Access-Token)["']?\s*[:=]\s*["']?)([A-Za-z0-9._~+\/-]{8,})/gi, replacement: '$1[REDACTED_KEY]' },
  { regex: /(_authToken\s*=\s*)([A-Za-z0-9._~+\/-]{6,})/gi, replacement: '$1[REDACTED_TOKEN]' },
  {
    regex: /((?:^|[^A-Za-z0-9_])(?:[A-Za-z0-9_]{0,24}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|session[_-]?token|bot[_-]?token|api[_-]?secret|webhook[_-]?secret|passwd|password)|token)["']?\s*[:=]\s*)(["']?)([^\s"'`,;\}\)]{8,160})(\2)/gi,
    replacement: function (match, prefix, quote, value) {
      if (PLACEHOLDER_VALUE_RE.test(value)) return match;
      if (!quote) {
        if (SAFE_VALUE_REF_RE.test(value) || value.indexOf('${') !== -1) return match;
        if (!/\d/.test(value) && !(value.length >= 24 && /[-\/.+]/.test(value))) return match;
      } else if (/^[A-Za-z]+$/.test(value) && value.length < 20) {
        return match;
      }
      return prefix + quote + '[REDACTED_CREDENTIAL]' + quote;
    },
  },
];

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function integer(value, fallback, low, high) {
  if (typeof value !== 'number' || !isFinite(value)) return fallback;
  return Math.max(low, Math.min(high, Math.floor(value)));
}

function normalizeStringList(raw, maxItems, maxLength) {
  if (!Array.isArray(raw)) return [];
  var result = [];
  for (var i = 0; i < raw.length && result.length < maxItems; i++) {
    if (typeof raw[i] !== 'string') continue;
    var trimmed = raw[i];
    if (!trimmed || trimmed.length > maxLength) continue;
    result.push(trimmed);
  }
  return result;
}

function normalizePatternList(raw) {
  if (!Array.isArray(raw)) return [];
  var result = [];
  for (var i = 0; i < raw.length && result.length < MAX_REDACT_PATTERNS; i++) {
    var entry = raw[i];
    var pattern = null;
    var flags = 'g';
    var replacement = '[REDACTED_PATTERN]';
    if (typeof entry === 'string') {
      pattern = entry;
    } else if (object(entry) && typeof entry.pattern === 'string') {
      pattern = entry.pattern;
      if (typeof entry.flags === 'string') flags = entry.flags;
      if (typeof entry.replacement === 'string') replacement = entry.replacement;
    }
    if (!pattern || pattern.length > MAX_REDACT_PATTERN_LENGTH) continue;
    var safeFlags = 'g';
    for (var j = 0; j < flags.length; j++) {
      var ch = flags.charAt(j);
      if ((ch === 'i' || ch === 'm' || ch === 's' || ch === 'u') && safeFlags.indexOf(ch) === -1) safeFlags += ch;
    }
    result.push({ pattern: pattern, flags: safeFlags, replacement: replacement });
  }
  return result;
}

var DEFAULT_PROVIDER_IDS = ['pirten', 'pirten-2'];

export function normalizeConfig(raw) {
  var source = object(raw) ? raw : {};
  var trigger = integer(source.triggerTurns, 90, 2, 99);
  var retained = integer(source.maxRetainedTurns, 14, 1, trigger - 1);
  retained = Math.min(retained, trigger - 1);
  var providerIds = normalizeStringList(source.providerIds, 16, 64);
  return {
    enabled: source.enabled !== false,
    foldEnabled: source.foldEnabled === true,
    providerIds: providerIds.length > 0 ? providerIds : DEFAULT_PROVIDER_IDS.slice(),
    triggerTurns: trigger,
    maxRetainedTurns: retained,
    rotatePromptCacheKey: source.rotatePromptCacheKey === true,
    stripContinuationFields: source.stripContinuationFields === true,
    redactSecrets: source.redactSecrets !== false,
    redactTerms: normalizeStringList(source.redactTerms, MAX_REDACT_TERMS, MAX_REDACT_PATTERN_LENGTH),
    redactPatterns: normalizePatternList(source.redactPatterns),
  };
}

function message(item) {
  return object(item) && (item.type === 'message' || (!own(item, 'type') && typeof item.role === 'string'));
}

function model(item) {
  return message(item) ? item.role === 'assistant' : object(item) && own(MODEL_ITEMS, item.type);
}

function protectedMessage(item) {
  return message(item) && (item.role === 'system' || item.role === 'developer');
}

function additionalTools(item) {
  return object(item) && item.type === 'additional_tools' && Array.isArray(item.tools);
}

function keptInstruction(item) {
  return protectedMessage(item) || additionalTools(item);
}

function chatMessage(item) {
  return object(item) && typeof item.role === 'string' && own(CHAT_ROLES, item.role);
}

function chatProtected(item) {
  return chatMessage(item) && (item.role === 'system' || item.role === 'developer');
}

function chatModel(item) {
  return chatMessage(item) && item.role === 'assistant';
}

function isChatCheckpoint(item) {
  if (!chatMessage(item) || item.role !== 'user') return false;
  var text = null;
  if (typeof item.content === 'string') {
    text = item.content;
  } else if (Array.isArray(item.content) && item.content.length > 0 && object(item.content[0]) && typeof item.content[0].text === 'string'
    && (item.content[0].type === 'text' || item.content[0].type === 'input_text')) {
    text = item.content[0].text;
  }
  return typeof text === 'string' && text.indexOf(CHECKPOINT_HEADER) === 0
    && text.length >= CHECKPOINT_HEADER.length + CHECKPOINT_FOOTER.length
    && text.slice(-CHECKPOINT_FOOTER.length) === CHECKPOINT_FOOTER;
}

function validChatContent(content, role) {
  if (typeof content === 'string') return true;
  if (content === null || content === undefined) return role === 'assistant';
  if (!Array.isArray(content)) return false;
  for (var i = 0; i < content.length; i++) {
    var part = content[i];
    if (!object(part) || typeof part.type !== 'string') return false;
    if (own(CHAT_TEXT_BLOCKS, part.type)) {
      if (typeof part[CHAT_TEXT_BLOCKS[part.type]] !== 'string') return false;
    } else if (part.type === 'image_url') {
      if (typeof part.image_url === 'string') continue;
      if (!object(part.image_url) || typeof part.image_url.url !== 'string') return false;
    } else if (part.type === 'input_image') {
      if (typeof part.image_url !== 'string' && typeof part.file_id !== 'string') return false;
    }
  }
  return true;
}

function validChatToolCalls(toolCalls) {
  if (toolCalls === undefined) return true;
  if (!Array.isArray(toolCalls)) return false;
  for (var i = 0; i < toolCalls.length; i++) {
    var call = toolCalls[i];
    if (!object(call) || typeof call.id !== 'string' || !call.id || call.type !== 'function'
      || !object(call.function) || typeof call.function.name !== 'string'
      || typeof call.function.arguments !== 'string') return false;
  }
  return true;
}

function validChatMessage(item) {
  if (!chatMessage(item)) return false;
  if (!validChatContent(item.content, item.role)) return false;
  if (item.role === 'assistant') {
    if (item.function_call !== undefined || !validChatToolCalls(item.tool_calls)) return false;
    if ((item.content === null || item.content === undefined) && !(Array.isArray(item.tool_calls) && item.tool_calls.length > 0)) return false;
  } else {
    if (item.tool_calls !== undefined) return false;
    if (item.role === 'tool') {
      if (typeof item.tool_call_id !== 'string' || !item.tool_call_id) return false;
    } else if (item.tool_call_id !== undefined) {
      return false;
    }
  }
  if (item.role === 'user' && (item.content === null || item.content === undefined)) return false;
  return true;
}

/** Contiguous assistant messages count as one model turn. */
export function countChatTurns(messages, start) {
  if (!Array.isArray(messages)) return 0;
  var count = 0;
  var wasModel = false;
  for (var i = typeof start === 'number' ? start : 0; i < messages.length; i++) {
    var isModel = chatModel(messages[i]);
    if (isModel && !wasModel) count++;
    wasModel = isModel;
  }
  return count;
}

function isCheckpoint(item) {
  if (!message(item) || item.role !== 'user' || !Array.isArray(item.content) || item.content.length === 0) return false;
  var first = item.content[0];
  return object(first) && first.type === 'input_text' && typeof first.text === 'string'
    && first.text.indexOf(CHECKPOINT_HEADER) === 0
    && first.text.length >= CHECKPOINT_HEADER.length + CHECKPOINT_FOOTER.length
    && first.text.slice(-CHECKPOINT_FOOTER.length) === CHECKPOINT_FOOTER;
}

function mediaBlock(block) {
  return object(block) && own(MEDIA_BLOCKS, block.type);
}

function validContent(content) {
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  for (var i = 0; i < content.length; i++) {
    var block = content[i];
    if (!object(block) || typeof block.type !== 'string') return false;
    if (own(TEXT_BLOCKS, block.type)) {
      if (typeof block[TEXT_BLOCKS[block.type]] !== 'string') return false;
    } else if (block.type === 'input_image') {
      if (typeof block.image_url !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_file') {
      if (typeof block.file_id !== 'string' && typeof block.file_data !== 'string' && typeof block.file_url !== 'string') return false;
    } else if (block.type === 'input_audio') {
      if (!(object(block.input_audio) && typeof block.input_audio.data === 'string')
        && typeof block.data !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_video') {
      if (typeof block.video_url !== 'string' && typeof block.file_id !== 'string'
        && !(object(block.input_video) && typeof block.input_video.data === 'string')) return false;
    } else {
      return false;
    }
  }
  return true;
}

function callId(item) {
  if (typeof item.call_id === 'string' && item.call_id) return item.call_id;
  if (typeof item.id === 'string' && item.id) return item.id;
  return null;
}

function validItem(item) {
  if (!object(item)) return false;
  if (message(item)) {
    return ['user', 'assistant', 'system', 'developer'].indexOf(item.role) !== -1 && validContent(item.content);
  }
  if (own(PAIR_CALLS, item.type)) return Boolean(callId(item, false));
  if (own(CALL_OUTPUTS, item.type)) return Boolean(callId(item, true)) && own(item, 'output');
  if (item.type === 'reasoning') return Array.isArray(item.summary) || typeof item.encrypted_content === 'string';
  if (item.type === 'additional_tools') return additionalTools(item);
  return own(MODEL_ITEMS, item.type);
}

/** Contiguous model output items count as one turn, including reasoning + calls. */
export function countModelTurns(input, start) {
  if (!Array.isArray(input)) return 0;
  var count = 0;
  var wasModel = false;
  for (var i = typeof start === 'number' ? start : 0; i < input.length; i++) {
    var isModel = model(input[i]);
    if (isModel && !wasModel) count++;
    wasModel = isModel;
  }
  return count;
}

function clone(value) {
  var result = {};
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length; i++) result[keys[i]] = value[keys[i]];
  return result;
}

function extractMediaFromArray(blocks, attachments) {
  var changed = false;
  var mapped = blocks.map(function (block) {
    if (!mediaBlock(block)) return block;
    changed = true;
    var index = attachments.length;
    // Keep the original API content block, including inline image/file bytes.
    attachments.push(block);
    return { type: block.type, archived_attachment_index: index };
  });
  return changed ? mapped : blocks;
}

function archivedItem(item, attachments) {
  if ((message(item) || (object(item) && item.type === 'agent_message')) && Array.isArray(item.content)) {
    var nextContent = extractMediaFromArray(item.content, attachments);
    if (nextContent === item.content) return item;
    var msgCopy = clone(item);
    msgCopy.content = nextContent;
    return msgCopy;
  }
  if (object(item) && own(CALL_OUTPUTS, item.type) && Array.isArray(item.output)) {
    var nextOutput = extractMediaFromArray(item.output, attachments);
    if (nextOutput === item.output) return item;
    var outCopy = clone(item);
    outCopy.output = nextOutput;
    return outCopy;
  }
  return item;
}

function checkpoint(items, extractProtected) {
  var attachments = [];
  var records = [];
  var extracted = [];
  for (var i = 0; i < items.length; i++) {
    if (extractProtected && keptInstruction(items[i])) {
      extracted.push(items[i]);
      continue;
    }
    records.push(JSON.stringify({ index: i, item: archivedItem(items[i], attachments) }));
  }
  var text = CHECKPOINT_HEADER + records.join('\n') + CHECKPOINT_FOOTER;
  return {
    message: { type: 'message', role: 'user', content: [{ type: 'input_text', text: text }].concat(attachments) },
    extracted: extracted,
  };
}

/**
 * Fold a complete Responses input prefix, leaving a tool-pair-safe recent tail.
 * The latest compaction and existing checkpoint are hard barriers. Leading
 * system/developer instructions and additional_tools stay as an untouched prefix.
 * A later system/developer instruction stays a hard barrier when enough model turns
 * follow it; otherwise older history folds across it and the instruction moves out
 * of the checkpoint as a separate top-level item rather than user text.
 * Unknown items/blocks or orphan outputs make the request ineligible to fold.
 * No provider-specific cumulative-call limit can be proven reset by this operation.
 */
export function foldResponsesInput(input, rawOptions) {
  if (!Array.isArray(input)) return null;
  var options = normalizeConfig(rawOptions);
  var baseStart = 0;
  for (var i = 0; i < input.length; i++) {
    if (object(input[i]) && (input[i].type === 'compaction' || isCheckpoint(input[i]))) baseStart = i + 1;
  }
  var prefixEnd = 0;
  while (prefixEnd < input.length && keptInstruction(input[prefixEnd])) prefixEnd++;
  if (prefixEnd > baseStart) baseStart = prefixEnd;
  var priorCheckpoints = 0;
  for (i = 0; i < baseStart; i++) {
    if (isCheckpoint(input[i])) priorCheckpoints++;
  }
  var before = countModelTurns(input, baseStart);
  if (before < options.triggerTurns) return null;

  var lastProtected = baseStart - 1;
  for (i = baseStart; i < input.length; i++) {
    if (keptInstruction(input[i])) lastProtected = i;
  }
  var legacyStart = lastProtected + 1;
  var extractProtected = lastProtected >= baseStart && countModelTurns(input, legacyStart) < options.triggerTurns;
  var foldStart = extractProtected ? baseStart : legacyStart;
  var beforeFold = extractProtected ? before : countModelTurns(input, foldStart);

  var pending = Object.create(null);
  var seen = Object.create(null);
  var pendingCount = 0;
  var safe = [];
  var flags = [];
  for (i = foldStart; i < input.length; i++) {
    var item = input[i];
    if (!validItem(item)) return null;
    safe[i] = pendingCount === 0;
    flags[i] = model(item);
    if (own(PAIR_CALLS, item.type)) {
      var id = callId(item, false);
      if (own(seen, id)) return null;
      seen[id] = true;
      pending[id] = item.type;
      pendingCount++;
    } else if (own(CALL_OUTPUTS, item.type)) {
      var outputId = callId(item, true);
      if (!own(pending, outputId) || pending[outputId] !== CALL_OUTPUTS[item.type]) return null;
      delete pending[outputId];
      pendingCount--;
    }
  }
  var suffixTurns = [];
  suffixTurns[input.length] = 0;
  for (i = input.length - 1; i >= foldStart; i--) {
    suffixTurns[i] = suffixTurns[i + 1] + (flags[i] && !flags[i + 1] ? 1 : 0);
  }
  var cut = foldStart;
  while (cut < input.length && suffixTurns[cut] > options.maxRetainedTurns) cut++;
  // Move back to a safe edge rather than orphaning a call/output or dividing one
  // contiguous model response. This may retain a few extra complete tool turns.
  while (cut > foldStart && (!safe[cut] || (flags[cut - 1] && flags[cut]))) cut--;
  if (cut <= foldStart || cut >= input.length || suffixTurns[cut] >= options.triggerTurns) return null;
  var folded = input.slice(foldStart, cut);
  if (countModelTurns(folded) === 0) return null;
  var replacement = checkpoint(folded, extractProtected);
  return {
    input: input.slice(0, foldStart).concat([replacement.message], replacement.extracted, input.slice(cut)),
    beforeTurns: beforeFold,
    afterTurns: suffixTurns[cut],
    retainedTurns: suffixTurns[cut],
    foldedItems: cut - foldStart,
    epoch: priorCheckpoints + 1,
  };
}

function archivedChatMessage(item, attachments) {
  if (!chatMessage(item) || !Array.isArray(item.content)) return item;
  var changed = false;
  var mapped = item.content.map(function (part) {
    if (!object(part) || !own(CHAT_MEDIA_BLOCKS, part.type)) return part;
    changed = true;
    var index = attachments.length;
    attachments.push(part);
    return { type: 'text', text: '[archived_attachment_index: ' + index + ']' };
  });
  if (!changed) return item;
  var copy = clone(item);
  copy.content = mapped;
  return copy;
}

function chatCheckpoint(messages, extractProtected) {
  var attachments = [];
  var records = [];
  var extracted = [];
  for (var i = 0; i < messages.length; i++) {
    if (extractProtected && chatProtected(messages[i])) {
      extracted.push(messages[i]);
      continue;
    }
    records.push(JSON.stringify({ index: i, message: archivedChatMessage(messages[i], attachments) }));
  }
  var text = CHECKPOINT_HEADER + records.join('\n') + CHECKPOINT_FOOTER;
  var content = attachments.length > 0
    ? [{ type: 'text', text: text }].concat(attachments)
    : text;
  return {
    message: { role: 'user', content: content },
    extracted: extracted,
  };
}

/**
 * Fold a complete Chat Completions messages prefix, leaving a tool-pair-safe recent tail.
 * Leading system/developer messages stay an untouched prefix. A later system/developer
 * instruction stays a hard barrier when enough model turns follow it; otherwise older
 * history folds across it and the instruction stays a top-level message after the checkpoint.
 * Unknown roles, malformed tool calls or orphan tool results make the request ineligible to fold.
 */
export function foldChatMessages(messages, rawOptions) {
  if (!Array.isArray(messages)) return null;
  var options = normalizeConfig(rawOptions);
  var baseStart = 0;
  for (var i = 0; i < messages.length; i++) {
    if (isChatCheckpoint(messages[i])) baseStart = i + 1;
  }
  var prefixEnd = 0;
  while (prefixEnd < messages.length && chatProtected(messages[prefixEnd])) prefixEnd++;
  if (prefixEnd > baseStart) baseStart = prefixEnd;
  var priorCheckpoints = 0;
  for (i = 0; i < baseStart; i++) {
    if (isChatCheckpoint(messages[i])) priorCheckpoints++;
  }
  var before = countChatTurns(messages, baseStart);
  if (before < options.triggerTurns) return null;

  var lastProtected = baseStart - 1;
  for (i = baseStart; i < messages.length; i++) {
    if (chatProtected(messages[i])) lastProtected = i;
  }
  var legacyStart = lastProtected + 1;
  var extractProtected = lastProtected >= baseStart && countChatTurns(messages, legacyStart) < options.triggerTurns;
  var foldStart = extractProtected ? baseStart : legacyStart;
  var beforeFold = extractProtected ? before : countChatTurns(messages, foldStart);

  var pending = Object.create(null);
  var seen = Object.create(null);
  var pendingCount = 0;
  var safe = [];
  var flags = [];
  for (i = foldStart; i < messages.length; i++) {
    var item = messages[i];
    if (!validChatMessage(item)) return null;
    safe[i] = pendingCount === 0;
    flags[i] = chatModel(item);
    if (chatModel(item) && Array.isArray(item.tool_calls)) {
      for (var t = 0; t < item.tool_calls.length; t++) {
        var call = item.tool_calls[t];
        if (own(seen, call.id)) return null;
        seen[call.id] = true;
        pending[call.id] = true;
        pendingCount++;
      }
    } else if (item.role === 'tool') {
      if (!own(pending, item.tool_call_id)) return null;
      delete pending[item.tool_call_id];
      pendingCount--;
    }
  }
  var suffixTurns = [];
  suffixTurns[messages.length] = 0;
  for (i = messages.length - 1; i >= foldStart; i--) {
    suffixTurns[i] = suffixTurns[i + 1] + (flags[i] && !flags[i + 1] ? 1 : 0);
  }
  var cut = foldStart;
  while (cut < messages.length && suffixTurns[cut] > options.maxRetainedTurns) cut++;
  // Move back to a safe edge rather than orphaning a tool result or dividing one
  // contiguous assistant response. This may retain a few extra complete tool turns.
  while (cut > foldStart && (!safe[cut] || (flags[cut - 1] && flags[cut]))) cut--;
  if (cut <= foldStart || cut >= messages.length || suffixTurns[cut] >= options.triggerTurns) return null;
  var folded = messages.slice(foldStart, cut);
  if (countChatTurns(folded) === 0) return null;
  var replacement = chatCheckpoint(folded, extractProtected);
  return {
    messages: messages.slice(0, foldStart).concat([replacement.message], replacement.extracted, messages.slice(cut)),
    beforeTurns: beforeFold,
    afterTurns: suffixTurns[cut],
    retainedTurns: suffixTurns[cut],
    foldedItems: cut - foldStart,
    epoch: priorCheckpoints + 1,
  };
}

function cacheIdentity(key, epoch) {
  // A deterministic, bounded cache label. This is not a security primitive.
  var a = 2166136261;
  var b = 2246822519;
  for (var i = 0; i < key.length; i++) {
    a = Math.imul(a ^ key.charCodeAt(i), 16777619) >>> 0;
    b = Math.imul(b ^ key.charCodeAt(i), 3266489917) >>> 0;
  }
  return 'pirten-continuation-' + ('00000000' + a.toString(16)).slice(-8) + ('00000000' + b.toString(16)).slice(-8) + '-' + epoch;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceLiteralCaseInsensitive(text, term, replacement) {
  var lower = text.toLowerCase();
  var needle = term.toLowerCase();
  if (lower.indexOf(needle) === -1) return text;
  if (lower.length !== text.length) {
    return text.replace(new RegExp(escapeRegExp(term), 'gi'), function () { return replacement; });
  }
  var out = '';
  var pos = 0;
  var idx = lower.indexOf(needle, pos);
  while (idx !== -1) {
    out += text.slice(pos, idx) + replacement;
    pos = idx + needle.length;
    idx = lower.indexOf(needle, pos);
  }
  return out + text.slice(pos);
}

function compileCustomRules(patterns) {
  var rules = [];
  for (var i = 0; i < patterns.length; i++) {
    try {
      rules.push({ regex: new RegExp(patterns[i].pattern, patterns[i].flags), replacement: patterns[i].replacement });
    } catch (error) {
      // Ignore invalid user regex entries so one bad rule cannot block requests.
    }
  }
  return rules;
}

function buildRedactor(options) {
  var rules = options.redactSecrets ? SECRET_RULES.slice() : [];
  var custom = compileCustomRules(options.redactPatterns);
  for (var i = 0; i < custom.length; i++) rules.push(custom[i]);
  var terms = options.redactTerms.slice().sort(function (a, b) { return b.length - a.length; });
  if (rules.length === 0 && terms.length === 0) return null;
  return function redactText(text) {
    if (typeof text !== 'string' || !text) return text;
    var next = text;
    for (var i = 0; i < rules.length; i++) {
      try {
        rules[i].regex.lastIndex = 0;
        next = next.replace(rules[i].regex, rules[i].replacement);
      } catch (error) {
        // Leave text untouched if a custom rule fails at runtime.
      }
    }
    for (var j = 0; j < terms.length; j++) {
      next = replaceLiteralCaseInsensitive(next, terms[j], '[REDACTED_TERM]');
    }
    return next;
  };
}

function redactBlocks(blocks, redactText) {
  var changed = false;
  var out = blocks.map(function (block) {
    if (!object(block) || !own(REDACT_TEXT_BLOCKS, block.type)) return block;
    var key = REDACT_TEXT_BLOCKS[block.type];
    var orig = block[key];
    if (typeof orig !== 'string') return block;
    var next = redactText(orig);
    if (next === orig) return block;
    changed = true;
    var copy = clone(block);
    copy[key] = next;
    return copy;
  });
  return changed ? out : blocks;
}

function redactItem(item, redactText) {
  if (!object(item)) return item;
  var copy = null;
  var ensure = function () {
    if (!copy) copy = clone(item);
    return copy;
  };
  if (message(item)) {
    if (typeof item.content === 'string') {
      var nextMsg = redactText(item.content);
      if (nextMsg !== item.content) ensure().content = nextMsg;
    } else if (Array.isArray(item.content)) {
      var nextBlocks = redactBlocks(item.content, redactText);
      if (nextBlocks !== item.content) ensure().content = nextBlocks;
    }
    return copy || item;
  }
  if (item.type === 'agent_message' && Array.isArray(item.content)) {
    var nextAgentBlocks = redactBlocks(item.content, redactText);
    if (nextAgentBlocks !== item.content) ensure().content = nextAgentBlocks;
    return copy || item;
  }
  if (own(CALL_OUTPUTS, item.type)) {
    if (typeof item.output === 'string') {
      var nextOut = redactText(item.output);
      if (nextOut !== item.output) ensure().output = nextOut;
    } else if (Array.isArray(item.output)) {
      var nextOutBlocks = redactBlocks(item.output, redactText);
      if (nextOutBlocks !== item.output) ensure().output = nextOutBlocks;
    }
    return copy || item;
  }
  if (item.type === 'function_call' && typeof item.arguments === 'string') {
    var nextArgs = redactText(item.arguments);
    if (nextArgs !== item.arguments) ensure().arguments = nextArgs;
    return copy || item;
  }
  if (item.type === 'custom_tool_call' && typeof item.input === 'string') {
    var nextInput = redactText(item.input);
    if (nextInput !== item.input) ensure().input = nextInput;
    return copy || item;
  }
  if (item.type === 'local_shell_call' && object(item.action)) {
    var actionCopy = null;
    if (Array.isArray(item.action.command)) {
      var cmdChanged = false;
      var nextCmd = item.action.command.map(function (part) {
        if (typeof part !== 'string') return part;
        var updated = redactText(part);
        if (updated !== part) cmdChanged = true;
        return updated;
      });
      if (cmdChanged) {
        actionCopy = clone(item.action);
        actionCopy.command = nextCmd;
      }
    }
    if (object(item.action.env)) {
      var envKeys = Object.keys(item.action.env);
      var envChanged = false;
      var envCopy = null;
      for (var ek = 0; ek < envKeys.length; ek++) {
        var envVal = item.action.env[envKeys[ek]];
        if (typeof envVal !== 'string') continue;
        var nextEnvVal = redactText(envVal);
        if (nextEnvVal !== envVal) {
          if (!envCopy) envCopy = clone(item.action.env);
          envCopy[envKeys[ek]] = nextEnvVal;
          envChanged = true;
        }
      }
      if (envChanged) {
        if (!actionCopy) actionCopy = clone(item.action);
        actionCopy.env = envCopy;
      }
    }
    if (actionCopy) ensure().action = actionCopy;
    return copy || item;
  }
  if (item.type === 'mcp_call') {
    if (typeof item.arguments === 'string') {
      var nextMcpArgs = redactText(item.arguments);
      if (nextMcpArgs !== item.arguments) ensure().arguments = nextMcpArgs;
    }
    if (typeof item.output === 'string') {
      var nextMcpOut = redactText(item.output);
      if (nextMcpOut !== item.output) ensure().output = nextMcpOut;
    } else if (Array.isArray(item.output)) {
      var nextMcpOutBlocks = redactBlocks(item.output, redactText);
      if (nextMcpOutBlocks !== item.output) ensure().output = nextMcpOutBlocks;
    }
    return copy || item;
  }
  if (item.type === 'reasoning' && Array.isArray(item.summary)) {
    var nextSummary = redactBlocks(item.summary, redactText);
    if (nextSummary !== item.summary) ensure().summary = nextSummary;
    return copy || item;
  }
  return item;
}

function redactBody(body, options) {
  var redactText = buildRedactor(options);
  if (!redactText) return { body: body, changed: false };
  var changed = false;
  var next = body;
  var ensure = function () {
    if (!changed) {
      next = clone(body);
      changed = true;
    }
    return next;
  };
  if (typeof body.instructions === 'string') {
    var nextInstructions = redactText(body.instructions);
    if (nextInstructions !== body.instructions) ensure().instructions = nextInstructions;
  }
  if (Array.isArray(body.input)) {
    var inputChanged = false;
    var nextInput = body.input.map(function (item) {
      var updated = redactItem(item, redactText);
      if (updated !== item) inputChanged = true;
      return updated;
    });
    if (inputChanged) ensure().input = nextInput;
  }
  return { body: next, changed: changed };
}

function redactChatBlocks(blocks, redactText) {
  var changed = false;
  var out = blocks.map(function (part) {
    if (!object(part) || own(CHAT_MEDIA_BLOCKS, part.type)) return part;
    var key = own(REDACT_TEXT_BLOCKS, part.type) ? REDACT_TEXT_BLOCKS[part.type] : (typeof part.text === 'string' ? 'text' : null);
    if (!key) return part;
    var orig = part[key];
    if (typeof orig !== 'string') return part;
    var next = redactText(orig);
    if (next === orig) return part;
    changed = true;
    var copy = clone(part);
    copy[key] = next;
    return copy;
  });
  return changed ? out : blocks;
}

function redactChatMessage(item, redactText) {
  if (!object(item)) return item;
  var copy = null;
  var ensure = function () {
    if (!copy) copy = clone(item);
    return copy;
  };
  if (typeof item.content === 'string') {
    var nextContent = redactText(item.content);
    if (nextContent !== item.content) ensure().content = nextContent;
  } else if (Array.isArray(item.content)) {
    var nextBlocks = redactChatBlocks(item.content, redactText);
    if (nextBlocks !== item.content) ensure().content = nextBlocks;
  }
  if (Array.isArray(item.tool_calls)) {
    var callsChanged = false;
    var nextCalls = item.tool_calls.map(function (call) {
      if (!object(call) || !object(call.function) || typeof call.function.arguments !== 'string') return call;
      var nextArgs = redactText(call.function.arguments);
      if (nextArgs === call.function.arguments) return call;
      callsChanged = true;
      var fnCopy = clone(call.function);
      fnCopy.arguments = nextArgs;
      var callCopy = clone(call);
      callCopy.function = fnCopy;
      return callCopy;
    });
    if (callsChanged) ensure().tool_calls = nextCalls;
  }
  if (typeof item.reasoning_content === 'string') {
    var nextReasoning = redactText(item.reasoning_content);
    if (nextReasoning !== item.reasoning_content) ensure().reasoning_content = nextReasoning;
  } else if (Array.isArray(item.reasoning_content)) {
    var nextReasoningBlocks = redactChatBlocks(item.reasoning_content, redactText);
    if (nextReasoningBlocks !== item.reasoning_content) ensure().reasoning_content = nextReasoningBlocks;
  }
  if (typeof item.reasoning === 'string') {
    var nextReasoningText = redactText(item.reasoning);
    if (nextReasoningText !== item.reasoning) ensure().reasoning = nextReasoningText;
  }
  if (typeof item.refusal === 'string') {
    var nextRefusal = redactText(item.refusal);
    if (nextRefusal !== item.refusal) ensure().refusal = nextRefusal;
  }
  return copy || item;
}

function redactChatBody(body, options) {
  var redactText = buildRedactor(options);
  if (!redactText) return { body: body, changed: false };
  var changed = false;
  var next = body;
  var ensure = function () {
    if (!changed) {
      next = clone(body);
      changed = true;
    }
    return next;
  };
  for (const key of ['instructions', 'system', 'prompt']) {
    if (typeof body[key] === 'string') {
      var nextTop = redactText(body[key]);
      if (nextTop !== body[key]) ensure()[key] = nextTop;
    }
  }
  if (Array.isArray(body.messages)) {
    var messagesChanged = false;
    var nextMessages = body.messages.map(function (item) {
      var updated = redactChatMessage(item, redactText);
      if (updated !== item) messagesChanged = true;
      return updated;
    });
    if (messagesChanged) ensure().messages = nextMessages;
  }
  return { body: next, changed: changed };
}

function responsesOnProvider(body, options) {
  if (!Array.isArray(body.input)) return undefined;
  var redacted = redactBody(body, options);
  var workingBody = redacted.body;
  var folded = options.foldEnabled ? foldResponsesInput(workingBody.input, options) : null;
  if (!folded) {
    var stripIds = options.stripContinuationFields && (own(workingBody, 'previous_response_id') || own(workingBody, 'conversation'));
    if (!redacted.changed && !stripIds) return undefined;
    var resultOnly = redacted.changed ? workingBody : clone(workingBody);
    if (stripIds) {
      delete resultOnly.previous_response_id;
      delete resultOnly.conversation;
    }
    return resultOnly;
  }
  var result = redacted.changed ? workingBody : clone(workingBody);
  result.input = folded.input;
  delete result.previous_response_id;
  delete result.conversation;
  if (options.rotatePromptCacheKey && typeof workingBody.prompt_cache_key === 'string') {
    result.prompt_cache_key = cacheIdentity(workingBody.prompt_cache_key, folded.epoch);
  }
  return result;
}

function chatOnProvider(body, options) {
  if (!Array.isArray(body.messages) && typeof body.system !== 'string') return undefined;
  var redacted = redactChatBody(body, options);
  var workingBody = redacted.body;
  var folded = options.foldEnabled && Array.isArray(workingBody.messages) ? foldChatMessages(workingBody.messages, options) : null;
  if (!folded) return redacted.changed ? workingBody : undefined;
  var result = redacted.changed ? workingBody : clone(workingBody);
  result.messages = folded.messages;
  if (options.rotatePromptCacheKey && typeof workingBody.prompt_cache_key === 'string') {
    result.prompt_cache_key = cacheIdentity(workingBody.prompt_cache_key, folded.epoch);
  }
  return result;
}

/** Magpie onProvider: return undefined to keep the original outbound body. */
export function onProvider(body, ctx) {
  try {
    var options = normalizeConfig(ctx && ctx.options);
    if (!options.enabled || !object(ctx) || !object(ctx.provider)) return undefined;
    if (options.providerIds.indexOf(ctx.provider.id) === -1) return undefined;
    if (!object(body)) return undefined;
    if (ctx.protocol === 'responses') return responsesOnProvider(body, options);
    if (ctx.protocol === 'chat') return chatOnProvider(body, options);
    return undefined;
  } catch (error) {
    return undefined;
  }
}
