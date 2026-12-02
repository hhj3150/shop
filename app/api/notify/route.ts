import { NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { sendInfo, isSolapiConfigured, type AlimtalkSpec, type InfoMessage } from "@/lib/solapi";
import { logSms } from "@/lib/sms-log";
import { overDailyCap } from "@/lib/sms-quota";
import { DEPOSIT } from "@/lib/site";
import { formatKRW } from "@/lib/products";
import { courierLabel, trackingUrl } from "@/lib/couriers";
import {
  dispatchScheduleForSlot,
  pickSlotForShipDate,
  type DispatchSlotInfo,
} from "@/lib/dispatch-schedule";
import { firstDeliveryRitualNote } from "@/lib/first-delivery";
import { confirmedRoundAt, roundSuffix as roundSuffixOf } from "@/lib/round-label";
import { CONFIRMED_STATUSES } from "@/lib/roster-maps";
import {
  isNoticeFresh,
  isRoundNoticeFresh,
  NOTICE_MAX_DAYS,
  ROUND_DELIVERED_MAX_DAYS,
  ROUND_SHIPPED_MAX_DAYS,
} from "@/lib/notice-freshness";
import { buildPaymentConfirmedMessage } from "@/lib/payment-confirmed-message";
import { buildOrderReceivedMessage } from "@/lib/order-received-message";
import { renewalNoticeTarget } from "@/lib/renewal-notify";

// 정보성 문자 자동 발송. 클라이언트가 세션 토큰과 함께 호출하면 서버에서
// 토큰을 검증하고, DB의 권위 있는 값으로 수신번호·문구를 구성해 발송한다.
// (문구를 클라이언트가 정하지 못하게 하여 임의 발송/스팸을 차단)

type OrderKind = "order_received" | "payment_confirmed" | "shipped" | "delivered" | "order_cancelled";
type GiftKind = "gift_subscription" | "gift_once";
type RenewalKind = "renewal_guide" | "renewal_confirmed";
// 선물 메시지 서버측 한도 — components/GiftOptions 의 maxLength 와 같은 값.
const GIFT_MESSAGE_MAX = 80;

const ADMIN_KINDS = new Set(["payment_confirmed", "shipped", "delivered", "renewal_confirmed", "order_cancelled"]);

type Body = {
  kind: OrderKind | GiftKind | RenewalKind | "subscription_cancelled" | "welcome";
  orderId?: string;
  slotId?: number;
  // 관리자가 문자 이력 화면에서 '재발송'을 직접 누른 경우에만 true.
  //   지난 배송 차단(신선도 규칙)을 건너뛴다 — 자동 경로에서는 절대 켜지지 않는다.
  resend?: boolean;
  // 발송·배송완료 안내가 가리키는 회차의 발송일('YYYY-MM-DD'). 배송판이 처리한 그 행.
  //   구독은 한 주문이 회차마다 재출고되므로, 이 값이 있어야 '지금 처리한 회차'를 정확히
  //   집어 신선도·회차 표기를 판정한다. 없으면 가장 최근 출고 회차로 본다.
  shipDate?: string;
};

// 발송·배송완료 안내를 보내도 되는 회차인지(신선도). 기준은 '실제 출고 시각'.
//   회차별 권위값인 shipment_log.shipped_at → 없으면 주문 행의 shipped_at/ship_date 순.
//   ★ 이 판정이 서버에 있어야 어떤 경로(행 처리·일괄 정리·주문목록·향후 신규 코드)로
//     들어와도 '지난 배송 문자'가 새 나가지 않는다. 화면 쪽 판정은 미리보기일 뿐이다.
type DispatchRowInfo = {
  found: boolean; // 그 회차의 출고 기록(shipment_log 행)이 있는가
  shipDate: string | null;
  shippedAt: string | null;
  courier: string | null;
  trackingNo: string | null;
};

async function lastDispatchOf(
  sb: SupabaseClient,
  orderId: string,
  shipDate?: string
): Promise<DispatchRowInfo> {
  // 회차를 지정했으면 그 회차 행을, 아니면 '발송일이 가장 늦은' 출고 회차를 본다.
  //   ★ 기록한 시각(shipped_at) 순으로 고르면 안 된다 — 지난 날짜의 빠진 기록을 뒤늦게 채우면
  //     그 옛 회차가 '가장 최근에 기록한 회차'가 되어, 정작 이번 주 회차의 안내가 옛 회차로
  //     판정된다(2026-12-02: 10월 회차를 채운 구독의 최신 기록이 10/13·10/19 가 됐다).
  //   ★ 회차를 지정하지 않았으면 '오늘까지'의 회차에서 고른다 — 며칠 앞 회차를 미리 처리해 둔
  //     주문은 그 앞날 회차가 최신으로 잡혀, 오늘 닫는 회차의 안내가 엉뚱한 회차로 판정된다.
  //     오늘까지의 기록이 하나도 없을 때만 전체에서 고른다.
  const FIELDS = "ship_date, shipped_at, courier, tracking_no";
  type Row = {
    ship_date: string | null;
    shipped_at: string | null;
    courier: string | null;
    tracking_no: string | null;
  };
  let data: Row | null = null;
  if (shipDate) {
    const r = await sb
      .from("shipment_log")
      .select("ship_date, shipped_at, courier, tracking_no")
      .eq("order_id", orderId)
      .eq("ship_date", shipDate)
      .maybeSingle();
    data = (r.data as Row | null) ?? null;
  } else {
    const todayISO = kstTodayISO();
    const upToToday = await sb
      .from("shipment_log")
      .select(FIELDS)
      .eq("order_id", orderId)
      .not("shipped_at", "is", null)
      .lte("ship_date", todayISO)
      .order("ship_date", { ascending: false })
      .limit(1)
      .maybeSingle();
    data = (upToToday.data as Row | null) ?? null;
    if (!data) {
      const any = await sb
        .from("shipment_log")
        .select(FIELDS)
        .eq("order_id", orderId)
        .not("shipped_at", "is", null)
        .order("ship_date", { ascending: false })
        .limit(1)
        .maybeSingle();
      data = (any.data as Row | null) ?? null;
    }
  }
  return {
    found: data != null,
    shipDate: data?.ship_date ?? null,
    shippedAt: data?.shipped_at ?? null,
    courier: data?.courier ?? null,
    trackingNo: data?.tracking_no ?? null,
  };
}

const SHOP = "송영신목장";

// 현재 KST 날짜(YYYY-MM-DD). KST는 DST 없는 UTC+9.
function kstTodayISO(): string {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const DAY_LABEL: Record<string, string> = {
  mon: "월",
  tue: "화",
  wed: "수",
  thu: "목",
  fri: "금",
};

function userClient(token: string): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
  return createClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// 1회성 알림(주문·가입당 한 번)의 서버측 중복발송 차단 대상.
//   클라이언트는 1회만 호출하도록 설계됐지만 서버가 이를 강제하지 않아, 같은 orderId 로
//   반복 POST 하면 임의 지정 가능한 수신번호(ship_phone)로 문자를 무제한 보낼 수 있었다
//   (스팸 중계·비용 남용). sms_log 의 성공 기록을 근거로 재발송을 거른다.
//   실패(ok=false) 기록은 재시도를 막지 않고, 판정 불가(시크릿 미설정 등) 시엔 발송을
//   막지 않는다(best-effort — 정상 1회 발송이 우선).
const ONCE_PER_ORDER_KINDS = new Set([
  "order_received",
  "gift_subscription",
  "gift_once",
  "renewal_guide",
]);

async function alreadySent(
  kind: string,
  ids: { orderId?: string | null; userId?: string | null }
): Promise<boolean> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const secret = process.env.CONFIRM_PAYMENT_SECRET;
  if (!url || !anon || !secret) return false;
  try {
    const sb = createClient(url, anon, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data } = await sb.rpc("sms_already_sent", {
      p_secret: secret,
      p_kind: kind,
      p_order_id: ids.orderId ?? null,
      p_user_id: ids.userId ?? null,
    });
    return data === true;
  } catch {
    return false;
  }
}

// 발송 + 이력 적재(클레임 복기). 로그는 best-effort — 실패해도 발송/응답을 막지 않는다.
async function sendAndLog(
  kind: string,
  ids: { userId?: string | null; orderId?: string | null; slotId?: number | null },
  phone: string,
  msg: InfoMessage
) {
  // 번호당 일일 상한(lib/sms-quota) — 손님이 촉발하는 알림만 대상이다.
  //   관리자 전용 종류는 호출 전에 is_admin 검사를 통과한 것이라 상한을 적용하지 않는다.
  //   상한이 관리자의 발송·배송 안내를 막으면 운영이 멈춘다. 남용 주체는 손님 경로다.
  if (!ADMIN_KINDS.has(kind) && (await overDailyCap(phone))) {
    await logSms({
      kind,
      toPhone: phone,
      body: msg.text,
      templateKey: msg.alimtalk?.templateKey,
      channel: "info",
      ok: false,
      failReason: "daily_cap_exceeded",
      userId: ids.userId ?? null,
      orderId: ids.orderId ?? null,
      meta: ids.slotId != null ? { slotId: ids.slotId } : null,
    });
    return { ok: false as const, reason: "daily_cap_exceeded" };
  }

  const r = await sendInfo(phone, msg);
  await logSms({
    kind,
    toPhone: phone,
    body: msg.text,
    templateKey: msg.alimtalk?.templateKey,
    channel: "info",
    ok: r.ok,
    failReason: r.ok ? null : (r.reason ?? null),
    userId: ids.userId ?? null,
    orderId: ids.orderId ?? null,
    meta: ids.slotId != null ? { slotId: ids.slotId } : null,
  });
  return r;
}

// 슬롯 단위 중복발송 판정 — '해지 접수' 문자는 슬롯당 한 번이면 된다.
//   주문 단위(alreadySent)로는 한 주문에 요일이 둘일 때 두 번째 슬롯이 통째로 막힌다.
async function alreadySentForSlot(kind: string, slotId: number): Promise<boolean> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const secret = process.env.CONFIRM_PAYMENT_SECRET;
  if (!url || !anon || !secret) return false;
  try {
    const sb = createClient(url, anon, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data } = await sb.rpc("sms_already_sent_slot", {
      p_secret: secret,
      p_kind: kind,
      p_slot_id: slotId,
    });
    return data === true;
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  if (!isSolapiConfigured()) {
    // 환경변수 미설정 시에도 주문 흐름을 막지 않는다.
    return NextResponse.json({ ok: false, reason: "not_configured" });
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    return NextResponse.json({ ok: false, reason: "supabase_env_missing" });
  }

  const auth = req.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!token) return NextResponse.json({ ok: false, reason: "no_token" }, { status: 401 });

  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return NextResponse.json({ ok: false, reason: "bad_json" }, { status: 400 });
  }

  const sb = userClient(token);
  const { data: auth_user, error: authErr } = await sb.auth.getUser();
  if (authErr || !auth_user?.user) {
    return NextResponse.json({ ok: false, reason: "invalid_token" }, { status: 401 });
  }
  const userId = auth_user.user.id;

  // 관리자 전용 알림은 호출자가 관리자인지 확인한다.
  //   확인을 통과하면 일일 상한도 적용하지 않는다 — 관리자가 직접 누른 발송이라
  //   상한이 운영을 막으면 안 된다(남용 주체는 손님 경로다).
  if (ADMIN_KINDS.has(body.kind)) {
    const { data: prof } = await sb.from("profiles").select("is_admin").eq("id", userId).single();
    if (!prof?.is_admin) {
      return NextResponse.json({ ok: false, reason: "forbidden" }, { status: 403 });
    }
  }

  // 1회성 알림 중복발송 차단(서버 강제) — 위 ONCE_PER_ORDER_KINDS 주석 참고.
  if (body.kind === "welcome" && (await alreadySent("welcome", { userId }))) {
    return NextResponse.json({ ok: true, reason: "duplicate_skipped" });
  }
  if (
    ONCE_PER_ORDER_KINDS.has(body.kind) &&
    body.orderId &&
    (await alreadySent(body.kind, { orderId: body.orderId }))
  ) {
    return NextResponse.json({ ok: true, reason: "duplicate_skipped" });
  }

  if (body.kind === "welcome") {
    return handleWelcome(sb, userId);
  }
  if (body.kind === "gift_subscription" || body.kind === "gift_once") {
    return handleGift(sb, body.kind, body.orderId);
  }
  if (body.kind === "subscription_cancelled") {
    return handleCancel(sb, body.slotId);
  }
  if (body.kind === "renewal_guide" || body.kind === "renewal_confirmed") {
    return handleRenewal(sb, body.kind, body.orderId);
  }
  return handleOrder(sb, body.kind, body.orderId, body.resend === true, body.shipDate);
}

