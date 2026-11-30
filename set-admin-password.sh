#!/bin/sh
# Replace the default guacadmin password (guacadmin/guacadmin) straight in the database.
# The web UI can refuse the change when TOTP is on; this always works.
# Usage: ./set-admin-password.sh   (prompts; nothing is printed or stored)
set -eu
printf 'New guacadmin password: '; stty -echo; read -r PW; stty echo; echo
[ ${#PW} -ge 12 ] || { echo "use at least 12 characters" >&2; exit 1; }
SALT=$(openssl rand -hex 32 | tr a-f A-F)
docker compose exec -T postgres psql -U guacamole -d guacamole_db -v ON_ERROR_STOP=1 -c \
 "update guacamole_user set password_salt=decode('$SALT','hex'),
  password_hash=sha256(convert_to('$PW'||'$SALT','UTF8')), password_date=now()
  where entity_id=(select entity_id from guacamole_entity where name='guacadmin' and type='USER');"
