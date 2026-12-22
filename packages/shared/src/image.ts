/**
 * Screenshots and photos, read and cleaned as bytes. A photo can carry where and when it was taken, the phone's model,
 * a small copy of an uncropped original, even a short video: all of it is dropped, and only what draws the picture is
 * kept. The browser cleans a file before it leaves the phone and the server cleans whatever arrives, with this same
 * function, so both get the same bytes and the same hash. Cleaning a clean file changes nothing.
 */
export type ImageFormat = "jpeg" | "png" | "webp";
export const IMAGE_MIME: Record<ImageFormat, string> = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

/** Largest screenshot or photo, after cleaning. */
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
/** Smaller than this shows nothing a person could check. */
export const MIN_IMAGE_SIDE = 120;
/** A small file can claim to be a huge picture and freeze whoever opens it. */
export const MAX_IMAGE_PIXELS = 60_000_000;

export interface CleanImage {
  bytes: Uint8Array;
  format: ImageFormat;
  width: number;
  height: number;
}

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);

export function imageFormat(b: Uint8Array): ImageFormat | null {
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(b, PNG_SIGNATURE)) return "png";
  if (b.length > 16 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  return null;
}

/** The picture without anything that is not the picture; null when it is damaged, moving or not a picture we take. */
export function cleanImage(b: Uint8Array): CleanImage | null {
  const format = imageFormat(b);
  if (!format) return null;
  const r = format === "jpeg" ? cleanJpeg(b) : format === "png" ? cleanPng(b) : cleanWebp(b);
  return r && r.width > 0 && r.height > 0 ? { ...r, format } : null;
}

/** Why a cleaned picture cannot be evidence, or null. */
export function imageProblem(img: Pick<CleanImage, "width" | "height" | "bytes">): string | null {
  if (Math.min(img.width, img.height) < MIN_IMAGE_SIDE) return "This picture is too small to see anything in it.";
  if (img.width * img.height > MAX_IMAGE_PIXELS) return "This picture is too large. Take a screenshot instead of a photo, or save a smaller copy.";
  if (img.bytes.length > MAX_IMAGE_BYTES) return `Pictures are limited to ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`;
  return null;
}

type Cleaned = Omit<CleanImage, "format">;

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- JPEG ----------

/** Frame headers carry the size: every SOF marker except DHT (C4), JPG (C8) and DAC (CC). */
const isFrame = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

function cleanJpeg(b: Uint8Array): Cleaned | null {
  const head: Uint8Array[] = [];
  const body: Uint8Array[] = [];
  let width = 0;
  let height = 0;
  let orientation = 1;
  let scans = 0;
  let i = 2;
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return null;
    // Any number of fill bytes may stand before a marker.
    while (b[i + 1] === 0xff) i++;
    const marker = b[i + 1]!;
    if (marker === 0xd9) break;
    if (i + 4 > b.length) return null;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    const end = i + 2 + len;
    if (len < 2 || end > b.length) return null;
    const segment = b.subarray(i, end);
    if (marker === 0xe1) orientation = exifOrientation(segment) ?? orientation;
    else if (marker === 0xe0) {
      // JFIF without its embedded thumbnail.
      if (ascii(segment, 4, 5) === "JFIF\0" && segment.length >= 18) head.push(new Uint8Array([0xff, 0xe0, 0, 16, ...segment.subarray(4, 16), 0, 0]));
    } else if (marker === 0xe2 ? ascii(segment, 4, 12) === "ICC_PROFILE\0" : marker === 0xee ? ascii(segment, 4, 5) === "Adobe" : !(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) {
      if (isFrame(marker)) {
        if (segment.length < 9) return null;
        height = (segment[5]! << 8) | segment[6]!;
        width = (segment[7]! << 8) | segment[8]!;
      }
      body.push(segment);
    }
    i = end;
    if (marker !== 0xda) continue;
    scans++;
    // Compressed data runs to the next marker that is neither an escaped FF nor a restart mark.
    const from = i;
    while (i + 1 < b.length && !(b[i] === 0xff && b[i + 1] !== 0 && b[i + 1] !== 0xff && !(b[i + 1]! >= 0xd0 && b[i + 1]! <= 0xd7))) i++;
    if (i + 1 >= b.length) i = b.length;
    body.push(b.subarray(from, i));
  }
  if (!scans) return null;
  const turn = orientation > 1 && orientation <= 8 ? [exifWithOrientation(orientation)] : [];
  return { bytes: join([new Uint8Array([0xff, 0xd8]), ...head.slice(0, 1), ...turn, ...body, new Uint8Array([0xff, 0xd9])]), width, height };
}

