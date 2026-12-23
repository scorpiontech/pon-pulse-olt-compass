-- Tipo com que a ONU é autorizada na OLT, quando difere do que a OLT informa na descoberta.
-- A HG6145D aparece como 5506-SFU, tipo que recusa o Wi-Fi de 5 GHz; autorizada como HG6145E
-- a OLT aceita os dois rádios. Vazio = usa o tipo informado pela OLT (como até aqui).
alter table profile_versions
  add column onu_type text check (onu_type ~ '^[A-Za-z0-9_.-]{1,32}$');
