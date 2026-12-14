#!/usr/bin/env bash
# load-all.sh: warm-load an x70view xt1-552 image into the X-T1's RAM in ONE
# camera connection (upload, ping, init, hooks: the only safe order). RAM only:
# nothing is written to NAND/flash. A battery pull returns the camera to stock.
#
# Before: pull the battery (OFF/ON does NOT clear the RAM), INSERT THE SD CARD
# (recipes and focus-bkt need it at load time), power on in normal mode, auto
# power-off OFF, plug USB. The fujimod dev page must run (pnpm run dev).
# Run `inspect` on the same image first: every hook must be stockOk.
#
#   IMG=<image dir> bash load-all.sh        or   bash load-all.sh --image <image dir>
#
# Logs go to $USBLOADER_LOG_DIR, else $USBLOADER_PRIVATE_DIR/logs, else
# xt1-private/logs at the repository root (git-ignored).
HERE=$(cd "$(dirname "$0")" && pwd)
if [ "$1" = "--image" ]; then IMG=$2; shift 2; fi
if [ -z "$IMG" ]; then
  echo "load-all.sh: no image. Set IMG=<x70view image dir> or pass --image <dir>." >&2
  exit 2
fi
if [ ! -f "$IMG/manifest.json" ]; then
  echo "load-all.sh: $IMG has no manifest.json (not an x70view image directory)." >&2
  exit 2
fi
echo "image: $IMG"
echo "SD card inserted BEFORE loading? (recipes and focus bracketing need it)"
echo "Open the fujimod dev page, press F5, open the console (F12), then paste the line below ONCE."
node "$HERE/cli.ts" load --image "$IMG" --transport camera "$@" 2>&1 \
  | grep --line-buffered -E "paste|import\(|connected|^===|^OK|FAILED|LOAD|100%|usbloader:"
exit "${PIPESTATUS[0]}"
