#!/usr/bin/env bash
# The E2E of the container's two roles under sb-rescue (container/entrypoint.sh). No real runner, no GitHub.
#   Use only: the container is started against a fake Releases API (container/fake-releases.ts) holding three releases
#     of this tree. It must build v0.1.0 into the sb-home volume with no .git anywhere, listen on the machine's
#     127.0.0.1 only (the daemon and sb-rescue, with nothing on a docker bridge able to reach them), leave v0.2.0 alone when the check of its diff says `concern`,
#     go up to v0.3.0 when the check says `ok`, and still run v0.3.0 after the container is recreated and rebuilt.
#   Move: before that, the history of another environment (HOME /home/old, a fake runner's finished Task, a conversation
#     file and a Knowledge note) is exported with main.ts (the file handed to the user running this, mode 600) and moved into the new
#     volumes by `bash container/up.sh --import <file>` (docs/design/local-container.md, "Moving from an install without Docker"), which also starts the container; a second --import on those volumes must stop with a non-zero exit and start nothing. The use-only checks
#     below then run on that moved home. The Task, its conversation file under the new path and the note must be there
#     after the first start, after down and up, and after the rebuild at the end.
#   Develop: with SWITCHBOARD_REPO_ROOT on a clone in the sb-repos volume it must build the clone's HEAD, go up to a
#     new tag with no check of the diff, and still run it after a recreate.
# The releases run the real core (the newest release, the check's Task, the promotion and sb-rescue's candidate are the
# real code); only the runner is a fake and the check for a new release comes every 2 seconds and its answer is kept 1 second
# (container/release-boot-fake.ts). The fake runner's verdict is read from ~/.switchboard/e2e-verdict.
# Not a step of scripts/ci.ts (not measured under the rootless docker the ci build starts for the steps): the tag CI (scripts/tag-ci.ts) runs it by `sb-offload --size medium 'bash container/e2e-release.sh'`; run it by hand the same way
# It takes a while: each promotion builds a release in the container. The fake boot keeps the daemon's answer about the newest release for 1 second (the real daemon keeps it 10 minutes), so a new release waits only for the next check.
# The project names sb-e2e-release and sb-e2e-clone keep the volumes apart from a real start's (the project
# switchboard), so down -v here cannot touch them. Needs git, jq, curl and tar on the machine.
set -eu
cd "$(dirname "$0")/.."
W=$(mktemp -d "${TMPDIR:-/tmp}/switchboard.e2e-release.XXXXXX")
REPO=$(jq -r '.publicSync.target // empty' ops.config.json)
[ -n "$REPO" ] || { echo "FAIL: ops.config.json names no publicSync.target" >&2; exit 1; }
BASE=http://127.0.0.1:47831
RESCUE=http://127.0.0.1:47841 # the container shares the machine's network (network_mode: host)
API_PORT=8080
API=http://127.0.0.1:$API_PORT # the fake Releases API, published on the machine's loopback for the container to reach
SHA1=$(printf '1%.0s' $(seq 40))
SHA2=$(printf '2%.0s' $(seq 40))
SHA3=$(printf '3%.0s' $(seq 40))
DOCKER_GID=$(stat -c %g /var/run/docker.sock 2>/dev/null || echo 0)
export DOCKER_GID

cat > "$W/release.yaml" <<YAML
services:
  switchboard:
    image: sb-e2e-release
    # a machine made a work machine has container/work-machine.env; the test container must not read it
    env_file: !reset []
    environment:
      SWITCHBOARD_GITHUB_API: $API
  releases:
    image: sb-e2e-release
    pull_policy: never
    ports:
      - "127.0.0.1:$API_PORT:$API_PORT"
    entrypoint: ["bun", "/opt/switchboard/container/fake-releases.ts", "$API_PORT", "$REPO", "/releases"]
    volumes:
      - $W/releases:/releases:ro
