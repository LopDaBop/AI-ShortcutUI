// Miro AI Tutor - service worker (MV3).
//
// Two ways to analyse:
//   1. SNAPSHOT: screenshot the visible tab and answer what's on it.
//   2. FRAME:    move the Miro viewport to frame N (read-only Miro SDK calls), then snapshot.
// Answers are drawn by overlay.js inside the user's own page. Nothing is ever written to the Miro board.

try {
  importScripts('config.js');
} catch (error) {
  console.warn('[Miro AI Tutor] config.js could not be loaded:', error);
}

const CFG = self.TUTOR_CONFIG || {};
const DEFAULT_MODEL = 'gemini-3.6-flash';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const LEGACY_SETTINGS_KEY = 'miro_ai_tutor_settings'; // where v1 stored keys typed into the old popup
const HISTORY_KEY = 'tutor_history';
const MODEL_CACHE_KEY = 'tutor_model_cache';
const HISTORY_LIMIT = 20;
const REQUEST_TIMEOUT_MS = 90000;
const MAX_GEMINI_ATTEMPTS = 5;

let busy = false;

// ---------------------------------------------------------------------------
// Lifecycle

chrome.runtime.onInstalled.addListener(async () => {
  // Remove leftovers of the old auto-monitoring version (keys in LEGACY_SETTINGS_KEY are kept).
  await chrome.storage.local.remove(['miro_ai_tutor_answers', 'miro_ai_tutor_quota_cooldown_until', 'isMonitoring']);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'snapshot' && tab?.id) {
    runAnalysis({ tabId: tab.id }).catch(error => console.warn('[Miro AI Tutor] Shortcut snapshot failed:', error.message));
  }
});

// ---------------------------------------------------------------------------
// Messages from popup.js

const handlers = {
  STATUS: async () => {
    const keys = await getKeys();
    const { [HISTORY_KEY]: history = [] } = await chrome.storage.local.get(HISTORY_KEY);
    return {
      geminiKeySource: keys.geminiSource,
      hasOpenRouter: Boolean(keys.openrouter),
      model: CFG.GEMINI_MODEL || DEFAULT_MODEL,
      backups: CFG.GEMINI_BACKUP_MODELS || [],
      busy,
      history: history.slice(0, 8).map(({ id, title, time, provider, model }) => ({ id, title, time, provider, model }))
    };
  },
  SNAPSHOT: msg => runAnalysis({ tabId: msg.tabId, question: msg.question }),
  FRAME: msg => runAnalysis({ tabId: msg.tabId, question: msg.question, frameNumber: msg.frameNumber }),
  DIAGNOSE: msg => diagnose(msg.tabId),
  CLEAR: async msg => {
    await sendToOverlay(msg.tabId, { cmd: 'clear' }).catch(() => {});
    return { ok: true };
  },
  SHOW_HISTORY: async msg => {
    const { [HISTORY_KEY]: history = [] } = await chrome.storage.local.get(HISTORY_KEY);
    const entry = history.find(item => item.id === msg.id);
    if (!entry) throw new Error('That answer is no longer saved.');
    const tab = await chrome.tabs.get(msg.tabId);
    assertInjectable(tab);
    await ensureOverlay(msg.tabId);
    await sendToOverlay(msg.tabId, { cmd: 'answer', jobId: `hist-${entry.id}`, entry });
    return { ok: true };
  },
  CLEAR_HISTORY: async () => {
    await chrome.storage.local.remove(HISTORY_KEY);
    return { ok: true };
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || msg?.target === 'overlay') return false;
  const handler = handlers[msg?.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(sendResponse, error => sendResponse({ error: error?.message || String(error) }));
  return true;
});

// ---------------------------------------------------------------------------
// Main flow

