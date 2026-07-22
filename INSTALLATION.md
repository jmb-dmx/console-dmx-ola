# Installation

## Ce que tu lances

Copie le dossier sur le Raspberry Pi, puis :

```bash
cd ~/OLA\ DMX\ Console
chmod +x install.sh
./install.sh
```

C'est tout. `install.sh` fait le reste : Node.js, OLA, les services systemd, les
droits sudo, le réseau. Ne le lance **pas** avec `sudo` — il appelle `sudo` lui-même
quand il en a besoin.

Ensuite, la console est accessible sur `http://<nom-du-pi>.local` ou `http://<ip>:8080`.

### Vérifier que tout tourne

```bash
sudo systemctl status ola-dmx-console    # la console
sudo systemctl status olad               # OLA
journalctl -u ola-dmx-console -f         # les logs en direct
```

### Après une modification de server.js ou index.html

```bash
./install.sh                                  # recopie les fichiers
sudo systemctl restart ola-dmx-console        # redémarre
```

Relancer `install.sh` est sans danger : depuis le dernier correctif, il **ne
remplace plus** ton show (`console_data.json`) ni ta config réseau. Il en fait une
copie de sûreté horodatée et conserve l'existant.

---

## Les fichiers

### Indispensables — sans eux rien ne démarre

| Fichier | Rôle |
|---|---|
| `server.js` | Backend : moteur DMX, API, WebSocket, Art-Net, réseau |
| `index.html` | Toute l'interface (autonome, aucun CDN) |
| `install.sh` | Installateur |

### Nécessaires au bon fonctionnement

| Fichier | Sans lui |
|---|---|
| `dmx-network-setup.sh` | Pas de bascule point d'accès / WiFi client |
| `ofl-library.json` (8 Mo) | Pas de recherche dans Open Fixture Library (2 190 projecteurs) |
| `three.min.js` (600 Ko) | Pas de visualiseur 3D |

### Données — créées et gérées par la console

| Fichier | Contenu |
|---|---|
| `console_data.json` | **Ton show** : patch, scènes, chases, cuelists, groupes, palettes |
| `console_data.json.bak` | Génération précédente, utilisée en récupération automatique |
| `backups/` | Sauvegardes horodatées : une au démarrage, une par heure, 20 conservées |
| `live_state.json` | Niveaux DMX courants, restaurés au redémarrage |
| `network_state.json` | Mode réseau et identifiants WiFi |
| `ap_config.env` | SSID et passphrase du point d'accès — **contient un secret** |

### Optionnels

| Fichier | Rôle |
|---|---|
| `display.py` | Écran d'état ST7735S 160×80 (désactivé par défaut) |
| `diag-display.sh` | Diagnostic de cet écran |

### Documentation

`AUDIT.md` (l'audit), `CORRECTIFS.md` (ce qui a été corrigé et comment c'est testé),
`INSTALLATION.md` (ce fichier).

### À ne pas garder

`.DS_Store`, `__pycache__/`, `out.log` — résidus, déjà exclus par `.gitignore`.

---

## Sauvegarder ton show

Le show vit sur le Pi, pas dans Git (il change à chaque mouvement de fader).
Trois filets existent :

1. **`.bak`** — génération précédente, rechargée automatiquement si le fichier
   principal est corrompu.
2. **`backups/`** — copies horodatées, pour revenir en arrière après une fausse manœuvre.
3. **Export manuel** — bouton *Exporter* dans l'interface, à faire avant chaque
   gros show. C'est le seul qui sort le fichier du Pi.

Récupérer une sauvegarde à la main :

```bash
sudo systemctl stop ola-dmx-console
ls /opt/ola-dmx-console/backups/
sudo cp /opt/ola-dmx-console/backups/show_2026-07-20_1930.json \
        /opt/ola-dmx-console/console_data.json
sudo chown $USER:$USER /opt/ola-dmx-console/console_data.json
sudo systemctl start ola-dmx-console
```

---

## Mot de passe

Désactivé par défaut : la console démarre ouverte, comme avant.

**À activer dès que le Pi est sur un réseau partagé** (salle, hôtel, lieu public) —
sans lui, tout appareil du réseau peut piloter la console, l'éteindre ou remplacer
le show. Interface : onglet **Réseau → Mot de passe de la console**.

Oublié ? Sur le Pi :

```bash
sudo systemctl stop ola-dmx-console
sudo nano /opt/ola-dmx-console/console_data.json    # supprimer le bloc "auth" dans "settings"
sudo systemctl start ola-dmx-console
```

---

## Si ça ne marche pas

**La console ne répond pas**

```bash
journalctl -u ola-dmx-console -n 50 --no-pager
```

**Port 8080 occupé**

```bash
sudo fuser -k 8080/tcp && sudo systemctl restart ola-dmx-console
```

**Accès sans le `:8080`** — le port 80 exige une autorisation :

```bash
sudo setcap 'cap_net_bind_service=+ep' $(readlink -f $(which node))
sudo systemctl restart ola-dmx-console
```

**Pas de sortie DMX** — vérifier qu'OLA voit l'interface :

```bash
sudo systemctl status olad
ola_dev_info
```

**Scan WiFi vide** — les règles sudo pour `nmcli` ont été ajoutées récemment.
Relance `./install.sh` si ton installation est antérieure.

**Annuler les correctifs récents**

```bash
cd ~/OLA\ DMX\ Console
git log --oneline
git revert HEAD
```
