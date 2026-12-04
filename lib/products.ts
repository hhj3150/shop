import {
  SPECIAL_DELIVERY_SHIPPING_KRW,
  isSpecialDeliveryPostcode,
} from "./regions";

// 제품 사진 한 컷. 병 사진은 전부 실물 촬영본(assets/product-photos/)에서 만든다 —
//   라벨 확대 컷은 원본을 자르고 돌리기만 했다(글자 재생성·업스케일 없음).
export type GalleryShot = { src: string; label: string; cut?: boolean };

export type ProductLine = "milk" | "yogurt" | "aftermilk";

export type ProductSpec = {
  label: string;
  value: string;
};

// 식품 표시기준에 따른 법정 제품표시사항.
export type ProductLabel = {
  type: string; // 식품유형
  ingredients: string; // 원재료명 및 함량
  content: string; // 내용량 (및 열량)
  storage: string; // 보관방법
  packaging: string; // 포장재질
  maker: string; // 영업소 명칭 및 소재지
  shelf: string; // 소비기한
  // ↓ 실제 인쇄 라벨(한두패키지 2026-07-29 교정본)에만 있는 항목. 없는 제품은 표에서 숨긴다.
  sterilization?: string; // 살균방법
  reportNo?: string; // 품목보고번호
  milkSolids?: string; // 무지유고형분 (발효유)
  cultures?: string; // 유산균수 (발효유)
};

// 영양정보 한 줄. percent는 "% 영양성분기준치" 칸(미표시는 "-").
export type NutritionRow = {
  label: string; // 영양성분명 (나트륨, 탄수화물 …)
  amount: string; // 함량 (44 mg, 5.0 g …)
  percent: string; // % 영양성분기준치 ("2 %", "-")
};

// 영양정보표. basis는 표시 기준(100mL당 / 총 내용량 180mL당).
export type Nutrition = {
  basis: string; // 영양정보 표시 기준
  calories: string; // 총 열량
  rows: NutritionRow[];
};

// 히어로 요약 하이라이트 한 줄. v/em의 인라인 강조 규약:
//   *키워드* → 굵게(잉크),  ~숫자~ → 명조 강조.
export type ProductHighlightRow = {
  k: string; // 좌측 소형 라벨 (원유, 사육 …)
  v: string; // 본문 값
  em?: string; // 보조 설명(연한 회색, 출처·기준 등)
};

// 히어로 요약 블록. 효능 표현 없이 사실만(식품 표시·광고법 안전선).
export type ProductHighlights = {
  kicker: string; // 선언 2줄. 줄바꿈은 "\n", *별표 사이* → 골드 강조.
  rows: ProductHighlightRow[];
  proof: string; // 출처 한 줄(공인 분석 접수번호 등)
};

// 시그니처 증명 — 제품별 단 하나의 대표 수치(임팩트) + 정체성 한 줄.
// 모든 수치는 검증된 사실(분석·시험성적서). 효능·기능성 암시 금지.
export type ProductSignature = {
  topLabel: string; // 수치 위 소형 라벨 ("오메가 6 : 3 비율", "병당 총 유산균")
  pre?: string; // 숫자 앞 한글(작은 명조). 예: "약"
  figure: string; // 핵심 수치 — 라틴 디스플레이로 크게 ("2 : 1", "1,300")
  unit?: string; // 숫자 뒤 한글(작은 명조). 예: "억"
  caption: string; // 출처·기준 한 줄
  identity: string; // 정체성 한 줄(· 구분)
};

