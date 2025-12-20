/**
 * Structured State Management for Long-Horizon Tasks
 *
 * Provides persistent, structured state tracking separate from the freeform scratchpad.
 * Enables progress tracking, checkpointing, deduplication, and resumability.
 */

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

class AgentState {
  /**
   * @param {string} stateFile - Path to JSON state file
   * @param {object} logger - Logger instance
   */
  constructor(stateFile = 'agent-state.json', logger = console) {
    this.stateFile = path.resolve(stateFile);
    this.logger = logger;
    this.state = this.load();
  }

  /**
   * Initialize state for a new task
   * @param {string} goal - High-level task goal
   * @param {Array<string>} plan - Array of phase descriptions
   * @param {object} options - Additional options (target_count, checkpoint_interval)
   */
  init(goal, plan = [], options = {}) {
    this.state = {
      goal,
      plan,
      progress: {
        phase_index: 0,
        items_collected: 0,
        items_target: options.target_count || null,
        pages_visited: 0,
        last_action_turn: 0,
        duplicate_count: 0
      },
      checkpoints: [],
      collected_data: [],
      dedup_hashes: new Set(),
      metadata: {
        started_at: new Date().toISOString(),
        last_updated: new Date().toISOString(),
        checkpoint_interval: options.checkpoint_interval || 25
      }
    };
    this.save();
    this.logger.info('Initialized structured state', {
      goal,
      phases: plan.length,
      target: this.state.progress.items_target
    });
  }

  /**
   * Update progress counters
   * @param {object} updates - Key-value pairs to update in progress
   */
  updateProgress(updates) {
    if (!this.state) {
      this.logger.warn('Attempted to update progress on uninitialized state');
      return;
    }
    Object.assign(this.state.progress, updates);
    this.state.metadata.last_updated = new Date().toISOString();
    this.save();
  }

  /**
   * Add collected item with automatic deduplication
   * @param {object|string} item - Item to add
   * @param {string} hash - Optional pre-computed hash
   * @returns {boolean} - True if item was new, false if duplicate
   */
  addItem(item, hash = null) {
    if (!this.state) {
      this.logger.warn('Attempted to add item to uninitialized state');
      return false;
    }

    const itemHash = hash || this.hashItem(item);
    if (this.state.dedup_hashes.has(itemHash)) {
      this.state.progress.duplicate_count++;
      this.save();
      return false; // Duplicate
    }

    this.state.dedup_hashes.add(itemHash);
    this.state.collected_data.push(item);
    this.state.progress.items_collected = this.state.collected_data.length;
    this.state.metadata.last_updated = new Date().toISOString();
    this.save();
    return true; // New item
  }

  /**
   * Add multiple items at once
   * @param {Array} items - Array of items to add
   * @returns {object} - {added: number, duplicates: number}
   */
  addItems(items) {
    if (!this.state) {
      this.logger.warn('Attempted to add items to uninitialized state');
      return { added: 0, duplicates: 0 };
    }

    let added = 0;
    let duplicates = 0;

    items.forEach(item => {
      if (this.addItem(item)) {
        added++;
      } else {
        duplicates++;
      }
    });

    this.logger.info(`Added ${added} new items, ${duplicates} duplicates`, {
      total: this.state.progress.items_collected
    });

    return { added, duplicates };
  }

  /**
   * Create a checkpoint file
   * @returns {string} - Checkpoint filename
   */
  checkpoint() {
    if (!this.state) {
      this.logger.warn('Attempted to checkpoint uninitialized state');
      return null;
    }

    const checkpointFile = path.join(
      path.dirname(this.stateFile),
      `checkpoint_${this.state.progress.items_collected}.json`
    );

    const checkpointData = {
      timestamp: new Date().toISOString(),
      goal: this.state.goal,
      progress: { ...this.state.progress },
      data: this.state.collected_data,
      metadata: {
        total_items: this.state.collected_data.length,
        unique_items: this.state.dedup_hashes.size,
        duplicate_count: this.state.progress.duplicate_count
      }
    };

    fs.writeFileSync(checkpointFile, JSON.stringify(checkpointData, null, 2));
    this.state.checkpoints.push(checkpointFile);
    this.save();

    this.logger.info(`Created checkpoint: ${path.basename(checkpointFile)}`, {
      items: this.state.progress.items_collected
    });

    return checkpointFile;
  }

  /**
   * Get compact summary for agent context
   * @returns {object} - Summary object
   */
  getSummary() {
    if (!this.state) {
      return null;
    }

    const { goal, progress, plan, metadata } = this.state;
    const currentPhase = plan[progress.phase_index] || 'Completing final steps';

    const summary = {
      goal,
      current_phase: currentPhase,
      phase_progress: `${progress.phase_index + 1}/${plan.length || 1}`,
      progress: {
        items: progress.items_target
          ? `${progress.items_collected}/${progress.items_target}`
          : `${progress.items_collected}`,
        pages: progress.pages_visited,
        completion: progress.items_target
          ? `${Math.round((progress.items_collected / progress.items_target) * 100)}%`
          : 'unknown',
        duplicates: progress.duplicate_count
      },
      last_checkpoint: this.state.checkpoints[this.state.checkpoints.length - 1],
      should_checkpoint: this.shouldCheckpoint(),
      time_elapsed: this.getTimeElapsed()
    };

    return summary;
  }

