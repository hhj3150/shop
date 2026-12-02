-- 발송 회차는 '발송일'로만 센다 — 기록한 시각은 보지 않는다 (2026-12-02)
--
-- ★ 무슨 일이 있었나
--   운영 DB 의 slot_shipped_rounds 에는 저장소에 없는 조건이 하나 붙어 있었다:
--     "확정일 뒤에 '기록된' 출고는 발송일이 확정일 이전이어도 센다"
--       or (coalesce(sl.shipped_at, sl.deducted_at) at time zone 'Asia/Seoul')::date > s.rounds_confirmed_at
--   그런데 관리자 배송판·발송 예고(lib/round-baseline shippedRoundsBeforeBySlot)는
--   발송일만 본다. 두 계산이 갈렸다.
--
--   12/2 끝난 구독이 명단에 다시 뜨자, 관리자가 지난 날짜 시트로 돌아가 빠진 출고 기록을
--   채웠다(백필). 그 회차들은 이미 확정값에 들어 있었는데, 서버는 '확정일 뒤에 기록됐다'는
--   이유로 한 번 더 셌다:
--     · 이준구(슬롯 28)  서버 13/12회 · 배송판 12/12회   (10/13분을 12/2 에 기록)
--     · 김인경(슬롯 96)  서버  9/8회  · 배송판  8/8회    (10/6분)
--     · 이수현(슬롯 73)  서버 19/20회 · 배송판 18/20회   (10/19분)
--   손님 마이페이지·해지 환불액·연장 안내 대상이 서버 숫자를 쓴다 — 그대로 두면 손님이
--   받지 않은 회차만큼 환불이 줄어든다.
--
-- ★ 바꾼 것
--   그 조건을 뺐다. 발송 회차 = 확정값 + (확정일 '뒤' 서로 다른 발송일 수).
--   migration-round-baseline.sql 의 원래 정의와 같고, 배송판과 같은 규칙이다.
--   확정값은 '확정일까지 나간 회차'이므로, 확정일 이전 발송일의 기록은 언제 채우든
--   이미 그 안에 들어 있다.
--
--   적용 전 전 슬롯을 비교했다: 숫자가 달라지는 건 위 세 슬롯뿐이고(모두 바로잡히는 방향),
--   결제 회차를 넘는 슬롯은 없다.
--
-- 적용: 운영 DB 에 2026-12-02 적용(마이그레이션 shipped_rounds_by_ship_date_only). 멱등.

create or replace function public.slot_shipped_rounds(p_slot_id bigint)
returns int
language sql
stable
set search_path = public
as $$
  select case
           when s.rounds_confirmed_count is null or s.rounds_confirmed_at is null then null
           else s.rounds_confirmed_count + (
             select count(distinct sl.ship_date)::int
               from public.shipment_log sl
              where sl.ship_date > s.rounds_confirmed_at
                and (sl.order_id = s.order_id
                     or sl.order_id in (select r.id from public.orders r
                                         where r.renews_slot_id = s.id))
           )
         end
    from public.subscription_slots s
   where s.id = p_slot_id;
$$;
