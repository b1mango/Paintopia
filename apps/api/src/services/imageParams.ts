import { checkGifCanvasBudget, GIF_DEFAULT_FRAME_COUNT, GIF_MAX_FRAMES, GIF_MIN_FRAMES, inferImageResolution, normalizeImageResolution, validateImageSize, type ImageProviderCapabilities } from "@paintopia/shared";
import { z } from "zod";
import type { ImageResolution } from "./imageCapabilities.js";

const image26Models = new Set(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]);
const image26Qualities = ["auto", "low", "medium", "high", "xhigh", "max"];
const image26StaticOutputFormats = ["png", "jpeg", "webp"] as const;
const image26OutputFormats = ["png", "jpeg", "webp", "gif"] as const;
const image26Complexities = ["low", "medium", "high"] as const;
const image26Gif = { minFrames: GIF_MIN_FRAMES, maxFrames: GIF_MAX_FRAMES, minFrameDurationMs: 20 };

export const GIF_FORMAT_MISMATCH_WARNING = "渠道未返回动图，已按静态图保存";

export type ImageFormatMismatch = {
  requested: "gif";
  actual: string;
  frames: number;
};

export function isFormatMismatch(value: unknown): value is ImageFormatMismatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.requested === "gif"
    && typeof candidate.actual === "string"
    && typeof candidate.frames === "number"
    && Number.isInteger(candidate.frames);
}

export function isImage26Model(model: string) {
  return image26Models.has(model);
}

export function modelImageCapabilities(model: string, configured?: ImageProviderCapabilities): ImageProviderCapabilities {
  if (!isImage26Model(model)) return configured ?? {};
  // GIF 为预览能力，部分中转渠道会忽略格式参数返回静态图，仅对管理员实测开启的渠道暴露。
  const gifEnabled = configured?.gifVerified === true;
  return {
    ...configured,
    sizeField: "size",
    resolutionField: null,
    qualities: configured?.qualities?.length ? configured.qualities : image26Qualities,
    outputFormats: gifEnabled ? [...image26OutputFormats] : [...image26StaticOutputFormats],
    complexities: [...image26Complexities],
    ...(gifEnabled ? { gif: image26Gif } : {})
  };
}

export function validateGifCanvasBudget(params: Record<string, unknown>) {
  if (params.output_format !== "gif") return;
  const size = typeof params.size === "string" && params.size.trim() ? params.size.trim() : "auto";
  const frameCount = typeof params.frame_count === "number" ? params.frame_count : GIF_DEFAULT_FRAME_COUNT;
  const budget = checkGifCanvasBudget(size, frameCount, image26Gif);
  if ("message" in budget) throw new Error(budget.message);
}

const image26OutputSchema = z.object({
  output_format: z.enum(image26OutputFormats).optional(),
  complexity: z.enum(image26Complexities).optional(),
  frame_count: z.number().int().min(image26Gif.minFrames).max(image26Gif.maxFrames).optional(),
  frame_duration_ms: z.number().int().min(image26Gif.minFrameDurationMs).optional()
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
