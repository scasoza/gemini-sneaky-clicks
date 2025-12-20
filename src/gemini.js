const { GoogleGenerativeAI } = require('@google/generative-ai');

// API key must be provided via environment variable
const DEFAULT_API_KEY = process.env.GEMINI_API_KEY;
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3-flash-preview';

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    goal: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [
              'goto',
              'click',
              'type',
              'waitForSelector',
              'scroll',
              'wait',
              'screenshot',
              'clickAt',
              'clickBox',
              'extract',
              'scratchpad',
              'writeFile',
              'userControl',
              'done'
            ]
          },
          url: { type: 'string' },
          selector: { type: 'string' },
          text: { type: 'string' },
          waitFor: { type: 'string' },
          note: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          button: { type: 'string' },
          clickCount: { type: 'integer' },
          file: { type: 'string' },
          mode: { type: 'string' },
          attribute: { type: 'string' },
          limit: { type: 'integer' },
          maxChars: { type: 'integer' },
          prefix: { type: 'string' },
          box: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' }
            }
          }
        }
      }
    }
  },
  required: ['steps']
};

// Timeout wrapper with configurable timeout (default 60s)
async function withTimeout(promise, timeoutMs = 60000, errorMessage = 'Operation timed out') {
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(errorMessage)), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId);
  }
}

