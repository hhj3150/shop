// 배송 시트(관리자 '배송 일괄처리') 행 산출 — 순수 SSOT.
//
//   ★ 왜 이 파일이 필요한가 (2026-08 사고)
//     배송 시트는 주문 상태가 '입금확인·배송준비·배송중'인 주문만 담고 있었다. 그런데 정기구독은
//     주문 1건이 매주 재발송되는 구조라, 한 회차를 '도착확인'하면 그 주문 상태가 배송완료로 바뀌고
//     ─ 다음 주 회차부터 시트에서 통째로 사라졌다. 실제로 월요일 배송 대상 30여 명 중 3명만 떴다.
//     주문 상태는 '그 주문의 마지막 회차 상태'일 뿐, 이번 회차의 상태가 아니다. 이번 회차를
//     보냈는지는 회차 이력(shipment_log = shippedKeys)만이 안다.
//
//   그래서 날짜별 시트는 '기간별 배송 명단'과 완전히 같은 SSOT(buildRosterForDate)에서 만든다.
//   두 화면이 갈리면 과배송·누락이 나므로, 갈릴 여지 자체를 없앤다. 시트에만 필요한 것은
//   ① 지난 미출고 단품 이월분과 ② 회차 표기(n/m회)뿐이라 여기서 얹는다.
import type { DeliveryDay } from "./cart";
import {
  buildRosterForDate,
  type RosterOrderFields,
  type RosterItemFields,
} from "./delivery-roster";
import {
  dispatchScheduleForSlot,
  type DispatchScheduleResult,
  type DispatchSlotInfo,
} from "./dispatch-schedule";
import { isCarriedOver } from "./dispatch-overdue";
import {
  totalWeeks,
  periodRoundForChainRound,
  type PeriodRound,
  type RawBlock,
} from "./subscription-timeline";
import type { ShipmentReschedule } from "./shipment-reschedule";
import type { ShippedBefore } from "./round-baseline";

// 단품 주문은 1건 = 발송 1회다. 주문 상태가 곧 그 발송의 상태이므로 완료·취소는 시트에서 뺀다.
export const ONCE_SHIPPABLE = ["입금확인", "배송준비", "배송중"] as const;
// 구독 주문은 1건 = 여러 회차다. 주문 상태(배송완료 포함)로 회차를 거르면 안 된다 —
//   해지·정지·회차소진 제외는 슬롯 스케줄(dispatchScheduleForSlot / 활성 블록)이 판정한다.
export const SUB_SHIPPABLE = ["입금확인", "배송준비", "배송중", "배송완료"] as const;

// 시트 행의 원자료(주문 + 그 행이 실제로 보낼 품목 + 요일 + 발송일).
export type DispatchSlice<O, I> = {
  order: O;
  items: I[]; // 이 행에 나가는 품목만(같은 주문의 다른 요일분은 다른 행)
  day: DeliveryDay | null; // 정기의 배송요일. 단품은 null
  kind: "정기" | "단품";
  carriedOver: boolean; // 지난 발송일을 넘긴 미출고 단품
  shipISO: string; // 이 행의 발송(예정)일 — 재고 차감·회차 이력의 키
  // 이 회차의 원래 예정일. 배송일 변경으로 옮겨 온 회차만 shipISO 와 다르다.
  scheduledISO: string;
  rescheduled: boolean;
  round: number;
  total: number; // 총 회차(구독). 단품 1, 미상 0
  remaining: number;
  // 연장이 붙은 구독의 '기간 안 회차'(원주문 12회 중 12번째 · 연장 24회 대기 등). 연장이 없거나 미상이면 null.
  period: PeriodRound | null;
  // ★ 과배송 최종 방어선. 이 구독 슬롯이 결제한 회차만큼 이미 발송됐는데 또 잡힌 행.
  //   날짜 계산(회차 모델)에 어떤 오차가 있어도, 실제 발송 이력이 결제 회차에 도달하면
  //   더 보내면 안 된다. 행을 조용히 지우지 않고 표시해 담당자가 사유를 보고 판단하게 한다.
  overPaidRounds: boolean;
  shippedRounds: number; // 이 슬롯 체인이 지금까지 실제로 나간 회차 수(shipment_log 기준)
};

