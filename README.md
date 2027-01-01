# magpie-pirten-continuation

针对 Magpie 自定义供应商 `pirten` / `pirten-2`（Responses API 与 Gemini 分组 + OpenCode Chat Completions）的网关中间件、本地回环中继、模型列表代理与监控页，改编自 `dsh-passthrough-compact@0.3.0` 的原文折叠与伪会话中继设计（MIT）。

> 选择性合并自上游 `XiNian-dada/magpie-pirten-guard` 的实测结论：Pirten 的 **100 轮 / 100 次硬上限无法绕过**，折叠或裁切历史并轮换会话标识仍可能被上游以 `400 invalid_vault_reference` 或 100 轮上限拦截（本机 Codex 在 90 轮首次触发折叠时已实测到 `历史上下文引用无效`）。因此本 fork 默认 `foldEnabled: false`、`rotateEvery: 0`、`stripContinuationFields: false`，建议按 `warnTurns: 80` 在 80 轮左右收尾并新开会话；折叠与轮换作为显式开启的诊断/实验选项保留。

## 背景与根因

根据本机 `~/.config/magpie/usage.jsonl` 中的真实报错，`pirten` 存在两个独立限制：

1. **会话累计调用 100 次上限**
   - 报错：`Pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）`（HTTP 400）。
   - 单靠中间件折叠请求历史轮数**无法重置**上游按会话标识累计的请求计数。需要配合独立本地中继 `pirten-relay`，在到达 100 次前轮换上游会话标识（`session_id` / `x-session-id` 等会话头与 `prompt_cache_key`），并携带完整历史继续请求。
2. **直接附带在 `user` 消息尾部的图片被拦截，而工具回传的图片可通过请求校验**
   - `pirten/gpt-6.3-astra` 列表声明 `modalities.input: ["text", "image", "audio"]`（`vision: on`）。
   - `01a2ab81` 中用户直接发图（`role: "user"` 位于请求尾部）时，上游报错：`Pirten: 本站只收文本，请去掉图片、音频、文件等非文本内容`（HTTP 400，`up_parts.images = 407124`）。
   - 同会话随后用户只发 `"继续"`（图片仍在历史里，`up_parts.images = 407321`）返回 HTTP 200，但模型回复出现了幻觉描述（无法确认 `user` 消息中的图片是否被上游忽略）。
   - `01a2ab8a` 中 `view_image` / `node_repl` 通过 `custom_tool_call_output.output[]` 回传的多张 `data:image/*;base64,...`（`up_parts.images` 最高达 `1,746,570` 字节）连续返回 HTTP 200，未再触发“本站只收文本”。
   - **尚未实测确认**：`custom_tool_call_output` 中的像素是否被上游模型真正解析（而非仅通过了网关校验）；本次未在未授权下发起付费实时探测。

## 架构与分层

