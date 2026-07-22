# Correctifs appliqués — 20 juillet 2026

Suite de l'audit (`AUDIT.md`). Chaque correctif a été vérifié par un test reproductible.

---

## 0. Dépôt Git initialisé

`git init` + commit de l'état d'origine **avant** toute modification. Tout est réversible :

```bash
git log --oneline          # historique
git diff HEAD~1 server.js  # ce qui a changé
git revert HEAD            # annuler les correctifs
```

`.gitignore` exclut les fichiers d'état (`live_state.json`, `network_state.json`), les
sauvegardes, et `ap_config.env` — qui contient la passphrase du point d'accès.

`console_data.json` est volontairement **non suivi** : réécrit en permanence, il
créerait un diff à chaque mouvement de fader. Sa préservation est assurée par le
correctif n° 2.

---

## 1. Injection de commande shell — corrigé

**Le problème.** `server.js` construisait ses commandes par interpolation de chaîne,
puis les passait à `exec()`, qui les exécute dans un shell. Le seul échappement présent
était inopérant :

```js
ssid.replace(/"/g,'\"')   // '\"' vaut '"' en JS → remplace un guillemet par un guillemet
```

**Vérification de la vulnérabilité** (avant correctif), avec le SSID
`MonWifi"; touch /tmp/PWNED; echo "` :

```
ANCIEN  -> /tmp/PWNED cree ? OUI — INJECTION REUSSIE
NOUVEAU -> /tmp/PWNED cree ? non — le SSID est traite comme une simple chaine
```

**Le correctif.** Passage à `execFile()`, qui transmet les arguments directement au
programme sans shell intermédiaire — il n'y a alors plus rien à échapper :

```js
const args = ['nmcli','dev','wifi','connect', ssid];
if (pass) args.push('password', pass);
args.push('ifname','wlan0');
execFile('sudo', args, { timeout:25000 }, ...);
```

Appliqué à : `wifi-connect`, `system/hostname`, `system/power`, `runNetworkScript`.
Ajouté par ailleurs : liste blanche des sous-commandes du script réseau, limites de
longueur SSID (32 o) et passphrase (63 o) conformes à 802.11, et échappement correct
pour l'écriture de `wpa_supplicant.conf` (avec refus des sauts de ligne, qui
permettaient d'injecter des directives de configuration).

---

## 2. Sauvegarde atomique du show — corrigé

**Le problème.** `fs.writeFileSync` tronque le fichier avant d'écrire. Une coupure de
courant à cet instant laissait un JSON incomplet, et `loadData()` retournait alors un
**show vide sans prévenir** : patch, scènes et cuelists perdus.

**Le correctif.**