YAML
cat > "$W/clone.yaml" <<YAML
services:
  switchboard:
    image: sb-e2e-release
    # a machine made a work machine has container/work-machine.env; the test container must not read it
    env_file: !reset []
    environment:
      SWITCHBOARD_REPO_ROOT: /home/switchboard/repos/switchboard
YAML
PROJECT=sb-e2e-release
OVERRIDE=$W/release.yaml
dc() { docker compose -p "$PROJECT" -f container/compose.yaml -f "$OVERRIDE" "$@"; }
OLD=sb-e2e-old # the container and the volume that stand for the environment moved from
down_all() {
  docker rm -f "$OLD" >/dev/null 2>&1 || true
  docker volume rm "$OLD" >/dev/null 2>&1 || true
  for p in sb-e2e-release:release sb-e2e-clone:clone; do
    docker compose -p "${p%%:*}" -f container/compose.yaml -f "$W/${p##*:}.yaml" down -v --remove-orphans >/dev/null 2>&1 || true
  done
}
fail() {
  echo "FAIL: $*" >&2
  dc logs --no-color --tail 150 >&2 || true
  echo "--- sb-rescue status and history" >&2
  curl -fsS "$RESCUE/api/status" >&2 || true
  echo >&2
  echo "--- the daemon's log" >&2
  dc exec -T switchboard sh -c 'tail -n 80 "$HOME/.switchboard/daemon.log"' >&2 || true
  exit 1
}
cleanup() {
  down_all
  rm -rf "$W" 2>/dev/null || true
}
trap cleanup EXIT

for port in 47831 47841 "$API_PORT"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    echo "FAIL: 127.0.0.1:$port is already in use (a real stand-alone start?)" >&2
    exit 1
  fi
done

wait_for() { # <seconds> <description> <command...>
  local n=$1 what=$2
  shift 2
  for _ in $(seq "$n"); do
    "$@" >/dev/null 2>&1 && return 0
    sleep 1
  done
  fail "timed out: $what"
}
healthy() { curl -fsS "$BASE/api/health" | jq -e '.ok == true'; }
rescue_page() { [ "$(curl -s -o /dev/null -w '%{http_code}' "$RESCUE/")" = 200 ]; }
# the daemon (47831) and sb-rescue (47841) listen on 127.0.0.1 only, and a container on the docker bridge cannot reach them at the
# bridge's gateway (the machine's address on that network)
loopback_only() {
  local port listeners gateway image
  for port in 47831 47841; do
    listeners=$(dc exec -T switchboard sh -c 'cat /proc/net/tcp /proc/net/tcp6' | tr -d '\r' | awk -v p="$(printf ':%04X' "$port")" '$4 == "0A" && index($2, p) { print $2 }')
    [ -n "$listeners" ] || { echo "nothing listens on $port in the container" >&2; return 1; }
    # /proc/net/tcp: 0100007F is 127.0.0.1 (little endian); 0000... is every address
    [ -z "$(echo "$listeners" | grep -Ev '^(0100007F|0000000000000000FFFF00000100007F|00000000000000000000000001000000):')" ] || { echo "port $port listens on more than 127.0.0.1: $listeners" >&2; return 1; }
  done
  gateway=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
  [ -n "$gateway" ] || { echo "no gateway for the bridge network" >&2; return 1; }
  image=$(dc images -q switchboard | head -n 1)
  [ -n "$image" ] || image=sb-e2e-release
  # only curl's own "refused" (7) or "timed out" (28) proves the port is closed to the bridge: a probe that did not
  # run at all (docker 125, no curl 127, ...) proves nothing and fails the check
  for port in 47831 47841; do
    local code=0
    docker run --rm --network bridge --entrypoint curl "$image" -s -o /dev/null --max-time 3 "http://$gateway:$port/" || code=$?
    case $code in
      7|28) ;;
      0) echo "a container on the bridge reached $gateway:$port" >&2; return 1 ;;
      *) echo "the probe on the bridge did not run (exit $code), so $gateway:$port is not shown closed" >&2; return 1 ;;
    esac
  done
}
current() { dc exec -T switchboard sh -c 'basename "$(readlink "$HOME/.switchboard/releases/current")"' | tr -d '\r\n'; }
current_is() { [ "$(current)" = "$1" ]; }
serves() { [ "$(curl -fsS "$BASE/api/health" | jq -r .webRelease)" = "$1" ]; }
review_is() { curl -fsS "$BASE/api/daemon/release" | jq -e --arg tag "$1" --arg state "$2" '.latestRelease.tag == $tag and .review.state == $state'; }
verdict() { dc exec -T switchboard sh -c "echo $1 > \"\$HOME/.switchboard/e2e-verdict\"" || fail "write the verdict $1"; }
publish() { curl -fsS -X POST -d "{\"tag\":\"$1\"}" "$API/e2e/latest" >/dev/null || fail "publish $1 on the fake Releases API"; }
recreated() { # <release> <description>: the version comes from the volume, not from the image
  wait_for 300 "daemon health after $2" healthy
  current_is "$1" || fail "after $2 current is $(current), not $1"
  serves "$1" || fail "after $2 /api/health serves another release than $1"
  echo "after $2: still $1"
}

