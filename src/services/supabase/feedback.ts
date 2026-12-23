/** Local-only manual feedback queue; never uploaded so guests can submit without a session. */
import type { BugReportCategory } from '../../types';
import { APP_BUILD_ID } from '../../version';
import { getRecentConsoleLogs } from '../../utils/errorReporter';

export const feedbackMethods = {
  async submitUserFeedback(
    category: Exclude<BugReportCategory, 'auto'>,
    description: string
  ): Promise<void> {
    const text = description.trim();
    if (!text) throw new Error('Please describe your report first.');

    const now = Date.now();
    let platform = 'web';
    try {
      const ua = navigator.userAgent || '';
      if (ua.includes('Electron')) platform = 'electron';
    } catch {}

    const reportId = `report_${now}_${Math.random().toString(36).slice(2, 8)}`;
    const localReport = {
      id: reportId,
      message: text.slice(0, 4000),
      source: 'manual',
      severity: 'info',
      status: 'open',
      category,
      platform,
      appVersion: APP_BUILD_ID,
      consoleLogs: getRecentConsoleLogs().slice(-25),
      count: 1,
      createdAt: now,
      updatedAt: now,
    };
    try {
      const key = 'aetheio_feedback_queue';
      const raw = localStorage.getItem(key);
      const queue = raw ? JSON.parse(raw) : [];
      queue.push(localReport);
      localStorage.setItem(key, JSON.stringify(queue.slice(-25)));
    } catch {}
  },
};
