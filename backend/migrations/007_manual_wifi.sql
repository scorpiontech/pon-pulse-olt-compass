-- Não altera perfis existentes. Modo manual aplica WAN sem enviar comandos Wi-Fi.
alter table profile_versions drop constraint profile_versions_wifi_radio_check;
alter table profile_versions add constraint profile_versions_wifi_radio_check
  check (wifi_radio in ('dual_wifi6', 'dual_wifi5', 'single_2g', 'manual'));
