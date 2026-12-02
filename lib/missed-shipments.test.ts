// 출고 버튼이 눌리지 않은 정기 회차의 자동 기록 (2026-12-02).
//
//   실사고: 11/25(수)·12/1(화) 이틀은 상자는 다 나갔는데 출고 버튼이 한 번도 눌리지 않았다.
//   그날이 마지막 회차였던 손님(조성용·이태훈·홍성현 님)이 다음 주 명단에 다시 떴다.
//   여기서는 ① 그 재등장을 재현하고 ② 미기록 회차를 정확히 집어내며 ③ 건드리면 안 되는 것
//   (단품·끝난 구독·정지·미확정 구독·사람이 확정한 날짜·지난 날짜·배송 중단일)을 건드리지 않음을 고정한다.
//
//   ★ 첫 설계(다음 날 밤에 지난 며칠을 다시 계산)는 독립 검토에서 막혔다 — 건너뛴 회차와
//     입금 전 날짜의 연장분 첫 회차를 '받은 것'으로 적는다. 지금은 그날 밤, 그날 것만 기록한다.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AUTO_RECORD_START_ISO, autoRecordDate, buildMissedShipments } from "./missed-shipments";
import {
  buildDatasetRoster,
  type ReminderItem,
  type ReminderOrder,
  type ReminderShipment,
  type ReminderSlot,
} from "./ship-reminder";
import type { DeliveryDay } from "./cart";

// 2026년 11~12월 수요일(공휴일 없음): 11/04 · 11/11 · 11/18 · 11/25 · 12/02 · 12/09
const START = "2026-11-04";
const NOV25 = "2026-11-25";
const DEC2 = "2026-12-02";
const CONFIRMED_AT = "2026-11-24";

function order(id: string, over: Partial<ReminderOrder> = {}): ReminderOrder {
  return {
    id,
    order_no: `NO-${id}`,
    status: "배송중",
    order_type: "구독",
    block_weeks: 4,
    shipping_fee: 0,
    created_at: "2026-11-01T00:00:00Z",
    ship_date: null,
    ship_name: `손님${id}`,
    ship_phone: "01000000000",
    delivery_method: "택배",
    renews_slot_id: null,
    is_gift: false,
    gifter_name: null,
    shipped_at: null,
    tracking_no: null,
    ...over,
  };
}
function slot(id: number, orderId: string, over: Partial<ReminderSlot> = {}): ReminderSlot {
  return {
    id,
    order_id: orderId,
    status: "활성",
    started_at: START,
    first_ship_date: null,
    paused: false,
    paused_at: null,
    paused_days: 0,
    extended_weeks: 0,
    delivery_day: "wed",
    rounds_confirmed_count: null,
    rounds_confirmed_at: null,
    ...over,
  };
}
function item(orderId: string, day: DeliveryDay | null = "wed"): ReminderItem {
  return {
    order_id: orderId,
    product_name: "우유",
    volume: "750ml",
    delivery_day: day as DeliveryDay,
    qty: 1,
    unit_price: 5000,
  };
}
function missedIds(input: {
  dateISO?: string;
  orders: ReminderOrder[];
  slots: ReminderSlot[];
  items?: ReminderItem[];
  shipments?: ReminderShipment[];
  logged?: string[];
}): string[] {
  return buildMissedShipments({
    dateISO: input.dateISO ?? NOV25,
    orders: input.orders,
    items: input.items ?? input.orders.map((o) => item(o.id)),
    slots: input.slots,
    shipments: input.shipments ?? [],
    loggedOrderIds: new Set(input.logged ?? []),
  })
    .map((m) => m.orderId)
    .sort();
}
function rosterIds(input: {
  dateISO: string;
  orders: ReminderOrder[];
  slots: ReminderSlot[];
  shipments?: ReminderShipment[];
}): string[] {
  return buildDatasetRoster({
    dateISO: input.dateISO,
    orders: input.orders,
    items: input.orders.map((o) => item(o.id)),
    slots: input.slots,
    shipments: input.shipments ?? [],
  })
    .entries.map((e) => e.order.id)
    .sort();
}

