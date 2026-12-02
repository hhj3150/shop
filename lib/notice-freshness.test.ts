import { describe, it, expect } from "vitest";
import {
  isNoticeFresh,
  isRoundNoticeFresh,
  shouldSendShippedNotice,
  NOTICE_MAX_DAYS,
  ROUND_DELIVERED_MAX_DAYS,
  ROUND_SHIPPED_MAX_DAYS,
} from "@/lib/notice-freshness";

// 2026-12-02 실사고 — 지난 날짜 시트에서 빠진 출고 기록을 채우자 발송 문자가 11건 나갔다.
//   회장님 지시(같은 날): "지난 거 정리한다고 출고 버튼 누르면 문자 보내지 마라."
describe("isRoundNoticeFresh — 정기 회차의 지난 날짜 기록(백필)", () => {
  const today = "2026-12-02"; // 수요일

  it("실사고 재현: 일주일 전·몇 주 전 회차를 오늘 눌러도 발송 문자를 보내지 않는다", () => {
    expect(isRoundNoticeFresh("shipped", "2026-11-25", today)).toBe(false); // 지난주 수요일분 7건
    expect(isRoundNoticeFresh("shipped", "2026-10-19", today)).toBe(false);
    expect(isRoundNoticeFresh("shipped", "2026-10-13", today)).toBe(false);
    expect(isRoundNoticeFresh("shipped", "2026-10-06", today)).toBe(false);
  });

  it("발송 문자는 발송일이 오늘인 회차에만 — 하루라도 지났으면 보내지 않는다", () => {
    expect(isRoundNoticeFresh("shipped", "2026-12-02", today)).toBe(true);
    expect(isRoundNoticeFresh("shipped", "2026-12-01", today)).toBe(false); // 어제분
    // 금요일분(11/27)을 월요일(11/30)에 누르는 늦은 입력도 보내지 않는다.
    expect(isRoundNoticeFresh("shipped", "2026-11-27", "2026-11-30")).toBe(false);
    expect(ROUND_SHIPPED_MAX_DAYS).toBe(0);
  });

  it("미리 처리한 회차(발송일이 앞날)는 그대로 보낸다", () => {
    expect(isRoundNoticeFresh("shipped", "2026-12-04", today)).toBe(true);
  });

  it("배송완료 안내는 발송일 4일까지 — 채운 회차를 완료로 돌려도 문자가 나가지 않는다", () => {
    expect(isRoundNoticeFresh("delivered", "2026-12-01", today)).toBe(true); // 어제 보낸 것 도착 확인
    expect(isRoundNoticeFresh("delivered", "2026-11-28", today)).toBe(true); // D+4 경계
    expect(isRoundNoticeFresh("delivered", "2026-11-27", today)).toBe(false);
    // 12/2 에 채운 11/25 회차를 그날 '배송완료'로 돌리는 경우 — 7일 기준이면 문자가 또 나갔다.
    expect(isRoundNoticeFresh("delivered", "2026-11-25", today)).toBe(false);
    expect(isRoundNoticeFresh("delivered", "2026-10-13", today)).toBe(false);
    expect(ROUND_DELIVERED_MAX_DAYS).toBe(4);
  });

  it("회차 발송일을 모르면 막지 않는다(기존 규칙만 적용)", () => {
    expect(isRoundNoticeFresh("shipped", null, today)).toBe(true);
    expect(isRoundNoticeFresh("shipped", undefined, today)).toBe(true);
    expect(isRoundNoticeFresh("delivered", "", today)).toBe(true);
  });

  it("timestamptz 가 와도 날짜만 본다", () => {
    expect(isRoundNoticeFresh("shipped", "2026-11-25T00:00:00+00:00", today)).toBe(false);
    expect(isRoundNoticeFresh("shipped", "2026-12-02T00:00:00+00:00", today)).toBe(true);
  });
});

