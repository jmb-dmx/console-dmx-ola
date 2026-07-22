#!/bin/bash
# ═══════════════════════════════════════════════════════════════════
#  OLA DMX Console — Script d'installation
#  Raspberry Pi 4B · Bookworm 64-bit Lite · OLA 0.10.9
#  Usage : bash install.sh
# ═══════════════════════════════════════════════════════════════════

set -e
INSTALL_DIR="/opt/ola-dmx-console"
NODE_MIN_VER=18

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'

info()    { echo -e "${CYAN}[INFO]${NC}  $*"; }
ok()      { echo -e "${GREEN}[  OK]${NC}  $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[FAIL]${NC}  $*"; exit 1; }
header()  { echo -e "\n${BOLD}${CYAN}══ $* ══${NC}"; }

# ── Utilisateur de service ───────────────────────────────────────────
# Le script peut être lancé avec ou sans sudo. Il faut impérativement
# retrouver l'utilisateur RÉEL : olad REFUSE de tourner en root, et sa
# configuration doit vivre dans le home de cet utilisateur.
if [ -n "$SUDO_USER" ] && [ "$SUDO_USER" != "root" ]; then
  SERVICE_USER="$SUDO_USER"
elif [ "$(id -u)" -ne 0 ]; then
  SERVICE_USER="$(id -un)"
else
  error "Ne lance pas ce script directement en root.
        olad refuse de s'exécuter en root et sa configuration serait écrite dans /root.
        Connecte-toi avec ton utilisateur habituel puis relance :  bash install.sh"
fi
USER_HOME="$(getent passwd "$SERVICE_USER" | cut -d: -f6)"
[ -n "$USER_HOME" ] || error "Impossible de déterminer le dossier personnel de $SERVICE_USER"
info "Utilisateur de service : $SERVICE_USER  (home : $USER_HOME)"

echo -e "${BOLD}"
echo "  ╔══════════════════════════════════════╗"
echo "  ║    OLA DMX Console — Installation    ║"
echo "  ╚══════════════════════════════════════╝"
echo -e "${NC}"

# ── 1. Vérification OS ──────────────────────────────────────────────
header "Vérification du système"
if [[ "$(uname -m)" != "aarch64" ]]; then
  warn "Architecture non aarch64 ($(uname -m)) — continuation quand même"
fi
if ! grep -q "bookworm" /etc/os-release 2>/dev/null; then
  warn "OS non Bookworm détecté — continuation quand même"
else
  ok "Raspberry Pi OS Bookworm détecté"
fi

# ── 2. Mise à jour apt ───────────────────────────────────────────────
header "Mise à jour des paquets"
sudo apt-get update -qq
ok "Liste des paquets mise à jour"

# ── 3. Node.js ──────────────────────────────────────────────────────
header "Vérification Node.js"
NEED_NODE=false
if command -v node &>/dev/null; then
  NODE_VER=$(node -e "process.stdout.write(process.versions.node.split('.')[0])")
  if [ "$NODE_VER" -ge "$NODE_MIN_VER" ]; then
    ok "Node.js $(node --version) déjà installé"
  else
    warn "Node.js v$NODE_VER trop ancien (min v$NODE_MIN_VER) — mise à jour"
    NEED_NODE=true
  fi
else
  info "Node.js non trouvé — installation"
  NEED_NODE=true
fi

if $NEED_NODE; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
  ok "Node.js $(node --version) installé"
fi

# ── 4. OLA ──────────────────────────────────────────────────────────
header "Vérification OLA (Open Lighting Architecture)"
if command -v olad &>/dev/null; then
  OLA_VER=$(olad --version 2>&1 | head -1 || echo "inconnu")
  ok "OLA déjà installé : $OLA_VER"
else
  info "Installation d'OLA..."
  sudo apt-get install -y ola ola-python
  ok "OLA installé"
fi

