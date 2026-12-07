const $ = id => document.getElementById(id);

document.addEventListener('DOMContentLoaded', () => {
  $('question').value = localStorage.getItem('question') || '';
  $('frameNumber').value = localStorage.getItem('frameNumber') || '';
  $('question').addEventListener('input', () => localStorage.setItem('question', $('question').value));
  $('frameNumber').addEventListener('input', () => localStorage.setItem('frameNumber', $('frameNumber').value));
  $('frameNumber').addEventListener('keydown', event => { if (event.key === 'Enter') $('frameBtn').click(); });

  $('snapshotBtn').addEventListener('click', () => analyse('SNAPSHOT'));
  $('frameBtn').addEventListener('click', () => analyse('FRAME'));
  $('clearBtn').addEventListener('click', clearOverlays);
  $('diagBtn').addEventListener('click', runDiagnostics);
  $('clearHistoryBtn').addEventListener('click', async () => {
    await send({ type: 'CLEAR_HISTORY' });
    refreshStatus();
  });
  refreshStatus();
});

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response) throw new Error('No response from the extension. Reload it in edge://extensions.');
  if (response.error) throw new Error(response.error);
  return response;
}

async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active tab.');
  return tab;
}

function isMiro(url = '') {
  try {
    const host = new URL(url).hostname;
    return host === 'miro.com' || host.endsWith('.miro.com');
  } catch {
    return false;
  }
}

function showMessage(text, kind = 'info') {
  const box = $('message');
  box.textContent = text;
  box.className = `message ${kind}`;
  box.hidden = !text;
}

async function refreshStatus() {
  try {
    const [status, tab] = await Promise.all([send({ type: 'STATUS' }), currentTab().catch(() => null)]);
    const statusBox = $('status');
    if (!status.geminiKeySource) {
      statusBox.textContent = status.hasOpenRouter
        ? 'No Gemini key in config.js. Only the OpenRouter backup will be used.'
        : 'No API key yet. Add GEMINI_API_KEY in config.js, then reload the extension.';
      statusBox.className = 'status warn';
    } else {
      const page = tab && isMiro(tab.url) ? 'Miro board detected.' : 'Not a Miro tab: Snapshot still works, frame numbers need Miro.';
      statusBox.textContent = `Ready · ${status.model}${status.hasOpenRouter ? ' + OpenRouter backup' : ''}. ${page}`;
      statusBox.className = 'status ok';
    }
    if (status.busy) setBusy(true, 'Working on a previous request…');

    const history = status.history || [];
    $('historySection').hidden = !history.length;
    $('history').replaceChildren(...history.map(item => {
      const button = document.createElement('button');
      button.className = 'hist';
      button.title = 'Show this answer on the page again';
      const name = document.createElement('span');
      name.textContent = item.title;
      const time = document.createElement('span');
      time.textContent = new Date(item.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      button.append(name, time);
      button.addEventListener('click', async () => {
        try {
          const tab = await currentTab();
          await send({ type: 'SHOW_HISTORY', tabId: tab.id, id: item.id });
          showMessage('Shown on the page.', 'ok');
        } catch (error) {
          showMessage(error.message, 'err');
        }
      });
      return button;
    }));
  } catch (error) {
    $('status').textContent = `Extension error: ${error.message}`;
    $('status').className = 'status warn';
  }
}

function setBusy(isBusy, text) {
  $('snapshotBtn').disabled = isBusy;
  $('frameBtn').disabled = isBusy;
  if (isBusy && text) showMessage(text, 'info');
}

async function analyse(type) {
  const question = $('question').value.trim();
  const message = { type, question };
  if (type === 'FRAME') {
    const frameNumber = Number($('frameNumber').value);
    if (!Number.isInteger(frameNumber) || frameNumber < 1) {
      showMessage('Type a frame number (1, 2, 3 …) first.', 'err');
      $('frameNumber').focus();
      return;
    }
    message.frameNumber = frameNumber;
  }
  setBusy(true, type === 'FRAME' ? `Going to frame ${message.frameNumber}…` : 'Taking screenshot…');
  try {
    const tab = await currentTab();
    message.tabId = tab.id;
    const result = await send(message);
    const n = result.count;
    showMessage(`Done: ${result.title}. ${n} item${n === 1 ? '' : 's'} answered by ${result.provider} (${result.model}). The answer is on the page.`, 'ok');
    refreshStatus();
  } catch (error) {
    showMessage(error.message, 'err');
  } finally {
    setBusy(false);
  }
}

async function clearOverlays() {
  try {
    const tab = await currentTab();
    await send({ type: 'CLEAR', tabId: tab.id });
    showMessage('Answers hidden.', 'ok');
  } catch (error) {
    showMessage(error.message, 'err');
  }
}

async function runDiagnostics() {
  const box = $('diag');
  box.hidden = false;
  box.textContent = 'Checking… (this does not use any AI quota)';
  try {
    const tab = await currentTab();
    const r = await send({ type: 'DIAGNOSE', tabId: tab.id });
    const lines = [];
    lines.push(`Gemini key: ${r.geminiKeySource ? `found (${r.geminiKeySource})` : 'MISSING - add it to config.js'}`);
    if (r.geminiKeySource) {
      if (r.geminiKeyOk) {
        lines.push('Gemini key works: yes');
        for (const m of r.configuredAvailable || []) lines.push(`  ${m.available ? '✓' : '✗'} ${m.name}${m.available ? '' : ' (not available to this key)'}`);
        if (r.flashModels?.length) lines.push(`  Flash models on this key: ${r.flashModels.join(', ')}`);
      } else {
        lines.push(`Gemini key works: NO - ${r.geminiKeyError}`);
      }
    }
    lines.push(`OpenRouter backup: ${r.hasOpenRouter ? 'key set' : 'not set (optional)'}`);
    if (r.tabError) lines.push(`Tab: ${r.tabError}`);
    else if (!r.tabIsMiro) lines.push('Tab: not a Miro board (frame numbers unavailable here)');
    else if (r.miro?.sdk) {
      if (r.miro.error) lines.push(`Miro frames: SDK found but failed - ${r.miro.error}`);
      else {
        lines.push(`Miro frames: ✓ ${r.miro.count} frame(s) readable`);
        for (const f of r.miro.list || []) {
          lines.push(`  #${f.position}  ${f.title || '(untitled)'}${f.titleNumber != null ? `  → typing ${f.titleNumber} picks this by title` : ''}`);
        }
      }
    } else {
      lines.push('Miro frames: ✗ not accessible on this page');
      lines.push(`  (window.miro is ${r.miro?.miroType || 'unknown'}${r.miro?.injectError ? `; ${r.miro.injectError}` : ''})`);
      lines.push('  Frame-number mode cannot work here. Snapshot still works.');
    }
    box.textContent = lines.join('\n');
  } catch (error) {
    box.textContent = `Check failed: ${error.message}`;
  }
}