# what the move brought: the Task by its id (with its folder under the new HOME), its conversation file under the new
# path and not the old one, and the Knowledge note, all in the new volumes
migrated() { # <description>
  curl -fsS "$BASE/api/tasks" | jq -e --arg id "$TASK" 'map(.id) | index($id) != null' >/dev/null || fail "$1: the moved Task $TASK is not in GET /api/tasks"
  [ "$(curl -fsS "$BASE/api/tasks/$TASK" | jq -r .task.cwd)" = /home/switchboard/repos/proj ] || fail "$1: the Task's folder was not relocated"
  curl -fsS "$BASE/api/workspaces" | jq -e 'any(.[]; .path == "/home/switchboard/repos/proj")' >/dev/null || fail "$1: the workspace's path was not relocated"
  dc exec -T switchboard grep -q e2e-mark /home/switchboard/.claude/projects/-home-switchboard-repos-proj/e2e-session-1.jsonl || fail "$1: the conversation file is not under the new path"
  [ -z "$(dc exec -T switchboard sh -c 'ls -d "$HOME"/.claude/projects/-home-old-*' 2>/dev/null)" ] || fail "$1: a conversation folder under the old path is left"
  [ "$(dc exec -T switchboard cat /home/switchboard/Knowledge/note.md | tr -d '\r\n')" = "a note" ] || fail "$1: the Knowledge note is gone"
  echo "$1: the moved Task, its conversation file and the Knowledge note are there"
}

# --- the releases: this tree at HEAD, started by release-boot-fake.ts, one marker file apart
mkdir -p "$W/releases" "$W/tree"
if git rev-parse --git-dir >/dev/null 2>&1; then
  git archive --format=tar HEAD | tar -x -C "$W/tree"
else # sb-offload sends the tracked and untracked files with no .git: the tree as it is (uncommitted edits too), with no dependencies installed
  tar -c --exclude=./node_modules --exclude='*/node_modules' . | tar -x -C "$W/tree"
fi
[ -f "$W/tree/container/release-boot-fake.ts" ] || { echo "FAIL: container/release-boot-fake.ts is not in the tree (commit it first: the releases are made from HEAD)" >&2; exit 1; }
printf 'import { boot } from "../../../container/release-boot-fake.ts";\nawait boot();\n' > "$W/tree/packages/core/src/main.ts"
make_release() { # <tag> <sha>
  local top
  top="$(echo "$REPO" | tr / -)-$(echo "$2" | cut -c1-7)"
  echo "$1" > "$W/tree/e2e-version"
  tar -czf "$W/releases/$1.tar.gz" -C "$W" --transform "s,^tree,$top," tree
  echo "$2" > "$W/releases/$1.sha"
}
make_release v0.1.0 "$SHA1"
make_release v0.2.0 "$SHA2"
make_release v0.3.0 "$SHA3"

down_all