# ── 5. Configuration OLA ─────────────────────────────────────────────
header "Configuration OLA"
OLA_CONF_DIR="$USER_HOME/.ola"
OLA_CONF="$OLA_CONF_DIR/ola-server.conf"
sudo mkdir -p "$OLA_CONF_DIR"
# Reprise de propriété AVANT toute écriture : un ~/.ola laissé par une
# installation en root rendrait les « cat > » ci-dessous impossibles.
sudo chown -R "$SERVICE_USER:$SERVICE_USER" "$OLA_CONF_DIR"

if [ ! -f "$OLA_CONF" ]; then
  cat > "$OLA_CONF" << 'EOF'
http_enable = true
http_port = 9090
rpc_port = 9010
listen_on_all_interfaces = true
EOF
  ok "Fichier de configuration OLA créé"
else
  # S'assurer que http_enable est true
  if ! grep -q "http_enable = true" "$OLA_CONF"; then
    echo "http_enable = true" >> "$OLA_CONF"
    info "http_enable ajouté à la config OLA"
  fi
  ok "Configuration OLA existante conservée"
fi

# Créer un univers 1 si absent
OLA_UNIVERSE_CONF="$OLA_CONF_DIR/ola-universe-store.conf"
if [ ! -f "$OLA_UNIVERSE_CONF" ]; then
  cat > "$OLA_UNIVERSE_CONF" << 'EOF'
[1]
id = 1
name = Principal
merge_mode = LTP
EOF
  ok "Univers DMX 1 configuré"
fi

# Les fichiers de configuration doivent appartenir à l'utilisateur du service :
# olad les réécrit à l'arrêt et échouerait s'ils appartenaient à root.
sudo chown -R "$SERVICE_USER:$SERVICE_USER" "$OLA_CONF_DIR" 2>/dev/null || true

# ── 5b. Sortie DMX sur GPIO (module RS485 sur l'UART) ────────────────
header "Sortie DMX sur GPIO (RS485)"
if [ -z "$DMX_UART" ]; then
  read -rp "Utiliser un module RS485 sur le GPIO pour l'univers 1 ? [o/N] : " DMX_UART </dev/tty || DMX_UART="n"
fi
if [[ "$DMX_UART" =~ ^[oOyY]$ ]]; then
  BOOTCFG="/boot/firmware/config.txt"
  [ -f "$BOOTCFG" ] || BOOTCFG="/boot/config.txt"
  BOOTCMD="/boot/firmware/cmdline.txt"
  [ -f "$BOOTCMD" ] || BOOTCMD="/boot/cmdline.txt"

  # UART matériel actif + Bluetooth désactivé (sinon on hérite du mini-UART,
  # dont l'horloge dérive avec la charge CPU : DMX instable)
  grep -q "^enable_uart=1"        "$BOOTCFG" || echo "enable_uart=1"        | sudo tee -a "$BOOTCFG" >/dev/null
  grep -q "^dtoverlay=disable-bt" "$BOOTCFG" || echo "dtoverlay=disable-bt" | sudo tee -a "$BOOTCFG" >/dev/null
  ok "UART matériel activé (Bluetooth désactivé) dans $(basename "$BOOTCFG")"

  # Libérer le port : pas de console série dessus
  if grep -q "console=serial0" "$BOOTCMD" 2>/dev/null; then
    sudo sed -i 's/console=serial0,[0-9]*\s*//' "$BOOTCMD"
    ok "Console série retirée de cmdline.txt"
  fi
  sudo systemctl disable --now serial-getty@ttyAMA0.service >/dev/null 2>&1
  sudo systemctl disable --now hciuart.service >/dev/null 2>&1
  ok "Services occupant le port série désactivés"

  # Droits d'accès au port série pour l'utilisateur du démon OLA
  sudo usermod -aG dialout "$SERVICE_USER" 2>/dev/null
  ok "$SERVICE_USER ajouté au groupe dialout"

  # Plugin UART d'OLA. IMPORTANT : olad réécrit ses fichiers de configuration
  # en s'arrêtant — on l'arrête donc AVANT d'écrire, sinon la config est perdue.
  sudo systemctl stop olad >/dev/null 2>&1
  cat > "$OLA_CONF_DIR/ola-uartdmx.conf" << 'EOF'
