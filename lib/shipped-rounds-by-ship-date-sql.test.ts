// 발송 회차는 '발송일'로만 센다 — 서버(SQL)와 배송판(JS)이 같은 규칙이어야 한다.
//
//   2026-12-02 실사고: 운영 DB 의 slot_shipped_rounds 에 "확정일 뒤에 '기록된' 출고도 센다"는
//   조건이 붙어 있었다. 지난 날짜의 빠진 기록을 뒤늦게 채우자(백필) 이미 확정값에 든 회차가
//   한 번 더 세어져, 서버는 13/12회 · 배송판은 12/12회로 갈렸다. 서버 숫자는 해지 환불액과
//   손님 마이페이지에 쓰인다 — 손님이 받지 않은 회차만큼 환불이 줄어드는 방향이다.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { shippedRoundsBeforeBySlot, type RoundBaseline } from "@/lib/round-baseline";

const sql = readFileSync(
  fileURLToPath(new URL("../supabase/migration-shipped-rounds-by-ship-date.sql", import.meta.url)),
  "utf8"
);

/** 주석(-- …)을 걷어낸 실행 SQL. 주석 속 문구를 근거로 삼지 않기 위해서다. */
const runnable = sql
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("--"))
  .join("\n");

describe("migration-shipped-rounds-by-ship-date.sql", () => {
  it("확정일 '뒤' 발송일만 더한다", () => {
    expect(runnable).toMatch(/sl\.ship_date > s\.rounds_confirmed_at/);
    expect(runnable).not.toMatch(/sl\.ship_date >= s\.rounds_confirmed_at/);
  });

  // ★ 이 테스트가 막는 것: 기록 시각으로 세는 조건이 되돌아오는 일.
  it("기록한 시각(shipped_at · deducted_at)으로는 세지 않는다", () => {
    expect(runnable).not.toMatch(/shipped_at/);
    expect(runnable).not.toMatch(/deducted_at/);
    expect(runnable).not.toMatch(/at time zone/i);
  });

  it("한 날짜 = 한 회차(distinct), 원주문·연장주문 발송을 모두 센다", () => {
    expect(runnable).toMatch(/count\(distinct sl\.ship_date\)/);
    expect(runnable).toMatch(/sl\.order_id = s\.order_id/);
    expect(runnable).toMatch(/renews_slot_id = s\.id/);
  });

  it("미확정 슬롯은 null 을 돌려준다 — 옛 계산이 그대로 돈다", () => {
    expect(runnable).toMatch(
      /when s\.rounds_confirmed_count is null or s\.rounds_confirmed_at is null then null/
    );
  });

  it("조건을 무력화하는 상수가 섞여 있지 않다", () => {
    expect(/\bfalse\s+and\b/i.test(runnable)).toBe(false);
    expect(/\btrue\s+or\b/i.test(runnable)).toBe(false);
  });

  it("시그니처·성질을 바꾸지 않는다(호출처·권한 유지)", () => {
    expect(runnable).toMatch(/create or replace function public\.slot_shipped_rounds\(p_slot_id bigint\)/);
    expect(runnable).toMatch(/returns int/);
    expect(runnable).toMatch(/\bstable\b/);
    expect(/security definer/i.test(runnable)).toBe(false);
  });
});

// 같은 규칙을 배송판 쪽(JS)에서도 못박는다 — 지난 날짜 기록을 채워도 회차가 늘지 않는다.
describe("배송판(JS)도 같은 규칙 — 지난 날짜 기록(백필)은 회차를 늘리지 않는다", () => {
  const slotIdByOrder = new Map<string, number>([["order-28", 28]]);
  const baselines = new Map<number, RoundBaseline>([
    [28, { confirmedCount: 12, confirmedAt: "2026-10-20" }],
  ]);

  it("실사고 재현: 12회 확정(10/20) 뒤 10/13분 기록을 채워도 12회 그대로다", () => {
    const before = shippedRoundsBeforeBySlot([], slotIdByOrder, baselines);
    const after = shippedRoundsBeforeBySlot(["order-28|2026-10-13"], slotIdByOrder, baselines);
    expect(before(28, "2026-12-08")).toBe(12);
    expect(after(28, "2026-12-08")).toBe(12);
  });

  it("확정일 뒤 발송일의 기록은 센다", () => {
    const f = shippedRoundsBeforeBySlot(["order-28|2026-10-27"], slotIdByOrder, baselines);
    expect(f(28, "2026-12-08")).toBe(13);
  });

  it("확정일 당일 발송분은 확정값에 들어 있다 — 다시 세지 않는다", () => {
    const f = shippedRoundsBeforeBySlot(["order-28|2026-10-20"], slotIdByOrder, baselines);
    expect(f(28, "2026-12-08")).toBe(12);
  });
});
