#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════════
#  OLA DMX Console — Gestionnaire réseau multi-mode
#  Modes : ethernet | wifi | ap (point d'accès standalone)
#
#  Usage :
#    sudo ./dmx-network-setup.sh status       # Affiche les IPs et le mode actif
#    sudo ./dmx-network-setup.sh ap           # Active le mode Point d'Accès WiFi
#    sudo ./dmx-network-setup.sh client       # Retour en mode client WiFi/Ethernet
#    sudo ./dmx-network-setup.sh install      # Installe les dépendances (1 seule fois)
#
#  Compatible : Raspberry Pi OS Bookworm 64-bit (NetworkManager ou dhcpcd)
# ═══════════════════════════════════════════════════════════════════════════════

set -euo pipefail

# ─── Configuration AP — modifie selon tes besoins ────────────────────────────
# ─── Configuration AP ─────────────────────────────────────────────────────────
# Priorité : variables d'env > fichier ap_config.env (écrit par server.js) > défauts
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 1. Valeurs par défaut
AP_SSID="DMX-Console"
AP_PASSPHRASE="dmxlights"
AP_IP="192.168.77.1"

# 2. Config persistée par l'interface web (survit à sudo env_reset)
if [[ -f "${SCRIPT_DIR}/ap_config.env" ]]; then
    # shellcheck source=/dev/null
    source "${SCRIPT_DIR}/ap_config.env"
fi

# 3. Variables d'environnement (prioritaires si présentes)
AP_SSID="${DMX_AP_SSID:-$AP_SSID}"
AP_PASSPHRASE="${DMX_AP_PASSPHRASE:-$AP_PASSPHRASE}"
AP_IP="${DMX_AP_IP:-$AP_IP}"
AP_CHANNEL=6                   # Canal WiFi (1-11)
AP_DHCP_START="192.168.77.10"  # Plage DHCP début
AP_DHCP_END="192.168.77.50"    # Plage DHCP fin
AP_SUBNET="192.168.77.0/24"
WLAN_IFACE="wlan0"
ETH_IFACE="eth0"               # Interface Ethernet (pour OLA en mode client)
CONSOLE_PORT="8080"

# ── Gestion OLA ArtNet ────────────────────────────────────────────────────────
# Mets "1" SEULEMENT si tu sors le DMX en ArtNet réseau (nœud ethernet→DMX).
# Pour une sortie USB/FTDI (boîte DMX branchée en USB), laisse "0" :
# OLA n'a alors pas besoin qu'on touche à son interface, et forcer "ip = eth0"
# fait planter olad au démarrage (Primary IP 0.0.0.0). USB/FTDI n'utilise pas le réseau.
MANAGE_OLA_ARTNET="0"
# ─────────────────────────────────────────────────────────────────────────────

