import React from 'react';
import { PanelLeft } from 'lucide-react';

export const SidebarToggleButton: React.FC<{ onClick?: () => void }> = ({ onClick }) => (
  <button
    id="sidebar-toggle-btn"
    type="button"
    onClick={onClick}
    aria-label="Toggle sidebar"
    title="Toggle sidebar"
    className="h-9 w-9 min-w-[36px] min-h-[36px] shrink-0 flex items-center justify-center rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)] shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] hover:border-[var(--color-border)] active:scale-95 transition-[background-color,color,border-color,transform] duration-150 cursor-pointer"
  >
    <PanelLeft size={17} strokeWidth={1.8} />
  </button>
);
