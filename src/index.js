const path = require('path');
const os = require('os');
const fs = require('fs');
const { planActions, planActionsFromScreenshot, DEFAULT_MODEL, DEFAULT_API_KEY } = require('./gemini');
const { launchStealthBrowser } = require('./browser');
const { executeActions } = require('./actions');
const logger = require('./logger');
const { Metrics } = require('./metrics');
const AgentState = require('./state');

function parseArgs(argv) {
  const args = {
    prompt: '',
    model: DEFAULT_MODEL,
    headless: process.env.HEADLESS === '1',
    vision: false,
    agentic: true,
    plan: false,
    maxTurns: Number.isFinite(Number(process.env.MAX_TURNS)) ? parseInt(process.env.MAX_TURNS, 10) : 0,
    batchSize: Number.isFinite(Number(process.env.BATCH_SIZE)) ? parseInt(process.env.BATCH_SIZE, 10) : 6,
    scratchpad: process.env.SCRATCHPAD || '',
    clearScratchpad: false,
    // Structured state options
    enableState: process.env.ENABLE_STATE !== '0', // Enabled by default
    stateFile: process.env.STATE_FILE || 'agent-state.json',
    checkpointInterval: parseInt(process.env.CHECKPOINT_INTERVAL || '25', 10),
    reflectionInterval: parseInt(process.env.REFLECTION_INTERVAL || '10', 10),
    resumeState: true
  };
  argv.forEach((arg) => {
    if (arg.startsWith('--prompt=')) args.prompt = arg.split('=').slice(1).join('=');
    else if (arg.startsWith('--model=')) args.model = arg.split('=').slice(1).join('=');
    else if (arg === '--headless') args.headless = true;
    else if (arg === '--vision') args.vision = true;
    else if (arg === '--agentic') args.agentic = true;
    else if (arg === '--plan') args.plan = true;
    else if (arg.startsWith('--max-turns=')) args.maxTurns = parseInt(arg.split('=').slice(1).join('='), 10);
    else if (arg.startsWith('--batch-size=')) args.batchSize = parseInt(arg.split('=').slice(1).join('='), 10);
    else if (arg.startsWith('--scratchpad=')) args.scratchpad = arg.split('=').slice(1).join('=');
    else if (arg === '--clear-scratchpad') args.clearScratchpad = true;
    // Structured state args
    else if (arg === '--no-state') args.enableState = false;
    else if (arg === '--enable-state') args.enableState = true;
    else if (arg.startsWith('--state-file=')) args.stateFile = arg.split('=').slice(1).join('=');
    else if (arg.startsWith('--checkpoint-interval=')) args.checkpointInterval = parseInt(arg.split('=').slice(1).join('='), 10);
    else if (arg.startsWith('--reflection-interval=')) args.reflectionInterval = parseInt(arg.split('=').slice(1).join('='), 10);
    else if (arg === '--no-resume') args.resumeState = false;
  });

  if (args.plan) {
    args.agentic = false;
    args.vision = false;
  } else if (args.vision) {
    args.agentic = false;
  }

  if (!args.prompt) {
    args.prompt = argv.filter((a) => !a.startsWith('--')).join(' ').trim();
  }
  return args;
}

function resolveFileWithinBase(baseDir, file, defaultName) {
  const cwd = baseDir || process.cwd();
  const name = file || defaultName;
  const resolved = path.resolve(cwd, name);
  const prefix = cwd.endsWith(path.sep) ? cwd : cwd + path.sep;
  if (resolved !== cwd && !resolved.startsWith(prefix)) {
    throw new Error(`file must be within ${cwd}`);
  }
  return resolved;
}

