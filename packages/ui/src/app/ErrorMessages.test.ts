import { setActiveLocale } from "@veloom/shared/I18n.js";
import { afterEach, describe, expect, it } from "vitest";
import { formatIpcError } from "./ErrorMessages.js";

afterEach(() => {
  setActiveLocale("zh-CN");
});

describe("formatIpcError bilingual human-readable translation", () => {
  it("strips Electron IPC invocation prefixes and translates low-level OS/DB/network/HTTP errors in zh-CN", () => {
    setActiveLocale("zh-CN");
    expect(
      formatIpcError(
        new Error(
          "Error invoking remote method 'veloom:files:readText': Error: EACCES: permission denied, open '/etc/secret'"
        )
      )
    ).toContain("没有访问权限");
    expect(formatIpcError("ENOENT: no such file or directory")).toContain("不存在");
    expect(formatIpcError("ENOSPC: no space left on device")).toContain("磁盘空间不足");
    expect(formatIpcError("EBUSY: resource busy or locked")).toContain("其他应用占用");
    expect(formatIpcError("SQLITE_BUSY: database is locked")).toContain("本地数据库正忙");
    expect(formatIpcError("SQLITE_CORRUPT: database disk image is malformed")).toContain("存储与备份");
    expect(formatIpcError("TypeError: fetch failed (ECONNREFUSED)")).toContain("网络连接失败");
    expect(formatIpcError("HTTP 401 Unauthorized: invalid_api_key")).toContain("凭据无效或已过期");
    expect(formatIpcError("HTTP 403 Forbidden")).toContain("拒绝了本次请求");
    expect(formatIpcError("429 Too Many Requests: rate_limit_exceeded")).toContain("速率或配额上限");
    expect(formatIpcError("503 Service Unavailable")).toContain("暂时不可用");
    expect(formatIpcError("AbortError: The operation was aborted")).toContain("已取消");
  });

  it("translates low-level errors cleanly in en-US", () => {
    setActiveLocale("en-US");
    expect(formatIpcError("Error invoking remote method 'x': EACCES permission denied")).toContain(
      "Permission denied"
    );
    expect(formatIpcError("SQLITE_BUSY: database is locked")).toContain("Local database is busy");
    expect(formatIpcError("HTTP 401 Unauthorized")).toContain("Credentials invalid or expired");
    expect(formatIpcError("429 rate limit exceeded")).toContain("Rate limit or quota reached");
    expect(formatIpcError("fetch failed")).toContain("Network or endpoint unreachable");
    expect(formatIpcError("", "Custom fallback")).toBe("Custom fallback");
  });

  it("preserves explicit localized domain errors and avoids false-matching plain numbers", () => {
    setActiveLocale("zh-CN");
    const domainMsg = "不能将示例空间创建在应用内部数据目录中，请选择独立的本地文件夹";
    expect(
      formatIpcError(
        new Error(`Error invoking remote method 'veloom:projects:createShowcase': Error: ${domainMsg}`)
      )
    ).toBe(domainMsg);
    expect(formatIpcError("Syntax error on line 401")).toBe("Syntax error on line 401");
    expect(formatIpcError("Failed parsing 429 rows from CSV")).toBe("Failed parsing 429 rows from CSV");
    expect(formatIpcError("Worksheet has 503 empty cells")).toBe("Worksheet has 503 empty cells");
    expect(formatIpcError("Unauthorized window cannot open files in a detached workbench window")).toBe(
      "Unauthorized window cannot open files in a detached workbench window"
    );
    expect(formatIpcError("Rejected: cross-session send rate limit exceeded (5/min). Retry after 12s.")).toBe(
      "Rejected: cross-session send rate limit exceeded (5/min). Retry after 12s."
    );
    expect(
      formatIpcError(
        "Microphone permission denied. Allow Veloom in System Settings → Privacy & Security → Microphone."
      )
    ).toBe(
      "Microphone permission denied. Allow Veloom in System Settings → Privacy & Security → Microphone."
    );
    expect(formatIpcError("HTTP/1.1 401 Unauthorized")).toContain("凭据无效或已过期");
    expect(formatIpcError("Request failed with status code 403")).toContain("拒绝了本次请求");
    expect(formatIpcError("HTTP/2 429 Too Many Requests")).toContain("速率或配额上限");
    expect(formatIpcError("Request failed with status code 401")).toContain("凭据无效或已过期");
    expect(formatIpcError("Request failed with status 502")).toContain("暂时不可用");
    expect(formatIpcError("TimeoutError: The operation was aborted due to timeout")).toContain("超时");
    expect(formatIpcError("spawn codex ENOENT")).toContain("codex");
    expect(formatIpcError("Export service unavailable")).toBe("Export service unavailable");
  });
});
