const path = require('path');
const os = require('os');
const fs = require('fs');
const { planActions, planActionsFromScreenshot, DEFAULT_MODEL, DEFAULT_API_KEY } = require('./gemini');
const { launchStealthBrowser } = require('./browser');
const { executeActions } = require('./actions');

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
    clearScratchpad: false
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
  const { prompt, model, headless, vision, agentic, plan, maxTurns, batchSize, scratchpad, clearScratchpad } = parseArgs(process.argv.slice(2));
  if (!prompt) {
    console.error('Provide a prompt via --prompt="..." (example: --prompt="find the latest AI news and scroll")');
    process.exit(1);
  }

  const apiKey = process.env.GEMINI_API_KEY || DEFAULT_API_KEY;

  const userDataDir = path.join(os.homedir(), '.local-chrome', 'gemini-profile');
  const { browser, page } = await launchStealthBrowser({ headless, userDataDir });

  try {
    const scratchpadName = scratchpad || 'scratchpad.md';
    const runnerOptions = {
      scratchpadFile: scratchpadName,
      scratchpadBaseDir: process.cwd(),
      state: {}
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
      const boundedMaxTurns = Number.isFinite(Number(maxTurns)) ? Math.max(0, Number(maxTurns)) : 0;
      console.log(
        `Agentic vision loop enabled (batch size: ${boundedBatchSize}; ` +
          (boundedMaxTurns > 0 ? `max turns: ${boundedMaxTurns}` : 'no turn limit') +
          ')'
      );

      const history = [];
      let turn = 1;
      while (boundedMaxTurns === 0 || turn <= boundedMaxTurns) {
        const viewport = page.viewport?.() || null;
        const screenshotType = process.env.VISION_SCREENSHOT_TYPE || 'jpeg';
        const screenshotQuality = parseInt(process.env.VISION_JPEG_QUALITY || '70', 10);
        const screenshotBuf = await page.screenshot(
          screenshotType === 'png'
            ? { type: 'png', fullPage: false }
            : { type: 'jpeg', quality: screenshotQuality, fullPage: false }
        );

        if (process.env.SAVE_VISION_SCREENSHOTS === '1') {
          const ext = screenshotType === 'png' ? 'png' : 'jpg';
          const filename = `vision-turn-${turn}-${Date.now()}.${ext}`;
          const outPath = path.join(process.cwd(), filename);
          fs.writeFileSync(outPath, screenshotBuf);
          console.log(`Saved vision screenshot -> ${outPath}`);
        }

        const scratchpadPath = resolveFileWithinBase(process.cwd(), scratchpadName, 'scratchpad.md');
        const scratchpadText = readTail(scratchpadPath, process.env.SCRATCHPAD_CONTEXT_CHARS || 6000);

        console.log(`Planning (turn ${turn})...`);
        const plan = await planActionsFromScreenshot(
          prompt,
          {
            screenshotBase64: screenshotBuf.toString('base64'),
            screenshotMimeType: screenshotType === 'png' ? 'image/png' : 'image/jpeg',
            url: page.url(),
            viewport,
            history,
            scratchpadText,
            scratchpadFile: scratchpadName
          },
          { apiKey, model, maxSteps: boundedBatchSize }
        );

        const steps = Array.isArray(plan.steps) && plan.steps.length ? plan.steps : [{ action: 'done' }];
        steps.forEach((step, i) => console.log(`  ${i + 1}. ${step.action} ${step.selector || step.url || step.text || ''}`.trim()));

        await executeActions(page, steps, {
          ...runnerOptions,
          onStepComplete: ({ step, url }) => {
            history.push({
              action: step.action,
              detail: step.selector || step.url || step.text || step.note || '',
              url
            });
          }
        });

        if (steps.some((s) => s?.action === 'done')) break;
        turn += 1;
      }
    } else {
      throw new Error('Invalid mode selection');
    }
    if (process.env.PERSIST_BROWSER !== '1') {
      await browser.close();
    }
  } catch (err) {
    console.error('Run failed:', err);
    await browser.close();
  }
}

main();
