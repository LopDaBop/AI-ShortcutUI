// Miro AI Tutor — configuration template.
//
// 1. Copy this file to "config.js" in the same folder.
// 2. Paste your Google Gemini API key below.
// 3. Reload the extension in edge://extensions (or chrome://extensions).
//
// Note: config.js is listed in .gitignore so your personal keys are never committed.

self.TUTOR_CONFIG = {
  // Google Gemini API key from https://aistudio.google.com/apikey
  GEMINI_API_KEY: '',

  // Primary Gemini model, followed by fallback models tried automatically if
  // the primary model hits a quota limit, is overloaded, or is unavailable.
  GEMINI_MODEL: 'gemini-3.6-flash',
  GEMINI_BACKUP_MODELS: ['gemini-3.5-flash-lite', 'gemini-2.5-flash'],

  // Optional last-resort backup via OpenRouter (https://openrouter.ai/keys).
  // Uses the "openrouter/free" router (~50 requests/day, 20/min on free accounts).
  // When active, screenshots are sent to OpenRouter and its chosen model provider.
  // Leave empty to send screenshots only to Google Gemini.
  OPENROUTER_API_KEY: ''
};