- [pirten-continuation.middleware.js](pirten-continuation.middleware.js)（运行于 Magpie 内置 `moejs` 引擎，同步、ES2019、零依赖、无 I/O）：
  - 仅作用于 `providerIds`（默认 `["pirten", "pirten-2"]`）且 `protocol === "responses"` 或 `protocol === "chat"` 的请求；折叠仅在显式 `foldEnabled: true` 时执行，默认关闭。
  - Responses 协议下（`foldEnabled: true`），当可见模型输出段（`assistant` 与连续 `reasoning` / 工具调用等）达到 `triggerTurns`（默认 `90`）时，将较早历史无损序列化为单条 `user` checkpoint，保留最近 `maxRetainedTurns`（默认 `14`）段完整上下文、工具调用配对及尾部 `reasoning`（含 `encrypted_content`）。
  - Chat Completions 协议下（OpenCode → Magpie → `pirten-2` Gemini 分组，`foldEnabled: true` 时）同样按 `assistant` 消息轮数折叠更早的 `messages`，保留最近 `maxRetainedTurns` 轮完整助手消息与 `tool` 结果，并保持 `tool_calls` / `tool_call_id` 配对不拆开，checkpoint 为一条 `user` 消息 JSON 记录；`image_url` 等媒体 part 会被提取到 checkpoint 顶层附件，不序列化进 JSON 文本。
  - 同时从 `message.content` 与 `function_call_output` / `custom_tool_call_output` / `local_shell_call_output` 的数组 `output` 中提取 `input_image` / `input_file` 至 checkpoint 附件区，避免把数 MB 图片的 base64 文本直接序列化进 checkpoint 文本造成 token 爆炸。
  - 同时支持 Codex 当前请求中的 `additional_tools` 与 `agent_message` 项：`additional_tools` 始终作为顶层工具声明保留；`agent_message` 计入连续模型输出段，并按原样进入 checkpoint 或近期尾部。
  - 开头连续的 `system` / `developer` 消息与 `additional_tools` 作为固定前缀保留；最新 `compaction` / 严格匹配完整头部与尾部的既有 checkpoint 仍为硬屏障。后续 `system` / `developer` 消息（如 Codex 随后台命令状态反复插入的 `<command_sessions>`）之后仍有足够模型输出段时按原逻辑作屏障；不足 `triggerTurns` 时继续折叠更早历史，并把被跨过的 `system` / `developer` / `additional_tools` 移到 checkpoint 之后作为独立顶层项，绝不序列化进 checkpoint 的 `user` 文本。用户粘贴代码片段含标签名不会误触发屏障；未知结构或孤立工具输出保守跳过（返回 `undefined`）。
  - 默认启用出站脱敏过滤（`redactSecrets: true`，选择性合并上游强化规则），覆盖 Responses 与 Chat 的请求文本字段（`instructions`、`system`、`message.content`、`agent_message.content`、`reasoning.summary` 的 `summary_text`、Chat 的 `messages[].content` / `reasoning_content` / reasoning part / `tool_calls[].function.arguments` / 工具结果、`local_shell_call.action.command` / `action.env`、`mcp_call` 参数与输出等）：除 `sk-...`、`gh[pousr]_...`、`github_pat_...`、`glpat-...`、`hf_`、`npm_`、`AKIA`/`ASIA`、`AIza...`、`xox*-...`、JWT、PEM 私钥、`Bearer`、TG Bot Token、Slack webhook 外，还增加 `whsec_` / `ya29.` / `pypi-AgEI` / `dop_v1_` / `sbp_` / `cfut_` / `vcp_`、`Authorization: Basic`、`Cookie` / `Set-Cookie`、`X-API-Key` / `X-Auth-Token` / `X-Access-Token`、`_authToken=`、带密码数据库/HTTP URL，以及保守防误伤的 `API_KEY` / `SECRET` / `PASSWORD` / `TOKEN` 赋值；不修改 `encrypted_content`、Gemini `thought_signature`、图片/文件/音视频 base64 与 ID 字段；并支持通过 `redactTerms`（不区分大小写字面量）与 `redactPatterns`（自定义正则）过滤私有域名或敏感词（避免在公开配置中硬编码个人域名）。
  - 默认 `stripContinuationFields: false`、`rotatePromptCacheKey: false`；仅在显式开启折叠时按原逻辑移除 `previous_response_id` / `conversation` 或轮换 `prompt_cache_key`（开启折叠可能触发上游 `invalid_vault_reference`，不建议日常启用）。
