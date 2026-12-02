import type { Config } from "@netlify/functions";
import { createClient } from "@supabase/supabase-js";
import { autoRecordDate, buildMissedShipments } from "../../lib/missed-shipments";
import type {
  ReminderOrder,
  ReminderItem,
  ReminderSlot,
  ReminderShipment,
} from "../../lib/ship-reminder";
import type { ShipmentReschedule } from "../../lib/shipment-reschedule";

// 출고 버튼이 눌리지 않은 '오늘'의 정기 회차를 문자 없이 출고로 기록한다.
//   배경·원칙·하지 않는 것은 lib/missed-shipments.ts 머리말에 있다.
//   이 함수는 문자를 보내지 않는다 — 문자 발송 코드를 아예 불러오지 않는다.
//   ★ 오늘 것만 한다. 지난 날짜의 명단을 다시 계산하면 그 사이 바뀐 상태(건너뛰기 자동 재개,
//     늦은 연장 입금)가 과거로 새어 들어 손님이 결제한 회차를 잃는다. 서버 함수도 오늘만 받는다.

type Dataset = {
  orders: ReminderOrder[];
  items: ReminderItem[];
  slots: ReminderSlot[];
  dispatched: string[]; // 그 발송일에 이미 출고 기록이 있는 주문
  reschedules: ShipmentReschedule[];
  shipments: ReminderShipment[]; // 확정일 이후 출고 기록 — 확정된 구독의 회차를 배송판과 같게 센다
};

function todayKST(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export default async function handler(): Promise<Response> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const secret = process.env.PAYMENT_RECOVERY_SECRET; // 운영 cron 공용 시크릿 재사용
  if (!url || !anon || !secret) {
    console.warn("[auto-ship-record] 미설정 — 건너뜀");
    return new Response("skip: not configured");
  }

  const shipDate = autoRecordDate(todayKST());
  if (!shipDate) {
    console.log("[auto-ship-record] 오늘은 대상이 아님(시작 전이거나 배송 중단일)");
    return new Response("skip: no date");
  }

  const sb = createClient(url, anon);
  const { data, error } = await sb.rpc("ship_reminder_dataset", {
    p_secret: secret,
    p_ship_date: shipDate,
  });
  if (error) {
    console.error(`[auto-ship-record] ${shipDate} dataset 조회 실패:`, error.message);
    return new Response("error", { status: 500 });
  }
  const ds = (data ?? {}) as Partial<Dataset>;
  // 확정 회차를 셀 재료(shipments)가 없으면 달력으로 판정하게 된다 — 그 명단으로는 기록하지 않는다.
  if (ds.shipments === undefined || ds.dispatched === undefined) {
    console.error("[auto-ship-record] dataset 이 옛 버전 — 기록하지 않고 멈춤");
    return new Response("error: stale dataset", { status: 500 });
  }

  const missed = buildMissedShipments({
    dateISO: shipDate,
    orders: ds.orders ?? [],
    items: ds.items ?? [],
    slots: ds.slots ?? [],
    reschedules: ds.reschedules ?? [],
    shipments: ds.shipments,
    loggedOrderIds: new Set(ds.dispatched),
  });
  if (missed.length === 0) {
    console.log(`[auto-ship-record] ${shipDate} 미기록 0건`);
    return new Response(`ok ${shipDate}=0`);
  }

  const { data: res, error: recErr } = await sb.rpc("auto_record_shipments", {
    p_secret: secret,
    p_ship_date: shipDate,
    p_order_ids: missed.map((m) => m.orderId),
  });
  if (recErr) {
    console.error(`[auto-ship-record] ${shipDate} 기록 실패:`, recErr.message);
    return new Response("error", { status: 500 });
  }
  const recorded = (res as { recorded?: number } | null)?.recorded ?? 0;
  console.log(
    `[auto-ship-record] ${shipDate} 미기록 ${missed.length}건 → 자동 기록 ${recorded}건: ` +
      missed.map((m) => m.orderNo).join(", ")
  );
  return new Response(`ok ${shipDate}=${recorded}`);
}

// 매일 13:00 UTC = 22:00 KST — 그날 명단의 미기록 회차를 그날 밤에 메운다.
//   · 출고는 14~16시에 눌린다 → 22시면 그날 출고는 끝났다.
//   · 건너뛰기 자동 재개(00:15)보다 앞이다 → 건너뛴 회차는 아직 정지 상태라 명단에 없다.
//   · 다음 날 09:00 종료 임박 안내보다 앞이다 → 마지막 회차가 나간 손님에게 '다음 주 종료' 문자가 가지 않는다.
//   · 서버 함수는 20시(KST) 전이거나 날짜가 오늘이 아니면 거절한다 — 늦게 돌아 자정을 넘기면 아무것도 하지 않는다.
export const config: Config = { schedule: "0 13 * * *" };