enabled = true
device = /dev/ttyAMA0
/dev/ttyAMA0-break = 100
/dev/ttyAMA0-malf = 100
EOF
  sudo chown "$SERVICE_USER:$SERVICE_USER" "$OLA_CONF_DIR/ola-uartdmx.conf" 2>/dev/null || true
  ok "Plugin UART d'OLA configuré sur /dev/ttyAMA0"

  warn "Câblage attendu : DI→broche 8 · VCC→2 · GND→6 · DE+RE→1 · A→XLR 3 · B→XLR 2"
  warn "Après redémarrage : patche le port UART sur l'univers 1 dans http://<pi>:9090"
  UART_ENABLED=1
else
  info "Sortie GPIO ignorée — l'USB reste la seule interface DMX"
  UART_ENABLED=0
fi

# ── 5c. Plugins OLA : liste blanche ──────────────────────────────────
# On ne garde QUE ce dont la console a besoin. Les autres plugins scrutent
# des ports série ou SPI et peuvent s'emparer de /dev/ttyAMA0 (RS485) ou
# de /dev/spidev0.0 (écran ST7735S) avant nous.
header "Plugins OLA"
sudo systemctl stop olad >/dev/null 2>&1 || true

# Gardés : usbpro/usbdmx/ftdidmx (interfaces USB DMX) + uartdmx si RS485.
KEEP="usbpro usbdmx ftdidmx"
[ "$UART_ENABLED" = "1" ] && KEEP="$KEEP uartdmx"

# Désactivés : réseau non utilisé, protocoles exotiques, et surtout
# spi/spidmx (conflit écran) et usbserial/stageprofi (conflit RS485).
DISABLE="artnet e131 espnet kinet milinst nanoleaf opendmx osc pathport
         renard sandnet shownet spi spidmx stageprofi usbserial karate
         dmx4linux gpio dummy"

for p in $DISABLE; do
  case " $KEEP " in *" $p "*) continue ;; esac
  F="$OLA_CONF_DIR/ola-$p.conf"
  if [ -f "$F" ]; then
    sed -i 's/^enabled *= *true/enabled = false/' "$F" 2>/dev/null
  else
    # Le fichier n'existe pas encore (olad ne l'écrit qu'au premier lancement) :
    # on le crée déjà désactivé pour que le plugin ne démarre jamais.
    echo "enabled = false" > "$F" 2>/dev/null
  fi
done

# Les plugins gardés doivent être explicitement activés.
for p in $KEEP; do
  F="$OLA_CONF_DIR/ola-$p.conf"
  if [ -f "$F" ]; then
    grep -q "^enabled" "$F" && sed -i 's/^enabled *= *false/enabled = true/' "$F" \
                            || echo "enabled = true" >> "$F"
  else
    echo "enabled = true" > "$F"
  fi
done

sudo chown -R "$SERVICE_USER:$SERVICE_USER" "$OLA_CONF_DIR" 2>/dev/null || true
ok "Plugins actifs : $KEEP"
info "Plugins désactivés : réseau, SPI (conflit écran), série concurrents"

# ── 6. Service OLA (systemd) ─────────────────────────────────────────
header "Service OLA systemd"
OLA_SERVICE="/etc/systemd/system/olad.service"
# Toujours régénéré : un service hérité d'une installation précédente peut
# pointer vers le mauvais utilisateur (olad refuse de tourner en root).
sudo systemctl stop olad >/dev/null 2>&1 || true
sudo tee "$OLA_SERVICE" > /dev/null << EOF
[Unit]
Description=Open Lighting Architecture Daemon
After=network.target

[Service]
Type=simple
User=$SERVICE_USER
ExecStart=/usr/bin/olad --config-dir $OLA_CONF_DIR
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable olad >/dev/null 2>&1
ok "Service olad écrit et activé (utilisateur : $SERVICE_USER)"

