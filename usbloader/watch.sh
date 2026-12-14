#!/usr/bin/env bash
# watch.sh: read-only monitor of the loaded mods over ONE camera connection.
# Samples core-1 jobs, still passes, effect arena (and with --set full the
# graphics heap) every --interval ms, prints one summary line per sample and
# logs <log dir>/watch-<date>.jsonl. No DRAM write (only the debug byte, restored).
# Ctrl-C stops cleanly (a second Ctrl-C quits at once).
#
# The fujimod dev page must run (pnpm run dev). Paste the import line ONCE in its
# console (F12), after F5.
#
#   IMG=<image dir> bash watch.sh [--interval 500] [--duration 60] [--set short|full|matte|focus|controls|pr3463]
#   bash watch.sh --image <image dir> [options]
#
# The stock-only checks (--set pr3463) need no image: run them directly with
#   node usbloader/cli.ts watch --set pr3463 --transport camera
#
# Logs go to $USBLOADER_LOG_DIR, else $USBLOADER_PRIVATE_DIR/logs, else
# xt1-private/logs at the repository root (git-ignored).
HERE=$(cd "$(dirname "$0")" && pwd)
if [ "$1" = "--image" ]; then IMG=$2; shift 2; fi
if [ -z "$IMG" ]; then
  echo "watch.sh: no image. Set IMG=<x70view image dir> or pass --image <dir>." >&2
  echo "          (for the stock-only checks: node usbloader/cli.ts watch --set pr3463 --transport camera)" >&2
  exit 2
fi
if [ ! -f "$IMG/manifest.json" ]; then
  echo "watch.sh: $IMG has no manifest.json (not an x70view image directory)." >&2
  exit 2
fi
echo "image: $IMG"
echo "Open the fujimod dev page, press F5, open the console (F12), then paste the line below ONCE."
node "$HERE/cli.ts" watch --image "$IMG" --transport camera "$@"
