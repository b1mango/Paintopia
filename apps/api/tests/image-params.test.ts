import { describe, expect, it } from "vitest";
import { modelImageCapabilities, validateGifCanvasBudget } from "../src/services/imageParams";

describe("modelImageCapabilities", () => {
  it.each(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"])("omits GIF for %s until the channel enables gifVerified", (model) => {
    expect(modelImageCapabilities(model, { supportsStreaming: true, qualities: ["high"] })).toEqual({
      supportsStreaming: true,
      qualities: ["high"],
      sizeField: "size",
      resolutionField: null,
      outputFormats: ["png", "jpeg", "webp"],
      complexities: ["low", "medium", "high"]
    });
  });

  it.each(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"])("exposes GIF format and limits for %s when gifVerified is true", (model) => {
    expect(modelImageCapabilities(model, { supportsStreaming: true, gifVerified: true, qualities: ["high"] })).toEqual({
      supportsStreaming: true,
      gifVerified: true,
      qualities: ["high"],
      sizeField: "size",
      resolutionField: null,
      outputFormats: ["png", "jpeg", "webp", "gif"],
      complexities: ["low", "medium", "high"],
      gif: { minFrames: 2, maxFrames: 16, minFrameDurationMs: 20 }
    });
  });

  it("keeps configured capabilities unchanged for other models", () => {
    const configured = { supportsStreaming: true, sizeField: "image_size" as const };
    expect(modelImageCapabilities("gpt-image-2", configured)).toEqual(configured);
    expect(modelImageCapabilities("gpt-image-2")).toEqual({});
  });
});

describe("validateGifCanvasBudget", () => {
  it("allows non-GIF, auto size, and within-budget GIF sizes", () => {
    expect(() => validateGifCanvasBudget({ output_format: "png", size: "3312x2480" })).not.toThrow();
    expect(() => validateGifCanvasBudget({ output_format: "gif", size: "auto", frame_count: 16 })).not.toThrow();
    expect(() => validateGifCanvasBudget({ output_format: "gif", size: "1024x1024", frame_count: 7 })).not.toThrow();
  });

  it("rejects over-budget GIF combinations and oversized edges", () => {
    expect(() => validateGifCanvasBudget({ output_format: "gif", size: "1024x1024", frame_count: 8 })).toThrow(/最多支持 7 帧/);
    expect(() => validateGifCanvasBudget({ output_format: "gif", size: "3312x2480", frame_count: 16 })).toThrow(/1024x768/);
    expect(() => validateGifCanvasBudget({ output_format: "gif", size: "3856x512", frame_count: 2 })).toThrow(/3840/);
  });
});
