#!/usr/bin/env bash
# One-click VPS setup for pi web.
# Clones/updates the repo, creates a locked-down systemd service, a persistent
# token and an Nginx reverse-proxy stub, then verifies the health endpoint.
set -euo pipefail
ORIGINAL_ARGS=("$@")

REPO_URL="${PI_WEB_REPO:-https://github.com/UltraAIBrain/metis.git}"
INSTALL_DIR="${PI_WEB_DIR:-/opt/pi-web}"
SERVICE_USER="${PI_WEB_USER:-piweb}"
PORT="${PI_WEB_PORT:-4321}"
MODE="${PI_WEB_MODE:-auto}"
WORKSPACE="${PI_WEB_CWD:-$INSTALL_DIR/workspace}"
TOKEN_FILE="${PI_WEB_TOKEN_FILE:-/etc/pi-web/token}"
PI_BIN="${PI_WEB_PI:-}"
NODE_BIN="${PI_WEB_NODE:-}"
DOMAIN="${PI_WEB_DOMAIN:-}"
WITH_NGINX=1
DRY_RUN=0

usage() {
	cat <<'USAGE'
用法: sudo bash deploy/vps-setup.sh --domain <域名> [选项]

选项:
  --domain NAME      对外域名，会写入 PI_WEB_ALLOWED_HOSTS（必填）
  --dir PATH         安装目录，默认 /opt/pi-web
  --port N           本地监听端口，默认 4321
  --mode MODE        auto（默认）、lite、standard 或 performance
  --workspace PATH   pi 的工作区目录，默认 <安装目录>/workspace
  --user NAME        运行服务的系统用户，默认 piweb
  --token-file PATH  令牌文件，默认 /etc/pi-web/token
  --pi-bin PATH      pi 可执行文件；不传则让服务自动探测
  --no-nginx         不生成 Nginx 配置
  --dry-run          只打印将要执行的操作，不修改系统
  -h, --help         显示帮助

也可通过同名 PI_WEB_* 环境变量提供默认值。
USAGE
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--domain) DOMAIN="${2:-}"; shift 2 ;;
		--domain=*) DOMAIN="${1#*=}"; shift ;;
		--dir) INSTALL_DIR="${2:-}"; shift 2 ;;
		--dir=*) INSTALL_DIR="${1#*=}"; shift ;;
		--port) PORT="${2:-}"; shift 2 ;;
		--port=*) PORT="${1#*=}"; shift ;;
		--mode) MODE="${2:-}"; shift 2 ;;
		--mode=*) MODE="${1#*=}"; shift ;;
		--workspace) WORKSPACE="${2:-}"; shift 2 ;;
		--workspace=*) WORKSPACE="${1#*=}"; shift ;;
		--user) SERVICE_USER="${2:-}"; shift 2 ;;
		--user=*) SERVICE_USER="${1#*=}"; shift ;;
		--token-file) TOKEN_FILE="${2:-}"; shift 2 ;;
		--token-file=*) TOKEN_FILE="${1#*=}"; shift ;;
		--pi-bin) PI_BIN="${2:-}"; shift 2 ;;
		--pi-bin=*) PI_BIN="${1#*=}"; shift ;;
		--no-nginx) WITH_NGINX=0; shift ;;
		--dry-run) DRY_RUN=1; shift ;;
		-h|--help) usage; exit 0 ;;
		*) printf '未知参数: %s\n' "$1" >&2; usage >&2; exit 2 ;;
	esac
done

die() { printf '错误: %s\n' "$*" >&2; exit 1; }

[[ -n "$DOMAIN" ]] || die "必须用 --domain 指定域名（或设置 PI_WEB_DOMAIN）"
[[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]] || die "域名只能包含字母、数字、点与连字符"
[[ "$PORT" =~ ^[0-9]+$ ]] || die "端口必须是数字"
[[ "$MODE" =~ ^(auto|lite|standard|performance)$ ]] || die "无效运行模式: $MODE"

run() {
	if (( DRY_RUN )); then
		printf '[dry-run]'
		printf ' %q' "$@"
		printf '\n'
	else
		"$@"
	fi
}

write_file() {
	local path="$1"
	if (( DRY_RUN )); then
		printf '[dry-run] 写入 %s\n' "$path"
		cat >/dev/null
	else
		install -d -m 755 "$(dirname "$path")"
		cat > "$path"
	fi
}

if [[ $EUID -ne 0 ]]; then
	if (( DRY_RUN )); then
		printf '[dry-run] 真实执行时会通过 sudo 提权\n'
	else
		command -v sudo >/dev/null 2>&1 || die "请以 root 运行，或安装 sudo"
		exec sudo bash "$0" "${ORIGINAL_ARGS[@]}"
	fi
fi

command -v git >/dev/null 2>&1 || die "需要 git"
if [[ -z "$NODE_BIN" ]]; then
	NODE_BIN="$(command -v node || true)"
