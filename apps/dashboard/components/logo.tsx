/**
 * The MuxLedger lockup (brand/BRAND.md): the mark, an M in three parts, and the wordmark
 * "muxledger" in Space Grotesk 600, 0.82 of the mark's height, 0.29 of it apart. The stems take
 * the text colour, so they are Ink on light and Paper on dark; the chevron is always Mux Green.
 * Sizes are classes, not inline styles, which the Content-Security-Policy does not allow.
 */
const SIZES = {
  sm: { mark: 18, gap: 'gap-[5.2px]', word: 'text-[14.8px]' },
  md: { mark: 26, gap: 'gap-[7.5px]', word: 'text-[21.3px]' },
  lg: { mark: 34, gap: 'gap-[9.9px]', word: 'text-[27.9px]' },
} as const;

export function Mark({ size = 24 }: { size?: number }) {
  return (
    <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true" className="shrink-0">
      <rect x="5" y="8" width="8" height="32" fill="currentColor" />
      <rect x="35" y="8" width="8" height="32" fill="currentColor" />
      <polygon points="15,8 24,22 33,8 33,20 24,34 15,20" fill="#17B26A" />
    </svg>
  );
}

export function Lockup({ size = 'md' }: { size?: keyof typeof SIZES }) {
  const s = SIZES[size];
  return (
    <span
      className={`inline-flex items-center text-ink ${s.gap}`}
      role="img"
      aria-label="MuxLedger"
    >
      <Mark size={s.mark} />
      <span
        aria-hidden="true"
        className={`font-display leading-none font-semibold tracking-[-0.03em] lowercase ${s.word}`}
      >
        muxledger
      </span>
    </span>
  );
}
