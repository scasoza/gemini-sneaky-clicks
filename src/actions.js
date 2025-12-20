const path = require('path');
const readline = require('readline');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function humanPause(min = 200, max = 800) {
  const jitter = Math.floor(Math.random() * (max - min)) + min;
  await delay(jitter);
}

async function promptForEnter(message) {
  if (!process.stdin.isTTY) return;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise((resolve) => rl.question(message, () => resolve()));
  rl.close();
}

function isHeadless(page) {
  try {
    return page.browser().process()?.spawnargs?.some((a) => a.includes('--headless')) || false;
  } catch {
    return false;
  }
}

async function handoffToUser(page, reason) {
  const headless = isHeadless(page);
  console.log('');
  console.log('=== User Control Required ===');
  console.log(`Reason: ${reason}`);
  console.log(`URL: ${page.url()}`);
  if (headless) {
    console.log('Browser is running headless; re-run without `--headless` to complete interactive login.');
  } else {
    try {
      await page.bringToFront();
    } catch {
      // ignore
    }
    await promptForEnter('Take over the browser to log in, then press Enter to continue...');
  }
  console.log('=============================');
  console.log('');
}

async function executeActions(page, steps = [], options = {}) {
  for (const [idx, step] of steps.entries()) {
    const label = describeStep(step, idx, steps.length);
    console.log(label);
    try {
      await runStep(page, step, options);
      await humanPause();
      if (typeof options.onStepComplete === 'function') {
        try {
          await options.onStepComplete({ step, idx, total: steps.length, url: page.url() });
        } catch {
          // ignore hook failures
        }
      }
      if (step.action === 'done') break;
    } catch (err) {
      console.error(`Step ${idx + 1} failed: ${err.message}`);
      if (typeof options.onStepError === 'function') {
        try {
          await options.onStepError({ step, idx, total: steps.length, error: err, url: page.url() });
        } catch {
          // ignore hook failures
        }
      }
      break;
    }
  }
}

function describeStep(step, idx, total) {
  const prefix = `[${idx + 1}/${total}] ${step.action}`;
  if (step.url) return `${prefix} -> ${step.url}`;
  if (step.selector) return `${prefix} -> ${step.selector}`;
  if (step.action === 'clickAt' && step.x != null && step.y != null) return `${prefix} -> (${step.x}, ${step.y})`;
  if (step.action === 'clickBox' && step.box) {
    const b = step.box;
    return `${prefix} -> [${b.x}, ${b.y}, ${b.width}, ${b.height}]`;
  }
  if (step.text) return `${prefix} -> ${step.text.slice(0, 40)}`;
  return prefix;
}

function resolveOutputPath(file, baseDir, defaultName) {
  const cwd = baseDir || process.cwd();
  const name = file || defaultName || 'scratchpad.md';
  const resolved = path.resolve(cwd, name);
  const prefix = cwd.endsWith(path.sep) ? cwd : cwd + path.sep;
  if (resolved !== cwd && !resolved.startsWith(prefix)) {
    throw new Error(`output file must be within ${cwd}`);
  }
  return resolved;
}

function appendLinesToScratchpad(scratchpadPath, lines) {
  const normalized = (lines || [])
    .map((l) => (l == null ? '' : String(l)).trim())
    .filter(Boolean)
    .map((l) => (l.endsWith('\n') ? l : l + '\n'))
    .join('');

  if (!normalized) return;
  require('fs').appendFileSync(scratchpadPath, normalized, 'utf8');
}