fi
[[ -n "$NODE_BIN" ]] || die "需要 Node.js >= 22.19"
NODE_VER="$("$NODE_BIN" -p 'process.versions.node')"
awk -v v="$NODE_VER" 'BEGIN { split(v, a, "."); exit !(a[1] > 22 || (a[1] == 22 && a[2] >= 19)) }' || die "Node.js 版本过低: $NODE_VER"

if [[ -d "$INSTALL_DIR/.git" ]]; then
	printf '更新已有仓库: %s\n' "$INSTALL_DIR"
	run git -C "$INSTALL_DIR" fetch --all --prune
	run git -C "$INSTALL_DIR" pull --ff-only origin main
else
	[[ ! -e "$INSTALL_DIR" ]] || die "$INSTALL_DIR 已存在但不是 git 仓库"
	printf '克隆仓库到: %s\n' "$INSTALL_DIR"
	run git clone "$REPO_URL" "$INSTALL_DIR"
fi

RESOURCE_MODULE="$INSTALL_DIR/src/resources.ts"
if (( DRY_RUN )); then
	RESOURCE_MODULE="$(dirname "$0")/../src/resources.ts"
fi
LIMITS="$("$NODE_BIN" --input-type=module -e '
	import { pathToFileURL } from "node:url";
	const { systemdLimits } = await import(pathToFileURL(process.argv[1]).href);
	console.log(systemdLimits());
' "$RESOURCE_MODULE")"
printf '运行模式: %s\n%s\n' "$MODE" "$LIMITS"

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
	run useradd --system --home-dir /var/lib/pi-web --shell /usr/sbin/nologin "$SERVICE_USER"
fi
run install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 750 "$WORKSPACE"
run install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 750 /var/lib/pi-web
run install -d -m 700 "$(dirname "$TOKEN_FILE")"

if (( DRY_RUN )) || [[ ! -s "$TOKEN_FILE" ]]; then
	TOKEN="$("$NODE_BIN" -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("base64url"))')"
	write_file "$TOKEN_FILE" <<<"$TOKEN"
	run chmod 600 "$TOKEN_FILE"
fi
if (( DRY_RUN )); then
	TOKEN='<运行时生成>'
else
	TOKEN="$(cat "$TOKEN_FILE")"
fi

UNIT=/etc/systemd/system/pi-web.service
PI_ENV=''
if [[ -n "$PI_BIN" ]]; then
	PI_ENV="Environment=\"PI_WEB_PI=$PI_BIN\""
fi
printf '写入 systemd 服务: %s\n' "$UNIT"
write_file "$UNIT" <<EOF
[Unit]
Description=pi web workspace
After=network.target
StartLimitIntervalSec=120
StartLimitBurst=4

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$INSTALL_DIR
Environment="HOST=127.0.0.1"
Environment="PORT=$PORT"
Environment="PI_WEB_MODE=$MODE"
Environment="PI_WEB_CWD=$WORKSPACE"
Environment="PI_WEB_ALLOWED_HOSTS=$DOMAIN"
Environment="PI_WEB_TOKEN_FILE=$TOKEN_FILE"
Environment="PI_WEB_WORKSPACES_FILE=/var/lib/pi-web/workspaces.json"
$PI_ENV
ExecStart=$NODE_BIN $INSTALL_DIR/src/server.ts
$LIMITS
Restart=always
RestartSec=8
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=$WORKSPACE /var/lib/pi-web

[Install]
WantedBy=multi-user.target
EOF
run chmod 644 "$UNIT"

if (( WITH_NGINX )); then
	if command -v nginx >/dev/null 2>&1; then
		NGINX_CONF=/etc/nginx/conf.d/pi-web.conf
		printf '写入 Nginx 配置: %s\n' "$NGINX_CONF"
		write_file "$NGINX_CONF" <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    client_max_body_size 40m;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
    }
}
EOF
		run chmod 644 "$NGINX_CONF"
		run nginx -t
		run systemctl reload nginx
	else
		printf '未检测到 nginx，已跳过反向代理配置。\n' >&2
	fi
fi

run systemctl daemon-reload
run systemctl enable --now pi-web

if (( ! DRY_RUN )); then
	printf '等待服务健康检查…\n'
	healthy=0
	for _ in {1..40}; do
		if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
			healthy=1
			break
		fi
		sleep 0.5
	done
	(( healthy )) || die "健康检查失败，请查看: journalctl -u pi-web -n 50"
fi

printf '\n完成。\n'
printf '登录地址: http://%s/?token=%s\n' "$DOMAIN" "$TOKEN"
printf '令牌文件: %s\n' "$TOKEN_FILE"
printf '服务日志: journalctl -u pi-web -f\n'
printf '\nNginx 配置当前只监听 80。请用 certbot 配置 TLS 后改用 https://%s/?token=<令牌> 。\n' "$DOMAIN"
