#!/usr/bin/env bash
# Installs the public game server: /opt/diep-game (root-owned, read-only for the service user),
# systemd unit diep-game (user diepgame), behind nginx (diepai.camvan.xyz here; IP:port on other hosts).
# GAME_HOST=ssh-alias runs everything on that host instead of this server (e.g. GAME_HOST=diep-tencent).
#   [BUNDLE=server.js] tools/deploy-game.sh app   build (or take) the server bundle, install app + client + node + uWS, restart
#   tools/deploy-game.sh policy CKPT    export a checkpoint/snapshot and swap it in (the bot reloads it, no restart)
#   tools/deploy-game.sh add CKPT [NAME]  install it only as a model players can switch to in game (bot_model NAME);
#                                       NAME defaults to the snapshot's (snap_00830.0M -> bot_model 830)
#   GAME_HOST=h tools/deploy-game.sh models   copy all models of this server (current.dpol included) to host h
#   GAME_HOST=h tools/deploy-game.sh nginx PORT   nginx on host h serving the game on http://IP:PORT
#   GAME_HOST=h tools/deploy-game.sh mix   install /mix/ and /static/ without restarting the game
#   GAME_HOST=h tools/deploy-game.sh native   install the Native home page without restarting the game
#   tools/deploy-game.sh records        copy the recordings of games against players to runs/records
#                                       (other hosts: runs/records/HOST/; tools/records.py reads both)
#   tools/deploy-game.sh status         service state and the policy in use
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEST=/opt/diep-game
STAGE_BASE=/tmp/opencode
GAME_HOST=${GAME_HOST:-}
if [ -n "$GAME_HOST" ] && ! [[ "$GAME_HOST" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "invalid GAME_HOST: '$GAME_HOST'" >&2
    exit 2
fi

# Runs a shell snippet on the game host (as the deploy user; it uses sudo where needed).
on() {
    if [ -z "$GAME_HOST" ]; then
        bash -c "$1"
    else
        timeout 900 ssh -o BatchMode=yes "$GAME_HOST" "$1" < /dev/null
    fi
}

# Makes local directory $1 available on the game host; prints its path there (a temp dir on other hosts).
send() {
    if [ -z "$GAME_HOST" ]; then
        echo "$1"
        return
    fi
    local dir
    dir=$(on 'mktemp -d /tmp/diep-deploy.XXXXXX')
    tar -C "$1" -czf - . | timeout 900 ssh -o BatchMode=yes "$GAME_HOST" "tar -C '$dir' -xzf -"
    echo "$dir"
}

# Removes what send made on another host.
unsend() {
    if [ -n "$GAME_HOST" ]; then on "rm -rf '$1'"; fi
}

stage_dir() {
    mktemp -d "$STAGE_BASE/diep-game.XXXXXX"
}

# Exports checkpoint $1 into $2/model.dpol.
export_model() {
    "$ROOT/.venv/bin/python" "$ROOT/tools/export_policy.py" "$1" "$2/model.dpol" "${@:3}"
}

case "${1:-}" in
    app)
        # BUNDLE=path installs that prebuilt server.js instead of building the current source (which
        # may already have observation changes that the installed policy was not trained with).
        bundle=${BUNDLE:-}
        if [ -z "$bundle" ]; then
            node "$ROOT/bot/build.mjs"
            bundle="$ROOT/bot/out/server.js"
        fi
        stage=$(stage_dir)
        trap 'rm -rf "$stage"' EXIT
        abi=$(node -p process.versions.modules)
        uws="$ROOT/node_modules/uWebSockets.js"
        mkdir -p "$stage/app/node_modules/uWebSockets.js"
        cp "$bundle" "$stage/app/server.js"
        cp -r "$ROOT/diepcustom/client" "$stage/app/client"
        # Serve the third-party client assets ourselves (see deploy/vendor/README.md).
        cp "$ROOT"/deploy/vendor/{wail.min.js,ubuntu-700-latin.woff2,fonts.css,icon.png} "$stage/app/client/"
        (cd "$stage/app/client" && sha256sum -c --quiet <(sed -n '/^```$/,/^```$/p' "$ROOT/deploy/vendor/README.md" | grep -E '^[0-9a-f]{64} '))
        sed -i -e 's#https://cdn.jsdelivr.net/gh/Qwokka/wail.min.js@5e32d36bd7a5e0830d1ff4b64d3587aea13f77da/wail.min.js#/wail.min.js#' \
            -e 's#https://fonts.googleapis.com/css?family=Ubuntu:700#/fonts.css#' \
            -e 's#https://raw.githubusercontent.com/ABCxFF/diepcustom/main/icon.png#/icon.png#' "$stage/app/client/index.html"
        if grep -qE 'cdn\.jsdelivr\.net|fonts\.googleapis\.com|raw\.githubusercontent\.com' "$stage/app/client/index.html"; then
            echo "index.html still references external assets; update the rewrite rules" >&2
            exit 1
        fi
        # Spectator zoom on the mouse wheel (bot_zoom).
        cat "$ROOT/bot/client/spectator.js" >> "$stage/app/client/input.js"
        # Upgrade-menu previews for the live tank pack.
        cat "$ROOT/bot/client/tank-previews.js" >> "$stage/app/client/config.js"
        cp "$uws/package.json" "$uws/uws.js" "$uws/LICENSE" "$uws/uws_linux_x64_${abi}.node" "$stage/app/node_modules/uWebSockets.js/"
        cp "$ROOT/diepcustom/LICENSE" "$stage/app/LICENSE"
        cp "$(readlink -f "$(command -v node)")" "$stage/node"
        cp "$ROOT/deploy/diep-game.service" "$ROOT/deploy/install-app.sh" "$stage/"
        if [ -n "${STAGE_ONLY:-}" ]; then
            rm -rf "$STAGE_ONLY" && cp -r "$stage" "$STAGE_ONLY"
            echo "staged to $STAGE_ONLY"
            exit 0
        fi
        dir=$(send "$stage")
        on "sudo bash '$dir/install-app.sh' '$dir'"
        unsend "$dir"
        ;;
    policy|add)
        ckpt=${2:?usage: $0 policy CKPT | $0 add CKPT [NAME]}
        name=${3:-$(basename "$ckpt" .pt)}
        if ! [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || [ "$name" = current ]; then
            echo "invalid model name: '$name'" >&2
            exit 2
        fi
        stage=$(stage_dir)
        trap 'rm -rf "$stage"' EXIT
        export_args=()
        if [ "$1" = policy ]; then export_args+=(--classic-only); fi
        export_model "$ckpt" "$stage" "${export_args[@]}"
        dir=$(send "$stage")
        script="sudo install -d -o root -g root -m 755 '$DEST/models'
sudo install -o root -g root -m 644 '$dir/model.dpol' '$DEST/models/.$name.dpol.new'
sudo mv -f '$DEST/models/.$name.dpol.new' '$DEST/models/$name.dpol'"
        if [ "$1" = policy ]; then
            script="$script
sudo install -o root -g root -m 644 '$dir/model.dpol' '$DEST/models/current.dpol.new'
sudo mv -f '$DEST/models/current.dpol.new' '$DEST/models/current.dpol'
if systemctl is-active --quiet diep-game; then echo 'policy $name installed; the running bot picks it up within ~10 s'
else sudo systemctl enable --now diep-game && echo 'policy $name installed, diep-game started'; fi"
        else
            script="$script
echo 'model $name installed (in game: bot_model lists the models)'"
        fi
        on "$script"
        unsend "$dir"
        ;;
    models)
        [ -n "$GAME_HOST" ] || { echo "models copies this server's models to GAME_HOST" >&2; exit 2; }
        stage=$(stage_dir)
        trap 'rm -rf "$stage"' EXIT
        cp "$DEST"/models/*.dpol "$stage/"
        dir=$(send "$stage")
        # current.dpol last: the bot reloads it when it changes.
        on "set -e; sudo install -d -o root -g root -m 755 '$DEST/models'
for f in '$dir'/*.dpol; do b=\$(basename \"\$f\"); [ \"\$b\" = current.dpol ] && continue
  sudo install -o root -g root -m 644 \"\$f\" '$DEST/models/'.\"\$b\".new && sudo mv -f '$DEST/models/'.\"\$b\".new '$DEST/models/'\"\$b\"; done
sudo install -o root -g root -m 644 '$dir/current.dpol' '$DEST/models/current.dpol.new'
sudo mv -f '$DEST/models/current.dpol.new' '$DEST/models/current.dpol'
echo \"\$(ls '$DEST/models' | grep -c '\\.dpol\$') models on $GAME_HOST\"
# A fresh host (app installed before any policy) starts now; a running game just reloads current.dpol.
if [ -f /etc/systemd/system/diep-game.service ] && ! systemctl is-active --quiet diep-game; then
  sudo systemctl enable --now diep-game && echo 'diep-game started'; fi"
        unsend "$dir"
        ;;
    nginx)
        [ -n "$GAME_HOST" ] || { echo "this server's nginx site is deploy/diepai.camvan.xyz.nginx" >&2; exit 2; }
        port=${2:?usage: GAME_HOST=h $0 nginx PORT}
        [[ "$port" =~ ^[0-9]+$ ]] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ] && [ "$port" -ne 8091 ] || { echo "invalid port '$port'" >&2; exit 2; }
        stage=$(stage_dir)
        trap 'rm -rf "$stage"' EXIT
        sed "s/@PORT@/$port/g" "$ROOT/deploy/diep-game-ip.nginx" > "$stage/diep-game.conf"
        dir=$(send "$stage")
        on "set -e; command -v nginx >/dev/null || (sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx >/dev/null)
sudo install -o root -g root -m 644 '$dir/diep-game.conf' /etc/nginx/sites-available/diep-game.conf
sudo ln -sf /etc/nginx/sites-available/diep-game.conf /etc/nginx/sites-enabled/diep-game.conf
if [ '$port' = 80 ]; then sudo rm -f /etc/nginx/sites-enabled/default; fi
 sudo nginx -t
 sudo systemctl enable --now nginx >/dev/null 2>&1
 sudo systemctl reload nginx && echo 'nginx serves the game on port $port'"
        unsend "$dir"
        ;;
    mix|native)
        if [ "$1" = mix ]; then
            node "$ROOT/client/build.mjs"
            dir=$(send "$ROOT/client/out/mix")
            dest="$DEST/mix"
            files='app.js app.js.map config.js mix.css mix.js native.html legacy.html wasm.html wasm-socket.js index.html'
        else
            node "$ROOT/client/build.mjs" --native-only
            dir=$(send "$ROOT/client/out")
            dest="$DEST/native-home"
            files='app.js app.js.map index.html'
        fi
        on "set -e; sudo install -d -o root -g root -m 755 '$dest'
 for f in $files; do
   sudo install -o root -g root -m 644 '$dir'/\"\$f\" '$dest'/.\"\$f\".new
   sudo mv -f '$dest'/.\"\$f\".new '$dest'/\"\$f\"
 done"
        unsend "$dir"
        ;;
    records)
        if [ -z "$GAME_HOST" ]; then
            mkdir -p "$ROOT/runs/records"
            sudo rsync -a "$DEST/records/" "$ROOT/runs/records/"
            sudo chown -R "$(id -u):$(id -g)" "$ROOT/runs/records"
        else
            mkdir -p "$ROOT/runs/records/$GAME_HOST"
            rsync -a -e "ssh -o BatchMode=yes" --rsync-path="sudo rsync" "$GAME_HOST:$DEST/records/" "$ROOT/runs/records/$GAME_HOST/"
        fi
        echo "$(find "$ROOT/runs/records" -name '*.jsonl.gz' | wc -l) sessions in $ROOT/runs/records ($(du -sh "$ROOT/runs/records" | cut -f1))"
        ;;
    status)
        on "systemctl status diep-game --no-pager | head -5
sudo journalctl -u diep-game --no-pager -n 30 | grep '\[bot\]' | tail -3
echo \"models: \$(ls '$DEST/models' | grep '\.dpol\$' | grep -v '^current\.dpol\$' | sed 's/\.dpol\$//' | tr '\n' ' ')\""
        ;;
    *)
        sed -n '2,16p' "$0"
        exit 2
        ;;
esac