describe("실사고 재현 — 마지막 회차의 출고 버튼이 눌리지 않으면", () => {
  // 8회 구독, 11/24 에 7회 확정. 11/25 가 마지막(8회차)이다.
  const orders = [order("L", { block_weeks: 8 })];
  const slots = [slot(1, "L", { rounds_confirmed_count: 7, rounds_confirmed_at: CONFIRMED_AT })];

  it("기록이 없으면 끝난 구독이 다음 주(12/02) 명단에 다시 뜬다", () => {
    expect(rosterIds({ dateISO: NOV25, orders, slots })).toEqual(["L"]);
    expect(rosterIds({ dateISO: DEC2, orders, slots })).toEqual(["L"]); // ← 이게 사고다
  });

  it("그 회차를 미기록으로 집어낸다", () => {
    expect(missedIds({ orders, slots })).toEqual(["L"]);
  });

  it("기록하고 나면 다음 주 명단에서 빠진다", () => {
    const shipments = [{ order_id: "L", ship_date: NOV25 }];
    expect(rosterIds({ dateISO: DEC2, orders, slots, shipments })).toEqual([]);
    // 그리고 12/02 에 기록할 것도 없다(명단에 없으니).
    expect(missedIds({ dateISO: DEC2, orders, slots, shipments })).toEqual([]);
  });
});

describe("buildMissedShipments — 무엇을 집고 무엇을 두는가", () => {
  it("사람이 이미 출고를 누른 회차는 두지 않는다", () => {
    const orders = [order("A", { block_weeks: 8 }), order("B", { block_weeks: 8 })];
    const slots = [
      slot(1, "A", { rounds_confirmed_count: 3, rounds_confirmed_at: CONFIRMED_AT }),
      slot(2, "B", { rounds_confirmed_count: 3, rounds_confirmed_at: CONFIRMED_AT }),
    ];
    expect(missedIds({ orders, slots, logged: ["A"] })).toEqual(["B"]);
    expect(missedIds({ orders, slots, logged: ["A", "B"] })).toEqual([]);
  });

  it("결제 회차를 다 받은 구독은 달력에 회차가 남아 보여도 기록하지 않는다", () => {
    // 4회 구독. 달력으로는 11/25 가 4회차지만, 11/24 에 4회를 다 받았다고 확정했다.
    const orders = [order("F")];
    const slots = [slot(1, "F", { rounds_confirmed_count: 4, rounds_confirmed_at: CONFIRMED_AT })];
    expect(missedIds({ orders, slots })).toEqual([]);
  });

  it("단품은 기록하지 않는다 — 안 눌린 단품은 아직 안 나간 이월 건일 수 있다", () => {
    const orders = [
      order("S", { order_type: "단품", block_weeks: null, ship_date: NOV25, status: "입금확인" }),
      order("A", { block_weeks: 8 }),
    ];
    const slots = [slot(1, "A", { rounds_confirmed_count: 3, rounds_confirmed_at: CONFIRMED_AT })];
    const items = [item("S", null), item("A")];
    // 단품 S 는 그날 명단에는 있다(배송판에 뜬다) — 자동 기록 대상에서만 빠진다.
    const roster = buildDatasetRoster({ dateISO: NOV25, orders, items, slots, shipments: [] });
    expect(roster.entries.map((e) => e.order.id).sort()).toEqual(["A", "S"]);
    expect(missedIds({ orders, slots, items })).toEqual(["A"]);
  });

  it("정지 중인 구독·해지한 구독·방문수령·입금 전 주문은 기록하지 않는다", () => {
    const orders = [
      order("P", { block_weeks: 8 }),
      order("X", { block_weeks: 8 }),
      order("V", { block_weeks: 8, delivery_method: "방문수령" }),
      order("W", { block_weeks: 8, status: "입금대기" }),
    ];
    const base = { rounds_confirmed_count: 3, rounds_confirmed_at: CONFIRMED_AT };
    const slots = [
      slot(1, "P", { ...base, paused: true, paused_at: "2026-11-20" }),
      slot(2, "X", { ...base, status: "해지" }),
      slot(3, "V", base),
      slot(4, "W", base),
    ];
    expect(missedIds({ orders, slots })).toEqual([]);
  });

  it("사람이 그 날짜(또는 그 뒤)까지 회차를 확정한 구독은 건드리지 않는다", () => {
    const orders = [order("C", { block_weeks: 8 })];
    // 확정일이 그 날짜와 같다 — 그날분은 확정값에 들어 있다.
    expect(
      missedIds({ orders, slots: [slot(1, "C", { rounds_confirmed_count: 4, rounds_confirmed_at: NOV25 })] })
    ).toEqual([]);
    // 확정일이 그 뒤다.
    expect(
      missedIds({ orders, slots: [slot(1, "C", { rounds_confirmed_count: 4, rounds_confirmed_at: "2026-11-26" })] })
    ).toEqual([]);
    // 확정일이 그 전이면 기록한다.
    expect(
      missedIds({ orders, slots: [slot(1, "C", { rounds_confirmed_count: 3, rounds_confirmed_at: CONFIRMED_AT })] })
    ).toEqual(["C"]);
  });

  it("회차를 확정하지 않은(달력으로 세는) 구독은 기록하지 않는다 — 기록이 회차에 쓰이지 않는다", () => {
    const orders = [order("U", { block_weeks: 8 })];
    // 그날 명단에는 있다(달력으로 4회차).
    expect(rosterIds({ dateISO: NOV25, orders, slots: [slot(1, "U")] })).toEqual(["U"]);
    expect(missedIds({ orders, slots: [slot(1, "U")] })).toEqual([]);
  });

  it("연장 구독 — 그 회차가 속한 기간의 주문으로 기록한다(배송판이 누르는 것과 같은 키)", () => {
    // 원주문 4회 + 연장 4회. 11/24 에 4회 확정 → 11/25 는 5회차 = 연장분.
    const orders = [
      order("O"),
      order("R", { renews_slot_id: 5, created_at: "2026-11-20T00:00:00Z" }),
    ];
    const slots = [slot(5, "O", { rounds_confirmed_count: 4, rounds_confirmed_at: CONFIRMED_AT })];
    const missed = buildMissedShipments({
      dateISO: NOV25,
      orders,
      items: orders.map((o) => item(o.id)),
      slots,
      shipments: [],
      loggedOrderIds: new Set(),
    });
    expect(missed).toEqual([{ orderId: "R", orderNo: "NO-R", day: "wed", slotId: 5 }]);
    // 3회 확정이면 11/25 는 4회차 = 원주문 마지막.
    const slots3 = [slot(5, "O", { rounds_confirmed_count: 3, rounds_confirmed_at: CONFIRMED_AT })];
    expect(missedIds({ orders, slots: slots3 })).toEqual(["O"]);
  });

  it("dataset 의 슬롯 순서가 달라도 결과가 같다(관리자 화면은 id 순으로 읽는다)", () => {
    const orders = [order("A", { block_weeks: 8 }), order("B", { block_weeks: 8 })];
    const slots = [
      slot(1, "A", { rounds_confirmed_count: 3, rounds_confirmed_at: CONFIRMED_AT }),
      slot(2, "B", { rounds_confirmed_count: 8, rounds_confirmed_at: CONFIRMED_AT }),
    ];
    expect(missedIds({ orders, slots })).toEqual(["A"]);
    expect(missedIds({ orders, slots: [...slots].reverse() })).toEqual(["A"]);
  });
});

