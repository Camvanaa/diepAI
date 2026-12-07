#!/usr/bin/env bash
# Run as root on the game host by tools/deploy-game.sh app: installs a staged app into /opt/diep-game
# (root-owned, read-only for the service user diepgame) and restarts the diep-game unit.
#   install-app.sh STAGE    STAGE holds app/ (server.js, client, uWebSockets.js), node and diep-game.service
set -euo pipefail
S=${1:?usage: install-app.sh STAGE}
DEST=/opt/diep-game
id diepgame >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin diepgame
install -d -o root -g root -m 755 "$DEST" "$DEST/models"
install -o root -g root -m 755 "$S/node" "$DEST/node.new"
mv -f "$DEST/node.new" "$DEST/node"
rm -rf "$DEST/app.new"
cp -r "$S/app" "$DEST/app.new"
chown -R root:root "$DEST/app.new"
chmod -R u=rwX,go=rX "$DEST/app.new"
rm -rf "$DEST/app.old"
if [ -d "$DEST/app" ]; then mv "$DEST/app" "$DEST/app.old"; fi
mv "$DEST/app.new" "$DEST/app"
install -d -o diepgame -g diepgame -m 700 "$DEST/records"
install -o root -g root -m 644 "$S/diep-game.service" /etc/systemd/system/diep-game.service
systemctl daemon-reload
if [ -f "$DEST/models/current.dpol" ]; then
    systemctl enable diep-game >/dev/null 2>&1
    systemctl restart diep-game
    echo "app installed, diep-game restarted"
else
    echo "app installed; install a policy next (tools/deploy-game.sh policy CKPT or models)"
fi
