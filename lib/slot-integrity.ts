// 구독 슬롯 무결성 판정(순수) — 관리자 '데이터 점검'의 단일 진실 소스.
//
//   손님 화면과 관리자 화면은 서로 다른 표를 본다. 두 표가 갈리는 순간 신뢰가 깨진다
//   ('다음 발송 9/7' 이라고 안내해 놓고 우유는 안 가는 식). 갈릴 수 있는 지점을 여기 모아
//   판정 규칙을 하나로 두고, 화면은 결과만 보여 준다.
//
//   ★ 결제 회차(총 회차)는 언제나 '확정된 블록 체인'(원주문 + 확정 연장주문)의 합이다.
//     slots.extended_weeks 는 늘기만 하고 줄지 않아서, 입금확인했던 연장주문을 나중에
//     '취소'로 되돌리면 회차가 남는다 — 손님·서버 환불(cancel_subscription)·배송 명단이
//     제각각 다른 총 회차를 말하게 된다. 블록 체인은 취소 즉시 줄어든다.
import { computeSchedule } from "./subscription-schedule";
import { kstDaysElapsed } from "./payment-recovery";
import { totalWeeks as blockTotalWeeks, type RawBlock } from "./subscription-timeline";

export type IntegritySlotFields = {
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

export type IntegrityOrderFields = {
  id: string;
  status: string;
  block_weeks: number | null;
};

// 이 슬롯이 손님에게서 받은 총 회차. 블록 체인이 있으면 그 합, 없으면(레거시) 옛 값.
export function paidRoundsForSlot<O extends IntegrityOrderFields>(
  slot: IntegritySlotFields,
  orderById: ReadonlyMap<string, O>,
  blocksBySlot?: ReadonlyMap<number, RawBlock[]>
): number {
  const blocks = blocksBySlot?.get(slot.id);
  if (blocks && blocks.length > 0) return blockTotalWeeks(blocks);
  const base = slot.order_id ? (orderById.get(slot.order_id)?.block_weeks ?? 0) : 0;
  return base + (slot.extended_weeks ?? 0);
}

// (1) 주문은 '취소'인데 구독 슬롯이 살아 있다.
//   손님 마이페이지에는 '활성' 구독과 다음 발송일이 뜨는데, 배송 명단에는 없어 우유가 안 간다.
//   요일 정원도 계속 차지해 신규 신청을 막는다. → admin_cancel_order 로 정리한다.
export function cancelledButActiveSlots<
  S extends IntegritySlotFields,
  O extends IntegrityOrderFields,
>(slots: readonly S[], orderById: ReadonlyMap<string, O>): S[] {
  return slots.filter(
    (s) =>
      s.status !== "해지" &&
      !!s.order_id &&
      orderById.get(s.order_id)?.status === "취소"
  );
}

// (2) 결제한 회차만큼 이미 나갔는데 아직 활성인 구독 → 다음 회차가 나가면 과배송이다.
//   배송 시트가 '발송금지'로 막지만, 원인(연장 미처리·회차 어긋남)은 사람이 판단해야 한다.
export function roundsUsedUpSlots<
  S extends IntegritySlotFields,
  O extends IntegrityOrderFields,
>(
  slots: readonly S[],
  orderById: ReadonlyMap<string, O>,
  shippedBySlot: ReadonlyMap<number, number>,
  blocksBySlot?: ReadonlyMap<number, RawBlock[]>
): { slot: S; paid: number; shipped: number }[] {
  return slots
    .filter((s) => s.status === "활성")
    .map((s) => ({
      slot: s,
      paid: paidRoundsForSlot(s, orderById, blocksBySlot),
      shipped: shippedBySlot.get(s.id) ?? 0,
    }))
    .filter((x) => x.paid > 0 && x.shipped >= x.paid);
}

// (2-1) 위 목록을 '끝난 구독'과 '과배송'으로 가른다.
//   ★ 왜 가르는가: 결제한 회차를 정확히 다 받은 구독(발송 = 결제)은 이상이 아니다 —
//     약속한 만큼 보내고 끝난 것이다. 그런데 슬롯을 '종료'로 내려 주는 자동 처리가 없어
//     이런 구독이 전부 빨간 경고에 쌓였다(2026-11 기준 25건). 매일 같은 25줄이 떠 있으면
//     정작 봐야 할 경고가 그 사이에 묻힌다. 사장님: "다 처리됐으니 경고 보내지 마".
//   · finished   — 발송 = 결제. 끝난 구독. 경고가 아니라 '연장 안내 대상' 목록이다.
//   · overShipped — 발송 > 결제. 결제한 것보다 더 나갔다. 이것만 경고다.
//   더 보내지 않게 막는 일은 여전히 배송 시트의 '발송금지'가 한다(두 경우 모두).
export function splitRoundsUsedUp<T extends { paid: number; shipped: number }>(
  used: readonly T[]
): { finished: T[]; overShipped: T[] } {
  return {
    finished: used.filter((x) => x.shipped === x.paid),
    overShipped: used.filter((x) => x.shipped > x.paid),
  };
}

// 슬롯별 '지금까지 나간 회차' — 점검 화면이 쓰는 숫자를 배송판·서버와 같게 맞춘다.
//   회차를 확정한 구독은 '확정 회차 + 그 뒤 출고 기록'(confirmedBySlot), 확정 전 구독은 지금까지처럼
//   출고 기록 개수(rawBySlot)다.
//
//   ★ 왜 필요한가(2026-12-02): 점검 화면만 옛 방식(출고 기록 개수)으로 세고 있었다. 회차를
//     확정해 12/12회로 끝난 구독도 기록이 9건이면 '끝난 구독'에 안 잡히고 '누락 3회'로 떴다
//     (끝난 73건 중 44건이 안 잡혔고, 29건이 누락으로 떴다). 화면이 "지난 회차를 출고 처리해
//     기록을 맞추라"고 시켜서 관리자가 지난 날짜의 출고를 눌렀고, 그때마다 발송 문자가 나갔다.
export function effectiveShippedBySlot(
  rawBySlot: ReadonlyMap<number, number>,
  confirmedBySlot: ReadonlyMap<number, number | null>
): Map<number, number> {
  const out = new Map<number, number>(rawBySlot);
  for (const [slotId, n] of confirmedBySlot) {
    if (n != null) out.set(slotId, n);
  }
  return out;
}

// 출고 기록 누락으로 볼 최소 차이. 1회는 '오늘·이번 주 분을 아직 출고 처리하지 않음'일 수
//   있어 정상 운영에서도 흔하다. 2회 이상 벌어지면 기록이 실제를 못 따라가고 있는 것이다.
export const SHIPMENT_GAP_THRESHOLD = 2;

// (3) 출고 기록(shipment_log)이 실제 발송을 못 따라가는 구독.
//   ★ 왜 중요한가: 과배송 최종 방어선(배송 시트의 '발송금지')이 바로 이 기록을 센다.
//     기록이 비어 있으면 방어선이 작동하지 않는다 — 12회를 이미 보냈는데 기록이 0회면
//     시트는 계속 '보내도 된다'고 말한다. 손님 마이페이지의 '배송 현황'도 이 기록으로 그려서,
//     받은 우유가 화면에 없으면 손님이 먼저 이상을 느낀다.
export function shipmentGapSlots<
  S extends IntegritySlotFields,
  O extends IntegrityOrderFields,
>(
  slots: readonly S[],
  orderById: ReadonlyMap<string, O>,
  shippedBySlot: ReadonlyMap<number, number>,
  todayISO: string,
  blocksBySlot?: ReadonlyMap<number, RawBlock[]>,
  threshold: number = SHIPMENT_GAP_THRESHOLD,
  // 회차를 확정한 구독 — 이 점검에서 뺀다. 확정값이 '지금까지 나간 회차'의 진실이고
  //   달력(예상 회차)은 더 이상 기준이 아니다. 기록 개수가 달력보다 적다는 건 경고가 아니다.
  confirmedSlotIds?: ReadonlySet<number>
): { slot: S; expected: number; shipped: number; gap: number }[] {
  const now = new Date(`${todayISO}T00:00:00`);
  return slots
    .filter((s) => s.status === "활성" && s.started_at != null && !confirmedSlotIds?.has(s.id))
    .map((s) => {
      const total = paidRoundsForSlot(s, orderById, blocksBySlot);
      const sch = computeSchedule(
        {
          startedAt: s.started_at,
          firstShipDate: s.first_ship_date,
          totalWeeks: total,
          paused: s.paused,
          pausedAt: s.paused_at,
          pausedDays: s.paused_days ?? 0,
        },
        now
      );
      const shipped = shippedBySlot.get(s.id) ?? 0;
      return { slot: s, expected: sch.delivered, shipped, gap: sch.delivered - shipped };
    })
    .filter((x) => x.gap >= threshold)
    .sort((a, b) => b.gap - a.gap || a.slot.id - b.slot.id);
}

// 며칠 지나도록 입금이 없으면 '식은' 연장 신청으로 본다. 3일 = 주말을 한 번 넘긴 길이.
//   주문관리 목록의 '미입금 D+3 확인필요' 배지와 같은 기준일·같은 셈법(kstDaysElapsed)이다.
export const STALE_RENEWAL_DAYS = 3;

export type PendingRenewalOrderFields = {
  id: string;
  order_no: string;
  status: string;
  total_amount: number;
  renews_slot_id: number | null;
  created_at: string;
  user_id: string | null;
};

// (4) 연장을 신청해 놓고 입금이 안 들어온 채 며칠 지난 주문.
//   ★ 왜 중요한가: 목장은 이 손님이 이어서 받을지 모른 채 다음 주 생산량을 잡는다.
//     손님 쪽도 대개 '입금하려다 잊은' 상태다 — 계좌를 잃어버렸거나 금액을 못 찾은 경우가 많다.
//     한 통 넣으면 대부분 살아나는 건들이라, 조용히 사라지게 두면 그대로 이탈이 된다.
//     회차소진(2)과 달리 이쪽은 손님이 이미 '이어받겠다'는 의사를 밝힌 건이다.
export function stalePendingRenewals<O extends PendingRenewalOrderFields>(
  orders: readonly O[],
  todayISO: string,
  thresholdDays: number = STALE_RENEWAL_DAYS
): { order: O; daysWaiting: number }[] {
  const parsed = Date.parse(`${todayISO}T00:00:00+09:00`);
  if (Number.isNaN(parsed)) return [];
  const today = new Date(parsed);
  return orders
    .filter((o) => o.status === "입금대기" && o.renews_slot_id != null)
    .map((o) => ({ order: o, daysWaiting: kstDaysElapsed(o.created_at, today) }))
    .filter((x) => x.daysWaiting >= thresholdDays)
    .sort((a, b) => b.daysWaiting - a.daysWaiting || a.order.order_no.localeCompare(b.order.order_no));
}
