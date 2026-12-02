"use client";

// 관리자: 배송 일괄처리 — 결제완료(입금확인 이후) 주문을 한 화면에서 모아
//   출고·발송을 기록하고 상태를 일괄 전환한다.
//   단품은 발송예정일(ship_date), 구독은 요일(delivery_day)로 날짜 필터.
//   송장번호는 손으로 적지 않는다 — 로젠 엑셀 업로드(또는 붙여넣기)로 채워지고, 행에는
//   읽기 전용으로만 보인다(2026-10 요청: 입력란·도착확인 버튼 제거).
import { useMemo, useRef, useState } from "react";
import { getSupabase } from "@/lib/supabase";
import { PrintButton } from "@/components/PrintButton";
import { SmsHistoryModal } from "@/components/SmsHistoryModal";
import {
  stockShipOut,
  recordShipmentTracking,
  markShipmentDelivered,
  undoAutoShipment,
} from "@/lib/inventory-data";
import {
  checkRescheduleTarget,
  formatShortDate,
  RESCHEDULE_MAX_DAYS,
  type ShipmentReschedule,
} from "@/lib/shipment-reschedule";
import { cancelReschedule, rescheduleShipment } from "@/lib/shipment-reschedule-data";
import type { ShippedBefore } from "@/lib/round-baseline";
import { notify } from "@/lib/notify";
import { DEFAULT_COURIER_ID, courierLabel } from "@/lib/couriers";
import { parseTrackingPaste, matchTracking } from "@/lib/tracking-paste";
import * as logenExcel from "@/lib/logen-excel";
import { matchLogen, type LogenMatchResult } from "@/lib/logen-match";
import { giftSenderLabel, giftSenderCsv } from "@/lib/gift";
import { DELIVERY_DAY_LABEL, DELIVERY_DAYS, type DeliveryDay } from "@/lib/cart";
import type { PeriodRound, RawBlock } from "@/lib/subscription-timeline";
import {
  buildDispatchSlicesForDate,
  buildDispatchSlicesAll,
  SUB_SHIPPABLE,
  type DispatchSlice,
  roundLabel,
} from "@/lib/dispatch-queue";
import { buildTotalsRow } from "@/lib/dispatch-csv";
import { downloadXlsx } from "@/lib/xlsx-export";
import { decideShipOut } from "@/lib/dispatch-shipout";
import {
  isNoticeFresh,
  isRoundNoticeFresh,
  shouldSendShippedNotice,
} from "@/lib/notice-freshness";
import { overdueDays } from "@/lib/dispatch-overdue";
import {
  BUCKET_ML,
  BUCKET_LABEL,
  productBucket,
  findUnmappedKeys,
} from "@/lib/dispatch-buckets";

// 배송 처리에 필요한 최소 주문 필드(관리자 페이지 OrderRow 의 부분집합).
type DispatchOrder = {
  id: string;
  order_no: string;
  status: string;
  order_type: string;
  block_weeks: number | null; // 구독 1회 결제분 회차(연장 전 원 회차)
  renews_slot_id: number | null; // 연장 결제 주문이면 잇는 슬롯 id(품목 미생성·발송 안 함)
  delivery_method: string | null; // '방문수령'이면 택배 발송 대상 아님 → 배송 큐에서 제외
  ship_date: string | null;
  ship_name: string;
  ship_phone: string;
  ship_postcode: string | null;
  ship_address: string;
  ship_address_detail: string | null;
  courier: string | null;
  tracking_no: string | null;
  shipped_at: string | null;
  created_at: string;
  cash_receipt_type: string | null;
  cash_receipt_issued: boolean | null;
  is_gift: boolean | null; // 선물이면 ship_* 는 받는 분
  gifter_name: string | null; // 보낸 분
};

type DispatchItem = {
  order_id: string;
  product_name: string;
  volume: string;
  qty: number;
  delivery_day: DeliveryDay | null;
};

// 회차·제외 판정용 슬롯 상태(관리자 SlotRow 의 부분집합).
type DispatchSlot = {
  order_id: string | null;
  started_at: string | null;
  first_ship_date: string | null; // 첫배송 공휴일 보정일(없으면 1회차 = started_at)
  status: string;
  paused: boolean;
  paused_at: string | null;
  paused_days: number;
  extended_weeks: number | null;
  delivery_day: DeliveryDay | null;
};

// 상태 필터 선택지 — 구독은 배송완료 주문도 다음 회차가 남아 있어 시트에 뜬다.
const STATUS_FILTERS = ["입금확인", "배송준비", "배송중", "배송완료"];

function todayISO(): string {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}

// 발송명단은 진짜 엑셀(.xlsx)로 내보낸다(lib/xlsx-export). 모든 셀이 문자열로 고정돼
//   "2/8회"의 날짜 변환, 전화·우편번호·송장번호의 지수/0누락, 한글 깨짐, 칸 밀림이 없다.
//   (과거 CSV + ="…" 텍스트 강제 방식은 엑셀별 호환이 들쭉날쭉이라 폐기)

// 정렬 가능한 컬럼 키.
type SortKey = "name" | "type" | "day" | "status" | "region" | "count" | "round";

// 한 주문의 배송 작업에 필요한 모든 파생값(품목 수량·합계·요일·회차)을 미리 계산해 둔다.
type DispatchRow = {
  key: string; // 행 식별자 — 같은 주문이 요일별로 두 행이 될 수 있어 주문 id 로는 부족하다
  o: DispatchOrder;
  items: DispatchItem[];
  carriedOver: boolean; // 지난 발송일을 넘긴 미출고 단품
  overPaidRounds: boolean; // 결제 회차를 이미 다 보냈는데 또 잡힌 행 → 출고 차단
  shippedRounds: number; // 이 구독이 지금까지 실제로 나간 회차 수
  q: number[]; // [우유180, 우유750, 요거트180, 요거트500]
  count: number; // 총 개수
  liters: number; // 총 L량
  dayKey: DeliveryDay | null;
  dayLabel: string;
  round: number; // 이 발송일 기준 회차(1-base)
  total: number; // 총 회차(구독: block_weeks + extended_weeks, 단품: 1)
  remaining: number; // 남은 회차(구독만 의미, 단품 0)
  period: PeriodRound | null; // 연장이 붙은 구독의 '기간 안 회차'(표기용)
  shipISO: string; // 이 발송 건의 발송(예정)일
  scheduledISO: string; // 원래 예정일(배송일 변경으로 옮겨 온 회차만 shipISO 와 다르다)
  rescheduled: boolean;
  region: string; // 정렬·검색용 지역 문자열
};

