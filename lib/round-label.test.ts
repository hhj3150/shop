// 발송 문자의 회차 표기 — 확정 회차 기준.
//   2026-12-02 실제로 나간 문자: 8회를 다 받은 손님에게 "8회 중 1번째"(+ '첫 박스' 안내),
//   12회를 다 받은 손님에게 "12회 중 7번째". 달력으로만 세서 배송판과 어긋났다.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { confirmedRoundAt, roundSuffix } from "./round-label";
import { shippedRoundsBeforeBySlot, type RoundBaseline } from "./round-baseline";

describe("confirmedRoundAt", () => {
  const base = { confirmedCount: 4, confirmedAt: "2026-11-24", total: 8 };

  it("확정 뒤 첫 회차 = 확정 회차 + 1", () => {
    expect(confirmedRoundAt({ ...base, shipISO: "2026-11-25", shippedDates: [] })).toBe(5);
  });

  it("확정일 뒤 · 이 발송일 전의 출고를 더한다(같은 날은 한 번)", () => {
    expect(
      confirmedRoundAt({
        ...base,
        shipISO: "2026-12-09",
        shippedDates: ["2026-11-25", "2026-12-02", "2026-12-02"],
      })
    ).toBe(7);
  });

  it("이 회차 자신의 기록·확정일 이전 기록·앞날 기록은 세지 않는다", () => {
    expect(
      confirmedRoundAt({
        ...base,
        shipISO: "2026-12-02",
        shippedDates: ["2026-10-13", "2026-11-24", "2026-11-25", "2026-12-02", "2026-12-09"],
      })
    ).toBe(6);
  });

  // 실사고 그대로: 8회 확정(11/23) 구독의 10/6 회차를 뒤늦게 눌렀다 → "8회 중 1번째"가 찍혔다.
  it("확정일보다 앞선 회차는 순번을 알 수 없다 — 틀린 숫자를 찍지 않는다", () => {
    expect(
      confirmedRoundAt({
        confirmedCount: 8,
        confirmedAt: "2026-11-23",
        total: 8,
        shipISO: "2026-10-06",
        shippedDates: [],
      })
    ).toBeNull();
  });

  it("확정일 당일 회차는 확정값의 마지막 회차다", () => {
    expect(confirmedRoundAt({ ...base, shipISO: "2026-11-24", shippedDates: [] })).toBe(4);
  });

  it("결제 회차를 넘지 않고 1보다 작지 않다", () => {
    expect(
      confirmedRoundAt({ confirmedCount: 8, confirmedAt: "2026-11-24", total: 8, shipISO: "2026-12-02", shippedDates: [] })
    ).toBe(8);
    expect(
      confirmedRoundAt({ confirmedCount: 0, confirmedAt: "2026-11-24", total: 8, shipISO: "2026-11-24", shippedDates: [] })
    ).toBe(1);
  });

  it("결제 회차를 모르면 표기하지 않는다", () => {
    expect(confirmedRoundAt({ ...base, total: 0, shipISO: "2026-11-25", shippedDates: [] })).toBeNull();
  });

  it("timestamptz 가 섞여 와도 날짜만 본다", () => {
    expect(
      confirmedRoundAt({
        ...base,
        confirmedAt: "2026-11-24T00:00:00+09:00",
        shipISO: "2026-12-02",
        shippedDates: ["2026-11-25T03:00:00Z"],
      })
    ).toBe(6);
  });

  // 문자의 회차가 배송판의 회차와 같아야 한다 — 배송판은 '그 전까지 나간 수 + 1' 이다.
  it("배송판(shippedRoundsBeforeBySlot)과 같은 숫자를 낸다", () => {
    const dates = ["2026-11-25", "2026-12-02"];
    const baselines = new Map<number, RoundBaseline>([
      [1, { confirmedCount: 4, confirmedAt: "2026-11-24" }],
    ]);
    const before = shippedRoundsBeforeBySlot(
      dates.map((d) => `O|${d}`),
      new Map([["O", 1]]),
      baselines
    );
    for (const shipISO of ["2026-11-25", "2026-12-02", "2026-12-09"]) {
      expect(confirmedRoundAt({ ...base, shipISO, shippedDates: dates })).toBe(
        (before(1, shipISO) as number) + 1
      );
    }
  });
});

describe("roundSuffix", () => {
  it("마지막 회차는 그렇게 알린다", () => {
    expect(roundSuffix(5, 12)).toBe(" (12회 중 5번째)");
    expect(roundSuffix(12, 12)).toBe(" (12회 중 마지막 12번째)");
  });
  it("회차를 모르면 아무것도 붙이지 않는다", () => {
    expect(roundSuffix(null, 12)).toBe("");
    expect(roundSuffix(3, 0)).toBe("");
  });
});

// 서버(/api/notify)가 실제로 이 함수를 쓰는지 고정한다.
describe("/api/notify — 발송 문자 회차는 확정 회차로 센다", () => {
  const route = readFileSync(join(__dirname, "..", "app/api/notify/route.ts"), "utf8");

  it("확정 기준점(확정 회차·확정일)을 슬롯에서 읽는다", () => {
    expect(route).toMatch(/rounds_confirmed_count, rounds_confirmed_at/);
  });

  it("확정한 구독은 confirmedRoundAt 으로, 확정 전 구독만 달력으로 센다", () => {
    expect(route).toMatch(/confirmedRoundAt\(\{/);
    expect(route).toMatch(/dispatchScheduleForSlot\(picked\.slot, picked\.blockWeeks, shipISO\)/);
  });

  it("총 회차는 원주문 + 입금확인된 연장주문의 합이다", () => {
    expect(route).toMatch(/\.eq\("renews_slot_id", /);
    expect(route).toMatch(/CONFIRMED_STATUSES/);
  });

  // 회차를 지정하지 않은 안내가 '미리 처리한 앞날 회차'를 최신으로 잡지 않게 한다.
  it("회차를 지정하지 않으면 오늘까지의 회차 중 발송일이 가장 늦은 것을 본다", () => {
    expect(route).toMatch(/\.lte\("ship_date", todayISO\)/);
  });

  // 시스템이 메운 회차는 주문 행에 직전 회차의 송장이 남아 있다 — 그 번호를 실어 보내면 안 된다.
  it("정기 회차의 송장은 그 회차 기록(shipment_log)에서 읽는다", () => {
    expect(route).toMatch(/select\("ship_date, shipped_at, courier, tracking_no"\)/);
  });
});
