// 출고 버튼이 눌리지 않은 정기 회차 찾기(순수, I/O 없음).
//   예약 함수(netlify/functions/auto-ship-record)가 이 결과를 '문자 없이' 출고로 기록한다.
//
//   배경(2026-12-02 실사고):
//     회차를 확정한 구독은 '확정 회차 + 그 뒤 출고 기록'으로 센다. 그런데 출고 기록은 사람이
//     배송판에서 버튼을 눌러야 생긴다. 11/25(수)·12/1(화) 이틀은 상자는 다 나갔는데 버튼이
//     한 번도 눌리지 않았다. 시스템은 그 회차를 '안 보낸 것'으로 봤고, 그날이 마지막 회차였던
//     손님(조성용·이태훈·홍성현 님)이 다음 주 명단에 다시 떴다 — 끝난 구독에 한 상자 더 갈 뻔했다.
//
//   원칙(회장님 2026-11-24): "배송해야 할 것은 모두 배송했다. 기록이 빠졌을 뿐이다."
//     → 그날 명단에 있었고, 다음 날 밤까지 아무도 출고를 누르지 않은 정기 회차는 '보낸 것'으로
//       기록한다. 달력으로 회차를 세던 때에는 원래 그랬다(날짜가 지나면 나간 것으로 쳤다).
//
//   하지 않는 것:
//     · 문자를 보내지 않는다 — 이미 받은 상자에 뒤늦은 '발송' 문자는 혼란만 준다.
//     · 단품은 건드리지 않는다 — 안 눌린 단품은 실제로 아직 안 나간 이월 건일 수 있다.
//     · 배송 중단일(lib/ship-suspension)은 건너뛴다 — 그날은 실제로 안 나갔다.
//     · 오늘·앞날은 건드리지 않는다 — 사람이 누를 차례다. 하루의 여유를 더 준다
//       (최근 5주 실측: 당일 출고 222건, 다음 날 28건, 그보다 늦은 건 0건).
//     · 사람이 그 날짜 이후로 회차를 확정한 구독은 건드리지 않는다 — 확정값이 그날까지의
//       진실이고, 그 위에 추정을 얹지 않는다(얹어도 회차는 달라지지 않는다 — 확정일 뒤만 센다).
import type { DeliveryDay } from "./cart";
import { isShipSuspended } from "./ship-suspension";
import {
  buildDatasetRoster,
  type ReminderItem,
  type ReminderOrder,
  type ReminderShipment,
  type ReminderSlot,
} from "./ship-reminder";
import type { ShipmentReschedule } from "./shipment-reschedule";

// 이 기능이 생긴 날. 그 전 날짜는 자동 기록하지 않는다 — 과거 정리는 사람이 회차 확정으로 한다.
export const AUTO_RECORD_START_ISO = "2026-12-02";
// 어제부터 며칠 전까지 훑는가. 예약 실행이 하루 이틀 빠져도 다음 실행이 메운다.
export const AUTO_RECORD_LOOKBACK_DAYS = 3;

function addDaysISO(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// 자동 기록할 날짜들(오름차순) — 어제 이전의 최근 며칠, 기능 시작일 이후, 배송 중단일 제외.
//   ★ 오름차순이어야 한다: 앞 날짜를 기록해야 뒤 날짜의 '그때까지 나간 회차'가 맞는다.
export function autoRecordDates(
  todayISO: string,
  isSuspended: (iso: string) => boolean = isShipSuspended
): string[] {
  const out: string[] = [];
  for (let back = AUTO_RECORD_LOOKBACK_DAYS; back >= 1; back -= 1) {
    const d = addDaysISO(todayISO, -back);
    if (d < AUTO_RECORD_START_ISO) continue;
    if (isSuspended(d)) continue;
    out.push(d);
  }
  return out;
}

export type MissedShipment = {
  orderId: string; // 그날 명단 행의 주문(원주문 또는 그 기간의 연장주문) — 배송판이 기록하는 것과 같은 키
  orderNo: string;
  day: DeliveryDay | null;
  slotId: number | null;
};

// dateISO 명단의 정기 회차 중 출고 기록이 없는 것.
//   loggedOrderIds = 그 날짜의 shipment_log 에 이미 행이 있는 주문.
export function buildMissedShipments(input: {
  dateISO: string;
  orders: ReminderOrder[];
  items: ReminderItem[];
  slots: ReminderSlot[];
  reschedules?: readonly ShipmentReschedule[];
  shipments?: readonly ReminderShipment[];
  loggedOrderIds: ReadonlySet<string>;
}): MissedShipment[] {
  const { entries, maps } = buildDatasetRoster(input);
  const out: MissedShipment[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (e.kind !== "정기") continue;
    const orderId = e.order.id;
    // 출고 기록의 키는 (주문, 발송일)이다. 공휴일로 두 요일분이 같은 날 나가면 한 주문이
    //   두 행으로 잡히지만 기록은 하나다.
    if (seen.has(orderId)) continue;
    if (input.loggedOrderIds.has(orderId)) continue;
    const slotId =
      (e.day ? maps.slotIdByOrderDay.get(`${orderId}|${e.day}`) : undefined) ??
      maps.slotIdByOrder.get(orderId) ??
      null;
    const slot = slotId != null ? maps.slotById.get(slotId) : undefined;
    const confirmedAt = slot?.rounds_confirmed_at ? slot.rounds_confirmed_at.slice(0, 10) : null;
    // 사람이 이 날짜(또는 그 뒤)까지 회차를 확정했다 — 그날분은 확정값에 들어 있다.
    if (confirmedAt != null && confirmedAt >= input.dateISO) continue;
    seen.add(orderId);
    out.push({ orderId, orderNo: e.order.order_no, day: e.day, slotId });
  }
  return out;
}
