-- Member profile details + additional information.
-- Safe to run on a database where you already applied these changes by hand (IF NOT EXISTS everywhere).

-- 1) extra personal details on the member profile. profile_pict / signature_pict hold the file name of an
--    uploaded image (stored on the backend server in /uploads, e.g. "profile/3f2c....jpg"), not the image itself.
ALTER TABLE public.users_info_profile
  ADD COLUMN IF NOT EXISTS sex            text,
  ADD COLUMN IF NOT EXISTS religion       text,
  ADD COLUMN IF NOT EXISTS civil_status   text,
  ADD COLUMN IF NOT EXISTS birth_place    text,
  ADD COLUMN IF NOT EXISTS profile_pict   varchar(255),
  ADD COLUMN IF NOT EXISTS signature_pict varchar(255);

-- 2) additional information (one row per member). valid_id_* are the ID type as plain text, id_no_* the ID numbers.
CREATE TABLE IF NOT EXISTS public.users_addi_info (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  users_id          uuid NOT NULL REFERENCES public.users_info_profile(id),
  occupation        text,
  occu_position     text,
  serv_years        text,
  income            varchar(100),
  comp_name         varchar(100),
  emergency_contact varchar(100),
  valid_id_1        varchar(100),
  id_no_1           varchar(50),
  valid_id_2        varchar(100),
  id_no_2           varchar(50)
);

-- one additional-info row per member (lets the app save with INSERT ... ON CONFLICT)
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_addi_info_users ON public.users_addi_info (users_id);
