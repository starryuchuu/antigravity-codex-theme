/** Part 68: Usage analytics inside Settings. */
  function usageAnalyticsShare(pct) {
    const value = Number(pct) || 0;
    return value > 0 && value < 0.1 ? '<0.1%' : value.toFixed(1).replace(/\.0$/, '') + '%';
  }

  function niceChartCeiling(rawMax, metric) {
    if (!Number.isFinite(rawMax) || rawMax <= 0) return 3;
    const targetStep = rawMax / 3;
    if (metric === 'durSec') {
      const seconds = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];
      const timeStep = seconds.find(step => step >= targetStep);
      return timeStep ? timeStep * 3 : niceChartCeiling(rawMax / 86400) * 86400;
    }
    const scale = 10 ** Math.floor(Math.log10(targetStep));
    const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(n => n * scale)
      .find(n => n >= targetStep && (!['calls', 'totalTok', 'effectiveTok'].includes(metric) || Number.isInteger(n)));
    return 3 * (step ?? Math.ceil(targetStep));
  }

  function findUsageAnalyticsContext() {
    const result = { store: null, router: null };
    for (const selector of ['[data-testid="conversation-list-sidebar"]', '[data-testid="conversation-row-sidebar"]', '[data-testid="settings-sidebar"]', 'body']) {
      const el = document.querySelector(selector);
      if (!el) continue;
      const key = Object.keys(el).find((name) => name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$'));
      let fiber = el[key];
      for (let depth = 0; fiber && depth < 240; depth++, fiber = fiber.return) {
        const value = fiber.memoizedProps?.value;
        if (typeof value?.store?.getState === 'function') result.store ??= value.store;
        if (value?.routesByPath && typeof value.navigate === 'function') result.router ??= value;
        if (result.store && result.router) return result;
      }
    }
    return result;
  }

  function formatUsageProjectLabel(projectId, isZh) {
    const raw = String(projectId || '').trim();
    if (!raw || raw === 'Unassigned' || raw === 'outside-of-project') {
      return isZh ? '项目外' : 'Outside of Project';
    }
    if (raw === 'default-cli-project') {
      return isZh ? 'CLI 项目' : 'CLI Project';
    }
    return raw;
  }

  function usageAnalyticsChatInfo(chat, state, untitled, isZh = false) {
    const summary = state?.trajectorySummaries?.summaries?.[chat.id];
    const projectId = summary?.trajectoryMetadata?.projectId || summary?.projectId || chat.projectId;
    const project = state?.sidebarProjects?.projects?.find((p) => p?.id === projectId);
    let workspace = '';
    if (projectId === 'outside-of-project' || projectId === 'default-cli-project') {
      workspace = formatUsageProjectLabel(projectId, isZh);
    } else if (project?.name) {
      workspace = String(project.name).trim();
    } else if (projectId) {
      workspace = formatUsageProjectLabel(projectId, isZh);
    }
    return {
      title: [summary?.annotations?.title, summary?.summary, summary?.title, chat.fallbackTitle]
        .find((value) => typeof value === 'string' && value.trim())?.trim() || untitled,
      workspace
    };
  }

  function createUsageAnalyticsPane({ root, request, isZhUi, openChat, sshHosts }) {
    const t = (en, zh) => isZhUi() ? zh : en;
    const locale = () => isZhUi() ? 'zh-CN' : 'en-US';
    const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
    const num = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
    const compact = (n) => num(n).toLocaleString(locale(), { notation: 'compact', maximumFractionDigits: 1 });
    const exact = (n) => num(n).toLocaleString(locale(), { maximumFractionDigits: 1 });
    const intFmt = (n) => Math.round(num(n)).toLocaleString(locale());
    const D_COL = ['var(--ag-ua-d1)', 'var(--ag-ua-d2)', 'var(--ag-ua-d3)', 'var(--ag-ua-d4)', 'var(--ag-ua-d6)'];
    const TOK_COL = {
      cacheRead: 'var(--ag-ua-d1)',
      cacheWrite: 'var(--ag-ua-d3)',
      inTok: 'var(--ag-ua-d6)',
      respTok: 'var(--ag-ua-d2)',
      thinkTok: 'var(--ag-ua-d4)'
    };

    const state = {
      host: '',
      range: '7d',
      filters: { model: '', project: '', effort: '', source: '' },
      selectedDay: '',
      trendMetric: 'tok',
      hmMode: 'hourly',
      donuts: { model: 'tok', project: 'tok', effort: 'tok', tokenType: 'tok' },
      logFilter: 'all',
      logSearch: '',
      logChatId: '',
      logPage: 1,
      logPageSize: 20
    };
    let result = null, ticket = 0, destroyed = false, loading = false;
    let expandedLog = '', searchTimer = null;
    let cachedStore = null;

    function currentStore() {
      try {
        if (typeof cachedStore?.getState === 'function') return cachedStore.getState();
      } catch {
        cachedStore = null;
      }
      try {
        const found = findUsageAnalyticsContext().store;
        if (typeof found?.getState === 'function') {
          cachedStore = found;
          return found.getState();
        }
      } catch {}
      return null;
    }
    function projectLabel(projectId, store) {
      const raw = String(projectId || '').trim();
      if (!raw || raw === 'Unassigned' || raw === 'outside-of-project' || raw === 'default-cli-project') {
        return formatUsageProjectLabel(raw, isZhUi());
      }
      const proj = store?.sidebarProjects?.projects?.find((p) => p?.id === raw);
      return proj?.name ? String(proj.name).trim() : raw;
    }
    function effortLabel(key) {
      const map = {
        xhigh: t('Extra High', '极高'),
        high: t('High', '高'),
        medium: t('Medium', '中'),
        low: t('Low', '低'),
        minimal: t('Minimal', '最低'),
        standard: t('Standard', '标准')
      };
      return Object.hasOwn(map, key) ? map[key] : key;
    }
    function distItemLabel(groupKey, key, fallback, store) {
      if (key === 'Other') return t('Other', '其他');
      if (key === 'Unknown') return t('Unknown', '未知');
      if (groupKey === 'project') return projectLabel(key, store);
      if (groupKey === 'effort') return effortLabel(key);
      if (groupKey === 'source') return key === 'subagent' ? t('Subagent', '子代理') : t('Main chat', '主对话');
      const tokMap = {
        cacheRead: t('Cache read', '缓存读取'),
        cacheWrite: t('Cache write', '缓存写入'),
        inTok: t('Uncached input', '未缓存输入'),
        respTok: t('Response', '回复输出'),
        thinkTok: t('Thinking', '思考输出')
      };
      if (groupKey === 'tokenType' && Object.hasOwn(tokMap, key)) return tokMap[key];
      return fallback || key;
    }
    function iconSvg(name) {
      const paths = {
        trend: '<path d="M2 11l3.5-4 3 2.5L13 4"/>',
        cal: '<rect x="2" y="3" width="11" height="10" rx="1.5"/><path d="M2 6.5h11M5 1.8v2.2M10 1.8v2.2"/>',
        cpu: '<rect x="4" y="4" width="7" height="7" rx="1"/><path d="M6 1.5v2M9 1.5v2M6 11.5v2M9 11.5v2M1.5 6h2M1.5 9h2M11.5 6h2M11.5 9h2"/>',
        folder: '<path d="M2 4.5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5H12A1.5 1.5 0 0 1 13.5 6v5.5A1.5 1.5 0 0 1 12 13H3.5A1.5 1.5 0 0 1 2 11.5z"/>',
        sliders: '<path d="M2 4.5h11M2 10.5h11"/><circle cx="5.5" cy="4.5" r="1.5" fill="var(--ag-ua-card)"/><circle cx="10" cy="10.5" r="1.5" fill="var(--ag-ua-card)"/>',
        layers: '<path d="M7.5 2L13 5l-5.5 3L2 5zM2 8l5.5 3L13 8M2 11l5.5 3L13 11"/>'
      };
      return '<span class="ag-ua-ch-ico" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">' +
        (paths[name] || '') + '</svg></span>';
    }
    function dateOf(key) { return new Date(key + 'T12:00:00'); }
    function shortDay(key) {
      if (!key) return '';
      const d = dateOf(key);
      return (d.getMonth() + 1) + '/' + d.getDate();
    }
    function prettyDay(key) {
      return key ? dateOf(key).toLocaleDateString(locale(), { month: 'short', day: 'numeric' }) : '';
    }
    function formatLogDateTime(ms) {
      const d = new Date(num(ms));
      if (Number.isNaN(d.getTime())) return '—';
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      if (isZhUi()) return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hh + ':' + mm;
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' + hh + ':' + mm;
    }
    function deltaHtml(cur, prev, isPoints = false) {
      const p = num(prev);
      if (isPoints) {
        if (!p && !cur) return '';
        let diff = num(cur) - p;
        if (Math.abs(diff) < 0.05) diff = 0;
        const sign = diff > 0 ? '+' : '';
        return '<span class="ag-ua-kpi-delta">' + esc(sign + exact(diff) + '%') + '</span>';
      }
      if (p <= 0) return '';
      let pct = (num(cur) - p) / p * 100;
      if (Math.abs(pct) < 0.05) pct = 0;
      const sign = pct > 0 ? '+' : '';
      const fullText = sign + exact(pct) + '%';
      const display = pct > 999 ? '>999%' : pct < -999 ? '<-999%' : fullText;
      const title = display !== fullText ? ' title="' + esc(fullText) + '"' : '';
      return '<span class="ag-ua-kpi-delta"' + title + '>' + esc(display) + '</span>';
    }
    function heatLevel(val, maxVal) {
      if (!val || maxVal <= 0) return 0;
      const r = val / maxVal;
      if (r >= 0.8) return 5;
      if (r >= 0.6) return 4;
      if (r >= 0.4) return 3;
      if (r >= 0.2) return 2;
      return 1;
    }

    function filterBar(store) {
      const ranges = [
        ['today', t('Today', '今天')],
        ['week', t('Week', '本周')],
        ['month', t('Month', '本月')],
        ['24h', '24H'],
        ['7d', '7D'],
        ['30d', '30D'],
        ['90d', '90D']
      ];
      const opts = result?.filterOptions || { models: [], projects: [], efforts: [] };
      const allLabel = t('All', '全部');
      function pillSelect(control, label, items, curVal, mapLabel, emptyLabel = allLabel) {
        const list = curVal && !items.includes(curVal) ? [curVal, ...items] : items;
        return '<label class="ag-ua-filter-pill' + (curVal ? ' is-active' : '') + '"><span>' + esc(label) +
          '</span><select data-ua-control="' + control + '" aria-label="' + esc(label) + '"><option value="">' + esc(emptyLabel) + '</option>' +
          list.map((k) => '<option value="' + esc(k) + '"' + (k === curVal ? ' selected' : '') + '>' + esc(mapLabel ? mapLabel(k) : k) + '</option>').join('') +
          '</select><span class="ag-ua-chev" aria-hidden="true">⌄</span></label>';
      }
      const hasAnyFilter = Boolean(state.filters.model || state.filters.project || state.filters.effort || state.filters.source || state.selectedDay || state.logChatId);
      const updated = result?.generatedAtMs ? new Date(result.generatedAtMs).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) : '';
      return '<div class="ag-ua-filterbar"><div class="ag-ua-range-group" role="group" aria-label="' + t('Time range', '时间范围') + '">' +
        ranges.map(([key, name]) => '<button type="button" data-ua-action="range" data-ua-value="' + key + '" aria-pressed="' + (state.range === key) + '">' + esc(name) + '</button>').join('') +
        '</div>' +
        (sshHosts.length ? pillSelect('host', t('Host', '主机'), sshHosts, state.host, null, t('Local', '本机')) : '') +
        pillSelect('filter-model', t('Model', '模型'), opts.models || [], state.filters.model) +
        pillSelect('filter-project', t('Project', '项目'), opts.projects || [], state.filters.project, (id) => projectLabel(id, store)) +
        pillSelect('filter-effort', t('Effort', '强度'), opts.efforts || [], state.filters.effort, effortLabel) +
        pillSelect('filter-source', t('Source', '来源'), ['main', 'subagent'], state.filters.source, (k) => k === 'subagent' ? t('Subagent', '子代理') : t('Main', '主对话')) +
        (hasAnyFilter ? '<button type="button" class="ag-ua-pill-btn ag-ua-pill-btn--acc" data-ua-action="clear-filters">' + t('Reset ×', '重置 ×') + '</button>' : '') +
        '<div class="ag-ua-filter-r">' +
        (updated ? '<span class="ag-ua-updated">' + t('Updated ', '更新于 ') + esc(updated) + '</span>' : '') +
        '<button type="button" class="ag-ua-pill-btn" data-ua-action="refresh"' +
        (updated ? ' title="' + esc(t('Updated ', '更新于 ') + updated) + '"' : '') + '>' + t('Refresh', '刷新') + '</button></div></div>';
    }

    function kpiRow(k) {
      const outTok = num(k.outTok);
      const thinking = Math.min(num(k.thinkTok), outTok);
      const resp = Math.max(0, outTok - thinking);
      const thinkPct = outTok > 0 ? Math.round(thinking / outTok * 100) : 0;
      const hitPct = num(k.cacheHitRate);
      const totalTok = num(k.totalTok);
      const inShare = totalTok > 0 ? usageAnalyticsShare(num(k.inTok) / totalTok * 100) : '0%';
      const inSub = totalTok > 0
        ? t('Share of total ', '占总量 ') + inShare
        : t('No input yet', '暂无输入');
      const cacheSub = num(k.cacheWrite) > 0
        ? t('Write ', '写入 ') + compact(k.cacheWrite) + ' · ' + t('Eff ', '非缓存 ') + compact(k.effectiveTok)
        : t('Non-cached ', '非缓存 ') + compact(k.effectiveTok);
      const outSubFull = t('Think ', '思考 ') + intFmt(thinking) + t(' · Reply ', ' · 回复 ') + intFmt(resp);
      const outSubShort = thinking > 0
        ? (isZhUi() ? '含思考 ' + compact(thinking) + ' (' + thinkPct + '%)' : 'Think ' + compact(thinking) + ' (' + thinkPct + '%)')
        : (outTok > 0 ? t('Reply output only', '纯回复输出') : t('No output yet', '暂无输出'));
      return '<section class="ag-ua-kpi-row ag-ua-num">' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Total tokens', '总 Token') + '</span>' +
          deltaHtml(k.totalTok, k.prevPeriodTotalTok) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(compact(k.totalTok)) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(intFmt(k.calls)) + t(' calls · ', ' 次 · ') + esc(intFmt(k.activeChats)) + t(' chats', ' 对话') + '</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Input tokens', '输入 Token') + '</span>' +
          deltaHtml(k.inTok, k.prevPeriodInTok) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(compact(k.inTok)) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(inSub) + '</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Output tokens', '输出 Token') + '</span>' +
          deltaHtml(k.outTok, k.prevPeriodOutTok) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(compact(outTok)) + '</div>' +
          '<div class="ag-ua-kpi-sub" title="' + esc(outSubFull) + '">' + esc(outSubShort) + '</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Cache read', '缓存 Token') + '</span>' +
          deltaHtml(k.cacheRead, k.prevPeriodCacheRead) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(compact(k.cacheRead)) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(cacheSub) + '</div></div>' +
        '<div class="ag-ua-card ag-ua-kpi-card"><div class="ag-ua-kpi-hd"><span>' + t('Cache hit rate', '缓存命中率') + '</span>' +
          deltaHtml(k.cacheHitRate, k.prevPeriodCacheHitRate, true) + '</div>' +
          '<div class="ag-ua-kpi-val">' + esc(usageAnalyticsShare(hitPct)) + '</div>' +
          '<div class="ag-ua-kpi-sub">' + esc(intFmt(Math.round(num(k.avgTps)))) + ' tok/s · ' + t('TTFT ', '首字 ') + esc(exact(k.avgTtftSec)) + 's</div></div>' +
        '</section>';
    }

    function quotaStrip() {
      const snap = window.__ag_get_quota_snapshot?.();
      const groups = Array.isArray(snap?.groups) ? snap.groups : [];
      if (!groups.length) {
        return '<section class="ag-ua-card ag-ua-quota-strip is-single"><span style="font-size:12px;color:var(--ag-ua-muted)">' +
          t('Model quotas: waiting for quota data…', '模型配额：正在等候模型配额数据…') + '</span></section>';
      }
      const activeModel = snap?.activeModel || (typeof getSelectedModelLabel === 'function' ? getSelectedModelLabel() : '');
      const activeIdx = typeof matchActiveQuotaGroupIndex === 'function' ? matchActiveQuotaGroupIndex(groups, activeModel) : -1;
      const ordered = groups.map((g, i) => ({ g, active: i === activeIdx }));
      if (activeIdx > 0) {
        const [cur] = ordered.splice(activeIdx, 1);
        ordered.unshift(cur);
      }
      return '<section class="ag-ua-card ag-ua-quota-strip' + (ordered.length === 1 ? ' is-single' : '') + '">' +
        ordered.map(({ g, active }) => {
          const title = typeof formatPoolTitle === 'function' ? formatPoolTitle(g.displayName || g.shortLabel, isZhUi()) : (g.displayName || g.shortLabel);
          const windows = [['fiveHour', t('5-hour', '5 小时')], ['weekly', t('7-day', '7 天')]].filter(([k]) => g[k]);
          return '<div class="ag-ua-q-col"><div class="ag-ua-q-title"><b>' + esc(title) + '</b><span>' +
            (active ? '<i class="ag-ua-q-dot" aria-hidden="true"></i>' + t('Active', '当前使用') : t('Idle', '未在使用')) +
            '</span></div><div class="ag-ua-q-wins">' +
            windows.map(([key, name]) => {
              const b = g[key];
              const pct = Math.max(0, Math.min(100, Math.round(num(b.remainingFraction) * 100)));
              const disabled = Boolean(b.disabled);
              const lvl = disabled ? 'disabled' : pct <= 10 ? 'bad' : pct <= 30 ? 'warn' : 'good';
              const pctCls = disabled ? '' : pct <= 10 ? ' class="is-bad"' : pct <= 30 ? ' class="is-warn"' : '';
              const label = disabled ? (isZhUi() ? name + ' (暂停)' : name + ' (Paused)') : name;
              const tip = disabled ? ' title="' + esc(isZhUi() ? '周限额已耗尽，当前窗口暂不生效' : (b.disabledReason || 'Paused while weekly limit is reached')) + '"' : '';
              let resetText = '—';
              if (typeof formatQuotaCountdownLabel === 'function') resetText = formatQuotaCountdownLabel(b, isZhUi()) || '—';
              else if (typeof formatQuotaCountdown === 'function') resetText = pct >= 100 ? t('Full', '已满') : t('Resets in ', '距重置 ') + formatQuotaCountdown(b.resetMs, b.remainingFraction);
              return '<div class="ag-ua-q-win' + (disabled ? ' is-disabled' : '') + '"' + tip + '>' +
                '<div class="ag-ua-q-top"><span>' + esc(label) + '</span><b' + pctCls + '>' + pct + '%</b></div>' +
                '<div class="ag-ua-q-bar"><i style="width:' + pct + '%" data-level="' + lvl + '"></i></div>' +
                '<div class="ag-ua-q-rst">' + esc(resetText) + '</div></div>';
            }).join('') + '</div></div>';
        }).join('') + '</section>';
    }

    function trendCard() {
      const isHourly = Boolean(result?.isHourly && result?.history?.hours?.length);
      const raw = isHourly ? result.history.hours : (result?.history?.days || []);
      const metric = state.trendMetric;
      const items = raw.map((item) => {
        if (isHourly) {
          const inp = num(item.inTok) + num(item.cacheWrite);
          return {
            key: item.key,
            day: '',
            label: item.label,
            inTok: inp,
            outTok: num(item.outTok),
            cacheRead: num(item.cacheRead),
            totalTok: num(item.totalTok),
            calls: num(item.calls),
            hit: num(item.cacheHitRate),
            tps: num(item.avgTps)
          };
        }
        const d = item.detail || {};
        const inp = num(d.inTok) + num(d.cacheWrite);
        const cacheR = num(d.cacheRead);
        const outT = num(d.outTok);
        const denom = inp + cacheR;
        const tps = Number.isFinite(Number(d.avgTps)) ? Number(d.avgTps)
          : (num(d.streamSum) > 0 ? num(d.streamOutTok) / num(d.streamSum) : (num(d.durSec) > 0 ? outT / num(d.durSec) : 0));
        return {
          key: item.date,
          day: item.date,
          label: shortDay(item.date),
          inTok: inp,
          outTok: outT,
          cacheRead: cacheR,
          totalTok: inp + cacheR + outT,
          calls: num(d.calls),
          hit: denom > 0 ? 100 * cacheR / denom : 0,
          tps
        };
      });
      const hasData = items.some((x) => x.totalTok > 0 || x.calls > 0);
      let svgHtml = '';
      if (!hasData) {
        svgHtml = '<div class="ag-ua-empty">' + t('No usage in this period.', '此周期内暂无用量。') + '</div>';
      } else {
        const W = 430, H = 168, padL = 44, padR = 8, padT = 10, padB = 22;
        const cw = W - padL - padR, ch = H - padT - padB;
        const st = cw / items.length;
        const tickEvery = items.length <= 7 ? 1 : items.length <= 14 ? 2 : Math.ceil(items.length / 6);
        let marks = '';
        if (metric === 'hit' || metric === 'tps') {
          const isTps = metric === 'tps';
          const ceil = isTps ? niceChartCeiling(Math.max(...items.map((it) => it.tps), 10)) : 100;
          const yVals = isTps ? [0, ceil / 2, ceil] : [0, 50, 100];
          yVals.forEach((val) => {
            const y = padT + ch * (1 - val / ceil);
            const lbl = isTps ? (val === 0 ? '0' : Math.round(val) + '/s') : (val + '%');
            marks += '<line class="ag-ua-gridline" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>' +
              '<text class="ag-ua-tick" text-anchor="end" x="' + (padL - 7) + '" y="' + (y + 3.5).toFixed(1) + '">' + esc(lbl) + '</text>';
          });
          const pts = [];
          items.forEach((it, idx) => {
            const cx = padL + st * (idx + 0.5);
            const active = isTps ? it.tps > 0 : it.calls > 0;
            if (active) pts.push({ x: cx, y: padT + ch * (1 - Math.min(ceil, isTps ? it.tps : it.hit) / ceil), it });
            if (idx === 0 || idx === items.length - 1 || (idx % tickEvery === 0 && idx < items.length - Math.max(1, Math.floor(tickEvery * 0.5)))) {
              marks += '<text class="ag-ua-tick" text-anchor="middle" x="' + cx.toFixed(1) + '" y="' + (H - 5) + '">' + esc(it.label) + '</text>';
            }
          });
          if (pts.length > 1) {
            const linePath = pts.map((p, i) => (i ? 'L' : 'M') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' ');
            marks += '<path fill="var(--ag-ua-acc)" fill-opacity="0.08" d="' + linePath +
              ' L' + pts.at(-1).x.toFixed(1) + ' ' + (padT + ch) + ' L' + pts[0].x.toFixed(1) + ' ' + (padT + ch) + ' Z"/>';
            marks += '<path fill="none" stroke="var(--ag-ua-acc)" stroke-width="1.8" stroke-linejoin="round" d="' + linePath + '"/>';
          }
          items.forEach((it, idx) => {
            const cx = padL + st * (idx + 0.5);
            const selected = Boolean(it.day && state.selectedDay === it.day);
            const active = isTps ? it.tps > 0 : it.calls > 0;
            const tip = isTps
              ? (it.tps > 0
                ? it.label + ' · ' + t('Avg ', '均速 ') + intFmt(Math.round(it.tps)) + ' tok/s\n' + t('Out ', '输出 ') + compact(it.outTok) + ' · ' + intFmt(it.calls) + t(' calls', ' 次调用')
                : it.label + ' · ' + t('No speed data', '无速度样本'))
              : (it.calls > 0
                ? it.label + ' · ' + t('Cache hit ', '缓存命中 ') + usageAnalyticsShare(it.hit) + '\n' + intFmt(it.calls) + t(' calls', ' 次调用')
                : it.label + ' · ' + t('No activity', '无调用'));
            const py = padT + ch * (1 - Math.min(ceil, isTps ? it.tps : it.hit) / ceil);
            marks += '<g' + (it.day ? ' role="button" tabindex="0" data-ua-action="day" data-ua-value="' + esc(it.day) + '" aria-pressed="' + selected + '"' : ' tabindex="0"') +
              ' data-ua-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
              '<rect class="ag-ua-hit" fill="transparent" x="' + (cx - st / 2).toFixed(1) + '" y="' + padT + '" width="' + st.toFixed(1) + '" height="' + ch + '"/>' +
              (active ? '<circle cx="' + cx.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="3.2" fill="var(--ag-ua-card)" stroke="var(--ag-ua-acc)" stroke-width="1.8"/>' : '') +
              '</g>';
          });
        } else {
          const vals = items.map((it) => metric === 'calls' ? it.calls : it.totalTok);
          const ceil = niceChartCeiling(Math.max(...vals, 1), metric === 'calls' ? 'calls' : 'totalTok');
          const bw = Math.min(28, Math.max(3, st * (items.length <= 12 ? 0.56 : 0.72)));
          [0, ceil / 2, ceil].forEach((val) => {
            const y = padT + ch * (1 - val / ceil);
            const lbl = val === 0 ? '0' : compact(val);
            marks += '<line class="ag-ua-gridline" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"/>' +
              '<text class="ag-ua-tick" text-anchor="end" x="' + (padL - 7) + '" y="' + (y + 3.5).toFixed(1) + '">' + esc(lbl) + '</text>';
          });
          items.forEach((it, idx) => {
            const cx = padL + st * (idx + 0.5);
            const selected = Boolean(it.day && state.selectedDay === it.day);
            const tip = metric === 'calls'
              ? it.label + ' · ' + intFmt(it.calls) + t(' calls', ' 次调用')
              : it.label + ' · ' + t('Total ', '总计 ') + compact(it.totalTok) + '\n' + t('Cache ', '缓存 ') + compact(it.cacheRead) + ' · ' + t('In ', '输入 ') + compact(it.inTok) + ' · ' + t('Out ', '输出 ') + compact(it.outTok);
            marks += '<g' + (it.day ? ' role="button" tabindex="0" data-ua-action="day" data-ua-value="' + esc(it.day) + '" aria-pressed="' + selected + '"' : ' tabindex="0"') +
              ' data-ua-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
              '<rect class="ag-ua-hit" fill="transparent" x="' + (cx - st / 2).toFixed(1) + '" y="' + padT + '" width="' + st.toFixed(1) + '" height="' + ch + '"/>';
            if (metric === 'calls') {
              const bh = ch * it.calls / ceil;
              if (bh > 0.4) {
                marks += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + (padT + ch - bh).toFixed(1) + '" width="' + bw.toFixed(1) +
                  '" height="' + Math.max(1.5, bh).toFixed(1) + '" rx="2" fill="var(--ag-ua-acc)" opacity="0.88"/>';
              }
            } else if (it.totalTok > 0) {
              const totalH = Math.min(ch, Math.max(2, ch * it.totalTok / ceil));
              const segs = [
                [it.cacheRead, 'var(--ag-ua-bar-cache)', 1.2],
                [it.inTok, 'var(--ag-ua-bar-in)', 1.8],
                [it.outTok, 'var(--ag-ua-bar-out)', 2.0]
              ].filter(([v]) => v > 0);
              let heights = segs.map(([v, , minH]) => Math.max(minH, ch * v / ceil));
              const sumH = heights.reduce((a, b) => a + b, 0);
              if (sumH > totalH && sumH > 0) {
                // Keep top thin slices visible by trimming the tallest slice first
                const excess = sumH - totalH;
                const maxI = heights.reduce((bi, h, i) => h > heights[bi] ? i : bi, 0);
                if (heights[maxI] - excess >= 1.5) heights[maxI] -= excess;
                else heights = heights.map((h) => h * totalH / sumH);
              }
              let y = padT + ch;
              segs.forEach(([, col], i) => {
                const hh = heights[i];
                y -= hh;
                marks += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) +
                  '" height="' + Math.max(1, hh - 0.5).toFixed(1) + '" fill="' + col + '"/>';
              });
            }
            marks += '</g>';
            if (idx === 0 || idx === items.length - 1 || (idx % tickEvery === 0 && idx < items.length - Math.max(1, Math.floor(tickEvery * 0.5)))) {
              marks += '<text class="ag-ua-tick" text-anchor="middle" x="' + cx.toFixed(1) + '" y="' + (H - 5) + '">' + esc(it.label) + '</text>';
            }
          });
        }
        svgHtml = '<div class="ag-ua-chart-wrap"><svg class="ag-ua-chart" viewBox="0 0 ' + W + ' ' + H + '" role="group" aria-label="' + t('Usage trend', '用量趋势') + '">' + marks + '</svg></div>';
      }
      return '<div class="ag-ua-card"><div class="ag-ua-ch"><div class="ag-ua-ch-l">' + iconSvg('trend') +
        '<h4>' + (isHourly ? t('Hourly trend', '小时趋势') : t('Daily trend', '每日趋势')) + '</h4>' +
        (metric === 'tok'
          ? '<div class="ag-ua-ch-legend"><span><i style="background:var(--ag-ua-bar-out)"></i>' + t('Out', '输出') +
            '</span><span><i style="background:var(--ag-ua-bar-in)"></i>' + t('In', '输入') +
            '</span><span><i style="background:var(--ag-ua-bar-cache)"></i>' + t('Cache', '缓存') + '</span></div>'
          : '') +
        '</div><div class="ag-ua-seg">' +
        [['tok', 'Token'], ['calls', t('Calls', '调用')], ['hit', t('Hit %', '命中率')], ['tps', t('Speed', '速度')]].map(([k, lbl]) =>
          '<button type="button" data-ua-action="trend-metric" data-ua-value="' + k + '" aria-pressed="' + (metric === k) + '">' + esc(lbl) + '</button>'
        ).join('') + '</div></div>' + svgHtml + '</div>';
    }

    function heatmapCard() {
      const hm = result?.heatmap;
      const mode = state.hmMode;
      const scaleHtml = '<span class="ag-ua-hm-scale"><span>' + t('Less', '少') + '</span>' +
        [0, 1, 2, 3, 4, 5].map((lv) => '<i style="background:var(--ag-ua-hm' + lv + ')"></i>').join('') +
        '<span>' + t('More', '多') + '</span></span>';
      let body = '';
      if (mode === 'hourly') {
        const matrix = hm?.hourly || Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0 })));
        const dayNames = isZhUi() ? ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        let maxTok = 0, totalCalls = 0;
        const hourTotals = new Array(24).fill(0);
        for (let d = 0; d < 7; d++) {
          for (let h = 0; h < 24; h++) {
            const cell = matrix[d]?.[h] || { tok: 0, calls: 0 };
            if (cell.tok > maxTok) maxTok = cell.tok;
            totalCalls += cell.calls;
            hourTotals[h] += cell.tok;
          }
        }
        // Find peak 4-hour block
        let bestStart = 0, bestSum = 0;
        for (let h = 0; h < 24; h++) {
          let sum = 0;
          for (let k = 0; k < 4; k++) sum += hourTotals[(h + k) % 24];
          if (sum > bestSum) { bestSum = sum; bestStart = h; }
        }
        const peakRange = bestSum > 0
          ? String(bestStart).padStart(2, '0') + ':00–' + String((bestStart + 4) % 24).padStart(2, '0') + ':00'
          : '—';
        let cells = '';
        for (let d = 0; d < 7; d++) {
          cells += '<div class="ag-ua-hm7-day">' + dayNames[d] + '</div>';
          for (let h = 0; h < 24; h++) {
            const cell = matrix[d]?.[h] || { tok: 0, calls: 0 };
            const lv = heatLevel(cell.tok, maxTok);
            const tip = dayNames[d] + ' ' + String(h).padStart(2, '0') + ':00 · ' +
              (cell.calls ? compact(cell.tok) + ' Token · ' + intFmt(cell.calls) + t(' calls', ' 次调用') : t('No activity', '无活动'));
            cells += '<button type="button" class="ag-ua-hm7-cell" data-lv="' + lv + '" data-ua-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '"></button>';
          }
        }
        const hrs = '<div></div>' + Array.from({ length: 24 }, (_, h) => '<div>' + (h % 3 === 0 ? String(h).padStart(2, '0') : '') + '</div>').join('');
        body = '<div class="ag-ua-hm-body"><div class="ag-ua-hm7-grid ag-ua-num">' + cells + '</div>' +
          '<div class="ag-ua-hm7-hrs ag-ua-num">' + hrs + '</div></div>' +
          '<div class="ag-ua-hm-foot ag-ua-num"><span>' + t('Peak ', '高峰时段 ') + '<b>' + peakRange + '</b> · ' +
          intFmt(totalCalls) + t(' calls', ' 次调用') + '</span>' + scaleHtml + '</div>';
      } else {
        const cal = hm?.calendar || { days: [], activeDays: 0, currentStreak: 0 };
        const dayMap = new Map((cal.days || []).map((d) => [d.date, d]));
        let maxTok = 0;
        for (const d of cal.days || []) if (d.tok > maxTok) maxTok = d.tok;
        const endDate = cal.days?.length ? dateOf(cal.days.at(-1).date) : new Date(result?.generatedAtMs || Date.now());
        const startDate = new Date(endDate);
        startDate.setDate(endDate.getDate() - 181);
        startDate.setDate(startDate.getDate() - ((startDate.getDay() + 6) % 7));
        const months = new Array(26).fill('');
        let prevM = -1;
        const grid = Array.from({ length: 7 }, () => []);
        for (let w = 0; w < 26; w++) {
          for (let r = 0; r < 7; r++) {
            const d = new Date(startDate);
            d.setDate(startDate.getDate() + w * 7 + r);
            if (r === 0 && d.getMonth() !== prevM) {
              prevM = d.getMonth();
              months[w] = isZhUi() ? (d.getMonth() + 1) + '月' : d.toLocaleDateString('en-US', { month: 'short' });
            }
            const key = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
            const fut = d.getTime() > endDate.getTime() + 43200000;
            const info = dayMap.get(key) || { date: key, tok: 0, calls: 0 };
            grid[r].push({ key, fut, tok: info.tok, calls: info.calls, lv: heatLevel(info.tok, maxTok) });
          }
        }
        const rowLbls = isZhUi() ? ['一', '', '三', '', '五', '', '日'] : ['M', '', 'W', '', 'F', '', 'S'];
        let cells = '';
        for (let r = 0; r < 7; r++) {
          cells += '<div class="ag-ua-hmcal-day">' + rowLbls[r] + '</div>';
          for (let w = 0; w < 26; w++) {
            const c = grid[r][w];
            if (c.fut) cells += '<div></div>';
            else {
              const tip = prettyDay(c.key) + ' · ' + (c.calls ? compact(c.tok) + ' Token · ' + intFmt(c.calls) + t(' calls', ' 次调用') : t('No activity', '无活动'));
              cells += '<button type="button" class="ag-ua-hmcal-cell" data-lv="' + c.lv + '" data-ua-action="day" data-ua-value="' + esc(c.key) +
                '" aria-pressed="' + (state.selectedDay === c.key) + '" data-ua-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '"></button>';
            }
          }
        }
        body = '<div class="ag-ua-hm-body"><div class="ag-ua-hmcal-months ag-ua-num"><div></div>' + months.map((m) => '<div>' + esc(m) + '</div>').join('') + '</div>' +
          '<div class="ag-ua-hmcal-grid">' + cells + '</div></div>' +
          '<div class="ag-ua-hm-foot ag-ua-num"><span>' + t('26w active ', '近 26 周活跃 ') + '<b>' + intFmt(cal.activeDays) + t('d', ' 天') + '</b> · ' +
          t('Streak ', '连续 ') + '<b>' + intFmt(cal.currentStreak) + t('d', ' 天') + '</b></span>' + scaleHtml + '</div>';
      }
      return '<div class="ag-ua-card"><div class="ag-ua-ch"><div class="ag-ua-ch-l">' + iconSvg('cal') +
        '<h4>' + (mode === 'hourly' ? t('Hourly activity', '分时活跃') : t('Calendar activity', '日历活跃')) + '</h4></div>' +
        '<div class="ag-ua-seg">' +
        '<button type="button" data-ua-action="hm-mode" data-ua-value="hourly" aria-pressed="' + (mode === 'hourly') + '">' + t('Hourly', '分时') + '</button>' +
        '<button type="button" data-ua-action="hm-mode" data-ua-value="calendar" aria-pressed="' + (mode === 'calendar') + '">' + t('Calendar', '日历') + '</button>' +
        '</div></div>' + body + '</div>';
    }

    function donutCard(groupKey, title, iconName, store) {
      const mode = state.donuts[groupKey] || 'tok';
      const dist = result?.distributions || {};
      const isSourceMode = groupKey === 'tokenType' && mode === 'calls';
      const activeGroup = isSourceMode ? 'source' : groupKey;
      const items = Array.isArray(dist[activeGroup]) ? dist[activeGroup] : [];
      const useCalls = mode === 'calls';
      const total = items.reduce((s, it) => s + num(useCalls ? it.calls : it.totalTok), 0);
      const colorFor = (key, idx) => {
        if (activeGroup === 'tokenType' && Object.hasOwn(TOK_COL, key)) return TOK_COL[key];
        if (key === 'Other') return 'var(--ag-ua-d6)';
        return D_COL[idx % D_COL.length];
      };
      let acc = 0;
      const circles = items.map((it, idx) => {
        const pct = useCalls ? num(it.shareCalls) : num(it.shareTok);
        if (pct <= 0) return '';
        const dash = Math.max(0.6, pct - 0.8);
        const offset = -acc;
        acc += pct;
        const lbl = distItemLabel(activeGroup, it.key, it.label, store);
        const val = useCalls ? it.calls : it.totalTok;
        const tip = lbl + ' · ' + intFmt(val) + ' (' + usageAnalyticsShare(pct) + ')';
        return '<circle cx="46" cy="46" r="35" fill="none" stroke="' + colorFor(it.key, idx) + '" stroke-width="10" pathLength="100" stroke-dasharray="' +
          dash.toFixed(2) + ' 100" stroke-dashoffset="' + offset.toFixed(2) + '" transform="rotate(-90 46 46)" data-ua-tip="' + esc(tip) + '"/>';
      }).join('');
      const filterMap = { model: 'model', project: 'project', effort: 'effort', source: 'source' };
      const filterKey = filterMap[activeGroup] || '';
      const rows = items.map((it, idx) => {
        const lbl = distItemLabel(activeGroup, it.key, it.label, store);
        const val = useCalls ? it.calls : it.totalTok;
        const pct = useCalls ? num(it.shareCalls) : num(it.shareTok);
        const canFilter = Boolean(filterKey && it.key !== 'Other');
        const active = canFilter && state.filters[filterKey] === it.key;
        const valText = useCalls ? intFmt(val) : compact(val);
        const inner = '<span class="ag-ua-d-l"><i class="ag-ua-d-dot" style="background:' + colorFor(it.key, idx) + '"></i>' +
          '<span class="ag-ua-ellipsis" title="' + esc(lbl) + '">' + esc(lbl) + '</span></span>' +
          '<span class="ag-ua-d-r"><span title="' + esc(intFmt(val)) + '">' + esc(valText) + '</span><b>' + esc(usageAnalyticsShare(pct)) + '</b></span>';
        if (canFilter) {
          return '<button type="button" class="ag-ua-d-row" data-ua-action="toggle-filter" data-ua-value="' + esc(filterKey + ':' + it.key) +
            '" aria-pressed="' + active + '">' + inner + '</button>';
        }
        return '<div class="ag-ua-d-row">' + inner + '</div>';
      }).join('');
      const centerSub = isSourceMode ? t('Calls', '请求') : (useCalls ? t('Calls', '调用') : 'Token');
      const altBtnLabel = groupKey === 'tokenType' ? t('Source', '来源') : t('Calls', '调用');
      return '<div class="ag-ua-card"><div class="ag-ua-ch"><div class="ag-ua-ch-l">' + iconSvg(iconName) + '<h4>' + esc(title) + '</h4></div>' +
        '<div class="ag-ua-seg">' +
        '<button type="button" data-ua-action="donut-mode" data-ua-value="' + groupKey + ':tok" aria-pressed="' + (mode === 'tok') + '">Token</button>' +
        '<button type="button" data-ua-action="donut-mode" data-ua-value="' + groupKey + ':calls" aria-pressed="' + (mode === 'calls') + '">' + esc(altBtnLabel) + '</button>' +
        '</div></div>' +
        (!items.length
          ? '<div class="ag-ua-empty">' + t('No data in this period.', '此周期内暂无数据。') + '</div>'
          : '<div class="ag-ua-donut-body ag-ua-num"><div class="ag-ua-donut-ring"><svg width="92" height="92" viewBox="0 0 92 92" style="display:block">' +
            '<circle cx="46" cy="46" r="35" fill="none" stroke="var(--ag-ua-sub)" stroke-width="10"/>' + circles +
            '</svg><div class="ag-ua-donut-mid"><span>' + esc(centerSub) + '</span><strong>' + esc(compact(total)) + '</strong></div></div>' +
            '<div class="ag-ua-donut-rows">' + rows + '</div></div>') +
        '</div>';
    }

    function logDetailHtml(item, chatTitle, wsLabel) {
      const dur = num(item.durSec);
      const ttftPct = dur > 0 ? Math.min(100, Math.max(0, num(item.ttft) / dur * 100)) : 100;
      const isErr = Boolean(item.errCode || item.errMsg);
      const ctxPct = Math.min(100, num(item.ctxPct));
      return '<div class="ag-ua-log-detail ag-ua-num">' +
        (isErr
          ? '<div class="ag-ua-err-note"><strong>ERROR ' + esc(item.errCode || '') + '</strong><span class="ag-ua-mono">' + esc(item.errMsg || t('Request failed', '请求失败')) + '</span></div>'
          : '') +
        '<div class="ag-ua-detail-grid">' +
          '<div><div class="ag-ua-ld-k">' + t('Latency split (total ', '延迟拆分（总计 ') + esc(exact(dur)) + 's' + t(')', '）') + '</div>' +
            '<div class="ag-ua-ld-v">' + t('TTFT ', '首字 ') + esc(exact(item.ttft)) + 's · ' + t('Stream ', '流式 ') + esc(exact(item.stream)) + 's</div>' +
            '<div class="ag-ua-wf-mini" aria-hidden="true">' +
            (isErr
              ? '<i style="width:100%;background:var(--ag-ua-bad)"></i>'
              : '<i style="width:' + ttftPct.toFixed(1) + '%;background:var(--ag-ua-d3)"></i><i style="width:' + (100 - ttftPct).toFixed(1) + '%;background:var(--ag-ua-d1)"></i>') +
            '</div></div>' +
          '<div><div class="ag-ua-ld-k">' + t('Output split', '输出拆分') + '</div>' +
            '<div class="ag-ua-ld-v">' + (isErr ? t('No output', '无输出') : t('Think ', '思考 ') + esc(intFmt(item.thinkTok)) + t(' · Reply ', ' · 回复 ') + esc(intFmt(item.respTok))) + '</div>' +
            '<div class="ag-ua-ld-sub">' + (num(item.tps) > 0 ? t('Stream speed ', '流式速度 ') + esc(exact(item.tps)) + ' tok/s' : (isErr ? t('Request incomplete', '请求未完成') : '—')) + '</div></div>' +
          '<div><div class="ag-ua-ld-k">' + (num(item.cacheWrite) > 0 ? t('Cache write & context', '缓存写入与上下文') : t('Context window', '上下文占用')) + '</div>' +
            '<div class="ag-ua-ld-v">' + (num(item.cacheWrite) > 0
              ? t('Write ', '写入 ') + esc(intFmt(item.cacheWrite)) + ' · ' + t('Context ', '上下文 ') + esc(usageAnalyticsShare(ctxPct))
              : esc(usageAnalyticsShare(ctxPct))) + '</div>' +
            '<div class="ag-ua-ld-sub">' + esc(intFmt(item.ctx)) + ' / ' + esc(intFmt(item.maxCtx)) + '</div></div>' +
          '<div><div class="ag-ua-ld-k">' + t('Origin & step', '归属与步骤') + '</div>' +
            '<div class="ag-ua-ld-v">' + (item.isSubagent ? t('Subagent call', '子代理调用') : t('Main chat call', '主对话调用')) + ' · #' + esc(item.step) + '</div>' +
            '<div class="ag-ua-ld-sub ag-ua-ellipsis" title="' + esc(chatTitle) + '">' + esc(chatTitle) + '</div></div>' +
        '</div>' +
        '<div class="ag-ua-detail-foot"><span>' + t('Project: ', '项目：') + esc(wsLabel) + ' · ' + t('Effort: ', '推理强度：') + esc(effortLabel(item.effort)) + '</span>' +
          '<span class="ag-ua-detail-acts">' +
          '<button type="button" class="is-acc" data-ua-action="filter-chat" data-ua-value="' + esc(item.chatId) + '">' +
            (state.logChatId === item.chatId ? t('Show all chats', '查看全部对话') : t('Only this chat', '只看此对话请求')) + '</button>' +
          (state.host ? '' : '<button type="button" data-ua-action="open" data-ua-value="' + esc(item.chatId) + '">' + t('Open chat →', '打开对话 →') + '</button>') +
          '</span></div></div>';
    }

    function buildPageList(cur, total) {
      if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
      if (cur <= 4) return [1, 2, 3, 4, 5, '…', total];
      if (cur >= total - 3) return [1, '…', total - 4, total - 3, total - 2, total - 1, total];
      return [1, '…', cur - 1, cur, cur + 1, '…', total];
    }

    function logsSection(store) {
      const logs = result?.logs || { items: [], totalMatched: 0, totalAll: 0, errorCount: 0, slowCount: 0, page: 1, pageSize: 20, totalPages: 1 };
      const startIdx = logs.totalMatched > 0 ? (logs.page - 1) * logs.pageSize + 1 : 0;
      const endIdx = Math.min(logs.totalMatched, logs.page * logs.pageSize);
      const placeholder = state.host
        ? t('Filter by chat ID, model, project or error code…', '筛选对话 ID、模型、项目或错误码…')
        : t('Filter by chat, model, project or error…', '筛选对话、模型、项目或报错…');
      const rows = logs.items.map((item) => {
        const info = state.host
          ? { title: t('Chat ', '对话 ') + item.chatId.slice(0, 8), workspace: '' }
          : usageAnalyticsChatInfo({ id: item.chatId, projectId: item.projectId, fallbackTitle: item.fallbackTitle }, store, t('Untitled chat', '未命名对话'), isZhUi());
        const ws = info.workspace || projectLabel(item.projectId, store);
        const projChat = ws ? ws + ' · ' + info.title : info.title;
        const isErr = Boolean(item.errCode || item.errMsg);
        const hit = num(item.cacheHitRate);
        const hitCls = hit >= 75 ? 'is-good' : hit >= 40 ? 'is-warn' : 'is-bad';
        const dur = num(item.durSec);
        const open = expandedLog === item.id;
        return '<div class="ag-ua-log-item' + (open ? ' is-open' : '') + (isErr ? ' is-err' : '') + '">' +
          '<button type="button" class="ag-ua-log-row" data-ua-action="expand-log" data-ua-value="' + esc(item.id) + '" aria-expanded="' + open + '">' +
            '<span style="color:var(--ag-ua-muted);font-size:11.5px">' + esc(formatLogDateTime(item.ms)) + '</span>' +
            '<span style="display:flex;align-items:center;gap:5px;min-width:0"><span class="ag-ua-ellipsis" style="font-weight:500" title="' + esc(item.fullModel || item.model) + '">' + esc(item.model) + '</span>' +
              (item.isSubagent ? '<span class="ag-ua-tag-sub">' + t('Sub', '子代理') + '</span>' : '') + '</span>' +
            '<span class="ag-ua-ellipsis" style="color:var(--ag-ua-muted);font-size:11.5px" title="' + esc(projChat) + '">' + esc(projChat) + '</span>' +
            '<span class="r" style="color:var(--ag-ua-fg2)">' + esc(intFmt(item.inTok)) + '</span>' +
            '<span class="r" style="font-weight:550">' + (isErr ? '—' : esc(intFmt(item.outTok))) + '</span>' +
            '<span class="r" style="color:var(--ag-ua-muted)">' + esc(intFmt(item.cacheRead)) + '</span>' +
            '<span class="r ' + hitCls + '" style="font-weight:500">' + esc(usageAnalyticsShare(hit)) + '</span>' +
            '<span class="r">' + (isErr ? '<span class="ag-ua-tag-err">' + esc(item.errCode || 'ERR') + '</span>' : '<span' + (dur >= 15 ? ' class="is-warn"' : '') + '>' + esc(exact(dur)) + 's</span>') + '</span>' +
          '</button>' + (open ? logDetailHtml(item, info.title, ws) : '') + '</div>';
      }).join('');

      const pageItems = buildPageList(logs.page, logs.totalPages);
      const pageSizes = [10, 20, 50, 100];
      const pageButtons = '<div class="ag-ua-pg-list" role="navigation" aria-label="' + t('Pagination', '分页') + '">' +
        '<button type="button" class="ag-ua-pg-btn" data-ua-action="log-page" data-ua-value="' + Math.max(1, logs.page - 1) + '" aria-label="' + t('Previous page', '上一页') + '"' + (logs.page <= 1 ? ' disabled' : '') + '>‹</button>' +
        pageItems.map((p) => p === '…'
          ? '<span class="ag-ua-pg-dots" aria-hidden="true">···</span>'
          : '<button type="button" class="ag-ua-pg-btn" data-ua-action="log-page" data-ua-value="' + p + '"' + (p === logs.page ? ' aria-current="page"' : '') + '>' + p + '</button>'
        ).join('') +
        '<button type="button" class="ag-ua-pg-btn" data-ua-action="log-page" data-ua-value="' + Math.min(logs.totalPages, logs.page + 1) + '" aria-label="' + t('Next page', '下一页') + '"' + (logs.page >= logs.totalPages ? ' disabled' : '') + '>›</button></div>';
      const sizeSelect = '<label class="ag-ua-pg-size"><select data-ua-control="log-page-size" aria-label="' + t('Rows per page', '每页条数') + '">' +
        pageSizes.map((sz) => '<option value="' + sz + '"' + (sz === logs.pageSize ? ' selected' : '') + '>' + sz + t(' / page', ' 条/页') + '</option>').join('') +
        '</select><span class="ag-ua-chev" aria-hidden="true">⌄</span></label>';
      const jumpBox = logs.totalPages > 7
        ? '<label class="ag-ua-pg-jump"><span>' + t('Go to', '跳至') + '</span><input type="number" min="1" max="' + logs.totalPages + '" data-ua-control="log-jump" aria-label="' + t('Jump to page', '跳转页码') + '" placeholder="' + logs.page + '"><span>' + t('', '页') + '</span></label>'
        : '';

      return '<section><div class="ag-ua-log-hd"><div class="ag-ua-log-hd-l"><h4>' + t('Request logs', '详细记录') + '</h4>' +
        '<input type="search" class="ag-ua-log-search" data-ua-control="log-search" value="' + esc(state.logSearch) + '" placeholder="' + esc(placeholder) + '" aria-label="' + esc(placeholder) + '">' +
        '<div class="ag-ua-seg">' +
          '<button type="button" data-ua-action="log-filter" data-ua-value="all" aria-pressed="' + (state.logFilter === 'all') + '">' + t('All', '全部') + '</button>' +
          '<button type="button" data-ua-action="log-filter" data-ua-value="error" aria-pressed="' + (state.logFilter === 'error') + '">' + t('Errors ', '仅异常 ') + intFmt(logs.errorCount) + '</button>' +
          '<button type="button" data-ua-action="log-filter" data-ua-value="slow" aria-pressed="' + (state.logFilter === 'slow') + '">' + t('Slow', '慢请求') + (logs.slowCount ? ' ' + intFmt(logs.slowCount) : '') + '</button>' +
        '</div>' +
        (state.selectedDay ? '<button type="button" class="ag-ua-pill-btn ag-ua-pill-btn--acc" data-ua-action="day" data-ua-value="' + esc(state.selectedDay) + '">' + esc(prettyDay(state.selectedDay)) + t(' ×', ' ×') + '</button>' : '') +
        (state.logChatId ? '<button type="button" class="ag-ua-pill-btn ag-ua-pill-btn--acc" data-ua-action="filter-chat" data-ua-value="' + esc(state.logChatId) + '">' + t('Single chat ×', '单对话筛选 ×') + '</button>' : '') +
        '</div><span class="ag-ua-num" style="font-size:12px;color:var(--ag-ua-muted)">' +
        (logs.totalMatched ? t('Showing ', '显示 ') + startIdx + '–' + endIdx + t(' of ', ' 条，共 ') + intFmt(logs.totalMatched) + t(' requests', ' 条') : t('0 requests', '共 0 条')) +
        '</span></div>' +
        '<div class="ag-ua-log-hint">' + t('Click any row to inspect latency split, thinking/reply output and raw errors', '点击任意行可查看单次请求的延迟拆分、思考/回复输出与原始报错') + '</div>' +
        '<div class="ag-ua-card ag-ua-log-card"><div class="ag-ua-log-cols">' +
          '<span>' + t('Time ↓', '时间 ↓') + '</span><span>' + t('Model', '模型') + '</span><span>' + t('Project / Chat', '项目 / 对话') + '</span>' +
          '<span class="r">' + t('Input', '输入 TOKEN') + '</span><span class="r">' + t('Output', '输出 TOKEN') + '</span><span class="r">' + t('Cache', '缓存 TOKEN') + '</span>' +
          '<span class="r">' + t('Hit %', '命中率') + '</span><span class="r">' + t('Latency', '耗时 / 状态') + '</span>' +
        '</div>' +
        (rows || '<div class="ag-ua-empty">' + t('No matching requests.', '没有匹配的请求记录。') + '</div>') +
        '<div class="ag-ua-log-pager ag-ua-num"><span>' + t('Page ', '第 ') + logs.page + ' / ' + logs.totalPages + t('', ' 页') + '</span>' +
          '<div class="ag-ua-pager-ctrl">' + pageButtons + sizeSelect + jumpBox + '</div></div></div></section>';
    }

    function notice() {
      if (loading && !result) {
        return '<div class="ag-ua-notice ag-ua-skeleton" role="status">' +
          (state.host ? t('Reading usage from ', '正在读取远程用量 · ') + esc(state.host) + '…'
            : t('Building local usage index… First scan may take a few seconds on large histories.', '正在构建本地用量索引… 历史对话较多时首次扫描可能需要几秒钟。')) + '</div>';
      }
      if (!loading && !result?.ok) {
        return '<div class="ag-ua-notice" role="status">' +
          (state.host ? t('Could not read usage from ', '暂时无法读取远程用量 · ') + esc(state.host) +
            t('. Check the SSH connection and refresh.', '。请检查 SSH 连接后刷新。')
            : t('Local usage could not be read. Try refreshing.', '暂时无法读取本地用量，请刷新重试。')) + '</div>';
      }
      if (result && result.sqliteAvailable === false) {
        return '<div class="ag-ua-notice" role="status">' +
          t('Local analytics needs Node.js 22.13 or later. Live model quotas above remain available.',
            '本地分析需要 Node.js 22.13 或更高版本。上方实时模型配额仍可正常查看。') + '</div>';
      }
      const ss = result?.scanStats;
      if (ss && ss.totalDbs > 0 && ss.failedDbs >= ss.totalDbs) {
        return '<div class="ag-ua-notice" role="status">' +
          (state.host
            ? t('Remote conversation databases could not be parsed (' + ss.failedDbs + '/' + ss.totalDbs + '). Try refreshing.',
              '未能解析远程会话数据库（' + ss.failedDbs + '/' + ss.totalDbs + '），请稍后刷新重试。')
            : t('Local conversation databases could not be parsed (' + ss.failedDbs + '/' + ss.totalDbs + '). Antigravity may have updated its schema or locked the files — try refreshing.',
              '未能解析本地会话数据库（' + ss.failedDbs + '/' + ss.totalDbs + '），可能是 Antigravity 更新了数据结构或文件正被占用，请稍后刷新重试。')) + '</div>';
      }
      return '';
    }

    function partialScanBanner() {
      const ss = result?.scanStats;
      if (!ss || !ss.failedDbs || ss.failedDbs >= ss.totalDbs) return '';
      return '<div class="ag-ua-notice" role="status">' +
        t('Skipped ' + ss.failedDbs + ' of ' + ss.totalDbs + (state.host ? ' remote' : ' local') + ' databases (locked or unrecognized schema).',
          '已跳过 ' + ss.failedDbs + ' / ' + ss.totalDbs + ' 个无法读取或结构不兼容的' + (state.host ? '远程' : '本地') + '会话库。') + '</div>';
    }

    let tooltip = null, tooltipTarget = null;
    let tipBounds = null, tipSize = null, tipTextCache = '';
    let tipRaf = 0, pendingTipPos = null;

    function cancelTipRaf() {
      if (tipRaf) {
        cancelAnimationFrame(tipRaf);
        tipRaf = 0;
      }
      pendingTipPos = null;
    }

    function applyTipPosition(clientX, clientY, anchorEl) {
      if (!tooltip) return;
      if (!tipBounds) tipBounds = root.getBoundingClientRect();
      if (!tipSize) {
        const box = tooltip.getBoundingClientRect();
        tipSize = { w: box.width || 160, h: box.height || 36 };
      }
      let x, y;
      if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
        x = clientX - tipBounds.left;
        y = clientY - tipBounds.top;
      } else if (anchorEl) {
        const a = anchorEl.getBoundingClientRect();
        x = (a.left + a.right) / 2 - tipBounds.left;
        y = (a.top + a.bottom) / 2 - tipBounds.top;
      } else {
        return;
      }
      const cw = root.clientWidth || tipBounds.width || 800;
      const ch = root.clientHeight || tipBounds.height || 600;
      const rawLeft = x + 12 + tipSize.w <= cw - 8 ? x + 12 : x - tipSize.w - 12;
      const rawTop = y + 12 + tipSize.h <= ch - 8 ? y + 12 : y - tipSize.h - 12;
      const left = Math.round((root.scrollLeft || 0) + Math.max(8, Math.min(rawLeft, Math.max(8, cw - tipSize.w - 8))));
      const top = Math.round((root.scrollTop || 0) + Math.max(8, Math.min(rawTop, Math.max(8, ch - tipSize.h - 8))));
      tooltip.style.transform = 'translate3d(' + left + 'px,' + top + 'px,0)';
    }

    function hideTooltip() {
      cancelTipRaf();
      tooltipTarget?.removeAttribute('aria-describedby');
      tooltip?.remove();
      tooltip = tooltipTarget = tipBounds = tipSize = null;
      tipTextCache = '';
    }

    function showTooltip(event) {
      const el = event.target.closest?.('[data-ua-tip]');
      if (!el) return;
      const text = el.getAttribute('data-ua-tip');
      if (!text) return;
      if (el === tooltipTarget && tooltip) {
        applyTipPosition(event.clientX, event.clientY, el);
        return;
      }
      cancelTipRaf();
      tooltipTarget?.removeAttribute('aria-describedby');
      tooltipTarget = el;
      if (!tooltip) {
        tooltip = document.createElement('div');
        tooltip.id = 'ag-ua-tooltip';
        tooltip.setAttribute('role', 'tooltip');
        root.appendChild(tooltip);
        tipBounds = root.getBoundingClientRect();
      }
      if (text !== tipTextCache) {
        tooltip.textContent = text;
        tipTextCache = text;
        tipSize = null;
      }
      el.setAttribute('aria-describedby', tooltip.id);
      applyTipPosition(event.clientX, event.clientY, el);
    }

    function moveTooltip(event) {
      if (!tooltip || !tooltipTarget) return;
      pendingTipPos = [event.clientX, event.clientY];
      if (tipRaf) return;
      tipRaf = requestAnimationFrame(() => {
        tipRaf = 0;
        if (!pendingTipPos || !tooltip) return;
        const [cx, cy] = pendingTipPos;
        pendingTipPos = null;
        applyTipPosition(cx, cy, tooltipTarget);
      });
    }

    function leaveTooltip(event) {
      if (!tooltipTarget || !tooltipTarget.contains(event.target)) return;
      const next = event.relatedTarget;
      if (next && (tooltipTarget.contains(next) || next.closest?.('[data-ua-tip]'))) return;
      hideTooltip();
    }

    function render() {
      if (destroyed) return;
      hideTooltip();
      const store = currentStore();
      const searchActive = document.activeElement?.getAttribute?.('data-ua-control') === 'log-search';
      const selStart = searchActive ? document.activeElement.selectionStart : null;
      const bodyNotice = notice();
      const quota = state.host ? '' : quotaStrip();
      const mainBody = bodyNotice
        ? quota + bodyNotice
        : partialScanBanner() +
          kpiRow(result.kpis) +
          quota +
          '<div class="ag-ua-grid-2">' + trendCard() + heatmapCard() + '</div>' +
          '<div class="ag-ua-grid-2">' +
            donutCard('model', t('Models', '模型分布'), 'cpu', store) +
            donutCard('project', t('Projects', '项目分布'), 'folder', store) +
          '</div>' +
          '<div class="ag-ua-grid-2">' +
            donutCard('effort', t('Reasoning effort', '推理强度分布'), 'sliders', store) +
            donutCard('tokenType', t('Token breakdown', 'Token 构成'), 'layers', store) +
          '</div>' +
          logsSection(store);
      root.innerHTML = '<div class="ag-ua-layout">' + filterBar(store) + mainBody + '</div>';
      if (searchActive) {
        const input = root.querySelector('input[data-ua-control="log-search"]');
        if (input && typeof input.focus === 'function') {
          input.focus();
          if (typeof selStart === 'number' && typeof input.setSelectionRange === 'function') {
            input.setSelectionRange(selStart, selStart);
          }
        }
      }
    }

    function matchingReduxChatIds(term) {
      const q = String(term || '').trim().toLocaleLowerCase();
      if (!q) return [];
      const store = currentStore();
      const summaries = store?.trajectorySummaries?.summaries;
      if (!summaries || typeof summaries !== 'object') return [];
      const out = [];
      for (const cid of Object.keys(summaries)) {
        const info = usageAnalyticsChatInfo({ id: cid }, store, '', isZhUi());
        if ((info.title + ' ' + info.workspace).toLocaleLowerCase().includes(q)) {
          out.push(cid);
          if (out.length >= 200) break;
        }
      }
      return out;
    }

    async function refresh(reuseRemote = false) {
      if (destroyed) return;
      const current = ++ticket;
      loading = true;
      if (!result) render();
      try {
        const payload = {
          host: state.host,
          reuseRemoteSnapshot: Boolean(reuseRemote && state.host),
          range: state.range,
          filters: { ...state.filters },
          selectedDay: state.selectedDay,
          logFilter: state.logFilter,
          logSearch: state.logSearch,
          logChatIds: !state.host && state.logSearch ? matchingReduxChatIds(state.logSearch) : [],
          logChatId: state.logChatId,
          logPage: state.logPage,
          logPageSize: state.logPageSize
        };
        const next = await request(payload);
        if (current === ticket) result = next;
      } catch {
        if (current === ticket) result = null;
      } finally {
        if (current === ticket && !destroyed) { loading = false; render(); }
      }
    }

    function show() {
      if (destroyed) return;
      window.__ag_load_overview_quota?.();
      return refresh();
    }

    function onClick(event) {
      const el = event.target.closest?.('[data-ua-action]');
      if (!el || el.disabled) return;
      const action = el.getAttribute('data-ua-action');
      const value = el.getAttribute('data-ua-value') || '';
      if (action === 'open') { openChat(value); return; }
      if (action === 'trend-metric') { state.trendMetric = value; render(); return; }
      if (action === 'hm-mode') { state.hmMode = value; render(); return; }
      if (action === 'donut-mode') {
        const [groupKey, mode] = value.split(':');
        if (groupKey && mode) { state.donuts[groupKey] = mode; render(); }
        return;
      }
      if (action === 'expand-log') {
        expandedLog = expandedLog === value ? '' : value;
        render();
        return;
      }
      if (action === 'refresh') {
        if (typeof CustomEvent === 'function') document.dispatchEvent(new CustomEvent('ag-quota-refresh'));
        refresh();
        return;
      }
      if (action === 'clear-filters') {
        state.filters = { model: '', project: '', effort: '', source: '' };
        state.selectedDay = '';
        state.logChatId = '';
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'toggle-filter') {
        const sep = value.indexOf(':');
        if (sep > 0) {
          const fk = value.slice(0, sep), fv = value.slice(sep + 1);
          if (Object.hasOwn(state.filters, fk)) {
            state.filters[fk] = state.filters[fk] === fv ? '' : fv;
            state.logPage = 1;
            expandedLog = '';
            refresh(true);
          }
        }
        return;
      }
      if (action === 'range') {
        state.range = value;
        state.selectedDay = '';
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'day') {
        state.selectedDay = state.selectedDay === value ? '' : value;
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'log-filter') {
        state.logFilter = value;
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'filter-chat') {
        state.logChatId = state.logChatId === value ? '' : value;
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
        return;
      }
      if (action === 'log-page') {
        const nextPage = Math.max(1, Number(value) || 1);
        if (nextPage !== state.logPage) {
          state.logPage = nextPage;
          expandedLog = '';
          refresh(true);
        }
      }
    }

    function jumpToLogPage(raw) {
      const total = Math.max(1, num(result?.logs?.totalPages) || 1);
      const n = Math.floor(Number(raw));
      if (!Number.isFinite(n) || n < 1) return;
      const clamped = Math.min(total, Math.max(1, n));
      if (clamped !== state.logPage) {
        state.logPage = clamped;
        expandedLog = '';
        refresh(true);
      }
    }

    function onChange(event) {
      const control = event.target.getAttribute?.('data-ua-control');
      if (!control) return;
      if (control === 'host') {
        state.host = event.target.value;
        state.filters = { model: '', project: '', effort: '', source: '' };
        state.selectedDay = '';
        state.logSearch = '';
        state.logChatId = '';
        state.logPage = 1;
        expandedLog = '';
        result = null;
        clearTimeout(searchTimer);
        refresh();
        return;
      }
      if (control === 'log-page-size') {
        const nextSize = Math.min(100, Math.max(10, Number(event.target.value) || 20));
        if (nextSize !== state.logPageSize) {
          state.logPageSize = nextSize;
          state.logPage = 1;
          expandedLog = '';
          refresh(true);
        }
        return;
      }
      if (control === 'log-jump') {
        jumpToLogPage(event.target.value);
        return;
      }
      if (!control.startsWith('filter-')) return;
      const key = control.slice(7);
      if (Object.hasOwn(state.filters, key)) {
        state.filters[key] = event.target.value || '';
        state.logPage = 1;
        expandedLog = '';
        refresh(true);
      }
    }

    function onInput(event) {
      if (event.target.getAttribute?.('data-ua-control') !== 'log-search') return;
      state.logSearch = event.target.value || '';
      state.logPage = 1;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { searchTimer = null; refresh(true); }, 160);
    }

    function onKey(event) {
      if (event.key === 'Escape' && tooltip) { hideTooltip(); event.stopPropagation(); return; }
      if (event.key === 'Enter' && event.target.getAttribute?.('data-ua-control') === 'log-jump') {
        event.preventDefault();
        jumpToLogPage(event.target.value);
        return;
      }
      if ((event.key === 'Enter' || event.key === ' ') && event.target.getAttribute?.('data-ua-action') === 'day' && event.target.tagName.toLowerCase() === 'g') {
        event.preventDefault();
        onClick(event);
      }
    }

    function onQuota() { if (!destroyed) render(); }

    const handlers = {
      click: onClick,
      change: onChange,
      input: onInput,
      keydown: onKey,
      pointerover: showTooltip,
      pointermove: moveTooltip,
      focusin: showTooltip,
      pointerout: leaveTooltip,
      focusout: leaveTooltip,
      scroll: hideTooltip
    };
    for (const [name, fn] of Object.entries(handlers)) root.addEventListener(name, fn);
    document.addEventListener('ag-quota-updated', onQuota);
    return {
      show,
      refresh,
      destroy() {
        destroyed = true;
        ticket++;
        cachedStore = null;
        clearTimeout(searchTimer);
        searchTimer = null;
        hideTooltip();
        document.removeEventListener('ag-quota-updated', onQuota);
        for (const [name, fn] of Object.entries(handlers)) root.removeEventListener(name, fn);
        root.innerHTML = '';
      }
    };
  }

  function mountUsageAnalytics() {
    if (!ENABLED || IS_SWARM_PLUGIN_FRAME || !MODULES.usageAnalytics || !document.body) return;
    const pending = new Map();
    let sequence = 0;
    let modal, sidebar, nav, root, pane, cachedRouter = null;
    let openRequested = false, watchUntil = 0;
    let disposed = false;

    function reply(reqId, payload) {
      const entry = pending.get(reqId);
      if (!entry) return;
      pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.resolve(payload);
    }

    function request(options) {
      if (disposed || typeof window.__agRequestUsageAnalytics !== 'function') {
        return Promise.resolve({ ok: false, error: 'unavailable' });
      }
      const reqId = 'usage-' + Date.now() + '-' + (++sequence);
      return new Promise((resolve) => {
        const timer = setTimeout(() => reply(reqId, { ok: false, error: 'timeout' }), options.host ? 120000 : 30000);
        pending.set(reqId, { resolve, timer });
        try {
          window.__agRequestUsageAnalytics(JSON.stringify({ ...options, reqId }));
        } catch {
          reply(reqId, { ok: false, error: 'unavailable' });
        }
      });
    }

    function closeSettings() {
      const close = modal?.querySelector('button[data-testid*="close" i], button[aria-label^="Close" i], button[aria-label^="关闭"]');
      if (close) close.click();
      else if (modal) modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    }

    async function openChat(id) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return false;
      const link = document.querySelector('a[href="/c/' + id + '"]');
      let router = typeof cachedRouter?.navigate === 'function' ? cachedRouter : null;
      if (!router) {
        const found = findUsageAnalyticsContext().router;
        if (typeof found?.navigate === 'function') {
          cachedRouter = found;
          router = found;
        }
      }
      if (!router && !link) return false;
      closeSettings();
      if (router) {
        try {
          await router.navigate({ to: '/c/$cascadeId', params: { cascadeId: id } });
          return true;
        } catch {
          cachedRouter = null;
        }
      }
      if (link) link.click();
      return Boolean(link);
    }

    function deactivate(event) {
      const button = event.target.closest?.('button');
      if (button && button !== nav) {
        modal.removeAttribute('data-ag-analytics-open');
        nav.setAttribute('aria-current', 'false');
      }
    }

    function activate() {
      modal.setAttribute('data-ag-analytics-open', '1');
      nav.setAttribute('aria-current', 'page');
      openRequested = false;
      pane.show();
    }

    function detach() {
      sidebar?.removeEventListener('click', deactivate, true);
      nav?.removeEventListener('click', activate);
      modal?.removeAttribute('data-ag-analytics-open');
      root?.parentElement?.removeAttribute('data-ag-analytics-right-pane');
      pane?.destroy();
      for (const id of pending.keys()) reply(id, { ok: false, error: 'closed' });
      root?.remove();
      nav?.remove();
      sidebar = modal = root = nav = pane = cachedRouter = null;
    }

    function sync() {
      if (disposed) return;
      const next = document.querySelector('[data-testid="settings-sidebar"]');
      if (next && next === sidebar && root?.isConnected && nav?.isConnected) {
        const wrap = document.getElementById('ag-settings-nav-wrap');
        if (wrap && wrap.parentElement === nav.parentElement && wrap.nextElementSibling !== nav) {
          wrap.parentElement.insertBefore(nav, wrap.nextElementSibling || null);
        }
        return;
      }
      if (sidebar) detach();
      if (!next) return;
      const dialog = next.closest('.settings-modal-container') || next.closest('[role="dialog"]');
      const split = next.closest('.relative.flex.w-full.h-full') || dialog?.querySelector('.relative.flex.w-full.h-full');
      const right = split?.children[1];
      const wrap = document.getElementById('ag-settings-nav-wrap');
      const group = wrap?.parentElement || Array.from(next.firstElementChild?.children || []).find(el => el.querySelector('[data-testid^="settings-nav-item-"]'));
      if (!dialog || !group || !right) return;
      sidebar = next;
      modal = dialog;
      nav = document.createElement('button');
      nav.type = 'button';
      nav.id = 'ag-analytics-nav-btn';
      nav.setAttribute('data-testid', 'settings-nav-item-UsageAnalytics');
      nav.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 13h12M4 10V7m4 3V3m4 7V5"/></svg><span>' +
        (MODULES.i18n ? '用量与分析' : 'Usage &amp; Analytics') + '</span>';
      group.insertBefore(nav, wrap?.nextSibling || null);
      root = document.createElement('div');
      root.id = 'ag-analytics-pane';
      right.setAttribute('data-ag-analytics-right-pane', '1');
      right.appendChild(root);
      const rawSshHosts = MODULES.sshRemote && Array.isArray(boot.userConfig?.sshHosts) ? boot.userConfig.sshHosts : [];
      const sshHosts = Array.from(
        new Set(
          rawSshHosts
            .map(host => String(host || '').trim())
            .filter(host => host && !host.startsWith('-') && /^[a-zA-Z0-9_@][a-zA-Z0-9._:@-]{0,127}$/.test(host))
        )
      );
      pane = createUsageAnalyticsPane({ root, request, isZhUi: () => Boolean(MODULES.i18n), openChat, sshHosts });
      sidebar.addEventListener('click', deactivate, true);
      nav.addEventListener('click', activate);
      if (openRequested) nav.click();
    }

    function open() {
      watchUntil = Date.now() + 2000;
      openRequested = true;
      sync();
      if (!openRequested) return;
      if (nav) nav.click();
      else {
        const trigger = document.querySelector('[data-testid="settings-button"]');
        if (trigger) trigger.click();
        else openRequested = false;
      }
    }

    window.__ag_on_usage_analytics = reply;
    window.__ag_open_usage_analytics = open;
    let syncTimer = null, delayedSyncTimer = null;
    function scheduleSync(delay) {
      if (syncTimer === null) syncTimer = setTimeout(() => { syncTimer = null; sync(); }, delay);
    }
    function onDocClick(event) {
      if (disposed || !event.target?.closest?.('[data-testid="settings-button"]')) return;
      watchUntil = Date.now() + 2000;
      clearTimeout(syncTimer);
      syncTimer = null;
      scheduleSync(40);
      clearTimeout(delayedSyncTimer);
      delayedSyncTimer = setTimeout(() => { delayedSyncTimer = null; sync(); }, 160);
    }
    function onMutation(records) {
      if (disposed) return;
      if (sidebar) {
        if (!sidebar.isConnected || !root?.isConnected || !nav?.isConnected) sync();
        return;
      }
      if (openRequested) {
        sync();
        return;
      }
      if (syncTimer !== null) return;
      if (Date.now() < watchUntil || window.location?.search?.includes('settingsOpen=true') ||
          records.some(record => record.target === document.body && record.addedNodes?.length > 0)) {
        scheduleSync(40);
      }
    }
    document.addEventListener('click', onDocClick, true);
    const observer = new MutationObserver(onMutation);
    observer.observe(document.body, { childList: true, subtree: true });
    sync();
    window.__ag_cleanup_fns.push(() => {
      disposed = true;
      document.removeEventListener('click', onDocClick, true);
      clearTimeout(syncTimer);
      clearTimeout(delayedSyncTimer);
      observer.disconnect();
      detach();
      delete window.__ag_open_usage_analytics;
      delete window.__ag_on_usage_analytics;
    });
  }
