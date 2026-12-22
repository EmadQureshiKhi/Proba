/** Cleaning a picture keeps the pixels and drops everything else: where it was taken, on what, and hidden extras. */
import { describe, expect, it } from "vitest";
import { MIN_IMAGE_SIDE, cleanImage, imageProblem } from "@proba/shared";
import { be16, exif, jpeg, png, riff, u32le } from "./pictures.js";

const has = (b: Uint8Array, text: string) => Buffer.from(b).includes(text, 0, "latin1");

describe("cleaning pictures", () => {
  it("drops a JPEG's Exif, XMP, comment, thumbnail and trailing data, and keeps its size", () => {
    const dirty = jpeg(640, 480, [exif(6, "GPS 31.5204 N 74.3587 E"), segment(0xe1, "http://ns.adobe.com/xap/1.0/\0<x>secret</x>"), segment(0xfe, "taken at home"), segment(0xed, "Photoshop 3.0\0iptc")], "MotionPhoto_Data and a video");
    const c = cleanImage(dirty)!;
    expect(c).toMatchObject({ format: "jpeg", width: 640, height: 480 });
    for (const t of ["GPS", "secret", "home", "iptc", "MotionPhoto"]) expect(has(c.bytes, t)).toBe(false);
    expect(has(c.bytes, "Exif")).toBe(true); // Only which way up it is.
    expect(cleanImage(c.bytes)!.bytes).toEqual(c.bytes);
  });

  it("keeps a JPEG upright only when it has to turn", () => {
    expect(has(cleanImage(jpeg(200, 200, [exif(1)]))!.bytes, "Exif")).toBe(false);
    const turned = cleanImage(jpeg(200, 200, [exif(8)]))!.bytes;
    expect(Buffer.from(turned).includes(Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 8]))).toBe(true);
  });

  it("drops PNG text, time and Exif chunks and anything after the end", () => {
    const c = cleanImage(png(300, 200, { tEXt: "Author\0Jane", eXIf: "MM GPS", tIME: "\0\0\0\0\0\0\0", acTL: "\0\0\0\x02\0\0\0\0" }, "PK\u0003\u0004 a zip"))!;
    expect(c).toMatchObject({ format: "png", width: 300, height: 200 });
    for (const t of ["Jane", "GPS", "tIME", "acTL", "zip"]) expect(has(c.bytes, t)).toBe(false);
    expect(cleanImage(c.bytes)!.bytes).toEqual(c.bytes);
  });

  it("drops WebP Exif and XMP chunks and their flags", () => {
    const vp8x = Buffer.concat([Buffer.from([0x0c, 0, 0, 0]), u32le(399).subarray(0, 3), u32le(299).subarray(0, 3)]);
    const c = cleanImage(riff([["VP8X", vp8x], ["VP8L", Buffer.from([0x2f, 1, 2, 3, 4, 5, 6])], ["EXIF", Buffer.from("GPS here")], ["XMP ", Buffer.from("<x>me</x>")]]))!;
    expect(c).toMatchObject({ format: "webp", width: 400, height: 300 });
    expect(has(c.bytes, "GPS") || has(c.bytes, "XMP") || has(c.bytes, "EXIF")).toBe(false);
    expect(c.bytes[20]).toBe(0);
    expect(cleanImage(c.bytes)!.bytes).toEqual(c.bytes);
  });

  it.each([
    ["an SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ["a PDF", Buffer.from("%PDF-1.7 something long enough to look at")],
    ["a program", Buffer.from("MZ\x90\0 This program cannot be run in DOS mode")],
    ["a GIF", Buffer.from("GIF89a\x01\0\x01\0\0\0\0")],
    ["an iPhone HEIC", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic", "latin1")],
    ["an animated WebP", riff([["VP8X", Buffer.from([2, 0, 0, 0, 99, 0, 0, 99, 0, 0])], ["ANIM", Buffer.alloc(6)]])],
    ["nothing", Buffer.alloc(0)],
  ])("refuses %s", (_what, bytes) => expect(cleanImage(bytes)).toBeNull());

  it("refuses files that stop short or lie about their parts, at every length, without hanging or throwing", () => {
    for (const whole of [jpeg(200, 200, [exif(3)]), png(200, 200, {}), riff([["VP8L", Buffer.from([0x2f, 1, 2, 3, 4, 5])]])]) {
      for (let n = 0; n < whole.length; n++) expect(() => cleanImage(whole.subarray(0, n))).not.toThrow();
    }
    const lying = png(200, 200, {});
    lying.writeUInt32BE(0xffffffff, 8);
    expect(cleanImage(lying)).toBeNull();
  });

  it("says why a picture is no use", () => {
    const bytes = new Uint8Array(10);
    expect(imageProblem({ width: MIN_IMAGE_SIDE - 1, height: 900, bytes })).toMatch(/too small/);
    expect(imageProblem({ width: 20_000, height: 20_000, bytes })).toMatch(/too large/);
    expect(imageProblem({ width: 900, height: 900, bytes: new Uint8Array(16 * 1024 * 1024) })).toMatch(/15 MB/);
    expect(imageProblem({ width: 1170, height: 2532, bytes })).toBeNull();
  });
});

function segment(marker: number, text: string): Buffer {
  const d = Buffer.from(text, "latin1");
  return Buffer.concat([Buffer.from([0xff, marker]), be16(d.length + 2), d]);
}