// Exponential backoff retry logic
async function retryWithBackoff(fn, options = {}) {
  const {
    maxAttempts = 3,
    initialDelayMs = 1000,
    maxDelayMs = 10000,
    backoffMultiplier = 2,
    shouldRetry = (error) => true
  } = options;

  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      // Don't retry if this is the last attempt or if error is not retryable
      if (attempt >= maxAttempts || !shouldRetry(error)) {
        throw error;
      }

      // Calculate delay with exponential backoff
      const delay = Math.min(
        initialDelayMs * Math.pow(backoffMultiplier, attempt - 1),
        maxDelayMs
      );

      console.log(`API call failed (attempt ${attempt}/${maxAttempts}), retrying in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

function getModel(apiKey, modelName) {
  if (!apiKey) {
    throw new Error('Set GEMINI_API_KEY in your environment to plan actions.');
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  return genAI.getGenerativeModel({
    model: modelName || DEFAULT_MODEL,
    safetySettings: [
      { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }
    ]
  });
}

async function planActions(prompt, options = {}) {
  const { apiKey = DEFAULT_API_KEY, model = DEFAULT_MODEL } = options;
  const genModel = getModel(apiKey, model);

  const systemInstruction = {
    parts: [
      {
        text:
          'You are a meticulous browser operator. Given a user goal, output JSON with a short goal field and 3-10 concise steps (no prose) following this schema. ' +
          'Use selectors that are likely to be stable (aria/alt/text). Prefer broad selectors like input[type="search"] or aria labels. ' +
          'Avoid extremely specific CSS. Include waits where helpful. ' +
          'If you reach a login/sign-in/auth/2FA/captcha gate that requires a human to proceed, add a `userControl` step so the user can take over the browser and log in, then continue with the next steps. ' +
          'When the user asks you to write down findings from the page, prefer `extract` steps (selector-based DOM extraction) to capture visible text/links into the scratchpad. ' +
          'Use `scratchpad` steps for memory and intermediate notes (use `text`; optional `file`; optional `mode`: append|overwrite|clear). ' +
          'Use `writeFile` steps to write final outputs to a named file (same fields as scratchpad). ' +
          'Do not use `clickAt`/`clickBox` in this mode (those require a screenshot-driven planning loop). ' +
          'Return strict JSON only (no markdown/code fences). Do not include literal newlines in JSON strings; use \\n if needed.'
      }
    ]
  };

  const thinkingLevel = process.env.THINKING_LEVEL || options.thinkingLevel;
  const baseGenerationConfig = {
    temperature: 0.4,
    maxOutputTokens: 1024,
    responseMimeType: 'application/json',
    responseSchema: RESPONSE_SCHEMA
  };
  if (thinkingLevel) {
    baseGenerationConfig.thinkingConfig = { thinkingLevel };
  }

  const maxAttempts = getMaxPlanAttempts(options);
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptNote =
      attempt > 1
        ? '\nIMPORTANT: Your previous response was invalid or truncated. Return COMPLETE strict JSON now.'
        : '';
    const contents = [
      {
        role: 'user',
        parts: [
          {
            text:
              `User goal: ${prompt}. Return only JSON following the schema: { "goal": string, "steps": Step[] }.` +
              attemptNote
          }
        ]
      }
    ];

    const generationConfig = {
      ...baseGenerationConfig,
      temperature: attempt === 1 ? baseGenerationConfig.temperature : 0,
      maxOutputTokens: Math.max(baseGenerationConfig.maxOutputTokens || 0, attempt === 1 ? 1024 : 2048)
    };

    let result;
    try {
      // Wrap API call with timeout and retry logic
      result = await retryWithBackoff(
        () => withTimeout(
          genModel.generateContent({
            systemInstruction,
            contents,
            generationConfig
          }),
          Number(process.env.GEMINI_TIMEOUT_MS) || 60000,
          'Gemini API call timed out'
        ),
        {
          maxAttempts: 3,
          initialDelayMs: 1000,
          shouldRetry: (error) => {
            // Don't retry 404s (model not found)
            const notFound = error?.status === 404 || /not found/i.test(error?.message || '');
            // Don't retry timeouts (they're already slow)
            const timeout = /timed out/i.test(error?.message || '');
            return !notFound && !timeout;
          }
        }
      );
    } catch (err) {
      const notFound = err?.status === 404 || /not found/i.test(err?.message || '');
      if (notFound) {
        throw new Error(
          `Model "${model}" is not available for generateContent in this API version or project. ` +
            `Verify access to gemini-3-flash (it may be preview/allowlisted) or set GEMINI_MODEL to a supported model.`
        );
      }
      lastError = err;
      if (attempt < maxAttempts) continue;
      throw err;
    }

    const text = extractResponseText(result);
    if (!text) {
      lastError = new Error('Gemini returned an empty response.');
      if (attempt < maxAttempts) continue;
      throw lastError;
    }

    let parsed;
    try {
      parsed = parsePlannerOutput(text);
    } catch (err) {
      lastError = new Error(
        `Failed to parse Gemini response as JSON: ${err.message}. ` +
          `Raw preview: ${formatRawPreview(text)}`
      );
      if (attempt < maxAttempts) continue;
      throw lastError;
    }

    if (!Array.isArray(parsed.steps)) {
      lastError = new Error('Gemini response missing steps array.');
      if (attempt < maxAttempts) continue;
      throw lastError;
    }

    return {
      goal: parsed.goal || prompt,
      steps: parsed.steps.map(normalizeStep).filter(Boolean)
    };
  }

  throw lastError || new Error('Failed to generate a valid plan from Gemini.');
}

async function planActionsFromScreenshot(prompt, context = {}, options = {}) {
  const { apiKey = DEFAULT_API_KEY, model = DEFAULT_MODEL } = options;
  const { screenshotBase64, screenshotMimeType, url, viewport, history, scratchpadText, scratchpadFile, stateSummary, shouldReflect, turn } = context;
  if (!screenshotBase64) throw new Error('planActionsFromScreenshot missing screenshotBase64');
  const mimeType = screenshotMimeType || 'image/png';
  const singleStep = options.singleStep === true;
  const maxSteps = Number.isFinite(Number(options.maxSteps))
    ? Math.max(1, Math.min(50, Number(options.maxSteps)))
    : singleStep
      ? 1
      : 6;
  const maxScratchpadChars = Number.isFinite(Number(options.maxScratchpadChars))
    ? Math.max(50, Math.min(800, Number(options.maxScratchpadChars)))
    : 250;
  const scratchpadContextChars = Number.isFinite(Number(options.scratchpadContextChars))
    ? Math.max(0, Math.min(20000, Number(options.scratchpadContextChars)))
    : Number.isFinite(Number(process.env.SCRATCHPAD_CONTEXT_CHARS))
      ? Math.max(0, Math.min(20000, Number(process.env.SCRATCHPAD_CONTEXT_CHARS)))
      : 6000;

  const genModel = getModel(apiKey, model);

  const historyText =
    Array.isArray(history) && history.length
      ? `\nRecent actions (most recent last):\n${history
          .slice(-12)
          .map((h, i) => {
            const a = h?.action ? String(h.action) : '';
            const d = h?.detail ? String(h.detail) : '';
            const u = h?.url ? String(h.url) : '';
            return `${i + 1}. ${a}${d ? ` ${d}` : ''}${u ? ` (url: ${u})` : ''}`;
          })
          .join('\n')}`
      : '';

  const systemInstruction = {
    parts: [
      {
        text:
          'You are a meticulous browser operator. You will be given a user goal and a browser screenshot. ' +
          (singleStep
            ? 'Decide the single next best action to take to progress toward the goal, following the JSON schema (return exactly 1 step, unless you return `done`). '
            : `Decide the next 1-${maxSteps} actions to take to progress toward the goal, following the JSON schema. `) +
          'If a login/sign-in/auth/2FA/captcha gate requires a human to proceed, output a `userControl` step and stop. ' +
          'For clicking based on the screenshot, you may use `clickAt` (x,y) or `clickBox` (box x,y,width,height). ' +
          'Coordinates must be in screenshot pixels relative to the top-left of the screenshot (0,0). ' +
          '\n\nMEMORY & STATE MANAGEMENT:\n' +
          '- For long-horizon tasks (collecting 50+ items), use `plan` action first to initialize tracking (fields: goal, plan[array], target_count)\n' +
          '- Use `extract` steps to capture DOM text/links - items are automatically deduplicated and tracked\n' +
          '- Progress is tracked automatically (items collected, pages visited, etc.) and shown in TASK STATE SUMMARY\n' +
          '- Checkpoints are created automatically every 25 items (configurable), or use `checkpoint` action explicitly\n' +
          '- Use `exportData` action to save collected data to file (fields: file, format[json/jsonl/csv])\n' +
          `- Use \`scratchpad\` for memory and intermediate notes; keep \`text\` concise (<= ${maxScratchpadChars} chars)\n` +
          '- Use `writeFile` to write final outputs to a named file (same fields as scratchpad)\n' +
          '- Do not enumerate long lists inside `scratchpad`; prefer `extract` + scrolling for many items\n' +
          (viewport ? `\nViewport: ${viewport.width}x${viewport.height}. ` : '') +
          '\nReturn strict JSON only (no markdown/code fences). Do not include literal newlines in JSON strings; use \\n if needed. ' +
          'If the goal is achieved or no further steps are needed, output a single `done` step.'
      }
    ]
  };

  const scratchpadHeader = scratchpadFile ? `\nScratchpad file: ${scratchpadFile}` : '';
  const scratchpadSnippet = scratchpadContextChars > 0 && scratchpadText
    ? `\nScratchpad (tail, for memory):\n${String(scratchpadText).slice(-scratchpadContextChars)}`
    : '';

  const thinkingLevel = process.env.THINKING_LEVEL || options.thinkingLevel;
  const tokenBudget = Math.max(768, Math.min(8192, 512 + maxSteps * 180));
  const baseGenerationConfig = {
    temperature: 0.2,
    maxOutputTokens: singleStep ? Math.min(2048, tokenBudget) : tokenBudget,
    responseMimeType: 'application/json',
    responseSchema: RESPONSE_SCHEMA
  };
  if (thinkingLevel) {
    baseGenerationConfig.thinkingConfig = { thinkingLevel };
  }

  const maxAttempts = getMaxPlanAttempts(options);
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptNote =
      attempt > 1
        ? '\nIMPORTANT: Your previous response was invalid or truncated. Return COMPLETE strict JSON now.'
        : '';

    // Inject structured state summary if available
    const stateSection = stateSummary ? `\n\n${stateSummary}\n` : '';

    // Add reflection prompt periodically
    const reflectionPrompt = shouldReflect ? `

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🤔 REFLECTION CHECKPOINT (Turn ${turn})
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Before proceeding, reflect on your progress:

1. Am I making meaningful progress toward the goal?
2. Have I been repeating the same actions without advancing?
3. Are there any duplicates in my recent extractions?
4. Should I adjust my strategy (e.g., different selectors, pagination approach)?
5. Have I created a checkpoint recently if I'm collecting data?

Based on this reflection, decide your next actions thoughtfully.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
` : '';

    const contents = [
      {
        role: 'user',
        parts: [
          {
            text:
              `User goal: ${prompt}` +
              (url ? `\nCurrent URL: ${url}` : '') +
              stateSection +
              historyText +
              scratchpadHeader +
              scratchpadSnippet +
              reflectionPrompt +
              '\nReturn only JSON.' +
              attemptNote
          },
          { inlineData: { mimeType, data: screenshotBase64 } }
        ]
      }
    ];

    const generationConfig = {
      ...baseGenerationConfig,
      temperature: attempt === 1 ? baseGenerationConfig.temperature : 0,
      maxOutputTokens: Math.max(baseGenerationConfig.maxOutputTokens || 0, attempt === 1 ? baseGenerationConfig.maxOutputTokens : 2048)
    };

    let result;
    try {
      // Wrap API call with timeout and retry logic
      result = await retryWithBackoff(
        () => withTimeout(
          genModel.generateContent({
            systemInstruction,
            contents,
            generationConfig
          }),
          Number(process.env.GEMINI_TIMEOUT_MS) || 60000,
          'Gemini API call timed out'
        ),
        {
          maxAttempts: 3,
          initialDelayMs: 1000,
          shouldRetry: (error) => {
            // Don't retry 404s (model not found)
            const notFound = error?.status === 404 || /not found/i.test(error?.message || '');
            // Don't retry timeouts (they're already slow)
            const timeout = /timed out/i.test(error?.message || '');
            return !notFound && !timeout;
          }
        }
      );
    } catch (err) {
      const notFound = err?.status === 404 || /not found/i.test(err?.message || '');
      if (notFound) {
        throw new Error(
          `Model "${model}" is not available for generateContent in this API version or project. ` +
            `Verify access to gemini-3-flash (it may be preview/allowlisted) or set GEMINI_MODEL to a supported model.`
        );
      }
      lastError = err;
      if (attempt < maxAttempts) continue;
      throw err;
    }

    const text = extractResponseText(result);
    if (!text) {
      lastError = new Error('Gemini returned an empty response.');
      if (attempt < maxAttempts) continue;
      throw lastError;
    }

    let parsed;
    try {
      parsed = parsePlannerOutput(text);
    } catch (err) {
      lastError = new Error(
        `Failed to parse Gemini response as JSON: ${err.message}. ` +
          `Raw preview: ${formatRawPreview(text)}`
      );
      if (attempt < maxAttempts) continue;
      throw lastError;
    }

    if (!Array.isArray(parsed.steps)) {
      lastError = new Error('Gemini response missing steps array.');
      if (attempt < maxAttempts) continue;
      throw lastError;
    }

    return {
      goal: parsed.goal || prompt,
      steps: parsed.steps.map(normalizeStep).filter(Boolean).slice(0, singleStep ? 1 : maxSteps)
    };
  }

  throw lastError || new Error('Failed to generate a valid plan from Gemini.');
}

