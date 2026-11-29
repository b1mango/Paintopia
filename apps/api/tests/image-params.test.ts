import { describe, expect, it } from "vitest";
import { modelImageCapabilities } from "../src/services/imageParams";

describe("modelImageCapabilities", () => {
  it.each(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"])("describes output formats, complexity and GIF limits for %s", (model) => {
    expect(modelImageCapabilities(model, { supportsStreaming: true, qualities: ["high"] })).toEqual({
      supportsStreaming: true,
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