describe("shouldSendShippedNotice — 배송판에서 누른 출고에 문자를 보낼 것인가", () => {
  const today = "2026-12-02";
  const sub = { orderType: "구독", todayISO: today };
  const once = { orderType: "단품", todayISO: today };

  it("오늘 명단에서 누른 오늘 회차는 보낸다", () => {
    expect(shouldSendShippedNotice({ ...sub, shipISO: today, sheetDateISO: today })).toBe(true);
  });

  // 실사고 그대로: 11/25 · 10/13 · 10/6 · 10/19 명단으로 돌아가 출고를 눌렀다.
  it("지난 날짜 명단에서 누른 출고는 정기·단품 모두 보내지 않는다", () => {
    for (const d of ["2026-11-25", "2026-10-13", "2026-10-06", "2026-10-19", "2026-12-01"]) {
      expect(shouldSendShippedNotice({ ...sub, shipISO: d, sheetDateISO: d })).toBe(false);
      expect(shouldSendShippedNotice({ ...once, shipISO: d, sheetDateISO: d })).toBe(false);
    }
  });

  it("정기 회차는 발송일이 지났으면 어느 화면에서 누르든 보내지 않는다", () => {
    // 날짜 필터를 끈 화면(전체 보기)
    expect(shouldSendShippedNotice({ ...sub, shipISO: "2026-11-25", sheetDateISO: null })).toBe(false);
    // 오늘 명단에 섞여 보이더라도
    expect(shouldSendShippedNotice({ ...sub, shipISO: "2026-12-01", sheetDateISO: today })).toBe(false);
  });

  it("오늘 명단에 올라온 이월 단품은 실제로 오늘 나가는 것이므로 보낸다", () => {
    expect(shouldSendShippedNotice({ ...once, shipISO: "2026-11-30", sheetDateISO: today })).toBe(true);
    expect(shouldSendShippedNotice({ ...once, shipISO: today, sheetDateISO: today })).toBe(true);
  });

  it("앞날 명단에서 미리 처리하는 출고는 보낸다", () => {
    expect(shouldSendShippedNotice({ ...sub, shipISO: "2026-12-04", sheetDateISO: "2026-12-04" })).toBe(true);
    expect(shouldSendShippedNotice({ ...once, shipISO: "2026-12-04", sheetDateISO: "2026-12-04" })).toBe(true);
  });
});

describe("isNoticeFresh", () => {
  const today = "2026-08-28";

  it("최근 출고분은 안내를 보낸다", () => {
    expect(isNoticeFresh("2026-08-28", today)).toBe(true);
    expect(isNoticeFresh("2026-08-26", today)).toBe(true);
    expect(isNoticeFresh("2026-08-21", today)).toBe(true); // D+7 경계
  });

  it("오래된 출고분(지난 기록 정리)은 문자를 보내지 않는다", () => {
    expect(isNoticeFresh("2026-08-20", today)).toBe(false); // D+8
    // 실사고 재현: 6~8주 전 출고 건을 일괄 배송완료로 바꿔 문자가 무더기로 나갔다.
    expect(isNoticeFresh("2026-07-27", today)).toBe(false);
    expect(isNoticeFresh("2026-06-04", today)).toBe(false);
  });

  it("timestamptz 는 KST 달력일로 환산해 판정한다", () => {
    // 2026-08-21T15:30:00Z = KST 8/22 00:30 → D+6
    expect(isNoticeFresh("2026-08-21T15:30:00+00:00", today)).toBe(true);
    // 2026-08-20T14:00:00Z = KST 8/20 23:00 → D+8
    expect(isNoticeFresh("2026-08-20T14:00:00+00:00", today)).toBe(false);
  });

  it("이월 발송 회귀: 예정일이 지났어도 '실제 출고'가 최근이면 보낸다", () => {
    // 8/20 예정분을 8/28에 뒤늦게 보낸 건 — 예정일로 재면 D+8 이라 정상 안내가 막힌다.
    expect(isNoticeFresh("2026-08-20", today)).toBe(false); // 예정일 기준(옛 판정)
    expect(isNoticeFresh("2026-08-28T06:30:00+00:00", today)).toBe(true); // 실제 출고 기준
  });

  it("출고 시점을 모르거나 미래면 기존대로 보낸다(정상 1건 누락 방지)", () => {
    expect(isNoticeFresh(null, today)).toBe(true);
    expect(isNoticeFresh(undefined, today)).toBe(true);
    expect(isNoticeFresh("2026-08-31", today)).toBe(true);
  });

  it("기준일수는 조정 가능하다", () => {
    expect(isNoticeFresh("2026-08-20", today, 30)).toBe(true);
    expect(NOTICE_MAX_DAYS).toBe(7);
  });
});
