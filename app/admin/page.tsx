"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useAuth } from "@/lib/auth";
import { getSupabase } from "@/lib/supabase";
import { formatKRW } from "@/lib/products";
import { computeSchedule } from "@/lib/subscription-schedule";
import { buildRosterForDate, type DeliveryEntry as RosterEntry } from "@/lib/delivery-roster";
import { buildBroadcastAudience } from "@/lib/broadcast-audience";
import {
  cancelledButActiveSlots,
  roundsUsedUpSlots,
  splitRoundsUsedUp,
  shipmentGapSlots,
  stalePendingRenewals,
  effectiveShippedBySlot,
} from "@/lib/slot-integrity";
import { buildRosterMaps } from "@/lib/roster-maps";
import { dispatchScheduleForSlot } from "@/lib/dispatch-schedule";
import { countShippedRoundsBySlot } from "@/lib/dispatch-queue";
import { startChangeLock } from "@/lib/slot-start-lock";
import { shippedRoundsBeforeBySlot, shippedRoundsBySlot, type RoundBaseline } from "@/lib/round-baseline";
import type { RawBlock } from "@/lib/subscription-timeline";
import { computeCashReceiptAmounts } from "@/lib/cash-receipt-tax";
import {
  DELIVERY_DAYS,
  DELIVERY_DAY_LABEL,
  type DeliveryDay,
} from "@/lib/cart";
import {
  firstSubscriptionDelivery,
  firstDeliveryOnOrAfter,
  roundShipPlan,
  toISODate,
} from "@/lib/ship-date";
import { kstDaysElapsed } from "@/lib/payment-recovery";
import { notify } from "@/lib/notify";
import { cancelPayActionDeposit } from "@/lib/orders";
import { isNoticeFresh } from "@/lib/notice-freshness";
import { changeDeliveryDay, adminSetSubscriptionPaused } from "@/lib/subscriptions";
import { planDeliveryDayChange } from "@/lib/delivery-day-change";
import { usePolling } from "@/lib/usePolling";
import { PayActionReRegister, postPayActionRegister } from "@/components/PayActionReRegister";
import { AdminAssistant } from "@/components/AdminAssistant";
import { ReferralAdminPanel } from "@/components/ReferralAdminPanel";
import { RoundConfirmPanel } from "@/components/RoundConfirmPanel";
import { FunnelDashboard } from "@/components/FunnelDashboard";
import { payActionReasonLabel } from "@/lib/payaction-reason";
import { AdminStats } from "@/components/AdminStats";
import { BroadcastPanel } from "@/components/BroadcastPanel";
import { ProductionPanel } from "@/components/ProductionPanel";
import { ProductionPlanPeriod } from "@/components/ProductionPlanPeriod";
import { WeeklyPlanTable } from "@/components/WeeklyPlanTable";
import { Customer360Drawer } from "@/components/Customer360Drawer";
import { AdminGlobalSearch } from "@/components/AdminGlobalSearch";
import { AdminTodayBoard, type TodoCard } from "@/components/AdminTodayBoard";
import { buildCustomer360, type C360OrderEvent, type C360Sms } from "@/lib/customer-360";
import { buildMemberSmsPayload } from "@/lib/member-sms";
import { giftSenderLabel, giftSenderCsv } from "@/lib/gift";
import { ProfileEditor, type ProfileEditValues } from "@/components/ProfileEditor";
import { profileShipPatch } from "@/lib/profile";
import { ProductAdminPanel } from "@/components/ProductAdminPanel";
import { ProfitabilityPanel } from "@/components/ProfitabilityPanel";
import { InventoryPanel } from "@/components/InventoryPanel";
import { DispatchPanel } from "@/components/DispatchPanel";
import { PickupPanel } from "@/components/PickupPanel";
import { DeliveryStatsPanel } from "@/components/DeliveryStatsPanel";
import { loadShippedKeys, loadDeliveredKeys, loadAutoRecordedKeys } from "@/lib/inventory-data";
import { loadReschedules } from "@/lib/shipment-reschedule-data";
import { formatShortDate, type ShipmentReschedule } from "@/lib/shipment-reschedule";
import { ReturnsPanel } from "@/components/ReturnsPanel";
import { CardPaymentsPanel } from "@/components/CardPaymentsPanel";
import { loadReturns, type OrderReturn } from "@/lib/returns";
import { splitDemandByKind, buildWeeklyMatrix } from "@/lib/production-demand";
import { duplicateIds, normalizePhone } from "@/lib/duplicates";
import { SettlementPanel } from "@/components/SettlementPanel";
import { B2bSettlementPanel } from "@/components/B2bSettlementPanel";
import { B2bReceivablesPanel } from "@/components/B2bReceivablesPanel";
import { PrintButton } from "@/components/PrintButton";

// 역할 탭 — 단일 관리자 계정 안에서 업무별 작업화면을 나눈다.
const TABS = ["종합 관리", "주문·입금", "회원·구독", "생산·재고", "상품·재고", "배송", "방문수령", "환불·교환", "정산·세금"] as const;
type AdminTab = (typeof TABS)[number];

// 자동이체 확인 이후 = 확정 구독 (생산·배송 집계 대상).
const CONFIRMED = ["입금확인", "배송준비", "배송중", "배송완료"] as const;
const STATUSES = [
  "입금대기",
  "입금확인",
  "배송준비",
  "배송중",
  "배송완료",
  "취소",
] as const;

const JS_DAY_TO_KEY: Record<number, DeliveryDay | null> = {
  0: null,
  1: "mon",
  2: "tue",
  3: "wed",
  4: "thu",
  5: "fri",
  6: null,
};

// ISO 날짜(YYYY-MM-DD) → 배송 요일키(주말은 null). 배송 명단·생산 수요 계산 공용.
function weekdayOf(iso: string): DeliveryDay | null {
  const [y, mo, da] = iso.split("-").map(Number);
  return y ? JS_DAY_TO_KEY[new Date(y, mo - 1, da).getDay()] : null;
}