function parsePlannerOutput(rawText) {
  const stripped = stripCodeFences(rawText);
  const parsed = parsePlannerJsonStrictOrRepair(stripped);
  if (parsed && typeof parsed === 'object') return parsed;

  // Last-resort: extract steps from loose text (bullets, pseudo-json, etc).
  const steps = extractStepsLoosely(stripped);
  if (steps.length) return { steps };

  // Throw a useful error that includes the strict JSON parse failure message.
  return parsePlannerJsonStrictOrRepair(stripped, { mustThrow: true });
}

function parsePlannerJsonStrictOrRepair(rawText, options = {}) {
  const candidates = [];
  if (typeof rawText === 'string') candidates.push(rawText);

  const extracted = extractFirstJsonObject(rawText);
  if (extracted && extracted !== rawText) candidates.push(extracted);

  const repairedCandidates = [];
  for (const c of candidates) repairedCandidates.push(c);
  for (const c of candidates) {
    const repaired = repairJsonLike(c);
    if (repaired && repaired !== c) repairedCandidates.push(repaired);
  }

  for (const candidate of repairedCandidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try next strategy
    }

    const sanitized = sanitizeJsonControlChars(candidate);
    if (sanitized !== candidate) {
      try {
        return JSON.parse(sanitized);
      } catch {
        // keep trying
      }
    }

    const completed = tryCompleteTruncatedJson(sanitized);
    if (completed) {
      try {
        return JSON.parse(completed);
      } catch {
        // keep trying
      }
    }

    const repaired = repairJsonLike(sanitized);
    if (repaired && repaired !== sanitized) {
      try {
        return JSON.parse(repaired);
      } catch {
        // keep trying
      }

      const completedRepaired = tryCompleteTruncatedJson(repaired);
      if (completedRepaired) {
        try {
          return JSON.parse(completedRepaired);
        } catch {
          // keep trying
        }
      }
    }
  }

  if (options.mustThrow) {
    return JSON.parse(rawText);
  }
  return null;
}

