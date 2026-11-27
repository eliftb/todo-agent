// 日期统一使用 YYYY-MM-DD 字符串，按用户所在时区计算「今天」，避免服务器时区带来的偏差。

const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function todayIn(timeZone: string, now = new Date()): string {
  // en-CA 的日期格式恰好是 YYYY-MM-DD。
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(now);
}

export function addDays(date: string, days: number): string {
  const value = new Date(date + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function weekday(date: string): string {
  return weekdays[new Date(date + "T00:00:00Z").getUTCDay()]!;
}

/** 截止日期相对今天的中文描述，如「今天」「明天」「已逾期 2 天」。 */
export function describeDue(dueDate: string, today: string): string {
  const days = Math.round((Date.parse(dueDate) - Date.parse(today)) / 86_400_000);
  if (days === 0) return "今天";
  if (days === 1) return "明天";
  if (days === 2) return "后天";
  if (days < 0) return `已逾期 ${-days} 天`;
  return `${days} 天后`;
}

/** 给模型一份接下来两周的日历，相对日期（下周三、月底前）直接查表，不靠模型心算。 */
export function calendar(today: string, days = 14): string {
  const lines = [];
  for (let offset = 0; offset < days; offset++) {
    const date = addDays(today, offset);
    const label =
      offset === 0 ? "（今天）" : offset === 1 ? "（明天）" : offset === 2 ? "（后天）" : "";
    lines.push(`${date} ${weekday(date)}${label}`);
  }
  return lines.join("\n");
}