// 회원가입 환영 문자. 수신번호·이름은 본인 프로필에서 가져온다(임의 발송 방지).
async function handleWelcome(sb: SupabaseClient, userId: string) {
  const { data: prof } = await sb
    .from("profiles")
    .select("name, phone")
    .eq("id", userId)
    .single();
  const phone = (prof?.phone as string | null) ?? "";
  if (!phone) return NextResponse.json({ ok: false, reason: "no_phone" });
  const name = (prof?.name as string) || "고객";
  const text =
    `[${SHOP}] ${name}님, 회원가입을 환영합니다.\n` +
    `정기구독은 선착순 한정으로 모십니다. 주문해 주시면 입금 안내와 발송 소식을 문자로 전해드리겠습니다.`;
  const r = await sendAndLog("welcome", { userId }, phone, {
    text,
    subject: `[${SHOP}] 가입을 환영합니다`,
    alimtalk: {
      templateKey: "WELCOME",
      variables: { "#{고객명}": name },
    },
  });
  return NextResponse.json(r);
}

async function handleOrder(
  sb: SupabaseClient,
  kind: OrderKind,
  orderId?: string,
  resend = false,
  shipDate?: string
) {
  if (!orderId) return NextResponse.json({ ok: false, reason: "no_order" }, { status: 400 });
  const { data: o } = await sb
    .from("orders")
    .select("order_no, total_amount, ship_name, ship_phone, courier, tracking_no, is_gift, gifter_name, ship_date, delivery_method, user_id, order_type, block_weeks, shipped_at, renews_slot_id")
    .eq("id", orderId)
    .single();
  if (!o) return NextResponse.json({ ok: false, reason: "order_not_found" }, { status: 404 });

  const name = (o.ship_name as string) || "고객";
  const account = `${DEPOSIT.bank} ${DEPOSIT.account} (예금주 ${DEPOSIT.holder})`;

  // ── 지난 배송 차단(서버 강제) ──
  //   발송·배송완료 안내는 '그 물건이 실제로 나간 시점'이 최근일 때만 보낸다.
  //   밀린 배송 기록을 한꺼번에 정리(백필)해도 지나간 문자가 새 나가지 않게 하는 마지막 관문.
  //   회차 발송일(shipment_log)을 여기서 한 번만 조회해 아래 회차 표기에도 재사용한다.
  //   관리자가 문자 이력 화면에서 직접 누른 재발송(resend)만 이 규칙을 건너뛴다.
  let lastDispatch: DispatchRowInfo | null = null;
  if (kind === "shipped" || kind === "delivered") {
    lastDispatch = await lastDispatchOf(sb, orderId, shipDate);
    const dispatchedAt =
      lastDispatch.shippedAt ?? (o.shipped_at as string | null) ?? (o.ship_date as string | null);
    if (!resend && !isNoticeFresh(dispatchedAt, kstTodayISO())) {
      // 발송하지 않으므로 sms_log 에도 남기지 않는다(보낸 적 없는 문자를 이력에 만들지 않는다).
      return NextResponse.json({
        ok: true,
        reason: "stale_skipped",
        dispatchedAt,
        maxDays: NOTICE_MAX_DAYS,
      });
    }
    // ── 지난 날짜 기록(백필) 차단 — 정기 회차만 ──
    //   위 판정은 '출고를 기록한 시각'을 보는데, 지난 날짜 시트에서 빠진 기록을 채우면 그 시각이
    //   '지금'이라 전부 통과한다(2026-12-02: 10월·11/25 회차 11건에 발송 문자가 나갔다).
    //   정기 회차는 그 회차의 발송일도 함께 본다. 단품은 이월 발송이 실제로 있어 대상이 아니다.
    //   ★ 회장님 지시(2026-12-02): "지난 거 정리한다고 출고 버튼 누르면 문자 보내지 마라."
    //     발송 안내는 발송일이 오늘(또는 앞날)인 회차에만 나간다 — 하루라도 지났으면 기록만.
    //     배송완료 안내는 발송일 4일 이내(정상 운영의 도착 확인 범위)까지만 나간다.
    const roundDate = lastDispatch.shipDate ?? shipDate ?? null;
    if (
      !resend &&
      o.order_type === "구독" &&
      !isRoundNoticeFresh(kind, roundDate, kstTodayISO())
    ) {
      return NextResponse.json({
        ok: true,
        reason: "backfill_skipped",
        roundDate,
        maxDays: kind === "shipped" ? ROUND_SHIPPED_MAX_DAYS : ROUND_DELIVERED_MAX_DAYS,
      });
    }
  }

  if (kind === "order_cancelled") {
    // 주문 취소 안내. 선물 주문이면 받는 분이 아니라 보낸 분(주문자)에게 보낸다.
    let toPhone = o.ship_phone as string;
    let toName = name;
    if (o.is_gift) {
      const { data: prof } = await sb
        .from("profiles")
        .select("name, phone")
        .eq("id", o.user_id as string)
        .single();
      if (prof?.phone) {
        toPhone = prof.phone as string;
        toName = (o.gifter_name as string) || (prof.name as string) || name;
      }
    }
    const text =
      `[${SHOP}] ${toName}님, 주문이 취소되었습니다.\n` +
      `주문번호 ${o.order_no}\n` +
      `이미 입금하셨다면 입력하신 환불 계좌로 처리해 드립니다. 문의 주시면 빠르게 도와드리겠습니다.`;
    const r = await sendAndLog(
      kind,
      { orderId, userId: (o.user_id as string | null) ?? null },
      toPhone,
      { text, subject: `[${SHOP}] 주문 취소` }
    );
    return NextResponse.json(r);
  }

  if (kind === "order_received") {
    // 주문 접수 + 입금 안내 (알림톡 PAYMENT_GUIDE, 미승인 시 LMS 폴백).
    //   문구는 비회원 경로(/api/notify/guest)와 같은 조립기를 쓴다.
    const m = buildOrderReceivedMessage({
      shipName: o.ship_name as string | null,
      orderNo: o.order_no as string,
      amountLabel: formatKRW(o.total_amount as number),
      account,
      shipDate: o.ship_date as string | null,
      deliveryMethod: o.delivery_method as string | null,
    });
    const alimtalk: AlimtalkSpec = {
      templateKey: "PAYMENT_GUIDE",
      variables: m.variables,
    };
    const r = await sendAndLog(kind, { orderId }, o.ship_phone as string, {
      text: m.text,
      subject: m.subject,
      alimtalk,
    });
    return NextResponse.json(r);
  }

  if (kind === "payment_confirmed") {
    // 입금 확인 (알림톡 PAYMENT_CONFIRMED, 미승인 시 LMS 폴백).
    //   문구는 PayAction 웹훅(자동 입금확인) 경로와 같은 조립기를 쓴다 — 두 경로가
    //   서로 다른 말을 하지 않도록.
    const m = buildPaymentConfirmedMessage({
      shipName: o.ship_name as string | null,
      orderNo: o.order_no as string,
      shipDate: o.ship_date as string | null,
      deliveryMethod: o.delivery_method as string | null,
    });
    const alimtalk: AlimtalkSpec = {
      templateKey: "PAYMENT_CONFIRMED",
      variables: m.variables,
    };
    const r = await sendAndLog(kind, { orderId }, o.ship_phone as string, {
      text: m.text,
      subject: m.subject,
      alimtalk,
    });
    return NextResponse.json(r);
  }

  if (kind === "delivered") {
    // 배송 완료 안내 (알림톡 DELIVERED, 미승인 시 LMS 폴백).
    const text =
      `[${SHOP}] ${name}님, 상품이 배송 완료되었습니다.\n` +
      `주문번호 ${o.order_no}\n` +
      `신선할 때 맛있게 드세요. 또 찾아주시면 감사하겠습니다.`;
    const alimtalk: AlimtalkSpec = {
      templateKey: "DELIVERED",
      variables: {
        "#{고객명}": name,
        "#{주문번호}": o.order_no as string,
      },
    };
    const r = await sendAndLog(kind, { orderId }, o.ship_phone as string, {
      text,
      subject: `[${SHOP}] 배송 완료`,
      alimtalk,
    });
    return NextResponse.json(r);
  }

  // shipped — 발송 안내 (알림톡 SHIPPED, 미승인/송장 누락 시 LMS 폴백).
  //   ★ 정기 회차의 택배사·송장은 '그 회차의 기록'(shipment_log)에서 읽는다. 주문 행에는 가장
  //     최근에 누른 회차의 송장 하나만 남아 있어, 그 회차 기록에 송장이 없는데(시스템이 메운
  //     회차, 송장 없이 누른 회차) 주문 행 값을 쓰면 지난 회차의 송장번호가 이번 회차 문자에
  //     실린다. 기록이 없을 때와 단품은 지금처럼 주문 행 값을 쓴다.
  const useRowTracking = o.order_type === "구독" && lastDispatch?.found === true;
  const courierId = useRowTracking
    ? (lastDispatch?.courier ?? (o.courier as string | null))
    : (o.courier as string | null);
  const courier = courierLabel(courierId);
  const tracking = useRowTracking
    ? (lastDispatch?.trackingNo ?? "")
    : ((o.tracking_no as string | null) ?? "");
  const url = trackingUrl(courierId, tracking);

  // 구독 발송이면 "총 N회 중 M번째"를 본문에 덧붙인다(서버 권위 재계산).
  //   회차는 발송일(shipped_at, 없으면 ship_date/오늘) 기준으로 산출 — DispatchPanel 과 동일 SSOT.
  //   주의: 회차 표시는 LMS 본문에만 넣는다. SHIPPED 알림톡 변수에 회차를 강제하면
  //     회차가 없는 단품 발송까지 빈 값→LMS 폴백되어 단품 알림톡이 비활성화되므로 제외.
  let roundSuffix = "";
  // 첫 배송(1회차)에만 '왜 이 우유인지' 브랜드필름 한 줄을 덧붙이고(LMS 본문),
  //   알림톡은 전용 FIRST_SHIPPED 템플릿(필름 버튼 포함)으로 보낸다. FIRST_SHIPPED 의
  //   templateId(env) 가 아직 없으면 자동으로 LMS(이 ritual 본문)로 폴백된다.
  let firstNote = "";
  let isFirstDelivery = false;
  if (o.order_type === "구독") {
    // 이번에 나가는 회차의 발송일. orders.shipped_at 은 '최초 발송일'로 고정 보존되므로
    //   (decideShipOut: shipped_at ?? shipISO) 그 값으로 회차를 세면 2회차부터 계속 같은
    //   숫자가 찍힌다(실사고: "8회 중 2번째"가 5회 연속 발송). 회차별 권위값인
    //   shipment_log 에서 '가장 최근에 출고한 회차'의 발송일을 쓴다.
    const shipISO = (
      lastDispatch?.shipDate ??
      (o.shipped_at as string | null) ??
      (o.ship_date as string | null) ??
      kstTodayISO()
    ).slice(0, 10);
    // 이 발송이 '어느 구독(슬롯)의 몇 회차'인지 찾는다.
    //   · 원주문 발송: 슬롯이 이 주문에 붙어 있다(subscription_slots.order_id).
    //     한 주문에 요일이 둘이면 슬롯도 둘 → 그 날짜에 배송이 놓인 슬롯을 고른다.
    //   · 연장(재구독) 주문 발송: 슬롯은 원주문에 그대로 있고, 이 주문이 orders.renews_slot_id
    //     로 그 슬롯을 가리킨다. 예전엔 order_id 로만 찾아 슬롯을 못 만나 회차 표기가
    //     통째로 빠졌다(실사고: 연장 구독자 15명의 발송 문자에 회차가 없었다).
    //   · 총 회차는 '슬롯 기준'(원주문 block_weeks + extended_weeks)이라야 마이페이지·배송판과
    //     같은 숫자가 나온다. 연장주문의 block_weeks 는 이번 연장분일 뿐이라 총회차가 아니다.
    const SLOT_FIELDS =
      "id, order_id, status, started_at, first_ship_date, paused, paused_at, paused_days, extended_weeks, rounds_confirmed_count, rounds_confirmed_at";
    const renewsSlotId = (o as { renews_slot_id?: number | null }).renews_slot_id ?? null;
    const { data: slotRows } = renewsSlotId
      ? await sb.from("subscription_slots").select(SLOT_FIELDS).eq("id", renewsSlotId)
      : await sb.from("subscription_slots").select(SLOT_FIELDS).eq("order_id", orderId);
    const slots = (slotRows ?? []) as (DispatchSlotInfo & {
      id: number;
      order_id: string | null;
      rounds_confirmed_count: number | null;
      rounds_confirmed_at: string | null;
    })[];

    let baseWeeks = (o.block_weeks as number | null) ?? 0;
    if (renewsSlotId && slots[0]?.order_id) {
      const { data: root } = await sb
        .from("orders")
        .select("block_weeks")
        .eq("id", slots[0].order_id)
        .maybeSingle();
      baseWeeks = (root?.block_weeks as number | null) ?? baseWeeks;
    }

    const picked = pickSlotForShipDate(
      slots.map((slot) => ({ slot, blockWeeks: baseWeeks })),
      shipISO
    );
    if (picked) {
      // 마지막 회차는 그렇게 알린다 — 손님이 '언제 끝나는지'를 문자로 알 수 있게.
      let round: number | null = null;
      const slot = picked.slot;
      if (slot.rounds_confirmed_count != null && slot.rounds_confirmed_at) {
        // ★ 회차를 확정한 구독은 배송판과 같은 식으로 센다(확정 회차 + 그 뒤 출고 기록).
        //   예전엔 여기서도 달력으로 세어 배송판과 어긋났다 — 2026-12-02 에 8회를 다 받은
        //   손님에게 "8회 중 1번째"(+ '첫 박스' 안내)가, 12회를 다 받은 손님에게 "12회 중 7번째"가
        //   나갔다. 순번을 알 수 없는 회차(확정일보다 앞선 발송일)에는 표기를 붙이지 않는다.
        const { data: renewals } = await sb
          .from("orders")
          .select("id, block_weeks, status")
          .eq("renews_slot_id", slot.id);
        const confirmedRenewals = ((renewals ?? []) as {
          id: string;
          block_weeks: number | null;
          status: string;
        }[]).filter((r) => (CONFIRMED_STATUSES as readonly string[]).includes(r.status));
        // 총 회차 = 원주문 + 입금확인된 연장주문(배송판 blocksBySlot 과 같은 합).
        const chainTotal =
          baseWeeks + confirmedRenewals.reduce((sum, r) => sum + (r.block_weeks ?? 0), 0);
        const chainIds = [slot.order_id, ...confirmedRenewals.map((r) => r.id)].filter(
          (id): id is string => typeof id === "string"
        );
        const confirmedAt = slot.rounds_confirmed_at.slice(0, 10);
        const { data: logs } = await sb
          .from("shipment_log")
          .select("ship_date")
          .in("order_id", chainIds)
          .gt("ship_date", confirmedAt)
          .lt("ship_date", shipISO);
        round = confirmedRoundAt({
          confirmedCount: slot.rounds_confirmed_count,
          confirmedAt,
          shipISO,
          shippedDates: ((logs ?? []) as { ship_date: string }[]).map((l) => l.ship_date),
          total: chainTotal,
        });
        roundSuffix = roundSuffixOf(round, chainTotal);
        // ★ '첫 박스' 안내는 이 구독의 지난 출고 기록이 하나도 없을 때만 붙인다.
        //   회차 숫자만 믿으면 안 된다 — 첫 배송일 아침에 0회로 확정하고 그날 출고를 누르면,
        //   그 출고(발송일 = 확정일)는 '확정일 뒤' 기록으로 세어지지 않아 다음 주에도 1번째로
        //   계산된다. 두 번째 상자에 "첫 박스가 곧 도착해요"가 또 나가게 된다.
        if (round === 1) {
          const { data: earlier } = await sb
            .from("shipment_log")
            .select("ship_date")
            .in("order_id", chainIds)
            .lt("ship_date", shipISO)
            .limit(1);
          if ((earlier ?? []).length > 0) {
            // 이미 나간 상자가 있다 — 순번을 확신할 수 없으니 회차 표기도 붙이지 않는다.
            round = null;
            roundSuffix = "";
          }
        }
      } else {
        // 확정 전 구독 — 지금까지처럼 달력으로 센다.
        const sch = dispatchScheduleForSlot(picked.slot, picked.blockWeeks, shipISO);
        round = sch.total > 0 ? sch.round : null;
        roundSuffix = roundSuffixOf(round, sch.total);
        if (sch.round === 1) round = 1;
      }
      if (round === 1) {
        firstNote = firstDeliveryRitualNote();
        isFirstDelivery = true;
      }
    }
  }

  const text =
    `[${SHOP}] ${name}님, 상품이 발송되었습니다.${roundSuffix}\n` +
    `주문번호 ${o.order_no}\n` +
    `${courier}${tracking ? ` ${tracking}` : ""}` +
    (url ? `\n배송조회 ${url}` : "") +
    firstNote;
  const alimtalk: AlimtalkSpec = {
    // 첫 배송이면 전용 템플릿(브랜드필름 버튼). 미등록(env 없음)이면 sendInfo 가 LMS 로 폴백.
    templateKey: isFirstDelivery ? "FIRST_SHIPPED" : "SHIPPED",
    variables: {
      "#{고객명}": name,
      "#{주문번호}": o.order_no as string,
      "#{택배사}": courier,
      "#{송장번호}": tracking, // 빈 값이면 변수 누락 → LMS 폴백
    },
  };
  const r = await sendAndLog(kind, { orderId }, o.ship_phone as string, {
    text,
    subject: `[${SHOP}] 발송 안내`,
    alimtalk,
  });
  return NextResponse.json(r);
}

