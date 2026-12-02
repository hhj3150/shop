import { describe, it, expect } from "vitest";
import {
  cancelledButActiveSlots,
  paidRoundsForSlot,
  roundsUsedUpSlots,
  splitRoundsUsedUp,
  shipmentGapSlots,
  SHIPMENT_GAP_THRESHOLD,
  stalePendingRenewals,
  STALE_RENEWAL_DAYS,
  effectiveShippedBySlot,
} from "./slot-integrity";
import type { RawBlock } from "./subscription-timeline";

type S = {
  id: number;
  order_id: string | null;
  status: string;
  started_at: string | null;
  first_ship_date: string | null;
  paused: boolean;
  paused_at: string | null;
  paused_days: number;
  extended_weeks: number | null;
};
type O = { id: string; status: string; block_weeks: number | null };

function slot(over: Partial<S> & { id: number }): S {
  return {
    order_id: `ord-${over.id}`,
    status: "활성",
    started_at: "2026-06-01", // 월요일
    first_ship_date: null,
    paused: false,
    paused_at: null,
    paused_days: 0,
    extended_weeks: 0,
    ...over,
  };
}
function order(over: Partial<O> & { id: string }): O {
  return { status: "입금확인", block_weeks: 12, ...over };
}
const byId = (rows: O[]) => new Map(rows.map((o) => [o.id, o]));

// 회차만 중요한 블록(품목·배송비는 이 판정에 쓰이지 않는다).
function block(orderId: string, weeks: number): RawBlock {
  return { orderId, weeks, shippingPerWeek: 0, creditKrw: 0, items: [], deliveryDay: null };
}

describe("paidRoundsForSlot — 결제 회차의 단일 기준", () => {
  it("블록 체인이 있으면 그 합을 쓴다(extended_weeks 무시)", () => {
    const s = slot({ id: 1, extended_weeks: 8 });
    const blocks = new Map([[1, [block("ord-1", 12)]]]);
    expect(paidRoundsForSlot(s, byId([order({ id: "ord-1" })]), blocks)).toBe(12);
  });

  it("확정 연장주문이 있으면 체인 합에 더해진다", () => {
    const s = slot({ id: 1, extended_weeks: 0 });
    const blocks = new Map([[1, [block("ord-1", 12), block("ord-r", 8)]]]);
    expect(paidRoundsForSlot(s, byId([order({ id: "ord-1" })]), blocks)).toBe(20);
  });

  it("블록이 없으면(레거시) block_weeks + extended_weeks 로 폴백", () => {
    const s = slot({ id: 1, extended_weeks: 8 });
    expect(paidRoundsForSlot(s, byId([order({ id: "ord-1" })]))).toBe(20);
  });
});

describe("cancelledButActiveSlots — 취소 주문인데 살아 있는 좌석", () => {
  it("★회귀: 주문이 '취소'인데 슬롯이 활성이면 잡아낸다", () => {
    // 손님 마이페이지에는 구독과 '다음 발송일'이 계속 뜨는데 배송 명단에는 없다.
    //   요일 정원도 계속 차지해 신규 신청을 막는다(실제로 3주간 방치된 좌석이 있었다).
    const slots = [slot({ id: 1 }), slot({ id: 2 })];
    const orders = byId([
      order({ id: "ord-1", status: "취소" }),
      order({ id: "ord-2", status: "입금확인" }),
    ]);
    expect(cancelledButActiveSlots(slots, orders).map((s) => s.id)).toEqual([1]);
  });

  it("'신청'·'대기' 좌석도 잡는다 — 자리를 차지하는 것은 같다", () => {
    const slots = [slot({ id: 1, status: "신청" }), slot({ id: 2, status: "대기" })];
    const orders = byId([
      order({ id: "ord-1", status: "취소" }),
      order({ id: "ord-2", status: "취소" }),
    ]);
    expect(cancelledButActiveSlots(slots, orders)).toHaveLength(2);
  });

  it("이미 해지된 좌석은 정상이므로 잡지 않는다", () => {
    const slots = [slot({ id: 1, status: "해지" })];
    expect(cancelledButActiveSlots(slots, byId([order({ id: "ord-1", status: "취소" })]))).toEqual([]);
  });
});