function extractResponseText(result) {
  const response = result?.response || result;

  // Prefer joining parts WITHOUT separators. Some responses split tokens across parts;
  // adding '\n' or ' ' can corrupt JSON (e.g., breaking a string literal).
  const parts = response?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const joined = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
    if (joined && joined.trim()) return joined;
  }

  if (typeof response?.text === 'function') {
    try {
      const t = response.text();
      if (t) return t;
    } catch {
      // ignore and continue fallbacks
    }
  }

  const direct =
    response?.candidates?.[0]?.content?.parts?.[0]?.text ||
    response?.candidates?.[0]?.content?.parts?.map((p) => p?.text).filter(Boolean).join('');
  return typeof direct === 'string' ? direct : '';
}

function formatRawPreview(text) {
  const s = typeof text === 'string' ? text : String(text || '');
  const previewMax = 800;
  const preview = s.length > previewMax ? `${s.slice(0, previewMax)}…` : s;
  return JSON.stringify(preview);
}

function getMaxPlanAttempts(options = {}) {
  const fromOptions = Number.isFinite(Number(options.maxRetries)) ? Number(options.maxRetries) : null;
  const fromEnv = Number.isFinite(Number(process.env.GEMINI_JSON_RETRIES)) ? Number(process.env.GEMINI_JSON_RETRIES) : null;
  const retries = fromOptions ?? fromEnv ?? 2;
  const boundedRetries = Math.max(0, Math.min(5, Math.trunc(retries)));
  return boundedRetries + 1;
}