export type Product = {
  id: string;
  name: string;
  nameEn: string;
  line: ProductLine;
  volume: string;
  badge: string;
  kcal: number;
  tagline: string;
  taglineEm: string;
  shortDesc: string;
  story: string[];
  specs: ProductSpec[];
  label: ProductLabel;
  // 식품이 아닌 라인(애프터밀크 퇴비)은 영양정보가 없다 — 미지정 시 상세 페이지에서 표를 숨긴다.
  nutrition?: Nutrition;
  highlights?: ProductHighlights;
  signature?: ProductSignature;
  price: number;
  taxFree: boolean;
  // 1회 구매 전용 — 정기구독 미제공(주 1회 배송이 무의미한 제품: 퇴비 등).
  //   구매 패널·상세·쇼케이스가 구독 UI 대신 단품 동선만 노출한다.
  onceOnly?: boolean;
  // 미공개(출시 전) — 카탈로그에는 있으나 손님에게는 아직 내보내지 않는다.
  //   쇼케이스·단품·장바구니 목록에서 빠지고, 상세 페이지는 404, 사이트맵·도우미
  //   카탈로그에서도 제외된다. 관리자/ERP는 PRODUCTS 전체를 계속 본다.
  //   출시할 때 이 플래그만 지우면 된다.
  unpublished?: boolean;
  image: string;
  // 제품 사진 위에 붙는 메모지 — '오해부터 푸는' 한 줄.
  //   요거트는 '떠먹는 꾸덕한 것'으로 오해받아 마시는 타입임을 먼저 알려야 한다.
  //   ※ 사진에 굽지 않고 데이터로 둔다 — 검색에 잡히고, 스크린리더가 읽고,
  //     수치가 바뀌어도 사진을 다시 만들지 않는다.
  sticker?: { title: string; sub?: string };
  // 상세 페이지 멀티 컷 갤러리(대표 이미지 포함, 순서대로). 미지정 시 단일 image.
  //   cut: 크림 바탕 병 사진이면 true — 가장자리를 타일에 녹인다(.product-cut).
  //   라벨 확대 컷처럼 사진 전체가 내용인 컷에 걸면 글자 가장자리가 지워지므로 뺀다.
  gallery?: GalleryShot[];
  accent: string;
};

// 히어로 요약 — 우유/요거트 라인별 공유(같은 원유·공정·분석성적서).
// 모든 줄은 검증된 사실 서술. 질병·기능성 암시 금지.
const MILK_HIGHLIGHTS: ProductHighlights = {
  // '0.01%' 는 쓰지 않는다(2026-11-11 사장님 결정). 근거 수치(저지 60두 ÷ 젖소 약 40만 두 =
  //   0.015%, 목장 1 ÷ 약 5,000 = 0.02%)와 맞지 않았다. 대신 '국내 유일' — 범위는 반드시
  //   'A2 저지 목장'으로 밝힌다('국내 유일의 우유' 처럼 범위 없이 쓰지 않는다).
  kicker: "국내 유일,\n*A2 저지 목장*의 우유.",
  // 오메가 6:3=2:1은 히어로 아래 시그니처가 크게 소유 → 중복 방지 위해 여기선 제외.
  rows: [
    { k: "살균", v: "*HTST 살균.* 최소한의 균질." },
    { k: "원산지", v: "*100% 국내산* A2 저지." },
  ],
  proof: "공인 영양성분 분석 · 26-06-BR0114",
};

const YOGURT_HIGHLIGHTS: ProductHighlights = {
  kicker: "국내 유일,\n*A2 저지 목장*의 요거트.",
  // 유산균 수치는 히어로 아래 시그니처가 '병당 총량'으로 크게 소유 → 여기선 제외.
  rows: [
    // 비교 수치('원유 5.9g → 3.5g')는 뺐다 — 같은 사이트 우유 표시사항(당류 4.8g/100mL)과 맞지 않았고,
    //   영양성분 비교 표시는 비교 기준이 분명해야 한다. 표시사항 값만 적는다(요거트 100mL당 3.7g).
    { k: "당류", v: "*설탕 무첨가.*", em: "12시간 발효 · 당류 3.7g (100mL당)" },
    { k: "발효", v: "유산균과 ~12시간~. 그뿐입니다." },
  ],
  proof: "공인 영양성분 분석 · 26-06-BR0115 · 무증점제",
};

// 시그니처 증명 — 우유 라인 공유(같은 원유·분석성적서). 오메가 6:3 = 2:1.
const MILK_SIGNATURE: ProductSignature = {
  topLabel: "오메가 6 : 3 비율",
  figure: "2 : 1",
  caption: "당사 분석 기준 · 26-06-BR0114",
  identity: "A2/A2 저지 원유 100% · 사일리지 없는 헤이밀크 · 국내 유일 A2 저지 목장",
};
// (pre/unit 미지정 — 우유는 비율이라 한글 단위 없음)