dc build switchboard || fail "image build"

# --- move: another environment's history into the new volumes (docs/design/local-container.md, "Moving from an install without Docker")
# the old environment: a throwaway container of the same image with HOME=/home/old in a volume of its own (a new volume is
# root's, so its owner is set first), running the fake daemon of container/boot-fake.ts. Its repository is directly in
# the HOME (/home/old/proj) and registered as a workspace, so the move has to find both paths itself.
IMAGE=sb-e2e-release
IN=$W/in
mkdir -p "$IN"
docker volume create "$OLD" >/dev/null
docker run --rm --user root -v "$OLD:/home/old" --entrypoint chown "$IMAGE" switchboard:switchboard /home/old || fail "own the old HOME"
docker run -d --name "$OLD" --network host -e HOME=/home/old -v "$OLD:/home/old" --entrypoint bun "$IMAGE" /opt/switchboard/container/boot-fake.ts >/dev/null || fail "start the old environment"
wait_for 90 "the old environment's daemon" healthy
docker exec "$OLD" mkdir -p /home/old/proj /home/old/Knowledge || fail "folders in the old HOME"
docker exec "$OLD" sh -c 'echo "a note" > /home/old/Knowledge/note.md' || fail "the Knowledge note"
curl -fsS -X POST -H 'content-type: application/json' -d '{"path":"/home/old/proj","backlog":"switchboard"}' "$BASE/api/workspaces" >/dev/null || fail "POST /api/workspaces in the old environment"
TASK=$(curl -fsS -X POST -H 'content-type: application/json' \
  -d '{"cwd":"/home/old/proj","title":"moved","prompt":"p","runner":"claude"}' "$BASE/api/tasks" | jq -r .id) || fail "POST /api/tasks in the old environment"
[ -n "$TASK" ] && [ "$TASK" != null ] || fail "no task id from the old environment"
wait_for 60 "the old Task $TASK done" sh -c "[ \"\$(curl -fsS $BASE/api/tasks/$TASK | jq -r .task.status)\" = done ]"
# stop it, then export (the same command as on an install from a Release, there under ~/.switchboard/releases/current)
docker stop "$OLD" >/dev/null || fail "stop the old environment"
docker rm "$OLD" >/dev/null || fail "remove the old container"
# the file is handed to the user running this, readable by that user only: the container's uid 1000 cannot read it
# (unless this user is uid 1000), and up.sh --import must not need it to
docker run --rm --user root -e HOME=/home/old -v "$OLD:/home/old" -v "$IN:/out" --entrypoint bash "$IMAGE" -c "bun /opt/switchboard/packages/core/src/main.ts export /out/history.tar.zst && chown $(id -u):$(id -g) /out/history.tar.zst && chmod 600 /out/history.tar.zst" || fail "export"
[ -s "$IN/history.tar.zst" ] || fail "export wrote no file"
[ "$(stat -c %a:%u "$IN/history.tar.zst")" = "600:$(id -u)" ] || fail "the export file is not mode 600 owned by the user running this"
# the one line of the document: the project and the override file are the E2E's own (up.sh reads them from the environment), the ports are free (the old environment is stopped)
up_import() { COMPOSE_PROJECT_NAME="$PROJECT" SWITCHBOARD_UP_OVERRIDE="$OVERRIDE" bash container/up.sh --import "$1"; }
up_import "$IN/history.tar.zst" || fail "up.sh --import"
echo "move: up.sh --import moved /home/old into the new volumes and started the container"
wait_for 900 "the first release built on the moved home and the daemon healthy" healthy
migrated "after the first start"
# volumes that already hold a Task: --import stops, says why, and starts no new container (the running one is left as it is)
started=$(dc ps -q --status running switchboard)
if up_import "$IN/history.tar.zst" >"$W/again.out" 2>&1; then fail "up.sh --import on volumes that have a Task exited 0"; fi
grep -q 'the container was not started' "$W/again.out" || fail "up.sh --import on volumes that have a Task did not say it did not start the container: $(cat "$W/again.out")"
[ "$(dc ps -q --status running switchboard)" = "$started" ] || fail "up.sh --import on volumes that have a Task started another container"
echo "move: a second --import on volumes with a Task exits non-zero and starts nothing"
dc down || fail "compose down (moved)"
dc up -d || fail "compose up after down (moved)"
recreated "$SHA1" "down and up (moved)"
migrated "after down and up"

