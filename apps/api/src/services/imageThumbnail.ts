import type sharpType from "sharp";
import type { Sharp } from "sharp";

const THUMBNAIL_MAX_EDGE = 640;
const DISPLAY_MAX_EDGE = 2560;
const MAX_FRAME_PIXELS = 33_554_432;

let sharpPromise: Promise<typeof sharpType> | null = null;

export function loadSharp(): Promise<typeof sharpType> {
  sharpPromise ??= import("sharp").then((mod) => mod.default);
  return sharpPromise;
}

async function imageDecoder(bytes: Buffer, mimeType: string) {
  const sharp = await loadSharp();
  return sharp(bytes, {
    animated: true,
    failOn: "warning",
    limitInputPixels: mimeType === "image/gif" ? MAX_FRAME_PIXELS * 16 : MAX_FRAME_PIXELS
  });
}

async function imageFrameDimensions(image: Sharp) {
  const { width, height, pageHeight, pages } = await image.metadata();
  const frameHeight = pageHeight ?? height;
  if (width * frameHeight > MAX_FRAME_PIXELS) throw new Error("Image frame exceeds pixel limit");
  return {
    width,
    height: frameHeight,
    pages: typeof pages === "number" && Number.isInteger(pages) && pages > 0 ? pages : 1
  };
}

export async function validateImageDecode(bytes: Buffer, mimeType: string) {
  try {
    const image = await imageDecoder(bytes, mimeType);
    const dimensions = await imageFrameDimensions(image);
    await image.stats();
    return dimensions;
  } catch {
    return null;
  }
}

export async function createGalleryCopy(bytes: Buffer, mimeType: string) {
  const image = await imageDecoder(bytes, mimeType);
  switch (mimeType) {
    case "image/png": return image.autoOrient().png().toBuffer();
    case "image/jpeg": return image.autoOrient().jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer();
    case "image/webp": return image.autoOrient().webp({ lossless: true }).toBuffer();
    case "image/gif":
      await imageFrameDimensions(image);
      return image.gif({ keepDuplicateFrames: true }).toBuffer();
    default: throw new Error("Unsupported gallery image format");
  }
}

export async function createImageThumbnail(bytes: Buffer, maxEdge = THUMBNAIL_MAX_EDGE): Promise<Buffer> {
  const sharp = await loadSharp();
  return sharp(bytes, { failOn: "none", page: 0, pages: 1 })
    .rotate()
    .resize({
      width: maxEdge,
      height: maxEdge,
      fit: "inside",
      withoutEnlargement: true
    })
    .webp({
      quality: 78,
      effort: 4,
      smartSubsample: true
    })
    .toBuffer();
}

export async function createImageDisplay(bytes: Buffer): Promise<Buffer> {
  const sharp = await loadSharp();
  return sharp(bytes, { failOn: "none" })
    .rotate()
    .resize({
      width: DISPLAY_MAX_EDGE,
      height: DISPLAY_MAX_EDGE,
      fit: "inside",
      withoutEnlargement: true
    })
    .webp({
      quality: 86,
      effort: 4,
      smartSubsample: true
    })
    .toBuffer();
}