describe("roundsUsedUpSlots — 결제 회차 소진", () => {
  const orders = byId([order({ id: "ord-1", block_weeks: 12 })]);

  it("발송 이력이 결제 회차에 도달하면 잡는다", () => {
    const s = slot({ id: 1 });
    const blocks = new Map([[1, [block("ord-1", 12)]]]);
    const got = roundsUsedUpSlots([s], orders, new Map([[1, 12]]), blocks);
    expect(got).toHaveLength(1);
    expect(got[0].paid).toBe(12);
  });

  it("아직 남았으면 잡지 않는다", () => {
    const blocks = new Map([[1, [block("ord-1", 12)]]]);
    expect(roundsUsedUpSlots([slot({ id: 1 })], orders, new Map([[1, 11]]), blocks)).toEqual([]);
  });

  it("★회귀: 취소된 연장의 extended_weeks 잔재로 소진을 놓치지 않는다", () => {
    // 옛 계산(block_weeks + extended_weeks = 20)이면 12회를 다 보낸 구독이 '아직 8회 남음'으로
    //   보여 경고가 뜨지 않고, 배송 시트도 계속 내보낸다 → 과배송.
    const s = slot({ id: 1, extended_weeks: 8 }); // 연장은 취소돼 체인엔 없다
    const blocks = new Map([[1, [block("ord-1", 12)]]]);
    expect(roundsUsedUpSlots([s], orders, new Map([[1, 12]]), blocks)).toHaveLength(1);
  });

  it("해지·정지 대기 등 비활성 슬롯은 대상이 아니다", () => {
    const blocks = new Map([[1, [block("ord-1", 12)]]]);
    expect(
      roundsUsedUpSlots([slot({ id: 1, status: "해지" })], orders, new Map([[1, 12]]), blocks)
    ).toEqual([]);
  });
});

describe("shipmentGapSlots — 출고 기록이 실제를 못 따라가는 구독", () => {
  const orders = byId([order({ id: "ord-1", block_weeks: 12 })]);
  const blocks = new Map([[1, [block("ord-1", 12)]]]);
  // 2026-06-01(월) 시작 12주 구독을 2026-08-31(월)에 본다 → 모델상 여러 회차가 이미 지났다.
  const TODAY = "2026-08-31";

  it("★기록이 비어 있으면 잡아낸다 — 과배송 방어선이 이 기록을 센다", () => {
    const got = shipmentGapSlots([slot({ id: 1 })], orders, new Map(), TODAY, blocks);
    expect(got).toHaveLength(1);
    expect(got[0].shipped).toBe(0);
    expect(got[0].gap).toBeGreaterThanOrEqual(SHIPMENT_GAP_THRESHOLD);
    expect(got[0].expected).toBe(got[0].gap);
  });

  it("기록이 모델과 같으면 잡지 않는다", () => {
    const [{ expected }] = shipmentGapSlots([slot({ id: 1 })], orders, new Map(), TODAY, blocks);
    expect(shipmentGapSlots([slot({ id: 1 })], orders, new Map([[1, expected]]), TODAY, blocks)).toEqual([]);
  });

  it("1회 차이는 정상 운영(오늘 분 출고 전)이라 잡지 않는다", () => {
    const [{ expected }] = shipmentGapSlots([slot({ id: 1 })], orders, new Map(), TODAY, blocks);
    expect(
      shipmentGapSlots([slot({ id: 1 })], orders, new Map([[1, expected - 1]]), TODAY, blocks)
    ).toEqual([]);
  });

  it("시작 전(started_at 없음) 구독은 대상이 아니다", () => {
    expect(
      shipmentGapSlots([slot({ id: 1, started_at: null })], orders, new Map(), TODAY, blocks)
    ).toEqual([]);
  });

  it("누락이 큰 순서로 정렬한다", () => {
    const slots = [slot({ id: 1 }), slot({ id: 2, order_id: "ord-1" })];
    const [{ expected }] = shipmentGapSlots([slot({ id: 1 })], orders, new Map(), TODAY, blocks);
    const got = shipmentGapSlots(
      slots,
      orders,
      new Map([
        [1, expected - 2],
        [2, 0],
      ]),
      TODAY,
      new Map([
        [1, [block("ord-1", 12)]],
        [2, [block("ord-1", 12)]],
      ])
    );
    expect(got.map((x) => x.slot.id)).toEqual([2, 1]);
  });

  // 2026-12-02: 회차를 확정해 12/12회로 끝난 구독이 '누락 3회'로 떠 있었다(출고 기록 9건).
  //   화면이 "지난 회차를 출고 처리해 기록을 맞추라"고 시켜 지난 날짜의 출고를 누르게 만들었다.
  it("★회차를 확정한 구독은 기록 개수가 적어도 잡지 않는다 — 확정값이 진실이다", () => {
    const flagged = shipmentGapSlots([slot({ id: 1 })], orders, new Map([[1, 0]]), TODAY, blocks);
    expect(flagged).toHaveLength(1);
    expect(
      shipmentGapSlots([slot({ id: 1 })], orders, new Map([[1, 0]]), TODAY, blocks, undefined, new Set([1]))
    ).toEqual([]);
    // 확정하지 않은 다른 구독은 그대로 잡는다.
    const mixed = shipmentGapSlots(
      [slot({ id: 1 }), slot({ id: 2, order_id: "ord-1" })],
      orders,
      new Map(),
      TODAY,
      new Map([
        [1, [block("ord-1", 12)]],
        [2, [block("ord-1", 12)]],
      ]),
      undefined,
      new Set([1])
    );
    expect(mixed.map((x) => x.slot.id)).toEqual([2]);
  });
});

