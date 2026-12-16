// Neutral GEDP brand mark and geometric wordmark (public demo edition).
// Inline SVG wired to semantic theme tokens so light mode, dark mode, and A4 print share one mark
// without SVG <defs> ID collisions across hidden/print instances.

type BrandLogoProps = {
  className?: string;
};

export function BrandLogo({ className }: BrandLogoProps) {
  return (
    <svg viewBox="0 0 184 48" role="img" aria-label="GEDP" className={className}>
      {/* Geometric prism emblem: three ascending goal pillars + growth horizon arc */}
      <rect x="2" y="4" width="40" height="40" rx="12" className="fill-brand-purple" />
      <path d="M2 28 L42 12 V32 A12 12 0 0 1 30 44 H14 A12 12 0 0 1 2 32 Z" className="fill-brand-magenta opacity-90" />
      <path d="M16 44 L42 20 V32 A12 12 0 0 1 30 44 Z" className="fill-brand-coral opacity-90" />
      <path d="M28 44 L42 30 V32 A12 12 0 0 1 30 44 Z" className="fill-brand-orange" />
      {/* Three ascending goal bars + target node */}
      <rect x="11" y="25" width="4.5" height="10" rx="2.25" className="fill-on-brand opacity-88" />
      <rect x="19.5" y="19.5" width="4.5" height="15.5" rx="2.25" className="fill-on-brand opacity-94" />
      <rect x="28" y="13.5" width="4.5" height="21.5" rx="2.25" className="fill-on-brand" />
      <circle cx="13.25" cy="17.5" r="2.5" className="fill-brand-orange" />

      {/* Wordmark: GEDP + subtle sub-label */}
      <g className="fill-logo-wordmark">
        <text
          x="54"
          y="29"
          fontSize="24"
          fontWeight="600"
          letterSpacing="-0.03em"
          fontFamily="var(--font-sans)"
        >
          GEDP
        </text>
        <text
          x="54.5"
          y="41.5"
          fontSize="8.5"
          fontWeight="600"
          letterSpacing="0.14em"
          fontFamily="var(--font-sans)"
          opacity="0.68"
        >
          GOALS &amp; GROWTH
        </text>
      </g>
    </svg>
  );
}