// 선물 주문 알림. 받는 분에게는 선물 안내(결제정보 없음), 보내는 분(주문자)에게는
//   입금 안내를 각각 보낸다. 수신번호·문구는 모두 DB 권위값으로 구성한다.
async function handleGift(sb: SupabaseClient, kind: GiftKind, orderId?: string) {
  if (!orderId) return NextResponse.json({ ok: false, reason: "no_order" }, { status: 400 });
  const { data: o } = await sb
    .from("orders")
    .select(
      "order_no, total_amount, ship_name, ship_phone, gifter_name, gift_message, ship_date, user_id"
    )
    .eq("id", orderId)
    .single();
  if (!o) return NextResponse.json({ ok: false, reason: "order_not_found" }, { status: 404 });

  const { data: items } = await sb
    .from("order_items")
    .select("product_name, volume, qty, delivery_day")
    .eq("order_id", orderId);

  const recipientName = (o.ship_name as string) || "받는 분";
  const gifterName = (o.gifter_name as string) || "보내는 분";

  // 제품 요약. 정기는 요일까지, 단품은 제품·수량만.
  const summary = (items ?? [])
    .map((it) => {
      const qtyPart = (it.qty as number) > 1 ? ` ${it.qty}개` : "";
      if (kind === "gift_subscription" && it.delivery_day) {
        const day = DAY_LABEL[it.delivery_day as string] ?? "";
        return `${it.product_name} ${it.volume}${qtyPart} (매주 ${day}요일)`;
      }
      return `${it.product_name} ${it.volume}${qtyPart}`;
    })
    .join("\n");

  // 선물 메시지는 '임의의 번호로 나가는 자유 문구'다 — 화면은 80자로 막지만 서버는
  //   막지 않아, RPC 를 직접 부르면 긴 문구를 그대로 실어 보낼 수 있었다(문자 중계 악용).
  //   화면과 같은 한도를 서버에서도 강제한다.
  const giftMessage = ((o.gift_message as string | null) ?? "").slice(0, GIFT_MESSAGE_MAX);
  const messageLine = giftMessage ? `\n메시지: ${giftMessage}` : "";

  // 받는 분에게 선물 안내 (결제 정보 없음).
  let recipientText = "";
  if (kind === "gift_subscription") {
    recipientText =
      `[${SHOP}] ${recipientName}님, ${gifterName}님이 보내는 선물입니다.\n` +
      `${gifterName}님이 아래 제품을 매주 정기구독으로 받으시도록 신청하셨습니다.\n` +
      `${summary}${messageLine}`;
  } else {
    const [, mo, da] = (o.ship_date as string | null)?.split("-") ?? [];
    const datePart = mo && da ? `${Number(mo)}월 ${Number(da)}일 발송 예정입니다.` : "곧 발송될 예정입니다.";
    recipientText =
      `[${SHOP}] ${recipientName}님, ${gifterName}님이 보내는 선물입니다.\n` +
      `${gifterName}님이 아래 제품을 보내셨습니다. ${datePart}\n` +
      `${summary}${messageLine}`;
  }
  const recipientResult = await sendAndLog(kind, { orderId }, o.ship_phone as string, {
    text: recipientText,
    subject: `[${SHOP}] 선물이 도착할 예정입니다`,
    alimtalk: {
      templateKey: "GIFT_RECIPIENT",
      variables: {
        "#{받는분}": recipientName,
        "#{보내는분}": gifterName,
        "#{제품요약}": summary,
      },
    },
  });

  // 보내는 분(주문자)에게 입금 안내.
  const { data: buyer } = await sb
    .from("profiles")
    .select("phone")
    .eq("id", o.user_id as string)
    .single();
  const buyerPhone = (buyer?.phone as string | null) ?? "";
  if (buyerPhone) {
    const account = `${DEPOSIT.bank} ${DEPOSIT.account} (예금주 ${DEPOSIT.holder})`;
    const buyerText =
      `[${SHOP}] 선물 주문이 접수되었습니다.\n` +
      `주문번호 ${o.order_no}\n` +
      `입금하실 금액 ${formatKRW(o.total_amount as number)}\n` +
      `${account}\n` +
      `입금이 확인되면 ${recipientName}님께 발송해 드립니다.`;
    // 보내는 분(주문자) 입금 안내는 주문접수와 동일한 PAYMENT_GUIDE 재사용.
    await sendAndLog(kind, { orderId }, buyerPhone, {
      text: buyerText,
      subject: `[${SHOP}] 선물 주문 접수`,
      alimtalk: {
        templateKey: "PAYMENT_GUIDE",
        variables: {
          "#{고객명}": gifterName,
          "#{주문번호}": o.order_no as string,
          "#{금액}": formatKRW(o.total_amount as number),
          "#{입금계좌}": account,
        },
      },
    });
  }

  return NextResponse.json(recipientResult);
}

