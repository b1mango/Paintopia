import type { PaintopiaUser } from "../app/appTypes";

export const AUTH_SUMMARY_STORAGE_KEY = "paintopia.auth.summary";

export type CachedAuthSummary = {
  id: string;
  displayName: string;
  role: "admin" | "user";
};

export function createAuthSummary(user: PaintopiaUser): CachedAuthSummary {
  const displayName = user.email.split("@")[0] || user.email;
  return {
    id: user.id ?? user.email,
    displayName,
    role: user.role
  };
}

export function userFromAuthSummary(summary: CachedAuthSummary): PaintopiaUser {
  return {
    id: summary.id,
    email: summary.displayName,
    role: summary.role,
    quota: 0
  };
}

export function loadAuthSummary(): CachedAuthSummary | null {
  try {
    const raw = localStorage.getItem(AUTH_SUMMARY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.id !== "string" ||
      !record.id.trim() ||
      typeof record.displayName !== "string" ||
      !record.displayName.trim() ||
      (record.role !== "admin" && record.role !== "user")
    ) {
      return null;
    }
    return {
      id: record.id,
      displayName: record.displayName,
      role: record.role
    };
  } catch {
    return null;
  }
}

export function saveAuthSummary(user: PaintopiaUser): void {
  try {
    localStorage.setItem(AUTH_SUMMARY_STORAGE_KEY, JSON.stringify(createAuthSummary(user)));
  } catch {
    // 隐私模式或存储受限时跳过缓存，仍可正常登录使用
  }
}

export function clearAuthSummary(): void {
  try {
    localStorage.removeItem(AUTH_SUMMARY_STORAGE_KEY);
  } catch {
    // 存储不可用时忽略
  }
}