# ─── Fonction : configure l'interface de bind ArtNet dans OLA puis redémarre olad ──
# Le plugin ArtNet d'OLA a besoin d'un NOM D'INTERFACE explicite (eth0, wlan0).
# Une ligne "ip =" vide OU "ip = 0.0.0.0" fait échouer la détection réseau
# (Primary IP 0.0.0.0). On force donc toujours une interface concrète.
#
# La fonction détecte automatiquement :
#   - le vrai --config-dir passé à olad (peu importe l'utilisateur : pi, rpi, root…)
#   - l'utilisateur propriétaire pour redémarrer olad correctement
#
# Argument : "wlan0" (mode AP) ou "eth0" (mode client) — nom d'interface OLA.
set_ola_artnet_ip() {
    local target="$1"   # nom d'interface : wlan0 | eth0

    # 1. Détecter le config-dir réel depuis le processus olad en cours
    local ola_dir=""
    local ola_user=""
    if pgrep -x olad &>/dev/null; then
        # Extrait --config-dir de la ligne de commande d'olad
        ola_dir=$(ps -eo args | grep -m1 '[o]lad' | grep -oP -- '--config-dir[= ]\K[^ ]+' || true)
        # Utilisateur qui fait tourner olad
        ola_user=$(ps -eo user,args | grep -m1 '[o]lad' | awk '{print $1}' || true)
    fi

    # 2. Fallback : chercher un ~/.ola existant pour n'importe quel utilisateur
    if [[ -z "$ola_dir" ]]; then
        for home_ola in /home/*/.ola /root/.ola; do
            if [[ -f "$home_ola/ola-artnet.conf" ]]; then
                ola_dir="$home_ola"
                ola_user=$(stat -c '%U' "$home_ola" 2>/dev/null || echo "")
                break
            fi
        done
    fi
    # Dernier recours : config système
    [[ -z "$ola_dir" && -d /etc/ola ]] && ola_dir="/etc/ola"

    if [[ -z "$ola_dir" ]]; then
        echo "    ⚠ Impossible de localiser la config OLA — olad jamais démarré ?"
        return 1
    fi

    local conf_file="${ola_dir}/ola-artnet.conf"
    echo "    Config OLA : ${conf_file} (user: ${ola_user:-inconnu})"

    # 3. Écrire l'interface dans le fichier ArtNet
    mkdir -p "$ola_dir"
    if [[ -f "$conf_file" ]] && grep -q "^ip[[:space:]]*=" "$conf_file" 2>/dev/null; then
        sed -i "s|^ip[[:space:]]*=.*|ip = ${target}|" "$conf_file"
    elif [[ -f "$conf_file" ]]; then
        echo "ip = ${target}" >> "$conf_file"
    else
        # Fichier absent → créer avec la config ArtNet minimale
        cat > "$conf_file" << EOF
always_broadcast = false
enabled = true
ip = ${target}
long_name = OLA - ArtNet node
net = 0
output_ports = 4
short_name = OLA - ArtNet node
subnet = 0
use_limited_broadcast = false
use_loopback = false
EOF
    fi
    # Rendre le fichier à l'utilisateur d'olad
    [[ -n "$ola_user" ]] && chown "${ola_user}:${ola_user}" "$conf_file" 2>/dev/null || true
    echo "    → ip = ${target}"

    # 4. Redémarrer olad
    if systemctl is-active --quiet olad 2>/dev/null; then
        systemctl restart olad; sleep 2
        echo "    olad redémarré (service systemd)"
    elif pgrep -x olad &>/dev/null; then
        # Relancer avec le même config-dir et le même utilisateur
        pkill olad 2>/dev/null || true; sleep 1
        if [[ -n "$ola_user" && "$ola_user" != "root" ]]; then
            su -c "olad --config-dir '${ola_dir}' >/dev/null 2>&1 &" "$ola_user" 2>/dev/null || true
        else
            olad --config-dir "${ola_dir}" >/dev/null 2>&1 &
        fi
        echo "    olad redémarré (config-dir: ${ola_dir})"
    else
        echo "    olad non actif — config appliquée au prochain démarrage"
    fi
}

# ─── Vide la ligne "ip =" du fichier ArtNet (pour sortie USB/FTDI) ──────────────
# Empêche olad de planter au démarrage en essayant de résoudre une interface.
clear_ola_ip() {
    echo -e "\n${BLUE}Nettoyage config OLA (ip vidée pour sortie USB/FTDI)...${NC}"
    local ola_dir=""
    if pgrep -x olad &>/dev/null; then
        ola_dir=$(ps -eo args | grep -m1 '[o]la' | grep -oP -- '--config-dir[= ]\K[^ ]+' || true)
    fi
    if [[ -z "$ola_dir" ]]; then
        for h in /home/*/.ola /root/.ola; do
            [[ -f "$h/ola-artnet.conf" ]] && { ola_dir="$h"; break; }
        done
    fi
    [[ -z "$ola_dir" && -d /etc/ola ]] && ola_dir="/etc/ola"
    if [[ -z "$ola_dir" ]]; then echo -e "${RED}✗ Config OLA introuvable${NC}\n"; return 1; fi

    local conf="${ola_dir}/ola-artnet.conf"
    if [[ -f "$conf" ]]; then
        sed -i 's|^ip[[:space:]]*=.*|ip = |' "$conf"
        echo "    ${conf} → ip vidée"
    fi
    if systemctl is-active --quiet olad 2>/dev/null; then
        systemctl restart olad; sleep 2
    elif pgrep -x olad &>/dev/null; then
        local u; u=$(ps -eo user,args | grep -m1 '[o]la' | awk '{print $1}')
        pkill olad 2>/dev/null || true; sleep 1
        su -c "olad --config-dir '${ola_dir}' >/dev/null 2>&1 &" "$u" 2>/dev/null || true
    fi
    echo -e "${GREEN}✓ OLA nettoyé. Ta sortie USB/FTDI n'est pas affectée par le Primary IP.${NC}\n"
}

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