- [service.mjs](service.mjs) + [lib/status-snapshot.mjs](lib/status-snapshot.mjs) + [lib/quality.mjs](lib/quality.mjs) + [page/](page/)（Magpie 插件宿主托管中继与监控页）：
  - 由 Magpie 的 Bun 插件宿主加载 `service.mjs`，启动前先探测 `http://127.0.0.1:18886/health`（命中则复用，避免终端 `magpie plugin list` 等临时宿主冲突）。
  - 监控页通过定期原子写入的 `page/data.js` 展示状态（兼容 `connect-src 'none'` 沙箱，不发起 `fetch`）。新增“Pirten 账号与判卷概览”区，把只读接口返回的全部非敏感用户信息展示出来：接入提醒、额度状态、个人 4Q、通过率/合格/未通过/进行中/短会话豁免/真实合格、并发与升降档规则、质量档位与权益、档位额度与本期滚动额度/预审/缓冲、500 美元/7 天试算、判卷门槛与单会话上限、未通过原因分布、政策说明，以及接口返回的全部判卷明细行（录制时间、结果、采用状态、轮数、当前上下文、原因、冷静期截止）。中继会话计数区按用户要求**不做脱敏**，展示原会话 ID、首个用户消息前 15 字、调用计数、用户消息计数、最近请求时间，并尝试匹配 Pirten 只读判卷接口标记“合格 / 未通过 / 判定中 / 不计入判定 / 未匹配”；仍不展示密钥、随机 alias 或完整对话正文。
  - `lib/quality.mjs` 只读访问 `GET https://free.pirten.com/contribute/quality`：令牌只从环境变量 `PIRTEN_QUALITY_TOKEN` / `PIRTEN_QUALITY_USER_AGENT` 或本地私有文件 `~/.config/magpie/pirten-continuation/quality-token` 读取，代码与快照中不包含任何登录凭据；接口返回的 `retract_token` 等操作令牌会在规范化时全部丢弃。匹配按本地会话最后请求开始/结束时间与判卷 `recorded_at` 的接近程度进行，用户消息数用于同时间窗口内的消歧，并做一对一贪心配对。
- [lib/relay.mjs](lib/relay.mjs) + [bin/pirten-relay.mjs](bin/pirten-relay.mjs)（亦可独立运行 Node.js >= 22 进程）：
  - Magpie 中间件无法监听端口或发起网络请求，因此伪会话轮换与图片预处理运行在独立中继中。
  - 仅绑定 `127.0.0.1`，开放 `POST /v1/responses`、`GET /health`、`GET /v1/models`、`GET /v1/models/:id` 与 `GET /v1beta/models`，并带并发上限（默认 32）。
  - `GET /v1/models` / `GET /v1/models/:id` 白名单透传上游 Responses 模型列表/条目（保留 query 与 `Authorization`，拒绝路径遍历，不计入会话轮次也不触发媒体处理）；`GET /v1beta/models` 代理到 Gemini 上游（默认 `https://api.pirten.com/v1beta`，可用 `geminiBase` / `--gemini-base` 配置），非 OpenCode / Gemini CLI 请求时把 User-Agent 设为 `opencode/1.19.6`，并给 `models/xxx` 行补上无前缀 `id`，让 Magpie 的 `models.url` 能通过客户端校验并解析出 `gemini-4-neon-high`。
  - 拒绝带 `Origin` 的浏览器来源请求（403）和缺少认证的请求（401；`/v1/responses` 需要 `Authorization`，模型列表接受 `Authorization` 或 `x-goog-api-key`）；遇到非空 `previous_response_id` / `conversation` 默认返回 409（拒绝静默丢弃）。
  - 持久化文件 `~/.config/magpie/pirten-continuation/sessions.json`（目录 `0700` / 文件 `0600`，原子写 + 带 `O_EXCL` 互斥保护的 PID 死锁回收，会话条目上限 `1024`），保存原会话标识的 SHA-256（内部键）、随机 UUID `alias`、调用计数，以及供页面展示的原会话 ID、首个用户消息前 15 字、用户消息计数与首次/最近请求时间戳；损坏 JSON 启动失败且不覆盖原文件。旧版条目缺少的会话 ID 与最近时间会从 `usage.jsonl` 末尾只读回填，首个用户消息和用户消息计数会在该会话下一次请求时补齐。
  - 默认 `rotateEvery: 0`（关闭主动轮换，只记录会话计数供 80 轮收尾提醒；显式设为 `1..99` 才启用轮换）；启用时轮换 `session_id` / `session-id` / `x-session-id` / `x-session-affinity`、`thread_id` / `thread-id` / `x-thread-id`、`conversation_id` / `conversation-id` / `x-conversation-id`、`x-opencode-session-id` / `x-opencode-session`、`x-codex-window-id`（保留 `:suffix`）、`x-codex-turn-metadata` 与 `body.client_metadata` 中的会话/线程/窗口/轮次标识（保留 `installation_id`）、`body.metadata` 中与原会话一致的标识、`prompt_cache_key`，以及与原会话 ID 相同的 `x-client-request-id`。
  - OpenCode 2 的子agent会把自己的会话 ID 放在 `x-opencode-session-id`，但把父会话 ID 同时写进 `x-opencode-session` / `x-session-affinity` / `x-session-id` 与 `prompt_cache_key`；中继优先按 `x-opencode-session-id` 计算会话，发往上游前删除 `x-opencode-parent-session-id` / `x-parent-session-id` 并把其余会话载体统一改写为该子会话的 `alias`，避免多个并行子agent被上游合并成同一个会话。Magpie 自定义供应商默认不转发客户端会话头，需要在 `providers.json` 的 `pirten` 中配置 `passHeaders` 才会把 `x-opencode-session-id` 传到中继（见下文 OpenCode 子agent会话隔离）。
  - 仅当 HTTP 400 的 JSON `error.message`（或非 JSON 原文）匹配精准中文会话上限（`本会话累计调用已达 100 次上限`、`当前会话已达 100 轮上限`、`当前会话上下文已接近 250K 上限`）且尚未向客户端发送响应头时，换新 `alias` 重试一次（并发同批请求共用已轮换的新 `alias`，避免双倍轮换）。其他 400 / 403 / 429 一律原样透传不重试。若上游按单次请求体本身强校验 250K 上限而非会话状态锁定，则仅靠轮换别名无法通过，需另行精简或新开会话。
