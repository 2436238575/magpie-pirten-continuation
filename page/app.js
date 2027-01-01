(() => {
  const $ = (id) => document.getElementById(id);
  let visible = true;
  let timer = null;
  let latestSessionItems = [];
  let latestWarnTurns = 80;
  let sessionFilter = 'all';
  let sessionQuery = '';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(5, 19);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
  }

  function fmtBytes(n) {
    if (!n) return '0';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function fmtUsd(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return n.toFixed(2);
  }

  function fmtUnixSeconds(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '—';
    return fmtTime(new Date(seconds * 1000).toISOString());
  }

  function qualityVerdictText(row) {
    if (!row) return '—';
    if (row.retracted) return '已撤回';
    if (row.verdict === 'pass') return '合格';
    if (row.verdict === 'fail') return '未通过';
    if (row.verdict === 'pending') return '判定中';
    if (row.verdict === 'covered') return '不计入判定';
    return row.verdict || '未知';
  }

  function qualityVerdictClass(row) {
    if (!row) return 'muted';
    if (row.retracted) return 'err';
    if (row.verdict === 'pass') return 'ok';
    if (row.verdict === 'fail') return 'err';
    if (row.verdict === 'pending') return 'warn';
    return 'muted';
  }

  function personal4qText(status) {
    if (!status) return '—';
    if (status === 'not_evaluated') return '暂未纳入评估';
    return status;
  }

  function scalarObjectText(obj) {
    if (!obj || typeof obj !== 'object') return '—';
    const parts = Object.entries(obj)
      .filter(([, value]) => value !== '' && value !== null && value !== undefined)
      .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`);
    return parts.length ? parts.join(' · ') : '—';
  }

  function renderQuality(quality, sessions, fmtTime, el) {
    const card = $('qualityCard');
    if (!card) return;
    const status = quality.status || 'unconfigured';
    const meta = $('accountQualityMeta');
    const summary = quality.summary || {};
    if (status === 'ok') {
      const totalRows = Array.isArray(quality.items) ? quality.items.length : (typeof quality.rows === 'number' ? quality.rows : (quality.recent?.length ?? 0));
      const statusPart = summary.status ? ` · 账号状态 ${summary.status}` : '';
      meta.textContent = `接口正常${statusPart} · 更新于 ${fmtTime(quality.fetchedAt)} · 明细 ${totalRows} 条 · 匹配会话 ${quality.matched ?? 0}`;
    } else if (status === 'unconfigured') {
      meta.textContent = '未配置只读判卷令牌（quality-token）';
    } else if (status === 'expired') {
      meta.textContent = '登录已失效，请更新 quality-token';
    } else {
      meta.textContent = quality.message || `接口状态：${status}`;
    }

    const tier = summary.qualityTier || null;
    const statusBox = $('qualityStatus');
    statusBox.textContent = '';
    const statusLines = [];
    if (quality.accessNotice && quality.accessNotice.hint) {
      statusLines.push(`最近接入提醒（${quality.accessNotice.code || 'notice'} @ ${fmtUnixSeconds(quality.accessNotice.at)}）：${quality.accessNotice.hint}`);
    }
    if (quality.quota) statusLines.push(`额度状态：${scalarObjectText(quality.quota)}`);
    if (quality.personal4q) statusLines.push(`个人 4Q：${personal4qText(quality.personal4q.status) || scalarObjectText(quality.personal4q)}`);
    if (summary.suspendWarning) statusLines.push(`停权提示：${summary.suspendWarning}`);
    if (summary.nextUpgradeNeed) statusLines.push(`升档提示：${summary.nextUpgradeNeed}`);
    for (const line of statusLines) statusBox.appendChild(el('div', 'quality-status-line', line));
    statusBox.hidden = statusLines.length === 0;

    const grid = $('qualitySummaryGrid');
    grid.textContent = '';
    const pairs = [];
    if (status === 'ok') {
      pairs.push(['个人通过率', `${summary.passRatePct ?? '—'}% · 合格 ${summary.passed ?? 0} / 已判 ${summary.judged ?? 0}`]);
      pairs.push(['未通过 / 进行中', `未通过 ${summary.failed ?? 0} · 进行中 ${summary.inProgress ?? 0} · 真实合格 ${summary.realPassed ?? 0} · 短会话豁免 ${summary.shortExempt ?? 0}`]);
      if (summary.pendingOptInCount) pairs.push(['待选择加入', String(summary.pendingOptInCount)]);
    } else {
      pairs.push(['接口状态', quality.message || status]);
    }
    for (const [k, v] of pairs) {
      const item = el('div', 'kv-item');
      item.appendChild(el('span', 'kv-k', k));
      item.appendChild(el('span', 'quality-v', v));
      grid.appendChild(item);
    }

    renderQuotaPanel(tier, status === 'ok');

    const reasonBox = $('qualityReasons');
    reasonBox.textContent = '';
    const reasons = Array.isArray(quality.reasonCounts) ? quality.reasonCounts : [];
    if (reasons.length === 0) {
      reasonBox.appendChild(el('p', 'empty', status === 'ok' ? '暂无未通过原因记录' : '接口未返回原因分布'));
    } else {
      for (const reason of reasons) {
        const row = el('div', 'reason-item');
        row.appendChild(el('span', 'tag warn', `${reason.count ?? 0} 次`));
        const text = el('div', 'reason-text');
        text.appendChild(el('strong', '', reason.label || reason.code || '未知原因'));
        if (reason.hint) text.appendChild(el('div', 'reason-hint', reason.hint));
        row.appendChild(text);
        reasonBox.appendChild(row);
      }
    }

    const rowsBody = $('qualityRowsBody');
    rowsBody.textContent = '';
    let detailRows = [];
    if (Array.isArray(quality.items)) detailRows = quality.items;
    else if (Array.isArray(quality.rows)) detailRows = quality.rows;
    else if (Array.isArray(quality.recent) || Array.isArray(quality.retractable)) {
      const seen = new Set();
      for (const item of [...(quality.recent || []), ...(quality.retractable || [])]) {
        const key = `${item.recordedAt || ''}|${item.userTurns ?? ''}|${item.verdict || ''}`;
        if (!seen.has(key)) { seen.add(key); detailRows.push(item); }
      }
    }
    const countLabel = $('qualityRowsCount');
    if (countLabel) countLabel.textContent = detailRows.length ? `共 ${detailRows.length} 条 · 上下滚动查看更多` : '';
    $('qualityRowsEmpty').hidden = detailRows.length > 0;
    const qualityTableBox = document.querySelector('.quality-table-box');
    if (qualityTableBox) qualityTableBox.hidden = detailRows.length === 0;
    for (const row of detailRows) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', fmtTime(row.recordedAt)));
      const verdictTd = el('td');
      verdictTd.appendChild(el('span', `tag ${qualityVerdictClass(row)}`, qualityVerdictText(row)));
      tr.appendChild(verdictTd);
      tr.appendChild(el('td', '', row.adoption || '—'));
      tr.appendChild(el('td', 'mono', `用户 ${row.userTurns ?? 0} · 助手 ${row.assistantTurns ?? 0}`));
      tr.appendChild(el('td', 'mono', row.currentContext ? `当前 ${row.currentContext.user ?? 0} / ${row.currentContext.assistant ?? 0}` : '—'));
      const reasonText = row.reasonLabel || (Array.isArray(row.reasons) && row.reasons[0]?.label) || '—';
      const reasonTd = el('td', 'quality-reason-cell', reasonText);
      const hint = row.reasonHint || (Array.isArray(row.reasons) ? row.reasons.map(item => item.hint).filter(Boolean).join('\n') : '');
      if (hint) reasonTd.title = hint;
      tr.appendChild(reasonTd);
      tr.appendChild(el('td', 'mono', row.deadline ? fmtTime(row.deadline) : '—'));
      rowsBody.appendChild(tr);
    }
  }

  function categoryTag(cat, status) {
    if (cat === 'ok') return el('span', 'tag ok', `${status} 正常`);
    if (cat === 'session_100') return el('span', 'tag err', '400 100次/轮上限');
    if (cat === 'context_250k') return el('span', 'tag err', '400 250K上限');
    if (cat === 'sensitive_blocked') return el('span', 'tag err', '400 敏感内容拦截');
    if (cat === 'image_blocked') return el('span', 'tag err', '400 图片拦截');
    if (cat === 'no_subscription') return el('span', 'tag warn', '403 无订阅');
    if (cat === 'cancelled') return el('span', 'tag warn', '499 已取消');
    return el('span', 'tag err', `${status || 'err'} 异常`);
  }

  function render(data) {
    const cfg = data.config || {};
    const relay = data.relay || {};
    const routing = data.routing || {};
    const sessions = data.sessions || { total: 0, maxCount: 0, items: [] };
    const quality = data.quality || { status: 'unconfigured', rows: 0, matched: 0, message: '' };
    const media = data.mediaCache || { count: 0, totalKB: 0 };
    const usage = data.usage || { counts: {}, recent: [] };
    const uc = usage.counts || {};

    const relayPill = $('relayPill');
    relayPill.textContent = relay.ready ? `中继运行中 :${relay.port}` : '中继未就绪';
    relayPill.className = `pill ${relay.ready ? 'on' : 'off'}`;

    const routePill = $('routePill');
    if (routing.routedToRelay === true) {
      routePill.textContent = 'pirten 已接入中继';
      routePill.className = 'pill on';
    } else if (routing.routedToRelay === false) {
      routePill.textContent = 'pirten 未指向中继';
      routePill.className = 'pill warn';
    } else {
      routePill.textContent = '路由状态未知';
      routePill.className = 'pill';
    }

    $('subtitle').textContent =
      `收尾提醒 ${cfg.warnTurns ?? 80} 轮 · 折叠 ${cfg.foldEnabled ? '开' : '关'} · 图片策略 ${cfg.visionMode || 'cache'} · 更新于 ${fmtTime(data.generatedAt)}`;

    const warnTurns = cfg.warnTurns ?? 80;
    const suggestWrapUp = (sessions.maxCount ?? 0) >= warnTurns;
    const notice = $('noticeBanner');
    if (routing.routedToRelay === false) {
      notice.hidden = false;
      notice.textContent = `当前 pirten 供应商指向 ${routing.endpointLabel || '非本地地址'}，尚未切到 http://127.0.0.1:${relay.port || 18886}/v1。`;
    } else if (!relay.ready) {
      notice.hidden = false;
      notice.textContent = '本地中继尚未处于就绪状态；可在 Magpie 插件列表重启本插件或查看日志。';
    } else if (suggestWrapUp) {
      notice.hidden = false;
      notice.textContent = `当前会话已达到 ${sessions.maxCount} 轮（提醒阈值 ${warnTurns} 轮）；Pirten 100 轮后无法继续，请尽快收尾并新开会话。`;
    } else {
      notice.hidden = true;
      notice.textContent = '';
    }

    $('kpiSession').textContent = `${sessions.maxCount ?? 0} / ${warnTurns}`;
    $('kpiSessionMeta').textContent = `持久化会话 ${sessions.total ?? 0} 个 · 当前并发 ${relay.active ?? 0}`;

    $('kpiRelay').textContent = `${relay.requests ?? 0} / ${relay.rotations ?? 0}`;
    $('kpiRelayMeta').textContent = `上限重试 ${relay.retries ?? 0} · 取消 ${relay.cancelled ?? 0} · 失败 ${relay.failed ?? 0} · 尝试 ${relay.attempts ?? 0}`;

    $('kpiMedia').textContent = `${media.count ?? 0} 项 · ${media.totalKB ?? 0} KB`;
    $('kpiMediaMeta').textContent =
      `转换 ${relay.imagesConverted ?? 0} · 命中 ${relay.imagesCacheHits ?? 0} · 跳过 ${relay.imagesSkipped ?? 0} · 失败 ${relay.imagesFailed ?? 0}`;

    $('kpiUsage').textContent = `${uc.ok ?? 0} / ${uc.total ?? 0}`;
    $('kpiUsageMeta').textContent =
      `100次/轮 ${uc.session100 ?? 0} · 250K ${uc.context250k ?? 0} · 敏感 ${uc.sensitiveBlocked ?? 0} · 图片 ${uc.imageBlocked ?? 0} · 403 ${uc.noSub403 ?? 0} · 取消 ${uc.cancelled ?? 0}`;

    latestSessionItems = Array.isArray(sessions.items) ? sessions.items : [];
    latestWarnTurns = warnTurns;
    renderSessionTable();

    let qualityMeta = '只读判卷未配置令牌（quality-token）· 会话标记为未匹配';
    if (quality.status === 'ok') {
      qualityMeta = `已匹配判卷 ${quality.matched ?? 0} / ${sessions.total ?? 0} 个会话 · 更新于 ${fmtTime(quality.fetchedAt)}`;
    } else if (quality.status === 'expired') {
      qualityMeta = '只读判卷登录已失效，请在浏览器重新登录并更新 quality-token';
    } else if (quality.status === 'rate_limited') {
      qualityMeta = '只读判卷请求过于频繁，稍后自动重试';
    } else if (quality.status === 'error') {
      qualityMeta = `只读判卷暂不可用：${quality.message || '请求失败'}`;
    }
    $('sessionMeta').textContent = qualityMeta;

    renderQuality(quality, sessions, fmtTime, el);

    const rBody = $('relayEventBody');
    rBody.textContent = '';
    const rEvents = Array.isArray(data.recentRelayEvents) ? data.recentRelayEvents : [];
    $('relayEventEmpty').hidden = rEvents.length > 0;
    for (const ev of rEvents) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', fmtTime(ev.time)));
      const stTd = el('td');
      stTd.appendChild(categoryTag(ev.category || (ev.status < 300 ? 'ok' : 'other_err'), ev.status));
      tr.appendChild(stTd);
      tr.appendChild(el('td', 'mono', `${ev.rotated ? '轮换' : '保持'} / ${ev.retried ? '重试1' : '0'}`));
      tr.appendChild(el('td', 'mono', ev.imagesConverted ? `+${ev.imagesConverted}` : ev.imagesFailed ? `失${ev.imagesFailed}` : '0'));
      tr.appendChild(el('td', 'mono', fmtMs(ev.ms)));
      rBody.appendChild(tr);
    }

    const uBody = $('usageBody');
    uBody.textContent = '';
    const uEvents = Array.isArray(usage.recent) ? usage.recent : [];
    $('usageEmpty').hidden = uEvents.length > 0;
    for (const ev of uEvents) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', fmtTime(ev.time)));
      const stTd = el('td');
      stTd.appendChild(categoryTag(ev.category, ev.status));
      tr.appendChild(stTd);
      tr.appendChild(el('td', 'mono', fmtBytes(ev.imageBytes)));
      tr.appendChild(el('td', 'mono', fmtMs(ev.ms)));
      uBody.appendChild(tr);
    }

    $('cfgMeta').textContent = data.relayReused ? '已复用现有中继进程' : '由 Magpie 插件宿主托管';
    const grid = $('cfgGrid');
    grid.textContent = '';
    const pairs = [
      ['上游地址', cfg.upstreamLabel || '—'],
      ['监听地址', `http://127.0.0.1:${relay.port || cfg.port || 18886}/v1`],
      ['当前 pirten 地址', routing.endpointLabel || '—'],
      ['图片预处理模式', cfg.visionMode || 'cache'],
      ['收尾提醒阈值', `${cfg.warnTurns ?? 80} 轮`],
      ['foldEnabled', String(Boolean(cfg.foldEnabled))],
      ['stripContinuationFields', String(Boolean(cfg.stripContinuationFields))],
      ['rotatePromptCacheKey', String(Boolean(cfg.rotatePromptCacheKey))],
    ];
    for (const [k, v] of pairs) {
      const item = el('div', 'kv-item');
      item.appendChild(el('span', 'kv-k', k));
      item.appendChild(el('span', 'mono', v));
      grid.appendChild(item);
    }
  }

  function renderQuotaPanel(tier, show) {
    const panel = $('qualityQuotaPanel');
    if (!panel) return;
    panel.textContent = '';
    panel.hidden = !show || !tier;
    if (!show || !tier) return;

    const step = Number(tier.stepUsd) || 0;
    const spent = Number(tier.spentInWindow) || 0;
    const pretrigger = Number(tier.pretriggerAt80pct);
    const usedPct = step > 0 ? (spent / step) * 100 : 0;
    const prePct = step > 0 && Number.isFinite(pretrigger) ? (pretrigger / step) * 100 : 80;
    const spentClass = usedPct >= 90 ? 'err' : usedPct >= prePct - 10 ? 'warn' : '';

    const head = el('div', 'quota-head');
    head.appendChild(el('span', 'quota-title', `${tier.tier || '—'} 档 · ${tier.active ? '生效中' : '未生效'} · 算力 ${tier.compute || '—'}${tier.overflow ? ' · 可溢出' : ''}`));
    head.appendChild(el('span', `quota-pct ${spentClass}`.trim(), `${usedPct.toFixed(1)}%`));
    panel.appendChild(head);

    const sub = el('div', 'quota-sub');
    sub.appendChild(el('span', 'quota-sub-item', `分档通过率 ${tier.passRatePct ?? '—'}%（${tier.passed ?? 0}/${tier.judged ?? 0}）· 并发 ${tier.concurrency ?? '—'}`));
    const ent = Array.isArray(tier.entitlements) && tier.entitlements.length ? tier.entitlements.join('、') : '—';
    sub.appendChild(el('span', 'quota-sub-item', `档位权益 ${ent}`));
    panel.appendChild(sub);

    const track = el('div', 'quota-track');
    track.title = `本期滚动 $${fmtUsd(spent)} / $${fmtUsd(step)}`;
    const fill = el('div', `quota-fill ${spentClass}`.trim());
    fill.style.width = `${Math.max(0, Math.min(100, usedPct)).toFixed(2)}%`;
    track.appendChild(fill);
    if (prePct > 0 && prePct <= 100) {
      const tick = el('div', 'quota-tick');
      tick.style.left = `${prePct.toFixed(2)}%`;
      tick.title = `预审线 $${fmtUsd(pretrigger)}（${Math.round(prePct)}%）`;
      track.appendChild(tick);
    }
    panel.appendChild(track);

    const foot = el('div', 'quota-foot');
    foot.appendChild(el('span', 'mono', `已用 $${fmtUsd(spent)} / $${fmtUsd(step)}`));
    foot.appendChild(el('span', 'mono', `预审 $${fmtUsd(pretrigger)}`));
    foot.appendChild(el('span', 'mono', `缓冲 $${fmtUsd(tier.graceRemainingUsd)} / $${fmtUsd(tier.graceBufferUsd)}`));
    foot.appendChild(el('span', 'mono', `基础 $${fmtUsd(tier.baseUsd)}`));
    panel.appendChild(foot);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall through to execCommand */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function qualityTag(q) {
    if (!q || q.matched !== true) return el('span', 'tag muted', '未匹配');
    const verdict = q.verdict || '';
    const cls = q.retracted ? 'err'
      : verdict === 'pass' ? 'ok'
        : verdict === 'fail' ? 'err'
          : verdict === 'pending' ? 'warn'
            : 'muted';
    const tag = el('span', `tag ${cls}`, q.verdictLabel || '未知');
    const hint = [q.reasonLabel, q.reasonHint].filter(Boolean).join('\n');
    if (hint) tag.title = hint;
    return tag;
  }

  function renderSessionTable() {
    const body = $('sessionBody');
    if (!body) return;
    body.textContent = '';
    const query = sessionQuery.trim().toLowerCase();
    const filtered = latestSessionItems.filter((s) => {
      if (sessionFilter === 'near' && s.state === 'ok') return false;
      if (sessionFilter === 'fail' && s.quality?.verdict !== 'fail') return false;
      if (sessionFilter === 'unmatched' && s.quality?.matched === true) return false;
      if (query) {
        const hay = `${s.sessionId || ''} ${s.idShort || ''} ${s.firstMessage || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    const box = document.querySelector('.session-table-box');
    if (box) box.hidden = filtered.length === 0;
    $('sessionEmpty').hidden = filtered.length > 0;
    const shownMeta = $('sessionShownMeta');
    if (shownMeta) shownMeta.textContent = `显示 ${filtered.length} / 共 ${latestSessionItems.length} 个会话`;

    for (const s of filtered) {
      const tr = el('tr');

      const idTd = el('td', 'col-session');
      const rawId = s.sessionId || `#${s.idShort}（旧条目）`;
      const idEl = el('span', 'session-full-id', rawId);
      idEl.title = `点击复制完整会话 ID：${rawId}`;
      idEl.addEventListener('click', async () => {
        const ok = await copyText(rawId);
        const prev = idEl.textContent;
        idEl.classList.add('copied');
        idEl.textContent = ok ? '已复制 ✓' : prev;
        setTimeout(() => {
          idEl.classList.remove('copied');
          idEl.textContent = prev;
        }, 900);
      });
      idTd.appendChild(idEl);
      if (s.firstMessage) {
        const msgEl = el('span', 'session-first-msg', `「${s.firstMessage}」`);
        msgEl.title = s.firstMessage;
        idTd.appendChild(msgEl);
      }
      tr.appendChild(idTd);

      const progTd = el('td', 'col-progress');
      const wrap = el('div', 'progress-cell');
      const track = el('div', 'bar-track');
      const fill = el('div', `bar-fill ${s.state === 'rotate' ? 'rotate' : s.state === 'near' ? 'near' : ''}`);
      fill.style.width = `${Math.min(100, Math.round((s.ratio || 0) * 100))}%`;
      track.appendChild(fill);
      wrap.appendChild(track);
      const target = s.warnTurns ?? latestWarnTurns;
      const num = el('span', `progress-num ${s.state === 'rotate' ? 'rotate' : s.state === 'near' ? 'near' : ''}`, `${s.count}/${target}`);
      num.title = `剩余 ${s.remaining ?? Math.max(0, target - s.count)} 轮触发提醒`;
      wrap.appendChild(num);
      progTd.appendChild(wrap);
      tr.appendChild(progTd);

      tr.appendChild(el('td', 'mono', Number.isSafeInteger(s.userCount) ? s.userCount : '—'));

      const qTd = el('td');
      qTd.appendChild(qualityTag(s.quality));
      const q = s.quality;
      if (q && q.matched === true && q.verdict !== 'pass' && q.reasonLabel) {
        const r = el('span', 'quality-cell-reason', q.reasonLabel);
        r.title = [q.reasonLabel, q.reasonHint].filter(Boolean).join('\n');
        qTd.appendChild(r);
      } else if (q && q.matched === true && q.adoption && q.adoption !== '—') {
        qTd.appendChild(el('span', 'quality-cell-reason', q.adoption));
      }
      tr.appendChild(qTd);

      tr.appendChild(el('td', 'mono', s.lastAt ? fmtTime(s.lastAt) : '—'));
      body.appendChild(tr);
    }
  }

  function bindSessionControls() {
    const group = $('sessionFilters');
    if (group) {
      group.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-filter]');
        if (!btn) return;
        sessionFilter = btn.dataset.filter || 'all';
        for (const item of group.querySelectorAll('.chip')) {
          item.classList.toggle('active', item === btn);
        }
        renderSessionTable();
      });
    }
    const search = $('sessionSearch');
    if (search) {
      search.addEventListener('input', () => {
        sessionQuery = search.value || '';
        renderSessionTable();
      });
    }
  }

  function reloadDataScript() {
    return new Promise((resolve) => {
      try {
        const old = document.getElementById('pc-data-reload');
        if (old) old.remove();
        const s = document.createElement('script');
        s.id = 'pc-data-reload';
        s.src = `data.js?t=${Date.now()}`;
        s.onload = () => resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
        s.onerror = () => resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
        document.head.appendChild(s);
      } catch {
        resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
      }
    });
  }

  async function refresh() {
    const snap = await reloadDataScript();
    if (snap && snap.service === 'magpie-pirten-continuation') {
      render(snap);
    }
  }

  $('refreshBtn').addEventListener('click', refresh);
  bindSessionControls();

  const boot = async () => {
    if (globalThis.__PIRTEN_CONT_DATA__?.service === 'magpie-pirten-continuation') {
      render(globalThis.__PIRTEN_CONT_DATA__);
    }
    if (globalThis.magpie) {
      if (globalThis.magpie.ready) {
        try { await globalThis.magpie.ready; } catch {}
      }
      if (typeof globalThis.magpie.onVisibility === 'function') {
        globalThis.magpie.onVisibility((vis) => {
          visible = Boolean(vis);
          if (visible) refresh();
        });
      }
    }
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (visible) refresh();
    }, 3000);
  };

  boot();
})();
