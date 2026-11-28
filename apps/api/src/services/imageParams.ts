import { inferImageResolution, normalizeImageResolution, validateImageSize, type ImageProviderCapabilities } from "@paintopia/shared";
import { z } from "zod";
import type { ImageResolution } from "./imageCapabilities.js";

const image26Models = new Set(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]);
const image26Qualities = ["auto", "low", "medium", "high", "xhigh", "max"];

export function isImage26Model(model: string) {
  return image26Models.has(model);
}

export function modelImageCapabilities(model: string, configured?: ImageProviderCapabilities): ImageProviderCapabilities {
  if (!isImage26Model(model)) return configured ?? {};
  return {
    ...configured,
    sizeField: "size",
    resolutionField: null,
    qualities: configured?.qualities?.length ? configured.qualities : image26Qualities
  };
}

const image26OutputSchema = z.object({
  output_format: z.enum(["png", "jpeg", "webp", "gif"]).optional(),
  complexity: z.enum(["low", "medium", "high"]).optional(),
  frame_count: z.number().int().min(2).max(16).optional(),
  frame_duration_ms: z.number().int().min(20).optional()
});

export function image26OutputParams(params: Record<string, unknown>) {
  const result = image26OutputSchema.safeParse(params);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new Error(`${issue.path.join(".")}: ${issue.message}`);
  }
  const { output_format, frame_count, frame_duration_ms } = result.data;
  if (output_format !== "gif" && (frame_count !== undefined || frame_duration_ms !== undefined)) {
    throw new Error("帧数和帧时长仅支持 GIF 输出");
  }
  if (output_format === "gif" && (params.mask != null || params.output_compression != null)) {
    throw new Error("GIF 输出不支持蒙版或自定义压缩");
  }
  return result.data;
}
export function imageRequestResolution(params: Record<string, unknown>): ImageResolution | null {
  try {
    if (params.resolution !== undefined) return normalizeImageResolution(String(params.resolution));
    if (params.size !== undefined) {
      const size = String(params.size).trim();
      if (/^[124]k$/i.test(size)) return normalizeImageResolution(size);
      return inferImageResolution(validateImageSize(size));
    }
    return "1K";
  } catch { return null; }
}

export function getRequestedImageCount(params: Record<string, unknown>) {
  const rawCount = Number(params.n ?? 1);
  if (!Number.isFinite(rawCount)) {
    return 1;
  }
  return Math.min(8, Math.max(1, Math.floor(rawCount)));
}
