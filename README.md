# Gemini Browser Agent

A small Node.js utility that lets a Gemini model (Flash or Pro) plan actions and drive a stealthy Puppeteer browser so automation is harder to detect. It uses `puppeteer-extra` + the stealth plugin, random realistic user agents, real user data directory, and human-like delays.

## Setup
1. Install dependencies:
   ```bash
   cd gemini-browser-agent
   npm install
   ```
2. Set your Gemini API key:
   ```bash
   export GEMINI_API_KEY="your-key"          # REQUIRED - no default key provided
   export GEMINI_MODEL="gemini-3-flash-preview" # defaults to gemini-3-flash-preview
   ```

**Note:** As of the latest version, you must provide your own `GEMINI_API_KEY`. The hardcoded API key has been removed for security.

## Run
```bash
cd gemini-browser-agent
node src/index.js --prompt="open a news site, search AI, scroll a bit"
```

Flags / env:
- `--model=` to pick model (defaults to `gemini-3-flash-preview`; if unavailable you must override explicitly, no auto-fallback).
- Default mode is `--agentic`: screenshot → batch of steps → act → repeat until `done`.
- `--plan` to use the old one-shot "preplanned steps" mode (no screenshots).
- `--vision` is an alias for the same screenshot-driven loop.
- `--batch-size=` (or `BATCH_SIZE`) to control how many actions the model can return per screenshot (default: 6).
- `--max-turns=` (or `MAX_TURNS`) to cap replanning turns (default: 20 to prevent runaway costs; set to 0 for unlimited).
- `--scratchpad=` (or `SCRATCHPAD`) to set the scratchpad file (default: `scratchpad.md` in the current directory). The model receives the scratchpad tail as context each turn.
- `--clear-scratchpad` to empty the scratchpad before starting.
- (Vision) `SAVE_VISION_SCREENSHOTS=1` to write each turn's screenshot to the current directory.
- (Vision) `VISION_SCREENSHOT_TYPE=png` (default is `jpeg`) and `VISION_JPEG_QUALITY=60` (lowered from 70 to reduce token usage).

### Model availability
- Default model is `gemini-3-flash-preview`. If your key/project lacks access (404), set `GEMINI_MODEL` or `--model` to a model you can use; the tool will not auto-switch.

### Model availability
- If `gemini-3-flash` is not accessible in your project/API version, the run will error with a 404; set `GEMINI_MODEL` or `--model` to a supported model in that case. This tool does not auto-switch models.
- `--headless` or `HEADLESS=1` to run headless (default is headful for realism).
- `PERSIST_BROWSER=1` keeps the browser open after steps finish for inspection.

## How it stays low-detect
- Uses `puppeteer-extra-plugin-stealth` and removes `navigator.webdriver`.
- Runs with a persistent user data dir at `~/.local-chrome/gemini-profile` to reuse cookies and fingerprints.
- Randomizes viewport sizes, realistic desktop user agents, accept-language headers, and adds jittered typing/click delays.
- Disables loud automation flags (`--disable-blink-features=AutomationControlled`, infobars, notifications) and uses headful mode by default.

## What the model outputs
Gemini receives the user goal and is forced to return JSON with steps such as `goto`, `click`, `type`, `scroll`, `waitForSelector`, `wait`, `screenshot`, `userControl`. The runner logs each step and performs it with small human-like pauses.

In `--vision` mode, Gemini also receives a screenshot each turn and can output coordinate-based clicks:
- `clickAt` with `x`/`y` (pixels from the top-left of the screenshot/viewport)
- `clickBox` with `box: { x, y, width, height }` (clicks the center)
- `done` to stop the loop
- `scratchpad` to write notes/results to a file (uses `text`; optional `mode`: `append`/`overwrite`/`clear`)
- `writeFile` to write output to a named file (uses `file` + `text`; optional `mode`: `append`/`overwrite`/`clear`)
- `extract` to grab visible DOM text/links into the scratchpad (uses `selector`; optional `attribute` like `href`; optional `limit`)

### User control for logins
- If a login/sign-in/2FA/captcha gate requires human interaction, the model can emit a `userControl` step so you can take over the browser, then press Enter to resume.

## Advanced Features

### Logging and Debugging
- `LOG_LEVEL=DEBUG|INFO|WARN|ERROR` - Set logging verbosity (default: INFO)
- `JSON_LOGS=1` - Enable structured JSON logging for machine parsing
- Debug logs include screenshot sizes, API call timing, and detailed error information

### Metrics and Performance Tracking
- Automatic metrics tracking for all runs
- Metrics include:
  - Total duration and number of turns
  - Actions executed and API calls made
  - Average API call latency
  - Screenshot sizes and counts
  - Error counts and completion status
- Set `SHOW_METRICS=0` to disable metrics summary (enabled by default)

### Error Recovery and Reliability
- **API Timeouts**: Configurable timeout for Gemini API calls (default: 60s)
  - Set `GEMINI_TIMEOUT_MS` to override
- **Automatic Retries**: Failed API calls retry up to 3 times with exponential backoff
- **Consecutive Error Handling**: Agent stops after 3 consecutive turn failures
- **Turn Limit Warnings**: Alerts when approaching configured turn limit

### Loop Detection
- Automatically detects when the agent is stuck in infinite loops
- Tracks action patterns and stops if repeated sequences are detected
- Helps prevent wasted API calls on unachievable tasks

### Cost Controls
- Default turn limit of 20 to prevent runaway API costs (was unlimited)
- Optimized screenshot quality (JPEG quality 60 vs 70) to reduce token usage
- Vision screenshots use viewport-only captures (not full page) for efficiency
- Set `MAX_TURNS=0` to remove limit (use with caution)

## Notes
- Keep prompts specific so the model picks stable selectors (e.g., mention visible text or aria labels).
- You can edit `src/gemini.js` to expand the action schema or change the system prompt.
- If you want to use an existing Chrome install, set `PUPPETEER_EXECUTABLE_PATH` in your shell and pass it into `launchStealthBrowser`.