// `${주문id}|${발송일}` 형식의 실제 출고 이력 키 집합(shipment_log).
export type ShipmentKeys = ReadonlySet<string> | ReadonlyMap<string, unknown>;

function hasKey(keys: ShipmentKeys | undefined, key: string): boolean {
  return keys ? keys.has(key) : false;
}

// 슬롯별 실제 발송 회차 수 — 출고 이력 키(`주문id|발송일`)를 슬롯 체인으로 묶어 센다.
//   원주문·연장주문이 같은 슬롯을 이어받으므로 slotIdByOrder 로 합산해야 총 회차가 맞다.
export function countShippedRoundsBySlot(
  keys: ShipmentKeys,
  slotIdByOrder: ReadonlyMap<string, number>
): Map<number, number> {
  const out = new Map<number, number>();
  const iter: Iterable<string> = keys instanceof Map ? keys.keys() : (keys as ReadonlySet<string>);
  for (const key of iter) {
    const orderId = key.slice(0, key.lastIndexOf("|"));
    const slotId = slotIdByOrder.get(orderId);
    if (slotId == null) continue;
    out.set(slotId, (out.get(slotId) ?? 0) + 1);
  }
  return out;
}

type QueueOrderFields = RosterOrderFields & {
  status: string;
  shipped_at: string | null;
  created_at: string;
};

// 구독 회차 — 시작일 대비 발송일이 몇 주차인지(1-base). 정지·총회차를 모르는
//   비(非)슬롯 경로(단품 등) 전용 보조 계산. 슬롯이 있으면 dispatchScheduleForSlot 를 쓴다.
export function roundFor(orderType: string, shipISO: string, startedISO: string | null): number {
  if (orderType === "단품" || !startedISO) return 1;
  const start = Date.parse(`${startedISO.slice(0, 10)}T00:00:00`);
  const ship = Date.parse(`${shipISO}T00:00:00`);
  if (Number.isNaN(start) || Number.isNaN(ship) || ship < start) return 1;
  const weeks = Math.floor((ship - start) / (7 * 86_400_000));
  return weeks + 1;
}

// timestamptz/ISO → 'YYYY-MM-DD'. 발송일 키는 반드시 달력일이어야 회차 이력과 맞물린다.
function dateOnly(v: string | null): string | null {
  return v ? v.slice(0, 10) : null;
}

export type QueueMaps<O, S> = {
  orderById: ReadonlyMap<string, O>;
  // 실제 출고 이력(shipment_log) 키 — 과배송 방어선 판정용. 없으면 판정하지 않는다.
  shippedKeys?: ShipmentKeys;
  slotByOrder: ReadonlyMap<string, S>;
  slotsByOrder?: ReadonlyMap<string, S[]>;
  slotById?: ReadonlyMap<number, S>;
  confirmedOrderIds: ReadonlySet<string>;
  pausedOrderIds: ReadonlySet<string>;
  blocksBySlot?: ReadonlyMap<number, RawBlock[]>;
  slotIdByOrder?: ReadonlyMap<string, number>;
  slotIdByOrderDay?: ReadonlyMap<string, number>;
  // (슬롯 id, 날짜) → 그 날짜 '전까지' 실제로 내보낸 회차 수(관리자 확정 기준점 + 이후 출고 기록).
  //   미확정이면 null → 지금까지와 똑같이 달력으로 판정한다. 당일 출고는 세지 않는다.
  shippedBefore?: ShippedBefore;
  // 배송일 변경(회차 1회 이동) 기록 — 로스터와 같은 입력. 없으면 지금까지와 같다.
  reschedules?: readonly ShipmentReschedule[];
};

