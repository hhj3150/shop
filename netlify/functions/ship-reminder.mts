import type { Config } from "@netlify/functions";
import { createClient } from "@supabase/supabase-js";
import { isSolapiConfigured, sendInfo } from "../../lib/solapi";
import {
  buildReminderTargets,
  buildShipReminderMessage,
  type ReminderOrder,
  type ReminderItem,
  type ReminderSlot,
  type ReminderShipment,
} from "../../lib/ship-reminder";
import type { ShipmentReschedule } from "../../lib/shipment-reschedule";
import { logSms } from "../../lib/sms-log";
import { isShipSuspended } from "../../lib/ship-suspension";

type Dataset = {
  orders: ReminderOrder[];
  items: ReminderItem[];
  slots: ReminderSlot[];
  reminded: string[];
  dispatched: string[]; // 그 발송일분을 이미 출고(송장 기록)한 주문 — 예고 제외
  reschedules: ShipmentReschedule[]; // 배송일 변경(회차 1회 이동) — 새 날짜 전날에 예고
  // 확정일 이후 출고 기록 — 확정된 구독의 회차를 관리자 배송판과 똑같이 센다.
  //   (DB 함수가 아직 옛 버전이면 없다 → 달력 판정으로 떨어져 지금까지와 같다.)
  shipments: ReminderShipment[];
};

// 한국시각(KST) 기준 '내일' 발송일(YYYY-MM-DD). 저녁에 돌면 다음 영업일분을 예고한다.
function tomorrowKST(): string {
  const kstNow = new Date(Date.now() + 9 * 3600 * 1000);
  const t = new Date(
    Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate() + 1)
  );
  return t.toISOString().slice(0, 10);
}

export default async function handler(): Promise<Response> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const secret = process.env.PAYMENT_RECOVERY_SECRET; // 운영 cron 공용 시크릿 재사용
  if (!url || !anon || !secret || !isSolapiConfigured()) {
    console.warn("[ship-reminder] 미설정 — 건너뜀");
    return new Response("skip: not configured");
  }

  const shipDate = tomorrowKST();

  // 배송이 없는 날엔 '내일 발송됩니다' 를 보내지 않는다. 그 문자는 손님을 하루 기다리게
  //   만들고, 물건이 안 오면 그대로 신뢰가 깎인다. 일정(회차)은 건드리지 않는다 —
  //   언제 다시 보내는지는 사장님이 직접 안내한다.
  if (isShipSuspended(shipDate)) {
    console.log(`[ship-reminder] ${shipDate} 배송 중단일 — 예고를 보내지 않음`);
    return new Response(`skip: suspended ${shipDate}`);
  }

  const sb = createClient(url, anon);
  const { data, error } = await sb.rpc("ship_reminder_dataset", {
    p_secret: secret,
    p_ship_date: shipDate,
  });
  if (error) {
    console.error("[ship-reminder] dataset 조회 실패:", error.message);
    return new Response("error", { status: 500 });
  }

  const ds = (data ?? {}) as Partial<Dataset>;
  // DB 함수가 옛 버전으로 되돌아가면 shipments 가 없다 — 그러면 확정 회차를 못 세고 달력으로
  //   떨어져, 문자 받는 손님이 배송판과 조용히 갈린다. 로그에 남겨 알아챌 수 있게 한다.
  if (ds.shipments === undefined) {
    console.warn("[ship-reminder] dataset 에 shipments 가 없음 — 달력 판정으로 떨어짐(DB 함수 확인 필요)");
  }
  const targets = buildReminderTargets({
    dateISO: shipDate,
    orders: ds.orders ?? [],
    items: ds.items ?? [],
    slots: ds.slots ?? [],
    remindedOrderIds: new Set(ds.reminded ?? []),
    // 이미 출고돼 '발송 안내' 문자가 나간 건에 예고를 또 보내지 않는다.
    dispatchedOrderIds: new Set(ds.dispatched ?? []),
    reschedules: ds.reschedules ?? [],
    // 예고 대상을 배송판과 같게 — 확정 회차 + 그 뒤 출고 기록으로 센다.
    shipments: ds.shipments ?? [],
  });

  let sent = 0;
  for (const t of targets) {
    if (!t.shipPhone) continue;
    // 발송 전 원장 기록(확정 정책: 누락 < 중복). 재시도 시 중복 예고를 막는다.
    const { error: recErr } = await sb.rpc("record_ship_reminder", {
      p_secret: secret,
      p_order_id: t.orderId,
      p_ship_date: t.shipDate,
    });
    if (recErr) {
      console.error(`[ship-reminder] 원장 기록 실패 ${t.orderNo}:`, recErr.message);
      continue;
    }
    const m = buildShipReminderMessage(t);
    const result = await sendInfo(t.shipPhone, { text: m.text, subject: m.subject });
    // 관리자 문자 이력(sms_log)에도 남긴다 — 예고 문자가 이력에서 빠져 있었다.
    await logSms({
      kind: "ship_reminder",
      toPhone: t.shipPhone,
      body: m.text,
      channel: "info",
      ok: result.ok,
      failReason: result.ok ? null : (result.reason ?? null),
      orderId: t.orderId,
      meta: { shipDate: t.shipDate },
    });
    if (!result.ok) {
      console.warn(`[ship-reminder] 발송 실패 ${t.orderNo}:`, result);
      continue;
    }
    sent += 1;
  }

  console.log(`[ship-reminder] date=${shipDate} targets=${targets.length} sent=${sent}`);
  return new Response(`ok date=${shipDate} sent=${sent}`);
}

// 매일 09:00 UTC = 18:00 KST — 다음날 발송분을 전날 저녁에 예고.
export const config: Config = { schedule: "0 9 * * *" };