// PostgREST 기본 행 상한(보통 1000)을 넘겨 전부 가져온다(.range 페이지네이션).
//   행 수가 상한 미만이면 요청 1회로 끝나, 데이터가 적을 땐 기존과 동일하게 동작한다.
async function fetchAll<T>(
  query: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>
): Promise<T[]> {
  const PAGE = 1000;
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query(from, from + PAGE - 1);
    const rows = (data as T[] | null) ?? [];
    if (error || rows.length === 0) break;
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

type OrderRow = {
  id: string;
  user_id: string;
  order_no: string;
  status: string;
  order_type: string; // '구독' | '단품'
  delivery_method: string; // '택배' | '방문수령'
  block_weeks: number | null; // 구독 1회 결제분 회차(연장 전 원 회차)
  shipping_fee: number | null; // 주문 총 배송비(회당 = shipping_fee / block_weeks)
  ship_date: string | null; // 단품 발송 예정일 (YYYY-MM-DD)
  total_amount: number;
  depositor_name: string | null;
  ship_name: string;
  ship_phone: string;
  ship_postcode: string | null;
  ship_address: string;
  ship_address_detail: string | null;
  memo: string | null;
  is_gift: boolean | null; // 선물 주문이면 ship_* 는 받는 분, gifter_name 은 보낸 분
  gifter_name: string | null; // 보낸 분(주문자) 표시명
  courier: string | null;
  tracking_no: string | null;
  shipped_at: string | null;
  renews_slot_id: number | null; // 연장 주문이면 잇는 슬롯 id, 아니면 null
  cash_receipt_type: string | null; // 소득공제 | 지출증빙 | 발행안함
  cash_receipt_id: string | null; // 소득공제: 휴대폰, 지출증빙: 사업자번호
  cash_receipt_issued: boolean | null; // 발행 완료 여부(자동·수기 공통)
  cash_receipt_source?: string | null; // 'payaction'=자동발행, 'manual'=수기
  cash_receipt_bill_id?: number | null; // PayAction 현금영수증 ID
  cash_receipt_error?: string | null; // 자동발행 실패 사유
  cash_receipt_cancelled_at?: string | null; // 주문취소로 현금영수증이 취소된 시각
  paid_at: string | null; // 입금/결제 확인 시각 (수동·자동 공통)
  pay_method: string | null; // 무통장 | 카드 등
  created_at: string;
};

type ItemRow = {
  id: string;
  order_id: string;
  product_id: string;
  product_name: string;
  volume: string;
  delivery_day: DeliveryDay;
  qty: number;
  unit_price: number;
};

type SlotRow = {
  id: number;
  order_id: string | null;
  user_id: string;
  delivery_day: DeliveryDay;
  status: string;
  started_at: string | null;
  first_ship_date: string | null; // 첫배송 공휴일 보정일(없으면 1회차 = started_at)
  paused: boolean;
  paused_at: string | null;
  paused_days: number;
  extended_weeks: number | null; // 연장 누적 회차(총 회차 = 원주문 block_weeks + extended_weeks)
  // 관리자가 확정한 '확정일까지 나간 회차 수'. 둘 다 있을 때만 발송 기준으로 쓴다.
  rounds_confirmed_count: number | null;
  rounds_confirmed_at: string | null;
  cancel_reason: string | null;
  refund_account: string | null;
  refund_amount: number | null;
  cancelled_at: string | null;
  created_at: string;
};

type ProfileRow = {
  id: string;
  name: string;
  phone: string;
  marketing_consent: boolean;
  postcode: string | null;
  address: string | null;
  address_detail: string | null;
  created_at: string | null;
};

// 고객 등급(세그먼트) — 구독여부 + 최근 주문 경과일로 분류.
type MemberSegment = "구독중" | "활성" | "주의" | "휴면" | "신규";
const SEGMENTS: readonly MemberSegment[] = ["구독중", "활성", "주의", "휴면", "신규"];
const SEGMENT_TONE: Record<MemberSegment, string> = {
  구독중: "bg-gold/15 text-gold-deep",
  활성: "bg-emerald-100 text-emerald-700",
  주의: "bg-amber-100 text-amber-700",
  휴면: "bg-ink/10 text-mute",
  신규: "bg-sky-100 text-sky-700",
};

function todayISO(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 주문 후 경과일(KST 달력일). 미입금 D+3 '확인 필요' 배지 판정에 쓴다.
function unpaidDays(createdAt: string): number {
  return kstDaysElapsed(createdAt, new Date());
}

// 구성품(제품·용량·수량)을 정렬해 만든 표준 문자열. 같은 구성이면 같은 값이 나와 포장 묶음을 만든다.
function downloadCsv(filename: string, rows: string[][]) {
  const csv = rows
    .map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(","))
    .join("\r\n");
  const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function AdminPage() {
  const router = useRouter();
  const { ready, user, profile, profileLoaded } = useAuth();

  const demandRef = useRef<HTMLDivElement>(null);
  const ordersRef = useRef<HTMLDivElement>(null);

  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [items, setItems] = useState<ItemRow[]>([]);
  const [slots, setSlots] = useState<SlotRow[]>([]);
  const [profiles, setProfiles] = useState<ProfileRow[]>([]);
  // 순매출 차감용 환불·교환 원장. ReturnsPanel 도 자체 로딩하나, 통계의 순매출
  //   계산엔 페이지 레벨에서 한 번 더 필요하다(설계: 중복 fetch 1회 허용).
  const [returns, setReturns] = useState<OrderReturn[]>([]);
  // 이미 출고된 (주문|발송일) 키 — 배송 행 [출고 확정] 비활성용(이중차감 방지).
  // 출고된 회차 → 실제 출고 시각. 배송판이 '지난 배송' 문자 차단 판정에 쓴다.
  const [shippedKeys, setShippedKeys] = useState<Map<string, string | null>>(new Map());
  const [deliveredKeys, setDeliveredKeys] = useState<Set<string>>(new Set());
  // 시스템이 메운 출고 기록(출고 버튼이 눌리지 않은 회차) — 배송판이 표시·취소 버튼을 붙인다.
  const [autoRecordedKeys, setAutoRecordedKeys] = useState<Set<string>>(new Set());
  // 배송일 변경(회차 1회 이동) 기록 — 배송 시트·기간별 명단·생산 수요가 같은 입력을 본다.
  const [reschedules, setReschedules] = useState<ShipmentReschedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchSummary, setBatchSummary] = useState<string | null>(null);
  const [date, setDate] = useState(todayISO());
  const [dateTo, setDateTo] = useState(todayISO());
  const [tab, setTab] = useState<AdminTab>("종합 관리");
  const [memberQuery, setMemberQuery] = useState("");
  const [orderQuery, setOrderQuery] = useState("");
  const [orderStatusFilter, setOrderStatusFilter] = useState<string>("전체");
  const [expandedOrder, setExpandedOrder] = useState<string | null>(null);
  // 배송지(주문 스냅샷) 정정 폼이 열린 주문 id. 펼침과 독립적으로 토글한다.
  const [editingShipOrder, setEditingShipOrder] = useState<string | null>(null);
  // 구독 시작일 연기 폼이 열린 주문 id + 입력된 기준일.
  const [startDeferOrder, setStartDeferOrder] = useState<string | null>(null);
  // 배송요일 변경 패널을 연 주문(구독 슬롯 1개 기준).
  const [dayEditOrder, setDayEditOrder] = useState<string | null>(null);
  const [startDeferDate, setStartDeferDate] = useState<string>("");
  const [selectedMember, setSelectedMember] = useState<string | null>(null);
  // 기간별 배송 명단은 길어서 기본 접힘 — 포장/명단 확인이 필요할 때만 펼친다.
  const [showRoster, setShowRoster] = useState(false);
  // 마운트 시점 기준 '지금' — 회원 최근주문 경과일(recencyDays) 계산용.
  //   렌더 중 Date.now() 직접 호출(비순수)을 피하려 1회만 고정한다.
  const [now] = useState(() => Date.now());
  // 종합 탭의 이상감지 링크 → '주문·입금' 탭으로 전환한 뒤 해당 주문으로 스크롤하기 위한 대기 플래그.
  //   (#order-manage 앵커는 주문·입금 탭에서만 렌더되므로, 탭 전환·마운트 후에 스크롤해야 한다.)
  const [pendingOrderScroll, setPendingOrderScroll] = useState(false);
  // 클레임 복기 타임라인: 선택 고객의 상태전이·문자발송 이력(온디맨드 조회, best-effort).
  const [traceEvents, setTraceEvents] = useState<C360OrderEvent[]>([]);
  const [traceSms, setTraceSms] = useState<C360Sms[]>([]);
  // CS 메모(관리자 내부 기록). 선택 고객 열 때 온디맨드 조회, best-effort.
  const [memberMemo, setMemberMemo] = useState<string>("");

  const isAdmin = Boolean(profile?.is_admin);

  useEffect(() => {
    if (ready && !user) router.replace("/login?next=/admin");
  }, [ready, user, router]);

  // 탭이 '주문·입금'으로 바뀌고 대기 플래그가 서 있으면, 마운트된 #order-manage 로 스크롤한다.
  useEffect(() => {
    if (tab === "주문·입금" && pendingOrderScroll) {
      document.getElementById("order-manage")?.scrollIntoView({ behavior: "smooth" });
      setPendingOrderScroll(false);
    }
  }, [tab, pendingOrderScroll]);

  // 360 드로어가 열린 고객의 복기 타임라인 원자료(상태전이·문자) 온디맨드 조회.
  //   테이블 미적용(prod)·오류 시 빈 배열로 폴백 — 드로어는 그대로 동작한다.
  useEffect(() => {
    if (!selectedMember) {
      setTraceEvents([]);
      setTraceSms([]);
      setMemberMemo("");
      return;
    }
    const ids = orders.filter((o) => o.user_id === selectedMember).map((o) => o.id);
    let cancelled = false;
    (async () => {
      const sb = getSupabase();

      const note = await sb
        .from("member_admin_notes")
        .select("memo")
        .eq("user_id", selectedMember)
        .maybeSingle();
      if (!cancelled) setMemberMemo((note.data?.memo as string | undefined) ?? "");

      const ev = ids.length
        ? await sb
            .from("order_events")
            .select("order_id, event, from_status, to_status, reason, created_at")
            .in("order_id", ids)
        : { data: [] as C360OrderEvent[] };
      if (!cancelled) setTraceEvents((ev.data ?? []) as C360OrderEvent[]);

      const smsQuery = sb.from("sms_log").select("user_id, order_id, kind, ok, sent_at");
      const sms = ids.length
        ? await smsQuery.or(`user_id.eq.${selectedMember},order_id.in.(${ids.join(",")})`)
        : await smsQuery.eq("user_id", selectedMember);
      if (!cancelled) setTraceSms((sms.data ?? []) as C360Sms[]);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedMember, orders]);

  // 이상감지 등에서 특정 주문을 '주문·입금' 탭에서 검색·표시한다.
  function focusOrderInManageTab(orderNo: string) {
    setOrderQuery(orderNo);
    setTab("주문·입금");
    setPendingOrderScroll(true);
  }

  // 전역 검색 입력 데이터(회원·주문). 검색 컴포넌트가 쓰는 최소 형태로 투영한다.
  const searchMembers = useMemo(
    () => profiles.map((p) => ({ id: p.id, name: p.name, phone: p.phone, address: p.address })),
    [profiles]
  );

  // silent=true 면 전체 로딩 표시를 띄우지 않는다 — 30초 자동 새로고침이
  //   매번 화면을 '불러오는 중…'으로 깜빡이지 않게 하기 위함.
  const load = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    const sb = getSupabase();
    const [o, i, s, p, shipped, delivered, r, moved, autoRecorded] = await Promise.all([
      // ★ .range() 페이지네이션은 '전순서(total order)'가 있어야 안전하다. 정렬 기준이
      //   없거나 동순위가 있으면 페이지 경계에서 행이 누락·중복되어, 1000행을 넘는 순간
      //   배송 명단에서 몇 건씩 빠진다. 모든 쿼리에 고유키(id) 정렬을 붙여 안정화한다.
      fetchAll<OrderRow>((from, to) =>
        sb
          .from("orders")
          .select("*")
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAll<ItemRow>((from, to) =>
        sb.from("order_items").select("*").order("id", { ascending: true }).range(from, to)
      ),
      fetchAll<SlotRow>((from, to) =>
        sb.from("subscription_slots").select("*").order("id", { ascending: true }).range(from, to)
      ),
      fetchAll<ProfileRow>((from, to) =>
        sb
          .from("profiles")
          .select("id, name, phone, marketing_consent, postcode, address, address_detail, created_at")
          .order("id", { ascending: true })
          .range(from, to)
      ),
      loadShippedKeys().catch(() => new Map<string, string | null>()),
      loadDeliveredKeys().catch(() => new Set<string>()),
      loadReturns().catch(() => [] as OrderReturn[]),
      // 표가 아직 없거나 실패해도 명단은 떠야 한다 — 빈 배열 폴백.
      loadReschedules().catch(() => [] as ShipmentReschedule[]),
      // 표시용 — 실패해도 배송판은 떠야 한다(그때는 '자동 기록' 표시만 빠진다).
      loadAutoRecordedKeys().catch(() => new Set<string>()),
    ]);
    setAutoRecordedKeys(autoRecorded);
    setOrders(o);
    setItems(i);
    setSlots(s);
    setProfiles(p);
    setShippedKeys(shipped);
    setDeliveredKeys(delivered);
    setReturns(r);
    setReschedules(moved);
    setLastRefreshed(new Date());
    setLoading(false);
  }, []);

  useEffect(() => {
    if (isAdmin) load();
  }, [isAdmin, load]);

  // 30초마다 조용히 자동 새로고침 — PayAction 무통장입금 자동확인(입금대기→입금확인)이
  //   관리자 화면에 자동으로 반영돼, 새로고침 없이 배송준비로 진행할 수 있다.
  const refreshSilently = useCallback(() => load({ silent: true }), [load]);
  usePolling(refreshSilently, 30_000, isAdmin);

  // ── 배송 명단 입력 맵 (SSOT) ────────────────────────────────
  //   confirmedOrderIds/pausedOrderIds/orderById/itemsByOrder/slotByOrder/slotsByOrder/
  //   slotById/blocksBySlot/slotIdByOrder/slotIdByOrderDay 를 한곳(lib/roster-maps)에서 만든다.
  //   화면마다 같은 맵을 따로 조립하면 한쪽만 고쳐져 배송 명단이 갈린다(과·오배송) —
  //   '발송 전날 예고'(netlify) · 관리자 어시스턴트도 같은 함수를 쓴다.
  const rosterMaps = useMemo(() => buildRosterMaps(orders, items, slots), [orders, items, slots]);
  const {
    orderById,
    itemsByOrder,
    slotByOrder,
    slotsByOrder,
    slotById,
    confirmedOrderIds,
    pausedOrderIds,
    blocksBySlot,
    slotIdByOrder,
    slotIdByOrderDay,
  } = rosterMaps;

  // 주문 행 → 그 주문이 속한 구독 슬롯. 원주문은 slotByOrder(order_id 매핑)로 찾지만,
  //   연장주문은 id 가 달라 그 맵에 없다(renews_slot_id 로만 슬롯을 가리킨다). 이 구분을
  //   빠뜨리면 연장 주문 행에서만 '시작일 변경·요일 변경·일시정지' 패널이 사라져
  //   "어떤 주문은 뜨고 어떤 주문은 안 뜬다"가 된다. 관리자는 보통 최신(연장) 행을 보므로
  //   두 경로 모두 같은 슬롯에 닿아야 한다.
  const slotForOrder = useCallback(
    (o: OrderRow): SlotRow | undefined => {
      if (o.order_type !== "구독") return undefined;
      if (o.renews_slot_id != null) return slotById.get(o.renews_slot_id);
      return slotByOrder.get(o.id);
    },
    [slotById, slotByOrder]
  );

  // ── 확정된 구독의 '실제로 나간 회차' ─────────────────────────────────────
  //   관리자가 회차를 확정한 구독만 담는다. 확정 전 구독은 맵에 없고, 그러면 배송 명단·
  //   배송 시트가 지금까지와 똑같이 달력으로 판정한다(동작 변화 없음).
  //
  //   왜 이게 필요한가: 달력으로 세면 연장 입금이 늦어 배송이 비었던 주까지 '나갔다'고
  //   쳐서, 손님이 결제한 회차가 종료일에 밀려 증발한다. 박재우 님은 24회를 결제하고
  //   10회를 받은 상태에서 명단에서 빠질 참이었다.
  const baselineBySlot = useMemo(() => {
    const m = new Map<number, RoundBaseline>();
    for (const s of slots) {
      if (s.rounds_confirmed_count == null || !s.rounds_confirmed_at) continue;
      m.set(s.id, {
        confirmedCount: s.rounds_confirmed_count,
        confirmedAt: s.rounds_confirmed_at,
      });
    }
    return m;
  }, [slots]);

  // 슬롯별 출고 기록 날짜 수(원주문+연장 체인) — '시작일 변경' 잠금 판정용.
  const shippedCountBySlot = useMemo(
    () => countShippedRoundsBySlot(shippedKeys, slotIdByOrder),
    [shippedKeys, slotIdByOrder]
  );

  const confirmedShippedBefore = useMemo(
    () => shippedRoundsBeforeBySlot(shippedKeys.keys(), slotIdByOrder, baselineBySlot),
    [shippedKeys, slotIdByOrder, baselineBySlot]
  );

  // ── 데이터 점검 — 배포 중 접속 등으로 생길 수 있는 데이터 이상을 한눈에 잡는다.
  //   (1) 입금확인 이후 상태인데 결제확인 시각(paid_at)이 없는 주문 → 실입금 없이 확인됐을 가능성.
  //   (2) 담긴 품목이 0건인 주문(취소 제외) → 주문상품이 안 보이는 이상.
  const anomalies = useMemo(() => {
    const paymentNoEvidence = orders.filter(
      (o) => CONFIRMED.includes(o.status as (typeof CONFIRMED)[number]) && !o.paid_at
    );
    const emptyItems = orders.filter(
      (o) => o.status !== "취소" && (itemsByOrder.get(o.id)?.length ?? 0) === 0
    );
    // (3)~(5) 구독 슬롯 무결성 — 판정 규칙은 lib/slot-integrity 한 곳에만 둔다.
    //   결제 회차는 어디서나 '확정 블록 체인'의 합이다(손님 화면·서버 환불과 같은 기준).
    //   ★ 나간 회차는 배송판·서버와 같은 숫자로 센다 — 회차를 확정한 구독은 '확정 회차 + 그 뒤
    //     출고 기록', 확정 전 구독만 출고 기록 개수. 이 화면만 기록 개수로 세던 탓에 끝난 구독이
    //     '끝난 구독'에 안 잡히고 '누락'으로 떠, 지난 날짜의 출고를 누르게 만들었다(2026-12-02).
    const shippedBySlot = effectiveShippedBySlot(
      countShippedRoundsBySlot(shippedKeys, slotIdByOrder),
      shippedRoundsBySlot(shippedKeys.keys(), slotIdByOrder, baselineBySlot)
    );
    const cancelledButActive = cancelledButActiveSlots(slots, orderById);
    // 결제 회차를 다 쓴 활성 구독을 둘로 가른다: 약속한 만큼 보내고 끝난 구독(finishedSubs)은
    //   이상이 아니라 '연장 안내 대상'이고, 결제보다 더 나간 구독(roundsUsedUp)만 경고다.
    const { finished: finishedSubs, overShipped: roundsUsedUp } = splitRoundsUsedUp(
      roundsUsedUpSlots(slots, orderById, shippedBySlot, blocksBySlot)
    );
    // (6) 출고 기록이 달력보다 적은 '회차 확정 전' 구독 → 회차 확정이 필요한 구독이다.
    //     회차를 확정한 구독은 빼낸다 — 확정값이 진실이고, 기록 개수가 적은 건 경고가 아니다.
    const shipmentGaps = shipmentGapSlots(
      slots,
      orderById,
      shippedBySlot,
      todayISO(),
      blocksBySlot,
      undefined,
      new Set(baselineBySlot.keys())
    );
    // (5) 일시정지 이력이 있는 구독 → 회차 표기(발송 문자의 'N회 중 M번째')가 한 회차 밀린다.
    //     정지일수를 이미 나간 회차까지 미는 계산 결함. 발송 횟수 자체는 (4)의 방어선이 지킨다.
    const pausedHistory = slots.filter((s) => s.status === "활성" && (s.paused_days ?? 0) > 0);
    // 연장을 신청해 놓고 며칠째 입금이 없는 주문 → 한 통 넣으면 대개 살아나는 건들이다.
    const staleRenewals = stalePendingRenewals(orders, todayISO());
    return {
      paymentNoEvidence,
      emptyItems,
      cancelledButActive,
      roundsUsedUp,
      finishedSubs,
      shipmentGaps,
      pausedHistory,
      staleRenewals,
    };
  }, [orders, itemsByOrder, slots, orderById, shippedKeys, slotIdByOrder, blocksBySlot, baselineBySlot]);
  const nameByUser = useMemo(
    () => new Map(profiles.map((p) => [p.id, p.name])),
    [profiles]
  );
  const phoneByUser = useMemo(
    () => new Map(profiles.map((p) => [p.id, p.phone])),
    [profiles]
  );

  // ── 분석 ────────────────────────────────────────────────
  const revenue = useMemo(
    () =>
      orders
        .filter((o) => confirmedOrderIds.has(o.id))
        .reduce((s, o) => s + o.total_amount, 0),
    [orders, confirmedOrderIds]
  );
  const statusCounts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const o of orders) m[o.status] = (m[o.status] ?? 0) + 1;
    return m;
  }, [orders]);
  // 입금확인 완료됐으나 아직 배송준비로 넘기지 않은 주문 수 — 관리자가 처리할 대기 작업량.
  const depositPendingCount = useMemo(
    () => orders.filter((o) => o.status === "입금확인").length,
    [orders]
  );
  // PayAction 미등록(입금대기) 주문 — 자동매칭 감시에 올라가지 않아 입금확인이 안 되는 주문들.
  //   관리자가 '일괄 재등록'으로 한 번에 PayAction 등록을 재시도한다.
  const pendingOrders = useMemo(
    () => orders.filter((o) => o.status === "입금대기"),
    [orders]
  );

  // 주문 관리 표 전용 필터(이름·입금자·주문번호·연락처 검색 + 상태). 전역 orders 는 그대로 둔다.
  const managedOrders = useMemo(() => {
    const q = orderQuery.trim().toLowerCase();
    return orders.filter((o) => {
      if (orderStatusFilter !== "전체" && o.status !== orderStatusFilter) return false;
      if (!q) return true;
      const hay = [o.order_no, o.depositor_name ?? "", o.ship_name ?? "", o.ship_phone ?? ""]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [orders, orderQuery, orderStatusFilter]);

  // 입금대기 주문을 순차로 PayAction 재등록하고 성공/실패 건수를 요약한다.
  //   순차 호출로 PayAction 서버 부하·레이트리밋을 피하고, 끝나면 한 번만 새로고침한다.
  const batchReRegister = useCallback(async () => {
    if (batchRunning || pendingOrders.length === 0) return;
    setBatchRunning(true);
    setBatchSummary(null);
    let ok = 0;
    const fails: string[] = [];
    for (const o of pendingOrders) {
      const r = await postPayActionRegister(o.order_no);
      if (r.ok) ok += 1;
      else fails.push(payActionReasonLabel(r.reason));
    }
    await load();
    setBatchRunning(false);
    const failNote =
      fails.length > 0 ? ` · 실패 ${fails.length}건 (${Array.from(new Set(fails)).join(", ")})` : "";
    setBatchSummary(`재등록 완료 — 성공 ${ok}건${failNote}`);
  }, [batchRunning, pendingOrders, load]);

  //   ★ '활성' 슬롯이라고 다 배송이 나가는 건 아니다. 결제한 회차를 다 받고도 해지 처리가
  //     안 된 슬롯이 활성으로 남아 좌석을 차지한다 → 모집 인원과 실제 배송 명단 인원이 갈린다.
  //     그래서 진행중(회차 남음)·소진(정리 필요)을 나눠 센다. 판정은 배송 명단과 같은
  //     dispatchScheduleForSlot(회차소진·해지·정지) SSOT.
  const dayStats = useMemo(() => {
    const todayISO = toISODate(new Date(now));
    const remainsToday = (s: SlotRow): boolean => {
      const weeks = (s.order_id ? orderById.get(s.order_id)?.block_weeks : null) ?? 0;
      // 확정된 구독은 '결제분을 다 보냈는가'로, 미확정은 지금까지처럼 달력으로 센다.
      //   오늘 '전까지' 나간 수 — 오늘 출고분은 오늘의 회차 자신이다.
      const shipped = confirmedShippedBefore(s.id, todayISO);
      return !dispatchScheduleForSlot(s, weeks, todayISO, shipped).excluded;
    };
    return DELIVERY_DAYS.map((d) => {
      const ofDay = slots.filter((s) => s.delivery_day === d);
      const taken = ofDay.filter((s) => s.status === "신청" || s.status === "활성").length;
      const active = ofDay.filter((s) => s.status === "활성").length;
      const waitlist = ofDay.filter((s) => s.status === "대기").length;
      const paused = ofDay.filter((s) => s.paused).length;
      // 진행중 = 정지도 아니고 회차도 남았으며 주문이 확정(입금확인 이후)인 구독
      //   → 실제 배송 명단·배송 시트에 뜨는 인원과 같은 수.
      const live = ofDay.filter(
        (s) =>
          (s.status === "신청" || s.status === "활성") &&
          !s.paused &&
          remainsToday(s) &&
          !!s.order_id &&
          confirmedOrderIds.has(s.order_id)
      ).length;
      // 소진 = 활성인데 결제 회차를 다 보낸 좌석. 해지·연장 처리 전까지 자리만 차지한다.
      const exhausted = ofDay.filter(
        (s) => s.status === "활성" && !s.paused && !remainsToday(s)
      ).length;
      return { day: d, taken, active, waitlist, paused, live, exhausted };
    });
  }, [slots, orderById, confirmedOrderIds, now, confirmedShippedBefore]);

  // ── 요일별·제품별 주간 필요 수량 (확정 구독 기준) ──────────
  const productKeys = useMemo(() => {
    const set = new Map<string, string>();
    for (const it of items) set.set(`${it.product_name} ${it.volume}`, `${it.product_name} ${it.volume}`);
    return Array.from(set.keys()).sort();
  }, [items]);

  // 이번 주(월~금) 각 요일의 실제 날짜 — 활성 블록 판정 기준(roster 와 동일 SSOT).
  //   렌더 순수성을 위해 새 new Date() 대신 고정된 now(Date.now() 스냅샷)에서 파생한다.
  const thisWeekDates = useMemo<Record<DeliveryDay, string>>(() => {
    const base = new Date(now);
    base.setHours(0, 0, 0, 0);
    const dow = (base.getDay() + 6) % 7; // 월=0
    base.setDate(base.getDate() - dow);
    const out = {} as Record<DeliveryDay, string>;
    DELIVERY_DAYS.forEach((d, i) => {
      const dt = new Date(base);
      dt.setDate(base.getDate() + i);
      out[d] = toISODate(dt);
    });
    return out;
  }, [now]);

  // 요일별·제품별 주간 필요수량 — 슬롯의 활성 블록 1개만 그 요일에 계상(연장 이중계상 방지).
  //   단품은 슬롯이 없어 blocksBySlot 에 들어오지 않으므로 자연히 제외된다(단품 제외 가드 유지).
  const matrix = useMemo(() => {
    const slotInputs = slots
      .map((s) => ({ slot: s, blocks: blocksBySlot.get(s.id) }))
      .filter((x): x is { slot: SlotRow; blocks: RawBlock[] } => x.blocks != null && x.blocks.length > 0)
      .map(({ slot: s, blocks }) => ({
        startedAt: s.started_at,
        firstShipDate: s.first_ship_date,
        status: s.status,
        paused: s.paused,
        pausedAt: s.paused_at,
        pausedDays: s.paused_days,
        blocks,
      }));
    return buildWeeklyMatrix(slotInputs, productKeys, thisWeekDates);
  }, [slots, blocksBySlot, productKeys, thisWeekDates]);

  // ── 선택 기간 배송 명단 (당일 ~ 기간) ─────────────────────
  // 한 배송 건(정기 1회분 또는 단품 주문). 산출 로직은 lib/delivery-roster 의 SSOT 를 쓴다.
  type DeliveryEntry = RosterEntry<OrderRow, ItemRow>;

  // 임의 날짜(d)의 배송 명단. 정기는 그 요일분, 단품은 ship_date 일치분.
  //   해지·회차소진·정지 구독 제외는 buildRosterForDate 가 배송 탭과 동일하게 처리한다.
  const rosterForDate = useCallback(
    (d: string): DeliveryEntry[] =>
      buildRosterForDate({
        dateISO: d,
        items,
        orderById,
        slotByOrder,
        confirmedOrderIds,
        pausedOrderIds,
        blocksBySlot,
        slotIdByOrder,
        slotById,
        slotIdByOrderDay,
        shippedBefore: confirmedShippedBefore,
        reschedules,
      }),
    [items, confirmedOrderIds, pausedOrderIds, orderById, slotByOrder, blocksBySlot, slotIdByOrder, slotById, slotIdByOrderDay, confirmedShippedBefore, reschedules]
  );

  // ── 단체문자 수신자 집합 ───────────────────────────────
  //   요일 필터는 '그 요일에 실제로 받는 사람' 이어야 한다. 슬롯 상태(활성)로 세면
  //   회차를 다 쓴 옛 구독자까지 잡힌다 — 배송 명단에서 파생한다(lib/broadcast-audience.ts).
  const broadcastAudience = useMemo(
    () => buildBroadcastAudience({ todayISO: todayISO(), rosterForDate, slots }),
    [rosterForDate, slots]
  );

  // 임의 날짜의 생산 수요를 정기/단품으로 분리. roster(해지·회차소진·정지 제외)에서
  //   집계하므로 실제 배송 명단과 정합한다 — 생산 계획표가 과배송을 막는다.
  const rosterDemandForDate = useCallback(
    (d: string) => splitDemandByKind(rosterForDate(d)),
    [rosterForDate]
  );

  // 생산 패널용 통합 수요(정기 + 단품). 위 분리 수요를 합쳐 파생 — 동일 SSOT 라
  //   정기/단품 표 합계와 항상 일치한다.
  const onlineDemandForDate = useCallback(
    (d: string): Record<string, number> => {
      const { 정기, 단품 } = rosterDemandForDate(d);
      const merged: Record<string, number> = { ...정기 };
      for (const [k, v] of Object.entries(단품)) merged[k] = (merged[k] ?? 0) + v;
      return merged;
    },
    [rosterDemandForDate]
  );

  // 선택 기간(date ~ dateTo) 날짜 목록. 최대 62일 가드. dateTo<date 면 당일로.
  const rangeDates = useMemo<string[]>(() => {
    const to = dateTo && dateTo >= date ? dateTo : date;
    const out: string[] = [];
    const cur = new Date(`${date}T00:00:00`);
    const end = new Date(`${to}T00:00:00`);
    while (cur <= end && out.length < 62) {
      out.push(toISODate(cur));
      cur.setDate(cur.getDate() + 1);
    }
    return out;
  }, [date, dateTo]);

  // 날짜별 배송 명단 + 포장 묶음(같은 구분·구성품) + 제품 합계.
  const deliveryByDate = useMemo(() => {
    return rangeDates.map((d) => {
      const entries = rosterForDate(d);
      const groups: { kind: "정기" | "단품"; sig: string; rows: DeliveryEntry[] }[] = [];
      for (const row of entries) {
        const last = groups[groups.length - 1];
        if (last && last.kind === row.kind && last.sig === row.sig) last.rows.push(row);
        else groups.push({ kind: row.kind, sig: row.sig, rows: [row] });
      }
      const totals: Record<string, number> = {};
      for (const e of entries) {
        for (const it of e.items) {
          const k = `${it.product_name} ${it.volume}`;
          totals[k] = (totals[k] ?? 0) + it.qty;
        }
      }
      return { date: d, weekday: weekdayOf(d), entries, groups, totals };
    });
  }, [rangeDates, rosterForDate]);

  // 기간 전체 합계(건수/제품).
  const rangeTotals = useMemo(() => {
    const product: Record<string, number> = {};
    let count = 0;
    for (const day of deliveryByDate) {
      count += day.entries.length;
      for (const [k, v] of Object.entries(day.totals)) product[k] = (product[k] ?? 0) + v;
    }
    return { count, product };
  }, [deliveryByDate]);

  // ── 대기자 ───────────────────────────────────────────────
  const waitlist = useMemo(
    () =>
      slots
        .filter((s) => s.status === "대기")
        .sort((a, b) => a.created_at.localeCompare(b.created_at)),
    [slots]
  );

  // ── 해지·환불 처리 대기 ───────────────────────────────────
  const cancellations = useMemo(
    () =>
      slots
        .filter((s) => s.status === "해지" && s.cancelled_at)
        .sort((a, b) => (b.cancelled_at ?? "").localeCompare(a.cancelled_at ?? "")),
    [slots]
  );
  const refundTotal = useMemo(
    () => cancellations.reduce((sum, s) => sum + (s.refund_amount ?? 0), 0),
    [cancellations]
  );

  // ── '오늘 할 일' 대시보드 ─────────────────────────────────
  // 오늘 날짜(now 스냅샷 기반)와 그날 발송해야 할 건수(배송 탭과 동일 SSOT 로스터).
  const todayDateISO = useMemo(() => toISODate(new Date(now)), [now]);
  const todayDispatchCount = useMemo(
    () => rosterForDate(todayDateISO).length,
    [rosterForDate, todayDateISO]
  );
  const anomalyCount =
    anomalies.paymentNoEvidence.length +
    anomalies.emptyItems.length +
    anomalies.cancelledButActive.length +
    anomalies.roundsUsedUp.length;
  // 처리 대기 작업 카드. 수치는 전부 기존 파생값, 클릭은 해당 작업 화면으로 점프한다.
  const todoCards = useMemo<TodoCard[]>(
    () => [
      {
        key: "deposit-wait",
        label: "입금 대기",
        count: pendingOrders.length,
        hint: "PayAction 미등록",
        urgent: true,
        onClick: () => setTab("주문·입금"),
      },
      {
        key: "ship-prep",
        label: "배송준비 대기",
        count: depositPendingCount,
        hint: "입금확인 → 발송",
        onClick: () => setTab("주문·입금"),
      },
      {
        key: "today-dispatch",
        label: "오늘 발송",
        count: todayDispatchCount,
        hint: todayDateISO,
        onClick: () => setTab("배송"),
      },
      {
        key: "refund-wait",
        label: "해지·환불",
        count: cancellations.length,
        hint: refundTotal > 0 ? formatKRW(refundTotal) : undefined,
        onClick: () => setTab("환불·교환"),
      },
      {
        key: "anomaly",
        label: "이상감지",
        count: anomalyCount,
        urgent: true,
        onClick: () => {
          setTab("종합 관리");
          document
            .getElementById("admin-data-check")
            ?.scrollIntoView({ behavior: "smooth", block: "start" });
        },
      },
    ],
    [
      pendingOrders.length,
      depositPendingCount,
      todayDispatchCount,
      todayDateISO,
      cancellations.length,
      refundTotal,
      anomalyCount,
    ]
  );

  // ── 회원 전체 + 소비자 분석(CRM) ─────────────────────────
  // 회원별로 누적구매(LTV)·확정주문수·객단가(AOV)·최근주문·활성구독을 집계하고,
  //   최근성(recency)과 구독여부로 고객 등급(세그먼트)을 부여한다.
  type MemberRow = ProfileRow & {
    orderCount: number;
    activeSubs: number;
    ltv: number; // 확정(입금확인 이후) 주문 금액 합계
    confirmedCount: number;
    aov: number; // 객단가 = ltv / confirmedCount
    lastOrderAt: string | null;
    recencyDays: number | null;
    segment: MemberSegment;
  };
  const memberRows = useMemo<MemberRow[]>(() => {
    const orderCountByUser = new Map<string, number>();
    const ltvByUser = new Map<string, number>();
    const confirmedByUser = new Map<string, number>();
    const lastOrderByUser = new Map<string, string>();
    for (const o of orders) {
      orderCountByUser.set(o.user_id, (orderCountByUser.get(o.user_id) ?? 0) + 1);
      const prev = lastOrderByUser.get(o.user_id);
      if (!prev || o.created_at > prev) lastOrderByUser.set(o.user_id, o.created_at);
      if (confirmedOrderIds.has(o.id)) {
        ltvByUser.set(o.user_id, (ltvByUser.get(o.user_id) ?? 0) + o.total_amount);
        confirmedByUser.set(o.user_id, (confirmedByUser.get(o.user_id) ?? 0) + 1);
      }
    }
    const activeByUser = new Map<string, number>();
    for (const s of slots) {
      if (s.status === "활성") activeByUser.set(s.user_id, (activeByUser.get(s.user_id) ?? 0) + 1);
    }
    return [...profiles]
      .map((p) => {
        const activeSubs = activeByUser.get(p.id) ?? 0;
        const confirmedCount = confirmedByUser.get(p.id) ?? 0;
        const ltv = ltvByUser.get(p.id) ?? 0;
        const lastOrderAt = lastOrderByUser.get(p.id) ?? null;
        const recencyDays = lastOrderAt
          ? Math.floor((now - new Date(lastOrderAt).getTime()) / 86_400_000)
          : null;
        const segment: MemberSegment =
          activeSubs > 0
            ? "구독중"
            : confirmedCount === 0
              ? "신규"
              : recencyDays !== null && recencyDays <= 45
                ? "활성"
                : recencyDays !== null && recencyDays <= 90
                  ? "주의"
                  : "휴면";
        return {
          ...p,
          orderCount: orderCountByUser.get(p.id) ?? 0,
          activeSubs,
          ltv,
          confirmedCount,
          aov: confirmedCount ? Math.round(ltv / confirmedCount) : 0,
          lastOrderAt,
          recencyDays,
          segment,
        };
      })
      .sort((a, b) => b.ltv - a.ltv || (b.created_at ?? "").localeCompare(a.created_at ?? ""));
  }, [profiles, orders, slots, confirmedOrderIds, now]);

  // 세그먼트별 인원 — 분석 요약 칩.
  const segmentCounts = useMemo(() => {
    const m: Record<MemberSegment, number> = {
      구독중: 0,
      활성: 0,
      주의: 0,
      휴면: 0,
      신규: 0,
    };
    for (const r of memberRows) m[r.segment] += 1;
    return m;
  }, [memberRows]);

  // 선택한 회원의 분석 요약(모달 헤더용).
  const selectedMemberRow = useMemo(
    () => memberRows.find((m) => m.id === selectedMember) ?? null,
    [memberRows, selectedMember]
  );

  const customer360 = useMemo(() => {
    if (!selectedMember) return null;
    return buildCustomer360({
      userId: selectedMember,
      name: nameByUser.get(selectedMember) ?? "회원",
      orders,
      items,
      slots,
      returns,
      orderEvents: traceEvents,
      smsLog: traceSms,
      profile: selectedMemberRow
        ? {
            name: selectedMemberRow.name ?? "",
            phone: selectedMemberRow.phone ?? "",
            postcode: selectedMemberRow.postcode ?? null,
            address: selectedMemberRow.address ?? null,
            address_detail: selectedMemberRow.address_detail ?? null,
          }
        : null,
      summary: selectedMemberRow
        ? {
            ltv: selectedMemberRow.ltv,
            confirmedCount: selectedMemberRow.confirmedCount,
            aov: selectedMemberRow.aov,
            segment: selectedMemberRow.segment,
            recencyDays: selectedMemberRow.recencyDays,
          }
        : null,
      todayISO: todayISO(),
    });
  }, [selectedMember, selectedMemberRow, orders, items, slots, returns, nameByUser, traceEvents, traceSms]);

  const filteredMembers = useMemo(() => {
    const q = memberQuery.trim().toLowerCase();
    if (!q) return memberRows;
    return memberRows.filter(
      (m) =>
        (m.name ?? "").toLowerCase().includes(q) ||
        (m.phone ?? "").toLowerCase().includes(q) ||
        (m.address ?? "").toLowerCase().includes(q)
    );
  }, [memberRows, memberQuery]);

  // 실수 방지: 같은 전화번호로 가입한 회원(중복 가입 의심)을 표시. 가족 공유일 수도 있어
  //   경고(물음표)로만 노출하고 자동 병합은 하지 않는다. 전체 회원 기준으로 판정.
  const dupPhoneIds = useMemo(
    () => duplicateIds(profiles, (p) => p.id, (p) => normalizePhone(p.phone)),
    [profiles]
  );

  // 실수 방지: 같은 회원의 '신규' 정기구독 주문이 아직 발송 전 상태로 2건 이상이면
  //   중복 주문 의심으로 표시(연장 주문 제외 — 정상적으로 같은 회원에 여러 건이 생긴다).
  //   이중 입금확인·이중 발송을 막기 위한 사전 경고.
  const dupOrderIds = useMemo(() => {
    const PRE_SHIP = ["입금대기", "입금확인", "배송준비"];
    const candidates = orders.filter(
      (o) =>
        o.order_type === "구독" &&
        o.renews_slot_id === null &&
        PRE_SHIP.includes(o.status)
    );
    return duplicateIds(candidates, (o) => o.id, (o) => o.user_id);
  }, [orders]);

  function exportMembersCsv() {
    const rows: string[][] = [
      [
        "이름", "연락처", "우편번호", "주소", "상세주소", "가입일", "마케팅수신",
        "주문수", "활성구독", "누적구매(LTV)", "확정주문", "객단가", "최근주문", "최근경과(일)", "등급",
      ],
    ];
    for (const m of memberRows) {
      rows.push([
        m.name ?? "",
        m.phone ?? "",
        m.postcode ?? "",
        m.address ?? "",
        m.address_detail ?? "",
        m.created_at ? new Date(m.created_at).toLocaleDateString("ko-KR") : "",
        m.marketing_consent ? "동의" : "미동의",
        String(m.orderCount),
        String(m.activeSubs),
        String(m.ltv),
        String(m.confirmedCount),
        String(m.aov),
        m.lastOrderAt ? new Date(m.lastOrderAt).toLocaleDateString("ko-KR") : "",
        m.recencyDays === null ? "" : String(m.recencyDays),
        m.segment,
      ]);
    }
    downloadCsv("회원_소비자분석.csv", rows);
  }

  // ── 액션 ─────────────────────────────────────────────────
  // 취소된 주문에 딸린 구독 슬롯을 해지해 요일 자리를 되돌린다(멱등).
  //   취소 주문의 배송은 어차피 나가지 않는데 슬롯이 '활성'으로 남으면, 손님 마이페이지에는
  //   구독과 '다음 발송일'이 계속 떠 오지 않을 배송을 약속하게 된다.
  async function releaseCancelledOrderSlots(order: OrderRow) {
    if (
      !window.confirm(
        `${order.order_no}: 취소된 주문에 남아 있는 구독 좌석을 해지할까요?\n` +
          `요일 정원이 즉시 반환되고, 손님 화면에도 '해지'로 표시됩니다. (환불은 별도 처리)`
      )
    ) {
      return;
    }
    const { error } = await getSupabase().rpc("admin_cancel_order", {
      p_order_id: order.id,
      p_reason: "주문 취소(좌석 정리)",
    });
    if (error) {
      alert(`좌석 정리 실패: ${error.message}`);
      return;
    }
    await load();
  }

  async function updateStatus(order: OrderRow, status: string) {
    // 카드·간편결제 주문을 상태만 '취소'로 바꾸면 카드 결제는 그대로 남는다(환불 누락).
    //   '환불·교환' 탭의 카드·간편결제 취소로 처리해야 PG 취소와 주문 취소가 함께 된다.
    if (status === "취소" && order.pay_method && !order.pay_method.startsWith("무통장")) {
      alert(
        `${order.order_no}는 ${order.pay_method} 결제 주문입니다.\n` +
          `'환불·교환' 탭의 [카드·간편결제 취소]에서 취소해 주세요. 그래야 카드 결제도 함께 취소됩니다.`
      );
      return;
    }
    // 실수 방지: '취소'는 되돌리기 어렵고 연결된 구독·환불이 자동 처리되지 않으므로 확인받는다.
    if (
      status === "취소" &&
      !window.confirm(
        `${order.order_no} 주문을 '취소'로 변경할까요?\n되돌릴 수 없습니다. 정기구독 해지·환불은 별도로 처리해야 합니다.`
      )
    ) {
      return;
    }
    // 실수 방지: 송장 없이 '배송중'으로 바꾸면 고객이 추적할 수 없고, 발송 안내 문자도
    //   나가지 않는다. 게다가 이렇게 먼저 배송중으로 바꾸면 이후 '배송' 탭에서 송장을
    //   입력해도 발송 문자가 발송되지 않는다(문자는 입금확인·배송준비 → 배송중 전이에만 발송).
    //   → '배송' 탭에서 송장을 입력해 자동 전환하도록 권유한다.
    if (
      status === "배송중" &&
      !order.tracking_no &&
      !window.confirm(
        `${order.order_no}: 송장번호가 없습니다.\n` +
          `'배송' 탭에서 송장을 입력하면 자동으로 배송중으로 바뀌고 발송 안내 문자가 나갑니다.\n` +
          `여기서 송장 없이 배송중으로 바꾸면 발송 문자가 나가지 않습니다. 계속할까요?`
      )
    ) {
      return;
    }
    // 실수 방지: '배송완료'로 바꾸면 고객에게 배송 완료 안내 문자가 즉시 발송된다.
    //   실제 수령 전에 잘못 누르면 오안내가 되므로 확인받는다.
    if (
      status === "배송완료" &&
      !window.confirm(
        `${order.order_no}: '배송완료'로 변경하면 고객에게 배송 완료 안내 문자가 발송됩니다. 계속할까요?`
      )
    ) {
      return;
    }
    const sb = getSupabase();
    // 취소 → 전용 RPC로 주문 상태와 '그 주문이 만든 구독 슬롯 해지'를 원자적으로 처리한다.
    //   상태만 바꾸면 슬롯이 '활성'으로 남아, 손님 마이페이지에는 구독과 다음 발송일이
    //   계속 뜨는데 배송 명단에는 없어 우유가 안 간다(요일 정원도 계속 점유).
    //   연장 주문의 취소는 슬롯을 건드리지 않는다 — 원구독 회차는 계속되어야 한다(RPC가 판정).
    if (status === "취소") {
      const { error: cancelErr } = await sb.rpc("admin_cancel_order", {
        p_order_id: order.id,
        p_reason: "관리자 주문 취소",
      });
      if (cancelErr) {
        alert(`주문 취소 실패: ${cancelErr.message}`);
        return;
      }
      void notify({ kind: "order_cancelled", orderId: order.id });
      void cancelPayActionDeposit(order.order_no);
      await load();
      return;
    }
    // 연장 주문 입금확인 → 전용 RPC로 슬롯 회차(+4) 연장과 상태 변경을 원자적으로 처리.
    if (status === "입금확인" && order.renews_slot_id) {
      const { error } = await sb.rpc("confirm_renewal_payment", {
        p_order_id: order.id,
      });
      if (error) {
        alert(error.message);
        return;
      }
      void notify({ kind: "renewal_confirmed", orderId: order.id });
      // 클레임 복기: 상태 전이 이력(누가·언제). 감사로그라 실패해도 흐름 무영향.
      //   ★ then() 필수 — 쿼리 빌더는 then 안에서 fetch 를 시작한다(lib/track.ts 주석 참고).
      //     void 만 붙이면 요청이 아예 나가지 않아 이력이 통째로 비었다(2026-09-24 발견).
      void sb
        .rpc("log_order_event", {
          p_order_id: order.id,
          p_event: "status_change",
          p_from_status: order.status,
          p_to_status: "입금확인",
          p_reason: "연장 입금확인(수기)",
        })
        .then(
          () => {},
          () => {}
        );
      await load();
      return;
    }
    // 수동 입금확인은 무통장입금 경로다. 결제 기록 컬럼(paid_at/pay_method)을 함께 남겨
    //   PortOne 자동확인 건과 동일한 형태로 조회·정산할 수 있게 한다.
    const patch: Record<string, unknown> = { status };
    if (status === "입금확인") {
      patch.paid_at = new Date().toISOString();
      patch.pay_method = "무통장";
    }
    // 쓰기 실패(RLS·제약·일시오류)를 조용히 넘기지 않는다 — 신뢰 경로라 실패 시
    //   문자 발송·후속 처리를 중단하고 관리자에게 즉시 알린다.
    const { error: updErr } = await sb.from("orders").update(patch).eq("id", order.id);
    if (updErr) {
      alert(`주문 상태 변경 실패: ${updErr.message}`);
      return;
    }
    // 클레임 복기: 상태 전이 이력(누가·언제·무엇→무엇). 감사로그라 실패해도 흐름 무영향.
    //   ★ then() 필수 — 위와 같은 이유(빌더가 게으르다).
    void sb
      .rpc("log_order_event", {
        p_order_id: order.id,
        p_event: "status_change",
        p_from_status: order.status,
        p_to_status: status,
        p_reason: status === "입금확인" ? "무통장 입금확인(수기)" : null,
      })
      .then(
        () => {},
        () => {}
      );
    // 입금확인 → 슬롯을 활성화하고, 요일별 첫 배송일을 시작일로 부여.
    if (status === "입금확인") {
      const { data: pending } = await sb
        .from("subscription_slots")
        .select("id, delivery_day")
        .eq("order_id", order.id)
        .eq("status", "신청");
      const slotErrors: string[] = [];
      for (const s of (pending ?? []) as { id: number; delivery_day: DeliveryDay }[]) {
        // 앵커(started_at) = 선택 요일의 가장 가까운 날. 2회차+ cadence 기준이라 보정하지 않는다.
        //   first_ship_date = 1회차 실제 배송일(「한 회차는 그 주를 벗어나지 않는다」 규칙).
        //   앵커와 같으면 null. ★ 서버 자동 입금확인(confirm_payment → sub_delivery_dates)이
        //   저장하는 값과 정확히 같은 규칙이라, 수기·자동 어느 경로로 확인해도 갈리지 않는다.
        //   ★ 1회차는 앞당기지 않는다(roundShipPlan 두 번째 인자) — 앵커가 '입금확인 다음 날
        //   이후'라 앞당기면 이미 지난 날이 된다. 그 회차는 다음 주 같은 요일로 미룬다.
        //   (회차 계산 자체는 이 값을 쓰지 않고 앵커에서 다시 구한다 — 표시·조회용 잔재 컬럼.)
        const start = toISODate(firstSubscriptionDelivery(s.delivery_day));
        const first = roundShipPlan(start, true).ship;
        const { error: slotErr } = await sb
          .from("subscription_slots")
          .update({
            status: "활성",
            started_at: start,
            first_ship_date: first === start ? null : first,
          })
          .eq("id", s.id);
        if (slotErr) slotErrors.push(slotErr.message);
      }
      // 슬롯 활성화가 하나라도 실패하면 구독이 실제로는 예약되지 않은 상태다.
      //   이때 "입금 확인·순차 발송" 안내 문자를 보내면 오안내가 되므로, 알림만 띄우고
      //   SMS 는 보내지 않는다(단품은 활성화 대상 슬롯이 없어 항상 성공 → 정상 발송).
      if (slotErrors.length > 0) {
        alert(
          `구독 슬롯 활성화 실패 ${slotErrors.length}건: ${[...new Set(slotErrors)].join(", ")}\n` +
            `입금확인 안내 문자는 보내지 않았습니다. 슬롯 문제 해결 후 다시 시도하세요.`
        );
      } else {
        void notify({ kind: "payment_confirmed", orderId: order.id });
      }
    }
    // 배송완료 → 고객에게 배송 완료 안내 발송.
    //   단, 발송한 지 오래된 건(지난 기록 정리)은 상태만 바꾸고 문자는 보내지 않는다 —
    //   몇 주 전에 이미 받은 배송에 '배송 완료' 문자가 뒤늦게 나가는 것을 막는다.
    if (status === "배송완료") {
      // 여기선 회차를 특정할 수 없으므로(주문목록은 회차 개념이 없다) 회차 발송일을 넘기지
      //   않는다 — 서버가 '가장 최근 출고 회차'의 실제 출고 시각으로 신선도를 판정한다.
      //   화면 쪽 사전 판정은 단품만 한다: 구독의 orders.shipped_at 은 '최초 발송일'로
      //   고정 보존돼(회차별 값은 shipment_log) 여기서 쓰면 진행 중인 구독까지 막힌다.
      const onceShipISO =
        order.order_type === "단품"
          ? ((order.shipped_at ?? order.ship_date ?? null)?.slice(0, 10) ?? null)
          : null;
      if (isNoticeFresh(onceShipISO, toISODate(new Date()))) {
        void notify({ kind: "delivered", orderId: order.id });
      }
    }
    await load();
  }

  // 회원 기준 정보(연락처·주소) 정정. 잘못 기재된 회원 프로필을 관리자가 직접 고친다.
  //   RLS(profiles_update_admin)가 관리자에게만 타 회원 수정을 허용한다. 저장 후 재조회.
  async function saveMember(userId: string, values: ProfileEditValues) {
    const sb = getSupabase();
    const { error } = await sb
      .from("profiles")
      .update({
        name: values.name,
        phone: values.phone,
        postcode: values.postcode || null,
        address: values.address || null,
        address_detail: values.address_detail || null,
      })
      .eq("id", userId);
    if (error) throw new Error(error.message);

    // 진행 중인 주문의 배송정보도 새 고객정보로 동기화 — 이름·연락처·주소를 모두 맞춰
    //   '고객정보 ≠ 배송정보'로 옛 정보가 남는 사고를 막는다(향후 배송분에 반영).
    //   구독·단품 모두 포함한다. 선물(받는 분 주소가 따로)·취소 주문은 제외한다.
    //   RLS(orders_update_admin)로 관리자만 가능. best-effort: 실패해도 프로필 저장은 유지.
    const shipPatch = profileShipPatch({
      name: values.name,
      phone: values.phone,
      postcode: values.postcode,
      address: values.address,
      addressDetail: values.address_detail,
    });
    if (shipPatch) {
      const { error: shipErr } = await sb
        .from("orders")
        .update(shipPatch)
        .eq("user_id", userId)
        .eq("is_gift", false)
        // 연장분만 따로 정한 받는 곳(ship_to_custom)은 덮지 않는다 — 회원 정보를 고쳤다고
        //   그 기간의 받는 곳이 조용히 바뀌면 안 된다(손님 sync_my_order_shipping 과 같은 규칙).
        .eq("ship_to_custom", false)
        .neq("status", "취소");
      if (shipErr) console.error("배송정보 동기화 실패:", shipErr.message);
    }
    await load();
  }

  // CS 메모 저장 — member_admin_notes 에 upsert(is_admin RLS). 로컬 상태도 갱신해 드로어 유지.
  async function saveMemberMemo(userId: string, memo: string) {
    const sb = getSupabase();
    const { error } = await sb
      .from("member_admin_notes")
      .upsert({ user_id: userId, memo, updated_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
    setMemberMemo(memo);
  }

  // 360 단건 문자발송 — 기존 회원 응대용 정보성(거래·CS) 메시지.
  //   정보통신망법: 광고가 아니므로 isAd:false(야간차단·(광고)·동의필터 없음).
  //   광고성은 단체문자 패널의 (광고) 경로만 사용한다(UI 라벨로 안내).
  //   발송 결과는 broadcast 라우트가 sms_log 에 적재 → 복기 타임라인에 자동 반영.
  async function sendMemberSms(phone: string, message: string) {
    const sb = getSupabase();
    const { data } = await sb.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error("로그인 세션이 만료되었습니다. 다시 로그인해 주세요.");
    const res = await fetch("/api/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(buildMemberSmsPayload(phone, message)),
    });
    const r = (await res.json()) as { ok: boolean; reason?: string };
    if (!r.ok) throw new Error(r.reason ?? "발송에 실패했습니다.");
  }

  // 주문 배송지(스냅샷) 정정. 주문엔 주문 시점의 배송지가 따로 저장되므로(프로필과 별개)
  //   이미 들어온 주문의 잘못된 주소·연락처는 이 주문 행에서 직접 고쳐야 배송 명단에 반영된다.
  //   RLS(orders_update_admin)가 관리자에게만 허용한다. 저장 후 재조회.
  async function saveOrderShipping(order: OrderRow, values: ProfileEditValues) {
    const sb = getSupabase();
    const { error } = await sb
      .from("orders")
      .update({
        ship_name: values.name,
        ship_phone: values.phone,
        ship_postcode: values.postcode || null,
        ship_address: values.address,
        ship_address_detail: values.address_detail || null,
        // 연장 주문의 받는 곳을 이 주문만 고쳤다면 '따로 정한 받는 곳'이다 —
        //   나중에 회원 정보·내 정보를 저장해도 덮지 않는다. 원주문은 지금처럼 동기화 대상.
        ...(order.renews_slot_id != null ? { ship_to_custom: true } : {}),
      })
      .eq("id", order.id);
    if (error) throw new Error(error.message);
    setEditingShipOrder(null);
    await load();
  }

  // 구독 시작일 연기/지정. 이미 입금했지만 사정상 늦게 시작하려는 고객을 위해,
  //   started_at 을 '기준일 이후 첫 슬롯 요일'로 바꾼다. 그 전까진 발송이 없고 그날부터
  //   시작된다(슬롯은 활성 유지 — 자리는 점유). RLS 상 관리자만 슬롯 수정 가능.
  async function deferStart(slot: SlotRow, baseISO: string) {
    if (!baseISO) {
      alert("시작 기준일을 선택해 주세요.");
      return;
    }
    const newStart = firstDeliveryOnOrAfter(slot.delivery_day, baseISO);
    // 새 앵커에 맞춰 1회차 보정일도 다시 쓴다(앞당김 없음 — 회차 계산은 앵커에서 다시 구하지만,
    //   옛 값이 남아 있으면 '이번 출고가 어느 슬롯 회차인가'(slotShipsOn) 판정이 어긋난다).
    const newFirst = roundShipPlan(newStart, true).ship;
    // ★ 표를 직접 고치지 않고 서버 함수로만 바꾼다(admin_set_slot_start). 서버가
    //   '이미 한 번이라도 나간 구독'(확정 회차·방문수령 시작 포함)을 거절하고 order_events 에 남긴다.
    //   2026-11-19 연장 주문 행에서 이 버튼을 눌러 원주문까지 앵커가 밀렸고, 기록이 없어
    //   엣지 로그로 겨우 되짚었다(윤화영 거래처 — 11/23 명단에서 빠짐).
    const { error } = await getSupabase().rpc("admin_set_slot_start", {
      p_slot_id: slot.id,
      p_new_start: newStart,
      p_new_first: newFirst === newStart ? null : newFirst,
    });
    if (error) {
      alert(`구독 시작일 변경 실패: ${error.message}`);
      return;
    }
    setStartDeferOrder(null);
    setStartDeferDate("");
    await load();
  }

  // 구독 배송요일 변경(관리자 대행). 손님이 전화로 요일을 옮겨 달라고 할 때 쓴다.
  //   앵커(started_at)까지 함께 옮겨야 회차가 어긋나지 않는다 — 계산은 planDeliveryDayChange,
  //   요일 일치·회차 보존 재검증과 좌석 이동은 서버(change_delivery_day)가 한다.
  async function changeSlotDay(slot: SlotRow, order: OrderRow, newDay: DeliveryDay) {
    const plan = planDeliveryDayChange(
      {
        deliveryDay: slot.delivery_day,
        startedAt: slot.started_at,
        firstShipDate: slot.first_ship_date,
        paused: slot.paused,
        pausedAt: slot.paused_at,
        pausedDays: slot.paused_days ?? 0,
        totalWeeks: Math.max((order.block_weeks ?? 0) + (slot.extended_weeks ?? 0), 1),
      },
      newDay,
      todayDateISO
    );
    if (!plan.ok) {
      alert(plan.reason);
      return;
    }
    if (
      !confirm(
        `${order.ship_name} 님 구독을 ${DELIVERY_DAY_LABEL[slot.delivery_day]} → ${DELIVERY_DAY_LABEL[newDay]}로 옮길까요?\n` +
          `다음 배송 ${plan.nextDate ?? "—"} · 남은 ${plan.remaining}회 유지 · 종료 예정 ${plan.endDate ?? "—"}`
      )
    )
      return;
    try {
      await changeDeliveryDay(slot.id, newDay, plan.newStartedAt);
      setDayEditOrder(null);
      await load();
    } catch (e) {
      alert(e instanceof Error ? e.message : "요일 변경 실패");
    }
  }

  // 구독 일시정지·재개(관리자 대행). 정지한 일수만큼 종료일이 밀리고 총 회차는 보존된다.
  async function setSlotPaused(slot: SlotRow, order: OrderRow, paused: boolean) {
    const label = paused ? "일시정지" : "배송 재개";
    if (!confirm(`${order.ship_name} 님 구독을 ${label} 처리할까요?`)) return;
    try {
      await adminSetSubscriptionPaused(slot.id, paused);
      await load();
    } catch (e) {
      alert(e instanceof Error ? e.message : `${label} 실패`);
    }
  }

  // 현금영수증 수기 발행 완료/대기 토글. 홈택스에서 발행한 뒤 표시용으로 기록한다.
  async function toggleReceiptIssued(order: OrderRow) {
    const sb = getSupabase();
    const { error } = await sb.rpc("mark_cash_receipt_issued", {
      p_order_id: order.id,
      p_issued: !order.cash_receipt_issued,
    });
    if (error) {
      alert(error.message);
      return;
    }
    await load();
  }

  // 화면의 배송 명단(선택 날짜 기준, 정기+단품)을 그대로 CSV로 내보낸다.
  //   정기 건은 '이번이 총 몇 회 중 몇 회차 발송인지'와 '구독 기간(총 회차)'을 회차 형식으로
  //   적어, 날짜만으로는 알 수 없던 '8회 구독자의 1회차 발송' 같은 정보를 한눈에 보이게 한다.
  function exportDeliveryCsv() {
    // 정기 주문의 (이번 회차 / 총 회차) 계산. d = 발송일(YYYY-MM-DD).
    //   총 회차 = 원주문 회차(block_weeks) + 연장 누적(extended_weeks).
    //   이번 회차 = 그 발송일 기준 누적 발송 수(스케줄로 산출, 정지일 반영).
    const subProgress = (o: OrderRow, d: string): { progress: string; period: string } => {
      const slot = slotByOrder.get(o.id);
      const total = Math.max(0, (o.block_weeks ?? 0) + (slot?.extended_weeks ?? 0));
      const period = total > 0 ? `${total}회(${total}주)` : "";
      if (!slot?.started_at || total === 0) {
        return { progress: total > 0 ? `예정 / ${total}회` : "", period };
      }
      const sched = computeSchedule(
        {
          startedAt: slot.started_at,
          totalWeeks: total,
          paused: slot.paused,
          pausedAt: slot.paused_at,
          pausedDays: slot.paused_days,
        },
        new Date(`${d}T00:00:00`)
      );
      const nth = Math.min(Math.max(sched.delivered, 1), total);
      return { progress: `${nth} / ${total}회차`, period };
    };

    const rows: string[][] = [
      ["발송일", "요일", "구분", "정기회차", "구독기간", "포장묶음", "주문번호", "이름", "보낸이(선물)", "연락처", "우편번호", "주소", "상세주소", "제품(수량)", "상태"],
    ];
    for (const day of deliveryByDate) {
      const label = day.weekday ? DELIVERY_DAY_LABEL[day.weekday] : "주말";
      day.groups.forEach((g, gi) => {
        for (const { order: o, items: its } of g.rows) {
          const sub = g.kind === "정기" ? subProgress(o, day.date) : { progress: "단품(1회)", period: "-" };
          rows.push([
            day.date,
            label,
            g.kind,
            sub.progress,
            sub.period,
            String(gi + 1),
            o.order_no,
            o.ship_name,
            giftSenderCsv(o.is_gift, o.gifter_name),
            o.ship_phone,
            o.ship_postcode ?? "",
            o.ship_address,
            o.ship_address_detail ?? "",
            its.map((it) => `${it.product_name} ${it.volume}×${it.qty}`).join(" / "),
            o.status,
          ]);
        }
      });
    }
    downloadCsv(`배송명단_${date}_${dateTo}.csv`, rows);
  }

  function exportCancellationsCsv() {
    const rows: string[][] = [
      ["해지일", "이름", "연락처", "주문번호", "요일", "환불액", "환불계좌", "사유"],
    ];
    for (const s of cancellations) {
      rows.push([
        s.cancelled_at ?? "",
        nameByUser.get(s.user_id) ?? "",
        phoneByUser.get(s.user_id) ?? "",
        s.order_id ? orderById.get(s.order_id)?.order_no ?? "" : "",
        DELIVERY_DAY_LABEL[s.delivery_day],
        String(s.refund_amount ?? 0),
        s.refund_account ?? "",
        s.cancel_reason ?? "",
      ]);
    }
    downloadCsv("해지환불_명단.csv", rows);
  }

  if (!ready || (user && !profileLoaded)) {
    return <div className="mx-auto max-w-md px-5 pt-28 text-center text-mute">불러오는 중…</div>;
  }
  if (!user) return null;
  if (!isAdmin) {
    return (
      <div className="mx-auto max-w-md px-5 pt-28 text-center">
        <p className="font-serif-kr text-lg text-ink">관리자 전용 페이지입니다.</p>
        <p className="mt-2 text-[14px] text-mute">
          {profile === null
            ? "프로필이 아직 없습니다. 가입을 완료했는지 확인해 주세요."
            : "접근 권한이 없습니다."}
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-5 pb-24 pt-28 sm:px-8" id="report">
      <style>{`@media print {
        .no-print { display: none !important; }
        #report { padding-top: 0 !important; }
        body.printing-section .print-hidden { display: none !important; }
        .print-only { display: none; }
        body.printing-section .print-only { display: block; }
      }`}</style>

      {/* AI 비서 — 모든 탭에서 우하단 플로팅으로 접근(읽기 전용 즉답) */}
      <AdminAssistant />

      <div className="flex items-end justify-between">
        <div>
          <p className="eyebrow text-gold-deep">Admin · 물류 ERP</p>
          <h1 className="mt-2 font-serif-kr text-[clamp(1.6rem,4vw,2.2rem)] font-medium text-ink">
            송영신목장 관리자
          </h1>
          <p className="mt-1.5 flex items-center gap-2 text-[12px] text-mute no-print">
            <span className="inline-flex h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />
            30초마다 자동 새로고침
            {lastRefreshed && (
              <span className="tabular-nums">· 마지막 {lastRefreshed.toLocaleTimeString("ko-KR")}</span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2 no-print">
          {depositPendingCount > 0 && (
            <button
              onClick={() => setTab("주문·입금")}
              className="rounded-full bg-gold/15 px-3 py-2 text-[14px] font-medium text-gold-deep hover:bg-gold/25"
            >
              입금확인 {depositPendingCount}건 · 배송준비 대기
            </button>
          )}
          <Link href="/admin/news" className="rounded-full border border-line px-4 py-2 text-[14px] text-ink-soft hover:border-gold hover:text-gold">
            소식 전하기
          </Link>
          <Link href="/admin/news-radar" className="rounded-full border border-line px-4 py-2 text-[14px] text-ink-soft hover:border-gold hover:text-gold">
            소식 레이더
          </Link>
          <button onClick={() => load()} className="rounded-full border border-line px-4 py-2 text-[14px] text-ink-soft hover:border-gold hover:text-gold">
            새로고침
          </button>
          <button onClick={() => window.print()} className="rounded-full bg-ink px-4 py-2 text-[14px] text-cream hover:bg-gold-deep">
            보고서 출력
          </button>
        </div>
      </div>

      {/* 전역 검색 — 어느 탭에서든 회원·주문을 한 입력칸으로 찾아 360 직행 */}
      <div className="mt-5 no-print">
        <AdminGlobalSearch
          members={searchMembers}
          orders={orders}
          onOpenMember={(userId) => setSelectedMember(userId)}
          onOpenGuestOrder={(orderNo) => focusOrderInManageTab(orderNo)}
        />
      </div>

      {/* 역할 탭 */}
      <div className="mt-6 flex gap-2 border-b border-line no-print">
        {TABS.map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`-mb-px border-b-2 px-4 py-2.5 text-[14px] font-medium transition-colors ${
              tab === t
                ? "border-gold-deep text-ink"
                : "border-transparent text-mute hover:text-ink-soft"
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === "생산·재고" && (
        <>
          <ProductionPlanPeriod onlineDemandForDate={onlineDemandForDate} />
          <div className="my-8 border-t border-line" />
          <ProductionPanel onlineDemandForDate={onlineDemandForDate} />
        </>
      )}

      {tab === "상품·재고" && (
        <>
          <ProductAdminPanel />
          <InventoryPanel />
          <div className="my-8 border-t border-line" />
          <ProfitabilityPanel onlineDemandForDate={onlineDemandForDate} />
        </>
      )}

      {tab === "배송" && (
        <DispatchPanel
          orders={orders}
          itemsByOrder={itemsByOrder}
          slots={slots}
          shippedKeys={shippedKeys}
          deliveredKeys={deliveredKeys}
          autoRecordedKeys={autoRecordedKeys}
          blocksBySlot={blocksBySlot}
          slotIdByOrder={slotIdByOrder}
          slotById={slotById}
          slotsByOrder={slotsByOrder}
          slotIdByOrderDay={slotIdByOrderDay}
          confirmedOrderIds={confirmedOrderIds}
          pausedOrderIds={pausedOrderIds}
          shippedBefore={confirmedShippedBefore}
          reschedules={reschedules}
          onReload={load}
        />
      )}

      {tab === "방문수령" && (
        <PickupPanel orders={orders} itemsByOrder={itemsByOrder} slots={slots} />
      )}

      {tab === "환불·교환" && <ReturnsPanel orders={orders} />}
      {tab === "환불·교환" && <CardPaymentsPanel />}

      {tab === "정산·세금" && (
        <>
          <SettlementPanel orders={orders} />
          <div className="my-8 border-t border-line" />
          <B2bSettlementPanel />
          <div className="my-8 border-t border-line" />
          <B2bReceivablesPanel />
        </>
      )}

      {tab === "종합 관리" && (
        <>
      {loading && <p className="mt-8 text-[14px] text-mute">데이터 불러오는 중…</p>}

      {/* 오늘 할 일 — 처리 대기 작업을 한눈에, 클릭 시 해당 화면으로 점프 */}
      <AdminTodayBoard cards={todoCards} />

      {/* 개요 */}
      <section className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="회원 수" value={`${profiles.length}명`} />
        <Stat label="총 주문" value={`${orders.length}건`} />
        <Stat label="확정 구독 매출" value={formatKRW(revenue)} />
        <Stat label="대기자" value={`${waitlist.length}명`} />
      </section>

      {/* 끝난 구독 — 경고가 아니다. 결제한 회차를 약속대로 다 받은 구독이며, 연장을 권할 대상이다.
          접어 두고 숫자만 보인다(매일 같은 줄이 빨갛게 떠 있으면 진짜 경고가 묻힌다).
          더 보내지 않게 막는 일은 배송 시트의 '발송금지'가 그대로 한다. */}
      {anomalies.finishedSubs.length > 0 && (
        <details className="mt-6 rounded-2xl border border-line bg-cream/60 px-5 py-4 no-print">
          <summary className="t-footnote cursor-pointer font-medium text-ink">
            회차를 모두 받은 구독 {anomalies.finishedSubs.length}건
            <span className="t-caption ml-1.5 font-normal text-mute">
              — 정상 종료 · 연장 안내 대상 (펼쳐 보기)
            </span>
          </summary>
          <p className="t-caption mt-3 leading-relaxed text-mute">
            결제한 회차만큼 발송을 마친 구독입니다. 배송 명단에는 오르지 않습니다. 이어 받으실
            분께는 연장 안내를, 완전히 끝난 구독은 해지 처리하시면 이 목록에서 빠집니다.
          </p>
          <ul className="mt-3 space-y-1">
            {anomalies.finishedSubs.map(({ slot: s, paid }) => {
              const o = s.order_id ? orderById.get(s.order_id) : undefined;
              return (
                <li key={s.id} className="t-caption flex flex-wrap items-center gap-x-3 text-ink-soft">
                  {o && (
                    <button
                      onClick={() => focusOrderInManageTab(o.order_no)}
                      className="tabular-nums text-ink-soft underline decoration-line underline-offset-2 hover:text-ink"
                    >
                      {o.order_no}
                    </button>
                  )}
                  <span className="text-ink">{nameByUser.get(s.user_id) ?? o?.ship_name ?? "—"}</span>
                  <span className="text-mute">
                    {DELIVERY_DAY_LABEL[s.delivery_day]} · {paid}회 완료
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
      )}

      {/* 데이터 점검 — 결제상태/품목 이상 자동 탐지 */}
      {(anomalies.paymentNoEvidence.length > 0 ||
        anomalies.emptyItems.length > 0 ||
        anomalies.cancelledButActive.length > 0 ||
        anomalies.roundsUsedUp.length > 0 ||
        anomalies.staleRenewals.length > 0 ||
        anomalies.pausedHistory.length > 0) && (
        <section id="admin-data-check" className="mt-6 scroll-mt-6 rounded-2xl border border-amber-300 bg-amber-50/60 p-5 no-print">
          <h2 className="font-serif-kr text-lg text-amber-800">⚠ 데이터 점검 필요</h2>
          <p className="mt-1 text-[13px] text-amber-700">
            배포·접속 시점 등으로 생길 수 있는 이상 주문입니다. 아래 건을 주문 관리에서 확인해 주세요.
          </p>
          {anomalies.paymentNoEvidence.length > 0 && (
            <div className="mt-4">
              <p className="text-[14px] font-medium text-ink">
                입금 근거 없이 입금확인된 주문 ({anomalies.paymentNoEvidence.length}건)
                <span className="ml-1.5 text-[12px] font-normal text-mute">
                  — 상태는 입금확인 이후인데 결제확인 시각이 없습니다. 실입금을 확인하고, 아니면 ‘입금대기’로 되돌리세요.
                </span>
              </p>
              <ul className="mt-2 space-y-1">
                {anomalies.paymentNoEvidence.map((o) => (
                  <li key={o.id} className="flex flex-wrap items-center gap-x-3 text-[13px] text-ink-soft">
                    <button
                      onClick={() => focusOrderInManageTab(o.order_no)}
                      className="tabular-nums text-amber-800 underline decoration-amber-300 underline-offset-2 hover:text-ink"
                    >
                      {o.order_no}
                    </button>
                    <span className="text-ink">{nameByUser.get(o.user_id) ?? o.ship_name ?? "—"}</span>
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[12px] text-amber-800">{o.status}</span>
                    <span className="tabular-nums text-mute">{formatKRW(o.total_amount)}</span>
                    <span className="text-mute">{new Date(o.created_at).toLocaleDateString("ko-KR")}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {anomalies.emptyItems.length > 0 && (
            <div className="mt-4">
              <p className="text-[14px] font-medium text-ink">
                담긴 품목이 없는 주문 ({anomalies.emptyItems.length}건)
                <span className="ml-1.5 text-[12px] font-normal text-mute">
                  — 주문상품·수량이 비어 있습니다. 새로고침해도 남으면 실제 누락이니 확인이 필요합니다.
                </span>
              </p>
              <ul className="mt-2 space-y-1">
                {anomalies.emptyItems.map((o) => (
                  <li key={o.id} className="flex flex-wrap items-center gap-x-3 text-[13px] text-ink-soft">
                    <button
                      onClick={() => focusOrderInManageTab(o.order_no)}
                      className="tabular-nums text-amber-800 underline decoration-amber-300 underline-offset-2 hover:text-ink"
                    >
                      {o.order_no}
                    </button>
                    <span className="text-ink">{nameByUser.get(o.user_id) ?? o.ship_name ?? "—"}</span>
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[12px] text-amber-800">{o.status}</span>
                    <span className="tabular-nums text-mute">{formatKRW(o.total_amount)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {anomalies.cancelledButActive.length > 0 && (
            <div className="mt-4">
              <p className="text-[14px] font-medium text-ink">
                주문은 취소인데 구독이 활성인 좌석 ({anomalies.cancelledButActive.length}건)
                <span className="ml-1.5 text-[12px] font-normal text-mute">
                  — 손님 마이페이지에는 구독과 다음 발송일이 계속 뜨는데 배송은 나가지 않고, 그 요일 정원만
                  차지합니다. [좌석 해지]를 누르면 자리가 반환되고 손님 화면에도 &apos;해지&apos;로 표시됩니다(환불은 별도).
                </span>
              </p>
              <ul className="mt-2 space-y-1">
                {anomalies.cancelledButActive.map((s) => {
                  const o = s.order_id ? orderById.get(s.order_id) : undefined;
                  return (
                    <li key={s.id} className="flex flex-wrap items-center gap-x-3 text-[13px] text-ink-soft">
                      {o && (
                        <button
                          onClick={() => focusOrderInManageTab(o.order_no)}
                          className="tabular-nums text-amber-800 underline decoration-amber-300 underline-offset-2 hover:text-ink"
                        >
                          {o.order_no}
                        </button>
                      )}
                      <span className="text-ink">{nameByUser.get(s.user_id) ?? o?.ship_name ?? "—"}</span>
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[12px] text-amber-800">
                        {DELIVERY_DAY_LABEL[s.delivery_day]} · 슬롯 {s.id} · {s.status}
                      </span>
                      {o && (
                        <button
                          onClick={() => releaseCancelledOrderSlots(o)}
                          className="rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[12px] font-semibold text-amber-800 hover:bg-amber-100"
                        >
                          좌석 해지
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {anomalies.shipmentGaps.length > 0 && (
            <div className="mt-4">
              <p className="text-[14px] font-medium text-ink">
                회차 확정이 필요한 구독 ({anomalies.shipmentGaps.length}건)
                <span className="ml-1.5 text-[12px] font-normal text-mute">
                  — 출고 기록이 달력보다 적은, 아직 회차를 확정하지 않은 구독입니다. &apos;회원·구독&apos; 탭의
                  &apos;회차 확정&apos;에서 지금까지 나간 회차를 한 번 확정해 주세요. 지난 날짜의 출고 버튼은
                  누르지 않습니다(확정하면 이 목록에서 빠집니다).
                </span>
              </p>
              <ul className="mt-2 space-y-1">
                {anomalies.shipmentGaps.map(({ slot: s, expected, shipped, gap }) => {
                  const o = s.order_id ? orderById.get(s.order_id) : undefined;
                  return (
                    <li key={s.id} className="flex flex-wrap items-center gap-x-3 text-[13px] text-ink-soft">
                      {o && (
                        <button
                          onClick={() => focusOrderInManageTab(o.order_no)}
                          className="tabular-nums text-amber-800 underline decoration-amber-300 underline-offset-2 hover:text-ink"
                        >
                          {o.order_no}
                        </button>
                      )}
                      <span className="text-ink">{nameByUser.get(s.user_id) ?? o?.ship_name ?? "—"}</span>
                      <span className="rounded-full bg-ink/5 px-2 py-0.5 text-[12px] text-ink-soft">
                        {DELIVERY_DAY_LABEL[s.delivery_day]} · 슬롯 {s.id}
                      </span>
                      <span className="tabular-nums text-mute">
                        예상 {expected}회 · 기록 {shipped}회 · <span className="text-red-700">누락 {gap}회</span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {anomalies.roundsUsedUp.length > 0 && (
            <div className="mt-4">
              <p className="text-[14px] font-medium text-red-700">
                ⛔ 결제한 회차보다 더 발송된 구독 ({anomalies.roundsUsedUp.length}건)
                <span className="ml-1.5 text-[12px] font-normal text-mute">
                  — 결제한 것보다 많이 나갔습니다. 배송 시트에서 발송이 막혀 있습니다. 연장 결제가
                  확인된 건이면 연장 처리를, 아니면 출고 기록과 실제 발송을 대조해 주세요.
                </span>
              </p>
              <ul className="mt-2 space-y-1">
                {anomalies.roundsUsedUp.map(({ slot: s, paid, shipped }) => {
                  const o = s.order_id ? orderById.get(s.order_id) : undefined;
                  return (
                    <li key={s.id} className="flex flex-wrap items-center gap-x-3 text-[13px] text-ink-soft">
                      {o && (
                        <button
                          onClick={() => focusOrderInManageTab(o.order_no)}
                          className="tabular-nums text-amber-800 underline decoration-amber-300 underline-offset-2 hover:text-ink"
                        >
                          {o.order_no}
                        </button>
                      )}
                      <span className="text-ink">{nameByUser.get(s.user_id) ?? o?.ship_name ?? "—"}</span>
                      <span className="rounded-full bg-red-100 px-2 py-0.5 text-[12px] font-semibold text-red-700">
                        결제 {paid}회 · 발송 {shipped}회
                      </span>
                      <span className="text-mute">{DELIVERY_DAY_LABEL[s.delivery_day]}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {anomalies.staleRenewals.length > 0 && (
            <div className="mt-4">
              <p className="text-[14px] font-medium text-amber-800">
                연장 신청 후 입금이 없는 주문 ({anomalies.staleRenewals.length}건)
                <span className="ml-1.5 text-[12px] font-normal text-mute">
                  — 손님이 “이어받겠다”고 신청해 둔 건입니다. 대개 계좌를 잃어버렸거나 금액을 못 찾은
                  경우라, 한 통 넣으면 살아납니다. 그대로 두면 회차가 끝나 자리만 비고 이탈이 됩니다.
                </span>
              </p>
              <ul className="mt-2 space-y-1">
                {anomalies.staleRenewals.map(({ order: o, daysWaiting }) => (
                  <li key={o.id} className="flex flex-wrap items-center gap-x-3 text-[13px] text-ink-soft">
                    <button
                      onClick={() => focusOrderInManageTab(o.order_no)}
                      className="tabular-nums text-amber-800 underline decoration-amber-300 underline-offset-2 hover:text-ink"
                    >
                      {o.order_no}
                    </button>
                    <span className="text-ink">{nameByUser.get(o.user_id) ?? o.ship_name}</span>
                    {phoneByUser.get(o.user_id) && (
                      <a
                        href={`tel:${phoneByUser.get(o.user_id)}`}
                        className="tabular-nums text-ink-soft underline decoration-line underline-offset-2 hover:text-ink"
                      >
                        {phoneByUser.get(o.user_id)}
                      </a>
                    )}
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[12px] text-amber-800 tabular-nums">
                      {daysWaiting}일째 미입금 · {formatKRW(o.total_amount)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {anomalies.pausedHistory.length > 0 && (
            <div className="mt-4">
              <p className="text-[14px] font-medium text-ink">
                일시정지 이력이 있는 구독 ({anomalies.pausedHistory.length}건) — 회차 표기 확인 필요
                <span className="ml-1.5 text-[12px] font-normal text-mute">
                  — 정지일수를 이미 나간 회차까지 미는 계산 결함이 있어, 화면·문자의 ‘N회 중 M번째’가
                  한 회차 밀려 보일 수 있습니다. 실제 발송 횟수는 결제 회차를 넘지 않도록 막혀 있습니다.
                </span>
              </p>
              <ul className="mt-2 space-y-1">
                {anomalies.pausedHistory.map((s) => {
                  const o = s.order_id ? orderById.get(s.order_id) : undefined;
                  return (
                    <li key={s.id} className="flex flex-wrap items-center gap-x-3 text-[13px] text-ink-soft">
                      <span className="text-ink">{nameByUser.get(s.user_id) ?? o?.ship_name ?? "—"}</span>
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[12px] text-amber-800">
                        {DELIVERY_DAY_LABEL[s.delivery_day]} · 정지 {s.paused_days}일
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      )}

      {/* 전환 퍼널 — 측정 대시보드 */}
      <div className="mt-6 no-print">
        <FunnelDashboard />
      </div>

      {/* 친구 추천(리퍼럴) 현황 + 보상 원장 */}
      <div className="mt-6 no-print">
        <ReferralAdminPanel />
      </div>

      {/* 통계 분석 */}
      <AdminStats orders={orders} items={items} slots={slots} returns={returns} memberCount={profiles.length} />
        </>
      )}

      {tab === "회원·구독" && (
        <>
      {/* 회차 확정 — 손님이 결제한 회차를 다 받게 하는 기준점. 다른 집계보다 위에 둔다. */}
      <div className="mt-8">
        <RoundConfirmPanel />
      </div>
      {/* 회원 전체 */}
      <div className="mt-12 flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-serif-kr text-lg text-ink">회원 전체 ({memberRows.length}명)</h2>
        <div className="flex items-center gap-2 no-print">
          <input
            type="search"
            value={memberQuery}
            onChange={(e) => setMemberQuery(e.target.value)}
            placeholder="이름·연락처·주소 검색"
            className="w-52 rounded-full border border-line bg-cream px-4 py-2 text-[14px] text-ink placeholder:text-mute"
          />
          {memberRows.length > 0 && (
            <button
              onClick={exportMembersCsv}
              className="rounded-full border border-line px-4 py-2 text-[14px] text-ink-soft hover:border-gold hover:text-gold-deep"
            >
              회원 명단 CSV
            </button>
          )}
        </div>
      </div>
      {/* 세그먼트 요약 — 등급별 인원 */}
      <div className="mt-4 flex flex-wrap gap-2">
        {SEGMENTS.map((seg) => (
          <span
            key={seg}
            className={`rounded-full px-3 py-1 text-[13px] font-medium ${SEGMENT_TONE[seg]}`}
          >
            {seg} {segmentCounts[seg]}
          </span>
        ))}
        <span className="rounded-full border border-line px-3 py-1 text-[13px] text-mute">
          정렬: 누적구매 높은 순
        </span>
      </div>
      <div className="mt-4 overflow-x-auto">
        <table className="admin-cards-sm w-full border-collapse text-[14px] md:min-w-[1000px]">
          <thead>
            <tr className="border-b border-line text-left text-mute">
              <th className="py-2 font-normal">이름</th>
              <th className="py-2 font-normal">등급</th>
              <th className="py-2 font-normal">연락처</th>
              <th className="py-2 font-normal">주소</th>
              <th className="py-2 font-normal">가입일</th>
              <th className="py-2 text-center font-normal">마케팅</th>
              <th className="py-2 text-right font-normal">주문</th>
              <th className="py-2 text-right font-normal">활성구독</th>
              <th className="py-2 text-right font-normal">누적구매</th>
              <th className="py-2 text-right font-normal">최근주문</th>
            </tr>
          </thead>
          <tbody>
            {filteredMembers.length === 0 ? (
              <tr>
                <td colSpan={10} className="py-4 text-center text-mute">
                  {memberRows.length === 0 ? "회원이 없습니다." : "검색 결과가 없습니다."}
                </td>
              </tr>
            ) : (
              filteredMembers.map((m) => (
                <tr key={m.id} className="border-b border-line/60 align-top">
                  <td data-label="이름" className="py-2.5">
                    <button
                      onClick={() => setSelectedMember(m.id)}
                      className="text-ink underline decoration-line underline-offset-2 transition-colors hover:text-gold-deep hover:decoration-gold"
                    >
                      {m.name || "—"}
                    </button>
                  </td>
                  <td data-label="등급" className="py-2.5">
                    <span
                      className={`rounded-full px-2 py-0.5 text-[12px] font-medium ${SEGMENT_TONE[m.segment]}`}
                    >
                      {m.segment}
                    </span>
                  </td>
                  <td data-label="연락처" className="py-2.5 tabular-nums text-ink-soft">
                    {m.phone || "—"}
                    {dupPhoneIds.has(m.id) && (
                      <span
                        title="같은 전화번호로 가입한 회원이 또 있습니다. 중복 가입인지 확인하세요."
                        className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700"
                      >
                        중복 전화?
                      </span>
                    )}
                  </td>
                  <td data-label="주소" className="py-2.5 text-ink-soft">
                    {m.address
                      ? `${m.postcode ? `(${m.postcode}) ` : ""}${m.address} ${m.address_detail ?? ""}`
                      : "—"}
                  </td>
                  <td data-label="가입일" className="py-2.5 text-mute">
                    {m.created_at ? new Date(m.created_at).toLocaleDateString("ko-KR") : "—"}
                  </td>
                  <td data-label="마케팅" className="py-2.5 text-center">
                    {m.marketing_consent ? (
                      <span className="rounded-full bg-gold/15 px-2 py-0.5 text-[12px] text-gold-deep">동의</span>
                    ) : (
                      <span className="text-mute">·</span>
                    )}
                  </td>
                  <td data-label="주문" className="py-2.5 text-right tabular-nums text-ink-soft">{m.orderCount || "·"}</td>
                  <td data-label="활성구독" className="py-2.5 text-right tabular-nums text-gold-deep">{m.activeSubs || "·"}</td>
                  <td data-label="누적구매" className="py-2.5 text-right tabular-nums text-ink">{m.ltv ? formatKRW(m.ltv) : "·"}</td>
                  <td data-label="최근주문" className="py-2.5 text-right tabular-nums text-mute">
                    {m.lastOrderAt ? new Date(m.lastOrderAt).toLocaleDateString("ko-KR") : "·"}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* 요일별 모집 현황 */}
      <h2 className="mt-12 font-serif-kr text-lg text-ink">요일별 모집 현황 (정원 100명)</h2>
      <p className="mt-1 text-[13px] text-mute">
        <strong className="text-ink-soft">진행중</strong>은 회차가 남아 실제로 배송이 나가는 인원(배송 명단 인원과 같은 기준)입니다.
        <strong className="text-ink-soft"> 회차소진</strong>은 결제한 회차를 다 받았는데 해지·연장 처리가 안 돼 자리만 차지하는 구독이니,
        연장 안내를 하거나 해지 처리해야 그 요일 자리가 납니다.
      </p>
      <div className="mt-4 overflow-x-auto">
        <table className="admin-cards-sm w-full border-collapse text-[14px] md:min-w-[480px]">
          <thead>
            <tr className="border-b border-line text-left text-mute">
              <th className="py-2 font-normal">요일</th>
              <th className="py-2 text-right font-normal">모집(신청+활성)</th>
              <th className="py-2 text-right font-normal">진행중(배송 명단)</th>
              <th className="py-2 text-right font-normal">정지중</th>
              <th className="py-2 text-right font-normal">회차소진</th>
              <th className="py-2 text-right font-normal">잔여</th>
              <th className="py-2 text-right font-normal">대기자</th>
            </tr>
          </thead>
          <tbody>
            {dayStats.map((s) => (
              <tr key={s.day} className="border-b border-line/60">
                <td data-label="요일" className="py-2.5 text-ink">{DELIVERY_DAY_LABEL[s.day]}</td>
                <td data-label="모집(신청+활성)" className="py-2.5 text-right tabular-nums text-ink">{s.taken} / 100</td>
                <td data-label="진행중(배송 명단)" className="py-2.5 text-right tabular-nums font-medium text-ink">{s.live}</td>
                <td data-label="정지중" className="py-2.5 text-right tabular-nums text-ink-soft">{s.paused || "·"}</td>
                <td data-label="회차소진" className={`py-2.5 text-right tabular-nums ${s.exhausted > 0 ? "text-amber-700" : "text-ink-soft"}`}>{s.exhausted || "·"}</td>
                <td data-label="잔여" className="py-2.5 text-right tabular-nums text-gold-deep">{Math.max(0, 100 - s.taken)}</td>
                <td data-label="대기자" className="py-2.5 text-right tabular-nums text-ink-soft">{s.waitlist}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
        </>
      )}

      {tab === "생산·재고" && (
        <div ref={demandRef}>
      <div className="no-print mb-2 flex justify-end">
        <PrintButton targetRef={demandRef} label="수요표 인쇄" />
      </div>
      <div className="print-only mb-3 text-[15px] font-semibold text-ink">주간 필요 수량 · {new Date().toLocaleDateString("ko-KR")}</div>
      {/* 요일별·제품별 주간 필요 수량 */}
      <h2 className="mt-12 font-serif-kr text-lg text-ink">요일별·제품별 주간 필요 수량</h2>
      <p className="mt-1 text-[13px] text-mute">확정 구독(입금 확인) 기준, 1회(매주) 발송 수량입니다. 일시정지 중인 구독은 제외됩니다.</p>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[560px] border-collapse text-[14px]">
          <thead>
            <tr className="border-b border-line text-left text-mute">
              <th className="py-2 font-normal">제품</th>
              {DELIVERY_DAYS.map((d) => (
                <th key={d} className="py-2 text-right font-normal">{DELIVERY_DAY_LABEL[d].charAt(0)}</th>
              ))}
              <th className="py-2 text-right font-normal">합계</th>
            </tr>
          </thead>
          <tbody>
            {productKeys.length === 0 ? (
              <tr><td colSpan={7} className="py-4 text-center text-mute">확정 구독이 아직 없습니다.</td></tr>
            ) : (
              productKeys.map((key) => {
                const row = matrix[key];
                const total = DELIVERY_DAYS.reduce((s, d) => s + row[d], 0);
                return (
                  <tr key={key} className="border-b border-line/60">
                    <td className="py-2.5 text-ink">{key}</td>
                    {DELIVERY_DAYS.map((d) => (
                      <td key={d} className="py-2.5 text-right tabular-nums text-ink-soft">{row[d] || "·"}</td>
                    ))}
                    <td className="py-2.5 text-right font-medium tabular-nums text-ink">{total}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* 이번 주(월~금) 통합 생산·배송 계획 */}
      <WeeklyPlanTable productKeys={productKeys} demandForDate={rosterDemandForDate} />
        </div>
      )}

      {/* 기간별 배송 명단 — 배송 탭에서 작업 화면(DispatchPanel) 아래에 노출 */}
      {tab === "배송" && (
        <>
      {/* 배송 통계·리드타임 — 회차별 출고/도착 기록 기반 성과 집계 */}
      <div className="mt-12">
        <DeliveryStatsPanel />
      </div>
      {/* 기간별 배송 명단 — 당일 또는 기간(from~to) 선택. 기본 접힘. */}
      <button
        type="button"
        onClick={() => setShowRoster((v) => !v)}
        aria-expanded={showRoster}
        className="mt-12 flex items-center gap-2 font-serif-kr text-lg text-ink"
      >
        <span className="text-mute">{showRoster ? "▾" : "▸"}</span>
        기간별 배송 명단
        <span className="font-sans text-[13px] text-mute">{showRoster ? "접기" : "펼치기"}</span>
      </button>
      {showRoster && (
        <>
      <div className="mt-3 flex flex-wrap items-center gap-2 no-print">
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="rounded-xl border border-line bg-cream px-3 py-2 text-[14px] text-ink"
          aria-label="배송 시작일"
        />
        <span className="text-mute">~</span>
        <input
          type="date"
          value={dateTo}
          min={date}
          onChange={(e) => setDateTo(e.target.value)}
          className="rounded-xl border border-line bg-cream px-3 py-2 text-[14px] text-ink"
          aria-label="배송 종료일"
        />
        <button
          onClick={() => setDateTo(date)}
          className="rounded-full border border-line px-3 py-1.5 text-[13px] text-ink-soft hover:border-gold hover:text-gold-deep"
        >
          당일
        </button>
        <button
          onClick={() => {
            const e = new Date(`${date}T00:00:00`);
            e.setDate(e.getDate() + 6);
            setDateTo(toISODate(e));
          }}
          className="rounded-full border border-line px-3 py-1.5 text-[13px] text-ink-soft hover:border-gold hover:text-gold-deep"
        >
          7일
        </button>
        {rangeTotals.count > 0 && (
          <button
            onClick={exportDeliveryCsv}
            className="rounded-full border border-line px-4 py-2 text-[14px] text-ink-soft hover:border-gold hover:text-gold-deep"
          >
            배송 명단 CSV
          </button>
        )}
      </div>

      {rangeTotals.count > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-ink/8 px-3 py-1 text-[13px] font-medium text-ink">
            기간 합계 {rangeTotals.count}건
          </span>
          {Object.entries(rangeTotals.product).map(([k, v]) => (
            <span key={k} className="rounded-full bg-gold/10 px-3 py-1 text-[13px] text-gold-deep">
              {k} · {v}개
            </span>
          ))}
        </div>
      )}

      <div className="mt-5 space-y-8">
        {rangeTotals.count === 0 ? (
          <p className="text-[14px] text-mute">선택하신 기간에 배송분이 없습니다.</p>
        ) : (
          deliveryByDate
            .filter((day) => day.entries.length > 0)
            .map((day) => (
              <div key={day.date}>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line pb-2">
                  <h3 className="font-serif-kr text-[15px] text-ink">
                    {day.date} ({day.weekday ? DELIVERY_DAY_LABEL[day.weekday] : "주말"})
                  </h3>
                  <span className="text-[13px] text-mute">{day.entries.length}건</span>
                  <span className="flex flex-wrap gap-1.5 no-print">
                    {Object.entries(day.totals).map(([k, v]) => (
                      <span key={k} className="rounded-full bg-gold/10 px-2.5 py-0.5 text-[12px] text-gold-deep">
                        {k} {v}
                      </span>
                    ))}
                  </span>
                </div>
                <div className="mt-3 overflow-x-auto">
                  <table className="admin-cards-sm w-full border-collapse text-[14px] md:min-w-[640px]">
                    <thead>
                      <tr className="border-b border-line text-left text-mute">
                        <th className="py-2 font-normal">이름</th>
                        <th className="py-2 font-normal">연락처</th>
                        <th className="py-2 font-normal">주소</th>
                        <th className="py-2 font-normal">제품(수량)</th>
                        <th className="py-2 font-normal">상태</th>
                      </tr>
                    </thead>
                    <tbody>
                      {day.groups.map((g, gi) => (
                        <Fragment key={`${day.date}-${g.kind}-${gi}`}>
                          <tr className="bg-gold/8">
                            <td colSpan={5} className="px-1 py-2 text-[13px] font-medium text-gold-deep">
                              <span
                                className={`mr-2 rounded-full px-2 py-0.5 text-[12px] font-semibold ${
                                  g.kind === "단품" ? "bg-ink/10 text-ink" : "bg-gold/20 text-gold-deep"
                                }`}
                              >
                                {g.kind}
                              </span>
                              포장 묶음 {gi + 1} · {g.sig} <span className="text-mute">({g.rows.length}건)</span>
                            </td>
                          </tr>
                          {g.rows.map(({ order, items: its, rescheduled, scheduledISO }) => (
                            <tr key={order.id} className="border-b border-line/60 align-top">
                              <td data-label="이름" className="py-2.5 text-ink">
                                {order.ship_name}
                                {rescheduled && (
                                  <span
                                    className="ml-1.5 rounded bg-sky-100 px-1.5 py-0.5 text-[11px] font-semibold text-sky-700"
                                    title={`배송일 변경 — 원래 ${scheduledISO} 회차`}
                                  >
                                    변경 · 원래 {formatShortDate(scheduledISO)}
                                  </span>
                                )}
                                {giftSenderLabel(order.is_gift, order.gifter_name) && (
                                  <span className="mt-0.5 block text-[12px] text-gold-deep">
                                    🎁 {giftSenderLabel(order.is_gift, order.gifter_name)}
                                  </span>
                                )}
                              </td>
                              <td data-label="연락처" className="py-2.5 tabular-nums text-ink-soft">{order.ship_phone}</td>
                              <td data-label="주소" className="py-2.5 text-ink-soft">
                                ({order.ship_postcode}) {order.ship_address} {order.ship_address_detail ?? ""}
                              </td>
                              <td data-label="제품(수량)" className="py-2.5 text-ink-soft">
                                {its.map((it) => `${it.product_name} ${it.volume}×${it.qty}`).join(", ")}
                              </td>
                              <td data-label="상태" className="py-2.5 text-gold-deep">{order.status}</td>
                            </tr>
                          ))}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ))
        )}
      </div>
        </>
      )}
        </>
      )}

      {tab === "회원·구독" && (
        <>
      {/* 대기자 명단 */}
      <h2 className="mt-12 font-serif-kr text-lg text-ink">대기자 명단</h2>
      <div className="mt-4 overflow-x-auto">
        <table className="admin-cards-sm w-full border-collapse text-[14px] md:min-w-[420px]">
          <thead>
            <tr className="border-b border-line text-left text-mute">
              <th className="py-2 font-normal">요일</th>
              <th className="py-2 font-normal">이름</th>
              <th className="py-2 font-normal">연락처</th>
              <th className="py-2 font-normal">신청일</th>
            </tr>
          </thead>
          <tbody>
            {waitlist.length === 0 ? (
              <tr><td colSpan={4} className="py-4 text-center text-mute">대기자가 없습니다.</td></tr>
            ) : (
              waitlist.map((s) => (
                <tr key={s.id} className="border-b border-line/60">
                  <td data-label="요일" className="py-2.5 text-ink">{DELIVERY_DAY_LABEL[s.delivery_day]}</td>
                  <td data-label="이름" className="py-2.5 text-ink-soft">{nameByUser.get(s.user_id) ?? "—"}</td>
                  <td data-label="연락처" className="py-2.5 tabular-nums text-ink-soft">{phoneByUser.get(s.user_id) ?? "—"}</td>
                  <td data-label="신청일" className="py-2.5 text-mute">{new Date(s.created_at).toLocaleDateString("ko-KR")}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
        </>
      )}

      {tab === "환불·교환" && (
        <>
      {/* 해지·환불 처리 명단 */}
      <div className="mt-12 flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-serif-kr text-lg text-ink">해지·환불 처리</h2>
        <div className="flex items-center gap-3">
          <span className="text-[14px] text-mute">
            환불 합계 <span className="tabular-nums text-gold-deep">{formatKRW(refundTotal)}</span>
          </span>
          {cancellations.length > 0 && (
            <button
              onClick={exportCancellationsCsv}
              className="rounded-full border border-line px-4 py-2 text-[14px] text-ink-soft hover:border-gold hover:text-gold-deep no-print"
            >
              환불 명단 CSV
            </button>
          )}
        </div>
      </div>
      <p className="mt-1 text-[13px] text-mute">회원이 해지 시 입력한 환불 계좌로 남은 회차분을 수동 송금하세요. 환불 완료 여부는 별도로 관리합니다.</p>
      <div className="mt-4 overflow-x-auto">
        <table className="admin-cards-sm w-full border-collapse text-[14px] md:min-w-[720px]">
          <thead>
            <tr className="border-b border-line text-left text-mute">
              <th className="py-2 font-normal">해지일</th>
              <th className="py-2 font-normal">이름</th>
              <th className="py-2 font-normal">연락처</th>
              <th className="py-2 font-normal">주문번호</th>
              <th className="py-2 font-normal">요일</th>
              <th className="py-2 text-right font-normal">환불액</th>
              <th className="py-2 font-normal">환불계좌</th>
              <th className="py-2 font-normal">사유</th>
            </tr>
          </thead>
          <tbody>
            {cancellations.length === 0 ? (
              <tr><td colSpan={8} className="py-4 text-center text-mute">해지·환불 건이 없습니다.</td></tr>
            ) : (
              cancellations.map((s) => (
                <tr key={s.id} className="border-b border-line/60 align-top">
                  <td data-label="해지일" className="py-2.5 tabular-nums text-ink-soft">{s.cancelled_at}</td>
                  <td data-label="이름" className="py-2.5 text-ink">{nameByUser.get(s.user_id) ?? "—"}</td>
                  <td data-label="연락처" className="py-2.5 tabular-nums text-ink-soft">{phoneByUser.get(s.user_id) ?? "—"}</td>
                  <td data-label="주문번호" className="py-2.5 tabular-nums text-mute">{s.order_id ? orderById.get(s.order_id)?.order_no ?? "—" : "—"}</td>
                  <td data-label="요일" className="py-2.5 text-ink-soft">{DELIVERY_DAY_LABEL[s.delivery_day]}</td>
                  <td data-label="환불액" className="py-2.5 text-right font-medium tabular-nums text-gold-deep">{formatKRW(s.refund_amount ?? 0)}</td>
                  <td data-label="환불계좌" className="py-2.5 text-ink-soft">{s.refund_account ?? "—"}</td>
                  <td data-label="사유" className="py-2.5 text-ink-soft">{s.cancel_reason ?? "—"}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
        </>
      )}

      {tab === "회원·구독" && (
        <>
      {/* 단체문자 발송 */}
      <BroadcastPanel profiles={profiles} slots={slots} audience={broadcastAudience} />
        </>
      )}

      {tab === "주문·입금" && (
        <>
      {/* 주문 관리 — 상태 변경 */}
      <div id="order-manage" className="mt-12 flex flex-wrap items-center justify-between gap-2 scroll-mt-24">
        <h2 className="font-serif-kr text-lg text-ink">주문 관리</h2>
        {pendingOrders.length > 0 && (
          <div className="flex flex-col items-end gap-1 no-print">
            <button
              type="button"
              onClick={batchReRegister}
              disabled={batchRunning}
              className="rounded-full border border-line px-3 py-1 text-[13px] font-medium text-mute transition-colors hover:border-gold hover:text-gold-deep disabled:opacity-50"
            >
              {batchRunning ? "재등록 중…" : `입금대기 ${pendingOrders.length}건 PayAction 일괄 재등록`}
            </button>
            {batchSummary && (
              <span className="text-[12px] leading-snug text-ink-soft">{batchSummary}</span>
            )}
          </div>
        )}
      </div>
      <p className="mt-1 text-[13px] text-mute">상태를 변경하면 저장됩니다. ‘입금확인’으로 바꾸면 입금이 확인된 것으로 보고 구독이 활성화됩니다. 입금대기 주문이 PayAction에 등록되지 않아 자동매칭이 안 될 때 ‘재등록’을 눌러 다시 시도하세요.</p>

      <div className="mt-3 flex flex-wrap items-center gap-2 no-print">
        <input
          type="search"
          value={orderQuery}
          onChange={(e) => setOrderQuery(e.target.value)}
          placeholder="이름·입금자·주문번호·연락처 검색"
          className="min-w-[220px] flex-1 rounded-xl border border-line bg-cream px-3 py-2 text-[14px] text-ink"
        />
        <select
          value={orderStatusFilter}
          onChange={(e) => setOrderStatusFilter(e.target.value)}
          className="rounded-xl border border-line bg-cream px-3 py-2 text-[14px] text-ink"
        >
          <option value="전체">전체 상태</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <span className="tabular-nums text-[13px] text-mute">{managedOrders.length}건</span>
        {(orderQuery || orderStatusFilter !== "전체") && (
          <button
            onClick={() => {
              setOrderQuery("");
              setOrderStatusFilter("전체");
            }}
            className="rounded-full border border-line px-3 py-1.5 text-[13px] text-ink-soft hover:border-gold hover:text-gold-deep"
          >
            초기화
          </button>
        )}
        <PrintButton targetRef={ordersRef} />
      </div>

      <div ref={ordersRef} className="mt-4 overflow-x-auto">
        <div className="print-only mb-3 text-[15px] font-semibold text-ink">주문·입금 · {new Date().toLocaleDateString("ko-KR")}</div>
        <table className="admin-cards-sm w-full border-collapse text-[14px] md:min-w-[640px]">
          <thead>
            <tr className="border-b border-line text-left text-mute">
              <th className="py-2 font-normal">주문번호</th>
              <th className="py-2 font-normal">입금자</th>
              <th className="py-2 text-right font-normal">금액</th>
              <th className="py-2 font-normal">신청일</th>
              <th className="py-2 font-normal">현금영수증</th>
              <th className="py-2 font-normal no-print">상태</th>
            </tr>
          </thead>
          <tbody>
            {managedOrders.length === 0 ? (
              <tr><td colSpan={6} className="py-4 text-center text-mute">{orders.length === 0 ? "주문이 없습니다." : "검색 결과가 없습니다."}</td></tr>
            ) : (
              managedOrders.map((o) => {
                const orderItems = itemsByOrder.get(o.id) ?? [];
                const open = expandedOrder === o.id;
                return (
                <Fragment key={o.id}>
                <tr className="border-b border-line/60 align-top">
                  <td data-label="주문번호" className="py-2.5 tabular-nums text-ink">
                    <button
                      onClick={() => setExpandedOrder(open ? null : o.id)}
                      className="inline-flex items-center gap-1 transition-colors hover:text-gold-deep"
                      aria-expanded={open}
                    >
                      <span className={`text-[11px] text-mute transition-transform ${open ? "rotate-90" : ""}`}>▸</span>
                      {o.order_no}
                    </button>
                    {o.renews_slot_id && (
                      <span className="ml-1.5 rounded-full bg-gold/15 px-2 py-0.5 text-[11px] font-medium text-gold-deep">
                        연장
                      </span>
                    )}
                    {o.delivery_method === "방문수령" && (
                      <span
                        title="방문수령 주문입니다. 발송하지 마세요."
                        className="ml-1.5 rounded-full bg-sky-100 px-2 py-0.5 text-[11px] font-medium text-sky-700"
                      >
                        방문수령
                      </span>
                    )}
                    {/* 미입금 D+3 이상 — 자동취소는 하지 않으므로(입금자명 불일치로 실제
                        입금을 시스템이 모를 수 있음) 관리자가 통장 확인 후 직접 처리한다. */}
                    {o.status === "입금대기" && unpaidDays(o.created_at) >= 3 && (
                      <span
                        title="입금 기한(3일)이 지났지만 자동취소하지 않습니다. 입금자명이 주문자와 다를 수 있으니 통장을 확인한 뒤, 입금됐으면 [입금확인], 정말 미입금이면 [취소]로 직접 처리해 주세요. 취소로 바꿀 때만 고객에게 취소 문자가 나갑니다."
                        className="ml-1.5 rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-medium text-red-700"
                      >
                        미입금 D+{unpaidDays(o.created_at)} 확인필요
                      </span>
                    )}
                    {/* 시작일이 미래로 연기된 구독 — 접힌 행에서도 보이게 배지로 표시.
                        (연기 설정은 행을 펼치면 나오는 '구독 시작일' 섹션에서) */}
                    {(() => {
                      const s = slotForOrder(o);
                      if (!s?.started_at || s.status === "해지" || s.started_at <= todayISO())
                        return null;
                      const [, mo, da] = s.started_at.split("-");
                      return (
                        <span
                          title={`구독 시작일이 ${s.started_at} 로 연기되어 있습니다. 그 전에는 발송·예고 문자가 나가지 않습니다.`}
                          className="ml-1.5 rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-medium text-violet-700"
                        >
                          {Number(mo)}/{Number(da)} 시작예정
                        </span>
                      );
                    })()}
                    {dupOrderIds.has(o.id) && (
                      <span
                        title="같은 회원의 발송 전 정기구독 주문이 2건 이상입니다. 중복 주문인지 확인하세요."
                        className="ml-1.5 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-700"
                      >
                        중복 의심
                      </span>
                    )}
                  </td>
                  <td data-label="입금자" className="py-2.5 text-ink-soft">
                    <button
                      type="button"
                      onClick={() => setSelectedMember(o.user_id)}
                      className="text-ink underline decoration-line underline-offset-2 transition-colors hover:text-gold-deep hover:decoration-gold"
                    >
                      {o.depositor_name ?? o.ship_name}
                    </button>
                    {o.is_gift && (
                      <span className="mt-0.5 block text-[12px] text-gold-deep">
                        🎁 선물 → 받는분 {o.ship_name}
                      </span>
                    )}
                  </td>
                  <td data-label="금액" className="py-2.5 text-right tabular-nums text-ink-soft">{formatKRW(o.total_amount)}</td>
                  <td data-label="신청일" className="py-2.5 text-mute">{new Date(o.created_at).toLocaleDateString("ko-KR")}</td>
                  <td data-label="현금영수증" className="py-2.5">
                    {o.cash_receipt_type && o.cash_receipt_type !== "발행안함" ? (
                      <div className="flex flex-col items-start gap-1">
                        <span className="text-ink-soft">
                          {o.cash_receipt_type}
                          <span className="ml-1 tabular-nums text-ink">{o.cash_receipt_id ?? ""}</span>
                        </span>
                        <button
                          onClick={() => toggleReceiptIssued(o)}
                          className={`rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors no-print ${
                            o.cash_receipt_issued
                              ? "bg-gold/15 text-gold-deep hover:bg-gold/25"
                              : "border border-line text-mute hover:border-gold hover:text-gold-deep"
                          }`}
                        >
                          {o.cash_receipt_cancelled_at
                            ? "발행취소"
                            : o.cash_receipt_issued
                              ? o.cash_receipt_source === "payaction"
                                ? "자동발행"
                                : "발행완료"
                              : o.cash_receipt_source === "payaction"
                                ? "자동발행 실패"
                                : "발행대기"}
                        </button>
                      </div>
                    ) : (
                      <span className="text-mute">{o.cash_receipt_type === "발행안함" ? "발행안함" : "—"}</span>
                    )}
                  </td>
                  <td data-label="상태" className="py-2.5 no-print">
                    <div className="flex flex-col items-start gap-1.5">
                      <select
                        value={o.status}
                        onChange={(e) => updateStatus(o, e.target.value)}
                        className="rounded-lg border border-line bg-cream px-2 py-1 text-[14px] text-ink"
                      >
                        {STATUSES.map((s) => (
                          <option key={s} value={s}>{s}</option>
                        ))}
                      </select>
                      {o.status === "입금대기" && (
                        <PayActionReRegister orderNo={o.order_no} onDone={() => load()} />
                      )}
                    </div>
                  </td>
                </tr>
                {open && (
                  <tr className="border-b border-line/60 bg-paper-2/40">
                    <td colSpan={6} className="px-4 py-3">
                      {orderItems.length === 0 ? (
                        <span className="text-[13px] text-mute">담긴 품목 정보가 없습니다.</span>
                      ) : (
                        <ul className="flex flex-wrap gap-x-6 gap-y-1.5">
                          {orderItems.map((it) => (
                            <li key={it.id} className="text-[13px] text-ink-soft">
                              {it.product_name} <span className="text-mute">{it.volume}</span>
                              {it.delivery_day && (
                                <span className="ml-1 text-mute">
                                  ({DELIVERY_DAY_LABEL[it.delivery_day]})
                                </span>
                              )}
                              <span className="ml-1.5 tabular-nums text-ink">×{it.qty}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {/* 구독 시작일 연기/지정 — 입금했으나 늦게 시작하려는 고객용 */}
                      {o.order_type === "구독" &&
                        (() => {
                          const slot = slotForOrder(o);
                          if (!slot || slot.status === "해지") return null;
                          // 요일 변경의 총 회차(block_weeks + extended_weeks)는 원주문 기준이므로,
                          //   연장 주문 행에서 열었어도 핸들러엔 원주문을 넘긴다.
                          const slotOrder = (slot.order_id && orderById.get(slot.order_id)) || o;
                          // 시작일 변경을 열어도 되는지(안 되면 이유). 최종 판정은 서버 admin_set_slot_start.
                          const startLock = startChangeLock({
                            isRenewalRow: o.renews_slot_id != null && slotOrder.id !== o.id,
                            shippedCount: shippedCountBySlot.get(slot.id) ?? 0,
                            confirmedCount: slot.rounds_confirmed_count ?? null,
                            deliveryMethod: slotOrder.delivery_method ?? null,
                            startedAt: slot.started_at,
                            todayISO: todayISO(),
                          });
                          return (
                            <div className="mt-3 border-t border-line/60 pt-3">
                              {o.renews_slot_id != null && slotOrder.id !== o.id && (
                                <p className="mb-2 text-[12px] text-mute">
                                  연장 주문 — 아래 설정은 원주문 {slotOrder.order_no} 의 구독 슬롯에 적용됩니다.
                                </p>
                              )}
                              {startDeferOrder === o.id && !startLock ? (
                                <div className="flex flex-wrap items-end gap-2">
                                  <label className="text-[13px] text-ink-soft">
                                    <span className="mr-2 text-mute">시작 기준일</span>
                                    <input
                                      type="date"
                                      value={startDeferDate}
                                      onChange={(e) => setStartDeferDate(e.target.value)}
                                      className="rounded-lg border border-line bg-paper px-2.5 py-1.5 text-[13px] text-ink outline-none focus:border-gold"
                                    />
                                  </label>
                                  <span className="text-[12px] text-mute">
                                    → {startDeferDate
                                      ? `${roundShipPlan(firstDeliveryOnOrAfter(slot.delivery_day, startDeferDate), true).ship} (${DELIVERY_DAY_LABEL[slot.delivery_day]}) 첫 발송`
                                      : "날짜 선택 시 첫 발송일 미리보기"}
                                  </span>
                                  <button
                                    onClick={() => deferStart(slot, startDeferDate)}
                                    className="rounded-full bg-ink px-3 py-1.5 text-[13px] text-cream hover:opacity-90"
                                  >
                                    적용
                                  </button>
                                  <button
                                    onClick={() => {
                                      setStartDeferOrder(null);
                                      setStartDeferDate("");
                                    }}
                                    className="rounded-full px-3 py-1.5 text-[13px] text-mute hover:text-ink"
                                  >
                                    취소
                                  </button>
                                </div>
                              ) : (
                                <div className="flex items-start justify-between gap-3">
                                  <div className="min-w-0">
                                    <p className="text-[13px] leading-relaxed text-ink-soft">
                                      <span className="text-mute">구독 시작일 · </span>
                                      {slot.started_at
                                        ? `${slot.started_at} (${DELIVERY_DAY_LABEL[slot.delivery_day]})`
                                        : "미시작"}
                                    </p>
                                    {startLock && (
                                      <p className="mt-0.5 text-[12px] leading-relaxed text-mute">{startLock}</p>
                                    )}
                                  </div>
                                  {!startLock && (
                                  <button
                                    onClick={() => {
                                      setStartDeferOrder(o.id);
                                      setStartDeferDate(slot.started_at ?? "");
                                    }}
                                    className="shrink-0 rounded-full border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors hover:border-gold hover:text-gold-deep"
                                  >
                                    시작일 변경
                                  </button>
                                  )}
                                </div>
                              )}

                              {/* 요일 변경 · 일시정지/재개 (관리자 대행) —
                                  손님이 전화로 요청할 때 마이페이지 대신 여기서 처리한다. */}
                              {slot.status === "활성" && (
                                <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-line/40 pt-2">
                                  {dayEditOrder === o.id ? (
                                    <>
                                      <span className="text-[12.5px] text-mute">옮길 요일</span>
                                      {DELIVERY_DAYS.filter((d) => d !== slot.delivery_day).map((d) => (
                                        <button
                                          key={d}
                                          onClick={() => changeSlotDay(slot, slotOrder, d)}
                                          className="rounded-full border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors hover:border-gold hover:text-gold-deep"
                                        >
                                          {DELIVERY_DAY_LABEL[d]}
                                        </button>
                                      ))}
                                      <button
                                        onClick={() => setDayEditOrder(null)}
                                        className="rounded-full px-3 py-1.5 text-[13px] text-mute hover:text-ink"
                                      >
                                        취소
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <button
                                        onClick={() => setDayEditOrder(o.id)}
                                        className="rounded-full border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors hover:border-gold hover:text-gold-deep"
                                      >
                                        요일 변경
                                      </button>
                                      <button
                                        onClick={() => setSlotPaused(slot, slotOrder, !slot.paused)}
                                        className="rounded-full border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors hover:border-gold hover:text-gold-deep"
                                      >
                                        {slot.paused ? "배송 재개" : "일시정지"}
                                      </button>
                                      {slot.paused && (
                                        <span className="rounded-full bg-gold/15 px-2.5 py-1 text-[12px] font-medium text-gold-deep">
                                          정지 중{slot.paused_at ? ` (${slot.paused_at}~)` : ""}
                                        </span>
                                      )}
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      {/* 배송지(이 주문의 스냅샷) — 잘못 기재된 주소·연락처 정정 */}
                      <div className="mt-3 border-t border-line/60 pt-3">
                        {editingShipOrder === o.id ? (
                          <div className="max-w-md">
                            <p className="mb-2 text-[13px] font-medium text-ink">배송지 수정</p>
                            <ProfileEditor
                              initial={{
                                name: o.ship_name ?? "",
                                phone: o.ship_phone ?? "",
                                postcode: o.ship_postcode ?? "",
                                address: o.ship_address ?? "",
                                address_detail: o.ship_address_detail ?? "",
                              }}
                              saveLabel="배송지 저장"
                              onSave={(values) => saveOrderShipping(o, values)}
                              onCancel={() => setEditingShipOrder(null)}
                            />
                          </div>
                        ) : (
                          <div className="flex items-start justify-between gap-3">
                            <p className="text-[13px] leading-relaxed text-ink-soft">
                              <span className="text-mute">배송지 · </span>
                              {o.ship_name} {o.ship_phone}
                              <br />
                              <span className="text-mute">
                                ({o.ship_postcode}) {o.ship_address} {o.ship_address_detail ?? ""}
                              </span>
                            </p>
                            <button
                              onClick={() => setEditingShipOrder(o.id)}
                              className="shrink-0 rounded-full border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors hover:border-gold hover:text-gold-deep"
                            >
                              배송지 수정
                            </button>
                          </div>
                        )}
                      </div>
                      {/* 현금영수증 과세/면세 분리 — 페이액션 ‘발행하기’에 그대로 입력 */}
                      {o.cash_receipt_type && o.cash_receipt_type !== "발행안함" && (
                        <CashReceiptBreakdown order={o} items={orderItems} onReloaded={load} />
                      )}
                    </td>
                  </tr>
                )}
                </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* 상태별 요약 */}
      <div className="mt-8 flex flex-wrap gap-2">
        {STATUSES.map((s) => (
          <span key={s} className="rounded-full border border-line px-3 py-1 text-[13px] text-ink-soft">
            {s} {statusCounts[s] ?? 0}
          </span>
        ))}
      </div>
        </>
      )}

      {customer360 && (
        <Customer360Drawer
          key={selectedMember}
          data={customer360}
          onSaveMember={
            selectedMemberRow ? (values) => saveMember(selectedMember!, values) : undefined
          }
          memo={memberMemo}
          onSaveMemo={(memo) => saveMemberMemo(selectedMember!, memo)}
          onSendSms={
            selectedMemberRow?.phone
              ? (message) => sendMemberSms(selectedMemberRow.phone!, message)
              : undefined
          }
          onClose={() => setSelectedMember(null)}
        />
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-line bg-cream p-4">
      <p className="text-[13px] text-mute">{label}</p>
      <p className="mt-1 font-serif-kr text-xl text-ink tabular-nums">{value}</p>
    </div>
  );
}

// 현금영수증 발행 보조 — 이 주문의 면세금액·공급가액·부가세를 계산해 보여 준다.
//   우유=면세, 요거트=과세(가격은 부가세 포함가). 관리자는 이 값을 페이액션
//   현금영수증 '발행하기'(거래구분·식별번호·금액)에 그대로 입력하면 된다.
//   구독 주문의 order_items 는 '회당' 수량이므로 block_weeks(주수)를 반드시 넘긴다 —
//   총액은 전체 기간분이라 주수를 빼먹으면 면세/과세 분리가 크게 어긋난다.
function CashReceiptBreakdown({
  order,
  items,
  onReloaded,
}: {
  order: OrderRow;
  items: ItemRow[];
  onReloaded?: () => void;
}) {
  const [reissuing, setReissuing] = useState(false);
  const [reissueMsg, setReissueMsg] = useState("");

  // 자동발행 실패 건 재발행. 서버가 '이미 발행됨'을 거절하므로 이중발행 위험은 없다.
  async function onReissue() {
    setReissuing(true);
    setReissueMsg("");
    try {
      const { data } = await getSupabase().auth.getSession();
      const token = data.session?.access_token;
      if (!token) throw new Error("로그인이 필요합니다.");
      const res = await fetch("/api/payaction/cashbill", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderNo: order.order_no }),
      });
      const r = (await res.json()) as { ok?: boolean; reason?: string };
      setReissueMsg(r.ok ? "발행되었습니다." : `실패: ${r.reason ?? "알 수 없음"}`);
      if (r.ok) onReloaded?.();
    } catch (e) {
      setReissueMsg(e instanceof Error ? e.message : "재발행에 실패했습니다.");
    } finally {
      setReissuing(false);
    }
  }

  const amt = computeCashReceiptAmounts(
    items.map((it) => ({ productId: it.product_id, unitPrice: it.unit_price, qty: it.qty })),
    order.total_amount,
    { weeks: order.block_weeks ?? 1, shippingFee: order.shipping_fee ?? undefined }
  );
  const purpose = order.cash_receipt_type === "지출증빙" ? "지출증빙용" : "소득공제용";
  // 자동발행(페이액션) 여부 — 이게 참이면 사람이 손대면 안 된다.
  const cancelled = Boolean(order.cash_receipt_cancelled_at);
  const auto =
    !cancelled && order.cash_receipt_source === "payaction" && order.cash_receipt_issued === true;
  const failed =
    !cancelled && order.cash_receipt_source === "payaction" && order.cash_receipt_issued !== true;
  return (
    <div className="mt-3 rounded-xl border border-line/60 bg-cream/60 px-3 py-2.5">
      <p className="text-[13px] font-medium text-ink">
        현금영수증 발행 정보
        {order.cash_receipt_issued && (
          <span className="ml-1.5 rounded-full bg-gold/15 px-2 py-0.5 text-[11px] font-normal text-gold-deep">
            {auto ? "자동발행 완료" : "발행완료 표시됨"}
          </span>
        )}
        {failed && (
          <span className="ml-1.5 rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-normal text-red-700">
            자동발행 실패 — 수기 발행 필요
          </span>
        )}
        {cancelled && (
          <span className="ml-1.5 rounded-full bg-line/60 px-2 py-0.5 text-[11px] font-normal text-mute">
            발행취소됨
          </span>
        )}
      </p>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink-soft">
        <span>거래구분 <span className="font-medium text-ink">{purpose}</span></span>
        <span>식별번호 <span className="tabular-nums font-medium text-ink">{order.cash_receipt_id ?? "—"}</span></span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[13px] tabular-nums text-ink-soft">
        <span>면세금액 <span className="font-medium text-ink">{formatKRW(amt.taxFreeAmount)}</span></span>
        <span>공급가액 <span className="font-medium text-ink">{formatKRW(amt.supplyAmount)}</span></span>
        <span>부가세 <span className="font-medium text-ink">{formatKRW(amt.vat)}</span></span>
        <span>합계 <span className="font-medium text-gold-deep">{formatKRW(amt.total)}</span></span>
      </div>
      {cancelled ? (
        <p className="mt-1.5 text-[12px] text-mute">
          ※ 주문취소와 함께 현금영수증도 취소됐습니다. 따로 하실 일은 없습니다.
        </p>
      ) : auto ? (
        <p className="mt-1.5 text-[12px] text-mute">
          ※ 페이액션이 <span className="text-ink-soft">입금 확인과 동시에 자동 발행</span>했습니다
          {order.cash_receipt_bill_id ? ` (영수증 ID ${order.cash_receipt_bill_id})` : ""}.
          <span className="text-ink-soft"> 대시보드에서 다시 발행하지 마세요 — 이중발행됩니다.</span>
        </p>
      ) : failed ? (
        <div className="mt-1.5">
          <p className="text-[12px] text-red-700">
            ※ 자동발행이 실패했습니다{order.cash_receipt_error ? `: ${order.cash_receipt_error}` : ""}.
            아래 ‘재발행’을 누르면 위 금액 그대로 다시 시도합니다.
          </p>
          <button
            type="button"
            onClick={onReissue}
            disabled={reissuing}
            className="mt-1.5 rounded-lg border border-line px-2.5 py-1 text-[12px] text-ink-soft hover:bg-cream/60 disabled:opacity-50"
          >
            {reissuing ? "재발행 중…" : "현금영수증 재발행"}
          </button>
          {reissueMsg && <span className="ml-2 text-[12px] text-mute">{reissueMsg}</span>}
        </div>
      ) : (
        <p className="mt-1.5 text-[12px] text-mute">
          ※ 입금이 확인되면 <span className="text-ink-soft">페이액션이 자동 발행</span>합니다. 손으로 발행하지 마세요.
          입금 후에도 이 표시가 그대로면 자동발행이 안 된 것이니 그때만 직접 발행합니다.
        </p>
      )}
    </div>
  );
}

