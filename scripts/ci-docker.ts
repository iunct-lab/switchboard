/**
 * Docker in the steps of a build off the host (`ciScript`): the lines that start a rootless dockerd for the steps' user and stop it, and the line that points the steps at it.
 * The method (and why it keeps the build role's credentials from a step that has docker): docs/design/local-ci-offload.md "Docker in the build's steps".
 * The lines run in the one private mount namespace the build's root script opens, after the mask over `/codebuild/output/tmp` and before the steps' PID namespace,
 * so a container the daemon starts and the steps' own login see the same masked directory.
 */

const USER = "switchboard";
const DATA_ROOT = `/home/${USER}/docker`;
const LOG = `/home/${USER}/dockerd.log`;
/** Seconds the daemon gets to answer (the measured start is a few seconds; a slow build still has room). */
export const DOCKERD_WAIT_SECONDS = 120;

/** Seconds one `docker info` probe may take: a socket that takes the connection and never answers must not hold the wait past its limit. */
const PROBE_SECONDS = 5;

/**
 * The root shell's lines that start the daemon as the steps' user from an empty environment and wait for it; a daemon that does not answer within
 * `DOCKERD_WAIT_SECONDS` (counted by the clock, each probe bounded too) stops the build in the script's own `sb-setup:` form.
 * An image without the rootless daemon (a `ci` stage from a tree before it was added: an older tag, a base branch without it) starts none and the
 * steps run as they did there, without docker.
 */
export function dockerSetupLines(): string[] {
  const probe = `timeout -k 2 ${PROBE_SECONDS} env DOCKER_HOST=unix:///run/user/$U/docker.sock docker info >/dev/null 2>&1`;
  return [
    "if command -v dockerd-rootless.sh >/dev/null 2>&1; then",
    `U=$(id -u ${USER}) && install -d -o ${USER} -m 700 /run/user/$U || { echo "sb-setup: dockerd の実行用フォルダを作れない"; exit 1; }`,
    // `env -i`: the daemon, a long-lived process, must not carry the root shell's environment (the build role's credential variables) by any route
    `setpriv --reuid=${USER} --regid=${USER} --init-groups env -i PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/home/${USER} XDG_RUNTIME_DIR=/run/user/$U dockerd-rootless.sh --storage-driver vfs --data-root ${DATA_ROOT} </dev/null >${LOG} 2>&1 &`,
    `ok=; end=$(( $(date +%s) + ${DOCKERD_WAIT_SECONDS} )); while [ "$(date +%s)" -lt "$end" ]; do ${probe} && { ok=1; break; }; sleep 0.5; done`,
    `[ -n "$ok" ] || { echo "sb-setup: dockerd が起動しない"; tail -n 5 ${LOG}; exit 1; }`,
    "else echo \"dockerd: this image has no rootless dockerd; the steps run without docker\"; fi",
  ];
}

/** The steps' own lines: the daemon's socket (the login `su -` clears the environment, so it is set here, not inherited). */
export function dockerStepLines(): string[] {
  return ["export DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock"];
}

/** The root shell's line after the steps: every process of the steps' user, the daemon's included, ends with the build. */
export function dockerStopLines(): string[] {
  return [`pkill -u ${USER} >/dev/null 2>&1 || true`];
}
