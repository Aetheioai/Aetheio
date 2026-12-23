import React, { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Eye, Info, Lock, Shield, ShieldAlert, X } from 'lucide-react';
import { cn } from '../../lib/utils';
import {
  PERMISSION_MODES,
  usePermissionStore,
  type PermissionMode,
} from '../../store/usePermissionStore';

function PermissionIcon({ mode, size = 14 }: { mode: PermissionMode; size?: number }) {
  switch (mode) {
    case 'request_review':
      return <Eye size={size} strokeWidth={1.85} className="shrink-0" />;
    case 'default':
      return <Lock size={size} strokeWidth={1.85} className="shrink-0" />;
    case 'auto':
      return <Shield size={size} strokeWidth={1.85} className="shrink-0" />;
    case 'turbo':
      return <ShieldAlert size={size} strokeWidth={1.85} className="shrink-0" />;
  }
}

export const LocalPermissionsButton: React.FC<{
  activeChatId?: string | null;
}> = memo(({ activeChatId }) => {
  const defaultMode = usePermissionStore((s) => s.defaultMode);
  const sessionModes = usePermissionStore((s) => s.sessionModes);
  const setSessionMode = usePermissionStore((s) => s.setSessionMode);

  const effectiveMode: PermissionMode =
    (activeChatId ? sessionModes[activeChatId] : sessionModes.__pending__) ?? defaultMode;
  const activeMeta = PERMISSION_MODES.find((m) => m.id === effectiveMode) ?? PERMISSION_MODES[1];

  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ bottom: number; right: number }>({ bottom: 0, right: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    setPos({
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
      right: Math.max(8, window.innerWidth - rect.right),
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('touchstart', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('touchstart', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Local permissions: ${activeMeta.label}`}
        title={`Local permissions: ${activeMeta.label}`}
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          'flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2 text-[12px] font-medium transition-colors cursor-pointer select-none',
          open
            ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
            : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]'
        )}
      >
        <PermissionIcon mode={effectiveMode} size={13} />
        <span className="hidden sm:inline">{activeMeta.label}</span>
        <ChevronDown
          size={11}
          strokeWidth={2.2}
          className={cn('text-[var(--ui-muted)] transition-transform duration-150', open && 'rotate-180')}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Local Permissions"
            style={{ bottom: pos.bottom, right: pos.right }}
            className="fixed z-[1200] w-[308px] rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-1.5 shadow-xl"
          >
            <div className="px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--ui-muted)]">
              Local Permissions
            </div>
            <div className="space-y-0.5">
              {PERMISSION_MODES.map((item) => {
                const isSelected = item.id === effectiveMode;
                const isDefault = item.id === defaultMode;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    onClick={() => {
                      setSessionMode(activeChatId, item.id);
                      setOpen(false);
                    }}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer',
                      isSelected
                        ? 'bg-[var(--color-bg-hover)]/75 text-[var(--color-text-primary)]'
                        : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]'
                    )}
                  >
                    <span className="text-[var(--ui-muted)]">
                      <PermissionIcon mode={item.id} size={15} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[13px] font-medium text-[var(--color-text-primary)]">
                          {item.label}
                        </span>
                        {isDefault && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--color-bg-hover)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-text-secondary)]">
                            From settings
                            <Info size={10} className="text-[var(--ui-muted)]" />
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11.5px] leading-snug text-[var(--ui-muted)]">
                        {item.description}
                      </p>
                    </div>
                    {isSelected && (
                      <Check size={14} strokeWidth={2.2} className="shrink-0 text-[var(--color-text-primary)]" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </>
  );
});
LocalPermissionsButton.displayName = 'LocalPermissionsButton';

export const PermissionApprovalBanner: React.FC<{
  activeChatId?: string | null;
}> = memo(({ activeChatId }) => {
  const pendingRequests = usePermissionStore((s) => s.pendingRequests);
  const resolveRequest = usePermissionStore((s) => s.resolveRequest);

  const req = pendingRequests.find((r) => Boolean(activeChatId && r.sessionId === activeChatId));
  if (!req) return null;

  return (
    <div
      role="alertdialog"
      aria-label="Permission approval required"
      className="mb-2 w-full rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-3.5 py-2.5 shadow-sm"
    >
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-lg bg-[var(--color-brand-primary)]/12 text-[var(--color-brand-primary)]">
          <ShieldAlert size={14} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
              {req.summary}
            </span>
            <button
              type="button"
              onClick={() => resolveRequest(req.id, 'deny')}
              aria-label="Deny permission"
              className="rounded-md p-1 text-[var(--ui-muted)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
            >
              <X size={13} />
            </button>
          </div>
          {req.detail && (
            <pre className="mt-1.5 max-h-24 overflow-x-auto overflow-y-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-primary)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--color-text-secondary)]">
              {req.detail}
            </pre>
          )}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => resolveRequest(req.id, 'allow_once')}
              className="h-7 rounded-lg bg-[var(--color-brand-primary)] px-2.5 text-[12px] font-medium text-[var(--color-on-accent)] hover:bg-[var(--color-brand-hover)] cursor-pointer"
            >
              Allow once
            </button>
            <button
              type="button"
              onClick={() => resolveRequest(req.id, 'allow_session')}
              className="h-7 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 text-[12px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
            >
              Allow for chat
            </button>
            <button
              type="button"
              onClick={() => resolveRequest(req.id, 'deny')}
              className="h-7 rounded-lg px-2.5 text-[12px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
            >
              Deny
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});
PermissionApprovalBanner.displayName = 'PermissionApprovalBanner';