function stripCodeFences(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/^\s*```(?:json|javascript|js)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
}

function repairJsonLike(text) {
  if (typeof text !== 'string') return text;
  let s = text.trim();
  if (!s) return s;

  // Normalize common “smart quotes” to ASCII quotes.
  s = s
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");

  // Remove JS-style comments.
  s = s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  // Remove trailing commas.
  s = s.replace(/,\s*([}\]])/g, '$1');

  // Quote unquoted object keys: { foo: 1 } -> { "foo": 1 }
  s = s.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3');

  // Convert single-quoted strings to double-quoted strings.
  s = s.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, inner) => {
    const unescaped = inner.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    return JSON.stringify(unescaped);
  });

  // Convert backtick strings to JSON strings.
  s = s.replace(/`([^`\\]*(?:\\.[^`\\]*)*)`/g, (_, inner) => {
    const unescaped = inner.replace(/\\`/g, '`').replace(/\\\\/g, '\\');
    return JSON.stringify(unescaped);
  });

  // Python-ish literals.
  s = s.replace(/\bNone\b/g, 'null').replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false');

  return s;
}

function extractStepsLoosely(text) {
  if (typeof text !== 'string') return [];
  const t = text.trim();
  if (!t) return [];

  // Strategy 1: pull out JSON-like objects that contain an action field.
  const steps = [];
  const objectLike = t.match(/\{[\s\S]*?\}/g) || [];
  for (const chunk of objectLike) {
    const action = matchField(chunk, 'action');
    if (!action) continue;
    const step = { action };
    for (const key of ['url', 'selector', 'text', 'waitFor', 'note', 'button', 'mode', 'attribute', 'prefix']) {
      const val = matchField(chunk, key);
      if (val != null) step[key] = val;
    }
    const x = matchNumberField(chunk, 'x');
    const y = matchNumberField(chunk, 'y');
    if (x != null) step.x = x;
    if (y != null) step.y = y;
    const clickCount = matchNumberField(chunk, 'clickCount');
    if (clickCount != null) step.clickCount = clickCount;
    const limit = matchNumberField(chunk, 'limit');
    if (limit != null) step.limit = limit;
    const maxChars = matchNumberField(chunk, 'maxChars');
    if (maxChars != null) step.maxChars = maxChars;
    const box = matchBox(chunk);
    if (box) step.box = box;
    steps.push(step);
  }
  if (steps.length) return steps;

  // Strategy 2: line-based commands like "goto https://..." or "clickAt 120 300".
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const cleaned = line.replace(/^[\-\*\d\.\)\]]+\s*/, '');
    const m1 = cleaned.match(/^(goto)\s+(https?:\/\/\S+)/i);
    if (m1) {
      steps.push({ action: 'goto', url: m1[2] });
      continue;
    }
    const m2 = cleaned.match(/^(scroll)\b/i);
    if (m2) {
      steps.push({ action: 'scroll' });
      continue;
    }
    const m3 = cleaned.match(/^(wait)\s+(\d+)/i);
    if (m3) {
      steps.push({ action: 'wait', waitFor: m3[2] });
      continue;
    }
    const m4 = cleaned.match(/^(clickAt)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/i);
    if (m4) {
      steps.push({ action: 'clickAt', x: Number(m4[2]), y: Number(m4[3]) });
      continue;
    }
    const m5 = cleaned.match(/^(done)\b/i);
    if (m5) {
      steps.push({ action: 'done' });
      continue;
    }
  }

  return steps;
}