function readTail(filePath, maxChars) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const data = fs.readFileSync(filePath, 'utf8');
    if (!data) return '';
    const limit = Number.isFinite(Number(maxChars)) ? Math.max(0, Math.min(20000, Number(maxChars))) : 6000;
    return limit > 0 && data.length > limit ? data.slice(-limit) : data;
  } catch {
    return '';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const {
    prompt, model, headless, vision, agentic, plan, maxTurns, batchSize, scratchpad, clearScratchpad,
    enableState, stateFile, checkpointInterval, reflectionInterval, resumeState
  } = args;

  if (!prompt) {
    console.error('Provide a prompt via --prompt="..." (example: --prompt="find the latest AI news and scroll")');
    process.exit(1);
  }

  const apiKey = process.env.GEMINI_API_KEY || DEFAULT_API_KEY;
  if (!apiKey) {
    logger.error('GEMINI_API_KEY environment variable must be set');
    process.exit(1);
  }

  const userDataDir = path.join(os.homedir(), '.local-chrome', 'gemini-profile');
  const { browser, page } = await launchStealthBrowser({ headless, userDataDir });
  const metrics = new Metrics();

  // Initialize structured state manager
  let stateManager = null;
  if (enableState) {
    stateManager = new AgentState(stateFile, logger);

    if (stateManager.exists() && resumeState) {
      logger.info('Found existing state - resuming task', {
        file: stateFile,
        items: stateManager.state.progress.items_collected,
        goal: stateManager.state.goal
      });
    } else if (!stateManager.exists()) {
      logger.info('Structured state enabled', {
        file: stateFile,
        checkpointInterval
      });
    } else {
      logger.info('Starting fresh (existing state ignored)', { file: stateFile });
      stateManager.clear();
    }
  }

  try {
    const scratchpadName = scratchpad || 'scratchpad.md';
    const runnerOptions = {
      scratchpadFile: scratchpadName,
      scratchpadBaseDir: process.cwd(),
      state: {},
      stateManager,
      checkpointInterval,
      reflectionInterval
    };
    if (clearScratchpad) {
      await executeActions(page, [{ action: 'scratchpad', mode: 'clear', file: scratchpadName }], runnerOptions);
    }

    if (plan) {
      console.log('Planning steps with Gemini...');
      const plan = await planActions(prompt, { apiKey, model });
      console.log(`Goal: ${plan.goal}`);
      plan.steps.forEach((step, i) => console.log(`  ${i + 1}. ${step.action} ${step.selector || step.url || step.text || ''}`));
      await executeActions(page, plan.steps, runnerOptions);
    } else if (agentic || vision) {
      const boundedBatchSize = Number.isFinite(Number(batchSize)) ? Math.max(1, Math.min(50, Number(batchSize))) : 6;
      // Default to 20 turns if not specified to prevent runaway costs
      const boundedMaxTurns = Number.isFinite(Number(maxTurns)) && maxTurns > 0 ? Math.max(1, Number(maxTurns)) : 20;
      logger.info('Agentic vision loop enabled', {
        batchSize: boundedBatchSize,
        maxTurns: boundedMaxTurns,
        unlimited: maxTurns === 0
      });
      if (maxTurns === 0) {
        logger.warn('Turn limit disabled - can incur high API costs');
      }

      const history = [];
      let turn = 1;
      let consecutiveErrors = 0;
      const maxConsecutiveErrors = 3;
      const unlimitedTurns = maxTurns === 0;

      // Loop detection: track action patterns
      const recentActionPatterns = [];
      const maxPatternHistory = 10;

      function detectLoop() {
        if (recentActionPatterns.length < 4) return false;

        // Look for repeated patterns in last 6 turns
        const recent = recentActionPatterns.slice(-6);
        const patternStr = recent.join('|');

        // Check if the same 2-action pattern repeats 3 times
        for (let i = 0; i < recent.length - 5; i++) {
          const pattern = `${recent[i]}|${recent[i + 1]}`;
          let count = 0;
          for (let j = i; j < recent.length - 1; j++) {
            const current = `${recent[j]}|${recent[j + 1]}`;
            if (current === pattern) count++;
          }
          if (count >= 3) return true;
        }

        return false;
      }

      while (unlimitedTurns || turn <= boundedMaxTurns) {
        metrics.recordTurn();

        // Warn when approaching turn limit
        if (!unlimitedTurns && turn === boundedMaxTurns - 2) {
          logger.warn('Approaching turn limit', { turn, maxTurns: boundedMaxTurns });
        }

        // Stop if too many consecutive errors
        if (consecutiveErrors >= maxConsecutiveErrors) {
          logger.error('Too many consecutive errors - stopping', {
            consecutiveErrors,
            maxConsecutiveErrors
          });
          break;
        }

        // Detect infinite loops
        if (detectLoop()) {
          logger.warn('Infinite loop detected - stopping', {
            recentPatterns: recentActionPatterns.slice(-6),
            message: 'The agent is repeating the same actions. Consider refining the prompt or task.'
          });
          break;
        }

        try {
          const viewport = page.viewport?.() || null;
          const screenshotType = process.env.VISION_SCREENSHOT_TYPE || 'jpeg';
          // Lower default quality to 60 to reduce token usage (was 70)
          const screenshotQuality = parseInt(process.env.VISION_JPEG_QUALITY || '60', 10);
          // Optimize screenshot size by default (use only visible viewport, not full page)
          const screenshotBuf = await page.screenshot(
            screenshotType === 'png'
              ? { type: 'png', fullPage: false, optimizeForSpeed: true }
              : { type: 'jpeg', quality: screenshotQuality, fullPage: false, optimizeForSpeed: true }
          );

          metrics.recordScreenshot(screenshotBuf.length);
          logger.debug('Screenshot captured', {
            type: screenshotType,
            quality: screenshotQuality,
            size: screenshotBuf.length,
            viewport: viewport ? `${viewport.width}x${viewport.height}` : 'unknown'
          });

          if (process.env.SAVE_VISION_SCREENSHOTS === '1') {
            const ext = screenshotType === 'png' ? 'png' : 'jpg';
            const filename = `vision-turn-${turn}-${Date.now()}.${ext}`;
            const outPath = path.join(process.cwd(), filename);
            fs.writeFileSync(outPath, screenshotBuf);
            console.log(`Saved vision screenshot -> ${outPath}`);
          }

          const scratchpadPath = resolveFileWithinBase(process.cwd(), scratchpadName, 'scratchpad.md');
          const scratchpadText = readTail(scratchpadPath, process.env.SCRATCHPAD_CONTEXT_CHARS || 6000);

          // Inject state summary if available
          const stateSummary = stateManager ? stateManager.getSummaryText() : null;

          // Add reflection prompt every N turns
          const shouldReflect = reflectionInterval > 0 && turn % reflectionInterval === 0 && turn > 0;

          console.log(`Planning (turn ${turn})...`);
          const apiStartTime = Date.now();
          const plan = await planActionsFromScreenshot(
            prompt,
            {
              screenshotBase64: screenshotBuf.toString('base64'),
              screenshotMimeType: screenshotType === 'png' ? 'image/png' : 'image/jpeg',
              url: page.url(),
              viewport,
              history,
              scratchpadText,
              scratchpadFile: scratchpadName,
              stateSummary,
              shouldReflect,
              turn
            },
            { apiKey, model, maxSteps: boundedBatchSize }
          );
          metrics.recordApiCall(Date.now() - apiStartTime);

          const steps = Array.isArray(plan.steps) && plan.steps.length ? plan.steps : [{ action: 'done' }];
          steps.forEach((step, i) => console.log(`  ${i + 1}. ${step.action} ${step.selector || step.url || step.text || ''}`.trim()));

          // Track action patterns for loop detection
          const turnPattern = steps.map(s => s.action).join(',');
          recentActionPatterns.push(turnPattern);
          if (recentActionPatterns.length > maxPatternHistory) {
            recentActionPatterns.shift();
          }

          await executeActions(page, steps, {
            ...runnerOptions,
            onStepComplete: ({ step, url }) => {
              metrics.recordAction();
              history.push({
                action: step.action,
                detail: step.selector || step.url || step.text || step.note || '',
                url
              });
            },
            onStepError: ({ step, error }) => {
              metrics.recordError();
              logger.error('Action failed', {
                action: step.action,
                error: error.message
              });
            }
          });

          // Reset consecutive errors on success
          consecutiveErrors = 0;

          if (steps.some((s) => s?.action === 'done')) {
            metrics.markCompleted();
            break;
          }
        } catch (turnError) {
          consecutiveErrors++;
          metrics.recordError();
          logger.error(`Turn ${turn} failed`, {
            error: turnError.message,
            consecutiveErrors,
            willRetry: consecutiveErrors < maxConsecutiveErrors
          });

          // If we've hit the error limit, the loop will break on next iteration
          // Otherwise, continue to next turn
          if (consecutiveErrors >= maxConsecutiveErrors) {
            continue;
          }
        }

        turn += 1;
      }

      // Check if we hit the turn limit
      if (!unlimitedTurns && turn > boundedMaxTurns) {
        logger.warn('Reached turn limit - task may be incomplete', {
          maxTurns: boundedMaxTurns,
          message: 'Increase MAX_TURNS if more iterations are needed'
        });
      }
    } else {
      throw new Error('Invalid mode selection');
    }

    // Print metrics summary
    if (process.env.SHOW_METRICS !== '0') {
      metrics.printSummary();
    }

    if (process.env.PERSIST_BROWSER !== '1') {
      await browser.close();
    }
  } catch (err) {
    logger.error('Run failed', { error: err.message, stack: err.stack });

    // Print metrics even on error
    if (process.env.SHOW_METRICS !== '0') {
      metrics.printSummary();
    }

    await browser.close();
    process.exit(1);
  }
}

main();