require_root() {
    if [[ $EUID -ne 0 ]]; then
        echo -e "${RED}Ce script doit être exécuté en root (sudo).${NC}"
        exit 1
    fi
}

# ─── Détecte si NetworkManager est actif (Bookworm peut utiliser l'un ou l'autre)
uses_networkmanager() {
    systemctl is-active --quiet NetworkManager 2>/dev/null && \
    nmcli general status &>/dev/null
}

# ─── Affiche toutes les IPs disponibles et l'URL de la console ───────────────
show_status() {
    echo -e "\n${BOLD}╔══════════════════════════════════════════════╗${NC}"
    echo -e "${BOLD}║       OLA DMX Console — État réseau          ║${NC}"
    echo -e "${BOLD}╚══════════════════════════════════════════════╝${NC}\n"

    # Mode AP actif ?
    if systemctl is-active --quiet hostapd 2>/dev/null; then
        echo -e "  ${YELLOW}▶ Mode : Point d'Accès WiFi (AP Standalone)${NC}"
        echo -e "  ${CYAN}  SSID     : ${AP_SSID}${NC}"
        echo -e "  ${CYAN}  Mot de passe : ${AP_PASSPHRASE}${NC}"
        echo -e "  ${GREEN}  URL Console : http://${AP_IP}:${CONSOLE_PORT}${NC}\n"
    fi

    echo -e "  ${BOLD}Interfaces réseau détectées :${NC}"
    local found=0
    while IFS= read -r iface; do
        local ip
        ip=$(ip -4 addr show "$iface" 2>/dev/null | awk '/inet / {print $2}' | cut -d/ -f1 | head -1)
        if [[ -n "$ip" ]]; then
            found=1
            local type="eth"
            [[ "$iface" == w* ]] && type="wifi"
            [[ "$iface" == lo ]] && continue
            echo -e "  ${GREEN}✓${NC} ${iface} (${type}) → ${BOLD}http://${ip}:${CONSOLE_PORT}${NC}"
        fi
    done < <(ls /sys/class/net/)

    [[ $found -eq 0 ]] && echo -e "  ${RED}✗ Aucune interface réseau active${NC}"

    # Service Node.js actif ?
    echo ""
    if systemctl is-active --quiet dmx-console 2>/dev/null; then
        echo -e "  ${GREEN}✓ Service dmx-console : actif${NC}"
    elif pgrep -f "node.*server.js" &>/dev/null; then
        echo -e "  ${YELLOW}⚡ server.js tourne (processus manuel)${NC}"
    else
        echo -e "  ${RED}✗ server.js n'est pas en cours d'exécution${NC}"
        echo -e "    Démarre-le avec : ${CYAN}node /home/pi/dmx-console/server.js${NC}"
    fi
    echo ""
}

# ─── Installation des dépendances (une seule fois) ───────────────────────────
cmd_install() {
    require_root
    echo -e "\n${BLUE}Installation des dépendances réseau...${NC}\n"

    apt-get update -q
    apt-get install -y hostapd dnsmasq iptables

    # Désactiver hostapd/dnsmasq par défaut (on les démarre manuellement)
    systemctl disable --now hostapd dnsmasq 2>/dev/null || true

    # Masquer hostapd pour que NetworkManager ne l'interfère pas
    systemctl mask hostapd 2>/dev/null || true

    echo -e "\n${GREEN}✓ Dépendances installées.${NC}"
    echo -e "  Lance ${CYAN}sudo $0 ap${NC} pour activer le mode Point d'Accès."
    echo -e "  Lance ${CYAN}sudo $0 status${NC} pour voir les IPs disponibles.\n"
}

