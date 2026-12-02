import type { Config } from "@netlify/functions";
import { createClient } from "@supabase/supabase-js";
import { autoRecordDates, buildMissedShipments } from "../../lib/missed-shipments";
import type {
  ReminderOrder,
  ReminderItem,
  ReminderSlot,
  ReminderShipment,
} from "../../lib/ship-reminder";
import type { ShipmentReschedule } from "../../lib/shipment-reschedule";

// 출고 버튼이 눌리지 않은 정기 회차를 '문자 없이' 출고로 기록한다.
//   배경·원칙·하지 않는 것은 lib/missed-shipments.ts 머리말에 있다.
//   이 함수는 문자를 보내지 않는다 — Solapi 를 아예 불러오지 않는다.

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

  const sb = createClient(url, anon);
  const summary: string[] = [];
  // 오름차순으로 — 앞 날짜를 기록해야 뒤 날짜의 '그때까지 나간 회차'가 맞는다.
  //   날짜마다 dataset 을 새로 읽는 이유도 같다.
  for (const shipDate of autoRecordDates(todayKST())) {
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
      summary.push(`${shipDate}=0`);
      continue;
    }

    const { data: res, error: recErr } = await sb.rpc("auto_record_shipments", {
      p_secret: secret,
      p_ship_date: shipDate,
      p_order_ids: missed.map((m) => m.orderId),
    });
    if (recErr) {
      // 뒤 날짜는 이 날짜의 기록을 전제로 하므로 여기서 멈춘다(다음 실행이 다시 시도한다).
      console.error(`[auto-ship-record] ${shipDate} 기록 실패:`, recErr.message);
      return new Response("error", { status: 500 });
    }
    const recorded = (res as { recorded?: number } | null)?.recorded ?? 0;
    console.log(
      `[auto-ship-record] ${shipDate} 미기록 ${missed.length}건 → 자동 기록 ${recorded}건: ` +
        missed.map((m) => m.orderNo).join(", ")
    );
    summary.push(`${shipDate}=${recorded}`);
  }

  console.log(`[auto-ship-record] ${summary.join(" ") || "대상 날짜 없음"}`);
  return new Response(`ok ${summary.join(" ")}`);
}

// 매일 14:30 UTC = 23:30 KST — 어제까지의 미기록 회차를 메운다.
//   발송일 다음 날 밤이다: 당일과 다음 날은 사람이 누를 시간으로 남긴다.
export const config: Config = { schedule: "30 14 * * *" };
