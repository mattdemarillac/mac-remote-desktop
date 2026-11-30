#!/bin/sh
# Generate the Guacamole database schema that Postgres loads on first start.
set -eu
mkdir -p init
docker run --rm guacamole/guacamole /opt/guacamole/bin/initdb.sh --postgresql > init/001-initdb.sql
echo "Wrote init/001-initdb.sql"