async function runAnalysis({ tabId, question = '', frameNumber = null }) {
  if (!tabId) throw new Error('No tab selected.');
  if (busy) throw new Error('Still working on the previous request. Wait for that answer first.');
  busy = true;
  const stopKeepAlive = startKeepAlive();
  const jobId = `job-${Date.now()}`;
  let title = frameNumber != null ? `Frame ${frameNumber}` : `Snapshot ${clock()}`;
  let overlayReady = false;
  question = String(question || '').trim().slice(0, 1000);

  try {
    let tab = await chrome.tabs.get(tabId);
    assertInjectable(tab);
    await ensureOverlay(tabId);
    overlayReady = true;

    let frameInfo = null;
    if (frameNumber != null) {
      const n = Number(frameNumber);
      if (!Number.isInteger(n) || n < 1) throw new Error('Enter a whole frame number, starting at 1.');
      if (!isMiroUrl(tab.url)) throw new Error('Frame numbers only work on a Miro board tab. Use Snapshot for other pages.');
      await sendToOverlay(tabId, { cmd: 'loading', jobId, title, text: 'Finding the frame on the board…' });
      frameInfo = await goToFrame(tabId, n);
      title = frameInfo.label;
      await sendToOverlay(tabId, { cmd: 'loading', jobId, title, text: 'Waiting for Miro to finish drawing…' });
      await sleep(1700);
      tab = await chrome.tabs.get(tabId);
    }

    if (!tab.active) throw new Error('The tab is no longer in front, so it cannot be screenshotted. Bring it back and try again.');
    await sendToOverlay(tabId, { cmd: 'loading', jobId, title, text: 'Taking screenshot…', reanchor: frameNumber != null });
    const image = await captureTab(tab.windowId, tabId);

    await sendToOverlay(tabId, { cmd: 'loading', jobId, title, text: 'Asking the AI… (usually 5–30 seconds)' });
    const result = await askAI(image, question, frameInfo);

    const entry = { id: jobId, title, question, time: Date.now(), ...result };
    await sendToOverlay(tabId, { cmd: 'answer', jobId, entry });
    await saveHistory(entry);
    return { ok: true, title, provider: result.provider, model: result.model, count: result.items.length };
  } catch (error) {
    const message = error?.message || String(error);
    if (overlayReady) await sendToOverlay(tabId, { cmd: 'error', jobId, title, text: message }).catch(() => {});
    throw new Error(message);
  } finally {
    busy = false;
    stopKeepAlive();
  }
}

// MV3 service workers can be stopped after ~30 s without extension activity, which could kill a
// slow AI request. A cheap extension API call every 20 s keeps it alive while we are working.
function startKeepAlive() {
  const timer = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  return () => clearInterval(timer);
}

function assertInjectable(tab) {
  if (!/^(https?|file):/i.test(tab?.url || '')) {
    throw new Error('This page can\'t be analysed. Browser pages (edge://, extension store, new tab) are protected. Open your Miro board or another website.');
  }
}

function isMiroUrl(url = '') {
  try {
    const host = new URL(url).hostname;
    return host === 'miro.com' || host.endsWith('.miro.com');
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Overlay (overlay.js) helpers

async function ensureOverlay(tabId) {
  let injected = false;
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { target: 'overlay', cmd: 'ping' });
    if (reply?.ok) injected = true;
  } catch {
    // Not injected yet, or the tab still runs a script from before an extension reload.
  }
  if (!injected) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['overlay.js'] });
    } catch (error) {
      throw new Error(`Could not attach to this page (${error.message}). Refresh the page and open the extension from its toolbar button.`);
    }
  }
  // Install the MAIN-world Miro viewport bridge (idempotent; no-op on non-Miro pages).
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: installViewportBridge
  }).catch(() => {});
}