// 이 행(주문·요일)의 회차를 계산할 슬롯. 요일이 맞는 슬롯 → 주문 매핑 슬롯 순.
//   한 주문이 두 요일을 구독하면 슬롯이 둘이고 시작일·정지일수가 서로 다르다.
function slotForRow<O, S extends DispatchSlotInfo & { delivery_day?: string | null }>(
  maps: QueueMaps<O, S>,
  orderId: string,
  day: DeliveryDay | null
): S | undefined {
  if (day) {
    const byDay = maps.slotsByOrder?.get(orderId)?.find((s) => s.delivery_day === day);
    if (byDay) return byDay;
    const id = maps.slotIdByOrderDay?.get(`${orderId}|${day}`);
    const bySlotId = id != null ? maps.slotById?.get(id) : undefined;
    if (bySlotId) return bySlotId;
  }
  const chainId = maps.slotIdByOrder?.get(orderId);
  return (chainId != null ? maps.slotById?.get(chainId) : undefined) ?? maps.slotByOrder.get(orderId);
}

// 이 행의 회차 스케줄(회차·총회차·남은 회차·제외 여부). 시트와 배송 명단이 같은 값을 쓰도록
//   슬롯 선택·총회차 규칙을 여기 한 곳에만 둔다.
//
//   ★ 총 회차는 확정된 블록 체인(원주문 + 입금확인된 연장주문)의 합으로 센다.
//     slots.extended_weeks 는 쓰지 않는다 — 늘기만 하고 줄지 않으므로, 입금확인된 연장주문을
//     나중에 '취소'로 되돌리면 그 회차가 남아 이미 끝난 구독에 계속 보내게 된다(과배송).
//     기간별 배송 명단의 발송 게이팅(activeBlockOrderForDate)도 블록 체인 기준이라 표기가 맞물린다.
//     블록 데이터가 없으면(레거시·미상) 기존 슬롯 기준(block_weeks + extended_weeks)으로 떨어진다.
function scheduleForRow<O extends QueueOrderFields, S extends DispatchSlotInfo & { order_id?: string | null; delivery_day?: string | null }>(
  maps: QueueMaps<O, S>,
  order: O,
  day: DeliveryDay | null,
  shipISO: string,
  // 발송 수를 셀 기준일('이 날짜 전까지'). 기본은 shipISO. 앞당긴 회차는 실제 발송일(더 이른 날).
  beforeISO: string = shipISO
): DispatchScheduleResult | null {
  const slot = slotForRow(maps, order.id, day);
  if (!slot) return null;
  // 연장 체인이면 총 회차는 원주문 기준(연장주문의 block_weeks 는 그 블록 몫일 뿐).
  const chainSlotId = maps.slotIdByOrderDay?.get(`${order.id}|${day ?? ""}`) ?? maps.slotIdByOrder?.get(order.id);
  const chainSlot = chainSlotId != null ? maps.slotById?.get(chainSlotId) : undefined;
  const baseSlot = chainSlot ?? slot;
  const blocks = chainSlotId != null ? maps.blocksBySlot?.get(chainSlotId) : undefined;
  // 확정 안 됐으면 null → 아래 판정이 옛(달력) 경로로 떨어진다.
  const shipped = chainSlotId != null ? (maps.shippedBefore?.(chainSlotId, beforeISO) ?? null) : null;
  if (blocks && blocks.length > 0) {
    return dispatchScheduleForSlot(
      { ...baseSlot, extended_weeks: 0 },
      totalWeeks(blocks),
      shipISO,
      shipped
    );
  }
  const originalId = (baseSlot as { order_id?: string | null }).order_id ?? order.id;
  const weeks = maps.orderById.get(originalId)?.block_weeks ?? order.block_weeks ?? 0;
  return dispatchScheduleForSlot(baseSlot, weeks, shipISO, shipped);
}

