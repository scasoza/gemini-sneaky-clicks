// Simple metrics tracking for agent runs
class Metrics {
  constructor() {
    this.startTime = Date.now();
    this.turns = 0;
    this.actionsExecuted = 0;
    this.apiCalls = 0;
    this.apiCallTimes = [];
    this.screenshotSizes = [];
    this.errors = 0;
    this.completedNormally = false;
  }

  recordTurn() {
    this.turns++;
  }

  recordAction() {
    this.actionsExecuted++;
  }

  recordApiCall(durationMs) {
    this.apiCalls++;
    if (typeof durationMs === 'number') {
      this.apiCallTimes.push(durationMs);
    }
  }

  recordScreenshot(sizeBytes) {
    if (typeof sizeBytes === 'number') {
      this.screenshotSizes.push(sizeBytes);
    }
  }

  recordError() {
    this.errors++;
  }

  markCompleted() {
    this.completedNormally = true;
  }

  getStats() {
    const totalDurationMs = Date.now() - this.startTime;
    const avgApiCallTime = this.apiCallTimes.length > 0
      ? this.apiCallTimes.reduce((a, b) => a + b, 0) / this.apiCallTimes.length
      : 0;
    const totalScreenshotSize = this.screenshotSizes.reduce((a, b) => a + b, 0);
    const avgScreenshotSize = this.screenshotSizes.length > 0
      ? totalScreenshotSize / this.screenshotSizes.length
      : 0;

    return {
      totalDurationSec: (totalDurationMs / 1000).toFixed(2),
      turns: this.turns,
      actionsExecuted: this.actionsExecuted,
      apiCalls: this.apiCalls,
      avgApiCallTimeSec: (avgApiCallTime / 1000).toFixed(2),
      totalScreenshotSizeMB: (totalScreenshotSize / 1024 / 1024).toFixed(2),
      avgScreenshotSizeKB: (avgScreenshotSize / 1024).toFixed(2),
      errors: this.errors,
      completedNormally: this.completedNormally
    };
  }

  printSummary() {
    const stats = this.getStats();
    console.log('\n=== Run Metrics ===');
    console.log(`Duration: ${stats.totalDurationSec}s`);
    console.log(`Turns: ${stats.turns}`);
    console.log(`Actions: ${stats.actionsExecuted}`);
    console.log(`API Calls: ${stats.apiCalls} (avg: ${stats.avgApiCallTimeSec}s)`);
    console.log(`Screenshots: ${this.screenshotSizes.length} (total: ${stats.totalScreenshotSizeMB}MB, avg: ${stats.avgScreenshotSizeKB}KB)`);
    console.log(`Errors: ${stats.errors}`);
    console.log(`Completed: ${stats.completedNormally ? 'Yes' : 'No (reached limit or error)'}`);
    console.log('==================\n');
  }
}

module.exports = { Metrics };