# ─── Activation du mode AP ────────────────────────────────────────────────────
cmd_ap() {
    require_root
    echo -e "\n${BLUE}Activation du mode Point d'Accès WiFi...${NC}"

    # 1. Arrêter ce qui pourrait gérer wlan0
    if uses_networkmanager; then
        echo "  → Libération de ${WLAN_IFACE} par NetworkManager..."
        nmcli device disconnect "$WLAN_IFACE" 2>/dev/null || true
        nmcli device set "$WLAN_IFACE" managed no 2>/dev/null || true
    else
        systemctl stop wpa_supplicant 2>/dev/null || true
    fi

    # 2. Configurer l'IP statique sur wlan0
    echo "  → Configuration IP ${AP_IP} sur ${WLAN_IFACE}..."
    ip link set "$WLAN_IFACE" up
    ip addr flush dev "$WLAN_IFACE"
    ip addr add "${AP_IP}/24" dev "$WLAN_IFACE"

    # 3. Écrire la config hostapd
    echo "  → Écriture de /etc/hostapd/hostapd.conf..."
    cat > /etc/hostapd/hostapd.conf << EOF
interface=${WLAN_IFACE}
driver=nl80211
ssid=${AP_SSID}
hw_mode=g
channel=${AP_CHANNEL}
wmm_enabled=0
macaddr_acl=0
auth_algs=1
ignore_broadcast_ssid=0
wpa=2
wpa_passphrase=${AP_PASSPHRASE}
wpa_key_mgmt=WPA-PSK
wpa_pairwise=TKIP
rsn_pairwise=CCMP
EOF

    # Activer hostapd
    systemctl unmask hostapd 2>/dev/null || true
    echo "DAEMON_CONF=\"/etc/hostapd/hostapd.conf\"" > /etc/default/hostapd

    # 4. Configurer dnsmasq (DHCP + DNS captif)
    echo "  → Configuration dnsmasq (DHCP + portail captif)..."

    # Sauvegarder la config originale si pas déjà fait
    [[ -f /etc/dnsmasq.conf && ! -f /etc/dnsmasq.conf.bak ]] && \
        cp /etc/dnsmasq.conf /etc/dnsmasq.conf.bak

    cat > /etc/dnsmasq.d/dmx-ap.conf << EOF
# OLA DMX Console — mode AP standalone
interface=${WLAN_IFACE}
bind-interfaces
dhcp-range=${AP_DHCP_START},${AP_DHCP_END},255.255.255.0,24h
dhcp-option=3,${AP_IP}
dhcp-option=6,${AP_IP}

# Portail captif : tout le DNS répond avec l'IP du Pi
# (redirige n'importe quelle URL vers la console DMX)
address=/#/${AP_IP}

# Hostname pratique
address=/dmx.local/${AP_IP}
EOF

    # 5. Démarrer les services
    echo "  → Démarrage de hostapd..."
    systemctl start hostapd
    sleep 1

    echo "  → Démarrage de dnsmasq..."
    systemctl restart dnsmasq
    sleep 1

    # 6. Activer le forwarding IP
    echo 1 > /proc/sys/net/ipv4/ip_forward

    # 7. Règle iptables pour la redirection HTTP vers la console
    #    (portail captif : http://anything → http://192.168.77.1:8080)
    iptables -t nat -F PREROUTING 2>/dev/null || true
    iptables -t nat -A PREROUTING -i "$WLAN_IFACE" -p tcp --dport 80 \
        -j DNAT --to-destination "${AP_IP}:${CONSOLE_PORT}" 2>/dev/null || true
    iptables -t nat -A POSTROUTING -o "$WLAN_IFACE" -j MASQUERADE 2>/dev/null || true

    # 8. Configurer OLA pour émettre l'ArtNet via l'interface AP (seulement si activé)
    if [[ "$MANAGE_OLA_ARTNET" == "1" ]]; then
        echo "  → Configuration OLA ArtNet sur l'interface ${WLAN_IFACE}..."
        set_ola_artnet_ip "${WLAN_IFACE}"
    else
        echo "  → Sortie DMX USB/FTDI : OLA non modifié (MANAGE_OLA_ARTNET=0)"
    fi

    echo -e "\n${GREEN}${BOLD}✓ Mode AP activé !${NC}"
    echo -e "  ${CYAN}Connecte-toi au WiFi :${NC} ${BOLD}${AP_SSID}${NC}"
    echo -e "  ${CYAN}Mot de passe :${NC}        ${BOLD}${AP_PASSPHRASE}${NC}"
    echo -e "  ${CYAN}URL Console  :${NC}        ${BOLD}http://${AP_IP}:${CONSOLE_PORT}${NC}"
    echo -e "  ${YELLOW}  Aussi accessible via http://dmx.local:${CONSOLE_PORT} (ou http://n'importe-quoi)${NC}\n"
}

