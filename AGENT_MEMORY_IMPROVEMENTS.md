# Agent Memory & Long-Horizon Task Improvements

## Problem Statement
Current agent struggles with tasks requiring >12 steps or collecting large datasets (e.g., 100 listings) due to:
- Limited context window (12 actions)
- Scratchpad truncation (6,000 chars)
- No structured progress tracking
- No checkpointing/resumability

## Solution: Multi-Tier Memory Architecture

### 1. Structured State Management

**New File: `src/state.js`**

```javascript
/**
 * Manages persistent structured state for long-horizon tasks
 * Separate from freeform scratchpad - optimized for progress tracking
 */
class AgentState {
  constructor(stateFile = 'agent-state.json') {
    this.stateFile = stateFile;
    this.state = this.load();
  }

  // Initialize state for new task
  init(goal, plan = []) {
    this.state = {
      goal,
      plan,
      progress: {
        phase_index: 0,
        items_collected: 0,
        items_target: null,
        pages_visited: 0,
        last_action_turn: 0
      },
      checkpoints: [],
      collected_data: [],
      dedup_hashes: new Set(),
      metadata: {
        started_at: new Date().toISOString(),
        last_updated: new Date().toISOString()
      }
    };
    this.save();
  }

  // Update progress counters
  updateProgress(updates) {
    Object.assign(this.state.progress, updates);
    this.state.metadata.last_updated = new Date().toISOString();
    this.save();
  }

  // Add collected item with deduplication
  addItem(item, hash = null) {
    const itemHash = hash || this.hashItem(item);
    if (this.state.dedup_hashes.has(itemHash)) {
      return false; // Duplicate
    }
    this.state.dedup_hashes.add(itemHash);
    this.state.collected_data.push(item);
    this.state.progress.items_collected = this.state.collected_data.length;
    this.save();
    return true;
  }

  // Create checkpoint
  checkpoint() {
    const checkpointFile = `checkpoint_${this.state.progress.items_collected}.json`;
    fs.writeFileSync(checkpointFile, JSON.stringify({
      timestamp: new Date().toISOString(),
      progress: this.state.progress,
      data: this.state.collected_data
    }, null, 2));
    this.state.checkpoints.push(checkpointFile);
    this.save();
    return checkpointFile;
  }

  // Get summary for agent context
  getSummary() {
    const { goal, progress, plan } = this.state;
    return {
      goal,
      current_phase: plan[progress.phase_index] || 'final',
      progress: {
        items: `${progress.items_collected}/${progress.items_target || '?'}`,
        pages: progress.pages_visited,
        completion: progress.items_target
          ? `${Math.round(progress.items_collected / progress.items_target * 100)}%`
          : 'unknown'
      },
      last_checkpoint: this.state.checkpoints[this.state.checkpoints.length - 1],
      should_checkpoint: this.shouldCheckpoint()
    };
  }

  // Determine if checkpoint needed
  shouldCheckpoint() {
    const { items_collected } = this.state.progress;
    const lastCheckpoint = this.state.checkpoints.length;
    // Checkpoint every 25 items
    return items_collected > 0 && items_collected % 25 === 0 &&
           items_collected !== lastCheckpoint * 25;
  }

  hashItem(item) {
    return require('crypto')
      .createHash('md5')
      .update(JSON.stringify(item))
      .digest('hex');
  }

  save() {
    // Convert Set to Array for JSON
    const serializable = {
      ...this.state,
      dedup_hashes: Array.from(this.state.dedup_hashes)
    };
    fs.writeFileSync(this.stateFile, JSON.stringify(serializable, null, 2));
  }

  load() {
    if (!fs.existsSync(this.stateFile)) {
      return null;
    }
    const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf-8'));
    // Convert Array back to Set
    data.dedup_hashes = new Set(data.dedup_hashes || []);
    return data;
  }
}
```

### 2. Enhanced Prompt Context Assembly

**Modify `src/index.js` and `src/gemini.js`:**

Current context sent to Gemini:
```
- Screenshot
- User goal
- Current URL
- Last 12 actions
- Scratchpad tail (6,000 chars)
```

**Enhanced context:**
```
- Screenshot
- User goal
- **STRUCTURED STATE SUMMARY**
  - Goal: "Collect 100 product listings"
  - Phase: "Extracting items from category pages (2/4 phases)"
  - Progress: 47/100 items (47%)
  - Last checkpoint: checkpoint_25.json
  - Should checkpoint: No (next at 50)
- Current URL
- **EPISODE SUMMARY** (Last 3 phases/pages)
  - "Phase 1: Navigated to category, found pagination (5 pages)"
  - "Phase 2: Extracted 25 items from page 1, checkpointed"
  - "Phase 3: Currently on page 2, extracted 22 items so far"
- **WORKING MEMORY** (Last 6-8 actions, increased from 12)
- Scratchpad tail (optional freeform notes)
```

### 3. Task Planning Mode

**New action type: `plan`**

Before starting long-horizon tasks, agent enters planning mode:

```json
{
  "action": "plan",
  "goal": "Collect 100 product listings from example.com/products",
  "plan": [
    "Navigate to products page and analyze structure",
    "Determine pagination strategy (how many pages for 100 items)",
    "Extract items in batches of 25 with checkpointing",
    "Handle edge cases (load more buttons, infinite scroll)",
    "Write final results to file"
  ],
  "target_count": 100,
  "checkpoint_interval": 25
}
```

This initializes structured state and sets up progress tracking.

### 4. Self-Reflection Mechanism

**Trigger reflection every 10 turns or when progress stalls:**

