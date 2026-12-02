-- ※ 2차 독립 검토(2026-12-02 저녁) — 아직 켜면 안 된다.
--   아래 "건너뛰기·정지는 아직 정지 상태다"는 배송일 당일에 정지가 풀리는 경우를 놓쳤다:
--   손님이 출고 뒤 저녁에 '배송 재개'·'건너뛰기 취소'를 누르면(관리자 재개 포함) 22시 명단에
--   다시 올라와, 그날 나가지 않은 상자가 '보낸 것'으로 적힌다. 정지가 언제 풀렸는지 남는
--   기록이 없어 지금의 가드로는 가려낼 수 없다. 켜기 전에 정지 해제 표식(unpaused_on + 트리거)과
--   주문 전체 가드를 넣어야 한다(AGENTS.md). 실행 권한은 걷힌 채로 둔다.
--
-- 미기록 출고 자동 기록 — '그날 밤, 그날 것만' 으로 다시 짠다 (2026-12-02)
--
-- ★ 왜 다시 짜는가
--   migration-auto-record-missed-shipments.sql 의 첫 설계는 '발송일 다음 날 밤에, 지난 며칠의
--   명단을 다시 계산해' 미기록 회차를 메웠다. 독립 검토가 그 설계의 결함을 확인했다 —
--   지난 날짜의 명단을 '지금 상태'로 다시 만들면, 그 사이 바뀐 것이 과거로 새어 들어간다:
--     · '이번 주 건너뛰기' — 건너뛴 날엔 정지 상태라 상자가 안 나가는데, 다음 날 00:15 에
--       자동 재개된다. 그날 밤 명단을 다시 만들면 건너뛴 회차가 '미기록 출고'로 보인다
--       → 손님이 건너뛴 회차를 받은 것으로 적는다(결제 회차 1회 손실). 건너뛸 때마다 생긴다.
--     · 늦은 연장 입금 — 구독이 끝난 손님이 배송 요일이 지난 뒤 연장하면, 연장분 1회차가
--       입금 전 날짜에 '나간 것'으로 적힌다(연장 12회 중 11회만 받는다).
--     · 반대로, 실제로 나간 날 이후에 정지·해지하면 그 회차는 영영 기록되지 않는다.
--   이 함수는 권한을 걷어 한 번도 실행되지 않았다(자동 기록 0건).
--
-- ★ 새 규칙 — 과거를 다시 계산하지 않는다
--   매일 22:00 KST 에 '오늘' 명단의 미기록 정기 회차만 기록한다. 상태가 가장 신선할 때다:
--     · 건너뛰기·정지는 아직 정지 상태다(자동 재개는 00:15) → 명단에 없다.
--     · 출고는 14~16시에 눌린다(최근 5주 226건 전부) → 22시면 그날 출고는 끝났다.
--     · 다음 날 09:00 종료 임박 안내가 돌기 전에 회차가 맞는다.
--   서버가 한 번 더 막는다(예약 함수가 무엇을 넘기든):
--     · 오늘 날짜만, 그리고 KST 20시 이후에만(자정을 넘겨 늦게 돌면 '오늘'이 바뀌어 거절된다).
--     · 회차를 확정한(그 날짜 전에) · 활성 · 정지 아님인 구독의 주문만.
--     · 연장주문의 첫 회차는 입금 확인이 그 날짜 '전'일 때만 — 그날 입금된 연장분은 그날
--       출고에 실리지 못했을 수 있다(모르면 기록하지 않는다. 사람이 누르면 된다).
--     · 관리자가 자동 기록을 취소한 회차는 다시 만들지 않는다.
--   어긋나는 방향은 전부 '기록하지 않음'이다 — 손님이 결제한 회차를 잃지 않는 쪽.
--
-- 취소(admin_undo_auto_shipment): 그 날짜 이후로 회차를 다시 확정한 구독은 거절한다 —
--   기록을 지워도 회차가 줄지 않으므로(확정값에 이미 들어 있다) 회차 확정 화면으로 보낸다.
--
-- 컬럼 근거(운영 DB 2026-12-02): orders.paid_at(확정 연장주문 47건 모두 값 있음),
--   subscription_slots(order_id, status, paused, rounds_confirmed_at), shipment_log.auto_recorded_at.
-- 권한: 시그니처가 같아 기존 권한이 유지된다. 실행 권한(anon·authenticated)은 검토 뒤 따로 준다.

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
  v_hour     int  := extract(hour from (now() at time zone 'Asia/Seoul'))::int;
  v_dow      int;
  v_day      text;
  v_id       uuid;
  v_order    record;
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
  -- 오늘 것만. 지난 날짜는 다시 계산하지 않는다(그 사이 바뀐 상태가 과거로 새어 든다).
  if p_ship_date <> v_today then
    raise exception '자동 기록은 오늘(%) 것만 합니다. 요청: %', v_today, p_ship_date;
  end if;
  -- 그날 출고가 끝난 뒤에만(출고는 14~16시에 눌린다).
  if v_hour < 20 then
    raise exception '자동 기록은 20시(KST) 이후에만 합니다. 지금 %시', v_hour;
  end if;

  -- 발송일의 요일키 — 재고 차감 대상 품목 필터(stock_ship_out 과 같은 규칙).
  v_dow := extract(dow from p_ship_date)::int;
  v_day := case v_dow
             when 1 then 'mon' when 2 then 'tue' when 3 then 'wed'
             when 4 then 'thu' when 5 then 'fri' else null end;

  foreach v_id in array coalesce(p_order_ids, array[]::uuid[]) loop
    -- 정기 주문(확정 상태)만.
    select o.id, o.renews_slot_id, o.paid_at into v_order
      from public.orders o
     where o.id = v_id
       and o.order_type = '구독'
       and o.status in ('입금확인','배송준비','배송중','배송완료');
    if not found then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    -- 회차를 확정한(그 날짜 전에) · 활성 · 정지 아님인 구독만.
    --   확정 전 구독은 달력으로 세므로 기록이 회차에 쓰이지 않는다 — 건드릴 이유가 없다.
    if not exists (
      select 1 from public.subscription_slots s
       where (s.order_id = v_order.id or s.id = v_order.renews_slot_id)
         and s.status = '활성'
         and not coalesce(s.paused, false)
         and s.rounds_confirmed_at is not null
         and s.rounds_confirmed_at < p_ship_date
    ) then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    -- 연장주문의 첫 회차는 입금 확인이 그 날짜 '전'일 때만.
    --   그날(또는 그 뒤) 입금된 연장분은 그날 출고에 실리지 못했을 수 있다. 모르면 건너뛴다.
    if v_order.renews_slot_id is not null
       and not exists (
         select 1 from public.shipment_log sl
          where sl.order_id = v_order.id and sl.ship_date < p_ship_date
       )
       and (v_order.paid_at is null
            or (v_order.paid_at at time zone 'Asia/Seoul')::date >= p_ship_date)
    then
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
    --   출고 시각은 그 발송일 정오(KST)로 둔다 — 상자는 낮에 나갔다.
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
  -- 그 날짜 이후로 회차를 다시 확정했으면 이 기록은 이미 확정값에 들어 있다 — 지워도 회차가
  --   줄지 않는다. '줄었다'고 믿게 두지 않고 회차 확정 화면으로 보낸다.
  if exists (
    select 1
      from public.subscription_slots s
      join public.orders o on o.id = p_order_id
     where (s.order_id = o.id or s.id = o.renews_slot_id)
       and s.rounds_confirmed_at is not null
       and s.rounds_confirmed_at >= p_ship_date
  ) then
    raise exception '이 구독은 그 날짜 이후로 회차를 다시 확정했습니다. 회원·구독의 회차 확정에서 숫자를 고쳐 주세요.';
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