// 구독 연장 알림. renewal_guide = 회원이 연장 신청 직후 입금 안내(본인),
//   renewal_confirmed = 관리자가 연장 입금 확인 후(관리자). 문구는 DB 권위값으로 구성.
async function handleRenewal(sb: SupabaseClient, kind: RenewalKind, orderId?: string) {
  if (!orderId) return NextResponse.json({ ok: false, reason: "no_order" }, { status: 400 });
  const { data: o } = await sb
    .from("orders")
    .select("order_no, total_amount, ship_name, ship_phone, block_weeks, user_id")
    .eq("id", orderId)
    .single();
  if (!o) return NextResponse.json({ ok: false, reason: "order_not_found" }, { status: 404 });

  // ★ 연장 알림은 '돈 내는 사람'인 회원에게 간다 — ship_phone 이 아니다.
  //   선물 구독은 ship_phone 이 받는 분 번호라, 신청한 적도 없는 분께 입금 요청이 갔다
  //   (2026-10 운영 DB 확인: 선물 연장 5건 전부 받는 분에게 발송됨).
  const { data: buyer } = o.user_id
    ? await sb.from("profiles").select("name, phone").eq("id", o.user_id as string).single()
    : { data: null };
  const target = renewalNoticeTarget(buyer, {
    name: o.ship_name as string | null,
    phone: o.ship_phone as string | null,
  });
  if (!target) return NextResponse.json({ ok: false, reason: "no_phone" });
  if (target.fallback) {
    // 회원 번호를 몰라 배송지 번호로 보냈다. 선물이면 받는 분께 간 것이므로 흔적을 남긴다.
    console.warn(`[notify] ${kind}: 회원 번호가 없어 배송지 번호로 발송 order=${orderId}`);
  }
  const name = target.name;
  // 이번 연장으로 이어지는 회차수. 주당 1회 발송이라 block_weeks 가 곧 "회분"이다.
  //   값이 없으면(레거시) 횟수를 단정하지 않고 "다음 회차분" 으로 안내한다.
  const rounds = (o.block_weeks as number | null) ?? 0;
  const roundsLabel = rounds > 0 ? `${rounds}회분` : "다음 회차분";

  if (kind === "renewal_guide") {
    const account = `${DEPOSIT.bank} ${DEPOSIT.account} (예금주 ${DEPOSIT.holder})`;
    const text =
      `[${SHOP}] ${name}님, 구독 연장 신청이 접수되었습니다.\n` +
      `주문번호 ${o.order_no}\n` +
      `입금하실 금액 ${formatKRW(o.total_amount as number)}\n` +
      `${account}\n` +
      `입금이 확인되면 같은 요일로 ${roundsLabel}이 더 이어집니다.`;
    const r = await sendAndLog(kind, { orderId }, target.phone, {
      text,
      subject: `[${SHOP}] 구독 연장 접수`,
      alimtalk: {
        templateKey: "RENEW_GUIDE",
        variables: {
          "#{고객명}": name,
          "#{주문번호}": o.order_no as string,
          "#{금액}": formatKRW(o.total_amount as number),
          "#{입금계좌}": account,
          // 회차수가 없으면(레거시) 빈 값 → variablesComplete=false → 자동 LMS 폴백.
          "#{회차}": rounds > 0 ? String(rounds) : "",
        },
      },
    });
    return NextResponse.json(r);
  }

  // renewal_confirmed — 연장 입금 확인.
  const text =
    `[${SHOP}] ${name}님, 구독 연장 입금이 확인되었습니다.\n` +
    `주문번호 ${o.order_no}\n` +
    `같은 요일로 ${roundsLabel}이 더 이어집니다. 변함없이 신선하게 보내드리겠습니다.`;
  const r = await sendAndLog(kind, { orderId }, target.phone, {
    text,
    subject: `[${SHOP}] 구독 연장 확인`,
    alimtalk: {
      templateKey: "RENEW_CONFIRMED",
      variables: {
        "#{고객명}": name,
        "#{주문번호}": o.order_no as string,
        // 회차수가 없으면(레거시) 빈 값 → variablesComplete=false → 자동 LMS 폴백.
        "#{회차}": rounds > 0 ? String(rounds) : "",
      },
    },
  });
  return NextResponse.json(r);
}