# ─── Retour en mode client (WiFi normal / Ethernet) ──────────────────────────
cmd_client() {
    require_root
    echo -e "\n${BLUE}Retour en mode client réseau...${NC}"

    # Arrêter le mode AP
    systemctl stop hostapd 2>/dev/null || true
    systemctl stop dnsmasq 2>/dev/null || true
    systemctl mask hostapd 2>/dev/null || true

    # Supprimer la config AP de dnsmasq
    rm -f /etc/dnsmasq.d/dmx-ap.conf

    # Nettoyer les règles iptables
    iptables -t nat -F PREROUTING 2>/dev/null || true
    iptables -t nat -F POSTROUTING 2>/dev/null || true

    # Réinitialiser wlan0
    ip addr flush dev "$WLAN_IFACE" 2>/dev/null || true

    # Remettre NetworkManager en charge
    if uses_networkmanager; then
        nmcli device set "$WLAN_IFACE" managed yes 2>/dev/null || true
        nmcli device connect "$WLAN_IFACE" 2>/dev/null || true
        echo "  → NetworkManager reprend le contrôle de ${WLAN_IFACE}..."
    else
        systemctl restart wpa_supplicant 2>/dev/null || true
        systemctl restart dhcpcd 2>/dev/null || true
    fi

    # Restaurer OLA sur l'interface Ethernet (seulement si ArtNet réseau activé)
    if [[ "$MANAGE_OLA_ARTNET" == "1" ]]; then
        echo "  → Configuration OLA ArtNet sur ${ETH_IFACE}..."
        set_ola_artnet_ip "${ETH_IFACE}"
    else
        echo "  → Sortie DMX USB/FTDI : OLA non modifié (MANAGE_OLA_ARTNET=0)"
    fi

    sleep 3
    echo -e "\n${GREEN}✓ Mode client restauré.${NC}\n"
    show_status
}

# ─── Crée un service systemd pour démarrer server.js au boot ─────────────────
cmd_service() {
    require_root
    local app_dir="${1:-/home/pi/dmx-console}"
    local node_bin
    node_bin=$(which node || echo "/usr/bin/node")

    echo -e "\n${BLUE}Création du service systemd dmx-console...${NC}"

    cat > /etc/systemd/system/dmx-console.service << EOF
[Unit]
Description=OLA DMX Console (Node.js)
After=network.target ola.service
Wants=ola.service

[Service]
Type=simple
User=pi
WorkingDirectory=${app_dir}
ExecStart=${node_bin} ${app_dir}/server.js
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable dmx-console
    systemctl restart dmx-console

    echo -e "${GREEN}✓ Service dmx-console créé et activé.${NC}"
    echo -e "  Commandes utiles :"
    echo -e "  ${CYAN}sudo systemctl status dmx-console${NC}   # voir les logs"
    echo -e "  ${CYAN}sudo journalctl -u dmx-console -f${NC}   # logs en direct\n"
}

