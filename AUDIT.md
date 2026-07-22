# Audit — OLA DMX Console

> **État au 20 juillet 2026** — les points 1 à 4 de la section « Ordre de travail »
> sont corrigés et vérifiés (commit `Correctifs de sécurité et de fiabilité`).
> Voir `CORRECTIFS.md` pour le détail et les tests. Les sections ci-dessous
> décrivent l'état **avant** correction ; elles restent la référence du raisonnement.
> Ce qui reste ouvert : découpage en modules (§3) et moteur HTP/LTP (§4).


Périmètre : `server.js` (2 786 l.), `index.html` (7 759 l.), `install.sh`, `dmx-network-setup.sh`, `display.py`.

Le projet est déjà loin d'un prototype : moteur d'effets côté serveur, WebSocket natif sans dépendance, Art-Net, pixel-mapping, bibliothèque OFL locale, bascule AP/client automatique. Le socle est bon. Ce qui suit est ce qui bloque le passage au niveau MA/Onyx.

---

## 1. Sécurité — à corriger avant toute utilisation en réseau ouvert

### 1.1 Injection de commande shell (critique)

`server.js:2703`

```js
exec(`sudo nmcli dev wifi connect "${ssid.replace(/"/g,'\"')}" ${passArg} ifname wlan0`, ...)
```

En JS, `'\"'` vaut simplement `"`. Le `.replace()` remplace donc un guillemet par un guillemet : **il n'échappe rien**. Vérifié :

```
entrée  : a"; touch /tmp/pwn; #
sortie  : a"; touch /tmp/pwn; #
```

