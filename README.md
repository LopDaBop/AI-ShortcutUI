# 🎓 Miro AI Tutor

A lightweight Manifest V3 browser extension for **Microsoft Edge** and **Google Chrome** that reads questions from your screen—such as lecture slides on a shared Miro whiteboard—and displays step-by-step solutions in **private, board-pinned overlays** that only you can see.

> **100% Private Overlays:** Answers are rendered inside a local Shadow DOM layer in your own browser tab. Nothing is ever added to or modified on the shared Miro board.

---

## Features

- **📸 Snapshot Screen & Answer (`Alt+Shift+S`):** Captures the visible tab and solves every distinct question on screen. Works on Miro boards and any standard webpage.
- **🎯 Analyze Specific Miro Frame:** Enter a frame number (e.g., `5`) to automatically pan your own viewport to that frame, wait for it to render, and solve it.
- **📌 Board-Pinned Floating Cards:**
  - Cards track Miro's pan and zoom in real time, so answers scroll off-screen with their slide and return in the exact spot when you pan back.
  - Drag cards anywhere on the board to reposition them, resize them, collapse/expand (`–`), copy the answer, or toggle **📌 Pin / Unpin** to float a card fixed on your screen.
  - Keep multiple answer cards open simultaneously (up to 30).
- **💬 Optional Custom Prompt:** Ask a follow-up or narrow down what to solve (e.g., *"explain step 3"* or *"only solve question 2b"*).
- **🔁 Automatic Model Fallback:** Automatically falls back across Gemini Flash models if a model hits a rate/quota limit or is unavailable, with optional OpenRouter free-router backup.
- **🕒 Recent Answers & Setup Diagnostics:** Re-open recent answers from the popup, or click **Check setup** to verify your API key and Miro frame access without using any AI quota.

---

## Setup & Installation

### 1. Configure your API key

1. Copy [`config.example.js`](config.example.js) to `config.js` in the project root.
2. Get a free API key from [Google AI Studio](https://aistudio.google.com/apikey) and paste it into `GEMINI_API_KEY`:
   ```js
   GEMINI_API_KEY: 'your-gemini-api-key-here',
   ```
3. *(Optional)* Add an [OpenRouter API key](https://openrouter.ai/keys) to `OPENROUTER_API_KEY` as a last-resort backup.

> `config.js` is listed in `.gitignore` so your keys are never committed to Git.

### 2. Load the extension in Edge or Chrome

1. Open `edge://extensions` (or `chrome://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this `miro-ai-tutor` folder.
4. Pin **Miro AI Tutor** to your toolbar, open your Miro board (refresh with `F5` if it was already open), and click **Check setup** in the popup to confirm everything is ready.

---

## How to Use

| Action | How it works |
|---|---|
| **Snapshot screen & answer** | Click the primary button in the popup (or press `Alt+Shift+S`) to analyze whatever is currently visible in the active tab. |
| **Go & answer (Frame #)** | On a Miro board tab, enter a frame number (`1`, `2`, `3`, …) and click **Go & answer**. Your view moves to that frame before taking the screenshot. |
| **Pin / Unpin (`📌`)** | Highlighted = card moves and zooms with the Miro board. Dimmed = card stays fixed on your screen. |
| **Hide answers on page** | Clears all active overlay cards from the current tab (saved answers remain under **Recent answers** in the popup). |

### How Frame Numbering Works

1. **Title match first:** If a single frame's title starts with the requested number (e.g. `Frame 5`, `5. Kinematics`, or `Slide 5`), that frame is selected.
2. **Layout order fallback:** Otherwise, frames are ordered in reading order—rows from top to bottom, then left to right within each row.

Click **Check setup** in the popup on a Miro board to see the exact numbered list of detected frames.

> **Note:** Frame-number navigation relies on Miro exposing `window.miro.board` on the page. If a specific board restricts SDK access, **Snapshot screen & answer** still works normally—just scroll to the frame and press Snapshot.

---

## AI Providers, Limits & Privacy

- **Google Gemini (Primary):** Screenshots and prompts are sent to Google's Gemini API (`gemini-3.6-flash` by default, with fallback to `gemini-3.5-flash-lite`, `gemini-2.5-flash`, or auto-discovered Flash models on your key). On the free tier, limits are enforced per model per minute/day (viewable in [AI Studio Rate Limits](https://aistudio.google.com/rate-limit)) and Google may use free-tier inputs to improve its products.
- **OpenRouter (Optional Backup):** Disabled unless `OPENROUTER_API_KEY` is set. Uses the `openrouter/free` vision-capable router (~50 requests/day and 20 requests/minute on free accounts; 1,000/day after purchasing $10 in lifetime credits). **When active, screenshots are sent to OpenRouter and whichever third-party model provider it selects**, which may log or train on free-tier requests.

Nothing runs in the background—requests are only sent when you explicitly trigger an analysis.

---

## Project Structure

```text
miro-ai-tutor/
├── manifest.json       # MV3 extension manifest, permissions, and shortcuts
├── config.example.js   # Template for API keys and model configuration
├── config.js           # Your local keys (git-ignored, created from config.example.js)
├── background.js       # Service worker: capture, Miro SDK bridge, AI fallback, history
├── overlay.js          # Private Shadow DOM cards with board pan/zoom tracking
├── popup.html          # Extension popup UI
├── popup.css           # Popup styles
├── popup.js            # Popup logic, history, and setup diagnostics
├── icons/              # Extension icons (16, 32, 48, 128 px PNG)
├── LICENSE             # MIT License
└── README.md           # Project documentation
```

---

## Troubleshooting

| Issue | Fix |
|---|---|
| **"No API key yet"** | Make sure `config.js` exists (copied from `config.example.js`) with `GEMINI_API_KEY` filled in, then reload the extension. |
| **"Google rejected the API key"** | The key is invalid, expired, or flagged as leaked. Generate a new key in Google AI Studio. |
| **"quota or rate limit reached"** | Free daily/minute quota is exhausted on all configured Flash models. Wait for reset, add an OpenRouter key, or enable billing. |
| **Frame mode unavailable on a board** | Miro didn't expose `window.miro.board` on that tab. Use **Snapshot screen & answer** (`Alt+Shift+S`) instead. |
| **"This page can't be analysed"** | Browser-internal pages (`edge://`, `chrome://`, extension store, new tab) block extensions. Switch to a regular webpage or Miro tab. |
| **Overlay doesn't appear after reloading extension** | Refresh the Miro tab (`F5`) and try again. |