describe("autoRecordDate — 오늘 것만 돌린다", () => {
  it("오늘 날짜를 그대로 돌려준다", () => {
    expect(autoRecordDate("2026-12-10")).toBe("2026-12-10");
    expect(autoRecordDate("2027-01-01")).toBe("2027-01-01");
  });

  // ★ 지난 날짜를 돌려주면 '과거를 지금 상태로 다시 계산'하는 결함이 되살아난다.
  it("지난 날짜도 앞날도 돌려주지 않는다 — 돌려주는 값은 오늘이거나 null 뿐이다", () => {
    for (const today of ["2026-12-03", "2026-12-10", "2027-01-04"]) {
      const d = autoRecordDate(today);
      expect(d === null || d === today).toBe(true);
    }
  });

  it("기능이 처음 도는 날 전에는 돌리지 않는다", () => {
    expect(AUTO_RECORD_START_ISO).toBe("2026-12-03");
    expect(autoRecordDate("2026-12-02")).toBeNull();
    expect(autoRecordDate("2026-12-03")).toBe("2026-12-03");
  });

  it("배송 중단일에는 돌리지 않는다 — 그날은 실제로 안 나갔다", () => {
    const suspended = (iso: string) => iso === "2026-12-08";
    expect(autoRecordDate("2026-12-08", suspended)).toBeNull();
    expect(autoRecordDate("2026-12-09", suspended)).toBe("2026-12-09");
  });

  it("timestamptz 가 와도 날짜만 본다", () => {
    expect(autoRecordDate("2026-12-10T13:00:00Z")).toBe("2026-12-10");
  });
});