// 요거트 시그니처 — 1g당 7.2억 CFU(공인)를 병당 총량으로 환산(1mL≈1g 보수적).
//   identity 에 '원유 100%'를 쓰지 않는다 — 요거트 표시사항은 원유 99.997% + 유산균 0.003% 다
//   (같은 화면의 표시사항·구조화데이터와 어긋나면 검색·AI 가 서로 다른 함량을 인용한다).
//   180mL → 7.2억×180 = 1,296억 ≈ 약 1,300억 / 500mL → 3,600억.
//   실제 요거트 밀도는 1g/mL 초과라 실측은 이보다 많음(과장 아님).
//
//   ※ 단위는 전부 'g' 다 — caption · label.cultures · 카드 스티커 세 곳 모두.
//     2026-11-11 사장님 확인: 실제 병 라벨의 표시사항이 '1 g당'이다. 시험성적서도 g 기준이다.
//     예전에는 제품표시(label.cultures)와 스티커만 'mL당'으로 적어(발효유 기준규격이 mL 기준이라는
//     판단), 한 화면에서 같은 숫자의 단위가 g 과 mL 로 갈렸다. 화면의 표시사항은 손님이 손에 든
//     병 라벨과 같아야 한다 — 라벨을 따른다. 라벨 인쇄본이 바뀌면 여기 세 곳을 함께 고친다.
//     병당 총량(1,296억·3,600억)은 7.2억 × 용량(mL)로 잡은 값이다. 요거트는 1mL 가 1g 을
//     넘으므로 g 기준으로는 실제보다 적게 적은 쪽이다(과장 아님).
const YOGURT_SIGNATURE_180: ProductSignature = {
  topLabel: "병당 총 유산균",
  pre: "약",
  figure: "1,300",
  unit: "억",
  caption: "1g당 7.2억 CFU · 공인 시험성적서",
  identity: "A2/A2 저지 원유 · 12시간 발효 · 무가당",
};

const YOGURT_SIGNATURE_500: ProductSignature = {
  topLabel: "병당 총 유산균",
  pre: "약",
  figure: "3,600",
  unit: "억",
  caption: "1g당 7.2억 CFU · 공인 시험성적서",
  identity: "A2/A2 저지 원유 · 12시간 발효 · 무가당",
};

// ───────── 정기구독 정책 ─────────
// 매주 1회 배송(신선도 유지), 요일은 월–금 중 하나 선택.
// 구독 기간은 4·8·12·24주 중 선택. 1개월 = 4주(= 4회 배송)분을 한 번에 무통장입금(4회분 선납).
// 회원 할인율 10/12/15/20%. 다음 달도 받으시려면 매월 연장(재입금)한다.
export const WEEKS_PER_MONTH = 4;
export const MIN_ORDER_KRW = 24000; // 1회(매주) 배송 최소 상품 금액 (단품과 동일). 750mL 12,000원 × 2병.
export const SUB_SHIPPING_KRW = 4000; // 회당(매주) 배송비

// 정기구독 회당 배송비. 주문 금액과 무관하게 항상 자부담(무료배송 없음).
//   postcode가 특수배송지역(제주·도서산간 등)이면 회당 5,000원.
//   미지정(장바구니 등 주소 입력 전)이면 일반 4,000원으로 표시한다.
export function subShippingFee(
  perDeliveryListTotal: number,
  postcode?: string | null
): number {
  if (perDeliveryListTotal <= 0) return 0;
  return isSpecialDeliveryPostcode(postcode)
    ? SPECIAL_DELIVERY_SHIPPING_KRW
    : SUB_SHIPPING_KRW;
}

// 구독 기간(개월): 1=4주, 2=8주, 3=12주, 6=24주. 사용자에겐 '주'로 노출(PERIOD_LABEL).
//   값은 서버와 같은 '개월' 단위다 — 서버는 p_period * 4 로 주 수를, period_discount(p_period)
//   로 할인율을 정한다. 24주가 4 가 아니라 6 인 이유다(4·5 는 서버가 거절한다).
export type SubPeriod = 1 | 2 | 3 | 6;
export const SUB_PERIODS: SubPeriod[] = [1, 2, 3, 6];
export const PERIOD_LABEL: Record<SubPeriod, string> = {
  1: "4주",
  2: "8주",
  3: "12주",
  6: "24주",
};

// 기간(개월) → 총 배송 회수(= 주분). 1개월 = 4주(= 4회분 선납).
export function periodWeeks(months: SubPeriod): number {
  return months * WEEKS_PER_MONTH;
}