function installViewportBridge() {
  if (window.__miroTutorBridge) return;
  window.__miroTutorBridge = true;
  document.addEventListener('miro-tutor-vp-req', async () => {
    let detail = null;
    try {
      const vp = window.miro?.board?.viewport;
      if (vp && typeof vp.get === 'function') {
        const rect = await vp.get();
        if (rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.width > 0 && rect.height > 0) {
          detail = JSON.stringify({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
        }
      }
    } catch { /* ignore */ }
    document.dispatchEvent(new CustomEvent('miro-tutor-vp-res', { detail }));
  });
}

function sendToOverlay(tabId, payload) {
  return chrome.tabs.sendMessage(tabId, { target: 'overlay', ...payload });
}

async function captureTab(windowId, tabId) {
  // Hide our own overlays so old answers are not sent back to the AI.
  await sendToOverlay(tabId, { cmd: 'hide' }).catch(() => {});
  await sleep(150);
  try {
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 90 });
  } catch (error) {
    throw new Error(`Screenshot failed (${error.message}). Keep the tab visible and start the analysis from the extension button or Alt+Shift+S.`);
  } finally {
    await sendToOverlay(tabId, { cmd: 'show' }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Miro frames (read-only: board.get + viewport.zoomTo, which only moves *your* view)

// Runs inside the Miro page (MAIN world). Must be self-contained.
async function miroFrameScript(requested, mode) {
  const board = window.miro && window.miro.board;
  if (!board || typeof board.get !== 'function') {
    return { sdk: false, miroType: typeof window.miro, miroKeys: window.miro ? Object.keys(window.miro).slice(0, 15) : [] };
  }
  let frames;
  try {
    frames = await board.get({ type: 'frame' });
  } catch (error) {
    return { sdk: true, error: `Miro refused to list frames: ${error && error.message ? error.message : error}` };
  }
  if (!Array.isArray(frames)) frames = [];
  const plain = value => String(value || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const items = frames
    .filter(frame => Number.isFinite(frame.x) && Number.isFinite(frame.y))
    .map(frame => ({ frame, title: plain(frame.title) }));

  // Position order: rows top -> bottom, then left -> right inside a row.
  const rows = [];
  for (const item of items.slice().sort((a, b) => a.frame.y - b.frame.y)) {
    const height = Number(item.frame.height) || 0;
    const row = rows.find(r => Math.abs(r.centerY - item.frame.y) <= Math.max(40, Math.min(r.height, height || r.height) * 0.5));
    if (row) row.items.push(item);
    else rows.push({ centerY: item.frame.y, height: height || 400, items: [item] });
  }
  rows.sort((a, b) => a.centerY - b.centerY);
  const ordered = rows.flatMap(row => row.items.sort((a, b) => a.frame.x - b.frame.x));

  const titleNumber = title => {
    const match = title.match(/^(?:frame|slide|page|slaid|leht)?\s*#?\s*(\d+)(?!\d)/i);
    return match ? Number(match[1]) : null;
  };

  if (mode === 'list') {
    return {
      sdk: true,
      count: ordered.length,
      list: ordered.slice(0, 60).map((item, index) => ({ position: index + 1, title: item.title, titleNumber: titleNumber(item.title) }))
    };
  }

  const byTitle = ordered.filter(item => titleNumber(item.title) === requested);
  let chosen, method;
  if (byTitle.length === 1) {
    chosen = byTitle[0];
    method = 'title';
  } else if (requested >= 1 && requested <= ordered.length) {
    chosen = ordered[requested - 1];
    method = 'position';
  } else {
    return { sdk: true, count: ordered.length, notFound: true };
  }
  try {
    await board.viewport.zoomTo(chosen.frame);
  } catch (error) {
    return { sdk: true, error: `Miro could not move to the frame: ${error && error.message ? error.message : error}` };
  }
  return { sdk: true, count: ordered.length, method, title: chosen.title, position: ordered.indexOf(chosen) + 1 };
}

async function runMiroScript(tabId, requested, mode) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: miroFrameScript,
      args: [requested, mode]
    });
  } catch (error) {
    return { sdk: false, injectError: error.message };
  }
  return results?.[0]?.result || { sdk: false };
}

async function goToFrame(tabId, n) {
  const result = await runMiroScript(tabId, n, 'goto');
  if (!result.sdk) {
    throw new Error(
      'Miro did not give the extension access to frame data on this page, so "frame number" can\'t work here ' +
      `(${result.injectError || 'window.miro.board is not available'}). Use Snapshot instead: scroll to the frame and press Snapshot. ` +
      'Run "Check setup" in the popup to see details.'
    );
  }
  if (result.error) throw new Error(result.error);
  if (result.notFound || !result.count) {
    throw new Error(result.count
      ? `This board has ${result.count} frame${result.count === 1 ? '' : 's'}, so there is no frame ${n}.`
      : 'Miro reports no frames on this board.');
  }
  const name = result.title ? ` · "${result.title.slice(0, 60)}"` : '';
  const how = result.method === 'title' ? 'matched by its title' : `#${result.position} counting rows top→bottom, left→right`;
  return { label: `Frame ${n}${name}`, method: result.method, how, title: result.title, count: result.count };
}

// ---------------------------------------------------------------------------
// AI

async function getKeys() {
  const { [LEGACY_SETTINGS_KEY]: legacy = {} } = await chrome.storage.local.get(LEGACY_SETTINGS_KEY);
  const configGemini = String(CFG.GEMINI_API_KEY || '').trim();
  const legacyGemini = String(legacy.apiKey || '').trim();
  const configRouter = String(CFG.OPENROUTER_API_KEY || '').trim();
  const legacyRouter = String(legacy.openRouterApiKey || '').trim();
  return {
    gemini: configGemini || legacyGemini,
    geminiSource: configGemini ? 'config.js' : legacyGemini ? 'saved in browser by the old version' : null,
    openrouter: configRouter || legacyRouter
  };
}

function buildPrompt(question, frameInfo) {
  const where = frameInfo
    ? `It shows a Miro whiteboard zoomed to the frame titled "${frameInfo.title || 'untitled'}". Focus on that frame (the large one in the middle).`
    : 'It is often a Miro whiteboard from a lecture, but could be any web page.';
  const task = question
    ? `The student asks: """${question}"""\nAnswer that directly, using the screenshot as context.`
    : 'Find every distinct question, task or exercise that is visible and solve each one separately.';
  return [
    'You are a patient, accurate tutor. The image is a screenshot of what a student currently sees in their browser.',
    where,
    'Ignore browser and app interface elements (toolbars, menus, zoom buttons, cursors, participant names).',
    task,
    'If there are no questions, give a short useful explanation of the content as one item with question "Summary".',
    'Rules: correctness first. Give short reasoning steps (at most 6) and a clear final answer. For multiple choice, give the letter and the option text.',
    'If something is unreadable or cut off, say so instead of guessing. Reply in the language the question is written in.',
    'Write maths as plain text with Unicode symbols (×, ÷, ², ³, √, π, ≤, ≥, ≠, →, Δ, °). Do not use LaTeX or Markdown.',
    'Return ONLY JSON in this shape: {"items":[{"question":"short question text","answer":"final answer","steps":["step 1","step 2"]}],"summary":""}'
  ].join('\n');
}

async function askAI(imageDataUrl, question, frameInfo) {
  const prompt = buildPrompt(question, frameInfo);
  const keys = await getKeys();
  const problems = [];

  if (keys.gemini) {
    try {
      return await askGemini(keys.gemini, imageDataUrl, prompt, problems);
    } catch (error) {
      problems.push(error.message);
    }
  } else {
    problems.push('No Gemini key found. Put it in config.js (GEMINI_API_KEY) and reload the extension.');
  }

  if (keys.openrouter) {
    try {
      return await askOpenRouter(keys.openrouter, imageDataUrl, prompt);
    } catch (error) {
      problems.push(`OpenRouter backup: ${error.message}`);
    }
  }
  throw new Error(problems.join('\n'));
}

async function askGemini(key, imageDataUrl, prompt, problems) {
  const models = unique([CFG.GEMINI_MODEL || DEFAULT_MODEL, ...(CFG.GEMINI_BACKUP_MODELS || [])]);
  let discovered = false;
  let attempts = 0;
  for (let i = 0; i < models.length || !discovered; i++) {
    if (i >= models.length) {
      // Configured names all failed: ask Google which Flash models this key can actually use.
      discovered = true;
      const extra = await discoverFlashModels(key).catch(() => []);
      models.push(...extra.filter(name => !models.includes(name)));
      if (i >= models.length) break;
    }
    if (attempts >= MAX_GEMINI_ATTEMPTS) break;
    attempts++;
    const model = models[i];
    const outcome = await callGemini(key, model, imageDataUrl, prompt);
    if (outcome.ok) return { ...outcome.result, provider: 'Gemini', model };
    problems.push(`Gemini ${model}: ${outcome.message}`);
    if (outcome.kind === 'auth') throw new Error(outcome.message);
  }
  throw new Error('No Gemini model could answer right now.');
}

async function callGemini(key, model, imageDataUrl, prompt, allowRetry = true) {
  let response;
  try {
    response = await fetchWithTimeout(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { text: prompt },
            { inline_data: { mime_type: 'image/jpeg', data: imageDataUrl.split(',')[1] } }
          ]
        }],
        // Newer Gemini models spend part of this budget on hidden "thinking"; a small limit gives empty answers.
        generationConfig: { maxOutputTokens: 8192, responseMimeType: 'application/json' }
      })
    });
  } catch (error) {
    return { ok: false, kind: 'network', message: error.name === 'AbortError' ? 'timed out after 90 s' : `could not reach Google (${error.message})` };
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = String(data?.error?.message || `HTTP ${response.status}`);
    const status = String(data?.error?.status || '');
    const short = detail.split('\n')[0].slice(0, 220);
    if (/API key not valid|API_KEY_INVALID|expired|leaked|PERMISSION_DENIED|UNAUTHENTICATED/i.test(detail + status) || response.status === 401 || response.status === 403) {
      return { ok: false, kind: 'auth', message: `Google rejected the API key: ${short}. Create a new key at aistudio.google.com/apikey, put it in config.js and reload the extension.` };
    }
    if (response.status === 429) return { ok: false, kind: 'quota', message: `quota or rate limit reached (${short})` };
    if (response.status === 404 || /not found|not supported|unsupported model|is not available/i.test(detail)) {
      return { ok: false, kind: 'notfound', message: 'model not available for this key' };
    }
    if ([500, 502, 503, 504].includes(response.status)) {
      if (allowRetry) {
        await sleep(2500);
        return callGemini(key, model, imageDataUrl, prompt, false);
      }
      return { ok: false, kind: 'overloaded', message: `Google is overloaded or down (${short})` };
    }
    return { ok: false, kind: 'other', message: short };
  }
  const candidate = data.candidates?.[0];
  const text = (candidate?.content?.parts || []).filter(part => !part.thought).map(part => part.text || '').join('').trim();
  if (!text) {
    const reason = candidate?.finishReason || data.promptFeedback?.blockReason || 'empty response';
    return { ok: false, kind: 'empty', message: `returned no answer (${reason})` };
  }
  return { ok: true, result: parseResult(text) };
}

