-- IWB 3 登入帳號：挑人班級的雲端資料表
--
-- 設定步驟（只需做一次）：
--   1. 到 https://supabase.com 建立專案。
--   2. 在專案後台的 SQL Editor 貼上這個檔案的全部內容並執行。
--   3. 到 Authentication > Sign In / Providers > Email，確認已啟用 Email 登入。
--      若關閉「Confirm email」，建立帳號後可立即登入；保持開啟則需先點選確認信裡的連結。
--   4. 到 Project Settings > API Keys（或 Data API），複製專案網址與公開金鑰
--      （anon 或 publishable key），填入 cloud-config.json 後重新打包程式。
--      請勿使用 service_role 或 secret 金鑰。

create table if not exists public.picker_settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  revision bigint not null default 1,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.picker_settings enable row level security;

revoke all on public.picker_settings from anon;
grant select, insert, update on public.picker_settings to authenticated;

-- 每個帳號只能讀寫自己的班級資料。
drop policy if exists "picker_settings_select_own" on public.picker_settings;
create policy "picker_settings_select_own" on public.picker_settings
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "picker_settings_insert_own" on public.picker_settings;
create policy "picker_settings_insert_own" on public.picker_settings
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "picker_settings_update_own" on public.picker_settings;
create policy "picker_settings_update_own" on public.picker_settings
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
