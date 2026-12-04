#!/usr/bin/env bash
# Starts the stand-alone mode: builds the image and runs it in the background. DOCKER_GID is the group of the
# machine's docker socket, so that a task's shell in the container can use it (without the socket it is 0 and only
# docker is out of reach). SWITCHBOARD_REPO_ROOT, when set, goes through to the container (compose.yaml): the path, in
# the container, of the clone releases are built from; unset, releases come from the public repository.
# With --import <file> (an export package of an install without Docker, docs/design/local-container.md section 9), the
# history is moved into the volumes first, by a throwaway container that reads the file from standard input (so the
# container's uid does not need to read the file, only the user running this), and the container is not started when that fails. SWITCHBOARD_UP_OVERRIDE, when set,
# is one more compose file (the E2E's); COMPOSE_PROJECT_NAME picks another project.
set -eu
file=
case "${1:-}" in
  "") ;;
  --import)
    file=${2:-}
    if [ $# -ne 2 ] || [ ! -f "$file" ] || [ ! -r "$file" ]; then
      echo "usage: bash container/up.sh [--import <export file>]  (the file must exist and be readable by you)" >&2
      exit 2
    fi
    # a relative path is the caller's, before the change to the tree below
    file=$(realpath -- "$file")
    ;;
  *)
    echo "usage: bash container/up.sh [--import <export file>]" >&2
    exit 2
    ;;
esac
cd "$(dirname "$0")/.."
DC=(docker compose -f container/compose.yaml ${SWITCHBOARD_UP_OVERRIDE:+-f "$SWITCHBOARD_UP_OVERRIDE"})
# the container shares the machine's network (compose.yaml): another Switchboard on this machine holds the ports.
# This stack's own running container holds them too, and a re-run (to rebuild or update) recreates it, so it is not asked.
if [ -z "$("${DC[@]}" ps -q --status running switchboard 2>/dev/null)" ]; then
for port in 47831 47841; do
  if (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null; then
    echo "up.sh: 127.0.0.1:$port is already in use (another Switchboard is running on this machine). Stop it first." >&2
    exit 1
  fi
done
fi
if [ -n "$file" ]; then
  if ! DOCKER_GID=$(stat -c %g /var/run/docker.sock 2>/dev/null || echo 0) "${DC[@]}" run --build --rm --no-deps -T --entrypoint bun switchboard \
    /opt/switchboard/packages/core/src/main.ts move-in - < "$file"; then
    echo "up.sh: the import of $file failed and the container was not started (the reason is above)." >&2
    echo "up.sh: if the volumes already hold history, import only goes into empty ones: to take this file's history instead, run 'docker compose -f container/compose.yaml down -v' (it deletes what the container made) and run this again; otherwise fix what is named above and run this again." >&2
    exit 1
  fi
fi
if ! DOCKER_GID=$(stat -c %g /var/run/docker.sock 2>/dev/null || echo 0) "${DC[@]}" up -d --build; then
  # the history is in the volumes now; a second --import would be refused, so the start is retried without it
  [ -z "$file" ] || echo "up.sh: $file was imported, but the container did not start (the reason is above); fix it and run 'bash container/up.sh' without --import." >&2
  exit 1
fi
