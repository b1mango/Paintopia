import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, preloadApp } from "../src/app/App";
import type { PaintopiaUser } from "../src/app/appTypes";
import { ApiRequestError, apiClient } from "../src/lib/apiClient";
import { AUTH_SUMMARY_STORAGE_KEY } from "../src/lib/authSummary";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/app/create");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).startsWith("/api/assets?scope=mine&")) {
      return new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 }), { status: 200 });
    }
    throw new Error("Unexpected unmocked fetch: " + String(input));
  });
  vi.spyOn(apiClient, "getDailyCheckIn").mockResolvedValue({
    day: "2026-11-30",
    timeZone: "Asia/Shanghai",
    checkedIn: true,
    reward: 5,
    remainingQuota: 88,
    nextResetAt: "2026-12-01T00:00:00.000Z"
  });
  vi.spyOn(apiClient, "listQuotaPricing").mockResolvedValue([]);
  vi.spyOn(apiClient, "listImageCapabilities").mockResolvedValue({ models: [] });
  vi.spyOn(apiClient, "getAdminGenerationStats").mockResolvedValue({
    total: 0,
    completed: 0,
    succeeded: 0,
    failed: 0,
    running: 0,
    queued: 0,
    successRate: 0,
    averageDurationMs: 0
  });
  vi.spyOn(apiClient, "listGenerationHistory").mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
  vi.spyOn(apiClient, "logout").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("App auth summary boot flow", () => {
  it("renders shell and page skeleton immediately on cache hit, gates admin UI until /auth/me resolves, and updates summary", async () => {
    window.history.replaceState({}, "", "/app/config");
    localStorage.setItem(AUTH_SUMMARY_STORAGE_KEY, JSON.stringify({
      id: "admin-1",
      displayName: "old-admin",
      role: "admin"
    }));
    const meDeferred = deferred<PaintopiaUser>();
    vi.spyOn(apiClient, "me").mockReturnValue(meDeferred.promise);

    render(<App />);

    // 外壳与当前页骨架立即渲染，不阻塞在 boot-screen
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    expect(screen.getByTestId("page-skeleton")).toBeInTheDocument();
    expect(screen.queryByText("Paintopia", { selector: ".boot-screen" })).not.toBeInTheDocument();

    // 校验未通过前，管理员界面与后台请求均不得显示或执行
    expect(screen.queryByRole("navigation", { name: "配置导航" })).not.toBeInTheDocument();
    expect(apiClient.getAdminGenerationStats).not.toHaveBeenCalled();
    expect(apiClient.getDailyCheckIn).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "用户菜单" }));
    expect(screen.queryByRole("menuitem", { name: "管理后台" })).not.toBeInTheDocument();
    expect(screen.queryByText("管理员")).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });

    // /auth/me 校验通过后更新本地摘要并放开管理员界面
    meDeferred.resolve({
      id: "admin-1",
      email: "new-admin@paintopia.local",
      role: "admin",
      quota: 88
    });

    await waitFor(() => {
      expect(screen.queryByTestId("page-skeleton")).not.toBeInTheDocument();
    });
    expect(await screen.findByRole("navigation", { name: "配置导航" })).toBeInTheDocument();
    expect(screen.getByTitle("剩余额度")).toHaveTextContent("余 88");

    fireEvent.click(screen.getByRole("button", { name: "用户菜单" }));
    expect(screen.getByRole("menuitem", { name: "管理后台" })).toBeInTheDocument();

    const stored = JSON.parse(localStorage.getItem(AUTH_SUMMARY_STORAGE_KEY) ?? "null") as Record<string, unknown>;
    expect(stored).toEqual({
      id: "admin-1",
      displayName: "new-admin",
      role: "admin"
    });
    expect(stored.token).toBeUndefined();

    // 登出时清除本地摘要
    fireEvent.click(screen.getByRole("menuitem", { name: "退出登录" }));
    await waitFor(() => {
      expect(localStorage.getItem(AUTH_SUMMARY_STORAGE_KEY)).toBeNull();
    });
    expect(window.location.pathname).toBe("/login");
  });

  it("clears cached summary and returns to login page when /auth/me responds 401", async () => {
    window.history.replaceState({}, "", "/app/gallery");
    localStorage.setItem(AUTH_SUMMARY_STORAGE_KEY, JSON.stringify({
      id: "user-1",
      displayName: "alice",
      role: "user"
    }));
    const meDeferred = deferred<PaintopiaUser>();
    vi.spyOn(apiClient, "me").mockReturnValue(meDeferred.promise);

    render(<App />);

    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    expect(screen.getByTestId("page-skeleton")).toBeInTheDocument();

    meDeferred.reject(new ApiRequestError("未登录", 401));

    await waitFor(() => {
      expect(localStorage.getItem(AUTH_SUMMARY_STORAGE_KEY)).toBeNull();
      expect(window.location.pathname).toBe("/login");
    });
    expect(screen.queryByTestId("app-shell")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "入境" })).toBeInTheDocument();
  });

  it("preserves blocking boot-screen behavior when no cached summary exists", async () => {
    window.history.replaceState({}, "", "/app/create");
    const meDeferred = deferred<PaintopiaUser>();
    vi.spyOn(apiClient, "me").mockReturnValue(meDeferred.promise);

    render(<App />);

    expect(screen.getByText("Paintopia")).toHaveClass("boot-screen");
    expect(screen.queryByTestId("app-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("page-skeleton")).not.toBeInTheDocument();

    meDeferred.resolve({
      id: "user-2",
      email: "bob@paintopia.local",
      role: "user",
      quota: 50
    });

    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    expect(screen.queryByTestId("page-skeleton")).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(AUTH_SUMMARY_STORAGE_KEY) ?? "null")).toEqual({
      id: "user-2",
      displayName: "bob",
      role: "user"
    });
  });

  it("retries /auth/me with 1s, 2s, 4s backoff on non-401 errors and unlocks after retry succeeds", async () => {
    await preloadApp();
    vi.useFakeTimers();

    window.history.replaceState({}, "", "/app/config");
    localStorage.setItem(AUTH_SUMMARY_STORAGE_KEY, JSON.stringify({
      id: "admin-1",
      displayName: "cached-admin",
      role: "admin"
    }));

    const meSpy = vi.spyOn(apiClient, "me")
      .mockRejectedValueOnce(new ApiRequestError("服务暂时不可用", 503))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({
        id: "admin-1",
        email: "verified-admin@paintopia.local",
        role: "admin",
        quota: 88
      });

    render(<App />);
    await act(async () => { await Promise.resolve(); });

    expect(meSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("page-skeleton")).toBeInTheDocument();
    expect(screen.queryByText("连接服务器失败")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "配置导航" })).not.toBeInTheDocument();

    // 1s 后第 1 次自动重试，再次非 401 失败
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(meSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("page-skeleton")).toBeInTheDocument();
    expect(screen.queryByText("连接服务器失败")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "配置导航" })).not.toBeInTheDocument();

    // 2s 后第 2 次自动重试成功，放开管理员界面并更新摘要
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(meSpy).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId("page-skeleton")).not.toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "配置导航" })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(AUTH_SUMMARY_STORAGE_KEY) ?? "null")).toEqual({
      id: "admin-1",
      displayName: "verified-admin",
      role: "admin"
    });
  });

  it("shows error notice and retry button after 3 failed retries, keeps summary and admin gate, and recovers on manual retry", async () => {
    await preloadApp();
    vi.useFakeTimers();

    window.history.replaceState({}, "", "/app/config");
    const cached = { id: "admin-1", displayName: "cached-admin", role: "admin" };
    localStorage.setItem(AUTH_SUMMARY_STORAGE_KEY, JSON.stringify(cached));

    const meSpy = vi.spyOn(apiClient, "me")
      .mockRejectedValueOnce(new ApiRequestError("网关超时", 504))
      .mockRejectedValueOnce(new ApiRequestError("网关超时", 504))
      .mockRejectedValueOnce(new ApiRequestError("网关超时", 504))
      .mockRejectedValueOnce(new ApiRequestError("网关超时", 504))
      .mockResolvedValueOnce({
        id: "admin-1",
        email: "recovered-admin@paintopia.local",
        role: "admin",
        quota: 88
      });

    render(<App />);
    await act(async () => { await Promise.resolve(); });
    expect(meSpy).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(meSpy).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(meSpy).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("连接服务器失败")).not.toBeInTheDocument();

    // 第 3 次重试（间隔 4s）也失败后，展示错误与重试按钮
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(meSpy).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId("page-skeleton")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("连接服务器失败");
    const retryButton = screen.getByRole("button", { name: "重试" });
    expect(retryButton).toBeInTheDocument();

    // 既不放开管理员界面，也不清除缓存摘要
    expect(screen.queryByRole("navigation", { name: "配置导航" })).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(AUTH_SUMMARY_STORAGE_KEY) ?? "null")).toEqual(cached);

    // 点击重试按钮后重新校验并成功恢复
    fireEvent.click(retryButton);
    await act(async () => { await Promise.resolve(); });
    expect(meSpy).toHaveBeenCalledTimes(5);
    expect(screen.queryByText("连接服务器失败")).not.toBeInTheDocument();
    expect(screen.queryByTestId("page-skeleton")).not.toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "配置导航" })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(AUTH_SUMMARY_STORAGE_KEY) ?? "null")).toEqual({
      id: "admin-1",
      displayName: "recovered-admin",
      role: "admin"
    });
  });
});
