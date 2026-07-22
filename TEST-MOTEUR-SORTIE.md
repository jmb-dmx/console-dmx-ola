# Test du moteur de sortie unifié — procédure

À faire dans l'ordre. Compte 20 minutes, dont 10 avec les lyres allumées.

---

## 0. Filet de sécurité (avant de toucher au Pi)

Ton show n'est **pas** suivi par git (`console_data.json` est dans `.gitignore` —
il est réécrit à chaque mouvement de fader, il polluerait l'historique). Donc :

```bash
# Sur le Pi, copie datée du show en cours
sudo cp /opt/ola-dmx-console/console_data.json ~/show-avant-test-$(date +%F).json
```

Et note le commit de repli, au cas où :

```bash
# Sur le Mac, dans le dossier du projet
git log --oneline -3
```

Le commit `2d21849` (DARTZ 360) est l'état d'avant les correctifs. On y reviendra à
la fin si besoin — voir la section 6.

---

## 1. Installer

```bash
# Copie le dossier sur le Pi, puis :
cd ~/OLA\ DMX\ Console
chmod +x install.sh
./install.sh
```

Pas de `sudo` devant. Le script l'appelle lui-même quand il en a besoin.

`install.sh` ne remplace ni ton show ni ta config réseau : il en fait une copie
horodatée et conserve l'existant.

---

## 2. Vérifier que ça démarre

```bash
sudo systemctl status ola-dmx-console
sudo systemctl status olad
```

Les deux doivent être `active (running)`. Si la console ne démarre pas :

```bash
sudo journalctl -u ola-dmx-console -n 30 --no-pager
```

Dans le journal au démarrage, tu dois voir cette ligne — c'est la nouvelle boucle :

```
[Rendu] Boucle de sortie unifiée démarrée à 40 images/s
```

Si elle n'apparaît pas, `server.js` n'a pas été recopié. Relance `install.sh`.

---

## 3. Test à froid — la console répond

Ouvre `http://<ip-du-pi>:8080`. Vérifie dans l'ordre :

1. Ton patch est là (fixtures, groupes, scènes) — sinon **arrête-toi** et restaure
   la copie du point 0.
2. Un fader bouge une lyre.
3. Blackout coupe, puis rétablit.
4. Le moniteur DMX suit les valeurs.

Rien de neuf ici — on vérifie juste qu'on n'a rien cassé avant de mesurer.

---

## 4. Mesure de cadence

C'est le cœur du test. On active l'affichage de la gigue.

```bash
sudo systemctl edit ola-dmx-console
```

Dans l'éditeur qui s'ouvre, colle **exactement** ceci :

```
[Service]
Environment=RENDER_STATS=1
```

Puis :

```bash
sudo systemctl restart ola-dmx-console
journalctl -u ola-dmx-console -f
```

Lance maintenant **un effet de mouvement sur le plus de lyres possible** — c'est le
cas le plus lourd. Laisse tourner et lis les lignes qui défilent :

```
[Rendu] gigue max 3.2 ms · images en retard 0 · images OLA sautées 0 · clients 1
```

**Comment lire :**

| Ce que tu vois | Ce que ça veut dire |
|---|---|
| gigue < 10 ms, retard 0 | Parfait. C'est l'objectif. |
| gigue 10–25 ms, retard occasionnel | Correct. Invisible à l'œil. |
| gigue > 40 ms en continu | Le Pi sature. Passe `RENDER_HZ` à 30 (section 5). |
| images OLA sautées > 0 en continu | OLA n'absorbe pas. C'est la phase 2 (Art-Net) qui règle ça. |

Le Pi est bien plus lent que la machine où j'ai mesuré. Des chiffres plus élevés que
les miens sont normaux — ce qui compte, c'est qu'ils soient **stables**.

---

## 5. LE test — celui qui reproduit ton problème

Effet toujours en cours, journal toujours ouvert.

1. **Ouvre trois onglets** sur la console depuis trois appareils différents si
   possible (Mac, tablette, téléphone). Regarde les lyres : le mouvement doit rester
   fluide.

2. **Ferme un onglet brutalement** — ⌘W, ou tue le navigateur, ou coupe le Wi-Fi de
   la tablette. Surtout pas une fermeture propre.

3. **Regarde les lyres pendant 15 secondes.** C'est ici que ça saccadait avant.
   Le mouvement doit rester parfaitement lisse.

4. Dans le journal, tu dois voir apparaître, dans les 10 s :

```
[WS] Fermeture: aucune réponse au ping — 192.168.x.x
[WS] Client déconnecté — total: 2
```

5. **Ferme tous les onglets.** L'effet doit continuer à tourner sur les lyres. Rouvre
   la page : elle doit retrouver l'effet en cours, pas repartir de zéro.

Si la gigue grimpe au moment de la fermeture, **note le chiffre exact et dis-le-moi** :
ça voudrait dire qu'il reste un chemin de diffusion dans la boucle de rendu.

---

## 6. Réglages, si besoin

Même méthode que le point 4 (`systemctl edit ola-dmx-console`) :

```
[Service]
Environment=RENDER_HZ=30      # cadence DMX — baisse si le Pi sature (défaut 40)
Environment=UI_HZ=8           # rafraîchissement du moniteur (défaut 12)
Environment=WS_PING_MS=5000   # détection des clients morts (défaut 5000)
```

`RENDER_HZ` à 30 soulage nettement un Pi chargé et reste au-dessus du minimum DMX.
Ne descends pas sous 25.

Pense à **retirer `RENDER_STATS=1`** quand tu as fini de mesurer : ça écrit dans le
journal toutes les 2 secondes.

---

## 7. Retour en arrière

Si quoi que ce soit se passe mal :

```bash
# Sur le Mac
git revert HEAD          # annule les correctifs, garde l'historique
# puis recopie le dossier sur le Pi et relance ./install.sh
```

Et pour le show, si le patch a disparu :

```bash
# Sur le Pi
sudo systemctl stop ola-dmx-console
sudo cp ~/show-avant-test-*.json /opt/ola-dmx-console/console_data.json
sudo chown $USER:$USER /opt/ola-dmx-console/console_data.json
sudo systemctl start ola-dmx-console
```

`install.sh` laisse aussi des copies horodatées dans `/opt/ola-dmx-console/`
(`console_data.json.avant-install-*`).

---

## Ce qu'on ne teste pas encore

La sortie passe toujours par `POST /set_dmx` vers OLA, avec une chaîne de 1 800
caractères construite par univers et par image. C'est la phase 2 — Art-Net UDP
binaire — qui supprime ça. Elle demande de réactiver le plugin `artnet` d'OLA, que
`install.sh` désactive aujourd'hui, donc une réinstallation complète.

Fais d'abord cette série de tests. Les chiffres du point 4 diront si la phase 2 est
urgente ou confortable.
