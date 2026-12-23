export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LOG_FORMATS = ["json", "pretty"] as const;
export type LogFormat = (typeof LOG_FORMATS)[number];

export type LogEntry = Record<string, unknown> & { level?: string };
export type Logger = (entry: LogEntry) => void;

const PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

export function isLogFormat(value: string): value is LogFormat {
  return (LOG_FORMATS as readonly string[]).includes(value);
}

function normalizeEntryLevel(value: unknown): LogLevel {
  return typeof value === "string" && isLogLevel(value) ? value : "info";
}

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