describe("effectiveShippedBySlot — 점검 화면도 배송판·서버와 같은 숫자로 센다", () => {
  it("회차를 확정한 구독은 확정 회차(+그 뒤 기록), 확정 전 구독은 기록 개수", () => {
    const raw = new Map([
      [1, 9], // 확정 12 — 기록은 9건뿐
      [2, 5], // 미확정
    ]);
    const confirmed = new Map<number, number | null>([[1, 12]]);
    const got = effectiveShippedBySlot(raw, confirmed);
    expect(got.get(1)).toBe(12);
    expect(got.get(2)).toBe(5);
  });

  it("기록이 한 건도 없는 확정 구독도 확정 회차로 센다", () => {
    expect(effectiveShippedBySlot(new Map(), new Map([[7, 12]])).get(7)).toBe(12);
  });

  it("확정값을 모르는(null) 구독은 기록 개수를 그대로 쓴다", () => {
    expect(effectiveShippedBySlot(new Map([[3, 4]]), new Map([[3, null]])).get(3)).toBe(4);
  });

  // 실사고 그대로: 조성용 님 — 결제 12, 확정 12, 출고 기록 9건.
  it("★끝난 구독이 '끝난 구독'으로 잡힌다(기록 개수로는 안 잡혔다)", () => {
    const orders = byId([order({ id: "ord-39", block_weeks: 12 })]);
    const blocks = new Map([[39, [block("ord-39", 12)]]]);
    const s = [slot({ id: 39, order_id: "ord-39" })];
    const byRaw = splitRoundsUsedUp(roundsUsedUpSlots(s, orders, new Map([[39, 9]]), blocks));
    expect(byRaw.finished).toHaveLength(0); // 옛 화면: 끝났는데 목록에 없다
    const shipped = effectiveShippedBySlot(new Map([[39, 9]]), new Map([[39, 12]]));
    const byConfirmed = splitRoundsUsedUp(roundsUsedUpSlots(s, orders, shipped, blocks));
    expect(byConfirmed.finished.map((x) => x.slot.id)).toEqual([39]);
    expect(byConfirmed.overShipped).toHaveLength(0);
  });
});

// ── 연장 신청 후 미입금 ──────────────────────────────────────────────────
// created_at 은 UTC 타임스탬프, 기준일은 KST 날짜다(운영 데이터와 같은 형태).
function renewalOrder(
  no: string,
  createdAt: string,
  over: Partial<{ status: string; renews_slot_id: number | null }> = {}
) {
  return {
    id: `id-${no}`,
    order_no: no,
    status: "입금대기",
    total_amount: 100000,
    renews_slot_id: 7,
    created_at: createdAt,
    user_id: "u1",
    ...over,
  };
}

