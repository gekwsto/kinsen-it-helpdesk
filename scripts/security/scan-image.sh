#!/bin/sh
# scan-image.sh - run scan-forbidden.sh inside one or more Docker images, safely.
#
# For each IMAGE: a throwaway container is started with no network, no mounts, a read-only root filesystem, all capabilities
# dropped except DAC_READ_SEARCH (to list every directory), no logging driver, and --pull never (only local images). The scanner
# script is passed on stdin; nothing is copied out of the image, nothing is saved or exported. The container is removed (--rm).
#
# Usage (as a docker-capable user; on the Kinsen host wrap it: sg docker -c 'sh scan-image.sh IMAGE'):
#   sh scan-image.sh [--root DIR] IMAGE [IMAGE...]          scan images (default root "/")
#   sh scan-image.sh --container [--root DIR] NAME          list a RUNNING container read-only via `docker exec` - only for a
#                                                           container whose image record no longer exists; same output contract
# Exit code: the most severe result over all targets: 2 error > 1 forbidden content > 3 incomplete > 0 clean.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
SCAN="$HERE/scan-forbidden.sh"
[ -r "$SCAN" ] || { echo "scan-image: scan-forbidden.sh not found next to this script" >&2; exit 2; }
MODE=image
ROOT=/
while [ $# -gt 0 ]; do
  case "$1" in
    --container) MODE=container; shift ;;
    --root) ROOT="$2"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    --) shift; break ;;
    -*) echo "scan-image: unknown option" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ $# -ge 1 ] || { echo "scan-image: no image/container given" >&2; exit 2; }
WORST=0
rank() { case "$1" in 0) echo 0 ;; 3) echo 1 ;; 1) echo 2 ;; *) echo 3 ;; esac; }
keep() { [ "$(rank "$1")" -gt "$(rank "$WORST")" ] && WORST=$1; return 0; }
for T in "$@"; do
  if [ "$MODE" = image ]; then
    ID="$(docker image inspect --format '{{.Id}}' "$T" 2>/dev/null)" || { echo "TARGET	image=$T	error=not-found-locally"; keep 2; continue; }
    echo "TARGET	image=$T	id=$ID	scanned_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    docker run --rm -i --network none --pull never --log-driver none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m \
      --cap-drop ALL --cap-add DAC_READ_SEARCH --security-opt no-new-privileges --user 0:0 \
      --entrypoint sh "$ID" -s -- --root "$ROOT" < "$SCAN"
    RC=$?
  else
    CID="$(docker container inspect --format '{{.Id}} image={{.Image}} running={{.State.Running}}' "$T" 2>/dev/null)" || { echo "TARGET	container=$T	error=not-found"; keep 2; continue; }
    echo "TARGET	container=$T	$CID	scanned_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)	note=read-only listing via exec"
    docker exec -i "$T" sh -s -- --root "$ROOT" < "$SCAN"
    RC=$?
  fi
  case "$RC" in 0|1|2|3) ;; *) RC=2 ;; esac   # docker/sh failure (e.g. image without /bin/sh) counts as an error
  keep "$RC"
done
exit "$WORST"