async function handleCancel(sb: SupabaseClient, slotId?: number) {
  if (!slotId) return NextResponse.json({ ok: false, reason: "no_slot" }, { status: 400 });
  const { data: slot } = await sb
    .from("subscription_slots")
    .select("status, refund_amount, order_id, user_id")
    .eq("id", slotId)
    .single();
  if (!slot) return NextResponse.json({ ok: false, reason: "slot_not_found" }, { status: 404 });

  // 실제로 해지된 구독만 보낸다. 상태를 안 보면 살아 있는 구독에도 '해지가 접수되었습니다'가
  //   나가고(손님 혼란), 같은 슬롯으로 몇 번이고 다시 부를 수 있다(문자 비용 남용).
  if (slot.status !== "해지") {
    return NextResponse.json({ ok: false, reason: "not_cancelled" }, { status: 409 });
  }
  // 슬롯당 한 번. 해지 상태는 계속 '해지'라 상태 검사만으로는 반복 호출을 못 막는다.
  if (await alreadySentForSlot("subscription_cancelled", slotId)) {
    return NextResponse.json({ ok: true, reason: "duplicate_skipped" });
  }

  // 수신번호·이름은 연결된 주문에서 가져오고, 없으면 프로필에서 보완.
  let phone = "";
  let name = "고객";
  if (slot.order_id) {
    const { data: o } = await sb
      .from("orders")
      .select("ship_name, ship_phone")
      .eq("id", slot.order_id)
      .single();
    if (o) {
      phone = (o.ship_phone as string) ?? "";
      name = (o.ship_name as string) || name;
    }
  }
  if (!phone) {
    const { data: prof } = await sb
      .from("profiles")
      .select("name, phone")
      .eq("id", slot.user_id)
      .single();
    if (prof) {
      phone = (prof.phone as string) ?? "";
      name = (prof.name as string) || name;
    }
  }

  const refund = (slot.refund_amount as number | null) ?? 0;
  const text =
    `[${SHOP}] ${name}님, 구독 해지가 접수되었습니다.\n` +
    `환불 예정 금액 ${formatKRW(refund)}\n` +
    `입력하신 환불 계좌로 송금해 드리겠습니다.`;
  const r = await sendAndLog(
    "subscription_cancelled",
    {
      userId: slot.user_id as string | null,
      orderId: slot.order_id as string | null,
      slotId,
    },
    phone,
    {
    text,
    subject: `[${SHOP}] 해지 접수`,
    alimtalk: {
      templateKey: "SUBSCRIPTION_CANCELLED",
      variables: {
        "#{고객명}": name,
        "#{환불금액}": formatKRW(refund),
      },
    },
  });
  return NextResponse.json(r);
}
