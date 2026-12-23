import React from 'react';
import { PanelLeft } from 'lucide-react';

export const SidebarToggleButton: React.FC<{ onClick?: () => void }> = ({ onClick }) => (
  <button
    id="sidebar-toggle-btn"
    type="button"
    onClick={onClick}
    aria-label="Toggle sidebar"
    title="Toggle sidebar"
    className="h-9 w-9 min-w-[36px] min-h-[36px] shrink-0 flex items-center justify-center rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)]/85 text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] transition-colors cursor-pointer"
  >
    <PanelLeft size={17} strokeWidth={1.8} />
  </button>
);
