#!/bin/zsh
# Put the built-in display back to its normal "looks like" mode (use if auto-resolution.sh left it in the remote size).
LOCAL_RES=${LOCAL_RES:-1920x1080}
DP=${DP:-/opt/homebrew/bin/displayplacer}
ID=${DISPLAY_ID:-$($DP list | awk '/Persistent screen id/ {print $4; exit}')}
[ -n "$ID" ] || { echo "no display found" >&2; exit 1; }
$DP "id:$ID res:$LOCAL_RES hz:60 color_depth:8 scaling:on origin:(0,0) degree:0"
