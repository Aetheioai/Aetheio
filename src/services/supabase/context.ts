/** Admin helpers dbService fragments call via `this`; defined here to avoid a circular import with supabaseService.ts. */
export interface DbAdminContext {
  verifyAdminAccess(): Promise<void>;
  logAuditTrail(action: string, targetId: string, details: Record<string, any>): Promise<void>;
}
