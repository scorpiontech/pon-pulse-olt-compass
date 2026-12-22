-- Rádio Wi-Fi da ONT nos perfis "router": escolhe a sequência de Wi-Fi que a OLT aceita.
--   dual_wifi6: 2,4 e 5 GHz com padrão Wi-Fi 6; dual_wifi5: 2,4 e 5 GHz sem ax;
--   single_2g: banda única (a OLT recusa o 5 GHz nesse tipo de ONT).
-- Fica vazio nos perfis bridge e veip. Perfis "router" já existentes usavam a sequência Wi-Fi 6.
alter table profile_versions
  add column wifi_radio text check (wifi_radio in ('dual_wifi6', 'dual_wifi5', 'single_2g'));

update profile_versions set wifi_radio = 'dual_wifi6' where service_type = 'router';
