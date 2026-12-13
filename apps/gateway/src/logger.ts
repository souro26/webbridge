export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface GatewayLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Structured JSON logger for the Gateway.
 * Callers must NEVER include access tokens, refresh tokens, private keys,
 * webpage content, screenshots, or memory contents in log metadata.
 */
export function createGatewayLogger(component: string): GatewayLogger {
  const emit = (level: LogLevel, message: string, meta?: Record<string, unknown>) => {
    const entry = {
      ts: new Date().toISOString(),
      level,
      component,
      message,
      ...(meta ? { meta } : {}),
    };
    process.stderr.write(`${JSON.stringify(entry)}\n`);
  };

  return {
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
  };
}