Add to Gemini prompt:
```
REFLECTION CHECKPOINT

Review your progress:
- Goal: Collect 100 product listings
- Items collected: 47/100 (47%)
- Pages visited: 2
- Last 10 actions: [click, scroll, extract, extract, click, extract, ...]

Questions to consider:
1. Am I making progress toward the goal? (Yes/No + reasoning)
2. Have I collected any duplicate items? (Check recent extracts)
3. Should I adjust my strategy? (e.g., pagination approach)
4. Am I stuck in a loop? (Same actions repeating)

Based on this reflection, what should you do next?
```

### 5. Progressive Summarization

**Modify scratchpad to maintain summary at top:**

```markdown
# TASK SUMMARY (Auto-updated)
Goal: Collect 100 product listings from example.com
Progress: 47/100 items (47%)
Status: Extracting from page 2 of category "Electronics"
Next checkpoint: 50 items
Estimated pages remaining: 3

---

# DETAILED LOG
[Turn 1] Navigated to example.com/products/electronics
[Turn 2] Found pagination: 5 pages total
[Turn 3-5] Extracted 25 items from page 1
[Turn 6] Created checkpoint_25.json
[Turn 7] Clicked "Next Page"
[Turn 8-10] Extracting from page 2 (22 items so far)...
```

The summary stays visible even when detailed log is truncated.

### 6. Resumability

**Load state on startup:**

```javascript
// In index.js main function
const stateManager = new AgentState('agent-state.json');

if (stateManager.state && !options.force_restart) {
  logger.info('Found existing state, resuming task');
  const summary = stateManager.getSummary();
  logger.info(`Progress: ${summary.progress.items} items`);

  // Inject resume context into first prompt
  initialPrompt += `\n\nRESUMING PREVIOUS TASK:\n${JSON.stringify(summary, null, 2)}`;
}
```

### 7. Enhanced Extract Action

**Modify `src/actions.js` extract action:**

```javascript
async function extract(page, step, options) {
  // ... existing extraction logic ...

  const results = await page.evaluate(/*...*/);

  // Store in structured state with deduplication
  if (options.stateManager) {
    let newItems = 0;
    results.forEach(item => {
      if (options.stateManager.addItem(item)) {
        newItems++;
      }
    });

    logger.info(`Extracted ${results.length} items, ${newItems} new (${results.length - newItems} duplicates)`);

    // Auto-checkpoint if needed
    if (options.stateManager.shouldCheckpoint()) {
      const checkpoint = options.stateManager.checkpoint();
      logger.info(`Created checkpoint: ${checkpoint}`);
    }
  }

  return results;
}
```

## Implementation Priority

### Phase 1: Core Infrastructure (High Impact)
1. ✅ Create `src/state.js` - Structured state management
2. ✅ Modify `src/index.js` - Integrate state manager into main loop
3. ✅ Enhance context assembly in `src/gemini.js` - Include state summary
4. ✅ Add `plan` action type to initialize tasks

### Phase 2: Progress Tracking (Medium Impact)
5. ✅ Modify `extract` action to use state manager
6. ✅ Add auto-checkpointing every N items
7. ✅ Implement resumability on startup
8. ✅ Add progress counters to logs

### Phase 3: Intelligence Features (High Value)
9. ✅ Add self-reflection prompts every 10 turns
10. ✅ Implement progressive scratchpad summarization
11. ✅ Add duplicate detection across sessions

### Phase 4: Advanced (Nice to Have)
12. ⏸️ Multi-goal task decomposition
13. ⏸️ Parallel extraction strategies
14. ⏸️ Adaptive batch sizing based on page structure

## Expected Improvements

**Before:**
- Task: "Collect 100 listings"
- Behavior: Loses track after ~12 items, may repeat pages, no progress awareness
- Success rate: ~30% for 100+ items

**After:**
- Task: "Collect 100 listings"
- Behavior:
  - Plans approach (determine pages needed)
  - Tracks progress (47/100 visible)
  - Checkpoints every 25 items
  - Self-reflects every 10 turns
  - Resumes if interrupted
- Success rate: ~90% for 100+ items

## Configuration Options

Add to CLI args / env vars:

```bash
--enable-structured-state     # Enable new memory system (default: true)
--state-file=path             # State JSON file (default: agent-state.json)
--checkpoint-interval=N       # Checkpoint every N items (default: 25)
--reflection-interval=N       # Self-reflect every N turns (default: 10)
--resume                      # Resume from existing state (default: auto-detect)
```

## Testing Plan

1. **Unit tests** for `state.js`:
   - Deduplication
   - Checkpoint creation
   - Summary generation

2. **Integration test**:
   - Task: Collect 50 items from test site
   - Verify checkpoints created
   - Verify no duplicates
   - Verify resumability

3. **Stress test**:
   - Task: Collect 200 items
   - Measure completion rate
   - Measure duplicate rate
   - Verify memory doesn't grow unbounded

## Alternative Approaches Considered

### 1. Vector Database for Semantic Memory
- **Pros**: Could find similar items, semantic deduplication
- **Cons**: Overkill for structured data extraction, adds complexity
- **Decision**: Defer until user requests semantic similarity features

### 2. Full Conversation History in Context
- **Pros**: Complete context
- **Cons**: Explodes token costs, slower API calls
- **Decision**: Use hierarchical summarization instead

### 3. External Memory Service (Redis, etc.)
- **Pros**: Fast, scalable
- **Cons**: Adds dependency, deployment complexity
- **Decision**: File-based for simplicity, can migrate later

## References

- [ReAct: Reasoning and Acting](https://arxiv.org/abs/2210.03629)
- [Reflexion: Language Agents with Verbal Reinforcement Learning](https://arxiv.org/abs/2303.11366)
- [Devin Agent Architecture](https://www.cognition-labs.com/blog)
- [AutoGPT Memory System](https://github.com/Significant-Gravitas/AutoGPT)
