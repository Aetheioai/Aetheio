import LegalDocument, { type LegalSection } from './legal/LegalDocument';

interface PrivacyPageProps {
  onBack: () => void;
  onNavigate?: (path: '/terms' | '/privacy') => void;
}

const SECTIONS: LegalSection[] = [
  {
    id: 'information-we-collect',
    title: 'Information we collect',
    body: (
      <ul className="legal-list">
        <li>
          <strong>Account information.</strong> Your name and email from Supabase.
        </li>
        <li>
          <strong>What you send.</strong> The prompts, messages, and files you submit to get a
          response. They go to the AI provider you choose for that request.
        </li>
      </ul>
    ),
  },
  {
    id: 'how-we-use-data',
    title: 'How we use your data',
    body: (
      <>
        <p className="legal-p">
          We use your information to run the assistant and to search your documents when you ask.
        </p>
        <div className="legal-callout">
          <p>
            We do <strong>not</strong> sell, rent, or trade your data. We do <strong>not</strong> use
            your messages or files to train models.
          </p>
        </div>
      </>
    ),
  },
  {
    id: 'storage-security',
    title: 'Data storage & security',
    body: (
      <p className="legal-p">
        Account and profile data live in Supabase with restricted access. Chats, messages, and
        attachments stay on your device in IndexedDB and localStorage. When you send a message, its
        text and any attachments go straight to the AI provider you selected.
      </p>
    ),
  },
  {
    id: 'your-rights',
    title: 'Your rights and controls',
    body: (
      <p className="legal-p">
        You can delete your whole conversation history at any time in{' '}
        <strong>Settings › Data &amp; Privacy</strong>.
      </p>
    ),
  },
  {
    id: 'contact',
    title: 'Contact us',
    body: (
      <p className="legal-p">
        Questions about this policy? Email{' '}
        <a className="legal-link" href="mailto:support@aetheio.com">
          support@aetheio.com
        </a>
        .
      </p>
    ),
  },
];

export default function PrivacyPage({ onBack, onNavigate }: PrivacyPageProps) {
  return (
    <LegalDocument
      kind="privacy"
      title="Privacy Policy"
      lede="What we collect, where it stays, and what leaves your device."
      updated="18 October 2026"
      updatedISO="2026-10-18"
      sections={SECTIONS}
      onBack={onBack}
      onNavigate={onNavigate}
    />
  );
}
