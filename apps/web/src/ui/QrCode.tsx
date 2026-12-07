import { useMemo } from "react";
import { encode } from "uqr";

/** QR code drawn as one SVG path (crisp at any size, no canvas, no network). */
export function QrCode({ value, size = 168, label }: { value: string; size?: number; label: string }) {
  const { d, n } = useMemo(() => {
    const qr = encode(value, { ecc: "M", border: 2 });
    let path = "";
    qr.data.forEach((row, y) =>
      row.forEach((on, x) => {
        if (on) path += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { d: path, n: qr.size };
  }, [value]);
  return (
    <svg width={size} height={size} viewBox={`0 0 ${n} ${n}`} role="img" aria-label={label} shapeRendering="crispEdges" style={{ background: "#fff", borderRadius: 8 }}>
      <path d={d} fill="#121110" />
    </svg>
  );
}