# ── 7. Copie des fichiers de la console ──────────────────────────────
header "Installation de la console DMX"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Créer le dossier d'installation.
# -R indispensable : une installation précédente lancée en root laisse des
# fichiers appartenant à root, que l'utilisateur ne peut plus ni écraser ni
# copier ensuite (scp, SFTP, cp...).
sudo mkdir -p "$INSTALL_DIR"
sudo chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
sudo chmod -R u+rwX,g+rX "$INSTALL_DIR"

# Copie robuste : passe par sudo puis rétablit la propriété, donc elle
# aboutit quel que soit l'état des droits trouvé sur place.
install_file() {
  sudo cp -f "$1" "$2" || return 1
  sudo chown "$SERVICE_USER:$SERVICE_USER" "$2/$(basename "$1")"
  sudo chmod u+rw "$2/$(basename "$1")"
}

# Copier les fichiers
# Fichiers obligatoires (l'install échoue s'ils manquent)
for f in server.js index.html; do
  [ -f "$SCRIPT_DIR/$f" ] || error "Fichier obligatoire introuvable dans $SCRIPT_DIR : $f"
  install_file "$SCRIPT_DIR/$f" "$INSTALL_DIR" || error "Impossible de copier $f dans $INSTALL_DIR"
done
ok "server.js + index.html copiés dans $INSTALL_DIR"

# Fichiers de données / support (copiés s'ils existent, sinon avertissement)
#  - ofl-library.json   : bibliothèque OFL (620 fixtures) — sans elle la recherche OFL est désactivée
#  - console_data.json  : scènes, chases, cuelists, fixtures, groupes — sans lui la console démarre vide
#  - dmx-network-setup.sh : gestionnaire réseau AP/WiFi/Ethernet (requis par server.js)
#  - *_state.json / ap_config.env : états régénérés automatiquement, copiés pour préserver la config
#  - three.min.js       : visualiseur 3D (embarqué, fonctionne hors-ligne)
#  - display.py         : afficheur d'état ST7735S
for f in ofl-library.json three.min.js display.py; do
  if [ -f "$SCRIPT_DIR/$f" ]; then
    install_file "$SCRIPT_DIR/$f" "$INSTALL_DIR" && ok "$f copié" || warn "$f non copié (droits ?)"
  else
    warn "$f absent — la console fonctionnera mais sans ces données"
  fi
done

# ── Données vivantes : JAMAIS écrasées lors d'une mise à jour ────────
# console_data.json contient le show (patch, scènes, cuelists). Le copier
# systématiquement remplaçait le travail réel de la console par la copie du
# dossier source à chaque réinstallation. On ne l'installe que s'il n'existe
# pas encore, et on sauvegarde l'existant par précaution.
for f in console_data.json live_state.json network_state.json ap_config.env; do
  if [ ! -f "$SCRIPT_DIR/$f" ]; then
    continue
  fi
  if [ -f "$INSTALL_DIR/$f" ]; then
    STAMP=$(date +%Y-%m-%d_%H%M)
    sudo cp -f "$INSTALL_DIR/$f" "$INSTALL_DIR/$f.avant-install-$STAMP" 2>/dev/null || true
    sudo chown "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/$f.avant-install-$STAMP" 2>/dev/null || true
    ok "$f déjà présent — conservé (copie de sûreté : $f.avant-install-$STAMP)"
  else
    install_file "$SCRIPT_DIR/$f" "$INSTALL_DIR" && ok "$f installé" || warn "$f non copié (droits ?)"
  fi
done

# Dossier des sauvegardes horodatées du show (créé par server.js, mais on
# prépare les droits pour éviter tout échec d'écriture au premier démarrage)
sudo mkdir -p "$INSTALL_DIR/backups"
sudo chown "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/backups"

# Scripts shell : copiés + rendus exécutables
for f in dmx-network-setup.sh diag-display.sh; do
  if [ -f "$SCRIPT_DIR/$f" ]; then
    install_file "$SCRIPT_DIR/$f" "$INSTALL_DIR"
    sudo chmod +x "$INSTALL_DIR/$f"
    ok "$f copié et rendu exécutable"
  else
    [ "$f" = "dmx-network-setup.sh" ] && warn "$f absent — la gestion réseau (AP/WiFi) sera indisponible"
  fi
