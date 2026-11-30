import { describe, expect, it } from "vitest";
import { IMAGE_SIZE_PRESETS, resolveImageSize, parsePixelSize, validateImageSize, inferImageResolution, inferImageAspectRatio, calculateImageQuotaCost, checkGifCanvasBudget, GIF_MAX_CANVAS_PIXELS, GIF_MAX_FRAME_EDGE } from "../src/mediaSize.js";

describe("shared image size and quota contract", () => {
  it("resolves and round-trips every preset on a 16 pixel grid", () => {
    for (const [resolution, ratios] of Object.entries(IMAGE_SIZE_PRESETS)) {
      for (const [ratio, size] of Object.entries(ratios)) {
        expect(resolveImageSize(resolution.toLowerCase(), ratio)).toBe(size);
        expect(validateImageSize(size)).toBe(size);
        expect(inferImageResolution(size)).toBe(resolution);
        expect(inferImageAspectRatio(size)).toBe(ratio);
      }
    }
  });
  it("preserves auto and rejects invalid ratios, scales and pixel inputs", () => {
    expect(resolveImageSize("auto", "16:9")).toBe("auto");
    expect(resolveImageSize("4K", "auto")).toBe("auto");
    expect(() => resolveImageSize("8K", "1:1")).toThrow();
    expect(() => resolveImageSize("1K", "0:1")).toThrow();
    for (const size of ["0x1024", "1025x1024", "8192x8192", "1:1", "1024;1024"]) expect(() => validateImageSize(size)).toThrow();
    expect(parsePixelSize("9007199254740999x1")).toBeNull();
  });
  it("prices auto quality using the configured high rule for the same resolution", () => {
    const rules = [{ key: "resolution.2k.quality.high", amount: 9 }];
    expect(calculateImageQuotaCost(rules, "2K", "auto", 2)).toBe(18);
    expect(calculateImageQuotaCost([], "4K", "auto")).toBe(12);
    expect(calculateImageQuotaCost([], "auto", "auto")).toBe(12);
    expect(calculateImageQuotaCost([], "1K", "custom-quality")).toBe(3);
  });
});

describe("pricing boundaries", () => {
  it("uses configured 4K/high for auto and clamps requests to the API count limit", () => {
    const rules = [{ key: "resolution.4k.quality.high", amount: 17 }];
    expect(calculateImageQuotaCost(rules, "auto", "auto", 99)).toBe(136);
    expect(calculateImageQuotaCost(rules, "auto", "auto", 8)).toBe(136);
    expect(calculateImageQuotaCost(rules, "auto", "auto", 0)).toBe(17);
    expect(calculateImageQuotaCost(rules, "auto", "auto", NaN)).toBe(17);
    expect(calculateImageQuotaCost([{ key: "resolution.4k.quality.high", amount: 0 }], "auto", "auto")).toBe(0);
  });
  it("validates custom pixel area and edge limits without silently rounding", () => {
    expect(validateImageSize("1280x800")).toBe("1280x800");
    expect(inferImageResolution("1280x800")).toBe("1K");
    expect(validateImageSize("8192x4096")).toBe("8192x4096");
    expect(() => validateImageSize("8192x4112")).toThrow();
    expect(() => validateImageSize("8208x16")).toThrow();
    expect(() => validateImageSize("1281x800")).toThrow();
  });
});

describe("GIF composite canvas budget", () => {
  it("allows auto size and exact canvas boundaries", () => {
    expect(checkGifCanvasBudget("auto", 16)).toEqual({ ok: true, maxFrames: 16 });
    expect(checkGifCanvasBudget("1024x1024", 7)).toEqual({ ok: true, maxFrames: 7 });
    expect(checkGifCanvasBudget("512x512", 16)).toEqual({ ok: true, maxFrames: 16 });
    // Exact 8,294,400 budget: 2880 * 1440 * 2 = 8,294,400
    expect(2880 * 1440 * 2).toBe(GIF_MAX_CANVAS_PIXELS);
    expect(checkGifCanvasBudget("2880x1440", 2)).toEqual({ ok: true, maxFrames: 2 });
  });

  it("rejects frames exceeding canvas budget and reports allowed max frames", () => {
    const over = checkGifCanvasBudget("1024x1024", 8);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.reason).toBe("canvas");
      expect(over.maxFrames).toBe(7);
      expect(over.message).toContain("最多支持 7 帧");
    }
  });

  it("rejects 4K presets that cannot fit 2 frames and suggests a 1K preset", () => {
    const over4k = checkGifCanvasBudget("3312x2480", 16);
    expect(over4k.ok).toBe(false);
    if (!over4k.ok) {
      expect(over4k.reason).toBe("canvas");
      expect(over4k.maxFrames).toBe(0);
      expect(over4k.message).toContain("1024x768");
      expect(over4k.message).toContain("最多 10 帧");
    }
  });

  it("rejects single-frame edges over 3840px even within total pixel budget", () => {
    const wide = checkGifCanvasBudget("3856x512", 2);
    expect(3856 * 512 * 2).toBeLessThan(GIF_MAX_CANVAS_PIXELS);
    expect(wide.ok).toBe(false);
    if (!wide.ok) {
      expect(wide.reason).toBe("edge");
      expect(wide.maxFrames).toBe(0);
      expect(wide.message).toContain(String(GIF_MAX_FRAME_EDGE));
    }
  });
});
