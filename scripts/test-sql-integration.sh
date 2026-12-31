#!/usr/bin/env bash
# Run from the repository root with Docker, Cargo, OpenSSL and PostgreSQL 16 clients.
# Only the disposable containers below receive database setup commands.
set -euo pipefail
[[ $# == 1 && $1 == --disposable ]] || { echo 'Usage: bash scripts/test-sql-integration.sh --disposable' >&2; exit 2; }
umask 077
# Keep optional local fixtures (agent keys, Docker imports and SSH restarts) out of this run.
for name in "${!ROOKERY_TEST_@}"; do unset "$name"; done
tmp=$(mktemp -d "${TMPDIR:-/tmp}/rookery-sql.XXXXXXXX")
containers=()
cleanup() {
  for ((i=${#containers[@]}-1; i>=0; i--)); do docker rm -fv "${containers[i]}" >/dev/null || true; done
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
start() {
  id=$(docker run -d --rm "$@")
  containers+=("$id")
}
port() {
  local mapping
  mapping=$(docker port "$1" "$2/tcp")
  [[ $mapping =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo 'Expected a private loopback endpoint' >&2; return 1; }
  echo "${mapping##*:}"
}
wait_ready() {
  for _ in {1..90}; do
    if docker exec "$@" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "Fixture $1 did not become ready" >&2
  return 1
}
tests() {
  cargo test --locked -p rookery-core --lib -- --ignored --format pretty --test-threads=1 "$@" | tee "$tmp/results"
  for filter in "$@"; do
    if [[ $filter == real_ ]]; then
      [[ $(grep -Ec '^test sql::manager::tests::([^ ]+::)?real_[^ ]+ \.\.\. ok$' "$tmp/results") -ge 9 ]] ||
        { echo 'Expected at least nine direct SQL tests' >&2; return 1; }
    else
      grep -Eq "^test sql::manager::tests::([^ ]+::)?${filter} \.\.\. ok$" "$tmp/results" ||
        { echo "No passing test for $filter" >&2; return 1; }
    fi
  done
}

if [[ -d /usr/lib/postgresql/16/bin ]]; then export PATH="/usr/lib/postgresql/16/bin:$PATH"; fi
psql --version
for tool in pg_dump pg_restore; do
  "$tool" --version | grep -F 'PostgreSQL) 16.'
done
password=$(openssl rand -hex 20)
if [[ ${GITHUB_ACTIONS:-} == true ]]; then echo "::add-mask::$password"; fi
ssh_image=$(docker build -q -f scripts/fixtures/ssh.Dockerfile scripts/fixtures)
# Expand PGDATA inside the container before starting the server.
# shellcheck disable=SC2016
POSTGRES_PASSWORD=$password start --memory=1g --memory-swap=1g --cgroupns=private \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,nodev,size=512m,mode=0700 \
  -e POSTGRES_PASSWORD -e POSTGRES_USER=rookery_test -e POSTGRES_DB=rookery_test \
  -p 127.0.0.1::5432 -p 127.0.0.1::22 --entrypoint sh postgres:16-alpine -ec '
    test "$(cat /sys/fs/cgroup/memory.swap.max)" = 0
    test "$(cat /sys/fs/cgroup/memory.swap.current)" = 0
    grep -q " $PGDATA tmpfs .*size=524288k" /proc/mounts
    exec docker-entrypoint.sh postgres -c temp_tablespaces=pg_default
  '
pg=$id
MYSQL_ROOT_PASSWORD=$password start --tmpfs /var/lib/mysql:rw,size=640m -e MYSQL_ROOT_PASSWORD -e MYSQL_ROOT_HOST=% -e MYSQL_DATABASE=rookery_test -p 127.0.0.1::3306 mysql:8.0
mysql=$id
MARIADB_ROOT_PASSWORD=$password start --tmpfs /var/lib/mysql:rw,size=640m -e MARIADB_ROOT_PASSWORD -e MARIADB_ROOT_HOST=% -e MARIADB_DATABASE=rookery_test -p 127.0.0.1::3306 mariadb:11.4
maria=$id

# The default temporary tablespace lives under base/. Reject alternate tablespaces,
# relocated WAL and a host where Docker did not enforce the zero-swap limit.
docker exec "$pg" sh -ec '
  test "$(cat /sys/fs/cgroup/memory.swap.max)" = 0
  grep -q " $PGDATA tmpfs .*size=524288k" /proc/mounts
'
wait_ready "$pg" sh -ec 'PGPASSWORD=$POSTGRES_PASSWORD psql -h 127.0.0.1 -U rookery_test -d rookery_test -c "SELECT 1"'
docker exec "$pg" sh -ec '
  for dir in base pg_wal pg_tblspc; do test "$(readlink -f "$PGDATA/$dir")" = "$PGDATA/$dir"; done
  test -z "$(ls -A "$PGDATA/pg_tblspc")"
  test "$(psql -U rookery_test -Atc "SHOW data_directory")" = "$PGDATA"
  test "$(psql -U rookery_test -Atc "SHOW temp_tablespaces")" = pg_default
  createdb -U rookery_test rookery_backup_test
'
wait_ready "$mysql" sh -ec 'MYSQL_PWD=$MYSQL_ROOT_PASSWORD mysql -h 127.0.0.1 -e "SELECT 1"'
wait_ready "$maria" sh -ec 'MYSQL_PWD=$MARIADB_ROOT_PASSWORD mariadb -h 127.0.0.1 -e "SELECT 1"'
docker exec "$mysql" sh -ec 'MYSQL_PWD=$MYSQL_ROOT_PASSWORD mysql -e "CREATE DATABASE rookery_backup_test"'
docker exec "$maria" sh -ec 'MYSQL_PWD=$MARIADB_ROOT_PASSWORD mariadb -e "CREATE DATABASE rookery_backup_test"'

pg_port=$(port "$pg" 5432)
mysql_port=$(port "$mysql" 3306)
maria_port=$(port "$maria" 3306)
export ROOKERY_TEST_PG_URL="postgres://rookery_test:$password@127.0.0.1:$pg_port/rookery_test"
export ROOKERY_TEST_MYSQL_URL="mysql://root:$password@127.0.0.1:$mysql_port/rookery_test"
export ROOKERY_TEST_MARIADB_URL="mariadb://root:$password@127.0.0.1:$maria_port/rookery_test"
tests real_

export ROOKERY_TEST_BACKUP_URL="${ROOKERY_TEST_PG_URL%/*}/rookery_backup_test"
tests native_backup_round_trip postgres_partial_import_cancellation

# Share PostgreSQL's loopback with the SSH fixture. Only the mapped host ports are public to this runner.
ROOKERY_SSH_PASSWORD=$password start --network "container:$pg" -e ROOKERY_SSH_PASSWORD "$ssh_image" sh -ec '
  echo "root:$ROOKERY_SSH_PASSWORD" | chpasswd
  unset ROOKERY_SSH_PASSWORD
  ssh-keygen -A
  exec /usr/sbin/sshd -D -e -o AllowTcpForwarding=yes -o PermitRootLogin=yes
'
wait_ready "$id" sh -ec 'test -s /var/run/sshd.pid'
ssh_port=$(port "$pg" 22)
export ROOKERY_TEST_SSH="root:$password@127.0.0.1:$ssh_port"
export ROOKERY_TEST_SSH_DB="postgres://rookery_test:$password@127.0.0.1:5432/rookery_test"
export ROOKERY_TEST_BACKUP_URL="${ROOKERY_TEST_SSH_DB%/*}/rookery_backup_test"
tests through_a_server_end_to_end ssh_publication_reply_loss server_backup_round_trip

# Use each server's exact client image. Mount only the generated private auth file
# and stream stdin/stdout without a TTY, so compressed SQL stays byte-for-byte intact.
for engine in mysql maria; do
  mkdir "$tmp/$engine"
  if [[ $engine == mysql ]]; then
    export ROOKERY_DB_CONTAINER=$mysql ROOKERY_CLIENT_IMAGE=mysql:8.0
    export ROOKERY_TEST_BACKUP_URL="${ROOKERY_TEST_MYSQL_URL%/*}/rookery_backup_test"
    tools="mysql mysqldump"
  else
    export ROOKERY_DB_CONTAINER=$maria ROOKERY_CLIENT_IMAGE=mariadb:11.4
    export ROOKERY_TEST_BACKUP_URL="${ROOKERY_TEST_MARIADB_URL%/*}/rookery_backup_test"
    tools="mariadb mariadb-dump"
  fi
  for tool in $tools; do
    cat > "$tmp/$engine/$tool" <<'CLIENT'
#!/usr/bin/env bash
set -eu
client=${0##*/}
if [[ $1 == --version ]]; then exec docker exec "$ROOKERY_DB_CONTAINER" "$client" --version; fi
[[ $1 == --defaults-file=* ]] || exit 2
auth=${1#*=}
shift
args=()
while (( $# )); do
  if [[ $1 == --port ]]; then args+=(--port 3306); shift 2; else args+=("$1"); shift; fi
done
exec docker run --rm -i --network "container:$ROOKERY_DB_CONTAINER" \
  --mount "type=bind,source=$auth,target=/run/rookery.cnf,readonly" \
  --entrypoint "$client" "$ROOKERY_CLIENT_IMAGE" --defaults-file=/run/rookery.cnf "${args[@]}"
CLIENT
    chmod 700 "$tmp/$engine/$tool"
  done
  # The application probes MariaDB clients first. Ignore any other host tools.
  if [[ $engine == mysql ]]; then
    for tool in mariadb mariadb-dump; do
      printf '#!/bin/sh\nexit 1\n' > "$tmp/$engine/$tool"
      chmod 700 "$tmp/$engine/$tool"
    done
  fi
  PATH="$tmp/$engine:$PATH" tests native_backup_round_trip
done
