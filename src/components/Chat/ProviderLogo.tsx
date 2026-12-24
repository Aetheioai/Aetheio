import { useState } from 'react';
import { cn } from '../../lib/utils';
import type { ByokProviderDef } from '../../config/byokProviders';

function fallbackInitial(def: Pick<ByokProviderDef, 'label'>): string {
  const name = (def.label || '?').trim();
  return (name.charAt(0) || '?').toUpperCase();
}

// Both images stay mounted and toggle via CSS so theme flips never flash a missing image.
export function ProviderLogo({
  def,
  className,
}: {
  def: Pick<ByokProviderDef, 'logo' | 'logoDark'> & Partial<Pick<ByokProviderDef, 'label'>>;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const onError = () => setFailed(true);

  if (failed || !def.logo) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex items-center justify-center rounded-full bg-[var(--color-bg-secondary)] text-[0.7em] font-semibold leading-none text-[var(--color-text-tertiary)]',
          className
        )}
      >
        {fallbackInitial({ label: def.label ?? '' })}
      </span>
    );
  }

  if (!def.logoDark) {
    return (
      <img
        src={def.logo}
        alt=""
        loading="lazy"
        onError={onError}
        className={cn('rounded-full object-contain', className)}
      />
    );
  }
  return (
    <>
      <img
        src={def.logo}
        alt=""
        loading="lazy"
        onError={onError}
        className={cn('rounded-full object-contain dark:hidden', className)}
      />
      <img
        src={def.logoDark}
        alt=""
        loading="lazy"
        onError={onError}
        className={cn('hidden rounded-full object-contain dark:block', className)}
      />
    </>
  );
}