async function discoverFlashModels(key) {
  const { [MODEL_CACHE_KEY]: cache } = await chrome.storage.local.get(MODEL_CACHE_KEY);
  if (cache && cache.time > Date.now() - 12 * 3600 * 1000 && Array.isArray(cache.models)) return cache.models;
  const models = (await listGeminiModels(key))
    .filter(m => m.methods.includes('generateContent') && /flash/i.test(m.name) && !/(image|tts|audio|live|embed|native|robotics)/i.test(m.name))
    .sort((a, b) => scoreModel(b.name) - scoreModel(a.name))
    .map(m => m.name)
    .slice(0, 4);
  await chrome.storage.local.set({ [MODEL_CACHE_KEY]: { time: Date.now(), models } });
  return models;
}

function scoreModel(name) {
  const version = Number(name.match(/gemini-(\d+(?:\.\d+)?)/)?.[1] || 0);
  return version * 10 - (/preview|exp/i.test(name) ? 3 : 0) - (/lite/i.test(name) ? 1 : 0);
}

async function listGeminiModels(key) {
  const response = await fetchWithTimeout(`${GEMINI_BASE}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key } }, 20000);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(data?.error?.message || `HTTP ${response.status}`).split('\n')[0]);
  return (data.models || []).map(m => ({
    name: String(m.name || '').replace(/^models\//, ''),
    methods: m.supportedGenerationMethods || []
  }));
}

async function askOpenRouter(key, imageDataUrl, prompt) {
  let response;
  try {
    response = await fetchWithTimeout('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        'HTTP-Referer': 'https://github.com/miro-ai-tutor',
        'X-Title': 'Miro AI Tutor'
      },
      body: JSON.stringify({
        model: 'openrouter/free',
        messages: [{ role: 'user', content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ] }],
        max_tokens: 4000
      })
    });
  } catch (error) {
    throw new Error(error.name === 'AbortError' ? 'timed out after 90 s' : `could not reach OpenRouter (${error.message})`);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = String(data?.error?.message || `HTTP ${response.status}`).slice(0, 220);
    if (response.status === 401) throw new Error(`key rejected (${detail})`);
    if (response.status === 429) throw new Error(`free limit reached (${detail})`);
    throw new Error(detail);
  }
  const content = data.choices?.[0]?.message?.content;
  const text = (Array.isArray(content) ? content.map(part => part?.text || '').join('') : String(content || '')).trim();
  if (!text) throw new Error('returned no answer (free models are sometimes busy)');
  return { ...parseResult(text), provider: 'OpenRouter (free)', model: data.model || 'openrouter/free' };
}

// ---------------------------------------------------------------------------
// Parsing model output. Never throws: if JSON fails we show the raw text.

function parseResult(text) {
  const parsed = parseJsonLoose(text);
  if (parsed && typeof parsed === 'object') {
    const rawItems = Array.isArray(parsed) ? parsed : (parsed.items || parsed.questions || []);
    const items = (Array.isArray(rawItems) ? rawItems : []).map((item, index) => ({
      question: tidy(item?.question || item?.q || `Question ${index + 1}`),
      answer: tidy(item?.answer || item?.finalAnswer || item?.final_answer || ''),
      steps: (Array.isArray(item?.steps) ? item.steps : []).map(step => tidy(step)).filter(Boolean).slice(0, 8)
    })).filter(item => item.answer || item.steps.length || item.question);
    const summary = tidy(Array.isArray(parsed) ? '' : (parsed.summary || ''));
    if (items.length || summary) return { items, summary };
  }
  return { items: [{ question: 'Answer', answer: tidy(text.replace(/^```\w*\s*|\s*```$/g, '')), steps: [] }], summary: '' };
}

function parseJsonLoose(text) {
  let source = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = source.search(/[[{]/);
  if (start > 0) source = source.slice(start);
  const end = Math.max(source.lastIndexOf('}'), source.lastIndexOf(']'));
  if (end > 0) source = source.slice(0, end + 1);
  try { return JSON.parse(source); } catch { /* try repairing stray backslashes (LaTeX) */ }
  try { return JSON.parse(source.replace(/\\(?!["\\/bfnrtu])/g, '\\\\')); } catch { return null; }
}

const SYMBOLS = {
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', infty: '∞', pi: 'π', theta: 'θ', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ',
  Delta: 'Δ', lambda: 'λ', mu: 'μ', sigma: 'σ', Sigma: 'Σ', omega: 'ω', Omega: 'Ω', rho: 'ρ', phi: 'φ',
  epsilon: 'ε', tau: 'τ', circ: '°', degree: '°', rightarrow: '→', to: '→', Rightarrow: '⇒', leftarrow: '←',
  sum: 'Σ', int: '∫', partial: '∂', cdots: '⋯', ldots: '…', dots: '…', sqrt: '√', angle: '∠', perp: '⊥', parallel: '∥'
};

function tidy(value) {
  let s = String(value ?? '').trim();
  if (!/[\\$\f\x08]/.test(s)) return s;
  // JSON turns "\frac" / "\beta" / "\times" into control characters; restore the backslash.
  s = s.replace(/\f/g, '\\f').replace(/\x08/g, '\\b')
    .replace(/\t(?=(?:imes|heta|ext|au|o\b))/g, '\\t')
    .replace(/\r(?=(?:ight|ho))/g, '\\r');
  s = s.replace(/\$\$?([^$]+?)\$\$?/g, (match, inner) => (/[\\^_{}=]/.test(inner) ? inner : match));
  for (let i = 0; i < 3; i++) {
    s = s.replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)')
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)')
      .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\s*\{([^{}]*)\}/g, '$1')
      .replace(/\\vec\s*\{([^{}]*)\}/g, '$1⃗');
  }
  return s
    .replace(/\\(left|right)\b/g, '')
    .replace(/\\[,;:! ]/g, ' ')
    .replace(/\\([A-Za-z]+)/g, (match, name) => SYMBOLS[name] ?? name)
    .replace(/\^\{([^{}]*)\}/g, '^($1)')
    .replace(/_\{([^{}]*)\}/g, '_$1')
    .trim();
}

// ---------------------------------------------------------------------------
// Diagnostics ("Check setup" button)

async function diagnose(tabId) {
  const keys = await getKeys();
  const report = {
    geminiKeySource: keys.geminiSource,
    hasOpenRouter: Boolean(keys.openrouter),
    configuredModels: unique([CFG.GEMINI_MODEL || DEFAULT_MODEL, ...(CFG.GEMINI_BACKUP_MODELS || [])])
  };
  if (keys.gemini) {
    try {
      const models = await listGeminiModels(keys.gemini); // free: does not use generation quota
      const usable = models.filter(m => m.methods.includes('generateContent')).map(m => m.name);
      report.geminiKeyOk = true;
      report.configuredAvailable = report.configuredModels.map(name => ({ name, available: usable.includes(name) }));
      report.flashModels = usable.filter(name => /flash/i.test(name)).slice(0, 12);
    } catch (error) {
      report.geminiKeyOk = false;
      report.geminiKeyError = error.message;
    }
  }
  if (tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      report.tabIsMiro = isMiroUrl(tab.url);
      if (report.tabIsMiro) report.miro = await runMiroScript(tabId, 0, 'list');
    } catch (error) {
      report.tabError = error.message;
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// Utilities

async function saveHistory(entry) {
  const { [HISTORY_KEY]: history = [] } = await chrome.storage.local.get(HISTORY_KEY);
  history.unshift(entry);
  await chrome.storage.local.set({ [HISTORY_KEY]: history.slice(0, HISTORY_LIMIT) });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function unique(list) {
  return [...new Set(list.map(item => String(item || '').trim()).filter(Boolean))];
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function clock() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
