#!/bin/zsh
# Switch the built-in display to a larger-text mode only while a remote (VNC) session is active,
# and back to the normal mode afterwards. Needs: brew install displayplacer
REMOTE_RES=${REMOTE_RES:-1440x810}   # size while connected remotely
REMOTE_SCALING=${REMOTE_SCALING:-on}   # off = real 1x framebuffer (4x fewer pixels than HiDPI); on = sharper text
LOCAL_RES=${LOCAL_RES:-1920x1080}    # normal size at the Mac
VNC_PORT=${VNC_PORT:-5900}
DP=${DP:-/opt/homebrew/bin/displayplacer}
ID=${DISPLAY_ID:-$($DP list | awk '/Persistent screen id/ {print $4; exit}')}
[ -n "$ID" ] || { echo "no display found" >&2; exit 1; }
mode=""; idle=0
while true; do
  if /usr/sbin/lsof -nP -iTCP:$VNC_PORT -sTCP:ESTABLISHED >/dev/null 2>&1; then
    idle=0; want=remote
  else
    idle=$((idle+1)); [ $idle -ge 10 ] && want=local || want=$mode   # ~10 s grace before reverting
  fi
  if [ -n "$want" ] && [ "$want" != "$mode" ]; then
    [ "$want" = remote ] && { r=$REMOTE_RES; sc=$REMOTE_SCALING; } || { r=$LOCAL_RES; sc=on; }
    $DP "id:$ID res:$r hz:60 color_depth:8 scaling:$sc origin:(0,0) degree:0" >/dev/null 2>&1
    mode=$want
  fi
  sleep 1
done