// 기간(개월) → 할인율. 4주 10% / 8주 12% / 12주 15% / 24주 20%.
//   ★ 서버 public.period_discount 와 반드시 같은 값이어야 한다(서버가 금액의 단일 권위).
//     여기만 바꾸면 화면 금액과 실제 주문 금액이 어긋난다 — supabase/migration-period-24weeks.sql.
export const PERIOD_DISCOUNT: Record<SubPeriod, number> = {
  1: 0.10,
  2: 0.12,
  3: 0.15,
  6: 0.20,
};
// 기간 배지(표시용). 8주=인기 기본, 24주=최대 할인. 4·12주는 배지 없음.
export const PERIOD_BADGE: Partial<Record<SubPeriod, string>> = {
  2: "인기",
  6: "최대 할인",
};
// 최소 주문금액(정가 기준)을 채우는 가장 적은 수량. 이미 담아 둔 금액(already)은 빼고 센다.
//   구매 패널의 출발 수량이다 — 1 로 시작하면 한 병이 최소금액에 못 미치는 제품은
//   들어오자마자 구매 버튼이 죽어 있다. 정책(MIN_ORDER_KRW)은 건드리지 않는다.
export function minFillQty(
  unitListPrice: number,
  already: number = 0,
  min: number = MIN_ORDER_KRW
): number {
  if (unitListPrice <= 0) return 1;
  return Math.max(1, Math.ceil((min - already) / unitListPrice));
}

// 구매 패널이 처음 열릴 때 잡혀 있는 기간(8주 · '인기').
//   상세 상단 가격과 구매 패널이 같은 기간을 기준으로 삼아야 한 화면에서 같은 제품의
//   값이 둘로 보이지 않는다 — 두 곳 모두 이 상수 하나를 본다.
export const DEFAULT_SUB_PERIOD: SubPeriod = 2;
export function discountForPeriod(months: SubPeriod): number {
  return PERIOD_DISCOUNT[months];
}

// ───────── 단품(1회) 구매 정책 ─────────
// 정기구독과 별개. 상품 합계 24,000원 이상부터 결제 가능, 배송비 4,000원.
// 주문 금액과 무관하게 배송비는 항상 자부담(무료배송 없음). 무통장입금 확인 후 발송(신청 다음 날, 월–금).
export const ONCE_MIN_KRW = 24000; // 단품 최소 상품 합계 (750mL 12,000원 × 2병)
export const ONCE_SHIPPING_KRW = 4000; // 단품 기본 배송비

// 단품 상품 합계에 대한 배송비 계산. 금액과 무관하게 항상 자부담.
//   postcode가 특수배송지역(제주·도서산간 등)이면 5,000원.
export function onceShippingFee(
  subtotal: number,
  postcode?: string | null
): number {
  if (subtotal <= 0) return 0;
  return isSpecialDeliveryPostcode(postcode)
    ? SPECIAL_DELIVERY_SHIPPING_KRW
    : ONCE_SHIPPING_KRW;
}

// 정기구독 정원: 요일별 100명, 월–금 5일 = 전체 500명. 초과 시 대기자.
export const SUB_DAY_CAP = 100;
export const SUB_TOTAL_CAP = 500;

// 회원 기본 할인(4주 기준 10%). 상품카드 병당 회원가 표기의 기본값.
export const BASE_DISCOUNT = PERIOD_DISCOUNT[1];