- [lib/media.mjs](lib/media.mjs)（供 `pirten-relay` 可选调用的 `message` 媒体预处理）：
  - **仅改写 `message` 项**（`user` 与 checkpoint 附件），**保留 `custom_tool_call_output.output` 中的媒体块原样不变**，避免破坏模型主动调用 `view_image` 读图。
  - 仅处理内联 base64 载荷（严格 MIME/格式白名单 + 解码大小上限 + `0600` 文件权限，不走命令行参数传递 base64，不抓取远程 URL，不读取任意本地路径；`input_file.filename` 仅经清洗后用于提示文本，落盘路径固定为 `<sha256>.<ext>`）。
  - 原位替换为 `input_text`，保持 `<pirten-continuation-checkpoint>` 中 `archived_attachment_index` 的下标对齐。
  - 支持五种模式：
    - `cache`（默认）：同时支持 `input_image`、`input_audio`、`input_video`、`input_file`（含 `data:` URL 与白名单扩展名/格式的原始 base64）。按内容 SHA-256 原子写入 `~/.config/magpie/pirten-continuation/media/<sha256>.<ext>`（目录强制 `0700` / 文件 `0600`，单请求结束统一按 LRU 淘汰，默认上限 `64` 项 / `256 MiB`），原位替换为绝对路径提示：图片引导调用 `view_image` / OCR；视频引导 `ffmpeg` 抽帧配合 `view_image` 及音轨转写；音频引导本地语音转写；文件引导本地解析工具。
    - `auto`：仅处理 `input_image`；每次请求实时读取 Magpie `vision` 配置（无 TTL 缓存），若已配置非 `pirten/*` 且非 `group/*` 的视觉模型则优先调用 `magpie tool analyze_image`，否则回退本地 OCR。
    - `ocr`：仅处理 `input_image`；使用本地 OCR（macOS 优先编译缓存 Apple Vision `VNRecognizeTextRequest`，含 EXIF 方向校正，共享单次超时预算，回退 `tesseract`）。
    - `magpie`：仅处理 `input_image`；调用 Magpie `vision` 工具（实时拒绝对 `pirten/*` 与 `group/*` 的递归调用）。
    - `off`：不做媒体预处理（`createRelay()` 编程调用默认 `off`）。
  - 任一媒体处理失败时保留原块并记录失败计数，不静默丢弃；远程 URL 与 `file_id` 原样保留。

## 配置与使用（需手动执行，项目不会自动修改现有 Magpie 配置）

### 1. 运行测试与语法检查

```bash
cd <repo-dir>
npm run check
npm test
```

