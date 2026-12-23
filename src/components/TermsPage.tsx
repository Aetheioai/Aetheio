import LegalDocument, { type LegalSection } from './legal/LegalDocument';

interface TermsPageProps {
  onBack: () => void;
  onNavigate?: (path: '/terms' | '/privacy') => void;
}

const SECTIONS: LegalSection[] = [
  {
    id: 'acceptable-use',
    title: 'Acceptable use',
    body: (
      <>
        <p className="legal-p">Use Aetheio lawfully. Do not use it to:</p>
        <ul className="legal-list">
          <li>Create harmful, abusive, harassing, or illegal content.</li>
          <li>Break into accounts, bypass security, or reverse engineer the service.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'account-security',
    title: 'Account security',
    body: (
      <p className="legal-p">
        You are responsible for your login details and for what happens under your account. Aetheio
        uses Supabase to handle sign-in. Tell us right away if you think someone else has access.
      </p>
    ),
  },
  {
    id: 'warranties',
    title: 'Disclaimer of warranties',
    body: (
      <p className="legal-p">
        Aetheio is provided as is and as available. AI models can be wrong or incomplete, so check
        anything important. We do not promise that responses are accurate or reliable.
      </p>
    ),
  },
  {
    id: 'changes',
    title: 'Modification of terms',
    body: (
      <p className="legal-p">
        We may update these terms. When we do, we change the date at the top of this page. If you
        keep using Aetheio, you accept the new terms.
      </p>
    ),
  },
  {
    id: 'contact',
    title: 'Contact us',
    body: (
      <p className="legal-p">
        Questions about these terms? Email{' '}
        <a className="legal-link" href="mailto:support@aetheio.com">
          support@aetheio.com
        </a>
        .
      </p>
    ),
  },
];

export default function TermsPage({ onBack, onNavigate }: TermsPageProps) {
  return (
    <LegalDocument
      kind="terms"
      title="Terms of Service"
      lede="The rules for using Aetheio."
      updated="2 July 2026"
      updatedISO="2026-07-02"
      sections={SECTIONS}
      onBack={onBack}
      onNavigate={onNavigate}
    />
  );
}
