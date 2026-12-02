-- ※ 이 파일의 auto_record_shipments · admin_undo_auto_shipment 본문은 같은 날
--   migration-auto-record-same-day.sql 로 다시 정의됐다(지난 날짜를 다시 계산하지 않는다).
--   여기서 지금도 유효한 것은 컬럼(auto_recorded_at)과 권한 선언뿐이다.
--
-- 출고 버튼이 눌리지 않은 정기 회차를 '문자 없이' 자동 기록한다 (2026-12-02)
--
-- ★ 무슨 일이 있었나
--   회차를 확정한 구독은 '확정 회차 + 그 뒤 출고 기록(shipment_log)'으로 센다. 그런데 출고 기록은
--   사람이 배송판에서 버튼을 눌러야 생긴다. 11/25(수)·12/1(화) 이틀은 상자는 다 나갔는데
--   버튼이 한 번도 눌리지 않았다. 시스템은 그 회차를 '안 보낸 것'으로 봤고, 그날이 마지막
--   회차였던 손님이 다음 주 명단에 다시 떴다(끝난 구독에 한 상자 더 갈 뻔했다).
--
--   회장님 원칙(2026-11-24): "배송해야 할 것은 모두 배송했다. 기록이 빠졌을 뿐이다."
--
-- ★ 넣은 것
--   1) shipment_log.auto_recorded_at — 사람이 누른 기록과 시스템이 메운 기록을 구분한다.
--   2) auto_record_shipments(secret, 발송일, 주문[]) — 예약 함수(netlify/functions/auto-ship-record)가
--      그날 명단의 미기록 정기 회차를 넘기면 출고로 기록한다. 문자는 어디서도 보내지 않는다.
--        · 지난 날짜만, 그것도 최근 7일만(오늘·앞날은 사람이 누를 차례, 오래된 날짜는 사람의 정리 몫).
--        · 정기 주문(확정 상태)만. 단품은 안 눌렸으면 실제로 아직 안 나간 이월 건일 수 있다.
--        · 같은 (주문, 발송일)은 한 번만(유일 제약) — 사람이 먼저 눌렀으면 아무것도 하지 않는다.
--        · 관리자가 '자동 기록 취소'한 회차는 다시 기록하지 않는다.
--        · 재고는 출고 버튼과 같은 식으로 빼되, 모자라도 막지 않는다(상자는 이미 나갔다).
--        · 주문 행(상태·송장·발송일)은 건드리지 않는다 — 문자·추천 적립 같은 곁가지를 일으키지 않게.
--   3) admin_undo_auto_shipment(주문, 발송일) — 실제로는 안 보낸 회차였을 때 관리자가 되돌린다.
--      자동 기록만 취소할 수 있다(사람이 누른 출고·송장이 붙은 회차는 여기서 못 지운다).
--
-- 컬럼 근거(운영 DB 2026-12-02 information_schema):
--   shipment_log(id, order_id, ship_date, deducted_at, courier, tracking_no, shipped_at, delivered_at)
--   order_events(id, order_id, event, from_status, to_status, actor_id, reason, meta, created_at)
--   stock_movements(id, product_id, delta, kind, ref_order_id, note, created_at, created_by, expiry_date)
--     kind ∈ 입고·출고·조정·폐기

alter table public.shipment_log
  add column if not exists auto_recorded_at timestamptz;

comment on column public.shipment_log.auto_recorded_at is
  '시스템이 메운 출고 기록이면 그 시각. 사람이 배송판에서 누른 출고는 null.';