### 2. 添加 Magpie 中间件

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add <repo-dir>
```

可选参数（默认 `foldEnabled: false`、`rotateEvery: 0`；Magpie 不会自动采用 `package.json` 里的 `magpie.options` 示例，需要显式执行 `magpie plugin options` 才会写入插件选项）：

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin options magpie-pirten-continuation '{
  "enabled": true,
  "foldEnabled": false,
  "warnTurns": 80,
  "rotateEvery": 0,
  "triggerTurns": 90,
  "maxRetainedTurns": 14,
  "rotatePromptCacheKey": false,
  "stripContinuationFields": false,
  "redactSecrets": true,
  "redactTerms": ["git.example.com"],
  "redactPatterns": [{ "pattern": "\\bexample-cli\\b", "flags": "gi", "replacement": "[REDACTED_TERM]" }]
}'
```

### 3. 启动本地中继

```bash
node <repo-dir>/bin/pirten-relay.mjs start \
  --upstream https://free.pirten.com/v1 \
  --port 18886 \
  --rotate-every 0 \
  --vision cache
```

检查健康状态：

```bash
node <repo-dir>/bin/pirten-relay.mjs status --port 18886
```

### 4. 将 `pirten` 供应商地址指向本地中继（仅影响 `pirten`）

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten responses=http://127.0.0.1:18886/v1
```

如需回滚：

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten responses=https://free.pirten.com/v1
```

### 5. （可选）修正 `pirten` 视觉能力声明与配置全局识图模型

```bash
# 如实告知客户端 Pirten 不直接接收图片
/Applications/magpie.app/Contents/MacOS/magpie model spec pirten/gpt-6.3-astra --vision off

# 如希望 --vision auto / magpie 使用独立多模态模型描述图片（切勿设为 pirten/*）
/Applications/magpie.app/Contents/MacOS/magpie settings set vision <其他支持视觉的provider/model>
```

### 6. OpenCode + `pirten-2` Gemini 分组（`https://api.pirten.com/v1beta`）

该入口只放行官方 Gemini CLI 与 OpenCode 客户端，且要求 HIGH 思考强度、仅支持带工具调用的编程请求。中继已提供 `/v1beta/models` 列表代理（自动使用允许的 OpenCode User-Agent），因此可以让 Magpie 自动抓取模型；也可手工绑定模型 ID：

```bash
# 方式 A：经中继抓取模型列表（需要中继已更新到本版本并运行）
magpie provider set pirten-2 models.url=http://127.0.0.1:18886/v1beta/models?pageSize=1000
magpie provider refresh pirten-2

# 方式 B：列表抓取仍失败时手工指定并关闭自动抓取
magpie provider set pirten-2 list=off models=gemini-4-neon-high

# 仅暴露 HIGH 思考等级，并用 OpenCode 客户端接入
magpie model efforts pirten-2/gemini-4-neon-high high
magpie opencode pirten-2/gemini-4-neon-high
magpie opencode effort high

# Gemini 分组按 250K 上限拦截；把 OpenCode 看到的窗口收窄到 200K，让其在触限前自动压缩
magpie model context pirten-2/gemini-4-neon-high 200000
```

OpenCode 默认通过 Chat Completions 调用 Magpie；仅在显式 `foldEnabled: true` 时中间件才会按 Chat `messages` 折叠 `pirten-2` 的长历史（保持 `tool_calls` / `tool` 结果配对），默认关闭并建议在 80 轮左右收尾新开会话。中继的 `/v1/models` 与 `/v1/models/:id` 同时为 `pirten` 的定时模型列表抓取提供上游代理，消除 404 日志。修改模型列表或上下文后请重启 OpenCode（或新建会话）；已经撞过 250K 上限或出现 `invalid_vault_reference` 的旧会话建议直接新开。

### 7. OpenCode 子agent会话隔离（`pirten` Responses 渠道）

OpenCode 2 的子agent请求头中：`x-opencode-session-id` 是子会话自己的 ID，而 `x-opencode-session` / `x-session-affinity` / `x-session-id` 以及 `prompt_cache_key` 都指向父会话（root）。Magpie 的自定义供应商默认不会把客户端的任意请求头转发给上游，因此中继只能从 `prompt_cache_key` 看到父会话 ID，多个并行子agent就会共用同一个 `alias`、在 Pirten 侧被合并成一个会话。让 `pirten` 供应商把 `x-opencode-session-id` 传给中继即可分开计数（中继修改见 `lib/relay.mjs`，需将插件更新到包含该修改的版本）：

