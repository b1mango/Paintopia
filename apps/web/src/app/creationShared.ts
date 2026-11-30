import { type ImageModelCapability, type QuotaPricingRule } from "../lib/apiClient";
import { calculateImageQuotaCost, checkGifCanvasBudget, type GifCanvasBudgetResult, type ImageProviderCapabilities } from "@paintopia/shared";

export const IMAGE_RESOLUTION_OPTIONS = ["1K", "2K", "4K"] as const;
/** 新会话默认精度；从「自动」切到具体比例时也落在这一档。 */
export const DEFAULT_IMAGE_RESOLUTION = "4K";

export const fallbackImageCapabilities: ImageModelCapability[] = [];

export function capabilityKey(item: ImageModelCapability) {
  return item.providerId ? JSON.stringify([item.providerId, item.model]) : item.model;
}

export const MAX_REFERENCE_IMAGES = 16;

export const MAX_REFERENCE_IMAGE_BYTES = 20 * 1024 * 1024;

export const MAX_REFERENCE_TOTAL_BYTES = 50 * 1024 * 1024;

export const defaultQuotaPricingRules: QuotaPricingRule[] = [
  { key: "resolution.1k.quality.low", label: "1K / low", amount: 1 },
  { key: "resolution.1k.quality.medium", label: "1K / medium", amount: 2 },
  { key: "resolution.1k.quality.high", label: "1K / high", amount: 3 },
  { key: "resolution.2k.quality.low", label: "2K / low", amount: 2 },
  { key: "resolution.2k.quality.medium", label: "2K / medium", amount: 4 },
  { key: "resolution.2k.quality.high", label: "2K / high", amount: 6 },
  { key: "resolution.4k.quality.low", label: "4K / low", amount: 4 },
  { key: "resolution.4k.quality.medium", label: "4K / medium", amount: 8 },
  { key: "resolution.4k.quality.high", label: "4K / high", amount: 12 }
];

export function matchHistorySource(models: ImageModelCapability[], params: Record<string, unknown>) {
  const candidates = models.filter(item => item.model === params.model);
  if (typeof params.providerId === "string") return candidates.find(item => item.providerId === params.providerId);
  if (typeof params.providerName === "string") return candidates.find(item => item.providerName === params.providerName);
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function getEstimatedQuotaCost(rules: QuotaPricingRule[], resolution: string, quality: string, imageCount: number) {
  return calculateImageQuotaCost(rules.length ? rules : defaultQuotaPricingRules, resolution, quality, imageCount);
}

/** 输出格式与 GIF 帧参数；帧参数存原始输入文本，便于即时校验越界。complexity 为 "auto" 时不发送。 */
export type ImageOutputOptions = { format: string; complexity: string; frameCount: string; frameDurationMs: string };

export const DEFAULT_IMAGE_OUTPUT_OPTIONS: ImageOutputOptions = { format: "png", complexity: "auto", frameCount: "6", frameDurationMs: "100" };

/** 把创作页宽高输入规整为提交时的像素尺寸；均留空表示 auto。 */
export function effectivePixelSize(width: string, height: string): string | undefined {
  if (!width.trim() && !height.trim()) return "auto";
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined;
  return `${Math.max(16, Math.round(w / 16) * 16)}x${Math.max(16, Math.round(h / 16) * 16)}`;
}

/** 当前模型支持所选格式时才返回它；不支持输出格式的模型返回 undefined。 */
function activeOutputFormat(capabilities: ImageProviderCapabilities | undefined, options: ImageOutputOptions) {
  return capabilities?.outputFormats?.includes(options.format) ? options.format : undefined;
}

/** 模型声明了 GIF 能力且选中 GIF 时返回帧数限制，否则 undefined。 */
export function gifLimits(capabilities: ImageProviderCapabilities | undefined, options: ImageOutputOptions) {
  return activeOutputFormat(capabilities, options) === "gif" ? capabilities?.gif : undefined;
}

/** 计算当前尺寸下的 GIF 合成画布预算及允许的最大帧数。 */
export function gifBudgetForSize(
  capabilities: ImageProviderCapabilities | undefined,
  options: ImageOutputOptions,
  size?: string
): GifCanvasBudgetResult | undefined {
  const limits = gifLimits(capabilities, options);
  if (!limits || !size) return undefined;
  const frameCount = /^\d+$/.test(options.frameCount) ? Number(options.frameCount) : limits.minFrames;
  return checkGifCanvasBudget(size, frameCount, limits);
}

/** GIF 帧参数或画布预算越界时的提示；无问题返回空串。 */
export function imageOutputError(capabilities: ImageProviderCapabilities | undefined, options: ImageOutputOptions, size?: string) {
  const limits = gifLimits(capabilities, options);
  if (!limits) return "";
  const frameCount = Number(options.frameCount);
  const frameDuration = Number(options.frameDurationMs);
  if (!/^\d+$/.test(options.frameCount) || frameCount < limits.minFrames || frameCount > limits.maxFrames) return `帧数需为 ${limits.minFrames}–${limits.maxFrames} 的整数`;
  if (!/^\d+$/.test(options.frameDurationMs) || frameDuration < limits.minFrameDurationMs) return `每帧时长需为不小于 ${limits.minFrameDurationMs} 的整数`;
  if (size) {
    const budget = checkGifCanvasBudget(size, frameCount, limits);
    if (!budget.ok) return budget.message;
  }
  return "";
}

/** 只为声明了对应能力的模型组装输出参数；帧参数只随 GIF 发送。 */
export function imageOutputParams(capabilities: ImageProviderCapabilities | undefined, options: ImageOutputOptions) {
  const params: Record<string, string | number> = {};
  const format = activeOutputFormat(capabilities, options);
  if (format) params.output_format = format;
  if (capabilities?.complexities?.includes(options.complexity)) params.complexity = options.complexity;
  if (gifLimits(capabilities, options)) {
    params.frame_count = Number(options.frameCount);
    params.frame_duration_ms = Number(options.frameDurationMs);
  }
  return params;
}

/** JPEG 与 GIF 不带 alpha 通道，透明背景只对 PNG / WebP 或未指定格式的模型开放。 */
export function supportsTransparentBackground(capabilities: ImageProviderCapabilities | undefined, options: ImageOutputOptions) {
  const format = activeOutputFormat(capabilities, options);
  return format === undefined || format === "png" || format === "webp";
}

export function outputOptionsFromParams(params: Record<string, unknown>): ImageOutputOptions {
  return {
    format: typeof params.output_format === "string" ? params.output_format : DEFAULT_IMAGE_OUTPUT_OPTIONS.format,
    complexity: typeof params.complexity === "string" ? params.complexity : DEFAULT_IMAGE_OUTPUT_OPTIONS.complexity,
    frameCount: typeof params.frame_count === "number" ? String(params.frame_count) : DEFAULT_IMAGE_OUTPUT_OPTIONS.frameCount,
    frameDurationMs: typeof params.frame_duration_ms === "number" ? String(params.frame_duration_ms) : DEFAULT_IMAGE_OUTPUT_OPTIONS.frameDurationMs
  };
}