/** The one Exif field that changes the picture: which way up it is. */
function exifOrientation(seg: Uint8Array): number | null {
  if (ascii(seg, 4, 6) !== "Exif\0\0") return null;
  const t = seg.subarray(10);
  const le = ascii(t, 0, 2) === "II";
  if (!le && ascii(t, 0, 2) !== "MM") return null;
  const u16 = (at: number) => (at + 2 > t.length ? 0 : le ? t[at]! | (t[at + 1]! << 8) : (t[at]! << 8) | t[at + 1]!);
  const u32 = (at: number) => (at + 4 > t.length ? 0 : le ? u16(at) + u16(at + 2) * 65536 : u16(at) * 65536 + u16(at + 2));
  const ifd = u32(4);
  const n = u16(ifd);
  for (let k = 0; k < n && k < 200; k++) {
    const at = ifd + 2 + k * 12;
    if (u16(at) === 0x0112) return u16(at + 8);
  }
  return null;
}

function exifWithOrientation(o: number): Uint8Array {
  // Big-endian TIFF with a single entry: tag 0x0112, SHORT, one value.
  const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0];
  const len = 2 + 6 + tiff.length;
  return new Uint8Array([0xff, 0xe1, len >> 8, len & 255, 0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff]);
}

// ---------- PNG ----------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** What decides how the pixels look. Text, time, Exif, animation and private chunks are left out. */
const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "cICP", "sBIT", "bKGD", "pHYs"]);

function cleanPng(b: Uint8Array): Cleaned | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const parts = [b.subarray(0, 8)];
  let width = 0;
  let height = 0;
  let data = false;
  for (let i = 8; i + 12 <= b.length; ) {
    const len = v.getUint32(i);
    const type = ascii(b, i + 4, 4);
    const end = i + 12 + len;
    if (end > b.length) return null;
    if (i === 8 && (type !== "IHDR" || len !== 13)) return null;
    if (type === "IHDR") {
      width = v.getUint32(i + 8);
      height = v.getUint32(i + 12);
    }
    if (type === "IDAT") data = true;
    if (PNG_KEEP.has(type)) parts.push(b.subarray(i, end));
    if (type === "IEND") return data ? { bytes: join(parts), width, height } : null;
    i = end;
  }
  return null;
}

// ---------- WebP ----------

const WEBP_KEEP = new Set(["VP8X", "VP8 ", "VP8L", "ALPH", "ICCP"]);

function cleanWebp(b: Uint8Array): Cleaned | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const parts: Uint8Array[] = [];
  let width = 0;
  let height = 0;
  let picture = false;
  const stop = Math.min(b.length, 8 + v.getUint32(4, true));
  for (let i = 12; i + 8 <= stop; ) {
    const type = ascii(b, i, 4);
    const len = v.getUint32(i + 4, true);
    const end = i + 8 + len + (len % 2);
    if (i + 8 + len > b.length) return null;
    const d = b.subarray(i + 8, i + 8 + len);
    if (type === "ANIM" || type === "ANMF") return null;
    if (WEBP_KEEP.has(type)) {
      const chunk = new Uint8Array(8 + len + (len % 2));
      chunk.set(b.subarray(i, i + 8 + len));
      if (type === "VP8X") {
        if (len < 10) return null;
        // Clear the Exif (0x08), XMP (0x04) and animation (0x02) flags along with their chunks.
        chunk[8] = chunk[8]! & ~0x0e;
        width = 1 + (d[4]! | (d[5]! << 8) | (d[6]! << 16));
        height = 1 + (d[7]! | (d[8]! << 8) | (d[9]! << 16));
      } else if (type === "VP8 " && len >= 10) {
        picture = true;
        if (!width) [width, height] = [(d[6]! | (d[7]! << 8)) & 0x3fff, (d[8]! | (d[9]! << 8)) & 0x3fff];
      } else if (type === "VP8L" && len >= 5) {
        picture = true;
        const bits = (d[1]! | (d[2]! << 8) | (d[3]! << 16) | (d[4]! << 24)) >>> 0;
        if (!width) [width, height] = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
      }
      parts.push(chunk);
    }
    i = end;
  }
  if (!picture) return null;
  const body = join(parts);
  const head = new Uint8Array(12);
  head.set(b.subarray(0, 12));
  new DataView(head.buffer).setUint32(4, 4 + body.length, true);
  return { bytes: join([head, body]), width, height };
}