Un SSID forgé exécute des commandes arbitraires en `sudo`. Le mot de passe (`passArg`) échappe bien `"` mais laisse passer `` ` ``, `$(...)` et `\` — également exploitable.

**Correctif** — abandonner `exec` avec interpolation au profit de `execFile`, qui ne passe pas par un shell :

```js
const { execFile } = require('child_process');
const args = ['nmcli','dev','wifi','connect', ssid];
if (pass) args.push('password', pass);
args.push('ifname','wlan0');
execFile('sudo', args, { timeout:25000 }, (err, out) => { ... });
```

Appliquer la même règle partout où une valeur venue du réseau entre dans `exec` : `/api/system/hostname` (le regex protège, mais `execFile` supprime la question), `/api/network/ap-config` via `ap_config.env`, et `runNetworkScript`.

### 1.2 Aucune authentification

L'API entière est ouverte : `/api/system/power` (reboot/shutdown), `/api/import` (écrase tout le show), `/api/network/*`. Combiné à `Access-Control-Allow-Origin: *`, `server.listen(0.0.0.0)` et l'écoute sur le port 80, n'importe quel appareil du réseau — ou n'importe quel site web ouvert dans un navigateur de ce réseau, via CSRF — peut éteindre la console en plein show.

**Correctif minimal** : un mot de passe de session (cookie `HttpOnly` + token), `Access-Control-Allow-Origin` restreint à l'origine réelle, et vérification de l'en-tête `Origin` sur les routes destructrices. Un mode « verrouillage show » qui bloque `power`, `import` et `network` pendant une représentation serait dans l'esprit MA.

### 1.3 Pas de limite de taille de corps de requête

`server.js:1859` et `1874` accumulent `body += chunk` sans plafond. Un POST de 2 Go sature la RAM du Pi et tue le service — donc le show. Couper à ~10 Mo et répondre 413.

### 1.4 Écriture directe dans `/etc`

`server.js:2718` écrit `/etc/wpa_supplicant/wpa_supplicant.conf` avec `fs.writeFileSync` sans `sudo` — cela échoue silencieusement si le service ne tourne pas en root, et le SSID/pass y sont interpolés sans échappement (une valeur contenant `"` casse le fichier de conf).

---

## 2. Fiabilité — ce qui casse un show

### 2.1 Sauvegarde non atomique (important)

`server.js:1481`

```js
fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
```

`console_data.json` fait 40 Ko et `saveData()` est appelé à 40 endroits. Une coupure de courant pendant l'écriture — scénario banal sur un Pi en tournée — laisse un fichier tronqué. Au redémarrage, `loadData()` échoue et **retourne un show vide** : tout le patch, toutes les scènes, toutes les cuelists sont perdus, sans avertissement.

**Correctif** — écriture atomique + sauvegarde de secours :

```js
function saveData(data) {
  const tmp = DATA_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, DATA_FILE + '.bak');
    fs.renameSync(tmp, DATA_FILE);   // rename est atomique sur le même volume
  } catch (e) { console.error('Erreur sauvegarde:', e.message); }
}
```

Et dans `loadData()`, retomber sur `.bak` avant de rendre un show vide. À ajouter aussi : une rotation de show files horodatés (`show_2026-07-20_1930.json`), attendue sur toute console pro.

Complément : 40 appels à `saveData()` signifient une réécriture complète du JSON à chaque modification de fader. Un `saveData` différé (debounce ~500 ms) réduirait l'usure de la carte SD, qui est la première cause de panne sur Pi.

### 2.2 Les fades comptent les tics au lieu de mesurer le temps

`server.js:909` et `1019` :

```js
const steps = Math.max(1, Math.round(secs*30));
fadeTimers[tag] = setInterval(() => { st++; const r = st/steps; ... }, 1000/30);
```

`setInterval` ne garantit pas sa cadence. Dès que la boucle d'événements est chargée — pixel-mapping actif, scan WiFi, 4 univers poussés vers OLA — les tics s'espacent et un fade de 3 s dure 4 s ou plus. Sur une console pro, un fade de 3 s dure 3 s.

**Correctif** — piloter la progression par l'horloge, pas par le compteur :

```js
const t0 = process.hrtime.bigint();
const durMs = secs * 1000;
fadeTimers[tag] = setInterval(() => {
  const el = Number(process.hrtime.bigint() - t0) / 1e6;
  const r = Math.min(1, el / durMs);
  for (let i=0;i<512;i++) uData[i] = Math.round(sv[i] + ((sc.channels[i]||0)-sv[i])*r);
  ...
  if (r >= 1) { clearInterval(fadeTimers[tag]); delete fadeTimers[tag]; }
}, 1000/30);
```

Même remarque pour `engineTick` : `elapsed` se base sur `Date.now()`, une horloge murale. Un recalage NTP — fréquent quand le Pi retrouve le réseau — fait sauter ou reculer tous les effets d'un coup. Utiliser `process.hrtime.bigint()`, monotone par construction.

### 2.3 WebSocket : trois manques

`server.js:1216-1256`

- **Pas de trames fragmentées** : `opcode 0x0` (continuation) est ignoré. Un navigateur qui fragmente un message long voit sa commande silencieusement perdue.
- **Pas de plafond de taille** : `payloadLen` de 64 bits lit uniquement les 32 bits de poids faible (`readUInt32BE(offset+4)`), et rien ne limite la croissance de `socket.wsBuffer`. Un client hostile fait gonfler la mémoire jusqu'au crash.
- **Pas de keepalive** : aucun ping périodique côté serveur. Un client parti en Wi-Fi sans `close` propre reste dans `wsClients` indéfiniment ; `broadcastWs` sérialise et écrit pour des sockets morts. Ajouter un ping toutes les 20 s et éliminer les clients sans pong.

Ajouter également la gestion de la contre-pression : `socket.write()` renvoie `false` quand le tampon est plein, et ce retour est ignoré (`server.js:1277`, `1285`). Sur un client lent, la mémoire du serveur monte à 15 img/s. Si `write()` renvoie `false`, sauter la trame suivante pour ce client — pour du monitoring DMX, perdre une image est sans conséquence, saturer la RAM en a.

### 2.4 `process.exit(1)` sur toute erreur serveur

`server.js:2737` tue le processus sur n'importe quelle erreur, pas seulement `EADDRINUSE`. Avec `Restart=always` dans systemd c'est survivable, mais une erreur transitoire coupe la sortie DMX pendant plusieurs secondes. Ne sortir que sur les erreurs réellement fatales.

Il n'y a par ailleurs aucun `process.on('uncaughtException')` ni `unhandledRejection` : une exception dans un callback `exec` fait tomber la console entière.

---

## 3. Architecture — la dette qui va freiner la suite

| Constat | Détail |
|---|---|
| `index.html` monolithique | 389 Ko, 7 759 lignes, 406 fonctions globales, 2 balises `<script>`. Chaque nom de fonction partage un seul espace de noms. |
| `server.js` monolithique | 2 786 lignes : routage HTTP, moteur DMX, Art-Net, WebSocket, gestion réseau et pilotage d'écran dans un fichier. |
| Routage manuel | ~70 `if (pathname === ...)` en cascade. Chaque requête les traverse séquentiellement ; ajouter une route impose de trouver le bon endroit dans la chaîne. |
| Pas de dépôt Git | Aucun `.git`. Sur un projet de 12 000 lignes, aucun retour en arrière possible, aucun historique, aucune branche d'essai. |
| Pas de `package.json` | Pas de version déclarée, pas de scripts, pas de verrouillage de la version de Node. |
| Aucun test | Zéro test sur le moteur HTP/LTP, les fades, le patch. Chaque modification est un pari. |
| Fichiers parasites | `.DS_Store`, `__pycache__/`, `out.log` traînent dans le dossier de travail. |
| Pas de validation d'entrée | `JSON.parse` dans un `try` vide (`server.js:1911`), puis les champs sont utilisés tels quels. Un `universe: 999` ou un `channels` non-tableau se propage jusqu'au moteur. |

**Priorité 1 : initialiser Git.** `git init && git add -A && git commit` prend trente secondes et supprime le risque le plus coûteux du projet — celui de perdre ou casser irrémédiablement 12 000 lignes qui fonctionnent.

Ensuite, découper. Pas une réécriture : extraire progressivement de `server.js` des modules `engine.js`, `artnet.js`, `ws.js`, `network.js`, et remplacer la cascade de `if` par une table de routage. Côté front, sortir le JS dans des fichiers séparés servis par le serveur (l'argument hors-ligne tient toujours, tout reste local).

---

## 4. Écarts par rapport à MA / Onyx

Ce qui manque pour tenir la comparaison, par ordre d'impact :

**Fondamental**
- **Moteur de priorités HTP/LTP explicite et empilement de playbacks.** Sur MA, plusieurs cuelists actives simultanément se combinent selon des règles déclarées (HTP sur les dimmers, LTP sur les attributs, priorités par exécuteur). Ici, `applySceneServer` écrase directement `uData[i]`, ce qui rend le résultat dépendant de l'ordre d'exécution.
- **Tracking dans les cuelists.** Une valeur non modifiée par une cue doit être conservée depuis la cue précédente. C'est le cœur du fonctionnement d'une console théâtre.
- **Programmer avec états clairs.** Distinction actif/inactif par attribut, `Clear` à trois niveaux, `Update` vers scène ou palette.

**Attendu par les opérateurs**
- Timing par attribut (delay/fade indépendants par paramètre), et pas seulement un fade global par cue.
- Blind / Preview — programmer une cue sans l'envoyer en sortie.
- Undo/redo sur les opérations d'édition.
- Ligne de commande syntaxique (`Fixture 1 Thru 10 At 50 Enter`) — c'est ce qui différencie une console pro d'une interface tactile.
- Fan / Align sur une sélection.
- Grand Master et DBO physiques ou au clavier, toujours accessibles.

**Infrastructure**
- sACN (E1.31) en plus d'Art-Net — c'est le standard dominant aujourd'hui.
- RDM pour la découverte et l'adressage à distance des projecteurs.
- MIDI / OSC / timecode pour la synchronisation.
- Show files versionnés avec import/export sélectif (importer seulement le patch, ou seulement les cuelists).

---

## 5. Ordre de travail suggéré

1. `git init` + premier commit. *(2 min — à faire avant toute modification)*
2. Corriger l'injection shell — `execFile` partout. *(30 min)*
3. Écriture atomique de `console_data.json` + `.bak` + repli au chargement. *(30 min)*
4. Limite de taille des corps de requête. *(10 min)*
5. Fades et moteur pilotés par horloge monotone. *(1 h)*
6. Authentification + restriction CORS. *(2 h)*
7. Keepalive et contre-pression WebSocket. *(1 h)*
8. Découpage en modules, progressivement.
9. Moteur de priorités HTP/LTP et tracking — le vrai chantier vers MA/Onyx.

Les points 1 à 4 se font en un peu plus d'une heure et éliminent tous les risques de perte de données et de compromission.
