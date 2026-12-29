// DST-aware weekday slot helpers for the reply-guard suites (same maths as
// replyguard.scfallback.test.ts). Every weekday / slot a test names is
// computed from Date.now(): never a fixed date.

/** Next two weekdays (PT) at least 2 days out. */
export function weekdays(): Date[] {
  const out: Date[] = [];
  for (let d = 2; out.length < 2; d++) {
    const t = new Date(Date.now() + d * 86400_000);
    const wd = t.toLocaleDateString("en-US", { weekday: "short", timeZone: "America/Los_Angeles" });
    if (wd !== "Sat" && wd !== "Sun") out.push(t);
  }
  return out;
}

export const ymd = (t: Date): string => t.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });

/** UTC ISO instant for <ymd> <hour>:00 in America/Los_Angeles. */
export function ptToUtcIso(day: string, hour: number): string {
  const guess = new Date(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);
  const ptHour = Number(guess.toLocaleString("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/Los_Angeles" }));
  const offsetH = (hour - ptHour + 24) % 24; // 7 (PDT) or 8 (PST)
  return new Date(guess.getTime() + offsetH * 3600_000).toISOString().replace(".000Z", "Z");
}

export const dayName = (t: Date): string => t.toLocaleDateString("en-US", { weekday: "long", timeZone: "America/Los_Angeles" });

/** The two open slots every stub serves: weekday A 10:00 PT, weekday B 13:00 PT. */
export function openSlotFixture(): { open: string[]; slotA: string; slotB: string; dayA: string; dayB: string } {
  const [a, b] = weekdays();
  return {
    open: [ptToUtcIso(ymd(a), 10), ptToUtcIso(ymd(b), 13)],
    slotA: `${dayName(a)} 10:00 AM PT`,
    slotB: `${dayName(b)} 1:00 PM PT`,
    dayA: dayName(a),
    dayB: dayName(b),
  };
}
