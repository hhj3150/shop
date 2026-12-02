// 발송 문자의 회차 표기 "(N회 중 M번째)" — 확정 회차 기준(순수, I/O 없음).
//
//   배경(2026-12-02): 발송 문자의 회차는 달력으로만 셌다. 배송판은 확정 회차로 세는데 문자만
//   달력이라 둘이 어긋났다 — 같은 날 나간 문자에 "8회 중 1번째"(8회를 다 받은 손님),
//   "12회 중 7번째"(12회를 다 받은 손님)가 찍혔다. 달력이 먼저 끝난 구독(연장 입금이 늦은
//   경우)은 남은 회차 내내 "마지막 N번째"가 찍힌다.
//
//   규칙: 회차를 확정한 구독은 배송판과 같은 식으로 센다.
//     이번 회차 = 확정 회차 + (확정일 '뒤' · 이 발송일 '전' 서로 다른 출고 발송일 수) + 1
//     · 발송일이 확정일과 같으면 그 회차는 확정값의 마지막 회차다(확정은 '그날까지').
//     · 발송일이 확정일보다 앞이면 순번을 알 수 없다 → null (표기를 붙이지 않는다.
//       틀린 숫자를 찍느니 안 찍는다).
//   확정하지 않은 구독은 이 함수를 쓰지 않는다(지금처럼 달력으로 센다).

export function confirmedRoundAt(input: {
  confirmedCount: number;
  confirmedAt: string; // 'YYYY-MM-DD'
  shipISO: string; // 이 회차의 발송일
  // 이 구독(원주문 + 연장주문)의 출고 발송일들. 범위 밖 날짜·중복이 섞여 있어도 된다.
  shippedDates: readonly string[];
  total: number; // 결제 회차 합(원주문 + 입금확인된 연장)
}): number | null {
  const total = Math.floor(input.total);
  if (!(total > 0)) return null;
  const at = input.confirmedAt.slice(0, 10);
  const ship = input.shipISO.slice(0, 10);
  const confirmed = Math.max(0, Math.floor(input.confirmedCount));
  if (ship < at) return null;
  const clamp = (n: number) => Math.max(1, Math.min(total, n));
  if (ship === at) return clamp(confirmed);
  const before = new Set<string>();
  for (const raw of input.shippedDates) {
    const d = raw.slice(0, 10);
    if (d > at && d < ship) before.add(d);
  }
  return clamp(confirmed + before.size + 1);
}

// " (12회 중 5번째)" · " (12회 중 마지막 12번째)". 회차를 모르면 빈 문자열.
export function roundSuffix(round: number | null, total: number): string {
  if (round == null || !(total > 0)) return "";
  return round >= total
    ? ` (${total}회 중 마지막 ${round}번째)`
    : ` (${total}회 중 ${round}번째)`;
}