// 회차 표기(n/m회·남은 회차).
function roundInfo<O extends QueueOrderFields, S extends DispatchSlotInfo & { order_id?: string | null; delivery_day?: string | null }>(
  maps: QueueMaps<O, S>,
  order: O,
  day: DeliveryDay | null,
  shipISO: string,
  beforeISO: string = shipISO
): Pick<DispatchSlice<O, never>, "round" | "total" | "remaining" | "period"> {
  if (order.order_type === "단품") return { round: 1, total: 1, remaining: 0, period: null };
  const sch = scheduleForRow(maps, order, day, shipISO, beforeISO);
  if (!sch) {
    return {
      round: roundFor(order.order_type, shipISO, order.created_at),
      total: 0,
      remaining: 0,
      period: null,
    };
  }
  // 기간 안 회차 — 블록(원주문 + 입금확인된 연장)이 둘 이상일 때만 의미가 있다.
  const chainSlotId = maps.slotIdByOrderDay?.get(`${order.id}|${day ?? ""}`) ?? maps.slotIdByOrder?.get(order.id);
  const blocks = chainSlotId != null ? maps.blocksBySlot?.get(chainSlotId) : undefined;
  const period =
    blocks && blocks.length > 1 ? periodRoundForChainRound(blocks, sch.round) : null;
  return { round: sch.round, total: sch.total, remaining: sch.remaining, period };
}

// 배송판·엑셀의 회차 칸 표기. 연장이 붙었으면 기간 기준으로 적는다.
//   · 원주문 마지막 회차: '12/12회 · 연장 24회 대기'
//   · 연장분 첫 회차   : '연장 1/24회'
//   · 연장 없음        : '3/12회' (지금과 같다)
export function roundLabel(r: { round: number; total: number; period: PeriodRound | null }): string {
  const p = r.period;
  if (p) {
    const head = `${p.periodIndex > 0 ? "연장 " : ""}${p.round}/${p.total}회`;
    return p.nextWeeks > 0 ? `${head} · 연장 ${p.nextWeeks}회 대기` : head;
  }
  return r.total > 0 ? `${r.round}/${r.total}회` : `${r.round}회`;
}

// 이 행이 '결제 회차를 넘긴 발송'인지. 회차 모델(날짜 계산)에 어떤 오차가 있어도
//   실제 발송 이력이 결제 회차에 도달했으면 더 보내면 안 된다 — 과배송 최종 방어선.
//   ★ 이 발송일분이 이미 출고된 행(오늘 나간 회차)은 초과가 아니다. 그 회차 자신이
//     이미 이력에 들어 있어 카운트에 포함돼 있기 때문.
function overPaidFor<O extends QueueOrderFields, S extends DispatchSlotInfo & { order_id?: string | null; delivery_day?: string | null }>(
  maps: QueueMaps<O, S>,
  order: O,
  day: DeliveryDay | null,
  shipISO: string,
  paidRounds: number,
  shippedBySlot: ReadonlyMap<number, number>
): { overPaidRounds: boolean; shippedRounds: number } {
  if (order.order_type === "단품") return { overPaidRounds: false, shippedRounds: 0 };
  const slotId =
    maps.slotIdByOrderDay?.get(`${order.id}|${day ?? ""}`) ?? maps.slotIdByOrder?.get(order.id);
  if (slotId == null || paidRounds <= 0) return { overPaidRounds: false, shippedRounds: 0 };
  // 회차를 확정한 구독은 '확정 회차 + 그 뒤 출고 기록'으로 센다(명단·서버와 같은 숫자).
  //   출고 기록 개수로 세면, 확정일 이전 날짜의 기록을 뒤늦게 채운 구독이 결제 회차에
  //   닿은 것처럼 보여 아직 받을 회차가 남았는데 '발송 금지'로 막힌다.
  const confirmedTotal = maps.shippedBefore?.(slotId, "9999-12-31") ?? null;
  const shippedRounds = confirmedTotal ?? shippedBySlot.get(slotId) ?? 0;
  const alreadyShippedThisRound = hasKey(maps.shippedKeys, `${order.id}|${shipISO}`);
  return {
    overPaidRounds: !alreadyShippedThisRound && shippedRounds >= paidRounds,
    shippedRounds,
  };
}

