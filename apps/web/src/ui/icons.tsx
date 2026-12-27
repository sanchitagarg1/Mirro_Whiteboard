import type { ReactNode } from 'react';

/** One stroke style for every icon in the app chrome (the toolbar draws its own the same way). Decorative only. */
function Icon({ children, size = 18 }: { children: ReactNode; size?: number }) {
  return (
    <svg viewBox="0 0 20 20" width={size} height={size} aria-hidden="true" focusable="false" className="icon">
      <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </g>
    </svg>
  );
}

export const SunIcon = () => (
  <Icon>
    <circle cx="10" cy="10" r="3.5" />
    <path d="M10 2v1.8M10 16.2V18M2 10h1.8M16.2 10H18M4.3 4.3l1.3 1.3M14.4 14.4l1.3 1.3M4.3 15.7l1.3-1.3M14.4 5.6l1.3-1.3" />
  </Icon>
);

export const MoonIcon = () => (
  <Icon>
    <path d="M16.5 12.2A7 7 0 0 1 7.8 3.5a7 7 0 1 0 8.7 8.7Z" />
  </Icon>
);

export const SparklesIcon = () => (
  <Icon>
    <path d="M8 3.5 9.4 7.6 13.5 9 9.4 10.4 8 14.5 6.6 10.4 2.5 9l4.1-1.4Z" />
    <path d="M15 2.5v3M13.5 4h3M15.5 13v3M14 14.5h3" />
  </Icon>
);

export const CommentIcon = () => (
  <Icon>
    <path d="M3.5 5.5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9l-3.5 3v-3a2 2 0 0 1-2-2Z" />
  </Icon>
);

export const TemplateIcon = () => (
  <Icon>
    <rect x="3" y="3" width="14" height="14" rx="2" />
    <path d="M3 7.5h14M8 7.5V17" />
  </Icon>
);

export const SessionIcon = () => (
  <Icon>
    <circle cx="10" cy="11" r="6" />
    <path d="M10 8v3l2 1.5M8 2.5h4" />
  </Icon>
);

export const HistoryIcon = () => (
  <Icon>
    <path d="M3.5 10a6.5 6.5 0 1 0 2-4.7L3.5 7.2" />
    <path d="M3.5 3.5v3.7h3.7M10 6.5V10l2.5 1.5" />
  </Icon>
);

export const BellIcon = () => (
  <Icon>
    <path d="M5 8.5a5 5 0 0 1 10 0c0 4 2 5.5 2 5.5H3s2-1.5 2-5.5" />
    <path d="M8.3 16.5a1.8 1.8 0 0 0 3.4 0" />
  </Icon>
);

export const ExportIcon = () => (
  <Icon>
    <path d="M10 3v9M6.5 8.5 10 12l3.5-3.5M4 14v1.5A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5V14" />
  </Icon>
);

export const ShareIcon = () => (
  <Icon>
    <circle cx="14.5" cy="5" r="2" />
    <circle cx="5.5" cy="10" r="2" />
    <circle cx="14.5" cy="15" r="2" />
    <path d="m7.3 9 5.4-3M7.3 11l5.4 3" />
  </Icon>
);

export const GatherIcon = () => (
  <Icon>
    <circle cx="10" cy="10" r="2.2" />
    <path d="M10 2.5v3M10 14.5v3M2.5 10h3M14.5 10h3" />
  </Icon>
);

export const MoreIcon = () => (
  <Icon>
    <path d="M4.5 10h.01M10 10h.01M15.5 10h.01" strokeWidth="2.6" />
  </Icon>
);

/** The brand mark: a petrol-teal tile with a mirrored "M". */
export const LogoMark = () => (
  <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false" className="logo-mark">
    <rect width="24" height="24" rx="7" fill="var(--accent-primary)" />
    <path
      d="M6.5 16.5v-9l5.5 5.2 5.5-5.2v9"
      fill="none"
      stroke="var(--text-on-accent)"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);