describe("stalePendingRenewals", () => {
  const today = "2026-09-24";

  it("사흘 지난 미입금 연장을 집어낸다", () => {
    const rows = stalePendingRenewals([renewalOrder("A", "2026-09-21T01:00:00Z")], today);
    expect(rows.map((r) => r.order.order_no)).toEqual(["A"]);
    expect(rows[0].daysWaiting).toBe(STALE_RENEWAL_DAYS);
  });

  it("어제 신청한 건은 아직 재촉하지 않는다", () => {
    expect(stalePendingRenewals([renewalOrder("A", "2026-09-23T01:00:00Z")], today)).toEqual([]);
  });

  it("입금이 끝난 연장은 대상이 아니다", () => {
    expect(
      stalePendingRenewals([renewalOrder("A", "2026-09-10T01:00:00Z", { status: "입금확인" })], today)
    ).toEqual([]);
  });

  it("연장이 아닌 일반 입금대기 주문은 섞이지 않는다", () => {
    expect(
      stalePendingRenewals([renewalOrder("A", "2026-09-10T01:00:00Z", { renews_slot_id: null })], today)
    ).toEqual([]);
  });

  it("오래 기다린 건이 위로 온다", () => {
    const rows = stalePendingRenewals(
      [renewalOrder("NEW", "2026-09-20T01:00:00Z"), renewalOrder("OLD", "2026-09-01T01:00:00Z")],
      today
    );
    expect(rows.map((r) => r.order.order_no)).toEqual(["OLD", "NEW"]);
  });

  it("같은 날 신청이면 시각과 무관하게 같은 일수로 센다", () => {
    // 2026-09-21 아침(01:00Z = 10:00 KST)과 밤(14:00Z = 23:00 KST) — 둘 다 24일 기준 3일째.
    const rows = stalePendingRenewals(
      [renewalOrder("아침", "2026-09-21T01:00:00Z"), renewalOrder("밤", "2026-09-21T14:00:00Z")],
      today
    );
    expect(rows.map((r) => r.daysWaiting)).toEqual([3, 3]);
  });

  it("KST 자정 직전 신청도 그날 신청으로 본다(UTC 로는 전날)", () => {
    // 2026-09-21T15:00Z = 2026-09-22 00:00 KST → 24일 기준 2일째(아직 대상 아님).
    expect(stalePendingRenewals([renewalOrder("A", "2026-09-21T15:00:00Z")], today)).toEqual([]);
  });

  it("기준일이 이상하면 아무것도 보고하지 않는다(조용히 비운다)", () => {
    expect(stalePendingRenewals([renewalOrder("A", "2026-09-01T01:00:00Z")], "not-a-date")).toEqual([]);
  });
});

describe("splitRoundsUsedUp — 끝난 구독은 경고가 아니다", () => {
  const used = [
    { id: "a", paid: 4, shipped: 4 }, // 약속한 만큼 보내고 끝남
    { id: "b", paid: 8, shipped: 8 },
    { id: "c", paid: 4, shipped: 5 }, // 결제보다 한 번 더 나감
  ];

  it("발송 = 결제 는 끝난 구독으로, 발송 > 결제 만 과배송 경고로 가른다", () => {
    const { finished, overShipped } = splitRoundsUsedUp(used);
    expect(finished.map((x) => x.id)).toEqual(["a", "b"]);
    expect(overShipped.map((x) => x.id)).toEqual(["c"]);
  });

  it("어느 건도 빠뜨리거나 두 번 세지 않는다", () => {
    const { finished, overShipped } = splitRoundsUsedUp(used);
    expect(finished.length + overShipped.length).toBe(used.length);
  });

  // ★ 경고를 줄이려다 진짜 이상을 숨기면 안 된다 — 과배송은 반드시 남는다.
  it("과배송은 한 건이라도 경고 쪽에 남는다", () => {
    expect(splitRoundsUsedUp([{ paid: 12, shipped: 13 }]).overShipped).toHaveLength(1);
  });
});