// 운영 DB 에 적용한 정의를 저장소에서 고정한다.
//   컬럼·권한은 migration-auto-record-missed-shipments.sql, 지금 도는 함수 본문은
//   migration-auto-record-same-day.sql 에 있다(같은 함수를 다시 정의했다).
function runnableSql(file: string): string {
  return readFileSync(join(__dirname, "..", "supabase", file), "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

describe("migration-auto-record-missed-shipments.sql — 컬럼과 권한", () => {
  const runnable = runnableSql("migration-auto-record-missed-shipments.sql");

  it("사람이 누른 기록과 시스템이 메운 기록을 구분하는 컬럼을 둔다", () => {
    expect(runnable).toMatch(/add column if not exists auto_recorded_at timestamptz/);
  });

  it("자동 기록 함수는 공개 권한이 없고, 취소 함수는 비로그인에게 막혀 있다", () => {
    expect(runnable).toMatch(
      /revoke all on function public\.auto_record_shipments\(text, date, uuid\[\]\) from public/
    );
    expect(runnable).toMatch(
      /revoke execute on function public\.admin_undo_auto_shipment\(uuid, date\) from anon/
    );
  });
});

describe("migration-auto-record-same-day.sql — 지금 도는 함수", () => {
  const runnable = runnableSql("migration-auto-record-same-day.sql");
  const recStart = runnable.indexOf("create or replace function public.auto_record_shipments(");
  const undoStart = runnable.indexOf("create or replace function public.admin_undo_auto_shipment(");
  const rec = runnable.slice(recStart, undoStart);
  const undo = runnable.slice(undoStart);

  it("자동 기록은 시크릿으로 보호된다", () => {
    expect(rec).toMatch(/p_secret <> v_expected/);
    expect(rec).toMatch(/raise exception 'forbidden'/);
  });

  // ★ 지난 날짜를 받으면 '과거를 지금 상태로 다시 계산'하는 결함이 되살아난다.
  it("오늘 날짜만 받는다 — 지난 날짜도 앞날도 거절한다", () => {
    expect(rec).toMatch(/if p_ship_date <> v_today then/);
    expect(rec).toMatch(/v_today\s+date := public\.kst_today\(\)/);
    expect(rec).not.toMatch(/v_today - \d/);
  });

  it("그날 출고가 끝난 뒤(20시 KST 이후)에만 돈다", () => {
    expect(rec).toMatch(/if v_hour < 20 then/);
    expect(rec).toMatch(/now\(\) at time zone 'Asia\/Seoul'/);
  });

  it("정기 주문(확정 상태)만 기록한다", () => {
    expect(rec).toMatch(/o\.order_type = '구독'/);
    expect(rec).toMatch(/o\.status in \('입금확인','배송준비','배송중','배송완료'\)/);
  });

  // 건너뛰기·정지 중인 구독, 확정 전 구독, 그날 확정한 구독은 서버에서도 막는다.
  it("회차를 그 날짜 전에 확정한 · 활성 · 정지 아님인 구독만 기록한다", () => {
    expect(rec).toMatch(/s\.status = '활성'/);
    expect(rec).toMatch(/and not coalesce\(s\.paused, false\)/);
    expect(rec).toMatch(/s\.rounds_confirmed_at is not null/);
    expect(rec).toMatch(/s\.rounds_confirmed_at < p_ship_date/);
  });

  // 그날 입금된 연장분은 그날 출고에 실리지 못했을 수 있다 — 모르면 기록하지 않는다.
  it("연장주문의 첫 회차는 입금 확인이 그 날짜 전일 때만 기록한다", () => {
    expect(rec).toMatch(/v_order\.renews_slot_id is not null/);
    expect(rec).toMatch(/sl\.order_id = v_order\.id and sl\.ship_date < p_ship_date/);
    expect(rec).toMatch(/v_order\.paid_at is null/);
    expect(rec).toMatch(/\(v_order\.paid_at at time zone 'Asia\/Seoul'\)::date >= p_ship_date/);
  });

  it("같은 (주문, 발송일)은 한 번만 — 사람이 먼저 눌렀으면 아무것도 하지 않는다", () => {
    expect(rec).toMatch(/on conflict \(order_id, ship_date\) do nothing/);
    expect(rec).toMatch(/auto_recorded_at/);
  });

  it("관리자가 취소한 회차는 다시 기록하지 않는다", () => {
    expect(rec).toMatch(/e\.event = 'shipment_auto_undone'/);
    expect(undo).toMatch(/'shipment_auto_undone'/);
  });

  // 주문 행을 바꾸면 문자·추천 적립 같은 곁가지(트리거)가 따라 움직인다.
  it("주문 행과 구독 슬롯은 건드리지 않는다", () => {
    expect(/update\s+public\.orders/i.test(runnable)).toBe(false);
    expect(/update\s+public\.subscription_slots/i.test(runnable)).toBe(false);
  });

  it("재고가 모자라도 예외를 던지지 않는다 — 상자는 이미 나갔다", () => {
    expect(/재고 부족/.test(rec)).toBe(false);
    expect(rec).toMatch(/if v_stock - v_rec\.qty < 0 then continue; end if;/);
  });

  // 실사고(2026-10-19): order_events 컬럼명을 짐작으로 썼다가 확정 버튼이 통째로 실패했다.
  it("이력을 order_events 의 실제 컬럼에 남긴다", () => {
    const all = [...runnable.matchAll(/insert into public\.order_events\s*\(([^)]*)\)/g)];
    expect(all.length).toBe(2);
    for (const m of all) {
      expect(m[1].replace(/\s+/g, "")).toBe("order_id,event,reason,actor_id,meta");
    }
  });

  it("취소는 관리자만, 자동 기록만, 송장·배송완료가 없는 회차만", () => {
    expect(undo.slice(0, undo.indexOf("select * into v_row"))).toMatch(/if not public\.is_admin\(\)/);
    expect(undo).toMatch(/if v_row\.auto_recorded_at is null then/);
    expect(undo).toMatch(/v_row\.tracking_no is not null or v_row\.delivered_at is not null/);
  });

  // 그 날짜 이후로 다시 확정했으면 기록을 지워도 회차가 줄지 않는다 — '줄었다'고 믿게 두지 않는다.
  it("그 날짜 이후로 회차를 다시 확정한 구독의 취소는 거절한다", () => {
    expect(undo).toMatch(/s\.rounds_confirmed_at >= p_ship_date/);
    expect(undo).toMatch(/회차를 다시 확정했습니다/);
  });

  it("권한을 다시 주지 않는다 — 실행 권한은 검토 뒤 따로 준다", () => {
    expect(/\bgrant\b/i.test(runnable)).toBe(false);
  });

  it("조건을 무력화하는 상수가 섞여 있지 않다", () => {
    expect(/\bfalse\s+and\b/i.test(runnable)).toBe(false);
    expect(/\btrue\s+or\b/i.test(runnable)).toBe(false);
    expect(/\bif\s+false\s+then\b/i.test(runnable)).toBe(false);
  });
});

describe("예약 함수(auto-ship-record) — 오늘 것만, 문자 없이", () => {
  const fn = readFileSync(join(__dirname, "..", "netlify/functions/auto-ship-record.mts"), "utf8");
  const code = fn
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");

  it("문자 발송 코드를 아예 불러오지 않는다", () => {
    expect(/solapi/i.test(code)).toBe(false);
    expect(/sendInfo|logSms|notify/.test(code)).toBe(false);
  });

  it("확정 회차를 셀 재료가 없는 옛 dataset 으로는 기록하지 않는다", () => {
    expect(code).toMatch(/ds\.shipments === undefined/);
  });

  it("오늘 날짜 하나만 처리한다 — 날짜를 돌며 지난 날을 훑지 않는다", () => {
    expect(code).toMatch(/const shipDate = autoRecordDate\(todayKST\(\)\)/);
    expect(/for \(const \w+ of /.test(code)).toBe(false);
  });

  it("그날 밤 22:00 KST 에 돈다 — 건너뛰기 자동 재개(00:15)와 다음 날 09:00 안내보다 앞", () => {
    expect(code).toMatch(/schedule: "0 13 \* \* \*"/);
  });
});