// 선택 날짜(dateISO)에 실제로 나가야 하는 시트 행 — 기간별 배송 명단과 같은 SSOT + 단품 이월분.
export function buildDispatchSlicesForDate<
  O extends QueueOrderFields,
  I extends RosterItemFields,
  S extends DispatchSlotInfo & { order_id?: string | null; delivery_day?: string | null },
>(params: {
  dateISO: string;
  orders: readonly O[];
  items: I[];
  itemsByOrder: ReadonlyMap<string, I[]>;
  maps: QueueMaps<O, S>;
}): DispatchSlice<O, I>[] {
  const { dateISO, orders, items, itemsByOrder, maps } = params;
  const out: DispatchSlice<O, I>[] = [];
  const shippedBySlot = maps.shippedKeys
    ? countShippedRoundsBySlot(maps.shippedKeys, maps.slotIdByOrder ?? new Map())
    : new Map<number, number>();

  const entries = buildRosterForDate<O, I>({
    dateISO,
    items,
    orderById: maps.orderById,
    slotByOrder: maps.slotByOrder,
    confirmedOrderIds: maps.confirmedOrderIds,
    pausedOrderIds: maps.pausedOrderIds,
    blocksBySlot: maps.blocksBySlot,
    slotIdByOrder: maps.slotIdByOrder,
    slotById: maps.slotById,
    slotIdByOrderDay: maps.slotIdByOrderDay,
    shippedBefore: maps.shippedBefore,
    reschedules: maps.reschedules,
  });

  for (const e of entries) {
    // 단품은 주문 상태 = 그 발송의 상태 → 완료분은 작업 목록에서 뺀다(정기는 회차 이력이 판정).
    if (e.kind === "단품" && !(ONCE_SHIPPABLE as readonly string[]).includes(e.order.status)) continue;
    const shipISO = e.kind === "단품" ? (e.order.ship_date ?? dateISO) : dateISO;
    // 회차 번호는 '원래 예정일' 기준 — 배송일 변경으로 옮겨 온 회차도 그 회차 그대로다.
    //   발송 수의 기준일은 예정일과 실제 발송일 중 이른 쪽(당일 출고를 자기 회차에 세지 않게).
    const info =
      e.kind === "단품"
        ? roundInfo(maps, e.order, e.day, shipISO)
        : roundInfo(maps, e.order, e.day, e.scheduledISO, e.scheduledISO < shipISO ? e.scheduledISO : shipISO);
    out.push({
      order: e.order,
      items: e.items,
      day: e.day,
      kind: e.kind,
      carriedOver: false,
      shipISO,
      scheduledISO: e.kind === "단품" ? shipISO : e.scheduledISO,
      rescheduled: e.rescheduled,
      ...info,
      ...overPaidFor(maps, e.order, e.day, shipISO, info.total, shippedBySlot),
    });
  }

  // 지난 미출고 단품 이월분 — 그날 못 보내면 다음 날 명단에서 사라지므로 끌어온다.
  const seen = new Set(out.map((r) => `${r.order.id}|${r.shipISO}`));
  for (const o of orders) {
    if (o.order_type !== "단품") continue;
    if (o.delivery_method === "방문수령") continue;
    if (!maps.confirmedOrderIds.has(o.id)) continue;
    if (!(ONCE_SHIPPABLE as readonly string[]).includes(o.status)) continue;
    if (!isCarriedOver(o, dateISO)) continue;
    const shipISO = o.ship_date ?? dateISO;
    if (seen.has(`${o.id}|${shipISO}`)) continue;
    const its = itemsByOrder.get(o.id) ?? [];
    out.push({
      order: o,
      items: its,
      day: null,
      kind: "단품",
      carriedOver: true,
      shipISO,
      scheduledISO: shipISO,
      rescheduled: false,
      round: 1,
      total: 1,
      remaining: 0,
      period: null,
      overPaidRounds: false,
      shippedRounds: 0,
    });
  }

  return out;
}