```json
{
  "id": "pirten",
  "passHeaders": ["x-opencode-session-id"]
}
```

把该字段合并进 `~/.config/magpie/providers.json` 的 `pirten` 条目（Magpie CLI 的 `provider set` 暂不支持 `passHeaders`，需直接编辑 JSON；保留已有字段），保存后 Magpie 会按文件变化重新读取。之后每个子agent会各自维护独立的 100 次计数、250K 上下文与缓存 alias，不再与主会话或兄弟子agent合并。

### 8. 只读判卷接口匹配（可选）

插件会尝试用只读接口 `GET https://free.pirten.com/contribute/quality` 获取判卷明细，并为中继会话标记是否合格。该接口使用站点登录令牌（不是 Pirten API Key），且令牌绑定登录浏览器的 `User-Agent`；代码不包含任何登录凭据，令牌仅从以下位置读取：

- 环境变量：`PIRTEN_QUALITY_TOKEN`，可选 `PIRTEN_QUALITY_USER_AGENT`
- 本地私有文件：`~/.config/magpie/pirten-continuation/quality-token`（可用 `qualityTokenFile` 覆盖），内容可为纯令牌字符串，或如下 JSON（推荐同时保存绑定的浏览器 UA）：

```json
{
  "auth_token": "<从已登录浏览器 localStorage.auth_token 获取，勿提交到仓库>",
  "token_expires_at": 0,
  "user_agent": "<登录浏览器的 User-Agent>"
}
```

将文件权限限制为当前用户可读（POSIX `0600`）；令牌过期或返回 401 时页面会提示“登录已失效”，重新从已登录浏览器更新该文件即可。插件每 `qualityRefreshMs`（默认 30 秒）读取一次接口，只规范化展示字段（`recorded_at`、`verdict`、`user_turns`、`assistant_turns`、`adoption`、原因标签/提示、`current_context` 等），会丢弃响应中的 `retract_token` 等操作令牌。匹配使用本地会话的最后请求时间（开始与结束时间中更接近判卷录制时间者）以及最大用户消息计数做一对一指派，超过 120 秒窗口或未出现在接口返回列表中的会话会显示“未匹配”。

## 参数参考

### 中间件选项（`ctx.options`）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用中间件（关闭会连带停用出站脱敏） |
| `foldEnabled` | `false` | 是否启用历史折叠；开启可能触发 `invalid_vault_reference` 且不能绕过 100 轮上限，建议保持关闭 |
| `warnTurns` | `80` | 监控页“建议收尾”的轮次阈值（范围 `1..99`） |
| `providerIds` | `["pirten", "pirten-2"]` | 生效的 Magpie 供应商 ID 列表 |
| `rotateEvery` | `0` | 中继主动轮换阈值（`0` 关闭，范围 `0..99`） |
| `triggerTurns` | `90` | 触发原文折叠的可见模型输出段阈值（仅 `foldEnabled: true` 生效） |
| `maxRetainedTurns` | `14` | 折叠后保留的近期模型输出段数（范围 `1..triggerTurns-1`） |
| `rotatePromptCacheKey` | `false` | 是否在每次折叠时按递增 epoch 生成新的 `prompt_cache_key` |
| `stripContinuationFields` | `false` | 是否在未达折叠阈值时也移除 `previous_response_id` 与 `conversation` |
| `redactSecrets` | `true` | 是否对出站文本字段执行强化后的内置密钥/凭据脱敏（含 `summary_text`、`local_shell_call.action.env`、`mcp_call`、Chat reasoning/tool/arguments 等），跳过 `encrypted_content`、Gemini `thought_signature` 与媒体数据 |
| `redactTerms` | `[]` | 自定义敏感词字面量数组（最多 64 项，不区分大小写，统一替换为 `[REDACTED_TERM]`），适合过滤私有域名/内部工具名 |
| `redactPatterns` | `[]` | 自定义正则规则数组（最多 32 项，支持字符串或 `{ pattern, flags, replacement }`；非法正则自动忽略不阻塞请求） |
| `qualityTokenFile` | `~/.config/magpie/pirten-continuation/quality-token` | 只读判卷站点令牌文件路径（环境变量 `PIRTEN_QUALITY_TOKEN` 优先；代码中不保存凭据） |
| `qualityApiBase` | `https://free.pirten.com` | 只读判卷接口根地址 |
| `qualityRefreshMs` | `30000` | 只读判卷刷新间隔（范围 `10000..600000` 毫秒） |

