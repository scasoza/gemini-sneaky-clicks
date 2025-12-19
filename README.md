# Gemini Browser Agent

A small Node.js utility that lets a Gemini model (Flash or Pro) plan actions and drive a stealthy Puppeteer browser so automation is harder to detect. It uses `puppeteer-extra` + the stealth plugin, random realistic user agents, real user data directory, and human-like delays.

## Setup
1. Install dependencies:
   ```bash
   cd gemini-browser-agent
   npm install
   ```
2. (Optional) Override the built-in Gemini key/model:
   ```bash
   export GEMINI_API_KEY="your-key"          # default baked-in key is used otherwise
   export GEMINI_MODEL="gemini-3-flash-preview" # defaults to gemini-3-flash-preview; no automatic fallback
   ```

## Run
```bash
cd gemini-browser-agent
node src/index.js --prompt="open a news site, search AI, scroll a bit"
```

Flags / env:
- `--model=` to pick model (defaults to `gemini-3-flash-preview`; if unavailable you must override explicitly, no auto-fallback).
- Default mode is `--agentic`: screenshot → batch of steps → act → repeat until `done`.
- `--plan` to use the old one-shot “preplanned steps” mode (no screenshots).
- `--vision` is an alias for the same screenshot-driven loop.
- `--batch-size=` (or `BATCH_SIZE`) to control how many actions the model can return per screenshot (default: 6).
- `--max-turns=` (or `MAX_TURNS`) to cap replanning turns (default: unlimited when unset/0).
- `--scratchpad=` (or `SCRATCHPAD`) to set the scratchpad file (default: `scratchpad.md` in the current directory). The model receives the scratchpad tail as context each turn.
- `--clear-scratchpad` to empty the scratchpad before starting.
- (Vision) `SAVE_VISION_SCREENSHOTS=1` to write each turn’s screenshot to the current directory.
- (Vision) `VISION_SCREENSHOT_TYPE=png` (default is `jpeg`) and `VISION_JPEG_QUALITY=70`.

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

## Notes
- Keep prompts specific so the model picks stable selectors (e.g., mention visible text or aria labels).
- You can edit `src/gemini.js` to expand the action schema or change the system prompt.
- If you want to use an existing Chrome install, set `PUPPETEER_EXECUTABLE_PATH` in your shell and pass it into `launchStealthBrowser`.