export function DispatchPanel({
  orders,
  itemsByOrder,
  slots = [],
  shippedKeys = new Map(),
  deliveredKeys = new Set(),
  autoRecordedKeys = new Set(),
  blocksBySlot,
  slotIdByOrder,
  slotById,
  slotsByOrder,
  slotIdByOrderDay,
  confirmedOrderIds,
  pausedOrderIds,
  shippedBefore,
  reschedules = [],
  onReload,
}: {
  orders: DispatchOrder[];
  itemsByOrder: Map<string, DispatchItem[]>;
  slots?: DispatchSlot[];
  // 이미 출고된 `${order_id}|${ship_date}` → 실제 출고 시각(재고 차감 완료).
  //   값(출고 시각)으로 '지난 배송' 안내 문자 차단을 판정한다.
  shippedKeys?: Map<string, string | null>;
  deliveredKeys?: Set<string>; // 이미 배송완료(도착확인)된 `${order_id}|${ship_date}` 키
  // 시스템이 메운 출고 기록의 키 — 출고 버튼이 눌리지 않아 예약 함수가 문자 없이 기록한 회차.
  autoRecordedKeys?: Set<string>;
  // 연장(다중 블록) 슬롯의 활성 블록 게이팅용 — 기간별 명단(buildRosterForDate)과 동일 SSOT.
  //   원주문+연장주문이 한 슬롯에 체인될 때, 발송일의 '활성 블록' 주문만 시트에 나오게 한다.
  blocksBySlot?: ReadonlyMap<number, RawBlock[]>;
  slotIdByOrder?: ReadonlyMap<string, number>; // 주문 id(원주문·연장주문) → 슬롯 id
  slotById?: ReadonlyMap<number, DispatchSlot>; // 슬롯 id → 슬롯 상태
  slotsByOrder?: ReadonlyMap<string, DispatchSlot[]>; // 주문 → 슬롯 전부(요일 2개 이상 대비)
  slotIdByOrderDay?: ReadonlyMap<string, number>; // `${주문id}|${요일}` → 슬롯 id
  // 확정류 주문(입금확인 이후)·정지 구독 주문 — 배송 명단과 같은 판정을 쓰기 위한 입력.
  confirmedOrderIds?: ReadonlySet<string>;
  pausedOrderIds?: ReadonlySet<string>;
  // (슬롯 id, 날짜) → 그 날짜 전까지 실제로 내보낸 회차 수(관리자 확정 기준점 + 이후 출고 기록).
  //   미확정 슬롯은 null. 없으면 지금까지처럼 달력으로 회차·소진을 판정한다.
  shippedBefore?: ShippedBefore;
  // 배송일 변경(회차 1회 이동) 기록 — 예정일에서 빠지고 새 날짜에 들어간다.
  reschedules?: readonly ShipmentReschedule[];
  onReload: () => Promise<void> | void;
}) {
  const queueRef = useRef<HTMLDivElement>(null);
  const [date, setDate] = useState(todayISO());
  const [useDateFilter, setUseDateFilter] = useState(true);
  // 택배사는 로젠택배로 고정(선택 UI 없음).
  const courier: string = DEFAULT_COURIER_ID;
  const [tracking, setTracking] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // 송장 일괄 붙여넣기(엑셀에서 주문번호+송장번호).
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  // 로젠 엑셀 업로드(받는분·연락처7·운송장 → 주문 매칭).
  const [logenOpen, setLogenOpen] = useState(false);
  const [logenPreview, setLogenPreview] = useState<LogenMatchResult | null>(null);
  const [logenChecked, setLogenChecked] = useState<Record<number, string>>({}); // rowIdx → 선택 orderId
  const [logenNote, setLogenNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 검색·필터·정렬 상태.
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<"전체" | "구독" | "단품">("전체");
  const [dayFilter, setDayFilter] = useState<"전체" | DeliveryDay>("전체");
  const [statusFilter, setStatusFilter] = useState<string>("전체");
  const [sortKey, setSortKey] = useState<SortKey>("day");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  // 이번 화면에서 방금 출고 확정한 행(즉시 비활성). 서버 shippedKeys 와 합쳐 판정.
  const [justShipped, setJustShipped] = useState<Set<string>>(new Set());
  const [shippingId, setShippingId] = useState<string | null>(null);
  // 배송일 변경 — 펼친 행 키 + 입력값. 서버 RPC 가 최종 판정하고 여기선 미리 거른다.
  const [rescheduleKeyOpen, setRescheduleKeyOpen] = useState<string | null>(null);
  const [rescheduleTo, setRescheduleTo] = useState("");
  const [rescheduleNote, setRescheduleNote] = useState("");
  const [reschedulingId, setReschedulingId] = useState<string | null>(null);
  // 문자 이력·재발송 모달 대상 주문(null = 닫힘).
  const [smsOrder, setSmsOrder] = useState<DispatchOrder | null>(null);
  // 문자 이력을 연 행의 발송일 — 재발송이 그 회차를 가리키게 한다.
  const [smsShipISO, setSmsShipISO] = useState<string | undefined>(undefined);

  // 주문 → 구독 슬롯(회차·제외 판정용). 연장은 원주문을 가리키므로 order_id 로 매핑.
  const slotByOrder = useMemo(() => {
    const m = new Map<string, DispatchSlot>();
    for (const s of slots) if (s.order_id) m.set(s.order_id, s);
    return m;
  }, [slots]);

  // 로젠 미리보기에서 orderId → 주문(주문번호·받는분 표시)을 빠르게 찾기 위한 맵.
  const orderById = useMemo(() => {
    const m = new Map<string, DispatchOrder>();
    for (const o of orders) m.set(o.id, o);
    return m;
  }, [orders]);

  // 배송 명단(buildRosterForDate)과 같은 입력 맵. 부모(관리자 화면)가 넘겨주면 그대로 쓰고,
  //   없으면 이 화면에서 최소한으로 만든다 — 어느 쪽이든 판정 규칙은 하나다.
  const queueMaps = useMemo(() => {
    const slotsByOrderFallback = new Map<string, DispatchSlot[]>();
    for (const s of slots) {
      if (!s.order_id) continue;
      const arr = slotsByOrderFallback.get(s.order_id) ?? [];
      arr.push(s);
      slotsByOrderFallback.set(s.order_id, arr);
    }
    return {
      orderById,
      shippedKeys,
      slotByOrder,
      slotsByOrder: slotsByOrder ?? slotsByOrderFallback,
      slotById,
      confirmedOrderIds:
        confirmedOrderIds ??
        new Set(
          orders
            .filter((o) => (SUB_SHIPPABLE as readonly string[]).includes(o.status))
            .map((o) => o.id)
        ),
      pausedOrderIds:
        pausedOrderIds ??
        new Set(slots.filter((s) => s.paused && s.order_id).map((s) => s.order_id as string)),
      blocksBySlot,
      slotIdByOrder,
      slotIdByOrderDay,
      shippedBefore,
      reschedules,
    };
  }, [
    orders,
    slots,
    shippedKeys,
    orderById,
    slotByOrder,
    slotsByOrder,
    slotById,
    confirmedOrderIds,
    pausedOrderIds,
    blocksBySlot,
    slotIdByOrder,
    slotIdByOrderDay,
    shippedBefore,
    reschedules,
  ]);

  // 로스터가 요구하는 평면 품목 배열(주문별 묶음에서 펼친다).
  const flatItems = useMemo(() => {
    const out: DispatchItem[] = [];
    for (const arr of itemsByOrder.values()) out.push(...arr);
    return out;
  }, [itemsByOrder]);

  // 배송 대상 행 — 날짜 모드는 '기간별 배송 명단'과 완전히 같은 SSOT(lib/dispatch-queue)에서
  //   만든다. 공휴일 시프트·목장 휴무 이월·해지/정지/회차소진 제외·연장 활성 블록·요일별 분리가
  //   모두 그 안에서 처리되므로, 두 화면의 명단과 건수가 갈릴 여지가 없다.
  //   ★ 구독은 주문 상태(배송완료)로 거르지 않는다 — 한 주문이 매주 다시 나가기 때문.
  const allRows = useMemo<DispatchRow[]>(() => {
    const slices: DispatchSlice<DispatchOrder, DispatchItem>[] = useDateFilter
      ? buildDispatchSlicesForDate({
          dateISO: date,
          orders,
          items: flatItems,
          itemsByOrder,
          maps: queueMaps,
        })
      : buildDispatchSlicesAll({
          asOfISO: date,
          orders,
          itemsByOrder,
          maps: queueMaps,
        });

    return slices.map((sl) => {
      const o = sl.order;
      const q = [0, 0, 0, 0];
      for (const it of sl.items) {
        const b = productBucket(it.product_name, it.volume);
        if (b >= 0) q[b] += it.qty;
      }
      const count = q.reduce((a, b) => a + b, 0);
      const liters = Math.round(q.reduce((sum, n, i) => sum + n * BUCKET_ML[i], 0) / 100) / 10;
      const isOnce = o.order_type === "단품";
      return {
        key: `${o.id}|${sl.shipISO}|${sl.day ?? ""}`,
        o,
        items: sl.items,
        carriedOver: sl.carriedOver,
        overPaidRounds: sl.overPaidRounds,
        shippedRounds: sl.shippedRounds,
        q,
        count,
        liters,
        dayKey: sl.day,
        dayLabel: sl.day ? DELIVERY_DAY_LABEL[sl.day] : isOnce ? "단품" : "",
        round: sl.round,
        total: isOnce ? 1 : sl.total,
        remaining: sl.remaining,
        period: sl.period,
        shipISO: sl.shipISO,
        scheduledISO: sl.scheduledISO,
        rescheduled: sl.rescheduled,
        region: `${o.ship_postcode ?? ""} ${o.ship_address} ${o.ship_address_detail ?? ""}`.trim(),
      };
    });
  }, [useDateFilter, date, orders, flatItems, itemsByOrder, queueMaps]);

  // 4개 칸(우유180/750·요거트180/500)에 매핑되지 않는 제품 — 수량·총합·발송명단에서
  //   조용히 빠지므로 화면에 경고해 관리자가 분류 누락을 알아차리게 한다.
  //   집계 대상은 실제 시트에 오른 행의 품목 = 화면 합계와 같은 모집단.
  const unmappedKeys = useMemo(
    () => findUnmappedKeys(allRows.flatMap((r) => r.items)),
    [allRows]
  );

  // 날짜 → 검색 → 구분/요일/상태 필터 → 정렬. 모든 컬럼 정렬 가능.
  const queue = useMemo<DispatchRow[]>(() => {
    const ql = query.trim().toLowerCase();
    const dayIdx = (d: DeliveryDay | null) => (d ? DELIVERY_DAYS.indexOf(d) : 99);
    // 날짜 판정은 이미 allRows(SSOT)에서 끝났다 — 여기선 화면 필터만 건다.
    const filtered = allRows.filter((r) => {
      const o = r.o;
      if (typeFilter !== "전체" && o.order_type !== typeFilter) return false;
      if (dayFilter !== "전체" && r.dayKey !== dayFilter) return false;
      if (statusFilter !== "전체" && o.status !== statusFilter) return false;
      if (ql) {
        const hay = `${o.ship_name} ${o.ship_phone} ${o.order_no} ${r.region}`.toLowerCase();
        if (!hay.includes(ql)) return false;
      }
      return true;
    });
    const dir = sortDir === "asc" ? 1 : -1;
    const cmp = (a: DispatchRow, b: DispatchRow): number => {
      switch (sortKey) {
        case "name":
          return a.o.ship_name.localeCompare(b.o.ship_name, "ko") * dir;
        case "type":
          return a.o.order_type.localeCompare(b.o.order_type, "ko") * dir;
        case "day":
          return (dayIdx(a.dayKey) - dayIdx(b.dayKey) || a.round - b.round) * dir;
        case "status":
          return (STATUS_FILTERS.indexOf(a.o.status) - STATUS_FILTERS.indexOf(b.o.status)) * dir;
        case "region":
          return a.region.localeCompare(b.region, "ko") * dir;
        case "count":
          return (a.count - b.count) * dir;
        case "round":
          return (a.round - b.round) * dir;
        default:
          return 0;
      }
    };
    return [...filtered].sort(cmp);
  }, [allRows, query, typeFilter, dayFilter, statusFilter, sortKey, sortDir]);

  // 현재 목록의 제품별 합계(개수·L량) — 화면 요약 + 엑셀 합계행 공용.
  const totals = useMemo(() => {
    const q = [0, 0, 0, 0];
    for (const r of queue) for (let i = 0; i < 4; i++) q[i] += r.q[i];
    const liters = q.map((n, i) => Math.round((n * BUCKET_ML[i]) / 100) / 10);
    const litersTotal = Math.round(liters.reduce((a, b) => a + b, 0) * 10) / 10;
    const count = q.reduce((a, b) => a + b, 0);
    return { q, liters, litersTotal, count };
  }, [queue]);

  // 결제 회차를 넘긴 행 — 상단 경고 + 발송 차단 대상.
  const overPaidRows = useMemo(() => allRows.filter((r) => r.overPaidRounds), [allRows]);

  const allSelected = queue.length > 0 && queue.every((r) => selected.has(r.key));

  // 발송 진척도 — 선택 날짜의 배송 대상(필터 무관) 중 출고완료/미발송 집계.
  //   회차 단위 출고 이력(shipment_log 기반 isShipped)으로 '오늘 얼마나 보냈나'를 한눈에.
  const dayProgress = useMemo(() => {
    let shipped = 0;
    for (const r of allRows) if (isShipped(r)) shipped += 1;
    return { total: allRows.length, shipped, pending: allRows.length - shipped };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allRows, shippedKeys, justShipped]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(queue.map((r) => r.key)));
  }

  // 행(회차) 단위 송장값. 운영자가 이번 화면에서 입력한 값이 최우선(빈칸으로 지운 것도 존중).
  //   저장된 o.tracking_no 는 '이 회차'가 실제 출고된 경우에만 노출한다 — 구독은 같은 주문 행을
  //   회차마다 재출고하므로, 아직 출고 안 한 다음 회차에 직전 회차 송장이 남아 보이면 운영자가
  //   그대로 재발송해 오배송이 된다(이전 송장 = 이전 배송 추적). 미출고 회차는 반드시 빈칸.
  function trackingOf(r: DispatchRow): string {
    const typed = tracking[r.key];
    if (typed != null) return typed;
    // 시스템이 메운 회차는 주문 행을 건드리지 않았다 — 거기 남은 송장은 '직전 회차'의 것이다.
    if (autoRecordedKeys.has(shipKey(r))) return "";
    return isShipped(r) ? (r.o.tracking_no ?? "") : "";
  }

  // 붙여넣은 '주문번호+송장번호'를 파싱·매칭해 각 행 송장칸을 자동으로 채운다.
  //   매칭된 행은 자동 선택까지 해, 운영자가 바로 '선택 발송'으로 넘어갈 수 있다.
  function applyTrackingPaste() {
    const parsed = parseTrackingPaste(pasteText);
    const idByOrderNo = new Map(allRows.map((r) => [r.o.order_no, r.key]));
    const { matched, unmatched } = matchTracking(parsed, new Set(idByOrderNo.keys()));
    if (matched.length === 0) {
      setPasteNote(
        parsed.length === 0
          ? "인식된 행이 없습니다. '주문번호[탭]송장번호' 형식인지 확인하세요."
          : `매칭된 주문이 없습니다. 미매칭 ${unmatched.length}건.`
      );
      return;
    }
    setTracking((prev) => {
      const next = { ...prev };
      for (const m of matched) {
        const id = idByOrderNo.get(m.orderNo);
        if (id) next[id] = m.tracking;
      }
      return next;
    });
    setSelected((prev) => {
      const next = new Set(prev);
      for (const m of matched) {
        const id = idByOrderNo.get(m.orderNo);
        if (id) next.add(id);
      }
      return next;
    });
    const tail = unmatched.length
      ? ` · 미매칭 ${unmatched.length}건: ${unmatched.slice(0, 5).join(", ")}${unmatched.length > 5 ? " 외" : ""}`
      : "";
    setPasteNote(`${matched.length}건 채움·선택됨${tail}`);
  }

  // 로젠 엑셀 파일을 읽어 운송장↔주문 매칭 미리보기를 만든다(xlsx 동적 import 로 메인 번들·SSR 제외).
  async function onLogenFile(file: File) {
    setLogenNote(null);
    try {
      const XLSX = await import("xlsx");
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, raw: false, defval: "" });
      const parsed = logenExcel.parseLogenSheet(rows as string[][]);
      if (parsed.length === 0) {
        setLogenNote("로젠 엑셀에서 인식된 행이 없습니다(헤더/시트 확인).");
        setLogenPreview(null);
        return;
      }
      // 구독은 같은 주문 행을 회차마다 재출고하므로 o.tracking_no 엔 직전 회차 송장이 남는다.
      //   원본을 그대로 넘기면 이번 회차가 '이미채움'으로 잘못 분류돼 새 송장이 자동입력되지 않는다.
      //   → 회차 단위 유효 송장(미출고 회차는 빈값)으로 치환해 매칭한다.
      const res = matchLogen(
        parsed,
        allRows.map((r) => ({
          id: r.key,
          order_no: r.o.order_no,
          ship_name: r.o.ship_name,
          ship_phone: r.o.ship_phone,
          tracking_no: trackingOf(r) || null,
        }))
      );
      setLogenPreview(res);
      const init: Record<number, string> = {};
      for (const m of res.matched) if (m.confidence === "high") init[m.rowIdx] = m.orderId;
      setLogenChecked(init);
      setLogenNote(
        `매칭 ${res.matched.length} · 검토 ${res.matched.filter((m) => m.confidence === "review").length} · 모호 ${res.ambiguous.length} · 이미채움 ${res.alreadyFilled.length} · 미일치 ${res.unmatched.length}`
      );
    } catch (e) {
      console.error("로젠 엑셀 처리 실패:", e);
      setLogenPreview(null);
      setLogenNote("엑셀을 읽지 못했습니다. 로젠 주문실적조회 .xlsx 파일이 맞는지 확인하세요.");
    }
  }

  // 선택분(rowIdx→orderId)을 각 주문 송장칸에 채우고 자동 선택한다.
  //   한 주문에 두 행이 겹치면 덮어쓰기 사고를 막기 위해 멈춘다. 택배사도 로젠으로 맞춘다.
  function applyLogen() {
    const picks = Object.entries(logenChecked).filter(([, id]) => id); // [rowIdxStr, orderId]
    if (picks.length === 0) return;
    const perOrder = new Map<string, number>();
    for (const [, id] of picks) perOrder.set(id, (perOrder.get(id) ?? 0) + 1);
    const dup = [...perOrder].filter(([, n]) => n > 1).map(([id]) => id);
    if (dup.length > 0) {
      setLogenNote(`같은 주문에 송장이 2건 이상 선택됨(${dup.join(", ")}). 행을 1건씩만 선택하세요.`);
      return;
    }
    // 모호 행 후보엔 이미 송장이 있는 주문도 섞일 수 있다(lib 가 already-filled 보다 먼저 분류).
    //   기존 송장을 덮어쓰면 오발송이 되므로, 그런 선택이 있으면 전체 적용을 멈춘다.
    //   판정은 회차 단위 유효 송장(trackingOf)으로 한다 — 구독 다음 회차는 이전 회차 송장이
    //   주문에 남아 있어도 '아직 미채움'이어야 새 송장을 받을 수 있다.
    const rowById = new Map(allRows.map((r) => [r.key, r]));
    const filled = [...new Set(picks.map(([, id]) => id))].filter((id) => {
      const row = rowById.get(id);
      return row ? trackingOf(row).trim() !== "" : false;
    });
    if (filled.length > 0) {
      setLogenNote(`이미 송장이 있는 주문이 선택됨(${filled.join(", ")}). 해제 후 다시 시도하세요.`);
      return;
    }
    // 송장값이 실제로 잡힌 행만 채움·선택 대상으로 확정(빈 채움/무근거 선택 방지).
    const trackByRow = new Map((logenPreview?.matched ?? []).map((m) => [m.rowIdx, m.tracking]));
    const ambByRow = new Map((logenPreview?.ambiguous ?? []).map((a) => [a.rowIdx, a.tracking]));
    const resolved = picks
      .map(([idxStr, id]) => ({ id, t: trackByRow.get(Number(idxStr)) ?? ambByRow.get(Number(idxStr)) }))
      .filter((p): p is { id: string; t: string } => Boolean(p.t));
    setTracking((prev) => {
      const next = { ...prev };
      for (const { id, t } of resolved) next[id] = t;
      return next;
    });
    setSelected((prev) => {
      const next = new Set(prev);
      for (const { id } of resolved) next.add(id);
      return next;
    });
    setLogenNote(`${resolved.length}건 채움·선택됨. 상단에서 '선택 발송' 진행.`);
  }

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir("asc");
    }
  }

  function receiptStatus(o: DispatchOrder): string {
    if (o.cash_receipt_issued) return "발행완료";
    if (o.cash_receipt_type && o.cash_receipt_type !== "발행안함") return "발행필요";
    return "";
  }

  // 배송 행 = (주문, 발송일) 단위. 재고 차감·이중차감 판정의 키.
  // 이 회차가 실제로 나간 시각(없으면 예정 발송일). 지난 배송 안내 차단 판정의 기준 —
  //   서버 /api/notify 와 같은 값을 보고 판단해, 화면에 안내한 건수와 실제 발송이 어긋나지 않는다.
  function dispatchedAtOf(r: DispatchRow): string | null {
    return shippedKeys.get(shipKey(r)) ?? r.shipISO;
  }

  function shipKey(r: DispatchRow): string {
    return `${r.o.id}|${r.shipISO}`;
  }

  function isShipped(r: DispatchRow): boolean {
    const k = shipKey(r);
    return shippedKeys.has(k) || justShipped.has(k);
  }

  function isDelivered(r: DispatchRow): boolean {
    return deliveredKeys.has(shipKey(r));
  }

  // 지금 보고 있는 명단이 지난 날짜인가 — 그렇다면 여기서 누르는 출고는 전부 '기록 정리'다.
  const sheetIsPast = useDateFilter && date < todayISO();

  // 이 행의 출고에 발송 문자를 보낼 것인가(lib/notice-freshness shouldSendShippedNotice).
  //   ★ 회장님 지시(2026-12-02): "지난 거 정리한다고 출고 버튼 누르면 문자 보내지 마라."
  //     그날 지난 날짜 명단에서 빠진 기록을 채우다 발송 문자 11건이 나갔다.
  //   false 면 문자 요청 자체를 하지 않는다. 정기 회차는 서버(/api/notify)도 같은 규칙으로 막는다.
  function shippedNoticeGoes(r: DispatchRow): boolean {
    return shouldSendShippedNotice({
      orderType: r.o.order_type,
      shipISO: r.shipISO,
      sheetDateISO: useDateFilter ? date : null,
      todayISO: todayISO(),
    });
  }
  function deliveredNoticeGoes(r: DispatchRow): boolean {
    // 이미 도착 확인한 회차에는 다시 보내지 않는다 — 같은 명단을 두 번 '배송완료'로 돌리면
    //   (남은 건을 마저 닫으려고) 먼저 닫은 손님에게 완료 문자가 한 번 더 나갔다.
    if (isDelivered(r)) return false;
    // 출고 기록이 없는 정기 회차는 서버가 어차피 보내지 않는다(그 회차의 출고 시각을 모른다) —
    //   확인창의 건수가 실제와 어긋나지 않게 여기서도 뺀다.
    if (r.o.order_type === "구독" && !isShipped(r)) return false;
    if (!isNoticeFresh(dispatchedAtOf(r), todayISO())) return false;
    return r.o.order_type !== "구독" || isRoundNoticeFresh("delivered", r.shipISO, todayISO());
  }

  // 출고·발송 → 그 발송일분 재고 차감(stock_ship_out, 주차당 1회·서버 보장) +
  //   송장·택배사·발송일 기록 + '배송중' 전환 + 발송 문자(새 전환 건만).
  //   재고 차감이 먼저라 주문 갱신이 실패해도 재시도 시 이중차감 없이 송장만 다시 반영된다.
  async function shipOut(r: DispatchRow) {
    const o = r.o;
    // 과배송 최종 방어선 — 결제 회차만큼 이미 나간 구독은 출고를 막는다(회차 모델 오차 무관).
    if (r.overPaidRounds) {
      setError(
        `${o.ship_name}: 결제한 ${r.total}회를 이미 모두 보냈습니다(발송 이력 ${r.shippedRounds}회). ` +
          `연장 결제가 확인된 건이면 '연장' 처리를 먼저 하세요.`
      );
      return;
    }
    const decision = decideShipOut({
      status: o.status,
      shipped_at: o.shipped_at,
      courier,
      trackingNo: trackingOf(r),
      shipISO: r.shipISO,
      alreadyShipped: isShipped(r),
    });
    // 송장번호는 선택이다 — 없어도 출고·발송으로 처리한다.
    //   예전엔 여기서 막았는데, 목장은 로젠 프로그램에서 송장을 뽑고 쇼핑몰에 또 넣는
    //   이중 입력이라 현장에서 그 입력이 빠지면 stockShipOut 까지 건너뛰어 출고가 통째로
    //   기록되지 않았다. 실제로 나간 회차가 '안 보낸 회차'로 남아 회차가 증발했다.
    //   송장은 나중에 '출고됨' 행의 송장 저장 버튼으로 채우면 그때 주문에 반영된다.
    const k = shipKey(r);
    setShippingId(k);
    setError(null);
    try {
      await stockShipOut(o.id, r.shipISO);
      const sb = getSupabase();
      const { error } = await sb.from("orders").update(decision.patch).eq("id", o.id);
      if (error) throw error;
      // 회차별 배송 레코드(shipment_log)에도 그 회차를 기록 — 회차 이력·고객 추적의 권위값.
      //   송장이 없으면 null 로 남고, 나중에 채우면 그 행이 갱신된다.
      await recordShipmentTracking(o.id, r.shipISO, decision.patch.courier, decision.patch.tracking_no);
      // 지난 날짜의 출고는 기록만 남긴다 — 문자 요청을 하지 않는다.
      if (decision.notifyShipped && shippedNoticeGoes(r)) {
        void notify({ kind: "shipped", orderId: o.id, shipDate: r.shipISO });
      }
      setJustShipped((prev) => new Set(prev).add(k));
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "출고 처리 실패");
    } finally {
      setShippingId(null);
    }
  }

  // 자동 출고 기록 취소 — 출고 버튼이 눌리지 않아 시스템이 메운 회차가 실제로는 안 나간 경우.
  //   그 회차는 다시 '미출고'가 되고(회차 수도 하나 줄어든다), 시스템은 다시 메우지 않는다.
  //   사람이 누른 출고·송장이 붙은 회차는 서버가 거부한다.
  async function undoAuto(r: DispatchRow) {
    const o = r.o;
    if (
      !window.confirm(
        `${o.ship_name} 님의 ${r.shipISO} 자동 출고 기록을 취소할까요?\n` +
          `실제로 보내지 않은 회차일 때만 취소하세요. 취소하면 이 회차는 '미출고'로 돌아가고 ` +
          `받은 회차 수가 하나 줄어듭니다.`
      )
    ) {
      return;
    }
    const k = shipKey(r);
    setShippingId(k);
    setError(null);
    try {
      await undoAutoShipment(o.id, r.shipISO);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "자동 출고 기록 취소 실패");
    } finally {
      setShippingId(null);
    }
  }

  // 이미 출고된(재고 차감 완료) 행에 송장을 뒤늦게 저장 — 재고는 다시 빼지 않고 주문만 갱신한다.
  //   '출고는 됐는데 송장이 비어 입금확인에 묶인' 건을 그 자리에서 배송중으로 전환 + 발송 문자.
  async function saveTrackingShipped(r: DispatchRow) {
    const o = r.o;
    const decision = decideShipOut({
      status: o.status,
      shipped_at: o.shipped_at,
      courier,
      trackingNo: trackingOf(r),
      shipISO: r.shipISO,
      alreadyShipped: isShipped(r),
    });
    // 이 버튼은 '송장을 채우는' 동작이다 — 빈칸이면 할 일이 없으니 그대로 둔다.
    //   (출고 자체는 송장 없이도 이미 기록돼 있다.)
    if (!decision.hasTracking) {
      setError(`${o.ship_name}: 송장번호를 입력해 주세요.`);
      return;
    }
    const k = shipKey(r);
    setShippingId(k);
    setError(null);
    try {
      const sb = getSupabase();
      const { error } = await sb.from("orders").update(decision.patch).eq("id", o.id);
      if (error) throw error;
      await recordShipmentTracking(o.id, r.shipISO, decision.patch.courier, decision.patch.tracking_no);
      // 지난 날짜의 송장 저장도 기록 정리다 — 문자 요청을 하지 않는다.
      if (decision.notifyShipped && shippedNoticeGoes(r)) {
        void notify({ kind: "shipped", orderId: o.id, shipDate: r.shipISO });
      }
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "송장 저장 실패");
    } finally {
      setShippingId(null);
    }
  }

  // ── 배송일 변경(회차 1회 이동) ──────────────────────────────────────────
  //   정기: shipment_reschedules 에 (주문·요일·예정일 → 새 날짜)를 기록한다. 요일·앵커·회차는
  //        그대로고, 명단·시트·전날 예고가 새 날짜를 따른다. 서버 RPC 가 ±6일·평일·휴무·기출고를
  //        최종 판정한다(여기선 같은 규칙으로 미리 거른다).
  //   단품: 주문 1건 = 발송 1회라 orders.ship_date 를 바꾸면 끝이다.
  function rescheduleOf(r: DispatchRow): ShipmentReschedule | undefined {
    if (!r.dayKey) return undefined;
    return reschedules.find(
      (x) => x.order_id === r.o.id && x.delivery_day === r.dayKey && x.from_date === r.scheduledISO
    );
  }

  function openReschedule(r: DispatchRow) {
    setRescheduleKeyOpen(r.key);
    setRescheduleTo(r.shipISO);
    setRescheduleNote("");
    setError(null);
  }

  async function submitReschedule(r: DispatchRow) {
    const o = r.o;
    const to = rescheduleTo;
    const isOnce = o.order_type === "단품";
    if (isOnce) {
      // 단품은 ±6일 제한이 없다 — 날짜 형식·평일만 본다(공휴일 미루기는 발송 때 규칙대로).
      const d = new Date(`${to}T00:00:00`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(to) || Number.isNaN(d.getTime())) {
        setError("날짜를 선택해 주세요.");
        return;
      }
      if (to === r.shipISO) {
        setError("같은 날짜입니다.");
        return;
      }
      if (d.getDay() === 0 || d.getDay() === 6) {
        setError("주말에는 발송할 수 없습니다.");
        return;
      }
    } else {
      const chk = checkRescheduleTarget(r.scheduledISO, to);
      if (!chk.ok) {
        setError(`${o.ship_name}: ${chk.reason}`);
        return;
      }
      if (!r.dayKey) {
        setError(`${o.ship_name}: 배송 요일을 알 수 없어 날짜를 옮길 수 없습니다.`);
        return;
      }
    }
    setReschedulingId(r.key);
    setError(null);
    try {
      if (isOnce) {
        const sb = getSupabase();
        const { error } = await sb.from("orders").update({ ship_date: to }).eq("id", o.id);
        if (error) throw error;
      } else {
        await rescheduleShipment({
          orderId: o.id,
          deliveryDay: r.dayKey as string,
          fromISO: r.scheduledISO,
          toISO: to,
          note: rescheduleNote,
        });
      }
      setRescheduleKeyOpen(null);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "배송일 변경 실패");
    } finally {
      setReschedulingId(null);
    }
  }

  async function undoReschedule(x: ShipmentReschedule, label: string) {
    if (x.id == null) return;
    if (!window.confirm(`${label}: 배송일 변경을 취소하고 원래 날짜(${formatShortDate(x.from_date)})로 되돌릴까요?`)) {
      return;
    }
    setReschedulingId(`undo:${x.id}`);
    setError(null);
    try {
      await cancelReschedule(x.id);
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "배송일 변경 취소 실패");
    } finally {
      setReschedulingId(null);
    }
  }

  // 선택 날짜에서 다른 날로 옮겨 나간 회차 — 명단에서 '사라진' 이유를 담당자가 바로 보게 한다.
  const movedAwayFromDate = useMemo(() => {
    if (!useDateFilter) return [] as { x: ShipmentReschedule; name: string }[];
    return reschedules
      .filter((x) => x.from_date === date)
      .map((x) => ({ x, name: orderById.get(x.order_id)?.ship_name ?? x.order_id }));
  }, [reschedules, date, useDateFilter, orderById]);

  // 배송 담당자용 발송 명단 엑셀 — 회차별 발송일 칸 + 제품 수량 + 총개수/총 L량 합계(빠뜨림 방지).
  async function exportDispatchCsv() {
    const header = [
      "유입", "이름", "보낸이(선물)", "연락처", "우편번호", "주소", "상세주소", "최근주문",
      "구분", "배송요일", "회차", "남은회차", "발송일",
      ...BUCKET_LABEL, "택배사", "송장번호", "소득공발행", "상태",
    ];
    const rows: string[][] = [header];
    for (const r of queue) {
      const o = r.o;
      const courierName = courierLabel(o.courier);
      const isOnce = o.order_type === "단품";
      // 회차/총회차 — 연장(8·12주) 구독도 5회차+ 가 정확히 출력된다.
      //   "회"를 붙여 화면 표기와 맞추고, 엑셀이 "2/8"을 날짜로 자동변환하는 것도 막는다.
      const roundCell = isOnce ? "단품" : roundLabel(r);
      const remainCell = !isOnce && r.total > 0 ? String(r.remaining) : "";
      rows.push([
        "", // 유입경로 — 현재 미수집(담당자 기입용)
        o.ship_name,
        giftSenderCsv(o.is_gift, o.gifter_name),
        o.ship_phone ?? "",
        o.ship_postcode ?? "",
        o.ship_address,
        o.ship_address_detail ?? "",
        o.created_at?.slice(0, 10) ?? "",
        isOnce ? "단품" : "구독",
        r.dayLabel,
        roundCell,
        remainCell,
        r.shipISO,
        r.q[0] ? String(r.q[0]) : "",
        r.q[1] ? String(r.q[1]) : "",
        r.q[2] ? String(r.q[2]) : "",
        r.q[3] ? String(r.q[3]) : "",
        courierName,
        trackingOf(r),
        receiptStatus(o),
        o.status,
      ]);
    }
    // 합계: 총 개수 + 총 L량. 제품 칸 위치를 헤더에서 도출해 한 칸 밀림을 막는다.
    const firstBucketIndex = header.indexOf(BUCKET_LABEL[0]);
    rows.push(
      buildTotalsRow({
        label: "총 개수",
        width: header.length,
        firstBucketIndex,
        buckets: totals.q.map((n) => String(n)),
        grandTotal: `${queue.length}건`,
      })
    );
    rows.push(
      buildTotalsRow({
        label: "총 L량",
        width: header.length,
        firstBucketIndex,
        buckets: totals.liters.map((n) => `${n}L`),
        grandTotal: `${totals.litersTotal}L`,
      })
    );
    const tag = useDateFilter ? date : "전체";
    await downloadXlsx(`발송명단_${tag}.xlsx`, rows, "발송명단");
  }

  // 선택분 일괄 발송: 미출고 선택 건을 출고·배송중 전환 + 발송일·택배사 기록 + 알림.
  //   송장번호는 필수가 아니다(행 출고와 같은 규칙) — 로젠 엑셀로 채워진 값이 있으면 함께 저장된다.
  async function bulkShip() {
    const overPaid = queue.filter((r) => selected.has(r.key) && r.overPaidRounds);
    if (overPaid.length > 0) {
      // 과배송 최종 방어선 — 한 건이라도 섞여 있으면 일괄 발송 자체를 멈춘다.
      setError(
        `결제 회차를 이미 다 보낸 구독 ${overPaid.length}건이 선택돼 있습니다` +
          `(${overPaid.slice(0, 3).map((r) => r.o.ship_name).join(", ")}${overPaid.length > 3 ? " 외" : ""}). ` +
          `선택을 해제하거나 연장 처리를 먼저 하세요.`
      );
      return;
    }
    const targets = queue.filter((r) => selected.has(r.key) && !isShipped(r));
    if (targets.length === 0) {
      setError("발송할 미출고 선택 주문이 없습니다(이미 출고된 건은 건너뜁니다).");
      return;
    }
    // 실수 방지: 일괄 발송은 고객에게 문자가 나가므로 건수를 확인받는다.
    //   지난 날짜의 출고는 문자 없이 기록만 남는다 — 그 건수도 함께 알린다.
    const smsCount = targets.filter((r) => shippedNoticeGoes(r)).length;
    const silentCount = targets.length - smsCount;
    const silentNote =
      silentCount > 0
        ? `\n(지난 날짜 ${silentCount}건은 문자 없이 기록만 남깁니다)`
        : "";
    if (
      !window.confirm(
        `${targets.length}건을 '배송중'으로 처리합니다.\n발송 문자: ${smsCount}건${silentNote}\n계속할까요?`
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const sb = getSupabase();
      // 행 출고와 완전히 동일하게: 재고차감(stock_ship_out, 회차당 1회·서버 멱등) +
      //   주문 갱신 + 회차 송장 기록(shipment_log)까지 일괄로 수행한다. 선택 발송도 '출고'로
      //   보고 재고·회차 이력을 정확히 남겨, 행 출고와 결과가 갈리지 않게 한다.
      const results = await Promise.all(
        targets.map(async (r) => {
          const o = r.o;
          const decision = decideShipOut({
            status: o.status,
            shipped_at: o.shipped_at,
            courier,
            trackingNo: trackingOf(r),
            shipISO: r.shipISO,
            alreadyShipped: isShipped(r),
          });
          try {
            await stockShipOut(o.id, r.shipISO); // 이미 출고된 회차면 서버가 'already' → 이중차감 없음
            const { error } = await sb.from("orders").update(decision.patch).eq("id", o.id);
            if (error) throw error;
            await recordShipmentTracking(o.id, r.shipISO, decision.patch.courier, decision.patch.tracking_no);
            return {
              o,
              decision,
              shipISO: r.shipISO,
              sms: shippedNoticeGoes(r), // 지난 날짜의 출고는 기록만 — 문자 요청을 하지 않는다
              error: null as { message?: string } | null,
            };
          } catch (e) {
            return {
              o,
              decision,
              shipISO: r.shipISO,
              sms: false,
              error: { message: e instanceof Error ? e.message : "처리 실패" },
            };
          }
        })
      );
      // 업데이트 성공 + 새로 '배송중'으로 전환된 건에만 발송 문자를 보낸다.
      //   (조용한 실패 시 오발송 방지 / 이미 배송중인 건 중복 발송 방지)
      for (const { o, decision, shipISO, error, sms } of results) {
        if (!error && decision.notifyShipped && sms) {
          void notify({ kind: "shipped", orderId: o.id, shipDate: shipISO });
        }
      }
      setSelected(new Set());
      const failed = results.filter((r) => r.error);
      if (failed.length) {
        setError(`${failed.length}건 발송 처리 실패: ${failed[0].error?.message ?? "알 수 없는 오류"}`);
      }
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "일괄 발송 처리 실패");
    } finally {
      setBusy(false);
    }
  }

  // 선택분 상태 일괄 전환(배송준비 / 배송완료).
  async function bulkStatus(status: string) {
    const rows = queue.filter((r) => selected.has(r.key));
    const targets = rows.map((r) => r.o);
    if (targets.length === 0) {
      setError("선택된 주문이 없습니다.");
      return;
    }
    // 실수 방지: 일괄 상태 변경 건수를 확인받는다. 배송완료는 '문자가 나갈 건수'까지 함께 —
    //   지난 회차 정리(백필)로 몇 주 전 배송에 완료 문자가 무더기로 나가던 사고를 막는다.
    const notifyCount =
      status === "배송완료"
        ? rows.filter((r) => deliveredNoticeGoes(r)).length
        : 0;
    const notifyNote =
      status === "배송완료"
        ? `\n배송 완료 안내 문자: ${notifyCount}건 (최근 발송분만 — 나머지 ${targets.length - notifyCount}건은 문자 없이 기록만)`
        : "";
    if (!window.confirm(`선택 ${targets.length}건을 '${status}'(으)로 변경할까요?${notifyNote}`)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const sb = getSupabase();
      const results = await Promise.all(
        targets.map((o) =>
          sb.from("orders").update({ status }).eq("id", o.id).then(({ error }) => ({ o, error }))
        )
      );
      // 배송완료로 전환된 건은 회차별 도착시각(shipment_log.delivered_at)을 기록하고
      //   고객에게 배송 완료 안내 발송(업데이트 성공분만). delivered_at 으로 고객 '내 배송
      //   현황'의 배송완료 표시가 켜진다. (이미 도착 확인한 회차에는 다시 보내지 않는다 — deliveredNoticeGoes)
      if (status === "배송완료") {
        await Promise.all(
          rows.map(async (r, i) => {
            if (results[i].error) return;
            // 회차별 도착 기록은 best-effort — 실패해도 상태 전환·문자는 유지.
            try {
              await markShipmentDelivered(r.o.id, r.shipISO);
            } catch (e) {
              console.error(`배송완료 기록 실패 ${r.o.order_no}:`, e);
            }
            // 오래전 발송분의 일괄 정리는 문자 없이 상태만 기록한다(행 단위 도착확인이 있던 때와 같은 규칙).
            if (deliveredNoticeGoes(r)) {
              void notify({ kind: "delivered", orderId: r.o.id, shipDate: r.shipISO });
            }
          })
        );
      }
      setSelected(new Set());
      const failed = results.filter((r) => r.error);
      if (failed.length) {
        setError(`${failed.length}건 상태 전환 실패: ${failed[0].error?.message ?? "알 수 없는 오류"}`);
      }
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "상태 전환 실패");
    } finally {
      setBusy(false);
    }
  }

  // 정렬 가능한 헤더 셀.
  function sortTh(k: SortKey, label: string, extra = "") {
    const active = sortKey === k;
    return (
      <th
        onClick={() => toggleSort(k)}
        className={`cursor-pointer select-none py-2.5 pr-3 font-medium transition-colors hover:text-ink ${active ? "text-ink" : ""} ${extra}`}
      >
        {label}
        <span className="text-gold-deep">{active ? (sortDir === "asc" ? " ▲" : " ▼") : ""}</span>
      </th>
    );
  }

  return (
    <section className="mt-8">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-serif-kr text-lg text-ink">배송 일괄처리</h2>
        <div className="flex items-center gap-3 no-print">
          <span className="text-[12.5px] text-mute">
            배송 대상 {queue.length}건 · 선택 {selected.size}건
          </span>
          {queue.length > 0 && (
            <button
              type="button"
              onClick={exportDispatchCsv}
              className="rounded-full border border-gold/50 bg-gold/10 px-3.5 py-1.5 text-[13px] font-semibold text-gold-deep transition-colors hover:bg-gold/20"
            >
              📋 발송 명단 엑셀
            </button>
          )}
        </div>
      </div>

      {/* 검색 + 필터 */}
      <div className="mt-4 flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-paper p-3 no-print">
        <label className="flex items-center gap-1.5 text-[13px] text-ink-soft">
          <input
            type="checkbox"
            checked={useDateFilter}
            onChange={(e) => setUseDateFilter(e.target.checked)}
          />
          날짜
        </label>
        <input
          type="date"
          value={date}
          disabled={!useDateFilter}
          onChange={(e) => setDate(e.target.value)}
          className="rounded-lg border border-line bg-cream px-2.5 py-1.5 text-[13px] text-ink disabled:opacity-40"
        />
        <span className="mx-1 h-5 w-px bg-line" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="이름·연락처·주소·주문번호 검색"
          className="min-w-[200px] flex-1 rounded-lg border border-line bg-cream px-3 py-1.5 text-[13px] text-ink outline-none focus:border-gold"
        />
        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as typeof typeFilter)}
          className="rounded-lg border border-line bg-cream px-2.5 py-1.5 text-[13px] text-ink"
        >
          <option value="전체">구분 전체</option>
          <option value="구독">구독</option>
          <option value="단품">단품</option>
        </select>
        <select
          value={dayFilter}
          onChange={(e) => setDayFilter(e.target.value as typeof dayFilter)}
          className="rounded-lg border border-line bg-cream px-2.5 py-1.5 text-[13px] text-ink"
        >
          <option value="전체">요일 전체</option>
          {DELIVERY_DAYS.map((d) => (
            <option key={d} value={d}>
              {DELIVERY_DAY_LABEL[d]}
            </option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-lg border border-line bg-cream px-2.5 py-1.5 text-[13px] text-ink"
        >
          <option value="전체">상태 전체</option>
          {STATUS_FILTERS.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </div>

      {/* 지난 날짜 명단 안내 — 여기서 누르는 출고는 '기록 정리'다. 문자도, 확정된 회차도 바뀌지 않는다. */}
      {sheetIsPast && (
        <div
          role="note"
          className="mt-2 rounded-2xl border border-gold/50 bg-gold/10 px-4 py-2.5 text-[13px] leading-relaxed text-ink no-print"
        >
          <span className="font-semibold">지난 날짜({date}) 명단입니다.</span> 여기서 출고를 눌러도
          손님께 발송 문자는 가지 않고 기록만 남습니다. 회차를 확정한 구독은 지난 날짜 기록을
          채워도 회차가 달라지지 않습니다 — 끝난 구독이 명단에 보이면 ‘회원·구독’ 탭의
          ‘회차 확정’에서 바로잡아 주세요.
        </div>
      )}

      {/* 발송 진척도 — 선택 날짜 배송 대상의 출고완료/미발송 한눈 요약 */}
      {useDateFilter && dayProgress.total > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-2xl border border-line bg-paper px-4 py-2.5 text-[13px] no-print">
          <span className="font-medium text-ink">발송 진척도</span>
          <span className="text-mute">
            총 <span className="tabular-nums font-semibold text-ink">{dayProgress.total}</span>건
          </span>
          <span className="text-emerald-700">
            발송완료 <span className="tabular-nums font-semibold">{dayProgress.shipped}</span>
          </span>
          <span className={dayProgress.pending > 0 ? "text-gold-deep" : "text-mute"}>
            미발송 <span className="tabular-nums font-semibold">{dayProgress.pending}</span>
          </span>
          <span className="ml-auto h-2 w-32 overflow-hidden rounded-full bg-line/60" aria-hidden>
            <span
              className="block h-full rounded-full bg-emerald-500 transition-[width]"
              style={{ width: `${Math.round((dayProgress.shipped / dayProgress.total) * 100)}%` }}
            />
          </span>
        </div>
      )}

      {/* 일괄 도구 */}
      <div className="mt-2 flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-paper p-3 no-print">
        <span className="text-[13px] text-ink-soft">택배사</span>
        <span className="rounded-lg border border-line bg-cream px-2.5 py-1.5 text-[13px] text-ink">
          {courierLabel(courier)}
        </span>
        <button
          onClick={bulkShip}
          disabled={busy || selected.size === 0}
          className="rounded-lg bg-ink px-3 py-1.5 text-[13px] text-cream transition-colors hover:bg-gold-deep disabled:opacity-30"
        >
          선택 발송(배송중)
        </button>
        <button
          onClick={() => bulkStatus("배송준비")}
          disabled={busy || selected.size === 0}
          className="rounded-lg border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors enabled:hover:border-gold enabled:hover:text-gold disabled:opacity-30"
        >
          배송준비
        </button>
        <button
          onClick={() => bulkStatus("배송완료")}
          disabled={busy || selected.size === 0}
          className="rounded-lg border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors enabled:hover:border-gold enabled:hover:text-gold disabled:opacity-30"
        >
          배송완료
        </button>
        <button
          onClick={() => setPasteOpen((v) => !v)}
          className="ml-auto rounded-lg border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors hover:border-gold hover:text-gold"
        >
          송장 일괄 붙여넣기 {pasteOpen ? "▴" : "▾"}
        </button>
        <button
          onClick={() => setLogenOpen((v) => !v)}
          className="rounded-lg border border-line px-3 py-1.5 text-[13px] text-ink-soft transition-colors hover:border-gold hover:text-gold"
        >
          로젠 엑셀 업로드 {logenOpen ? "▴" : "▾"}
        </button>
      </div>

      {/* 송장 일괄 붙여넣기 — 엑셀 '주문번호+송장번호'를 붙여 각 행 송장칸을 한 번에 채운다 */}
      {pasteOpen && (
        <div className="mt-2 rounded-2xl border border-line bg-paper p-3 no-print">
          <p className="text-[13px] text-ink-soft">
            엑셀에서 <strong>주문번호 + 송장번호</strong> 두 열을 복사해 붙여넣고 [송장 채우기]를
            누르세요. 택배사는 위에서 선택한 값으로 발송됩니다.
          </p>
          <textarea
            value={pasteText}
            onChange={(e) => {
              setPasteText(e.target.value);
              setPasteNote(null);
            }}
            rows={4}
            placeholder={"SY-1001\t123456789012\nSY-1002\t987654321098"}
            className="mt-2 w-full resize-y rounded-xl border border-line bg-cream px-3 py-2 font-mono text-[13px] text-ink placeholder:text-mute focus:border-gold focus:outline-none"
          />
          <div className="mt-1.5 flex items-center gap-3">
            <button
              onClick={applyTrackingPaste}
              disabled={!pasteText.trim()}
              className="rounded-lg bg-ink px-3 py-1.5 text-[13px] text-cream transition-colors hover:bg-gold-deep disabled:opacity-30"
            >
              송장 채우기
            </button>
            {pasteNote && <span className="text-[13px] text-ink-soft">{pasteNote}</span>}
          </div>
        </div>
      )}

      {/* 로젠 엑셀 업로드 — 운송장 등록 엑셀을 올려 받는분·연락처·운송장으로 주문을 매칭해 송장칸을 채운다 */}
      {logenOpen && (
        <div className="mt-2 rounded-2xl border border-line bg-paper p-3 no-print">
          <p className="text-[13px] text-ink-soft">
            로젠에서 받은 <strong>운송장 등록 엑셀</strong>(받는분·연락처·운송장번호)을 올리면 주문과
            자동 매칭됩니다. 선택한 행만 송장칸이 채워지고 택배사는 <strong>로젠</strong>으로 맞춰집니다.
          </p>
          <input
            type="file"
            accept=".xlsx,.xls"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onLogenFile(f);
              e.target.value = "";
            }}
            className="mt-2 block w-full text-[13px] text-ink-soft file:mr-3 file:rounded-lg file:border file:border-line file:bg-cream file:px-3 file:py-1.5 file:text-[13px] file:text-ink-soft"
          />

          {logenPreview && (
            <div className="mt-3 overflow-x-auto">
              <table className="admin-cards-sm w-full md:min-w-[760px] border-collapse text-[13px]">
                <thead>
                  <tr className="border-b border-line text-left text-[12px] text-mute">
                    <th className="py-2 pr-3 font-medium">선택</th>
                    <th className="py-2 pr-3 font-medium">로젠(받는분·연락처·운송장)</th>
                    <th className="py-2 pr-3 font-medium">매칭 주문</th>
                    <th className="py-2 pr-3 font-medium">상태</th>
                  </tr>
                </thead>
                <tbody>
                  {logenPreview.matched.map((m) => {
                    const o = orderById.get(m.orderId);
                    const checked = logenChecked[m.rowIdx] === m.orderId;
                    return (
                      <tr key={`m-${m.rowIdx}`} className="border-b border-line/70 align-top">
                        <td data-label="선택" className="py-2 pr-3">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setLogenChecked((prev) => {
                                const n = { ...prev };
                                if (n[m.rowIdx]) delete n[m.rowIdx];
                                else n[m.rowIdx] = m.orderId;
                                return n;
                              })
                            }
                          />
                        </td>
                        <td data-label="로젠" className="py-2 pr-3 tabular-nums text-ink">{m.tracking}</td>
                        <td data-label="매칭 주문" className="py-2 pr-3 text-ink-soft">
                          {o ? `${o.order_no} · ${o.ship_name}` : m.orderId}
                        </td>
                        <td data-label="상태" className="py-2 pr-3">
                          {m.confidence === "high" ? (
                            <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                              매칭
                            </span>
                          ) : (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700">
                              검토
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {logenPreview.ambiguous.map((a) => (
                    <tr key={`a-${a.rowIdx}`} className="border-b border-line/70 align-top">
                      <td data-label="선택" className="py-2 pr-3">
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700">
                          모호
                        </span>
                      </td>
                      <td data-label="로젠" className="py-2 pr-3 tabular-nums text-ink">{a.tracking}</td>
                      <td className="py-2 pr-3" colSpan={2}>
                        <select
                          value={logenChecked[a.rowIdx] ?? ""}
                          onChange={(e) =>
                            setLogenChecked((prev) => {
                              const n = { ...prev };
                              if (e.target.value) n[a.rowIdx] = e.target.value;
                              else delete n[a.rowIdx];
                              return n;
                            })
                          }
                          className="rounded-lg border border-line bg-cream px-2.5 py-1.5 text-[13px] text-ink"
                        >
                          <option value="">선택 안 함</option>
                          {a.candidateOrderIds.map((id) => {
                            const o = orderById.get(id);
                            return (
                              <option key={id} value={id}>
                                {o ? `${o.order_no} · ${o.ship_name}` : id}
                              </option>
                            );
                          })}
                        </select>
                      </td>
                    </tr>
                  ))}
                  {logenPreview.alreadyFilled.map((f) => {
                    const o = orderById.get(f.orderId);
                    return (
                      <tr key={`f-${f.rowIdx}`} className="border-b border-line/70 align-top text-mute">
                        <td data-label="선택" className="py-2 pr-3">—</td>
                        <td data-label="로젠" className="py-2 pr-3 tabular-nums">{f.tracking}</td>
                        <td data-label="매칭 주문" className="py-2 pr-3">{o ? `${o.order_no} · ${o.ship_name}` : f.orderId}</td>
                        <td data-label="상태" className="py-2 pr-3">이미 송장 있음</td>
                      </tr>
                    );
                  })}
                  {logenPreview.unmatched.map((u) => (
                    <tr key={`u-${u.rowIdx}`} className="border-b border-line/70 align-top text-mute">
                      <td data-label="선택" className="py-2 pr-3">—</td>
                      <td data-label="로젠" className="py-2 pr-3 tabular-nums">
                        {u.recipientName} · {u.phone7} · {u.tracking}
                      </td>
                      <td className="py-2 pr-3" colSpan={2}>
                        미일치 (필터로 가려졌을 수 있음)
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="mt-2 flex items-center gap-3">
            <button
              onClick={applyLogen}
              disabled={!logenPreview}
              className="rounded-lg bg-ink px-3 py-1.5 text-[13px] text-cream transition-colors hover:bg-gold-deep disabled:opacity-30"
            >
              선택분 송장 채우기
            </button>
            {logenNote && <span className="text-[13px] text-ink-soft">{logenNote}</span>}
          </div>
        </div>
      )}

      {/* 현재 목록 제품별 합계 — 빠뜨림 방지용 한눈 요약 */}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-2xl bg-gold/8 px-4 py-2.5 text-[13px]">
        {BUCKET_LABEL.map((label, i) => (
          <span key={label} className="text-ink-soft">
            {label}{" "}
            <strong className="tabular-nums text-ink">{totals.q[i]}</strong>개
            <span className="ml-0.5 text-mute tabular-nums">({totals.liters[i]}L)</span>
          </span>
        ))}
        <span className="ml-auto font-semibold text-gold-deep">
          총 {totals.count}개 · {totals.litersTotal}L
        </span>
      </div>

      {error && (
        <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-[13px] text-red-600">
          {error}
        </p>
      )}

      {movedAwayFromDate.length > 0 && (
        <div className="mt-3 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[13px] text-sky-800 no-print">
          <span className="font-medium">배송일 변경으로 이 날짜에서 빠진 회차 {movedAwayFromDate.length}건</span>
          <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {movedAwayFromDate.map(({ x, name }) => (
              <li key={x.id ?? `${x.order_id}|${x.from_date}`} className="flex items-center gap-1.5">
                <span>
                  {name} → <strong className="tabular-nums">{formatShortDate(x.to_date)}</strong>
                  {x.note ? <span className="text-sky-700/80"> ({x.note})</span> : null}
                </span>
                <button
                  type="button"
                  onClick={() => undoReschedule(x, name)}
                  disabled={reschedulingId === `undo:${x.id}`}
                  className="rounded border border-sky-300 px-1.5 py-0.5 text-[11px] text-sky-700 hover:bg-sky-100 disabled:opacity-40"
                >
                  되돌리기
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {overPaidRows.length > 0 && (
        <p className="mt-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-[13px] text-red-700">
          ⛔ 결제한 회차를 이미 다 보낸 구독 {overPaidRows.length}건이 명단에 있습니다:{" "}
          {overPaidRows.map((r) => `${r.o.ship_name}(${r.shippedRounds}/${r.total}회)`).join(", ")}.
          발송이 막혀 있습니다 — 연장 결제가 확인된 건이면 연장 처리를 먼저 하고, 아니면 구독을 해지 처리해 주세요.
        </p>
      )}

      {unmappedKeys.length > 0 && (
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-[13px] text-amber-700">
          ⚠️ 발송명단 4칸(우유180/750·요거트180/500)에 없는 제품 {unmappedKeys.length}종이
          수량·총합에서 빠집니다: {unmappedKeys.join(", ")}. 제품 분류를 확인하세요.
        </p>
      )}

      <div className="no-print mb-2 flex justify-end">
        <PrintButton targetRef={queueRef} />
      </div>

      <div ref={queueRef} className="mt-4 overflow-x-auto">
        <div className="print-only mb-3 text-[15px] font-semibold text-ink">
          배송 리스트 · {new Date().toLocaleDateString("ko-KR")}
        </div>
        <table className="admin-cards-sm w-full md:min-w-[1080px] border-collapse text-[14px]">
          <thead>
            <tr className="border-b border-line text-left text-[12.5px] text-mute">
              <th className="no-print py-2.5 pr-3">
                <input type="checkbox" checked={allSelected} onChange={toggleAll} />
              </th>
              {sortTh("name", "받는 분")}
              {sortTh("type", "구분·회차")}
              {sortTh("day", "요일")}
              <th className="py-2.5 px-1 text-center font-medium">우180</th>
              <th className="py-2.5 px-1 text-center font-medium">우750</th>
              <th className="py-2.5 px-1 text-center font-medium">요180</th>
              <th className="py-2.5 px-1 text-center font-medium">요500</th>
              {sortTh("count", "개수", "text-center")}
              {sortTh("region", "배송지")}
              {sortTh("status", "상태")}
              <th className="py-2.5 font-medium">송장</th>
              <th className="no-print py-2.5 font-medium">출고</th>
            </tr>
          </thead>
          <tbody>
            {queue.length === 0 ? (
              <tr>
                <td colSpan={13} className="py-8 text-center text-[14px] text-mute">
                  배송 대상 주문이 없습니다.
                </td>
              </tr>
            ) : (
              queue.map((r) => {
                const o = r.o;
                const qcell = (n: number) =>
                  n ? (
                    <span className="font-semibold tabular-nums text-ink">{n}</span>
                  ) : (
                    <span className="text-line">·</span>
                  );
                return (
                  <tr key={r.key} className="border-b border-line/70 align-top">
                    <td data-label="선택" className="no-print py-3 pr-3">
                      <input
                        type="checkbox"
                        checked={selected.has(r.key)}
                        onChange={() => toggle(r.key)}
                      />
                    </td>
                    <td data-label="받는 분" className="py-3 pr-3">
                      <p className="text-ink">{o.ship_name}</p>
                      {giftSenderLabel(o.is_gift, o.gifter_name) && (
                        <p className="text-[12px] font-medium text-gold-deep">
                          🎁 {giftSenderLabel(o.is_gift, o.gifter_name)}
                        </p>
                      )}
                      <p className="text-[12px] tabular-nums text-mute">{o.ship_phone}</p>
                      <p className="text-[11px] tabular-nums text-line">{o.order_no}</p>
                    </td>
                    <td data-label="구분·회차" className="py-3 pr-3 text-[13px] text-ink-soft">
                      {o.order_type === "단품" ? "단품" : "구독"}
                      <span className="ml-1 rounded bg-gold/15 px-1.5 py-0.5 text-[11px] font-semibold text-gold-deep">
                        {o.order_type === "단품" ? "1회" : roundLabel(r)}
                      </span>
                      {o.order_type !== "단품" && r.total > 0 && (
                        <span className="ml-1 text-[11px] text-mute">남은 {r.remaining}</span>
                      )}
                      {r.carriedOver && (
                        <span className="ml-1 rounded bg-red-100 px-1.5 py-0.5 text-[11px] font-semibold text-red-700">
                          지연 {overdueDays(o.ship_date, date)}일
                        </span>
                      )}
                      {r.overPaidRounds && (
                        <span
                          className="ml-1 rounded bg-red-600 px-1.5 py-0.5 text-[11px] font-semibold text-white"
                          title={`결제 ${r.total}회 · 실제 발송 ${r.shippedRounds}회. 결제한 회차를 이미 다 보냈습니다. 연장 결제가 확인된 건이면 연장 처리를 먼저 하세요.`}
                        >
                          결제회차 초과 · 발송금지
                        </span>
                      )}
                    </td>
                    <td data-label="요일" className="py-3 pr-3 text-[13px] text-ink-soft">
                      {r.dayLabel || "—"}
                      {r.rescheduled && (
                        <span
                          className="mt-1 block w-fit rounded bg-sky-100 px-1.5 py-0.5 text-[11px] font-semibold text-sky-700"
                          title={`배송일 변경 — 원래 ${r.scheduledISO} 회차를 이날 보냅니다.`}
                        >
                          변경 · 원래 {formatShortDate(r.scheduledISO)}
                        </span>
                      )}
                      {!useDateFilter && r.o.order_type === "단품" && (
                        <span className="mt-1 block text-[11px] tabular-nums text-mute">{r.shipISO}</span>
                      )}
                      {rescheduleKeyOpen === r.key && (
                        <div className="no-print mt-2 w-[190px] rounded-lg border border-sky-200 bg-sky-50 p-2 text-[12px] text-ink">
                          <p className="font-medium text-sky-800">
                            {o.order_type === "단품" ? "발송예정일 변경" : "이 회차만 날짜 변경"}
                          </p>
                          <p className="mt-0.5 text-[11px] text-mute">
                            원래 {formatShortDate(r.scheduledISO)}
                            {o.order_type !== "단품" ? ` · ±${RESCHEDULE_MAX_DAYS}일 이내 평일` : " · 평일"}
                          </p>
                          <input
                            type="date"
                            value={rescheduleTo}
                            onChange={(e) => setRescheduleTo(e.target.value)}
                            className="mt-1.5 w-full rounded border border-line bg-cream px-2 py-1 text-[12px] text-ink"
                          />
                          {o.order_type !== "단품" && (
                            <input
                              type="text"
                              value={rescheduleNote}
                              onChange={(e) => setRescheduleNote(e.target.value)}
                              placeholder="사유(선택) — 예: 고객 요청"
                              className="mt-1.5 w-full rounded border border-line bg-cream px-2 py-1 text-[12px] text-ink placeholder:text-mute"
                            />
                          )}
                          <div className="mt-1.5 flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => submitReschedule(r)}
                              disabled={reschedulingId === r.key}
                              className="rounded bg-ink px-2 py-1 text-[12px] text-cream hover:bg-gold-deep disabled:opacity-40"
                            >
                              {reschedulingId === r.key ? "처리 중…" : "변경"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setRescheduleKeyOpen(null)}
                              className="rounded border border-line px-2 py-1 text-[12px] text-ink-soft hover:border-gold"
                            >
                              닫기
                            </button>
                          </div>
                        </div>
                      )}
                    </td>
                    <td data-label="우180" className="py-3 px-1 text-center">{qcell(r.q[0])}</td>
                    <td data-label="우750" className="py-3 px-1 text-center">{qcell(r.q[1])}</td>
                    <td data-label="요180" className="py-3 px-1 text-center">{qcell(r.q[2])}</td>
                    <td data-label="요500" className="py-3 px-1 text-center">{qcell(r.q[3])}</td>
                    <td data-label="개수" className="py-3 pr-3 text-center text-[13px] tabular-nums text-ink">{r.count}</td>
                    <td data-label="배송지" className="py-3 pr-3 text-[12.5px] text-ink-soft">
                      {o.ship_postcode ? `(${o.ship_postcode}) ` : ""}
                      {o.ship_address}
                      {o.ship_address_detail ? ` ${o.ship_address_detail}` : ""}
                    </td>
                    <td data-label="상태" className="py-3 pr-3 text-[13px] text-gold-deep">
                      <div className="flex flex-col items-start gap-1">
                        <span>{o.status}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setSmsShipISO(r.shipISO);
                            setSmsOrder(o);
                          }}
                          className="no-print text-[11.5px] text-mute underline-offset-2 transition-colors hover:text-ink hover:underline"
                        >
                          문자 이력
                        </button>
                      </div>
                    </td>
                    <td data-label="송장" className="py-3 text-[13px] tabular-nums text-ink-soft">
                      {trackingOf(r) ? trackingOf(r) : <span className="text-line">—</span>}
                    </td>
                    <td data-label="출고" className="no-print py-3">
                      {isShipped(r) ? (
                        <div className="flex items-center gap-1.5">
                          <span className="rounded-full bg-emerald-100 px-2.5 py-1 text-[12px] font-semibold text-emerald-700">
                            출고됨
                          </span>
                          {autoRecordedKeys.has(shipKey(r)) && !isDelivered(r) && (
                            // 출고 버튼이 눌리지 않아 시스템이 문자 없이 메운 회차. 실제로 안 나갔으면 취소한다.
                            <>
                              <span
                                title="출고 버튼이 눌리지 않아 시스템이 문자 없이 출고로 기록했습니다."
                                className="rounded-full bg-amber-100 px-2.5 py-1 text-[12px] font-semibold text-amber-800"
                              >
                                자동 기록
                              </span>
                              <button
                                type="button"
                                onClick={() => undoAuto(r)}
                                disabled={shippingId === shipKey(r)}
                                className="rounded-full border border-line px-2.5 py-1 text-[12px] text-ink-soft transition-colors enabled:hover:border-red-300 enabled:hover:text-red-700 disabled:opacity-40"
                              >
                                {shippingId === shipKey(r) ? "처리 중…" : "안 보냄(취소)"}
                              </button>
                            </>
                          )}
                          {o.status !== "배송중" && o.status !== "배송완료" && trackingOf(r).trim() !== "" && (
                            // 출고는 됐으나 입금확인에 묶인 건 — 로젠 엑셀로 채워진 송장을 저장하며 배송중 전환·문자.
                            <button
                              type="button"
                              onClick={() => saveTrackingShipped(r)}
                              disabled={shippingId === shipKey(r)}
                              className="rounded-full border border-gold/50 bg-gold/10 px-2.5 py-1 text-[12px] font-semibold text-gold-deep transition-colors enabled:hover:bg-gold/20 disabled:opacity-40"
                            >
                              {shippingId === shipKey(r) ? "처리 중…" : "송장 저장"}
                            </button>
                          )}
                          {isDelivered(r) && (
                            <span className="rounded-full bg-sky-100 px-2.5 py-1 text-[12px] font-semibold text-sky-700">
                              배송완료
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => shipOut(r)}
                            disabled={shippingId === shipKey(r) || r.overPaidRounds}
                            title={r.overPaidRounds ? "결제한 회차를 이미 다 보냈습니다 — 연장 처리 후 발송하세요." : undefined}
                            className="rounded-full border border-gold/50 bg-gold/10 px-3 py-1.5 text-[12.5px] font-semibold text-gold-deep transition-colors enabled:hover:bg-gold/20 disabled:opacity-40"
                          >
                            {shippingId === shipKey(r) ? "처리 중…" : r.overPaidRounds ? "발송 금지" : "출고·발송"}
                          </button>
                          {/* 배송일 변경 — 미출고 회차만. 옮겨 온 회차는 '되돌리기'. */}
                          {(() => {
                            const x = rescheduleOf(r);
                            if (x) {
                              return (
                                <button
                                  type="button"
                                  onClick={() => undoReschedule(x, o.ship_name)}
                                  disabled={reschedulingId === `undo:${x.id}`}
                                  className="rounded-full border border-sky-300 bg-sky-50 px-2.5 py-1 text-[12px] text-sky-700 transition-colors hover:bg-sky-100 disabled:opacity-40"
                                >
                                  {reschedulingId === `undo:${x.id}` ? "처리 중…" : "날짜 되돌리기"}
                                </button>
                              );
                            }
                            if (!useDateFilter && o.order_type !== "단품") return null; // 전체 보기엔 회차 날짜가 없다
                            return (
                              <button
                                type="button"
                                onClick={() =>
                                  rescheduleKeyOpen === r.key ? setRescheduleKeyOpen(null) : openReschedule(r)
                                }
                                className="rounded-full border border-line px-2.5 py-1 text-[12px] text-ink-soft transition-colors hover:border-sky-400 hover:text-sky-700"
                              >
                                날짜 변경
                              </button>
                            );
                          })()}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
          {queue.length > 0 && (
            <tfoot>
              <tr className="border-t-2 border-line text-[13px] font-semibold text-ink">
                <td className="py-2.5" />
                <td className="py-2.5 pr-3" colSpan={3}>
                  합계 {queue.length}건
                </td>
                <td className="py-2.5 px-1 text-center tabular-nums">{totals.q[0]}</td>
                <td className="py-2.5 px-1 text-center tabular-nums">{totals.q[1]}</td>
                <td className="py-2.5 px-1 text-center tabular-nums">{totals.q[2]}</td>
                <td className="py-2.5 px-1 text-center tabular-nums">{totals.q[3]}</td>
                <td className="py-2.5 pr-3 text-center tabular-nums">{totals.count}</td>
                <td className="py-2.5 pr-3 text-gold-deep" colSpan={4}>
                  총 {totals.litersTotal}L
                </td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      <p className="mt-4 text-[12.5px] text-mute">
        ※ 헤더를 누르면 정렬됩니다. ‘선택 발송’은 선택한 미출고 건을 출고·배송중으로 전환하고
        발송 알림을 보냅니다(송장번호 없이도 됩니다 — 로젠 엑셀 업로드로 채워진 송장은 함께 저장). ‘날짜 변경’은
        그 회차 하나만 다른 날로 옮깁니다(정기는 ±{RESCHEDULE_MAX_DAYS}일 이내 평일, 요일·남은 회차는 그대로). 엑셀에는
        회차별 발송일·유입·소득공발행 칸이 함께 출력됩니다.
      </p>

      {smsOrder && (
        <SmsHistoryModal order={smsOrder} shipISO={smsShipISO} onClose={() => setSmsOrder(null)} />
      )}
    </section>
  );
}