### `pirten-relay` CLI 选项

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--upstream` | `PIRTEN_UPSTREAM_BASE` | `https://free.pirten.com/v1` |
| `--gemini-base` | `PIRTEN_GEMINI_BASE` | `https://api.pirten.com/v1beta` |
| `--port` | `PIRTEN_RELAY_PORT` | `18886` |
| `--rotate-every` | `PIRTEN_ROTATE_EVERY` | `0`（`0` 禁用轮换，范围 `0..99`） |
| `--state` | `PIRTEN_STATE_FILE` | `~/.config/magpie/pirten-continuation/sessions.json` |
| `--vision` | `PIRTEN_VISION_MODE` | `cache`（可选 `off` / `cache` / `ocr` / `magpie` / `auto`） |
| `--timeout-ms` | — | `300000` |
| `--max-body-bytes` | — | `67108864`（64 MiB） |
| `--max-image-bytes` | — | `16777216`（16 MiB） |
| `--max-media-bytes` | — | `50331648`（48 MiB，音频/视频/文件） |
| `--media-cache-dir` | — | `~/.config/magpie/pirten-continuation/media` |
| `--magpie-bin` | `PIRTEN_MAGPIE_BIN` | `/Applications/magpie.app/Contents/MacOS/magpie` |
| `--ocr-cache-dir` | — | `~/.config/magpie/pirten-continuation/bin` |

## 已知边界与风险

- **100 轮 / 100 次上限与 `invalid_vault_reference`**：来自上游与本机实测，折叠/裁切历史并轮换会话标识无法绕过上游上限，开启 `foldEnabled` 后可能在接近轮次上限时触发 `400 历史上下文引用无效`；请在 `warnTurns`（80 轮）前收尾新开会话，保持默认折叠关闭。
- **出站脱敏覆盖范围**：脱敏只改写请求体文本字段，无法拦截上游模型在回复或工具调用中生成的凭据字面量；请在项目规范/提示词中避免伪凭据示例。
- 会话轮换会影响上游基于会话标识的 prompt cache 命中率与亲和性；OpenCode 子agent若未配置 `passHeaders: ["x-opencode-session-id"]`，会按父会话 `prompt_cache_key` 合并成一个上游会话，既可能只被 Pirten 计为一轮，也会共用 100 次/250K 配额。
- 中继依赖客户端重发完整 `input`；若上游请求仍携带 `previous_response_id` 或 `conversation`，中继会返回 409。
- `ocr` 模式只能提取图像中的文字，无法替代真正的视觉理解；需要理解图表/布局/物体时应配置非 `pirten/*` 的 Magpie `vision` 模型。
- `input_file` 与 `input_audio` 不会被转写；`http(s)` 图片 URL 与 `file_id` 不会由中继代为拉取。
- 启用插件后 `service.mjs` 由 Magpie Bun 插件宿主自动托管中继与监控页（`Pirten 接续`）；终端独立调试可运行 `bin/pirten-relay.mjs start`。
- 涉及 Pirten 账号限额/风控规则变化（例如按账号或 IP 而非会话计数、403 无订阅）时，中继与折叠均无法替代上游权限恢复。
- 若使用 `--vision off` 且发生历史折叠，工具回传的 `input_image` 会被提取至 checkpoint `user` 消息附件区，可能触发上游对 `user` 图片的拦截或忽略。
- 只读判卷令牌绑定登录浏览器 `User-Agent`，过期或更换浏览器后需更新本地 `quality-token`；接口仅返回最近记录与可撤回记录（当前约 20–30 条），更早会话或接口返回范围外的会话会标记“未匹配”；匹配基于请求时间与用户消息计数，若多个会话在同一秒结束且计数相同，可能归到相邻行，页面同时展示判卷时间与判卷轮数供核对。
