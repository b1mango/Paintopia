import sharp from "sharp";

export function pngFixture(width = 1, height = 1, background = "white") {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}
