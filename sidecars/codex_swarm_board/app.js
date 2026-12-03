/**
 * Codex Swarm Board — Clean-room frontend (MIT).
 * Polls `/api/swarm` and renders Board, Members, interactive SVG @mention Graph
 * with timeline replay, and Raw state inspection.
 */
(() => {
  const POLL_MS = 1500;
  const IDLE_POLL_MS = 3000;
  const $ = (id) => document.getElementById(id);

  const params = new URLSearchParams(location.search);
  const state = {
    selectedSwarmId: params.get('swarmId') || '',
    swarmId: null,
    etag: '',
    snap: null,
    tab: 'board',
    search: '',
    hiddenAgents: new Set(),
    expandedSeqs: new Set(),
    follow: true,
    showKilled: false,
    graphHideInactive: false,
    graphExpandAll: false,
    replayMode: false,
    replayIndex: 0,
    replayTimer: null,
    rawKind: 'members',
    rawCache: null,
    rawKey: '',
  };

  function apiFetch(url) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return f(url, { method: 'GET' }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
  }

  function currentConv() {
    return window.sidecar?.conversationId || params.get('conversationId') || '';
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return sameDay ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
  }

  let toastTimer = null;
  function showToast(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 1800);
  }

  async function copyText(text, label = 'Copied') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(label);
    }
  }

  function formatBodyHtml(text, memberNames) {
    const lowerSet = new Set(memberNames.map((n) => n.toLowerCase()));
    let html = esc(text);
    // Highlight @mentions matching roster or @all
    html = html.replace(/(^|[^a-zA-Z0-9_-])@([a-zA-Z0-9_-]+)/g, (match, pre, tok) => {
      if (tok.toLowerCase() === 'all' || lowerSet.has(tok.toLowerCase())) {
        return `${pre}<span class="mention-pill">@${tok}</span>`;
      }
      return match;
    });
    // Clickable #seq references
    html = html.replace(/(^|\s)#(\d+)\b/g, (match, pre, num) => {
      return `${pre}<button class="seq-pill" data-jump-seq="${num}" type="button">#${num}</button>`;
    });
    return html;
  }

  // ---- Header & Tabs ----
  function renderHeader() {
    const snap = state.snap;
    $('swarm-title').textContent = snap.title || 'Codex Swarm';

    const switcher = $('swarm-switcher');
    const swarms = Array.isArray(snap.swarms) ? snap.swarms : [];
    if (swarms.length > 1) {
      switcher.classList.remove('hidden');
      const sig = swarms.map((s) => `${s.id}:${s.title}`).join('|');
      if (switcher.dataset.sig !== sig) {
        switcher.dataset.sig = sig;
        switcher.innerHTML = swarms
          .map((s) => `<option value="${esc(s.id)}">${esc(s.title || s.id.slice(0, 8))}</option>`)
          .join('');
      }
      switcher.value = snap.id;
    } else {
      switcher.classList.add('hidden');
    }

    const workers = snap.members.filter((m) => m.role !== 'coordinator');
    const working = workers.filter((m) => m.status === 'working').length;
    const waiting = workers.filter((m) => m.status === 'waiting').length;
    const killed = workers.filter((m) => m.status === 'killed').length;
    const lastMsg = snap.messages[snap.messages.length - 1];
    const parts = [
      `${working} working`,
      `${waiting} waiting`,
      ...(killed ? [`${killed} killed`] : []),
      ...(lastMsg?.time ? [`last post ${formatTime(lastMsg.time)}`] : []),
      ...(snap.cwd ? [snap.cwd] : []),
    ];
    $('swarm-meta').textContent = parts.join(' · ');

    $('count-board').textContent = String(snap.messages.length);
    $('count-members').textContent = String(snap.members.filter((m) => !m.killed).length);

    const attn = $('attention-strip');
    if (snap.systemAttention?.length) {
      attn.classList.remove('hidden');
      attn.innerHTML = snap.systemAttention
        .map(
          (a) =>
            `<div class="attention-item ${esc(a.kind)}"><strong>${esc(a.text)}</strong>${
              a.detail ? ` — ${esc(a.detail)}` : ''
            }</div>`
        )
        .join('');
    } else {
      attn.classList.add('hidden');
      attn.innerHTML = '';
    }
  }

  // ---- Board Tab ----
  function renderAgentChips() {
    const snap = state.snap;
    const bar = $('agent-chips');
    const names = snap.members.map((m) => m.name);
    bar.innerHTML = names
      .map((name) => {
        const dimmed = state.hiddenAgents.has(name) ? 'dimmed' : '';
        return `<button class="member-chip ${dimmed}" data-toggle-agent="${esc(name)}" type="button">${esc(name)}</button>`;
      })
      .join('');
  }

  function renderBoard() {
    const snap = state.snap;
    const feed = $('feed');
    const names = snap.members.map((m) => m.name);
    const q = state.search.trim().toLowerCase();

    const filtered = snap.messages.filter((m) => {
      if (state.hiddenAgents.has(m.agent)) return false;
      if (q && !m.text.toLowerCase().includes(q) && !m.agent.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      feed.innerHTML = `<div class="empty"><div class="empty-card"><p class="empty-body">${
        snap.messages.length ? 'No messages match the current filters.' : 'No board posts yet.'
      }</p></div></div>`;
      return;
    }

    let prevAgent = '';
    let prevTs = 0;
    const html = filtered
      .map((m) => {
        const grouped =
          m.agent === prevAgent &&
          m.ts &&
          prevTs &&
          m.ts - prevTs < 10 * 60 * 1000;
        prevAgent = m.agent;
        prevTs = m.ts || 0;

        const recipients = [
          ...(m.all ? ['@all'] : []),
          ...(m.mentions || []).map((n) => `@${n}`),
        ];
        const mentionsCoord = (m.mentions || []).includes('coordinator');
        const isLong = m.text.length > 600 || m.text.split('\n').length > 12;
        const expanded = state.expandedSeqs.has(m.seq);

        return `<article class="msg ${grouped ? 'grouped' : ''} ${mentionsCoord ? 'mentions-coord' : ''}" data-seq="${m.seq}">
          ${
            grouped
              ? (recipients.length ? `<div class="msg-head"><span class="msg-recipients">→ ${esc(recipients.join(' '))}</span><span class="msg-time" title="#${m.seq} · ${esc(m.time)}">${esc(formatTime(m.time))}</span></div>` : '')
              : `<div class="msg-head">
                  <span class="msg-author">${esc(m.agent)}</span>
                  ${recipients.length ? `<span class="msg-recipients">→ ${esc(recipients.join(' '))}</span>` : ''}
                  <span class="msg-time" title="#${m.seq} · ${esc(m.time)}">#${m.seq} · ${esc(formatTime(m.time))}</span>
                </div>`
          }
          <div class="msg-body ${isLong && !expanded ? 'clamped' : ''}">${formatBodyHtml(m.text, names)}</div>
          ${
            isLong
              ? `<button class="more-btn" data-expand-seq="${m.seq}" type="button">${expanded ? 'Show less' : 'Show more'}</button>`
              : ''
          }
        </article>`;
      })
      .join('');

    feed.innerHTML = html;
    if (state.follow) {
      feed.scrollTop = feed.scrollHeight;
      $('jump-latest').classList.add('hidden');
    }
  }

  function jumpToSeq(seq) {
    switchTab('board');
    const el = $('feed').querySelector(`[data-seq="${seq}"]`);
    if (!el) return;
    state.follow = false;
    $('follow-toggle').checked = false;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1200);
  }

  // ---- Members Tab ----
  function renderMembers() {
    const snap = state.snap;
    const rank = { working: 0, waiting: 1, killed: 2 };
    const sorted = [...snap.members].sort(
      (a, b) =>
        (rank[a.status] ?? 3) - (rank[b.status] ?? 3) ||
        (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) ||
        a.name.localeCompare(b.name)
    );

    const killedCount = sorted.filter((m) => m.killed).length;
    const toggleWrap = $('killed-toggle-wrap');
    if (killedCount > 0) {
      toggleWrap.classList.remove('hidden');
      $('killed-label').textContent = `Show killed (${killedCount})`;
    } else {
      toggleWrap.classList.add('hidden');
    }

    const visible = sorted.filter((m) => state.showKilled || !m.killed);
    $('members-list').innerHTML = visible
      .map((m) => {
        const shortTid = m.codex_thread_id ? m.codex_thread_id.slice(0, 8) : '';
        return `<div class="member-row ${m.killed ? 'killed' : ''}">
          <div class="member-row-top">
            <span class="dot ${esc(m.status)}" title="${esc(m.status)}"></span>
            <span class="member-name">${esc(m.name)}</span>
            <span class="badge">${esc(m.role)}</span>
            ${m.model ? `<span class="badge">${esc(m.model)}${m.effort ? ` (${esc(m.effort)})` : ''}</span>` : ''}
            ${m.worktree_branch ? `<span class="badge branch">${esc(m.worktree_branch)}</span>` : ''}
            ${
              m.codex_thread_id
                ? `<button class="copy-thread-btn" data-copy-tid="${esc(m.codex_thread_id)}" title="${esc(m.codex_thread_name || m.codex_thread_id)} — click to copy Codex thread ID" type="button">codex:${esc(shortTid)}</button>`
                : ''
            }
          </div>
          <div class="member-stats">
            <span>${esc(m.status)}</span>
            <span>${m.steps} steps</span>
            <span>${m.posts} posts</span>
            ${m.unread > 0 && !m.killed ? `<span>${m.unread} unread</span>` : ''}
            ${m.codex_thread_name ? `<span>${esc(m.codex_thread_name)}</span>` : ''}
          </div>
          ${
            m.status === 'working' && m.activity
              ? `<div class="member-activity">${m.activityKind === 'thinking' ? '◌ ' : '▸ '}${esc(m.activity)}</div>`
              : ''
          }
        </div>`;
      })
      .join('');
  }

  // ---- Graph Tab (Interactive SVG + Replay) ----
  function renderGraph() {
    const snap = state.snap;
    const msgs = snap.messages;
    const slider = $('replay-slider');
    slider.max = String(msgs.length);

    if (!state.replayMode) {
      state.replayIndex = msgs.length;
      slider.value = String(msgs.length);
      $('replay-caption').textContent = 'Live';
      $('replay-live').classList.add('active');
    } else {
      state.replayIndex = Math.max(0, Math.min(state.replayIndex, msgs.length));
      slider.value = String(state.replayIndex);
      $('replay-caption').textContent = `${state.replayIndex} / ${msgs.length}`;
      $('replay-live').classList.remove('active');
    }

    const slice = msgs.slice(0, state.replayIndex);
    const activeMsg = state.replayMode && slice.length ? slice[slice.length - 1] : null;
    const preview = $('graph-post-preview');
    if (activeMsg) {
      preview.classList.remove('hidden');
      preview.textContent = `#${activeMsg.seq} @${activeMsg.agent}: ${activeMsg.text}`;
    } else {
      preview.classList.add('hidden');
    }

    // Build edge counts up to replayIndex
    const memberNames = snap.members.map((m) => m.name);
    const edgeMap = new Map();
    const allCounts = new Map();
    const activeSet = new Set();

    for (const m of slice) {
      activeSet.add(m.agent);
      if (m.all) allCounts.set(m.agent, (allCounts.get(m.agent) || 0) + 1);
      const directSet = new Set(m.mentions || []);
      const targets = new Set(state.graphExpandAll && m.all ? memberNames : m.mentions || []);
      targets.delete(m.agent);
      for (const to of targets) {
        activeSet.add(to);
        const key = `${m.agent}\0${to}`;
        const cur = edgeMap.get(key) || { from: m.agent, to, count: 0, direct: 0, viaAll: 0 };
        cur.count++;
        if (directSet.has(to)) cur.direct++;
        else cur.viaAll++;
        edgeMap.set(key, cur);
      }
    }

    const nodes = snap.members.filter((m) => {
      if (!state.graphHideInactive) return true;
      if (m.killed && !activeSet.has(m.name)) return false;
      return activeSet.has(m.name) || m.status === 'working';
    });

    const svg = $('graph-svg');
    if (!nodes.length) {
      svg.innerHTML = `<text x="320" y="200" text-anchor="middle" fill="var(--muted-foreground)" font-size="13">No active nodes to display</text>`;
      return;
    }

    // Place coordinator at top-center, workers around an ellipse
    const W = 640, H = 400, cx = W / 2, cy = H / 2 + 12;
    const pos = new Map();
    const coord = nodes.find((n) => n.role === 'coordinator');
    const others = nodes.filter((n) => n !== coord);
    if (coord && others.length) {
      pos.set(coord.name, { x: cx, y: 66 });
      const rx = Math.min(230, 120 + others.length * 26);
      const ry = 128;
      others.forEach((n, idx) => {
        const angle = (Math.PI * (idx + 0.5)) / others.length;
        pos.set(n.name, {
          x: cx - rx * Math.cos(angle),
          y: cy + ry * Math.sin(angle) * 0.85,
        });
      });
    } else {
      const r = 135;
      nodes.forEach((n, idx) => {
        const angle = (2 * Math.PI * idx) / nodes.length - Math.PI / 2;
        pos.set(n.name, { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) });
      });
    }

    const highlightFrom = activeMsg?.agent || '';
    const highlightTos = new Set(
      activeMsg
        ? (state.graphExpandAll && activeMsg.all ? memberNames : activeMsg.mentions || [])
        : []
    );

    const edgesHtml = [...edgeMap.values()]
      .map((e) => {
        const p1 = pos.get(e.from);
        const p2 = pos.get(e.to);
        if (!p1 || !p2) return '';
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const dist = Math.hypot(dx, dy) || 1;
        const ux = dx / dist, uy = dy / dist;
        // Offset start/end outside node pill
        const pad = 42;
        const sx = p1.x + ux * pad;
        const sy = p1.y + uy * Math.min(pad, 24);
        const ex = p2.x - ux * pad;
        const ey = p2.y - uy * Math.min(pad, 24);
        // Curve perpendicular so reverse edges separate cleanly
        const nx = -uy, ny = ux;
        const curve = 24;
        const mx = (sx + ex) / 2 + nx * curve;
        const my = (sy + ey) / 2 + ny * curve;

        const isHot = highlightFrom === e.from && highlightTos.has(e.to);
        const dashed = e.direct === 0 ? 'stroke-dasharray="4 4"' : '';
        const stroke = isHot ? 'var(--primary)' : 'var(--muted-foreground)';
        const width = Math.min(4, 1.2 + Math.log2(e.count + 1));
        const opacity = isHot ? 1 : 0.55;
        return `<g>
          <path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}"
                fill="none" stroke="${stroke}" stroke-width="${width.toFixed(1)}" opacity="${opacity}" ${dashed}
                marker-end="${isHot ? 'url(#arrow-hot)' : 'url(#arrow)'}"/>
          <text x="${mx.toFixed(1)}" y="${(my - 4).toFixed(1)}" text-anchor="middle"
                fill="${isHot ? 'var(--primary)' : 'var(--muted-foreground)'}" font-size="10.5">${e.count}</text>
        </g>`;
      })
      .join('');

    const nodesHtml = nodes
      .map((n) => {
        const p = pos.get(n.name);
        if (!p) return '';
        const label = n.name.length > 14 ? `${n.name.slice(0, 13)}…` : n.name;
        const pillW = Math.max(88, label.length * 7.8 + 30);
        const pillH = 30;
        const dotColor =
          n.status === 'working' ? 'var(--green)' : n.status === 'killed' ? 'var(--muted-foreground)' : 'none';
        const dotStroke = n.status === 'waiting' ? 'var(--muted-foreground)' : dotColor;
        const allBadge = !state.graphExpandAll && allCounts.get(n.name)
          ? `<text x="${p.x}" y="${p.y + pillH / 2 + 13}" text-anchor="middle" fill="var(--muted-foreground)" font-size="10">@all ×${allCounts.get(n.name)}</text>`
          : '';
        return `<g transform="translate(0,0)">
          <rect x="${p.x - pillW / 2}" y="${p.y - pillH / 2}" width="${pillW}" height="${pillH}" rx="15"
                fill="var(--card)" stroke="${highlightFrom === n.name ? 'var(--primary)' : 'var(--border)'}"
                stroke-width="${highlightFrom === n.name ? '2' : '1.2'}"/>
          <circle cx="${p.x - pillW / 2 + 14}" cy="${p.y}" r="4" fill="${dotColor}" stroke="${dotStroke}" stroke-width="1.5"/>
          <text x="${p.x + 6}" y="${p.y + 4}" text-anchor="middle" fill="var(--foreground)" font-size="12" font-weight="500">${esc(label)}</text>
          ${allBadge}
        </g>`;
      })
      .join('');

    svg.innerHTML = `<defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--muted-foreground)"/>
      </marker>
      <marker id="arrow-hot" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--primary)"/>
      </marker>
    </defs>${edgesHtml}${nodesHtml}`;
  }

  function stopReplayTimer() {
    if (state.replayTimer) {
      clearInterval(state.replayTimer);
      state.replayTimer = null;
      $('replay-play').textContent = 'Play';
    }
  }

  // ---- Raw Tab ----
  async function loadAndRenderRaw() {
    if (!state.snap) return;
    const key = `${state.snap.id}:${state.etag}`;
    if (state.rawKey !== key) {
      const q = new URLSearchParams();
      if (state.selectedSwarmId) q.set('swarmId', state.selectedSwarmId);
      const conv = currentConv();
      if (conv) q.set('conversationId', conv);
      const res = await apiFetch(`/api/swarm/raw?${q}`);
      state.rawCache = res.raw || { members: '', board: '' };
      state.rawKey = key;
    }
    const text = state.rawKind === 'board' ? (state.rawCache?.board || '') : (state.rawCache?.members || '');
    $('raw-content').textContent = text || '(empty)';
  }

  function renderAll() {
    if (!state.snap) {
      $('app').classList.add('hidden');
      $('empty-state').classList.remove('hidden');
      return;
    }
    $('empty-state').classList.add('hidden');
    $('app').classList.remove('hidden');
    renderHeader();
    renderAgentChips();
    if (state.tab === 'board') renderBoard();
    if (state.tab === 'members') renderMembers();
    if (state.tab === 'graph') renderGraph();
    if (state.tab === 'raw') loadAndRenderRaw().catch(() => {});
  }

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tab').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    ['board', 'members', 'graph', 'raw'].forEach((t) => {
      $(`panel-${t}`).classList.toggle('hidden', t !== tab);
    });
    if (tab !== 'graph') stopReplayTimer();
    renderAll();
  }

  // ---- Polling Loop ----
  async function poll() {
    let delay = POLL_MS;
    try {
      const q = new URLSearchParams();
      if (state.etag) q.set('etag', state.etag);
      if (state.selectedSwarmId) q.set('swarmId', state.selectedSwarmId);
      const conv = currentConv();
      if (conv) q.set('conversationId', conv);

      const res = await apiFetch(`/api/swarm?${q}`);
      if (!res.swarm) {
        state.swarmId = null;
        state.etag = '';
        state.snap = null;
        renderAll();
        delay = IDLE_POLL_MS;
      } else if (!res.unchanged) {
        if (res.swarm !== state.swarmId) {
          state.swarmId = res.swarm;
          state.hiddenAgents.clear();
          state.replayMode = false;
          stopReplayTimer();
        }
        state.etag = res.etag || '';
        state.snap = res;
        renderAll();
      }
    } catch {
      delay = IDLE_POLL_MS;
    } finally {
      setTimeout(poll, document.hidden ? 6000 : delay);
    }
  }

  // ---- Wire DOM Events ----
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('swarm-switcher').addEventListener('change', (e) => {
    state.selectedSwarmId = e.target.value;
    state.etag = '';
    poll();
  });

  $('search-input').addEventListener('input', (e) => {
    state.search = e.target.value;
    if (state.snap) renderBoard();
  });

  $('follow-toggle').addEventListener('change', (e) => {
    state.follow = e.target.checked;
    if (state.follow) {
      const feed = $('feed');
      feed.scrollTop = feed.scrollHeight;
      $('jump-latest').classList.add('hidden');
    }
  });

  $('feed').addEventListener('scroll', () => {
    const feed = $('feed');
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 36;
    if (!nearBottom && state.follow) {
      state.follow = false;
      $('follow-toggle').checked = false;
      $('jump-latest').classList.remove('hidden');
    } else if (nearBottom && !state.follow) {
      state.follow = true;
      $('follow-toggle').checked = true;
      $('jump-latest').classList.add('hidden');
    }
  });

  $('jump-latest').addEventListener('click', () => {
    state.follow = true;
    $('follow-toggle').checked = true;
    const feed = $('feed');
    feed.scrollTop = feed.scrollHeight;
    $('jump-latest').classList.add('hidden');
  });

  $('agent-chips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-toggle-agent]');
    if (!btn) return;
    const name = btn.dataset.toggleAgent;
    if (state.hiddenAgents.has(name)) state.hiddenAgents.delete(name);
    else state.hiddenAgents.add(name);
    renderAgentChips();
    renderBoard();
  });

  $('feed').addEventListener('click', (e) => {
    const exp = e.target.closest('[data-expand-seq]');
    if (exp) {
      const seq = Number(exp.dataset.expandSeq);
      if (state.expandedSeqs.has(seq)) state.expandedSeqs.delete(seq);
      else state.expandedSeqs.add(seq);
      renderBoard();
      return;
    }
    const jump = e.target.closest('[data-jump-seq]');
    if (jump) jumpToSeq(Number(jump.dataset.jumpSeq));
  });

  $('show-killed').addEventListener('change', (e) => {
    state.showKilled = e.target.checked;
    renderMembers();
  });

  $('members-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy-tid]');
    if (!btn) return;
    copyText(btn.dataset.copyTid, 'Copied Codex thread ID');
  });

  $('graph-hide-inactive').addEventListener('change', (e) => {
    state.graphHideInactive = e.target.checked;
    renderGraph();
  });

  $('graph-expand-all').addEventListener('change', (e) => {
    state.graphExpandAll = e.target.checked;
    renderGraph();
  });

  $('replay-slider').addEventListener('input', (e) => {
    stopReplayTimer();
    state.replayMode = true;
    state.replayIndex = Number(e.target.value);
    renderGraph();
  });

  $('replay-prev').addEventListener('click', () => {
    stopReplayTimer();
    state.replayMode = true;
    state.replayIndex = Math.max(0, state.replayIndex - 1);
    renderGraph();
  });

  $('replay-next').addEventListener('click', () => {
    stopReplayTimer();
    state.replayMode = true;
    const max = state.snap?.messages?.length || 0;
    state.replayIndex = Math.min(max, state.replayIndex + 1);
    renderGraph();
  });

  $('replay-live').addEventListener('click', () => {
    stopReplayTimer();
    state.replayMode = false;
    renderGraph();
  });

  $('replay-play').addEventListener('click', () => {
    if (state.replayTimer) {
      stopReplayTimer();
      return;
    }
    const max = state.snap?.messages?.length || 0;
    if (!max) return;
    if (!state.replayMode || state.replayIndex >= max) {
      state.replayMode = true;
      state.replayIndex = 0;
    }
    $('replay-play').textContent = 'Pause';
    state.replayTimer = setInterval(() => {
      const cap = state.snap?.messages?.length || 0;
      if (state.replayIndex >= cap) {
        stopReplayTimer();
        return;
      }
      state.replayIndex++;
      renderGraph();
    }, 900);
  });

  document.querySelectorAll('.seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.rawKind = btn.dataset.raw;
      document.querySelectorAll('.seg').forEach((b) => b.classList.toggle('active', b === btn));
      loadAndRenderRaw().catch(() => {});
    });
  });

  $('raw-copy').addEventListener('click', () => {
    copyText($('raw-content').textContent || '', `Copied ${state.rawKind}`);
  });

  poll();
})();
