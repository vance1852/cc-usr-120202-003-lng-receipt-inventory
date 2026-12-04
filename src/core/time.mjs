import { DomainError } from "./errors.mjs";

/**
 * 演练时钟允许整数刻度，真实入口使用 ISO 时间串。
 * 统一折算成可比较的数值，只在需要排序或判断包含关系时调用。
 */
export function toMillis(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw new DomainError("INVALID_TIME", `无法解释的时间值：${String(value)}`);
}

export function timeLte(a, b) {
  return toMillis(a) <= toMillis(b);
}

export function timeLt(a, b) {
  return toMillis(a) < toMillis(b);
}