async function runStep(page, step, options = {}) {
  switch (step.action) {
    case 'goto':
      if (!step.url) throw new Error('goto step missing url');
      await page.goto(step.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      break;
    case 'click':
      if (!step.selector) throw new Error('click step missing selector');
      await page.waitForSelector(step.selector, { timeout: 20000 });
      await page.click(step.selector, { delay: 50 + Math.random() * 100 });
      break;
    case 'type':
      if (!step.selector) throw new Error('type step missing selector');
      await page.waitForSelector(step.selector, { timeout: 20000 });
      await page.focus(step.selector);
      await page.type(step.selector, step.text || '', { delay: 30 + Math.random() * 70 });
      break;
    case 'waitForSelector':
      if (!step.selector) throw new Error('waitForSelector step missing selector');
      await page.waitForSelector(step.selector, { timeout: parseInt(step.waitFor || '20000', 10) });
      break;
    case 'scroll':
      await page.evaluate(() => {
        const distance = Math.floor(window.innerHeight * 0.8);
        window.scrollBy({ top: distance, behavior: 'smooth' });
      });
      break;
    case 'wait':
      await delay(parseInt(step.waitFor || '2000', 10));
      break;
    case 'screenshot':
      {
        const filename = step.text || `screenshot-${Date.now()}.png`;
        const outPath = path.join(process.cwd(), filename);
        await page.screenshot({ path: outPath, fullPage: true });
        console.log(`Saved screenshot -> ${outPath}`);
      }
      break;
    case 'clickAt':
      {
        const x = Number(step.x);
        const y = Number(step.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('clickAt step missing numeric x/y');
        const button = step.button || 'left';
        const clickCount = Number.isFinite(Number(step.clickCount)) ? Number(step.clickCount) : 1;
        await page.mouse.click(x, y, { button, clickCount, delay: 50 + Math.random() * 100 });
      }
      break;
    case 'clickBox':
      {
        const box = step.box;
        const x = Number(box?.x);
        const y = Number(box?.y);
        const width = Number(box?.width);
        const height = Number(box?.height);
        if (![x, y, width, height].every(Number.isFinite)) throw new Error('clickBox step missing numeric box');
        const cx = x + width / 2;
        const cy = y + height / 2;
        const button = step.button || 'left';
        const clickCount = Number.isFinite(Number(step.clickCount)) ? Number(step.clickCount) : 1;
        await page.mouse.click(cx, cy, { button, clickCount, delay: 50 + Math.random() * 100 });
      }
      break;
    case 'scratchpad':
      {
        const mode = String(step.mode || 'append').toLowerCase();
        const scratchpadPath = resolveOutputPath(step.file || options.scratchpadFile, options.scratchpadBaseDir, 'scratchpad.md');
        if (mode === 'clear') {
          require('fs').writeFileSync(scratchpadPath, '', 'utf8');
          console.log(`Scratchpad cleared -> ${scratchpadPath}`);
          break;
        }

        const content = step.text == null ? '' : String(step.text);
        if (mode === 'overwrite') {
          require('fs').writeFileSync(scratchpadPath, content.endsWith('\n') ? content : content + '\n', 'utf8');
          console.log(`Scratchpad overwritten -> ${scratchpadPath}`);
          break;
        }

        if (mode !== 'append') throw new Error(`scratchpad unknown mode: ${mode}`);
        const toAppend = content.length === 0 ? '' : content.endsWith('\n') ? content : content + '\n';
        require('fs').appendFileSync(scratchpadPath, toAppend, 'utf8');
        console.log(`Scratchpad appended -> ${scratchpadPath}`);
      }
      break;
    case 'writeFile':
      {
        const mode = String(step.mode || 'overwrite').toLowerCase();
        const outPath = resolveOutputPath(step.file, options.scratchpadBaseDir, 'output.txt');
        if (mode === 'clear') {
          require('fs').writeFileSync(outPath, '', 'utf8');
          console.log(`File cleared -> ${outPath}`);
          break;
        }

        const content = step.text == null ? '' : String(step.text);
        if (mode === 'overwrite') {
          require('fs').writeFileSync(outPath, content.endsWith('\n') ? content : content + '\n', 'utf8');
          console.log(`File written -> ${outPath}`);
          break;
        }

        if (mode !== 'append') throw new Error(`writeFile unknown mode: ${mode}`);
        const toAppend = content.length === 0 ? '' : content.endsWith('\n') ? content : content + '\n';
        require('fs').appendFileSync(outPath, toAppend, 'utf8');
        console.log(`File appended -> ${outPath}`);
      }
      break;
    case 'extract':
      {
        if (!step.selector) throw new Error('extract step missing selector');
        const scratchpadPath = resolveOutputPath(step.file || options.scratchpadFile, options.scratchpadBaseDir, 'scratchpad.md');
        const attribute = step.attribute ? String(step.attribute) : null;
        const limit = Number.isFinite(Number(step.limit)) ? Math.max(1, Math.min(200, Number(step.limit))) : 50;
        const maxChars = Number.isFinite(Number(step.maxChars)) ? Math.max(20, Math.min(5000, Number(step.maxChars))) : 500;
        const prefix = step.prefix == null ? '- ' : String(step.prefix);

        const items = await page.evaluate(
          ({ selector, attribute, limit, maxChars }) => {
            const els = Array.from(document.querySelectorAll(selector)).slice(0, limit);
            const out = [];
            for (const el of els) {
              let value = '';
              if (attribute) {
                value = el.getAttribute(attribute) || '';
                if (attribute.toLowerCase() === 'href' && value) {
                  try {
                    value = new URL(value, window.location.href).toString();
                  } catch {
                    // keep as-is
                  }
                }
              } else {
                value = (el.innerText || el.textContent || '').trim();
              }
              value = String(value || '').replace(/\s+/g, ' ').trim();
              if (!value) continue;
              if (value.length > maxChars) value = value.slice(0, maxChars - 1) + '…';
              out.push(value);
            }
            return out;
          },
          { selector: step.selector, attribute, limit, maxChars }
        );

        // Use structured state manager if available, otherwise fall back to in-memory deduplication
        let newItems = 0;
        let duplicates = 0;

        if (options.stateManager && options.stateManager.exists()) {
          // Use structured state for deduplication and tracking
          const results = options.stateManager.addItems(items || []);
          newItems = results.added;
          duplicates = results.duplicates;

          // Also append to scratchpad for backward compatibility
          const unique = items
            .filter((item, idx) => {
              // Check if this was a new item (not a duplicate)
              const hash = options.stateManager.hashItem(item);
              return options.stateManager.state.dedup_hashes.has(hash);
            })
            .slice(-results.added) // Only the items we just added
            .map(item => prefix + String(item));

          if (unique.length > 0) {
            appendLinesToScratchpad(scratchpadPath, unique);
          }

          console.log(`Extracted ${items.length} items: ${newItems} new, ${duplicates} duplicates (Total: ${options.stateManager.state.progress.items_collected})`);

          // Auto-checkpoint if threshold reached
          if (options.stateManager.shouldCheckpoint()) {
            const checkpoint = options.stateManager.checkpoint();
            console.log(`✓ Auto-checkpoint created: ${require('path').basename(checkpoint)}`);
          }
        } else {
          // Fallback to old in-memory deduplication
          const state = (options.state ||= {});
          const seen = (state.extractSeen ||= new Set());
          const unique = [];
          for (const item of items || []) {
            const key = String(item);
            if (seen.has(key)) {
              duplicates++;
              continue;
            }
            seen.add(key);
            newItems++;
            unique.push(prefix + key);
          }

          appendLinesToScratchpad(scratchpadPath, unique);
          console.log(`Extracted ${unique.length} items -> ${scratchpadPath}`);
        }
      }
      break;
    case 'plan':
      {
        // Initialize structured state for long-horizon task
        if (!options.stateManager) {
          console.log('Skipping plan action - structured state is disabled');
          break;
        }

        const goal = step.goal || step.text || 'Complete the task';
        const plan = step.plan || step.phases || [];
        const targetCount = step.target_count || step.items || null;
        const checkpointInterval = step.checkpoint_interval || options.checkpointInterval || 25;

        options.stateManager.init(goal, plan, {
          target_count: targetCount,
          checkpoint_interval: checkpointInterval
        });

        console.log(`Task planned: ${goal}`);
        if (plan.length > 0) {
          console.log(`Phases (${plan.length}):`);
          plan.forEach((phase, i) => console.log(`  ${i + 1}. ${phase}`));
        }
        if (targetCount) {
          console.log(`Target: ${targetCount} items`);
        }
      }
      break;
    case 'checkpoint':
      {
        // Create an explicit checkpoint
        if (!options.stateManager || !options.stateManager.exists()) {
          console.log('Skipping checkpoint - no structured state initialized');
          break;
        }

        const checkpoint = options.stateManager.checkpoint();
        console.log(`✓ Checkpoint created: ${path.basename(checkpoint)}`);
      }
      break;
    case 'exportData':
      {
        // Export collected data to file
        if (!options.stateManager || !options.stateManager.exists()) {
          console.log('Skipping export - no structured state initialized');
          break;
        }

        const outputFile = step.file || step.text || 'collected-data.json';
        const format = step.format || 'json';

        try {
          options.stateManager.exportData(outputFile, format);
          console.log(`✓ Exported ${options.stateManager.state.progress.items_collected} items to ${outputFile}`);
        } catch (error) {
          console.error(`Failed to export data: ${error.message}`);
        }
      }
      break;
    case 'userControl':
      await handoffToUser(page, step.note || step.text || 'User requested control');
      break;
    case 'done':
      // Allows planner loops to terminate early.
      // Auto-export data if state manager has collected items
      if (options.stateManager && options.stateManager.exists()) {
        const itemCount = options.stateManager.state.progress.items_collected;
        if (itemCount > 0) {
          console.log(`\nTask complete! Collected ${itemCount} items.`);
          console.log('Use the exportData action to save results, or access agent-state.json directly.');
        }
      }
      break;
    default:
      console.log(`Skipping unsupported action: ${step.action}`);
  }
}

module.exports = {
  executeActions
};