create or replace function public.auto_record_shipments(
  p_secret    text,
  p_ship_date date,
  p_order_ids uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_expected text;
  v_today    date := public.kst_today();
  v_dow      int;
  v_day      text;
  v_id       uuid;
  v_inserted int;
  v_rec      record;
  v_stock    int;
  v_recorded uuid[] := array[]::uuid[];
  v_skipped  int := 0;
begin
  select decrypted_secret into v_expected
    from vault.decrypted_secrets
   where name = 'payment_recovery_secret';
  if v_expected is null or coalesce(p_secret, '') = '' or p_secret <> v_expected then
    raise exception 'forbidden';
  end if;
  if p_ship_date is null then raise exception '발송일이 필요합니다.'; end if;
  if p_ship_date >= v_today then
    raise exception '오늘·앞날(%)은 자동 기록하지 않습니다.', p_ship_date;
  end if;
  if p_ship_date < v_today - 7 then
    raise exception '7일보다 오래된 날짜(%)는 자동 기록하지 않습니다.', p_ship_date;
  end if;

  -- 발송일의 요일키 — 재고 차감 대상 품목 필터(stock_ship_out 과 같은 규칙).
  v_dow := extract(dow from p_ship_date)::int;
  v_day := case v_dow
             when 1 then 'mon' when 2 then 'tue' when 3 then 'wed'
             when 4 then 'thu' when 5 then 'fri' else null end;

  foreach v_id in array coalesce(p_order_ids, array[]::uuid[]) loop
    -- 정기 주문(확정 상태)만.
    if not exists (
      select 1 from public.orders o
       where o.id = v_id
         and o.order_type = '구독'
         and o.status in ('입금확인','배송준비','배송중','배송완료')
    ) then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    -- 관리자가 이 회차의 자동 기록을 취소했다 — 다시 만들지 않는다.
    if exists (
      select 1 from public.order_events e
       where e.order_id = v_id
         and e.event = 'shipment_auto_undone'
         and e.meta->>'ship_date' = to_char(p_ship_date, 'YYYY-MM-DD')
    ) then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    -- 같은 (주문, 발송일)은 한 번만. 사람이 먼저 눌렀으면 충돌 → 아무것도 하지 않는다.
    --   출고 시각은 그 발송일 정오(KST)로 둔다 — 지금 시각을 넣으면 '오늘 나간 것'처럼 보인다.
    insert into public.shipment_log (order_id, ship_date, shipped_at, auto_recorded_at)
      values (
        v_id,
        p_ship_date,
        (p_ship_date::timestamp + interval '12 hours') at time zone 'Asia/Seoul',
        now()
      )
      on conflict (order_id, ship_date) do nothing;
    get diagnostics v_inserted = row_count;
    if v_inserted = 0 then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    -- 재고: 출고 버튼과 같은 품목·같은 잠금 순서. 모자라면 그 품목만 건너뛴다(막지 않는다).
    for v_rec in
      select product_id, sum(qty)::int as qty
        from public.order_items
       where order_id = v_id
         and (delivery_day is null or delivery_day = v_day)
       group by product_id
       order by product_id
    loop
      select stock into v_stock from public.product_catalog
        where id = v_rec.product_id for update;
      if not found then continue; end if;
      if v_stock is null then continue; end if;       -- 무제한 품목
      if v_stock - v_rec.qty < 0 then continue; end if; -- 모자람 — 기록은 남기고 차감만 건너뜀
      update public.product_catalog set stock = v_stock - v_rec.qty where id = v_rec.product_id;
      insert into public.stock_movements (product_id, delta, kind, ref_order_id, note, created_by)
        values (v_rec.product_id, -v_rec.qty, '출고', v_id,
                to_char(p_ship_date, 'YYYY-MM-DD') || ' 배송 출고(자동 기록)', null);
    end loop;

    insert into public.order_events (order_id, event, reason, actor_id, meta)
      values (v_id, 'shipment_auto_recorded',
              '출고 버튼이 눌리지 않아 시스템이 문자 없이 출고로 기록',
              null,
              jsonb_build_object('ship_date', to_char(p_ship_date, 'YYYY-MM-DD')));
    v_recorded := v_recorded || v_id;
  end loop;

  return jsonb_build_object(
    'recorded', coalesce(array_length(v_recorded, 1), 0),
    'skipped',  v_skipped,
    'order_ids', to_jsonb(v_recorded)
  );
end;
$$;

revoke all on function public.auto_record_shipments(text, date, uuid[]) from public;
grant execute on function public.auto_record_shipments(text, date, uuid[]) to anon, authenticated;


create or replace function public.admin_undo_auto_shipment(
  p_order_id  uuid,
  p_ship_date date
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_row public.shipment_log%rowtype;
  v_mov record;
begin
  if not public.is_admin() then raise exception '관리자만 가능합니다.'; end if;
  if p_order_id is null or p_ship_date is null then
    raise exception '주문·발송일이 필요합니다.';
  end if;

  select * into v_row
    from public.shipment_log
   where order_id = p_order_id and ship_date = p_ship_date
   for update;
  if not found then
    raise exception '그 날짜의 출고 기록이 없습니다.';
  end if;
  if v_row.auto_recorded_at is null then
    raise exception '자동 기록이 아닙니다. 직접 누른 출고는 여기서 취소할 수 없습니다.';
  end if;
  if v_row.tracking_no is not null or v_row.delivered_at is not null then
    raise exception '송장이나 배송완료가 기록된 회차는 취소할 수 없습니다.';
  end if;

  -- 자동 기록이 뺀 재고만 되돌린다(메모로 그 차감분을 찾는다).
  for v_mov in
    select m.product_id, m.delta
      from public.stock_movements m
     where m.ref_order_id = p_order_id
       and m.kind = '출고'
       and m.note = to_char(p_ship_date, 'YYYY-MM-DD') || ' 배송 출고(자동 기록)'
     order by m.product_id
  loop
    update public.product_catalog
       set stock = stock - v_mov.delta        -- delta 는 음수 → 그만큼 되돌아온다
     where id = v_mov.product_id and stock is not null;
    insert into public.stock_movements (product_id, delta, kind, ref_order_id, note, created_by)
      values (v_mov.product_id, -v_mov.delta, '조정', p_order_id,
              to_char(p_ship_date, 'YYYY-MM-DD') || ' 자동 출고 기록 취소', auth.uid());
  end loop;

  delete from public.shipment_log where id = v_row.id;

  -- 이 이력이 '다시 자동 기록하지 말라'는 표식이다(auto_record_shipments 가 읽는다).
  insert into public.order_events (order_id, event, reason, actor_id, meta)
    values (p_order_id, 'shipment_auto_undone',
            '자동 출고 기록 취소 — 실제로 보내지 않은 회차',
            auth.uid(),
            jsonb_build_object('ship_date', to_char(p_ship_date, 'YYYY-MM-DD')));

  return jsonb_build_object('status', 'undone');
end;
$$;

revoke all     on function public.admin_undo_auto_shipment(uuid, date) from public;
revoke execute on function public.admin_undo_auto_shipment(uuid, date) from anon;
grant  execute on function public.admin_undo_auto_shipment(uuid, date) to authenticated;
