import { cn } from '../../lib/utils';
import type { ByokProviderDef } from '../../config/byokProviders';

// Both images stay mounted and toggle via CSS so theme flips never flash a missing image.
export function ProviderLogo({ def, className }: { def: Pick<ByokProviderDef, 'logo' | 'logoDark'>; className?: string }) {
  if (!def.logoDark) {
    return <img src={def.logo} alt="" loading="lazy" className={cn('rounded-full object-contain', className)} />;
  }
  return (
    <>
      <img src={def.logo} alt="" loading="lazy" className={cn(className, 'object-contain dark:hidden')} />
      <img src={def.logoDark} alt="" loading="lazy" className={cn(className, 'hidden object-contain dark:block')} />
    </>
  );
}