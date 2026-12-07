/**
 * Proba's mark, the Bowl P: a P made of two parts, its stem and its bowl, with a gap between. Two sides of one
 * payment, a tester's step and a builder's pay, kept apart until the step is verified. White and coral on an ink
 * tile, flat, so it reads the same on paper and on ink. The same paths live in public/favicon.svg and the README art.
 */
export const MARK_STEM = { x: 8, y: 6, width: 6, height: 20, rx: 3 } as const;
export const MARK_BOWL = "M16 6H17A7 7 0 0 1 17 20H16Z";
export const MARK_COLORS = { tile: "#121110", stem: "#FFFFFF", bowl: "#FF5A1F" } as const;

export function LogoMark({ size = 28, title }: { size?: number; title?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role={title ? "img" : undefined} aria-hidden={title ? undefined : true} focusable="false">
      {title ? <title>{title}</title> : null}
      <rect width="32" height="32" rx="8" fill={MARK_COLORS.tile} />
      <g transform="translate(16 16) scale(0.8) translate(-16 -16)">
        <rect {...MARK_STEM} fill={MARK_COLORS.stem} />
        <path d={MARK_BOWL} fill={MARK_COLORS.bowl} />
      </g>
    </svg>
  );
}

export function Logo() {
  return (
    <>
      <LogoMark />
      <span>Proba</span>
    </>
  );
}
