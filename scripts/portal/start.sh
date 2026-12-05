#!/usr/bin/env bash
#
# 以「子应用」方式启动 Dojo：公开路径与端口全部通过环境变量注入。
# Dojo 维护启动脚本；公开路径和监听端口等部署参数由调用方注入。
#
# 用法：
#   DOJO_BASE=/a/dojo/ ./scripts/portal/start.sh start
#   DOJO_BASE=/a/dojo/ ./scripts/portal/start.sh restart
#   ./scripts/portal/start.sh stop
#   ./scripts/portal/start.sh status
#
# 参数：
#   DOJO_BASE  公开子路径（必填，例如 /a/dojo/）
#   DOJO_PORT  监听端口（默认 5173）
#   DOJO_HOST  监听地址（默认 127.0.0.1）
#   DOJO_HMR   设为 1 时打开 HMR（默认关闭）
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${DOJO_PORT:-5173}"
HOST="${DOJO_HOST:-127.0.0.1}"
BASE="${DOJO_BASE:-}"
LOG_DIR="${ROOT_DIR}/logs"
PID_FILE="${LOG_DIR}/portal.pid"
STATE_FILE="${LOG_DIR}/portal.state"
LOG_FILE="${LOG_DIR}/portal.log"
VITE_BIN="${ROOT_DIR}/node_modules/vite/bin/vite.js"
CONFIG="scripts/portal/vite.portal.config.ts"

# 未显式注入参数时，复用上次 start 写到本地的运行态参数。
if [ -f "$STATE_FILE" ]; then
  [ -n "${DOJO_BASE:-}" ] || BASE="$(sed -n 's/^BASE=//p' "$STATE_FILE" | head -n 1)"
  [ -n "${DOJO_PORT:-}" ] || PORT="$(sed -n 's/^PORT=//p' "$STATE_FILE" | head -n 1)"
  [ -n "${DOJO_HOST:-}" ] || HOST="$(sed -n 's/^HOST=//p' "$STATE_FILE" | head -n 1)"
fi

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  # pid 可能被复用：确认命令行确实还是本仓库的 vite。
  tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q "vite" || return 1
  return 0
}

status() {
  if is_running; then
    echo "[Dojo portal] 运行中（pid $(cat "$PID_FILE")）：http://${HOST}:${PORT}${BASE:-/}"
    echo "[Dojo portal] 日志：$LOG_FILE"
  else
    echo "[Dojo portal] 没有在运行"
    return 1
  fi
}

start() {
  if [ -z "$BASE" ]; then
    echo "[Dojo portal] 缺少 DOJO_BASE。示例：DOJO_BASE=/a/dojo/ $0 start" >&2
    exit 2
  fi
  if [ ! -f "$VITE_BIN" ]; then
    echo "[Dojo portal] 找不到 $VITE_BIN，先运行: npm ci" >&2
    exit 1
  fi
  if is_running; then
    echo "[Dojo portal] 已在运行（pid $(cat "$PID_FILE")）"
    status
    return 0
  fi
  mkdir -p "$LOG_DIR"
  (
    cd "$ROOT_DIR"
    DOJO_BASE="$BASE" DOJO_PORT="$PORT" DOJO_HOST="$HOST" setsid node "$VITE_BIN" \
      --config "$CONFIG" --host "$HOST" --port "$PORT" --strictPort \
      >"$LOG_FILE" 2>&1 </dev/null &
    echo $! >"$PID_FILE"
    printf 'PORT=%s\nHOST=%s\nBASE=%s\n' "$PORT" "$HOST" "$BASE" >"$STATE_FILE"
  )
  sleep 1
  if ! is_running; then
    echo "[Dojo portal] 启动失败，日志：$LOG_FILE" >&2
    tail -20 "$LOG_FILE" >&2 || true
    rm -f "$PID_FILE"
    exit 1
  fi
  echo "[Dojo portal] 已启动：http://${HOST}:${PORT}${BASE} （pid $(cat "$PID_FILE")）"
}

stop() {
  if ! is_running; then
    echo "[Dojo portal] 没有在运行"
    rm -f "$PID_FILE" "$STATE_FILE"
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  echo "[Dojo portal] 停止 pid $pid…"
  kill -TERM "$pid" 2>/dev/null || true
  local waited=0
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 50 ]; do
    sleep 0.1
    waited=$((waited + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE" "$STATE_FILE"
  echo "[Dojo portal] 已停止"
}

case "${1:-start}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  restart) stop; start ;;
  *)
    echo "用法: $0 [start|stop|status|restart]" >&2
    exit 2
    ;;
esac