function matchField(text, field) {
  const re = new RegExp(`(?:^|[,{\\s])["']?${field}["']?\\s*[:=]\\s*("([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"|'([^'\\\\]*(?:\\\\.[^'\\\\]*)*)'|[^,}\\n]+)`, 'i');
  const m = text.match(re);
  if (!m) return null;
  const raw = m[1] || '';
  if (raw.startsWith('"') && m[2] != null) return safeUnescape(m[2], '"');
  if (raw.startsWith("'") && m[3] != null) return safeUnescape(m[3], "'");
  return raw.trim().replace(/^["']|["']$/g, '');
}

function matchNumberField(text, field) {
  const re = new RegExp(`(?:^|[,{\\s])["']?${field}["']?\\s*[:=]\\s*(-?\\d+(?:\\.\\d+)?)`, 'i');
  const m = text.match(re);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function matchBox(text) {
  const m = text.match(/["']?box["']?\s*[:=]\s*\{([\s\S]*?)\}/i);
  if (!m) return null;
  const chunk = m[1];
  const x = matchNumberField(chunk, 'x');
  const y = matchNumberField(chunk, 'y');
  const width = matchNumberField(chunk, 'width');
  const height = matchNumberField(chunk, 'height');
  if (![x, y, width, height].every((v) => Number.isFinite(Number(v)))) return null;
  return { x, y, width, height };
}

function safeUnescape(s, quote) {
  // This is intentionally conservative: preserve unknown escapes.
  let out = String(s);
  out = out.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
  if (quote === '"') out = out.replace(/\\"/g, '"');
  if (quote === "'") out = out.replace(/\\'/g, "'");
  out = out.replace(/\\\\/g, '\\');
  return out;
}

function extractFirstJsonObject(text) {
  if (typeof text !== 'string') return null;
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first === -1 || last === -1 || last <= first) return null;
  return text.slice(first, last + 1);
}

function sanitizeJsonControlChars(text) {
  if (typeof text !== 'string') return text;
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }

    if (escaped) {
      escaped = false;
      out += ch;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }

    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      continue;
    }

    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }

    out += ch;
  }

  return out;
}

function tryCompleteTruncatedJson(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start === -1) return null;

  const slice = text.slice(start);
  const stack = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{' || ch === '[') {
      stack.push(ch);
      continue;
    }

    if (ch === '}' || ch === ']') {
      const last = stack[stack.length - 1];
      if ((ch === '}' && last === '{') || (ch === ']' && last === '[')) {
        stack.pop();
      }
    }
  }

  if (!inString && stack.length === 0) return null;

  let out = slice;
  if (inString) {
    if (escaped) out += '\\';
    out += '"';
  }

  for (let i = stack.length - 1; i >= 0; i--) {
    out += stack[i] === '{' ? '}' : ']';
  }

  return out;
}

function normalizeStep(step) {
  if (!step || typeof step !== 'object') return null;
  const action = String(step.action || '').trim();
  const clean = {
    action,
    url: step.url,
    selector: step.selector,
    text: step.text,
    waitFor: step.waitFor,
    note: step.note,
    x: step.x,
    y: step.y,
    button: step.button,
    clickCount: step.clickCount,
    file: step.file,
    mode: step.mode,
    attribute: step.attribute,
    limit: step.limit,
    maxChars: step.maxChars,
    prefix: step.prefix,
    box: step.box
  };
  return clean;
}

module.exports = {
  planActions,
  planActionsFromScreenshot,
  DEFAULT_MODEL,
  DEFAULT_API_KEY
};