  /**
   * Get formatted summary string for prompt injection
   * @returns {string} - Formatted summary
   */
  getSummaryText() {
    const summary = this.getSummary();
    if (!summary) {
      return '';
    }

    return `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📊 TASK STATE SUMMARY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Goal: ${summary.goal}
Current Phase: ${summary.current_phase} (${summary.phase_progress})

Progress:
  • Items Collected: ${summary.progress.items} (${summary.progress.completion})
  • Pages Visited: ${summary.progress.pages}
  • Duplicates Filtered: ${summary.progress.duplicates}

Checkpointing:
  • Last Checkpoint: ${summary.last_checkpoint ? path.basename(summary.last_checkpoint) : 'None'}
  • Next Checkpoint: ${summary.should_checkpoint ? 'CREATE NOW' : `At ${this.getNextCheckpointCount()} items`}

Time Elapsed: ${summary.time_elapsed}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`.trim();
  }

  /**
   * Determine if a checkpoint should be created
   * @returns {boolean}
   */
  shouldCheckpoint() {
    if (!this.state) return false;

    const { items_collected } = this.state.progress;
    const interval = this.state.metadata.checkpoint_interval;

    if (items_collected === 0) return false;

    // Check if we've hit a checkpoint interval
    if (items_collected % interval !== 0) return false;

    // Check if we haven't already checkpointed this interval
    const lastCheckpointCount = this.state.checkpoints.length * interval;
    return items_collected > lastCheckpointCount;
  }

  /**
   * Get the next checkpoint count
   * @returns {number}
   */
  getNextCheckpointCount() {
    if (!this.state) return 0;

    const interval = this.state.metadata.checkpoint_interval;
    const { items_collected } = this.state.progress;
    return Math.ceil((items_collected + 1) / interval) * interval;
  }

  /**
   * Move to next phase
   */
  nextPhase() {
    if (!this.state) return;

    if (this.state.progress.phase_index < this.state.plan.length - 1) {
      this.state.progress.phase_index++;
      this.save();
      this.logger.info(`Advanced to phase ${this.state.progress.phase_index + 1}/${this.state.plan.length}`);
    }
  }

  /**
   * Get time elapsed since task start
   * @returns {string} - Human-readable duration
   */
  getTimeElapsed() {
    if (!this.state) return '0s';

    const start = new Date(this.state.metadata.started_at);
    const now = new Date();
    const seconds = Math.floor((now - start) / 1000);

    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  }

  /**
   * Hash an item for deduplication
   * @param {any} item - Item to hash
   * @returns {string} - MD5 hash
   */
  hashItem(item) {
    const normalized = typeof item === 'string' ? item : JSON.stringify(item);
    return crypto.createHash('md5').update(normalized).digest('hex');
  }

  /**
   * Save state to disk
   */
  save() {
    if (!this.state) return;

    try {
      // Convert Set to Array for JSON serialization
      const serializable = {
        ...this.state,
        dedup_hashes: Array.from(this.state.dedup_hashes)
      };

      fs.writeFileSync(this.stateFile, JSON.stringify(serializable, null, 2));
    } catch (error) {
      this.logger.error('Failed to save state', { error: error.message });
    }
  }

  /**
   * Load state from disk
   * @returns {object|null} - State object or null if doesn't exist
   */
  load() {
    if (!fs.existsSync(this.stateFile)) {
      return null;
    }

    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf-8'));
      // Convert Array back to Set
      data.dedup_hashes = new Set(data.dedup_hashes || []);
      this.logger.info('Loaded existing state', {
        items: data.progress?.items_collected || 0,
        goal: data.goal
      });
      return data;
    } catch (error) {
      this.logger.error('Failed to load state', { error: error.message });
      return null;
    }
  }

  /**
   * Check if state exists (task in progress)
   * @returns {boolean}
   */
  exists() {
    return this.state !== null;
  }

  /**
   * Clear state and delete file
   */
  clear() {
    this.state = null;
    if (fs.existsSync(this.stateFile)) {
      fs.unlinkSync(this.stateFile);
      this.logger.info('Cleared state file');
    }
  }

  /**
   * Export collected data to file
   * @param {string} outputFile - Path to output file
   * @param {string} format - Format (json, jsonl, csv)
   */
  exportData(outputFile, format = 'json') {
    if (!this.state || this.state.collected_data.length === 0) {
      this.logger.warn('No data to export');
      return;
    }

    const outputPath = path.resolve(outputFile);

    try {
      switch (format.toLowerCase()) {
        case 'json':
          fs.writeFileSync(
            outputPath,
            JSON.stringify(this.state.collected_data, null, 2)
          );
          break;

        case 'jsonl':
          const jsonl = this.state.collected_data
            .map(item => JSON.stringify(item))
            .join('\n');
          fs.writeFileSync(outputPath, jsonl);
          break;

        case 'csv':
          // Simple CSV export (assumes objects with consistent keys)
          if (this.state.collected_data.length > 0 && typeof this.state.collected_data[0] === 'object') {
            const keys = Object.keys(this.state.collected_data[0]);
            const header = keys.join(',');
            const rows = this.state.collected_data.map(item =>
              keys.map(key => JSON.stringify(item[key] || '')).join(',')
            );
            fs.writeFileSync(outputPath, [header, ...rows].join('\n'));
          } else {
            fs.writeFileSync(
              outputPath,
              this.state.collected_data.join('\n')
            );
          }
          break;

        default:
          throw new Error(`Unsupported format: ${format}`);
      }

      this.logger.info(`Exported ${this.state.collected_data.length} items to ${outputPath}`, {
        format
      });
    } catch (error) {
      this.logger.error('Failed to export data', {
        error: error.message,
        file: outputPath
      });
      throw error;
    }
  }
}

module.exports = AgentState;
