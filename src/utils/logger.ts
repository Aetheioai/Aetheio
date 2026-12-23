import { reportError } from './errorReporter';

interface LogContext {
  userId?: string;
  sessionId?: string;
  operation?: string;
  [key: string]: unknown;
}

export const logger = {
  debug: (_message: string, _context?: LogContext) => {},
  info: (_message: string, _context?: LogContext) => {},
  warn: (message: string, context?: LogContext) => {
    // Warnings are not auto-reported to admins but are captured in the
    // console-log ring buffer attached to subsequent error reports.
    console.warn(`[logger] ${message}`, context ?? '');
  },
  error: (message: string, context?: LogContext) => {
    let serializedContext = '';
    if (context) {
      try {
        serializedContext = ` | ${JSON.stringify(context)}`;
      } catch {
        serializedContext = ' | [unserializable context]';
      }
    }
    reportError(`${message}${serializedContext}`.slice(0, 4000), {
      source: 'logger',
      severity: 'error',
    });
  },
  rateLimited: (_key: string, _message: string, _context?: LogContext) => {},
};
