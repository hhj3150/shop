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
//     → 그날 명단에 있었는데 그날 밤까지 아무도 출고를 누르지 않은 정기 회차는 '보낸 것'으로
//       기록한다. 달력으로 회차를 세던 때에는 원래 그랬다(날짜가 지나면 나간 것으로 쳤다).
//
//   ★ '그날 밤, 그날 것만' — 지난 날짜를 다시 계산하지 않는다.
//     첫 설계는 다음 날 밤에 지난 며칠의 명단을 다시 만들어 메웠다. 독립 검토가 막았다:
//     지난 날짜의 명단을 '지금 상태'로 다시 만들면 그 사이 바뀐 것이 과거로 새어 든다.
//       · '이번 주 건너뛰기'는 다음 날 00:15 에 자동 재개된다 → 건너뛴 회차가 미기록 출고로 보여
//         받은 것으로 적힌다(손님이 결제 회차를 잃는다. 건너뛸 때마다).
//       · 배송 요일이 지난 뒤 입금된 연장분의 첫 회차가 입금 전 날짜에 나간 것으로 적힌다.
//     그래서 명단이 가장 신선한 그날 22:00(KST)에 그날 것만 기록한다. 건너뛰기·정지는 아직
//     정지 상태이고, 출고는 14~16시에 눌리므로(최근 5주 226건 전부) 그날 출고는 끝난 뒤다.
//     예약 실행이 하루 빠지면 그날 미기록분은 메우지 않는다 — 사람이 회차 확정으로 바로잡는다.
//
//   하지 않는 것(어긋나는 방향은 전부 '기록하지 않음' — 손님이 결제한 회차를 잃지 않는 쪽):
//     · 문자를 보내지 않는다.
//     · 단품은 건드리지 않는다 — 안 눌린 단품은 실제로 아직 안 나간 이월 건일 수 있다.
//     · 배송 중단일(lib/ship-suspension)은 건너뛴다 — 그날은 실제로 안 나갔다.
//     · 회차를 확정하지 않은(달력으로 세는) 구독은 건드리지 않는다 — 기록이 회차에 쓰이지 않는다.
//     · 사람이 그 날짜(또는 그 뒤)까지 회차를 확정한 구독은 건드리지 않는다 — 확정값이 진실이다.
//     · 그날 입금된 연장분의 첫 회차는 서버(auto_record_shipments)가 건너뛴다.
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

// 이 기능이 처음 도는 날. 그 전 날짜는 자동 기록하지 않는다 — 과거 정리는 사람이 회차 확정으로 한다.
//   (12/2 수요일 명단은 그날 오후 사람이 전부 눌렀다.)
export const AUTO_RECORD_START_ISO = "2026-12-03";

// 오늘 자동 기록을 돌릴 날짜 — 오늘이거나, 돌리지 않는 날이면 null.
//   ★ 오늘만 돌려준다. 지난 날짜를 돌려주는 순간 위의 '과거로 새어 드는' 결함이 되살아난다.
export function autoRecordDate(
  todayISO: string,
  isSuspended: (iso: string) => boolean = isShipSuspended
): string | null {
  const today = todayISO.slice(0, 10);
  if (today < AUTO_RECORD_START_ISO) return null;
  if (isSuspended(today)) return null;
  return today;
}

export type MissedShipment = {
  orderId: string; // 그날 명단 행의 주문(원주문 또는 그 기간의 연장주문) — 배송판이 기록하는 것과 같은 키
  orderNo: string;
  day: DeliveryDay | null;
  slotId: number;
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
    // 회차를 확정하지 않은 구독은 달력으로 센다 — 기록이 회차에 쓰이지 않으니 만들지 않는다.
    if (slotId == null || confirmedAt == null) continue;
    // 사람이 이 날짜(또는 그 뒤)까지 회차를 확정했다 — 그날분은 확정값에 들어 있다.
    if (confirmedAt >= input.dateISO) continue;
    seen.add(orderId);
    out.push({ orderId, orderNo: e.order.order_no, day: e.day, slotId });
  }
  return out;
}