- Écriture dans un fichier temporaire, `fsync` (force l'écriture physique sur la carte SD),
  puis `rename` — opération atomique : le fichier final est toujours soit l'ancien complet,
  soit le nouveau complet.
- Chaîne de récupération au chargement : fichier principal → `.bak` → 5 dernières
  sauvegardes horodatées → show vide en tout dernier recours, avec avertissement explicite.
- Réparation immédiate : si le show a été récupéré, `console_data.json` est réécrit tout
  de suite, et la copie saine `.bak` est protégée (elle n'est jamais écrasée par un
  fichier dont on sait qu'il est corrompu).
- `backups/` : une sauvegarde horodatée au démarrage, puis une par heure, 20 conservées.
  Permet de revenir en arrière après une fausse manœuvre, pas seulement après une corruption.
- Sauvegarde différée de 500 ms : `saveData()` est appelé depuis ~40 endroits, parfois à
  chaque mouvement de fader. Regrouper les appels rapprochés épargne la carte SD,
  première cause de panne sur Raspberry Pi.
- `flushSave()` sur `SIGINT`/`SIGTERM` : aucun changement en attente n'est perdu à l'arrêt.

**Test — coupure de courant simulée :**

```
=== coupure de courant simulee ===
⚠ console_data.json illisible — show restauré depuis la sauvegarde .bak.
✓ console_data.json réparé à partir de la sauvegarde.
=== apres redemarrage : etat du disque ===
console_data.json -> fixtures: 5 scenes: 5 cuelists: 1
.bak toujours sain -> fixtures: 5
```

---

## 3. Fades et moteur sur horloge monotone — corrigé

**Deux problèmes distincts.**

*Comptage de tics.* Les fades de scène comptaient les itérations de `setInterval`
(`steps = secs*30`) au lieu de mesurer le temps. `setInterval` ne garantit pas sa
cadence : dès que la boucle d'événements est chargée, les tics s'espacent et le fade
s'allonge d'autant.

*Horloge murale.* `Date.now()` est ajustée par NTP. Un recalage — fréquent quand le Pi
retrouve le réseau — faisait sauter d'un coup tous les effets et fades en cours.

**Le correctif.** Progression lue sur `process.hrtime.bigint()`, monotone par
construction :

```js
const _hrt0 = process.hrtime.bigint();
const nowMs = () => Number(process.hrtime.bigint() - _hrt0) / 1e6;
```

Appliqué aux fades de scène, aux fades de cue par groupe d'attributs, et à l'horloge du
moteur d'effets. `Date.now()` reste utilisé là où c'est correct : génération d'identifiants
et expiration de session.

**Test — fade de 3 s sous boucle d'événements chargée :**

```
ANCIEN  : fade de 3s -> 4.11s  (ecart 37%)
NOUVEAU : fade de 3s -> 3.01s  (ecart 0%)
```

---

## 4. Sécurité réseau — corrigé

Deux couches indépendantes.

### Couche 1 — anti-CSRF (toujours active, invisible)

Sans elle, un site web ouvert dans un navigateur du même réseau pouvait envoyer un
`POST /api/system/power` et éteindre la console en plein show. L'origine de chaque
requête d'écriture est désormais vérifiée contre l'hôte de la console.

`Access-Control-Allow-Origin: *` — qui autorisait n'importe quel site à lire les réponses —
est remplacé par un reflet de l'origine, restreint à la console elle-même.

Le WebSocket est soumis aux mêmes contrôles : les navigateurs n'appliquent pas la
politique d'origine aux WebSockets, il en aurait sinon été la porte dérobée.

### Couche 2 — mot de passe (optionnel, désactivé par défaut)

- `scrypt` + sel aléatoire par installation, comparaison à durée constante.
- Cookie de session `HttpOnly` + `SameSite=Strict`, valable 12 h (couvre montage et show).
- Délai de 600 ms sur échec, pour décourager le balayage de mots de passe.
- Interface dans **Réseau → Mot de passe de la console**.
- Écran de déverrouillage côté front, qui réapparaît si la session expire en cours d'usage.

**Volontairement désactivé par défaut** : personne ne doit se retrouver verrouillé hors
de sa propre console pendant une représentation. Procédure de secours en cas d'oubli,
rappelée dans l'interface :

```bash
sudo systemctl stop ola-dmx-console
# supprimer le bloc "auth" dans console_data.json
sudo systemctl start ola-dmx-console
```

### Limite de taille des requêtes

`body += chunk` sans plafond permettait de saturer la RAM du Pi avec un seul POST
volumineux. Plafond à 10 Mo, réponse 413.

---

## Corrigés au passage

**`/api/system/power` faisait tomber le serveur.** `handleAPI()` n'a pas de paramètre
`req`, mais l'utilisait (`req.socket.remoteAddress`). Toute demande d'extinction ou de
redémarrage levait une `ReferenceError` non capturée : le processus mourait et l'action
n'avait jamais lieu. `req` est désormais passé à la fonction.

**`/api/import` écrasait les réglages.** Le show importé reconstruisait `consoleData` de
zéro, supprimant `settings`, `executors`, `matrices` et `posCalib`. Ces objets sont
maintenant préservés, et une sauvegarde horodatée est prise avant tout import.

**`/api/export` exposait l'empreinte du mot de passe.** Les fichiers de show circulent
(clé USB, e-mail) : `settings.auth` en est désormais retiré.

**Aucun filet sur les exceptions.** `uncaughtException` et `unhandledRejection` sont
désormais journalisés au lieu d'emporter la console entière — une erreur isolée dans un
callback ne doit pas couper le DMX.

---

## Vérifications de non-régression

Toutes les routes répondent comme avant, mot de passe désactivé :

```
GET /api/scenes 200   /api/chases 200   /api/cuelists 200   /api/fixtures 200
GET /api/groups 200   /api/palettes 200 /api/executors 200  /api/matrices 200
GET /api/universes 200 /api/settings 200 /api/export 200
GET / 200             /three.min.js 200

POST power  origine pirate  -> 403 ✓
POST import origine pirate  -> 403 ✓
POST wifi   origine pirate  -> 403 ✓
POST scene  origine console -> 201 ✓
SSID de 900 octets          -> 400 ✓
POST corps de 12 Mo         -> 413 ✓
```

Show intact après la totalité des tests — scenes 5, fixtures 5, cuelists 1, chases 1,
fx 1, identique à l'état d'origine.

---

## 5. WebSocket : keepalive, contre-pression, fragmentation — corrigé

### Clients fantômes

Un client parti brutalement — Wi-Fi coupé, tablette en veille, navigateur tué — ne
provoque ni `close` ni `error` : le socket restait ouvert côté serveur et `broadcastWs`
continuait de lui écrire. Sur une soirée, ces fantômes s'accumulaient.

Ping toutes les 20 s ; sans pong au cycle suivant, le client est fermé et retiré.
Intervalle réglable par `WS_PING_MS` (utile pour les tests).

### Contre-pression

`socket.write()` renvoie `false` quand le tampon est plein — ce retour était ignoré.
Sur un client lent (tablette en limite de portée), la mémoire du serveur montait à
15 images par seconde.

Au-delà de 256 Ko en attente, les messages **remplaçables** (`dmx`, `programmer`,
`executors`) sont sautés pour ce client : ce sont des instantanés, la frame suivante
remplace la précédente. Les événements ponctuels (`refresh`, `init`, `progRecorded`)
passent toujours. Les frames sautées sont journalisées.

`setNoDelay(true)` au passage : le DMX est fait de petits paquets fréquents, l'algorithme
de Nagle les regroupait en ajoutant de la latence sur les mouvements.

### Trames fragmentées

`opcode 0x0` (continuation) était purement ignoré : un navigateur qui fragmentait un
message long voyait sa commande disparaître sans erreur. Réassemblage complet avec
respect du bit FIN.

### Plafonds

La longueur 64 bits ne lisait que les 32 bits de poids faible — une trame annonçant
2³²+10 octets était comprise comme 10 octets. Contrôle des deux moitiés, plafond de
1 Mo par message et 2 Mo de tampon de réception, validation des trames de contrôle
(non fragmentées, ≤ 125 octets, RFC 6455 §5.5).

### Tests

```
1. handshake                 -> HTTP/1.1 101 Switching Protocols
2. message en 3 fragments    -> réassemblé et diffusé (master = 177)
3. trame de 5 Mo annoncée    -> socket fermé (longueur hors limites)
4. client sans réponse ping  -> éliminé, wsClients repasse de 2 à 0
```

---

---

## Moteur de sortie unifié — saccades corrigées

**Le symptôme.** Un effet en cours saccade. Et surtout : *fermer une fenêtre du
navigateur faisait saccader la sortie DMX*. C'est ce second point qui a donné la clé —
si fermer un client dégrade la lumière, c'est que le chemin de rendu passe par les
clients.

**La cause.** Deux défauts d'architecture qui se renforçaient.

*Un.* Treize endroits appelaient `pushUniverseToOLA()` sur leur propre minuterie :
moteur d'effets (33 ms), fondus (30 ms), fondus de cue (30 ms), chase, cuelist,
exécuteurs, handlers WebSocket. Le même univers partait trois ou quatre fois par
image, à des phases sans rapport, et dans le désordre. Une console n'a qu'un seul
moteur de sortie ; tout le reste n'est qu'une source qui l'alimente.

*Deux.* Le moteur d'effets sérialisait un tableau de 512 entrées par univers puis
écrivait dans chaque socket client — **en ligne, dans la boucle de rendu**. Un onglet
fermé de force ne provoque ni `close` ni `error` : le socket reste ouvert côté serveur.
Avec un ping à 20 s et deux cycles avant élimination, ce fantôme vivait jusqu'à 40 s,
tampon noyau se remplissant, chaque `write()` s'allongeant — et l'image suivante
arrivait en retard. Exactement la fenêtre pendant laquelle la lumière saccadait.

**Le correctif.**

`pushUniverseToOLA()` ne sort plus rien : il *marque* l'univers. Les treize sites
d'appel restent inchangés. Une boucle unique compose et sort chaque univers exactement
une fois par image, à 40 Hz, avec correction par échéance absolue — `setInterval` ne
garantit pas sa cadence et l'écart se cumulait.

La diffusion vers les navigateurs a sa propre boucle, à 12 Hz. Plus aucun
`JSON.stringify` ni `socket.write` dans le chemin de rendu DMX. Au pire, le moniteur
perd une image ; la sortie DMX, jamais.

S'y ajoutent : ping à 5 s (fantôme éliminé en 10 s au lieu de 40), seuil de
contre-pression à 48 Ko au lieu de 256, fermeture au-delà de 512 Ko, un seul POST OLA
en vol par univers (l'agent est plafonné à 6 sockets : les requêtes s'empilaient et
ressortaient en rafale), et `saveActiveEffects` en écriture asynchrone coalescée —
`fs.writeFileSync` bloquait de 20 à 200 ms sur la carte SD, à chaque mouvement de fader
d'exécuteur.

**Mesures.** Show synthétique : 60 lyres 17 canaux sur 4 univers, effet de mouvement
sur toutes, 12 clients gelés brutalement en cours de route, trois processus concurrents
en charge CPU. Écarts d'arrivée mesurés côté OLA — la seule mesure honnête, un mouvement
haché étant toujours une trame arrivée en retard.

| | Avant | Après |
|---|---|---|
| Trames livrées | 1 026 | 1 435 |
| Cadence moyenne | 34,0 ms (29 im/s) | 25,0 ms (40 im/s) |
| p99 | 38,6 ms (+17 % / cible) | 28,1 ms (+12 % / cible) |
| Écart maximal | 75,0 ms | 50,9 ms |
| Fantômes éliminés (sur 12) | 0 | 12 |

Gigue interne de la boucle : 3 ms en régime établi, une pointe isolée à 25 ms sous
charge CPU concurrente — absorbée par la resynchronisation d'échéance.

`RENDER_STATS=1` affiche la gigue en direct. `RENDER_HZ` et `UI_HZ` sont réglables.

**Ce qui reste sur ce chantier.** La sortie passe toujours par `POST /set_dmx` avec un
`out.join(',')` — une chaîne de 1 800 caractères construite par univers et par image.
Le passage en Art-Net UDP binaire direct (phase 2) supprime cette allocation ; il
suppose de réactiver le plugin `artnet` d'OLA, que `install.sh` désactive actuellement.


## Reste à faire

Par ordre d'impact, repris de `AUDIT.md` :

1. **Sortie Art-Net UDP binaire** — phase 2 du moteur de sortie, voir ci-dessus.
2. **Découpage en modules** — `server.js` (2 900 l.) et `index.html` (7 900 l.) restent
   monolithiques. Extraction progressive, pas une réécriture.
3. **Validation des entrées API** — `JSON.parse` dans un `catch` vide, puis les champs
   sont utilisés tels quels jusqu'au moteur.
4. **Moteur de priorités HTP/LTP et tracking** — le vrai chantier vers MA/Onyx.
   `applySceneServer` écrase directement le buffer ; il manque l'empilement des playbacks
   et la conservation des valeurs non modifiées d'une cue à l'autre.
5. **sACN (E1.31)** — standard dominant aujourd'hui, absent à côté d'Art-Net.
