#!/bin/bash
# ═══════════════════════════════════════════════════════════════════
#  Diagnostic complet de l'écran ST7735S — OLA DMX Console
#  Usage :  bash diag-display.sh
#  Puis colle toute la sortie dans la conversation.
# ═══════════════════════════════════════════════════════════════════
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SVC="ola-dmx-console"

echo "════════ 1. Périphériques SPI ════════"
ls -l /dev/spidev* 2>&1 || echo "AUCUN /dev/spidev — SPI désactivé"

echo ""
echo "════════ 2. Utilisateur du service ════════"
SVC_USER=$(systemctl show "$SVC" -p User --value 2>/dev/null)
[ -z "$SVC_USER" ] && SVC_USER="root"
echo "Service configuré pour l'utilisateur : $SVC_USER"
echo "Utilisateur courant (toi)            : $(whoami)"
echo "Service actif ?                      : $(systemctl is-active $SVC 2>/dev/null)"

echo ""
echo "════════ 3. luma visible par TOI ════════"
python3 -c "import luma.lcd; print('OK ->', luma.lcd.__file__)" 2>&1 | head -3

echo ""
echo "════════ 4. luma visible par LE SERVICE ════════"
sudo -u "$SVC_USER" -H python3 -c "import luma.lcd; print('OK ->', luma.lcd.__file__)" 2>&1 | head -3

echo ""
echo "════════ 5. Réglage enregistré ════════"
if [ -f "$DIR/console_data.json" ]; then
  grep -o '"display":{[^}]*}' "$DIR/console_data.json" || echo "aucune clé display trouvée"
else
  echo "console_data.json introuvable dans $DIR"
fi

echo ""
echo "════════ 6. Logs écran depuis le démarrage ════════"
sudo journalctl -u "$SVC" -b --no-pager 2>/dev/null | grep -iE "écran|ecran|display" | tail -12
echo "(vide = l'afficheur n'a jamais été lancé)"

echo ""
echo "════════ 7. display.py présent et à jour ? ════════"
if [ -f "$DIR/display.py" ]; then
  echo "trouvé : $DIR/display.py"
  echo -n "rotation par défaut : "; grep -o "DISP_ROTATE', [0-9]" "$DIR/display.py"
  echo -n "broche DC           : "; grep -o "DISP_DC', [0-9]*" "$DIR/display.py"
  echo -n "inversion couleurs  : "; grep -o "DISP_INVERSE', [0-9]" "$DIR/display.py"
else
  echo "display.py INTROUVABLE dans $DIR"
fi

echo ""
echo "════════ 8. Test direct — l'écran doit afficher 12 s ════════"
cd "$DIR" || exit 1
( echo '{"ip":"DIAGNOSTIC","netMode":"LAN","cpu":42,"temp":48,"mem":35,"ola":true,"blackout":false,"master":100,"cue":"Test ecran","clients":1}'; sleep 12 ) | python3 display.py
echo "(fin du test — l'écran s'efface normalement à la sortie)"