done

# Droits corrects sur l'ensemble des fichiers copiés
sudo chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
sudo chmod -R u+rwX "$INSTALL_DIR"

# Contrôle : l'utilisateur doit pouvoir écrire dans le dossier, sinon les
# prochaines mises à jour (scp, cp) échoueront silencieusement plus tard.
if sudo -u "$SERVICE_USER" test -w "$INSTALL_DIR" && \
   sudo -u "$SERVICE_USER" touch "$INSTALL_DIR/.wtest" 2>/dev/null; then
  sudo rm -f "$INSTALL_DIR/.wtest"
  ok "$SERVICE_USER peut écrire dans $INSTALL_DIR ✓"
else
  warn "$SERVICE_USER ne peut PAS écrire dans $INSTALL_DIR"
  warn "Correctif : sudo chown -R $SERVICE_USER:$SERVICE_USER $INSTALL_DIR"
fi

# ── 7b. Accès sans port (:8080) ──────────────────────────────────────
header "Accès sans numéro de port"
NODE_BIN="$(readlink -f "$(which node)")"
if sudo setcap 'cap_net_bind_service=+ep' "$NODE_BIN" 2>/dev/null; then
  ok "Port 80 autorisé — la console sera joignable sans « :$( echo 8080 ) »"
else
  warn "Impossible d'autoriser le port 80 (setcap) — accès via :8080"
fi

# ── 7c. Droits d'extinction / redémarrage depuis l'interface ─────────
header "Autorisations système (boutons Éteindre / Redémarrer)"
SUDOERS_FILE="/etc/sudoers.d/ola-dmx-console"
sudo tee "$SUDOERS_FILE" > /dev/null << EOF
# Autorise la console DMX à gérer l'alimentation et ses services sans mot de passe
$SERVICE_USER ALL=(ALL) NOPASSWD: /sbin/shutdown, /sbin/reboot, /usr/sbin/shutdown, /usr/sbin/reboot
$SERVICE_USER ALL=(ALL) NOPASSWD: /bin/systemctl restart ola-dmx-console, /bin/systemctl restart olad
$SERVICE_USER ALL=(ALL) NOPASSWD: /usr/bin/systemctl restart ola-dmx-console, /usr/bin/systemctl restart olad
$SERVICE_USER ALL=(ALL) NOPASSWD: /usr/bin/hostnamectl set-hostname *, /bin/systemctl restart avahi-daemon, /usr/bin/systemctl restart avahi-daemon
# Bascule AP / WiFi depuis l'onglet Réglages (server.js appelle « sudo bash <script> <cmd> »)
$SERVICE_USER ALL=(ALL) NOPASSWD: /bin/bash $INSTALL_DIR/dmx-network-setup.sh *, /usr/bin/bash $INSTALL_DIR/dmx-network-setup.sh *
# Recherche et connexion WiFi depuis l'onglet Réseau.
# Sans ces règles, sudo réclame un mot de passe : le scan reste vide et la
# connexion échoue sans message clair.
$SERVICE_USER ALL=(ALL) NOPASSWD: /usr/bin/nmcli, /usr/bin/nmcli *
$SERVICE_USER ALL=(ALL) NOPASSWD: /sbin/iwlist *, /usr/sbin/iwlist *
$SERVICE_USER ALL=(ALL) NOPASSWD: /sbin/wpa_cli *, /usr/sbin/wpa_cli *
EOF
sudo chmod 0440 "$SUDOERS_FILE"
if sudo visudo -cf "$SUDOERS_FILE" >/dev/null 2>&1; then
  ok "Boutons Éteindre / Redémarrer / Renommer autorisés"
else
  sudo rm -f "$SUDOERS_FILE"
  warn "Règle sudoers invalide — retirée (boutons d'alimentation indisponibles)"
fi

# ── 7d. Nom réseau (.local) ──────────────────────────────────────────
header "Nom réseau de la console"
CURRENT_HOST="$(hostname)"
if [ -z "$DMX_HOSTNAME" ]; then
  read -rp "Nom réseau souhaité [$CURRENT_HOST] : " DMX_HOSTNAME </dev/tty || DMX_HOSTNAME=""
