/** Pictures built byte by byte, so a test can put anything it likes inside them. They have the right structure, not real pixels. */
export const be16 = (n: number): Buffer => Buffer.from([n >> 8, n & 255]);
export const u32le = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/** An Exif segment with an orientation and any text beside it. */
export function exif(orientation: number, extra = ""): Buffer {
  const tiff = Buffer.concat([Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0]), Buffer.from(extra)]);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  return Buffer.concat([Buffer.from([0xff, 0xe1]), be16(body.length + 2), body]);
}

export function jpeg(width: number, height: number, segments: Buffer[], after = ""): Buffer {
  const jfif = Buffer.concat([Buffer.from([0xff, 0xe0]), be16(16), Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")]);
  const sof = Buffer.concat([Buffer.from([0xff, 0xc0]), be16(11), Buffer.from([8]), be16(height), be16(width), Buffer.from([1, 1, 0x11, 0])]);
  const sos = Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]);
  // An escaped FF and a restart mark inside the picture's data are not markers.
  const data = Buffer.from([1, 2, 0xff, 0, 3, 0xff, 0xd0, 4, 5]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), jfif, ...segments, sof, sos, data, Buffer.from([0xff, 0xd9]), Buffer.from(after)]);
}

export function png(width: number, height: number, extra: Record<string, string>, after = ""): Buffer {
  const chunk = (type: string, d: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(d.length);
    return Buffer.concat([len, Buffer.from(type, "latin1"), d, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...Object.entries(extra).map(([t, v]) => chunk(t, Buffer.from(v, "latin1"))),
    chunk("IDAT", Buffer.from([1, 2, 3])),
    chunk("IEND", Buffer.alloc(0)),
    Buffer.from(after, "latin1"),
  ]);
}

export function riff(chunks: Array<[string, Buffer]>): Buffer {
  const body = Buffer.concat(chunks.map(([t, d]) => Buffer.concat([Buffer.from(t, "latin1"), u32le(d.length), d, Buffer.alloc(d.length % 2)])));
  return Buffer.concat([Buffer.from("RIFF"), u32le(4 + body.length), Buffer.from("WEBP"), body]);
}
