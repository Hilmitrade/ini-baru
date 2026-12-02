/* AI Trader Office - frontend logic */
(() => {
  const $ = (id) => document.getElementById(id);
  let prevState = {};
  let lastJournalIds = new Set();
  let polling = false;

  const AGENTS = [
    { key: 'ablay', name: 'Ablay', role: 'Analyzer', theme: 'ablay', screenLines: () => [
      'SCAN M5 ...',
      `pairs:${window.__pairsDone ?? 0}`,
      'EMA/RSI/ATR ok',
      'precision mode' ] },
    { key: 'wahid', name: 'Wahid', role: 'Executor', theme: 'wahid', screenLines: () => [
      'EXEC MOD',
      '1-entry rule ON',
      window.__armed ? 'LIVE: ARMED' : 'LIVE: OFF',
      'await signal' ] },
    { key: 'jesly', name: 'Jesly', role: 'Risk Manager', theme: 'jesly', screenLines: () => [
      'SOP RISK',
      `lev<=${window.__maxLev ?? 6}x`,
      `SL ${window.__slPct ?? 15}%`,
      'compliance ok' ] },
    { key: 'rido', name: 'Rido', role: 'Jurnalis', theme: 'rido', screenLines: () => [
      'JURNAL',
      `wr:${window.__wr ?? '--'}%`,
      `pnl:$${window.__pnl ?? '--'}`,
      'reporting...' ] },
  ];

  function buildDesks() {
    const wrap = document.querySelector('.desks');
    wrap.innerHTML = AGENTS.map((a) => `
      <div class="station st-idle" id="st-${a.key}">
        <div class="status-ring">💤</div>
        <div class="flash"></div>
        <div class="agent agent-theme-${a.theme}">
          <div class="hair"></div>
          <div class="head">
            <div class="face"><div class="eye l"></div><div class="eye r"></div><div class="mouth"></div></div>
          </div>
          <div class="torso"></div>
          <div class="arm l"></div><div class="arm r"></div>
          <div class="leg l"></div><div class="leg r"></div>
        </div>
        <div class="desk">
          <div class="monitor"><div class="screen" id="scr-${a.key}"></div><div class="stand"></div><div class="base"></div></div>
          <div class="mug"></div>
          <div class="keyboard"></div>
          <div class="top"></div>
          <div class="leg-l"></div><div class="leg-r"></div>
        </div>
        <div class="nametag">${a.name}<small>${a.role}</small></div>
        <div class="taskbubble" id="tb-${a.key}">Standby</div>
      </div>`).join('');
  }

  const STATUS_ICON = { idle: '💤', working: '⌨️', thinking: '🤔', monitoring: '📡', reporting: '📞', executing: '⚡', deciding: '🎯' };

  function updateAgents(agents, armed) {
    for (const a of AGENTS) {
      const st = document.getElementById(`st-${a.key}`);
      const info = agents[a.key] || { status: 'idle', activity: '—' };
      const s = info.status || 'idle';
      if (st.dataset.status !== s) {
        st.className = `station st-${s}`;
        st.dataset.status = s;
        const ring = st.querySelector('.status-ring');
        ring.textContent = STATUS_ICON[s] || '💤';
        st.classList.remove('flash-now');
        void st.offsetWidth;
        st.classList.add('flash-now');
        const pill = $(`pill-${a.key}`);
        if (pill) pill.textContent = s;
        if (pill) pill.className = `pill ${s}`;
      }
      const tb = $(`tb-${a.key}`);
      if (tb.textContent !== info.activity) tb.textContent = info.activity;
      const act = $(`act-${a.key}`);
      if (act) act.textContent = info.activity;
      const scr = $(`scr-${a.key}`);
      if (scr) {
        const lines = a.screenLines();
        if (scr.dataset.sig !== lines.join('|')) {
          scr.dataset.sig = lines.join('|');
          scr.innerHTML = lines.map((l) => `<div>${l}</div>`).join('');
        }
      }
    }
  }

  function fmt(n, d = 2) {
    if (n == null || isNaN(n)) return '—';
    return Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }

  function shortTime(ts) {
    return new Date(ts).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function updateTopbar(s) {
    const bal = $('stat-balance');
    if (s.account && !s.account.error) {
      bal.textContent = '$' + fmt(s.account.balance);
      const pnlEl = $('stat-pnl');
      const p = s.milestone.profitSoFar;
      pnlEl.textContent = (p >= 0 ? '+' : '') + '$' + fmt(p);
      pnlEl.className = 'stat-value ' + (p >= 0 ? 'pos' : 'neg');
    } else {
      bal.textContent = '—';
      $('stat-pnl').textContent = '—';
    }
    $('stat-winrate').textContent = s.stats.closed ? `${s.stats.winrate}% (${s.stats.wins}W/${s.stats.losses}L)` : '—';
    const posEl = $('stat-position');
    if (s.position) {
      posEl.textContent = `${s.position.side} ${s.position.symbol}`;
      posEl.className = 'stat-value ' + (s.position.side === 'LONG' ? 'pos' : 'neg');
    } else { posEl.textContent = '0'; posEl.className = 'stat-value'; }

    window.__armed = s.armed;
    window.__maxLev = s.risk.maxLeverage;
    window.__slPct = s.risk.slPct;
    window.__wr = s.stats.winrate;
    window.__pnl = s.stats.pnl.toFixed(0);
    window.__pairsDone = (s.analyses || []).length;

    const armBtn = $('btn-arm');
    armBtn.textContent = s.armed ? '🔴 LIVE AKTIF' : '⚪ AUTO OFF';
    armBtn.classList.toggle('armed', s.armed);

    if (s.milestone.posterTarget !== undefined) $('poster-target').textContent = '$' + s.milestone.activeTarget.toLocaleString('en-US');
    else $('poster-target').textContent = '$' + (s.milestone.activeTarget || 1000).toLocaleString('en-US');
  }

  function updateAnalysis(list) {
    const tb = $('tbl-analysis');
    if (!list || !list.length) return;
    tb.innerHTML = list.slice(0, 40).map((a) => {
      const cls = a.side === 'LONG' ? 'side-long' : a.side === 'SHORT' ? 'side-short' : '';
      return `<tr>
        <td><b>${a.symbol.replace('USDT', '')}</b></td>
        <td>${fmt(a.price, a.price > 100 ? 1 : 4)}</td>
        <td class="${cls}">${a.side}</td>
        <td>${a.confidence}%</td>
        <td>${a.rsi}</td>
        <td>${a.volumeRatio}x</td>
        <td>${a.atrPct}</td>
      </tr>`;
    }).join('');
  }

  function updateDecisions(decisions) {
    const feed = $('feed-decisions');
    if (!decisions || !decisions.length) return;
    feed.innerHTML = decisions.slice(0, 25).map((d) => {
      const cls = { ENTRY: 'act-entry', 'NO-ENTRY': 'act-no-entry', HOLD: 'act-hold', 'ORDER-FAILED': 'act-order-failed' }[d.action] || '';
      return `<div class="feed-item ${cls}">
        <span class="t">${shortTime(d.at)}</span> — <b>${d.action}</b>${d.symbol ? ' ' + d.symbol : ''}
        ${d.side ? `(${d.side})` : ''}${d.confidence ? ` @ ${d.confidence}%` : ''}
        <br>${d.reason || ''}</div>`;
    }).join('');
  }

  function updatePosition(pos) {
    const box = $('open-position');
    if (!pos) {
      box.className = 'open-position none';
      box.innerHTML = 'Tidak ada entry aktif — aturan 1-entry terpenuhi.';
      return;
    }
    box.className = 'open-position';
    const shield = `SL ${pos.slConfirmed ? '✓ terpasang' : '⚠ dipasang ulang'} · TP ${pos.tpConfirmed ? '✓ terpasang' : '⚠ dipasang ulang'}`;
    box.innerHTML = `<b>${pos.side} ${pos.symbol}</b> · ${pos.leverage}x · entry ${fmt(pos.entryPrice, pos.entryPrice > 100 ? 1 : 4)}
      <br>SL <span class="pnl-neg">${fmt(pos.sl, pos.sl > 100 ? 1 : 4)}</span> · TP <span class="pnl-pos">${fmt(pos.tp, pos.tp > 100 ? 1 : 4)}</span>
      · conf ${pos.confidence}% · <b>${pos.id}</b>
      <br><small>🛡 ${shield} (order kondisional di Binance)</small>`;
  }

  function updateRisk(risk, stats, position) {
    const el = $('risk-rules');
    const modeTag = risk.mode === 'scalping'
      ? `<div class="risk-row"><span>Gaya</span><b>⚡ Scalping M5</b></div>
         <div class="risk-row"><span>Stop Loss</span><b>${risk.slAtrMult}× ATR (dinamis, maks 1.2%)</b></div>
         <div class="risk-row"><span>Risiko / trade</span><b>≤ ${risk.maxLossPct}% ekuitas</b></div>
         <div class="risk-row"><span>Take Profit</span><b>SL × ${risk.rr} (RR)</b></div>
         <div class="risk-row"><span>Time stop</span><b>${risk.timeStopMin} menit</b></div>`
      : `<div class="risk-row"><span>Gaya</span><b>🐢 SOP margin ${risk.marginPct}%</b></div>
         <div class="risk-row"><span>Stop Loss</span><b>-${risk.slPct}% (notional)</b></div>
         <div class="risk-row"><span>Take Profit</span><b>+${(risk.slPct * risk.rr).toFixed(1)}% (RR ${risk.rr})</b></div>`;
    el.innerHTML = `
      ${modeTag}
      <div class="risk-row"><span>Leverage</span><b>≤ ${risk.maxLeverage}x (dikalikan Jesly)</b></div>
      <div class="risk-row"><span>Aturan 1 entry</span><b>${position ? '🔒 terkunci (' + position.symbol + ')' : '✅ bebas'}</b></div>
      <div class="risk-row"><span>Trade selesai</span><b>${stats.closed} · WR ${stats.winrate}%</b></div>`;
    $('risk-warning').textContent = risk.mode !== 'scalping' && risk.slPct >= 15 && risk.marginPct >= 100
      ? '⚠ SOP ini (margin 100%, SL 15%) berisiko tinggi dan lambat untuk scalping: satu loss dapat menghapus porsi besar saldo. Pertimbangkan mode Scalping M5.'
      : '';
  }

  function updateJournal(entries, milestone, stats) {
    const tb = $('tbl-journal');
    tb.innerHTML = entries.length
      ? entries.slice(0, 40).map((e) => {
          const isOpen = e.status === 'open';
          const pnlCls = e.pnl >= 0 ? 'pnl-pos' : 'pnl-neg';
          const newCls = !lastJournalIds.has(e.id) ? 'new-row' : '';
          return `<tr class="${newCls}">
            <td>${e.id}</td>
            <td><b>${e.symbol.replace('USDT', '')}</b></td>
            <td class="${e.side === 'LONG' ? 'side-long' : 'side-short'}">${e.side}</td>
            <td>${e.leverage}x</td>
            <td>${fmt(e.entryPrice, e.entryPrice > 100 ? 1 : 4)}</td>
            <td>${fmt(e.sl, e.sl > 100 ? 1 : 4)}/${fmt(e.tp, e.tp > 100 ? 1 : 4)}</td>
            <td class="${isOpen ? '' : pnlCls}">${isOpen ? '—' : (e.pnl >= 0 ? '+' : '') + '$' + fmt(e.pnl)}</td>
            <td>${isOpen ? '<b>BERJALAN</b>' : `<span class="result-${e.result}">${e.result}</span>`}</td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="8" class="empty">Belum ada transaksi.</td></tr>';
    lastJournalIds = new Set(entries.map((e) => e.id));

    $('ms-target').textContent = '$' + (milestone.activeTarget || 1000).toLocaleString('en-US');
    $('ms-progress').textContent = (milestone.progressPct || 0) + '%';
    $('ms-fill').style.width = Math.min(100, milestone.progressPct || 0) + '%';
    const p = milestone.profitSoFar;
    $('ms-profit').textContent = p == null ? 'Profit: (atur API key)' : `Profit: ${p >= 0 ? '+' : ''}$${fmt(p)}`;
    $('ms-deadline').textContent = milestone.deadline
      ? `Deadline: ${new Date(milestone.deadline).toLocaleDateString('id-ID')}`
      : `Mulai: ${milestone.days} hari setelah kunci diatur`;
    $('ms-achieved').innerHTML = (milestone.achieved || [])
      .map((m) => `🏆 Milestone $${m.target.toLocaleString('en-US')} tercapai ${new Date(m.reachedAt).toLocaleDateString('id-ID')}`)
      .join('<br>');
  }

  function updateCaption(s) {
    const pos = s.position;
    const armed = s.armed;
    let c;
    if (pos) {
      c = `🎬 Entry berjalan: ${pos.side} ${pos.symbol} (${pos.leverage}x). Wahid memantau sampai TP/SL — aturan 1-entry aktif.`;
    } else if (armed) {
      c = `⚡ AUTO-TRADING AKTIF. Wahid akan mengeksekusi sinyal terbaik dari Ablay saat probabilitas ≥ ${s.risk.minConfidence}%.`;
    } else {
      c = `🛡 Mode pantau. Semua agent bekerja, eksekusi live mati. Nyalakan lewat tombol AUTO OFF di kanan atas bila siap.`;
    }
    $('office-caption').textContent = c;
  }

  function updateAccountError(s) {
    const badge = $('conn-badge');
    if (s.account && s.account.error) {
      badge.className = 'conn down';
      badge.innerHTML = '<span class="dot"></span> API: ' + escapeHtml(String(s.account.error).slice(0, 60));
    } else {
      badge.className = 'conn live';
      badge.innerHTML = '<span class="dot"></span> Binance live';
    }
  }

  function escapeHtml(str) {
    return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  let toastTimer;
  function toast(msg, isErr) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const res = await fetch('/api/state');
      const s = await res.json();
      updateAgents(s.agents, s.armed);
      updateTopbar(s);
      updateAnalysis(s.analyses);
      updateDecisions(s.decisions);
      updatePosition(s.position);
      updateRisk(s.risk, s.stats, s.position);
      updateJournal(s.journal, s.milestone, s.stats);
      updateCaption(s);
      updateAccountError(s);
      if (!window.__stateInit) {
        window.__stateInit = true;
        $('in-mode').value = s.risk.mode || 'scalping';
        $('in-maxloss').value = s.risk.maxLossPct;
        $('in-slatr').value = s.risk.slAtrMult;
        $('in-timestop').value = s.risk.timeStopMin;
        $('in-margin').value = s.risk.marginPct;
        $('in-sl').value = s.risk.slPct;
        $('in-rr').value = s.risk.rr;
        $('in-lev').value = s.risk.maxLeverage;
        $('in-conf').value = s.risk.minConfidence;
        $('in-symbols').value = s.scan.symbolsCount;
        $('arm-sop').textContent = s.risk.mode === 'scalping'
          ? `scalping M5, risiko ≤ ${s.risk.maxLossPct}%/trade, SL ${s.risk.slAtrMult}×ATR, RR ${s.risk.rr}, time stop ${s.risk.timeStopMin}m, lev ≤ ${s.risk.maxLeverage}x`
          : `margin ${s.risk.marginPct}%, SL ${s.risk.slPct}%, TP ${(s.risk.slPct * s.risk.rr).toFixed(1)}%, lev ≤ ${s.risk.maxLeverage}x`;
        if (s.hasKeys) $('keys-status').textContent = 'Kunci tersimpan: ' + (s.apiKeyMasked || '');
        if (s.ip) $('ip-value').textContent = s.ip;
      }
    } catch (e) {
      $('conn-badge').className = 'conn down';
      $('conn-badge').innerHTML = '<span class="dot"></span> Terputus';
    } finally {
      polling = false;
    }
  }

  // ---------- settings modal ----------
  $('btn-settings').addEventListener('click', () => {
    $('modal-settings').classList.remove('hidden');
    fetch('/api/ip').then((r) => r.json()).then((d) => { if (d.ip) $('ip-value').textContent = d.ip; });
  });
  $('btn-close-settings').addEventListener('click', () => $('modal-settings').classList.add('hidden'));

  $('btn-save-keys').addEventListener('click', async () => {
    const body = {};
    const k = $('in-apikey').value.trim();
    const sec = $('in-apisecret').value.trim();
    if (k) body.apiKey = k;
    if (sec) body.apiSecret = sec;
    const st = $('keys-status');
    try {
      const r = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json();
      if (d.ok) {
        st.className = 'status-text ok';
        st.textContent = 'Tersimpan: ' + (d.apiKeyMasked || 'kosong');
        $('in-apikey').value = '';
        $('in-apisecret').value = '';
        toast('Kunci API tersimpan. IP aplikasi: ' + ($('ip-value').textContent || 'lihat bagian 2'));
        const t = await fetch('/api/account/test', { method: 'POST' });
        const td = await t.json();
        st.textContent = td.ok ? `✅ Terhubung. Saldo: $${fmt(td.balance)}` : '❌ ' + td.error;
        st.className = 'status-text ' + (td.ok ? 'ok' : 'err');
        window.__stateInit = false;
      } else { st.className = 'status-text err'; st.textContent = d.error || 'gagal'; }
    } catch (e) { st.className = 'status-text err'; st.textContent = e.message; }
  });

  $('btn-save-risk').addEventListener('click', async () => {
    try {
      await fetch('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          risk: {
            mode: $('in-mode').value,
            maxLossPct: Number($('in-maxloss').value) || 2,
            slAtrMult: Number($('in-slatr').value) || 0.5,
            timeStopMin: Number($('in-timestop').value) || 45,
            marginPct: Number($('in-margin').value) || 100,
            slPct: Number($('in-sl').value) || 15,
            rr: Number($('in-rr').value) || 1.5,
            maxLeverage: Number($('in-lev').value) || 20,
            minConfidence: Number($('in-conf').value) || 65,
          },
          scan: { symbolsCount: Number($('in-symbols').value) || 50 },
        }),
      });
      toast('SOP risiko tersimpan.');
      window.__stateInit = false;
    } catch (e) { toast(e.message, true); }
  });

  $('btn-reset-journal').addEventListener('click', async () => {
    if (!confirm('Reset seluruh jurnal transaksi?')) return;
    await fetch('/api/journal/reset', { method: 'POST' });
    toast('Jurnal direset.');
  });

  $('btn-copy-ip').addEventListener('click', () => {
    const ip = $('ip-value').textContent;
    if (ip && ip !== 'memuat…') {
      navigator.clipboard.writeText(ip).then(() => toast('IP disalin: ' + ip)).catch(() => {});
    }
  });

  // ---------- arm gate ----------
  $('btn-arm').addEventListener('click', () => {
    if (window.__armed) {
      fetch('/api/arm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ armed: false }) })
        .then(() => { toast('Auto-trading DIMATIKAN.'); poll(); });
    } else {
      $('modal-arm').classList.remove('hidden');
      $('in-arm-confirm').value = '';
    }
  });
  $('btn-arm-cancel').addEventListener('click', () => $('modal-arm').classList.add('hidden'));
  $('btn-arm-confirm').addEventListener('click', async () => {
    const conf = $('in-arm-confirm').value.trim();
    const r = await fetch('/api/arm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ armed: true, confirmation: conf }),
    });
    const d = await r.json();
    $('modal-arm').classList.add('hidden');
    toast(d.ok ? '⚡ AUTO-TRADING LIVE AKTIF. Eksekusi nyata dimulai.' : d.error, !d.ok);
    poll();
  });

  // ---------- boot ----------
  buildDesks();
  poll();
  setInterval(poll, 3000);
  setInterval(() => {
    $('wall-clock').textContent = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }, 1000);
})();