export const PRODUCTS: Product[] = [
  {
    id: "milk-180",
    name: "A2 저지 헤이밀크",
    nameEn: "Hay Milk",
    line: "milk",
    volume: "180mL",
    badge: "Daily",
    kcal: 135,
    tagline: "한 손에 담기는",
    taglineEm: "하루의 시작.",
    shortDesc: "가볍게, 그러나 깊게. 하루를 여는 한 병.",
    story: [
      "국내 유일 A2 저지 목장의 원유. 사일리지(발효사료) 없이 건초를 중심으로 먹여 길렀습니다.",
      "유럽이 수백 년 이어온 헤이밀크의 방식을, 안성의 목장에서 따릅니다.",
    ],
    specs: [
      { label: "원유", value: "A2/A2 저지 원유 100%" },
      { label: "사육", value: "Hay-fed · 무사일리지" },
      { label: "열량", value: "135 kcal / 병" },
      { label: "보관", value: "냉장 0–10℃" },
      { label: "브랜드", value: "송영신목장" },
      { label: "구분", value: "면세품" },
    ],
    label: {
      type: "우유",
      ingredients: "A2A2저지 원유 100% (국산) · 우유 함유",
      content: "180 mL (135 kcal)",
      storage: "0~10℃ 냉장보관",
      packaging: "용기: PET / 뚜껑: PE / 라벨: PS",
      sterilization: "HTST 살균 (75℃, 20초) · 살균제품",
      reportNo: "202603750181",
      maker: "농업회사법인 주식회사 디투오 · 경기도 안성시 미양면 미양로 466",
      shelf: "제품에 별도 표기 (냉장 보관, 가능한 빨리 드십시오)",
    },
    nutrition: {
      basis: "총 내용량 180mL당",
      calories: "135 kcal",
      rows: [
        { label: "나트륨", amount: "70 mg", percent: "4 %" },
        { label: "탄수화물", amount: "8.6 g", percent: "3 %" },
        { label: "당류", amount: "8.6 g", percent: "9 %" },
        { label: "지방", amount: "8.1 g", percent: "15 %" },
        { label: "트랜스지방", amount: "0 g", percent: "-" },
        { label: "포화지방", amount: "5.4 g", percent: "36 %" },
        { label: "콜레스테롤", amount: "25 mg", percent: "8 %" },
        { label: "단백질", amount: "6.8 g", percent: "12 %" },
      ],
    },
    highlights: MILK_HIGHLIGHTS,
    signature: MILK_SIGNATURE,
    price: 3500,
    taxFree: true,
    image: "/products/milk-180-bottle.webp",
    gallery: [
      { src: "/products/milk-180-bottle.webp", label: "정면", cut: true },
      { src: "/products/milk-180-side.webp", label: "옆면", cut: true },
      { src: "/products/milk-180-info.webp", label: "뒷면", cut: true },
      { src: "/products/milk-180-label.webp", label: "표시사항" },
      { src: "/products/milk-180-nutrition.webp", label: "영양정보" },
    ],
    accent: "#816536", // 라벨 4254C 를 글자로 쓸 수 있게 어둡게(카드 위 4.8:1). 원색 #c9a46b 은 2.2:1 이라 읽히지 않는다
  },
  {
    id: "milk-750",
    name: "A2 저지 헤이밀크",
    nameEn: "Hay Milk",
    line: "milk",
    volume: "750mL",
    badge: "Family",
    kcal: 560,
    tagline: "한 주를 채우는",
    taglineEm: "식탁의 풍요.",
    shortDesc: "같은 원유, 더 넉넉하게. 한 병이 일주일을 함께.",
    story: [
      "국내 유일 A2 저지 목장의 원유. 사일리지 없이 건초를 중심으로 먹여 길렀습니다.",
      "냉장고 문을 열 때마다 목장의 아침을 떠올리게 하는, 넉넉한 750mL 한 병.",
    ],
    specs: [
      { label: "원유", value: "A2/A2 저지 원유 100%" },
      { label: "사육", value: "Hay-fed · 무사일리지" },
      { label: "열량", value: "560 kcal / 병" },
      { label: "보관", value: "냉장 0–10℃" },
      { label: "브랜드", value: "송영신목장" },
      { label: "구분", value: "면세품" },
    ],
    label: {
      type: "우유",
      ingredients: "A2A2저지 원유 100% (국산) · 우유 함유",
      content: "750 mL (560 kcal)",
      storage: "0~10℃ 냉장보관",
      packaging: "용기: PET / 뚜껑: PE / 라벨: PS",
      sterilization: "HTST 살균 (75℃, 20초) · 살균제품",
      reportNo: "202603750181",
      maker: "농업회사법인 주식회사 디투오 · 경기도 안성시 미양면 미양로 466",
      shelf: "제품에 별도 표기 (냉장 보관, 가능한 빨리 드십시오)",
    },
    nutrition: {
      basis: "100mL당",
      calories: "75 kcal",
      rows: [
        { label: "나트륨", amount: "40 mg", percent: "2 %" },
        { label: "탄수화물", amount: "4.8 g", percent: "1 %" },
        { label: "당류", amount: "4.8 g", percent: "5 %" },
        { label: "지방", amount: "4.5 g", percent: "8 %" },
        { label: "트랜스지방", amount: "0 g", percent: "-" },
        { label: "포화지방", amount: "3.0 g", percent: "20 %" },
        { label: "콜레스테롤", amount: "15 mg", percent: "5 %" },
        { label: "단백질", amount: "3.8 g", percent: "7 %" },
      ],
    },
    highlights: MILK_HIGHLIGHTS,
    signature: MILK_SIGNATURE,
    price: 12000,
    taxFree: true,
    image: "/products/milk-750-bottle.webp",
    gallery: [
      { src: "/products/milk-750-bottle.webp", label: "정면", cut: true },
      { src: "/products/milk-750-story.webp", label: "옆면", cut: true },
      { src: "/products/milk-750-info.webp", label: "뒷면", cut: true },
      { src: "/products/milk-750-label.webp", label: "표시사항·영양정보" },
    ],
    accent: "#6b532c", // 라벨 4254C 의 더 어두운 변주(750mL)
  },
  {
    id: "yogurt-180",
    name: "A2 저지 플레인 요거트",
    nameEn: "Plain Yogurt",
    line: "yogurt",
    volume: "180mL",
    badge: "Single",
    kcal: 130,
    tagline: "단정한 한 컵의",
    taglineEm: "발효.",
    shortDesc: "건강한 우유, 프리미엄 유산균, 12시간 발효. 그뿐입니다.",
    story: [
      "A2 저지 원유를 그대로 발효했습니다. 첨가물 없이, 진한 우유 그 자체의 산미와 텍스처.",
      "사일리지 없이 건초를 중심으로 기른 소의 원유를, 천천히 발효했습니다.",
    ],
    specs: [
      { label: "원료", value: "A2 저지 원유 · 유산균" },
      { label: "첨가물", value: "무가당 · 무향료 · 무첨가" },
      { label: "열량", value: "130 kcal / 병" },
      { label: "보관", value: "냉장 0–10℃" },
      { label: "브랜드", value: "송영신목장" },
      { label: "구분", value: "과세품 · 세금 포함가" },
    ],
    label: {
      type: "발효유",
      ingredients: "A2A2저지 원유 99.997% (국산), 유산균(덴마크) 0.003% · 우유 함유",
      content: "180 mL (130 kcal)",
      storage: "0~10℃ 냉장보관",
      packaging: "용기: PET / 뚜껑: PE / 라벨: PS",
      sterilization: "원유 살균 85~90℃, 25~30분",
      reportNo: "202603750182",
      milkSolids: "무지유고형분 8.4%",
      cultures: "1 g당 7.2억 CFU · 총 1,296억 CFU",
      maker: "농업회사법인 주식회사 디투오 · 경기도 안성시 미양면 미양로 466",
      shelf: "제품에 별도 표기 (냉장 보관)",
    },
    nutrition: {
      basis: "총 내용량 180mL당",
      calories: "130 kcal",
      rows: [
        { label: "나트륨", amount: "70 mg", percent: "4 %" },
        { label: "탄수화물", amount: "7.4 g", percent: "2 %" },
        { label: "당류", amount: "6.7 g", percent: "7 %" },
        { label: "지방", amount: "8.1 g", percent: "15 %" },
        { label: "트랜스지방", amount: "0 g", percent: "-" },
        { label: "포화지방", amount: "5.4 g", percent: "36 %" },
        { label: "콜레스테롤", amount: "25 mg", percent: "8 %" },
        { label: "단백질", amount: "6.8 g", percent: "12 %" },
      ],
    },
    highlights: YOGURT_HIGHLIGHTS,
    signature: YOGURT_SIGNATURE_180,
    price: 4300,
    taxFree: false,
    image: "/products/yogurt-180-bottle.webp",
    gallery: [
      { src: "/products/yogurt-180-bottle.webp", label: "정면", cut: true },
      { src: "/products/yogurt-180-side.webp", label: "옆면", cut: true },
      { src: "/products/yogurt-180-info.webp", label: "뒷면", cut: true },
      { src: "/products/yogurt-180-label.webp", label: "표시사항" },
      { src: "/products/yogurt-180-nutrition.webp", label: "영양정보" },
    ],
    sticker: { title: "드링킹 타입", sub: "유산균 7.2억 CFU/g" },
    accent: "#00694e", // 라벨 3425C — 병 라벨의 요거트 제품명과 같은 초록
  },
  {
    id: "yogurt-500",
    name: "A2 저지 플레인 요거트",
    nameEn: "Plain Yogurt",
    line: "yogurt",
    volume: "500mL",
    badge: "Plain",
    kcal: 360,
    tagline: "발효, 그 한 가지의",
    taglineEm: "깊이.",
    shortDesc: "건강한 우유, 프리미엄 유산균, 12시간 발효. 가족이 넉넉히.",
    story: [
      "온 가족이 나누는 500mL. 한 모금마다 느껴지는 농밀함은 좋은 원유에서만 나옵니다.",
      "무엇을 더해도 흔들리지 않는 베이스. 사일리지 없는 헤이밀크 원유의 단단함입니다.",
    ],
    specs: [
      { label: "원료", value: "A2 저지 원유 · 유산균" },
      { label: "첨가물", value: "무가당 · 무향료 · 무첨가" },
      { label: "열량", value: "360 kcal / 병" },
      { label: "보관", value: "냉장 0–10℃" },
      { label: "브랜드", value: "송영신목장" },
      { label: "구분", value: "과세품 · 세금 포함가" },
    ],
    label: {
      type: "발효유",
      ingredients: "A2A2저지 원유 99.997% (국산), 유산균(덴마크) 0.003% · 우유 함유",
      content: "500 mL (360 kcal)",
      storage: "0~10℃ 냉장보관",
      packaging: "용기: PET / 뚜껑: PE / 라벨: PS",
      sterilization: "원유 살균 85~90℃, 25~30분",
      reportNo: "202603750182",
      milkSolids: "무지유고형분 8.4%",
      cultures: "1 g당 7.2억 CFU · 총 3,600억 CFU",
      maker: "농업회사법인 주식회사 디투오 · 경기도 안성시 미양면 미양로 466",
      shelf: "제품에 별도 표기 (냉장 보관)",
    },
    nutrition: {
      basis: "100mL당",
      calories: "70 kcal",
      rows: [
        { label: "나트륨", amount: "40 mg", percent: "2 %" },
        { label: "탄수화물", amount: "4.1 g", percent: "1 %" },
        { label: "당류", amount: "3.7 g", percent: "4 %" },
        { label: "지방", amount: "4.5 g", percent: "8 %" },
        { label: "트랜스지방", amount: "0 g", percent: "-" },
        { label: "포화지방", amount: "3.0 g", percent: "20 %" },
        { label: "콜레스테롤", amount: "15 mg", percent: "5 %" },
        { label: "단백질", amount: "3.8 g", percent: "7 %" },
      ],
    },
    highlights: YOGURT_HIGHLIGHTS,
    signature: YOGURT_SIGNATURE_500,
    price: 10000,
    taxFree: false,
    image: "/products/yogurt-500-bottle.webp",
    gallery: [
      { src: "/products/yogurt-500-bottle.webp", label: "정면", cut: true },
      { src: "/products/yogurt-500-story.webp", label: "옆면", cut: true },
      { src: "/products/yogurt-500-info.webp", label: "뒷면", cut: true },
      { src: "/products/yogurt-500-label.webp", label: "표시사항·영양정보" },
    ],
    sticker: { title: "드링킹 타입", sub: "유산균 7.2억 CFU/g" },
    accent: "#005a42", // 라벨 3425C 의 어두운 변주(500mL)
  },
  {
    // 반려식물전용퇴비 애프터밀크 — 우유 다음의 순환(Zero Waste Cycle) 제품.
    //   식품이 아니므로 nutrition 없음, 6개월 지속 제품이라 주 1회 구독 대신 1회 구매 전용.
    //   카피 출처: 제품 패키지 + 홈페이지(www.a2jerseymilk.com) After Milk 섹션.
    id: "aftermilk-1l",
    name: "반려식물전용퇴비 애프터밀크",
    nameEn: "After Milk",
    line: "aftermilk",
    volume: "1L",
    badge: "Living Soil",
    kcal: 0,
    tagline: "튼튼한 뿌리를",
    taglineEm: "내려주렴.",
    shortDesc:
      "A2 저지 헤이밀크를 만들고 남은 것들로 — 그래서 애프터밀크. 식물 집사를 위한 살아 있는 흙, 한 번 사용으로 6개월.",
    story: [
      "A2 저지 헤이밀크를 만들고 남은 것들로 만들어, 이름도 애프터밀크(After Milk)입니다. 우유가 끝이 아닙니다. 순환이 시작됩니다.",
      "화학 사료를 먹지 않은 소의 분뇨를 피트모스 베딩 시스템으로 발효한, 악취 대신 건강한 흙냄새(지오스민)가 나는 고품질 유기물 파우더입니다.",
      "분뇨(Dung)를 다시 근원(Origin)으로 — 디투오(D2O · Dung to Origin)의 약속. 재생농업과 순환농업의 실천으로 흙을 되살립니다.",
    ],
    specs: [
      { label: "원료", value: "대한민국 1% Grassfed(목초먹인) 유기물" },
      { label: "성분", value: "유기물 · 유익균 · 대량/미량원소" },
      { label: "대상", value: "실내정원 · 집 안 화분의 모든 반려식물" },
      { label: "사용", value: "흙(상토) 9 : 파우더 1 혼합 후 바로 식재" },
      { label: "지속", value: "한 번 사용으로 약 6개월 양분 공급" },
      { label: "보관", value: "직사광선 피한 서늘한 곳 · 10년 이상" },
      { label: "구분", value: "과세품 · 세금 포함가" },
    ],
    label: {
      type: "유기물 파우더 (반려식물 전용 퇴비)",
      ingredients: "국내산 유기물 100% (목초 사육 젖소 분뇨 발효 · 유익균 함유)",
      content: "500g (1L 카톤)",
      storage: "직사광선을 피해 서늘한 곳에 보관",
      packaging: "종이팩",
      maker: "송영신목장 (직접 생산·판매)",
      shelf: "서늘한 곳 보관 시 10년 이상 사용 가능",
    },
    highlights: {
      kicker: "우유가 끝이 아닙니다.\n*순환*이 시작됩니다.",
      rows: [
        { k: "뿌리", v: "*Strong Roots* — 뿌리를 튼튼하게 하는 유익균과 유기물.", em: "제품 표기 기준" },
        { k: "원료", v: "*대한민국 1% Grassfed* 유기물 · 화학비료 제로." },
        { k: "지속", v: "물을 줄 때마다 천천히, ~6개월~ 양분 공급." },
        { k: "대상", v: "실내정원 · 화분의 *모든 반려식물*." },
      ],
      proof: "송영신목장 직접 생산 · 직접 판매",
    },
    signature: {
      topLabel: "한 번 사용, 양분 공급",
      figure: "6",
      unit: "개월",
      caption: "제품 표기 기준 · 흙(상토) 9 : 파우더 1",
      identity: "Living Soil · 냄새 없는 고품질 퇴비 · D2O — Dung to Origin",
    },
    price: 10000,
    taxFree: false,
    onceOnly: true,
    // 출시 준비 중 — 손님 화면에는 아직 노출하지 않는다(출시 시 이 줄 삭제).
    unpublished: true,
    image: "/products/aftermilk-1l.webp",
    gallery: [
      { src: "/products/aftermilk-1l.webp", label: "정면" },
      { src: "/products/aftermilk-1l-side.webp", label: "브랜드 스토리" },
      { src: "/products/aftermilk-1l-label.webp", label: "제품 정보" },
      { src: "/products/aftermilk-1l-steps.webp", label: "사용법" },
    ],
    accent: "#3a7a2c",
  },
];

