-- Smoother VNC over slow links. Run after creating the VNC connection in the Guacamole UI:
-- NOTE: never use color-depth 8: macOS Screen Sharing only supports 16 or 32 bit pixels and drops the connection.
--   docker compose exec -T postgres psql -U guacamole -d guacamole_db < tune-vnc-connection.sql
insert into guacamole_connection_parameter (connection_id,parameter_name,parameter_value)
select connection_id,'color-depth','16' from guacamole_connection where protocol='vnc'
on conflict (connection_id,parameter_name) do update set parameter_value='16';
insert into guacamole_connection_parameter (connection_id,parameter_name,parameter_value)
select connection_id,'cursor','local' from guacamole_connection where protocol='vnc'
on conflict (connection_id,parameter_name) do update set parameter_value='local';
-- Slow link: maximum compression, best quality hint (may be ignored by macOS Screen Sharing).
insert into guacamole_connection_parameter (connection_id,parameter_name,parameter_value)
select connection_id,'compress-level','9' from guacamole_connection where protocol='vnc'
on conflict (connection_id,parameter_name) do update set parameter_value='9';
insert into guacamole_connection_parameter (connection_id,parameter_name,parameter_value)
select connection_id,'quality-level','9' from guacamole_connection where protocol='vnc'
on conflict (connection_id,parameter_name) do update set parameter_value='9';