# --- use only: from the Releases, with the check of the diff, on the moved home
loopback_only || fail "the daemon or sb-rescue is reachable beyond the machine's 127.0.0.1"
wait_for 30 "the rescue page on the machine's loopback" rescue_page
current_is "$SHA1" || fail "current is $(current), not v0.1.0 ($SHA1)"
[ -z "$(dc exec -T switchboard sh -c 'find "$HOME/.switchboard" -name .git')" ] || fail "a .git under ~/.switchboard"
echo "use only: v0.1.0 runs under sb-rescue, no .git"

verdict concern
publish v0.2.0
wait_for 900 "the check of v0.2.0 ends with a concern" review_is v0.2.0 concern
sleep 10 # several checks for a new release (every 2 seconds) pass with the concern standing
current_is "$SHA1" || fail "v0.2.0 was promoted with a concern: current is $(current)"
echo "use only: v0.2.0 (concern) is not promoted"

verdict ok
publish v0.3.0
wait_for 1500 "v0.3.0 (ok) is promoted" current_is "$SHA3"
wait_for 120 "daemon health on v0.3.0" serves "$SHA3"
echo "use only: v0.3.0 (ok) is promoted"

dc down || fail "compose down"
dc up -d || fail "compose up after down"
recreated "$SHA3" "down and up"
dc up -d --build --force-recreate || fail "compose up --build"
recreated "$SHA3" "a rebuild of the image"
migrated "after the rebuild"
dc down -v --remove-orphans >/dev/null 2>&1 || true

# --- develop: from a clone's tags, no check of the diff
PROJECT=sb-e2e-clone
OVERRIDE=$W/clone.yaml
CLONE=/home/switchboard/repos/switchboard
g() { git -C "$W/tree" -c user.name=e2e -c user.email=e2e@example.com "$@"; }
echo v0.1.0 > "$W/tree/e2e-version"
g init -q -b main
g add -A
g commit -q -m v0.1.0
g tag v0.1.0
C1=$(g rev-parse HEAD)
dc run --rm --no-deps -T --entrypoint bash -v "$W/tree:/src:ro" switchboard -c "cp -r /src $CLONE" || fail "copy the clone into the sb-repos volume"
dc up -d || fail "compose up (clone)"
wait_for 900 "the clone's HEAD built and the daemon healthy" healthy
loopback_only || fail "the daemon or sb-rescue is reachable beyond the machine's 127.0.0.1 (clone)"
wait_for 30 "the rescue page on the machine's loopback (clone)" rescue_page
current_is "$C1" || fail "current is $(current), not the clone's HEAD ($C1)"
echo "develop: the clone's HEAD runs under sb-rescue"
C2=$(dc exec -T switchboard sh -c "cd $CLONE && echo v0.2.0 > e2e-version && git -c user.name=e2e -c user.email=e2e@example.com commit -q -am v0.2.0 && git tag v0.2.0 && git rev-parse HEAD" | tr -d '\r\n') || fail "tag v0.2.0 in the clone"
wait_for 900 "the clone's tag v0.2.0 is promoted" current_is "$C2"
wait_for 120 "daemon health on the clone's v0.2.0" serves "$C2"
[ "$(curl -fsS "$BASE/api/daemon/release" | jq -r '.review // "none"')" = none ] || fail "a check of the diff ran for the clone's own tag"
echo "develop: the tag v0.2.0 is promoted with no check of the diff"
dc down || fail "compose down (clone)"
dc up -d || fail "compose up after down (clone)"
recreated "$C2" "down and up (clone)"
echo "PASS"
