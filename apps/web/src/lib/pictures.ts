/**
 * Screenshots and photos before they leave the device: location, camera details and anything else hidden in the file is
 * dropped here, and the server does the same to whatever arrives. A picture the browser can draw but Proba does not
 * take (an iPhone's HEIC) or that is too large is saved again as a JPEG.
 */
import { IMAGE_MIME, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, cleanImage, imageProblem, sha256Hex } from "@proba/shared";

export interface Picture {
  blob: Blob;
  contentType: string;
  sha256: string;
  width: number;
  height: number;
}

export class PictureError extends Error {}

/** Larger than any screen; keeps text in a photo readable. */
const LONGEST_SIDE = 4096;

export async function readPicture(file: Blob): Promise<Picture> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let img = cleanImage(bytes);
  if (!img || img.bytes.length > MAX_IMAGE_BYTES || img.width * img.height > MAX_IMAGE_PIXELS) img = cleanImage(await drawAgain(file));
  if (!img) throw new PictureError("Proba cannot read this file as a picture. Choose a PNG, JPEG or WebP image.");
  const problem = imageProblem(img);
  if (problem) throw new PictureError(problem);
  const contentType = IMAGE_MIME[img.format];
  return { blob: new Blob([img.bytes as BlobPart], { type: contentType }), contentType, sha256: await sha256Hex(img.bytes), width: img.width, height: img.height };
}

async function drawAgain(file: Blob): Promise<Uint8Array> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return new Uint8Array();
  }
  const scale = Math.min(1, LONGEST_SIDE / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return new Uint8Array();
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
  return jpeg ? new Uint8Array(await jpeg.arrayBuffer()) : new Uint8Array();
}