# ─── Configure sudo sans mot de passe pour ce script ─────────────────────────
# (nécessaire pour que server.js puisse changer le mode réseau sans prompt)
cmd_install_sudo() {
    require_root
    local script_path
    script_path="$(realpath "$0")"
    local user="${SUDO_USER:-pi}"
    local sudoers_line="${user} ALL=(ALL) NOPASSWD: /bin/bash ${script_path}"
    local sudoers_file="/etc/sudoers.d/dmx-network"

    echo -e "\n${BLUE}Configuration sudo sans mot de passe pour ${user}...${NC}"
    echo -e "  Script : ${script_path}"
    echo -e "  Fichier : ${sudoers_file}"
    echo ""

    echo "${sudoers_line}" > "${sudoers_file}"
    chmod 440 "${sudoers_file}"

    # Vérification que la syntaxe est correcte
    if visudo -cf "${sudoers_file}" &>/dev/null; then
        echo -e "${GREEN}✓ sudo configuré — server.js peut maintenant changer le mode réseau.${NC}"
        echo -e "  Ligne ajoutée : ${CYAN}${sudoers_line}${NC}\n"
    else
        rm -f "${sudoers_file}"
        echo -e "${RED}✗ Erreur de syntaxe — fichier sudoers non créé.${NC}\n"
        exit 1
    fi
}

# ─── Aide ─────────────────────────────────────────────────────────────────────
show_help() {
    echo -e "\n${BOLD}OLA DMX Console — Gestionnaire réseau${NC}\n"
    echo -e "Usage: ${CYAN}sudo $0 <commande>${NC}\n"
    echo -e "Commandes :"
    echo -e "  ${BOLD}status${NC}           Affiche les IPs disponibles et l'état des services"
    echo -e "  ${BOLD}ap${NC}               Active le mode Point d'Accès WiFi (standalone)"
    echo -e "  ${BOLD}client${NC}           Retour en mode client WiFi/Ethernet"
    echo -e "  ${BOLD}install${NC}          Installe hostapd + dnsmasq (à faire une seule fois)"
    echo -e "  ${BOLD}install-sudo${NC}     Configure sudo sans mot de passe (requis pour l'interface web)"
    echo -e "  ${BOLD}service [dir]${NC}    Crée un service systemd pour server.js (défaut: /home/pi/dmx-console)"
    echo ""
    echo -e "Configuration AP (en haut du script) :"
    echo -e "  SSID actuel   : ${CYAN}${AP_SSID}${NC}"
    echo -e "  Mot de passe  : ${CYAN}${AP_PASSPHRASE}${NC}"
    echo -e "  IP du Pi (AP) : ${CYAN}${AP_IP}${NC}"
    echo -e "  Port console  : ${CYAN}${CONSOLE_PORT}${NC}\n"
}

# ─── Point d'entrée ──────────────────────────────────────────────────────────
case "${1:-help}" in
    status)        show_status ;;
    ap)            cmd_ap ;;
    client)        cmd_client ;;
    install)       cmd_install ;;
    install-sudo)  cmd_install_sudo ;;
    fix-ola)       require_root; echo -e "\n${BLUE}Réparation config OLA → ${ETH_IFACE}...${NC}"; set_ola_artnet_ip "${ETH_IFACE}"; echo -e "${GREEN}✓ OLA lié à ${ETH_IFACE}.${NC}\n" ;;
    fix-ola-wifi)  require_root; echo -e "\n${BLUE}Config OLA → ${WLAN_IFACE}...${NC}"; set_ola_artnet_ip "${WLAN_IFACE}"; echo -e "${GREEN}✓ OLA lié à ${WLAN_IFACE}.${NC}\n" ;;
    clear-ola-ip)  require_root; clear_ola_ip ;;
    service)       cmd_service "${2:-/home/pi/dmx-console}" ;;
    *)             show_help ;;
esac
