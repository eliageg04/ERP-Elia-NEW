#!/bin/bash
# ERP auf dem Mac aktualisieren: neueste Version holen, Pakete installieren,
# bauen und den Dienst neu starten. Aufruf:
#   ~/ERP/ERP-Elia-NEW/scripts/update-mac.sh
set -e
cd "$(dirname "$0")/.."
export PATH="$HOME/ERP/node/bin:$PATH"
echo "→ Neueste Version holen …"
git pull
echo "→ Pakete installieren …"
npm install --no-audit --no-fund
echo "→ Bauen (dauert 1–2 Minuten) …"
npm run build
echo "→ Neu starten …"
launchctl kickstart -k "gui/$(id -u)/com.elia.erp"
echo "✓ Fertig – ERP läuft mit der neuen Version: http://localhost:3999"
