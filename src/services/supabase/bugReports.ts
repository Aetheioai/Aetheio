/**
 * Bug-report triage: listing, status changes and bulk resolve/clear.
 */
import { supabase } from '../../config/supabaseConfig';
import type { BugReport, BugReportStatus } from '../../types';
import type { DbAdminContext } from './context';

const BATCH_SIZE = 50;

export const bugReportMethods = {
  async getBugReports(): Promise<BugReport[]> {
    await this.verifyAdminAccess();
    const { data, error } = await supabase
      .from('bug_reports')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(200);

    if (error) throw error;
    return (data || []).map((r: any) => ({
      id: r.id,
      message: r.message,
      stack: r.stack,
      componentStack: r.component_stack,
      source: r.source,
      severity: r.severity,
      status: r.status,
      category: r.category,
      userId: r.user_id,
      userEmail: r.user_email,
      userName: r.user_name,
      url: r.url,
      userAgent: r.user_agent,
      appVersion: r.app_version,
      platform: r.platform,
      consoleLogs: r.console_logs || [],
      count: r.count || 1,
      createdAt: typeof r.created_at === 'number' ? r.created_at : new Date(r.created_at).getTime() || Date.now(),
      updatedAt: typeof r.updated_at === 'number' ? r.updated_at : new Date(r.updated_at).getTime() || Date.now(),
      resolvedAt: r.resolved_at ? (typeof r.resolved_at === 'number' ? r.resolved_at : new Date(r.resolved_at).getTime()) : undefined,
      resolvedBy: r.resolved_by,
    }));
  },

  async updateBugReportStatus(id: string, status: BugReportStatus): Promise<void> {
    await this.verifyAdminAccess();
    const { data: sessionData } = await supabase.auth.getSession();
    const adminEmail = sessionData?.session?.user?.email || 'admin';

    const { error } = await supabase
      .from('bug_reports')
      .update({
        status,
        resolved_at: status === 'resolved' ? Date.now() : null,
        resolved_by: status === 'resolved' ? adminEmail : null,
        updated_at: Date.now(),
      })
      .eq('id', id);

    if (error) throw error;
    void this.logAuditTrail(
      status === 'resolved' ? 'RESOLVE_BUG_REPORT' : 'REOPEN_BUG_REPORT',
      id,
      { status }
    );
  },

  async deleteBugReport(id: string): Promise<void> {
    await this.verifyAdminAccess();
    const { error } = await supabase.from('bug_reports').delete().eq('id', id);
    if (error) throw error;
    void this.logAuditTrail('DELETE_BUG_REPORT', id, {});
  },

  async clearBugReports(options?: { status?: BugReportStatus; ids?: string[] }): Promise<void> {
    await this.verifyAdminAccess();
    if (options?.ids && options.ids.length > 0) {
      // Chunk in batches of 50 to avoid URL query length limits
      for (let i = 0; i < options.ids.length; i += BATCH_SIZE) {
        const chunk = options.ids.slice(i, i + BATCH_SIZE);
        const { error } = await supabase.from('bug_reports').delete().in('id', chunk);
        if (error) throw error;
      }
    } else if (options?.status) {
      const { error } = await supabase.from('bug_reports').delete().eq('status', options.status);
      if (error) throw error;
    } else {
      // Supabase / PostgREST requires at least one filter on DELETE
      const { error } = await supabase.from('bug_reports').delete().neq('id', '');
      if (error) throw error;
    }
    void this.logAuditTrail('CLEAR_BUG_REPORTS', 'bulk', options || {});
  },

  async resolveAllBugReports(options?: { ids?: string[] }): Promise<void> {
    await this.verifyAdminAccess();
    const { data: sessionData } = await supabase.auth.getSession();
    const adminEmail = sessionData?.session?.user?.email || 'admin';
    const now = Date.now();

    if (options?.ids && options.ids.length > 0) {
      for (let i = 0; i < options.ids.length; i += BATCH_SIZE) {
        const chunk = options.ids.slice(i, i + BATCH_SIZE);
        const { error } = await supabase.from('bug_reports').update({
          status: 'resolved',
          resolved_at: now,
          resolved_by: adminEmail,
          updated_at: now,
        }).in('id', chunk);
        if (error) throw error;
      }
    } else {
      const { error } = await supabase.from('bug_reports').update({
        status: 'resolved',
        resolved_at: now,
        resolved_by: adminEmail,
        updated_at: now,
      }).eq('status', 'open');
      if (error) throw error;
    }
    void this.logAuditTrail('RESOLVE_ALL_BUG_REPORTS', 'bulk', options || {});
  },
} satisfies ThisType<DbAdminContext>;