// 날짜 필터를 끈 '전체' 보기 — 발송 대상 주문 전부를 요일별로 펼친다.
//   해지·정지·회차소진 구독은 asOfISO 기준으로 제외해 끝난 구독이 목록에 남지 않게 한다.
export function buildDispatchSlicesAll<
  O extends QueueOrderFields,
  I extends RosterItemFields,
  S extends DispatchSlotInfo & { order_id?: string | null; delivery_day?: string | null },
>(params: {
  asOfISO: string;
  orders: readonly O[];
  itemsByOrder: ReadonlyMap<string, I[]>;
  maps: QueueMaps<O, S>;
}): DispatchSlice<O, I>[] {
  const { asOfISO, orders, itemsByOrder, maps } = params;
  const out: DispatchSlice<O, I>[] = [];
  const shippedBySlot = maps.shippedKeys
    ? countShippedRoundsBySlot(maps.shippedKeys, maps.slotIdByOrder ?? new Map())
    : new Map<number, number>();

  for (const o of orders) {
    if (o.delivery_method === "방문수령") continue;
    const its = itemsByOrder.get(o.id) ?? [];

    if (o.order_type === "단품") {
      if (!(ONCE_SHIPPABLE as readonly string[]).includes(o.status)) continue;
      const shipISO = o.ship_date ?? dateOnly(o.shipped_at) ?? asOfISO;
      out.push({
        order: o,
        items: its,
        day: null,
        kind: "단품",
        carriedOver: isCarriedOver(o, asOfISO),
        shipISO,
        scheduledISO: shipISO,
        rescheduled: false,
        round: 1,
        total: 1,
        remaining: 0,
        period: null,
        overPaidRounds: false,
        shippedRounds: 0,
      });
      continue;
    }

    if (!(SUB_SHIPPABLE as readonly string[]).includes(o.status)) continue;
    // 연장 결제 주문은 원주문 행이 슬롯의 배송을 대표한다(날짜 없이는 구간을 가릴 수 없다).
    if (o.renews_slot_id != null) continue;
    if (maps.pausedOrderIds.has(o.id)) continue;

    const shipISO = dateOnly(o.shipped_at) ?? asOfISO;
    // 요일별로 행을 나눈다 — 월+수 동시 구독은 요일마다 별개의 발송이다.
    const byDay = new Map<DeliveryDay, I[]>();
    for (const it of its) {
      if (!it.delivery_day) continue;
      const arr = byDay.get(it.delivery_day) ?? [];
      arr.push(it);
      byDay.set(it.delivery_day, arr);
    }
    const groups: [DeliveryDay | null, I[]][] = byDay.size > 0 ? [...byDay] : [[null, its]];
    for (const [day, dayItems] of groups) {
      // 해지·정지·회차소진·시작전 제외 — 회차 표기와 같은 스케줄(=같은 총회차)로 판정한다.
      if (scheduleForRow(maps, o, day, shipISO)?.excluded) continue;
      const info = roundInfo(maps, o, day, shipISO);
      out.push({
        order: o,
        items: dayItems,
        day,
        kind: "정기",
        carriedOver: false,
        shipISO,
        scheduledISO: shipISO,
        rescheduled: false,
        ...info,
        ...overPaidFor(maps, o, day, shipISO, info.total, shippedBySlot),
      });
    }
  }

  return out;
}
