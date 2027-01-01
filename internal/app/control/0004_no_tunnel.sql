-- Version 0.1 could run a Cloudflare tunnel in its own container. Rules that let in the tunnel only now let in nobody from outside.
update settings set value = replace(value::text, '"mode": "tunnel"', '"mode": "internal"')::jsonb where key = 'access';
update projects set settings = jsonb_set(settings, '{access,mode}', '"internal"') where settings -> 'access' ->> 'mode' = 'tunnel';
delete from settings where key = 'tunnel';
delete from secrets where key = 'tunnel';
