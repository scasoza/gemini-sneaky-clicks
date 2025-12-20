// Simple structured logger with levels
const LOG_LEVELS = {
  ERROR: 0,
  WARN: 1,
  INFO: 2,
  DEBUG: 3
};

const LOG_LEVEL_NAMES = {
  0: 'ERROR',
  1: 'WARN',
  2: 'INFO',
  3: 'DEBUG'
};

// Parse log level from environment variable
function getLogLevel() {
  const level = (process.env.LOG_LEVEL || 'INFO').toUpperCase();
  return LOG_LEVELS[level] !== undefined ? LOG_LEVELS[level] : LOG_LEVELS.INFO;
}

const currentLogLevel = getLogLevel();

function formatMessage(level, message, meta = {}) {
  const timestamp = new Date().toISOString();
  const levelName = LOG_LEVEL_NAMES[level];

  // Structured JSON logging if JSON_LOGS is enabled
  if (process.env.JSON_LOGS === '1') {
    return JSON.stringify({
      timestamp,
      level: levelName,
      message,
      ...meta
    });
  }

  // Human-readable logging (default)
  const metaStr = Object.keys(meta).length > 0
    ? ` ${JSON.stringify(meta)}`
    : '';
  return `[${timestamp}] ${levelName}: ${message}${metaStr}`;
}

function log(level, message, meta = {}) {
  if (level > currentLogLevel) return;

  const formatted = formatMessage(level, message, meta);

  // Use stderr for errors and warnings
  if (level <= LOG_LEVELS.WARN) {
    console.error(formatted);
  } else {
    console.log(formatted);
  }
}

module.exports = {
  error: (message, meta) => log(LOG_LEVELS.ERROR, message, meta),
  warn: (message, meta) => log(LOG_LEVELS.WARN, message, meta),
  info: (message, meta) => log(LOG_LEVELS.INFO, message, meta),
  debug: (message, meta) => log(LOG_LEVELS.DEBUG, message, meta),
  LOG_LEVELS
};
