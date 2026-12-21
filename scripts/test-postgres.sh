set -eu
pass=$(openssl rand -hex 24)
id=$(docker run --rm --detach --memory 320m --memory-swap 320m --cpus 1 --tmpfs /var/lib/postgresql:rw,size=145m -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$pass" postgres:18-alpine -c shared_buffers=16MB -c max_connections=24)
trap 'docker stop -t 4 "$id" >/dev/null' EXIT
for i in {1..60};do if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres -q;then break;fi;sleep 1;done
port=$(docker port "$id" 5432/tcp|cut -d: -f2)
export METER_TEST_POSTGRES="postgres://postgres:$pass@127.0.0.1:$port/postgres"
bun test tests/postgres.test.ts