fi
DMX_HOSTNAME="${DMX_HOSTNAME:-$CURRENT_HOST}"
if [[ "$DMX_HOSTNAME" =~ ^[a-zA-Z0-9][a-zA-Z0-9-]{0,30}$ ]]; then
  sudo apt-get install -y -qq avahi-daemon >/dev/null 2>&1
  if [ "$DMX_HOSTNAME" != "$CURRENT_HOST" ]; then
    sudo hostnamectl set-hostname "$DMX_HOSTNAME"
    sudo sed -i "s/127.0.1.1.*/127.0.1.1\t$DMX_HOSTNAME/" /etc/hosts 2>/dev/null
    ok "Nom réseau : $DMX_HOSTNAME"
  fi
  sudo systemctl enable avahi-daemon >/dev/null 2>&1
  sudo systemctl restart avahi-daemon >/dev/null 2>&1
  ok "Console joignable sur http://$DMX_HOSTNAME.local"
else
  warn "Nom invalide — nom actuel conservé ($CURRENT_HOST)"
  DMX_HOSTNAME="$CURRENT_HOST"
fi

# ── 7d-bis. Réseau : point d'accès et WiFi ───────────────────────────
# On installe hostapd/dnsmasq MAINTENANT plutôt qu'au premier basculement :
# en salle, la console n'a justement pas de réseau pour faire un apt-get.
header "Réseau (point d'accès / WiFi)"
if [ -f "$INSTALL_DIR/dmx-network-setup.sh" ]; then
  sudo apt-get install -y -qq hostapd dnsmasq iptables >/dev/null 2>&1 \
    && ok "hostapd + dnsmasq + iptables installés" \
    || warn "Installation hostapd/dnsmasq incomplète — le mode AP pourra échouer"

  # Désactivés au démarrage : c'est la console qui décide du mode, pas systemd.
  sudo systemctl unmask hostapd >/dev/null 2>&1 || true
  sudo systemctl disable hostapd dnsmasq >/dev/null 2>&1 || true
  sudo systemctl stop    hostapd dnsmasq >/dev/null 2>&1 || true
  ok "Services AP au repos (pilotés par la console)"

  # Mode par défaut au premier démarrage
  if [ -z "$DMX_NETMODE" ]; then
    echo "  1) Client WiFi / Ethernet (la console rejoint ton réseau)"
    echo "  2) Point d'accès (la console crée son propre WiFi)"
    read -rp "Mode réseau au démarrage [1] : " DMX_NETMODE </dev/tty || DMX_NETMODE="1"
  fi
  DMX_NETMODE="${DMX_NETMODE:-1}"

  # Identifiants du point d'accès (utilisés aussi en bascule manuelle plus tard)
  if [ -z "$DMX_AP_SSID" ]; then
    read -rp "Nom du WiFi créé par la console [DMX-Console] : " DMX_AP_SSID </dev/tty || DMX_AP_SSID=""
  fi
  DMX_AP_SSID="${DMX_AP_SSID:-DMX-Console}"
  if [ -z "$DMX_AP_PASS" ]; then
    read -rp "Mot de passe de ce WiFi (8 car. min) [dmxlights] : " DMX_AP_PASS </dev/tty || DMX_AP_PASS=""
  fi
  DMX_AP_PASS="${DMX_AP_PASS:-dmxlights}"
  if [ ${#DMX_AP_PASS} -lt 8 ]; then
    warn "Mot de passe trop court — « dmxlights » utilisé à la place"
    DMX_AP_PASS="dmxlights"
  fi

  # Un guillemet ou un antislash dans le SSID casserait le JSON et le sourcing
  # bash : on échappe systématiquement.
  esc(){ printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
  AP_SSID_E="$(esc "$DMX_AP_SSID")"
  AP_PASS_E="$(esc "$DMX_AP_PASS")"

  sudo tee "$INSTALL_DIR/ap_config.env" > /dev/null << EOF
AP_SSID="$AP_SSID_E"
AP_PASSPHRASE="$AP_PASS_E"
EOF
  sudo chown "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/ap_config.env"
  ok "Point d'accès préconfiguré : SSID « $DMX_AP_SSID »"

  # WiFi du lieu (facultatif) — évite d'avoir à brancher un clavier sur place
  if [ -z "$DMX_WIFI_SSID" ]; then
    read -rp "Rejoindre un WiFi existant ? Nom du réseau (vide = ignorer) : " DMX_WIFI_SSID </dev/tty || DMX_WIFI_SSID=""
  fi
  if [ -n "$DMX_WIFI_SSID" ]; then
    if [ -z "$DMX_WIFI_PASS" ]; then
      read -rsp "Mot de passe de « $DMX_WIFI_SSID » : " DMX_WIFI_PASS </dev/tty || DMX_WIFI_PASS=""
      echo
    fi
    if sudo nmcli device wifi connect "$DMX_WIFI_SSID" password "$DMX_WIFI_PASS" >/dev/null 2>&1; then
      ok "Connecté au WiFi « $DMX_WIFI_SSID »"
    else
      # Le réseau n'est peut-être pas à portée pendant l'installation :
      # on enregistre quand même le profil pour la prochaine fois.
      sudo nmcli connection add type wifi con-name "$DMX_WIFI_SSID" ifname wlan0 \
           ssid "$DMX_WIFI_SSID" >/dev/null 2>&1 && \
      sudo nmcli connection modify "$DMX_WIFI_SSID" \
           wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$DMX_WIFI_PASS" >/dev/null 2>&1 \
        && ok "Profil WiFi « $DMX_WIFI_SSID » enregistré (connexion à portée)" \
        || warn "Impossible d'enregistrer le profil WiFi"
    fi
    unset DMX_WIFI_PASS
  else
    info "Aucun WiFi renseigné — configurable ensuite dans ⚙️ Réglages"
  fi

  # État réseau initial. IMPORTANT : server.js régénère ap_config.env à partir
  # de ce fichier — le SSID doit donc y figurer, sinon il repasse aux défauts
  # au premier basculement en AP.
  if [ "$DMX_NETMODE" = "2" ]; then
    NETMODE="ap";     info "Démarrage en point d'accès"
  else
    NETMODE="client"; info "Démarrage en client — bascule automatique en AP si aucun réseau"
  fi
  if [ ! -f "$INSTALL_DIR/network_state.json" ]; then
    sudo tee "$INSTALL_DIR/network_state.json" > /dev/null << EOF
{
  "mode": "$NETMODE",
  "autoAP": true,
  "apConfig": { "ssid": "$AP_SSID_E", "pass": "$AP_PASS_E", "ip": "192.168.77.1" },
  "wifiConfig": { "ssid": "$(esc "${DMX_WIFI_SSID:-}")", "pass": "" }
}
EOF
    sudo chown "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/network_state.json"
    ok "État réseau initial écrit (mode $NETMODE)"
  else
    info "network_state.json existant conservé"
  fi
else
  warn "dmx-network-setup.sh absent — gestion AP/WiFi indisponible"
fi

# ── 7e. Écran d'état ST7735S (optionnel) ─────────────────────────────
header "Écran d'état SPI (optionnel)"
if [ -z "$DMX_DISPLAY" ]; then
  read -rp "Installer le support de l'écran ST7735S ? [o/N] : " DMX_DISPLAY </dev/tty || DMX_DISPLAY="n"
fi
if [[ "$DMX_DISPLAY" =~ ^[oOyY]$ ]]; then
  sudo raspi-config nonint do_spi 0 2>/dev/null && ok "SPI activé" || warn "SPI : activation manuelle requise (raspi-config)"
  sudo apt-get install -y -qq python3-pip python3-pil python3-spidev python3-rpi.gpio libopenjp2-7 >/dev/null 2>&1
  if sudo pip3 install --break-system-packages -q luma.lcd >/dev/null 2>&1; then
    ok "Bibliothèque d'affichage installée (à l'échelle du système)"
  else
    warn "Échec d'installation de luma.lcd — l'écran restera désactivé"
  fi
  sudo usermod -aG spi,gpio "$SERVICE_USER" 2>/dev/null
  ok "Écran prêt — active-le ensuite dans ⚙️ Réglages"
else
  info "Écran ignoré (activable plus tard : voir ⚙️ Réglages)"
fi

# ── 8. Service console (systemd) ─────────────────────────────────────
header "Service console DMX systemd"
CONSOLE_SERVICE="/etc/systemd/system/ola-dmx-console.service"
sudo tee "$CONSOLE_SERVICE" > /dev/null << EOF
[Unit]
Description=OLA DMX Console Web Interface
After=network.target olad.service
Wants=olad.service

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$INSTALL_DIR
ExecStart=$(which node) $INSTALL_DIR/server.js
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable ola-dmx-console
ok "Service ola-dmx-console créé et activé"

# Accès à la puce VideoCore (/dev/vcio, root:video) pour vcgencmd :
# indispensable à la détection de sous-tension et de bridage thermique.
# Sans ce groupe, `vcgencmd get_throttled` échoue et aucune alerte n'apparaît.
sudo usermod -aG video "$SERVICE_USER" 2>/dev/null
ok "$SERVICE_USER ajouté au groupe video (alertes sous-tension)"

# ── 9. Démarrage des services ─────────────────────────────────────────
header "Démarrage des services"

# OLA
if sudo systemctl is-active --quiet olad; then
  info "olad déjà actif — redémarrage"
  sudo systemctl restart olad
else
  sudo systemctl start olad
fi
sleep 2
if sudo systemctl is-active --quiet olad; then
  ok "olad démarré ✓"
else
  warn "olad n'a pas démarré. Dernières lignes du journal :"
  sudo journalctl -u olad -n 15 --no-pager 2>/dev/null | sed 's/^/       /'
fi

# Console
sudo systemctl restart ola-dmx-console
sleep 1
if sudo systemctl is-active --quiet ola-dmx-console; then
  ok "ola-dmx-console démarré ✓"
else
  warn "Console non démarrée — vérifiez avec: sudo journalctl -u ola-dmx-console -n 20"
fi

# ── 10. Résumé ────────────────────────────────────────────────────────
LOCAL_IP=$(hostname -I | awk '{print $1}')
# Le port 80 est-il réellement pris en charge ?
if getcap "$NODE_BIN" 2>/dev/null | grep -q cap_net_bind_service; then
  URL_SUFFIX=""
else
  URL_SUFFIX=":8080"
fi
echo ""
echo -e "${BOLD}${GREEN}"
echo "  ╔══════════════════════════════════════════════════════╗"
echo "  ║          INSTALLATION TERMINÉE AVEC SUCCÈS           ║"
echo "  ╠══════════════════════════════════════════════════════╣"
echo -e "  ║  Par son nom : ${CYAN}http://$DMX_HOSTNAME.local$URL_SUFFIX${GREEN}"
echo -e "  ║  Par son IP  : ${CYAN}http://$LOCAL_IP$URL_SUFFIX${GREEN}"
echo -e "  ║  OLA Admin   : ${CYAN}http://$LOCAL_IP:9090${GREEN}            ║"
if [ "${UART_ENABLED:-0}" = "1" ]; then
echo "  ╠══════════════════════════════════════════════════════╣"
echo -e "  ║  ${YELLOW}SORTIE GPIO : REDÉMARRAGE REQUIS${GREEN}                    ║"
echo -e "  ║  Puis dans OLA Admin : patche le port UART sur       ║"
echo -e "  ║  l'univers 1, et l'interface USB sur l'univers 2.    ║"
fi
echo "  ╠══════════════════════════════════════════════════════╣"
echo "  ║  Commandes utiles :                                  ║"
echo "  ║   sudo systemctl status ola-dmx-console             ║"
echo "  ║   sudo systemctl status olad                         ║"
echo "  ║   sudo journalctl -u ola-dmx-console -f             ║"
echo "  ╚══════════════════════════════════════════════════════╝"
echo -e "${NC}"