// 손님에게 공개된 제품만 — 사이트맵·상세 라우트·도우미 카탈로그처럼 DB 카탈로그
//   머지(visibleProducts)를 거치지 않는 표면에서 쓴다. 관리자·ERP·과거 주문 매칭은
//   PRODUCTS(전체)를 그대로 쓴다(미공개 제품도 조회는 되어야 하므로).
export const PUBLIC_PRODUCTS: Product[] = PRODUCTS.filter((p) => !p.unpublished);

export function getProduct(id: string): Product | undefined {
  return PRODUCTS.find((p) => p.id === id);
}

// 손님 화면용 조회 — 미공개 제품은 없는 것으로 취급(상세 라우트가 404를 내도록).
export function getPublicProduct(id: string): Product | undefined {
  const product = getProduct(id);
  return product && !product.unpublished ? product : undefined;
}

// 할인율을 적용한 1회(병당) 구독가. 10원 단위 반올림.
export function subscribePrice(price: number, rate: number = BASE_DISCOUNT): number {
  return Math.round((price * (1 - rate)) / 10) * 10;
}

export function formatKRW(value: number): string {
  return "₩" + value.toLocaleString("ko-KR");
}

// 문장 속 금액 — "4,000원". 표·가격 표기는 formatKRW("₩4,000")를 쓴다.
//   FAQ·도우미처럼 한국어 산문 안에 금액이 들어가는 자리에서 ₩ 기호는 어색하다.
export function formatWon(value: number): string {
  return value.toLocaleString("ko-KR") + "원";
}

// 할인율 범위 "10~20" — 탭·배지·안내문이 숫자를 따로 적지 않게 여기서 만든다.
export function discountRangeLabel(sep = "~"): string {
  const pcts = SUB_PERIODS.map((m) => Math.round(PERIOD_DISCOUNT[m] * 100));
  return `${Math.min(...pcts)}${sep}${Math.max(...pcts)}`;
}
// 기간 나열 "4·8·12·24" — 약관·안내·구독 소개가 같은 목록을 쓴다.
export function periodWeeksList(sep = "·"): string {
  return SUB_PERIODS.map((m) => periodWeeks(m)).join(sep);
}

// 기간별 할인 안내 문구 — "4주 10% · 8주 12% · 12주 15% · 24주 20%".
//   FAQ·도우미·구독 화면이 같은 문장을 쓰도록 여기서 한 번만 만든다.
//   할인율을 PERIOD_DISCOUNT 에서만 바꾸면 손님에게 보이는 모든 문구가 함께 따라온다.
export function periodDiscountSentence(sep = " · "): string {
  return SUB_PERIODS.map(
    (m) => `${PERIOD_LABEL[m]} ${Math.round(PERIOD_DISCOUNT[m] * 100)}%`
  ).join(sep);
}
