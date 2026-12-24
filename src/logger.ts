/**
 * Supported log levels in ascending verbosity order.
 */
export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;

/**
 * Valid log level value.
 */
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Supported output formats for log records.
 */
export const LOG_FORMATS = ["json", "pretty"] as const;

/**
 * Valid log format value.
 */
export type LogFormat = (typeof LOG_FORMATS)[number];

/**
 * Structured log record passed to a logger.
 */
export type LogEntry = Record<string, unknown> & { level?: string };

/**
 * Writes one structured log entry.
 */
export type Logger = (entry: LogEntry) => void;

const PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

/**
 * Checks whether a value is a supported log level.
 *
 * @param value - String to check.
 * @returns `true` when the value is a valid log level.
 */
export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * Checks whether a value is a supported log format.
 *
 * @param value - String to check.
 * @returns `true` when the value is a valid log format.
 */
export function isLogFormat(value: string): value is LogFormat {
  return (LOG_FORMATS as readonly string[]).includes(value);
}

/**
 * Converts an unknown level value to a valid log level.
 *
 * @param value - Raw level value from a log entry.
 * @returns A valid log level; defaults to `"info"`.
 */
function normalizeEntryLevel(value: unknown): LogLevel {
  return typeof value === "string" && isLogLevel(value) ? value : "info";
}

/**
 * Creates a logger that writes records at or above the given level.
 *
 * @param level - Minimum log level to emit.
 * @param format - Output format for each log record.
 * @returns A logger function that writes to standard error.
 */
export function createLogger(level: LogLevel, format: LogFormat): Logger {
  return (entry: LogEntry): void => {
    const entryLevel = normalizeEntryLevel(entry.level);
    if (PRIORITY[entryLevel] > PRIORITY[level]) {
      return;
    }

    const { level: _ignoredLevel, ...fields } = entry;
    if (format === "json") {
      process.stderr.write(
        `${JSON.stringify({ ts: new Date().toISOString(), level: entryLevel, ...fields })}\n`,
      );
      return;
    }

    const fieldText = Object.entries(fields)
      .map(([key, value]) => {
        const rendered =
          typeof value === "string" ? value : JSON.stringify(value);
        return `${key}=${rendered}`;
      })
      .join(" ");
    process.stderr.write(
      `${entryLevel.toUpperCase()}${fieldText ? ` ${fieldText}` : ""}\n`,
    );
  };
}
