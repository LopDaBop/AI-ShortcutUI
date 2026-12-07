// Miro AI Tutor - private answer overlays.
// Injected on demand into the current tab (Shadow DOM, invisible to Miro/other users).
// Each card tracks the Miro board's pan & zoom (via window.miro.board.viewport) or page scroll,
// so cards move off-screen when you scroll away and come back in the exact spot you left them.

(() => {
  const HOST_ID = 'miro-ai-tutor-root';
  const MAX_CARDS = 30;
  const DEFAULT_WIDTH = 400;

  document.getElementById(HOST_ID)?.remove();

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:visible;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; }
      .stage { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
      .card {
        position: fixed; left: 0; top: 0; width: ${DEFAULT_WIDTH}px; min-width: 260px;
        max-width: calc(100vw - 24px); max-height: calc(100vh - 90px);
        display: flex; flex-direction: column; resize: both; overflow: hidden;
        pointer-events: auto; transform-origin: top left; will-change: transform;
        font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #1d2433;
        background: #ffffff; border: 1px solid #d0d7e2; border-radius: 13px;
        box-shadow: 0 10px 28px rgba(0,0,0,.22);
      }
      .card.error { border-color: #f1b5b0; background: #fff8f7; }
      .card.min { resize: none; width: auto; min-width: 220px; max-width: 340px; }
      .card.min .body { display: none; }
      .bar {
        display: flex; align-items: center; gap: 6px; padding: 7px 9px; cursor: move; user-select: none;
        background: #2f6fed; color: #fff; font-weight: 600; font-size: 13px; flex: none;
      }
      .card.error .bar { background: #c93b2b; }
      .bar .title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bar .badge { font-weight: 400; font-size: 11px; opacity: .82; margin-left: 4px; }
      button { font: inherit; cursor: pointer; }
      .bar button {
        border: 0; background: rgba(255,255,255,.18); color: #fff;
        min-width: 24px; height: 24px; padding: 0 6px; border-radius: 6px; font-size: 13px; line-height: 1;
      }
      .bar button:hover { background: rgba(255,255,255,.32); }
      .bar button.pin { opacity: .55; }
      .bar button.pin.active { opacity: 1; background: rgba(255,255,255,.34); box-shadow: inset 0 0 0 1px rgba(255,255,255,.55); }
      .body { overflow: auto; padding: 10px 12px; }
      .meta { font-size: 11px; color: #6b7487; margin-bottom: 6px; }
      .asked { font-size: 12px; color: #4a5468; background: #eef2f8; border-radius: 6px; padding: 4px 8px; margin-bottom: 8px; }
      .item { margin-top: 8px; }
      .item:first-child { margin-top: 0; }
      .item + .item { border-top: 1px dashed #dbe1ea; padding-top: 8px; }
      .q { font-weight: 600; white-space: pre-wrap; word-break: break-word; }
      .ans { margin-top: 6px; padding: 7px 9px; background: #e8f6ec; border-left: 4px solid #2e9e57; border-radius: 6px; white-space: pre-wrap; word-break: break-word; }
      .ans b { display: block; font-size: 11px; letter-spacing: .04em; color: #23784a; }
      details { margin-top: 6px; }
      summary { cursor: pointer; color: #2f6fed; font-size: 13px; }
      ol { margin: 6px 0 0; padding-left: 22px; }
      li { margin: 3px 0; white-space: pre-wrap; word-break: break-word; }
      .summary { margin-top: 8px; white-space: pre-wrap; color: #333c4f; }
      .err { white-space: pre-wrap; color: #7a1d14; font-size: 13px; word-break: break-word; }
      .loading { display: flex; align-items: center; gap: 8px; color: #4a5468; }
      .spin { width: 16px; height: 16px; border: 3px solid #c9d6f5; border-top-color: #2f6fed; border-radius: 50%; animation: s 0.8s linear infinite; flex: none; }
      @keyframes s { to { transform: rotate(360deg); } }
    </style>
    <div class="stage"></div>`;
  document.documentElement.appendChild(host);

  const stage = root.querySelector('.stage');
  const cards = new Map(); // jobId -> card element
  let latestVp = null;     // { x, y, width, height, scale }
  let trackingTimer = 0;
  let trackingActive = false;
  let lastVpSig = '';

  // -------------------------------------------------------------------------
  // Miro MAIN-world viewport bridge

  let pendingResolve = null;
  document.addEventListener('miro-tutor-vp-res', event => {
    if (!pendingResolve) return;
    const resolve = pendingResolve;
    pendingResolve = null;
    try {
      const parsed = event.detail ? JSON.parse(event.detail) : null;
      if (parsed && parsed.width > 0 && parsed.height > 0) {
        resolve({ ...parsed, scale: window.innerWidth / parsed.width });
        return;
      }
    } catch { /* ignore */ }
    resolve(null);
  });

  function queryMiroViewport() {
    return new Promise(resolve => {
      let done = false;
      const finish = val => {
        if (done) return;
        done = true;
        if (pendingResolve === finish) pendingResolve = null;
        resolve(val);
      };
      pendingResolve = finish;
      document.dispatchEvent(new CustomEvent('miro-tutor-vp-req'));
      setTimeout(() => finish(null), 150);
    });
  }

  // -------------------------------------------------------------------------
  // Coordinate mapping (screen CSS px <-> Miro board dp or page scroll px)

  function anchorCardAtScreen(card, screenX, screenY, keepBaseScale = false) {
    if (latestVp) {
      const prevBase = keepBaseScale && card._pos?.mode === 'miro' ? card._pos.baseScale : null;
      card._pos = {
        mode: 'miro',
        boardX: latestVp.x + (screenX / Math.max(1, window.innerWidth)) * latestVp.width,
        boardY: latestVp.y + (screenY / Math.max(1, window.innerHeight)) * latestVp.height,
        baseScale: prevBase || latestVp.scale
      };
    } else {
      card._pos = {
        mode: 'page',
        pageX: screenX + window.scrollX,
        pageY: screenY + window.scrollY
      };
    }
  }

  function applyCardTransform(card) {
    if (!card._pinned || !card._pos || card._dragging) return;
    let screenX, screenY, zoom = 1;
    if (card._pos.mode === 'miro' && latestVp) {
      screenX = ((card._pos.boardX - latestVp.x) / latestVp.width) * window.innerWidth;
      screenY = ((card._pos.boardY - latestVp.y) / latestVp.height) * window.innerHeight;
      zoom = Math.max(0.15, Math.min(3, latestVp.scale / (card._pos.baseScale || latestVp.scale)));
    } else if (card._pos.mode === 'page') {
      screenX = card._pos.pageX - window.scrollX;
      screenY = card._pos.pageY - window.scrollY;
    } else {
      return;
    }
    card._screen = { x: screenX, y: screenY, zoom };
    card.style.transform = `translate3d(${screenX.toFixed(2)}px, ${screenY.toFixed(2)}px, 0) scale(${zoom.toFixed(4)})`;
  }

  function layoutAll() {
    for (const card of cards.values()) {
      if (!card._pinned) continue;
      // Upgrade a card placed before the first viewport arrived into Miro board coordinates.
      if (latestVp && card._pos?.mode === 'page') {
        const sx = card._pos.pageX - window.scrollX;
        const sy = card._pos.pageY - window.scrollY;
        anchorCardAtScreen(card, sx, sy, false);
      }
      applyCardTransform(card);
    }
  }

  function startTracking() {
    if (trackingActive || !cards.size) return;
    trackingActive = true;
    const step = async () => {
      if (!cards.size) { trackingActive = false; return; }
      try {
        if (!document.hidden) {
          const vp = await queryMiroViewport();
          if (vp) {
            latestVp = vp;
            const sig = `${vp.x.toFixed(2)},${vp.y.toFixed(2)},${vp.width.toFixed(2)},${vp.height.toFixed(2)},${window.innerWidth},${window.innerHeight}`;
            if (sig !== lastVpSig) {
              lastVpSig = sig;
              layoutAll();
            }
          }
        }
      } catch { /* keep tracking loop alive */ }
      if (cards.size) trackingTimer = requestAnimationFrame(step);
      else trackingActive = false;
    };
    trackingTimer = requestAnimationFrame(step);
  }

  function stopTracking() {
    trackingActive = false;
    if (trackingTimer) cancelAnimationFrame(trackingTimer);
    trackingTimer = 0;
  }

  window.addEventListener('scroll', () => layoutAll(), { passive: true });
  window.addEventListener('resize', () => layoutAll(), { passive: true });

  // -------------------------------------------------------------------------
  // Card creation & interaction

  function defaultSpot() {
    let x = Math.max(12, window.innerWidth - DEFAULT_WIDTH - 16);
    let y = 72;
    const existing = [...cards.values()].map(c => c._screen).filter(Boolean);
    for (let tries = 0; tries < 8; tries++) {
      if (!existing.some(p => Math.abs(p.x - x) < 28 && Math.abs(p.y - y) < 28)) break;
      x = Math.max(12, x - 28);
      y = y + 28;
      if (y > window.innerHeight - 160) y = 72;
    }
    return { x, y };
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function stopEvents(node) {
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel', 'touchstart', 'touchmove']) {
      node.addEventListener(type, event => event.stopPropagation(), { passive: true });
    }
  }

  async function ensureCard(jobId, reanchor = false) {
    if (!latestVp) {
      const vp = await queryMiroViewport();
      if (vp) latestVp = vp;
    }
    let card = cards.get(jobId);
    if (!card) {
      card = el('section', 'card');
      card.dataset.job = jobId;
      card._pinned = true;
      stopEvents(card);
      stage.appendChild(card);
      cards.set(jobId, card);
      while (cards.size > MAX_CARDS) {
        const oldestKey = cards.keys().next().value;
        cards.get(oldestKey)?.remove();
        cards.delete(oldestKey);
      }
      const spot = defaultSpot();
      anchorCardAtScreen(card, spot.x, spot.y);
      applyCardTransform(card);
      startTracking();
    } else if (reanchor) {
      const vp = await queryMiroViewport();
      if (vp) latestVp = vp;
      const spot = defaultSpot();
      anchorCardAtScreen(card, spot.x, spot.y);
      applyCardTransform(card);
    }
    return card;
  }

  function updatePinButton(pinBtn, pinned) {
    pinBtn.className = pinned ? 'pin active' : 'pin';
    pinBtn.title = pinned
      ? 'Pinned to board (moves with scroll & zoom). Click to unpin to screen.'
      : 'Floating on screen (stays put when you scroll). Click to pin to board.';
  }

  function buildChrome(card, title, extraButtons = []) {
    card.replaceChildren();
    const bar = el('div', 'bar');
    const titleEl = el('div', 'title', `🎓 ${title || 'AI Tutor'}`);
    const pinBtn = el('button', 'pin', '📌');
    updatePinButton(pinBtn, card._pinned !== false);
    pinBtn.addEventListener('click', async () => {
      card._pinned = !card._pinned;
      updatePinButton(pinBtn, card._pinned);
      const rect = card.getBoundingClientRect();
      const left = Math.max(8, Math.min(window.innerWidth - 120, rect.left));
      const top = Math.max(8, Math.min(window.innerHeight - 60, rect.top));
      if (card._pinned) {
        const vp = await queryMiroViewport();
        if (vp) latestVp = vp;
        anchorCardAtScreen(card, left, top, false);
        applyCardTransform(card);
      } else {
        card._screen = { x: left, y: top, zoom: 1 };
        card.style.transform = `translate3d(${left.toFixed(2)}px, ${top.toFixed(2)}px, 0) scale(1)`;
      }
    });
    const minBtn = el('button', '', card.classList.contains('min') ? '+' : '–');
    minBtn.title = 'Minimise / expand';
    minBtn.addEventListener('click', () => {
      card.classList.toggle('min');
      minBtn.textContent = card.classList.contains('min') ? '+' : '–';
    });
    const closeBtn = el('button', '', '×');
    closeBtn.title = 'Close this answer';
    closeBtn.addEventListener('click', () => {
      const id = card.dataset.job;
      card.remove();
      cards.delete(id);
      if (!cards.size) stopTracking();
    });
    bar.append(titleEl, ...extraButtons, pinBtn, minBtn, closeBtn);
    makeDraggable(card, bar);
    const body = el('div', 'body');
    card.append(bar, body);
    return body;
  }

  function makeDraggable(card, bar) {
    bar.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest('button')) return;
      event.preventDefault();
      // Bring dragged card to front
      stage.appendChild(card);
      const rect = card.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const startLeft = rect.left;
      const startTop = rect.top;
      const zoom = card._screen?.zoom || 1;
      card._dragging = true;
      bar.setPointerCapture(event.pointerId);

      const move = e => {
        const left = Math.max(-rect.width + 80, Math.min(window.innerWidth - 80, startLeft + (e.clientX - startX)));
        const top = Math.max(0, Math.min(window.innerHeight - 36, startTop + (e.clientY - startY)));
        card._screen = { x: left, y: top, zoom };
        card.style.transform = `translate3d(${left.toFixed(2)}px, ${top.toFixed(2)}px, 0) scale(${zoom.toFixed(4)})`;
        if (card._pinned) anchorCardAtScreen(card, left, top, true);
      };
      const up = () => {
        card._dragging = false;
        bar.removeEventListener('pointermove', move);
        bar.removeEventListener('pointerup', up);
        bar.removeEventListener('pointercancel', up);
      };
      bar.addEventListener('pointermove', move);
      bar.addEventListener('pointerup', up);
      bar.addEventListener('pointercancel', up);
    });
  }

  async function showLoading(jobId, title, text, reanchor) {
    const card = await ensureCard(jobId, reanchor);
    card.classList.remove('error', 'min');
    const body = buildChrome(card, title);
    const row = el('div', 'loading');
    row.append(el('div', 'spin'), el('span', '', text || 'Working…'));
    body.append(row);
  }

  async function showError(jobId, title, text) {
    const card = await ensureCard(jobId);
    card.classList.remove('min');
    card.classList.add('error');
    const body = buildChrome(card, `⚠ ${title || 'Error'}`);
    body.append(el('div', 'err', text));
  }

  async function showAnswer(jobId, entry) {
    const card = await ensureCard(jobId);
    card.classList.remove('error', 'min');
    const copy = el('button', '', 'Copy');
    copy.title = 'Copy answer text';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(asText(entry));
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Failed';
      }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    });

    const body = buildChrome(card, entry.title || 'Answer', [copy]);
    const when = entry.time ? new Date(entry.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    body.append(el('div', 'meta', [when, entry.provider && `${entry.provider} · ${entry.model}`, 'only visible to you'].filter(Boolean).join(' · ')));
    if (entry.question) body.append(el('div', 'asked', `You asked: ${entry.question}`));

    const items = Array.isArray(entry.items) ? entry.items : [];
    items.forEach(item => {
      const block = el('div', 'item');
      if (item.question) block.append(el('div', 'q', item.question));
      if (item.answer) {
        const ans = el('div', 'ans');
        ans.append(el('b', '', 'ANSWER'), document.createTextNode(item.answer));
        block.append(ans);
      }
      if (item.steps?.length) {
        const details = el('details');
        details.open = items.length <= 2;
        details.append(el('summary', '', `How to get there (${item.steps.length} step${item.steps.length === 1 ? '' : 's'})`));
        const ol = el('ol');
        item.steps.forEach(step => ol.append(el('li', '', step)));
        details.append(ol);
        block.append(details);
      }
      body.append(block);
    });
    if (entry.summary) body.append(el('div', 'summary', entry.summary));
    if (!items.length && !entry.summary) body.append(el('div', 'summary', 'The AI did not find anything to answer.'));
  }

  function asText(entry) {
    const parts = [entry.title || 'Answer'];
    if (entry.question) parts.push(`You asked: ${entry.question}`);
    (entry.items || []).forEach((item, index) => {
      parts.push('', `${index + 1}. ${item.question || ''}`);
      (item.steps || []).forEach((step, i) => parts.push(`   ${i + 1}) ${step}`));
      if (item.answer) parts.push(`   Answer: ${item.answer}`);
    });
    if (entry.summary) parts.push('', entry.summary);
    return parts.join('\n');
  }

  function clearAll() {
    for (const card of cards.values()) card.remove();
    cards.clear();
    stopTracking();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.target !== 'overlay') return false;
    if (!host.isConnected) document.documentElement.appendChild(host);
    switch (msg.cmd) {
      case 'ping': sendResponse({ ok: true }); return false;
      case 'hide': host.style.visibility = 'hidden'; sendResponse({ ok: true }); return false;
      case 'show': host.style.visibility = 'visible'; sendResponse({ ok: true }); return false;
      case 'clear': clearAll(); sendResponse({ ok: true }); return false;
      case 'loading':
        showLoading(msg.jobId, msg.title, msg.text, Boolean(msg.reanchor)).then(() => sendResponse({ ok: true }));
        return true;
      case 'answer':
        showAnswer(msg.jobId, msg.entry || {}).then(() => sendResponse({ ok: true }));
        return true;
      case 'error':
        showError(msg.jobId, msg.title, msg.text).then(() => sendResponse({ ok: true }));
        return true;
      default:
        sendResponse({ ok: false });
        return false;
    }
  });
})();
