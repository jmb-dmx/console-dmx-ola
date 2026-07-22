/**
 * OLA DMX Console — Backend Server
 * Proxy vers OLA REST API (port 9090) + persistance scènes/chase
 * Bibliothèque Open Fixture Library embarquée en LOCAL (aucun accès réseau requis)
 * Compatible OLA 0.10.9 sur Raspberry Pi 4B Bookworm 64-bit
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const dgram = require('dgram');
const os = require('os');
const { exec, execFile, execSync } = require('child_process');

const PORT = 8080;
const OLA_HOST = 'localhost';
const OLA_PORT = 9090;
const DATA_FILE = path.join(__dirname, 'console_data.json');
const BACKUP_FILE = DATA_FILE + '.bak';
const BACKUP_DIR  = path.join(__dirname, 'backups');
// Plafond sur le corps des requêtes HTTP : sans cela, un POST volumineux
// sature la RAM du Pi et coupe la sortie DMX.
const MAX_BODY_BYTES = 10 * 1024 * 1024;
// L'import d'un show ONYX transporte une base de données entière : cette
// route seule a droit à un plafond plus haut.
const MAX_BODY_IMPORT = 64 * 1024 * 1024;

// ── Filet de sécurité : ne jamais laisser une exception isolée couper le show ──
// Une erreur dans un callback exec() ou un timer ne doit pas emporter la console
// entière. On journalise et on continue : le DMX garde la main.
process.on('uncaughtException', (err) => {
  console.error('[Exception non capturée]', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Promesse rejetée non gérée]', reason);
});

// ── Horloge monotone ──────────────────────────────────────────────────────
// Date.now() suit l'horloge murale : un recalage NTP — fréquent quand le Pi
// retrouve le réseau — la fait sauter de plusieurs secondes, d'un coup, et
// avec elle tous les fades et effets en cours. process.hrtime() est monotone
// par construction : elle ne recule jamais et n'est pas ajustée.
const _hrt0 = process.hrtime.bigint();
const nowMs  = () => Number(process.hrtime.bigint() - _hrt0) / 1e6;
const nowSec = () => nowMs() / 1000;

// ═══════════════════════════════════════════════════════════════════════════
//  GESTION RÉSEAU MULTI-MODE
// ═══════════════════════════════════════════════════════════════════════════
const NETWORK_SCRIPT    = path.join(__dirname, 'dmx-network-setup.sh');
const NETWORK_STATE_FILE= path.join(__dirname, 'network_state.json');
const AP_CHECK_DELAY_MS = 30000;

// Config AP par défaut — persiste dans network_state.json
const AP_CONFIG_DEFAULT = { ssid: 'DMX-Console', pass: 'dmxlights', ip: '192.168.77.1' };

function loadNetworkState() {
  try { if (fs.existsSync(NETWORK_STATE_FILE)) return JSON.parse(fs.readFileSync(NETWORK_STATE_FILE, 'utf8')); }
  catch(e) {}
  return { mode:'client', autoAP:true, apConfig: { ...AP_CONFIG_DEFAULT }, wifiConfig: { ssid:'', pass:'' } };
}
function saveNetworkState(s) {
  try { fs.writeFileSync(NETWORK_STATE_FILE, JSON.stringify(s, null, 2), 'utf8'); } catch(e) {}
}
let networkState = loadNetworkState();
// Assure rétrocompat si les champs n'existaient pas encore
if (!networkState.apConfig)   networkState.apConfig   = { ...AP_CONFIG_DEFAULT };
if (!networkState.wifiConfig) networkState.wifiConfig = { ssid:'', pass:'' };

// Écrit ap_config.env à côté du script bash.
// NÉCESSAIRE car sudo efface les variables d'environnement (env_reset) :
// le script lit ce fichier pour connaître le SSID/mot de passe configurés.
function writeApConfigEnv() {
  const cfg = networkState.apConfig || AP_CONFIG_DEFAULT;
  // Échappe les guillemets doubles et backslashes pour un sourcing bash sûr
  const esc = v => String(v||'').replace(/\\/g,'\\\\').replace(/"/g,'\\"');
  const contenu = [
    '# Généré automatiquement par server.js — ne pas éditer à la main',
    `AP_SSID="${esc(cfg.ssid || AP_CONFIG_DEFAULT.ssid)}"`,
    `AP_PASSPHRASE="${esc(cfg.pass || AP_CONFIG_DEFAULT.pass)}"`,
    `AP_IP="${esc(cfg.ip || AP_CONFIG_DEFAULT.ip)}"`,
    ''
  ].join('\n');
  try {
    fs.writeFileSync(path.join(__dirname, 'ap_config.env'), contenu, 'utf8');
  } catch(e) { console.error('[Réseau] Impossible d\'écrire ap_config.env:', e.message); }
}
writeApConfigEnv(); // synchronise dès le démarrage

// Toutes les IPs actives (hors loopback)
function getNetworkInterfaces() {
  const ifaces = [];
  try {
    const lines = execSync("ip -4 addr show | awk '/inet / {print $NF, $2}'", {timeout:3000}).toString().trim().split('\n');
    for (const line of lines) {
      const parts = line.trim().split(' ');
      if (parts.length < 2) continue;
      const iface = parts[0], ip = parts[1].split('/')[0];
      if (iface === 'lo' || ip === '127.0.0.1') continue;
      ifaces.push({ iface, ip, type: iface.startsWith('w') ? 'wifi' : 'eth' });
    }
  } catch(e) {}
  return ifaces;
}

function isApActive() {
  try { execSync('systemctl is-active --quiet hostapd', {timeout:2000}); return true; } catch(e) { return false; }
}

function sudoReady() {
  try { execSync('sudo -n true', {timeout:1000}); return true; } catch(e) { return false; }
}

// Lance le script réseau avec la commande donnée + variables d'env pour la config
function runNetworkScript(cmd, apCfg, callback) {
  if (!fs.existsSync(NETWORK_SCRIPT)) return callback(new Error('dmx-network-setup.sh introuvable'));
  // Le fichier ap_config.env est la source de vérité (sudo efface les env vars)
  writeApConfigEnv();
  // Liste blanche : seules ces sous-commandes existent côté script bash.
  if (!['ap','client','status','install','fix-ola','fix-ola-wifi','clear-ola-ip'].includes(cmd)) {
    return callback(new Error('Commande réseau inconnue: ' + cmd));
  }
  // execFile n'ouvre pas de shell : aucun argument ne peut être réinterprété.
  execFile('sudo', ['bash', NETWORK_SCRIPT, cmd], { timeout:25000 }, (err, stdout, stderr) => {
    callback(err, (stdout || '') + (stderr || ''));
  });
}

// Auto-AP au démarrage si aucune connexion
function checkAutoAP() {
  if (!networkState.autoAP) return;
  if (isApActive()) return;
  const real = getNetworkInterfaces().filter(i => !i.ip.startsWith('192.168.77.'));
  if (real.length === 0) {
    console.log('[Réseau] Aucune connexion → basculement automatique AP');
    runNetworkScript('ap', null, (err) => {
      if (err) { console.error('[Réseau] Échec AP auto:', err.message); return; }
      networkState.mode = 'ap'; saveNetworkState(networkState);
    });
  } else {
    console.log(`[Réseau] Connexions: ${real.map(i=>i.ip).join(', ')}`);
  }
}
setTimeout(checkAutoAP, AP_CHECK_DELAY_MS);

// ═══════════════════════════════════════════════════════════════════════════
//  TEMPS RÉEL MULTI-APPAREILS — WebSocket natif (aucune dépendance npm)
//  Permet à plusieurs navigateurs/appareils de contrôler la même console
//  et de voir les changements des uns et des autres instantanément.
// ═══════════════════════════════════════════════════════════════════════════
const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
let wsClients = new Set();

// État live canonique (source de vérité partagée par tous les clients)
let liveState = {
  universes: [ new Array(512).fill(0), new Array(512).fill(0), new Array(512).fill(0), new Array(512).fill(0) ],
  master: 255,
  blackout: false
};

// ── État des effets actifs (persistant + synchronisé entre appareils) ──
// Structure : { fxIds: [id,...], chaseId: id|null }
// Sauvegardé dans live_state.json pour survivre aux redémarrages et être
// identique sur chaque appareil qui se connecte.
const LIVE_STATE_FILE = path.join(__dirname, 'live_state.json');
function loadActiveEffects() {
  try {
    if (fs.existsSync(LIVE_STATE_FILE)) {
      const j = JSON.parse(fs.readFileSync(LIVE_STATE_FILE, 'utf8'));
      return {
        fxIds: Array.isArray(j.fxIds) ? j.fxIds : [],
        chaseId: j.chaseId || null,
        cuelistId: j.cuelistId != null ? j.cuelistId : null,
        cueIdx: j.cueIdx != null ? j.cueIdx : -1,
        live: j.live || {},
        programmer: (j.programmer && typeof j.programmer === 'object')
          ? { active: !!j.programmer.active, values: j.programmer.values || {} }
          : { active: false, values: {} },
        executors: (j.executors && typeof j.executors === 'object') ? j.executors : {},
        matrixFx: (j.matrixFx && typeof j.matrixFx === 'object') ? j.matrixFx : {}
      };
    }
  } catch(e) {}
  return { fxIds: [], chaseId: null, cuelistId: null, cueIdx: -1, live: {}, programmer: { active:false, values:{} }, executors: {}, matrixFx: {} };
}
// Écriture différée et coalescée. fs.writeFileSync bloquait la boucle
// d'événements sur la carte SD du Pi — de 20 à 200 ms — et saveActiveEffects
// est appelé à chaque mouvement de fader d'exécuteur, chaque changement de
// matrice, chaque go de cue. En pleine séquence, c'était un gel visible sur la
// sortie. On coalesce les appels rapprochés et on écrit hors du chemin critique,
// par fichier temporaire + rename (atomique : jamais de live_state.json tronqué
// si le courant saute pendant l'écriture).
let aeTimer = null, aePending = false, aeInFlight = false;
const AE_DEBOUNCE_MS = 400;

/* ── Instantané complet de la sortie ────────────────────────────────────────
   On ne mémorisait que « quels effets tournaient ». Après une coupure de
   courant, la lyre reprenait donc son mouvement… lampe fermée : le moteur
   d'effet ne réécrit que ses propres canaux (pan/tilt), et tout le reste —
   dimmer, shutter, couleur, réglés à la main ou par une scène — repartait de
   zéro. On mémorise donc aussi les 512 valeurs de chaque univers, le grand
   master et le blackout. En base64 : 2,7 Ko au lieu de 30 Ko de JSON, sur une
   carte SD ça compte. */
function instantanePersistant() {
  return {
    ...liveState.activeEffects,
    dmx: liveState.universes.map(u => Buffer.from(u).toString('base64')),
    master: liveState.master,
    blackout: !!liveState.blackout
  };
}

// Restitution au démarrage. Les valeurs partent à OLA dès la première image
// de la boucle de rendu : la machine retrouve exactement son état d'avant.
function restaurerInstantane() {
  try {
    if (!fs.existsSync(LIVE_STATE_FILE)) return;
    const j = JSON.parse(fs.readFileSync(LIVE_STATE_FILE, 'utf8'));
    if (Array.isArray(j.dmx)) {
      j.dmx.forEach((b64, i) => {
        if (typeof b64 !== 'string' || !liveState.universes[i]) return;
        const buf = Buffer.from(b64, 'base64');
        for (let c = 0; c < 512; c++) liveState.universes[i][c] = buf[c] || 0;
      });
    }
    if (typeof j.master === 'number') liveState.master = Math.max(0, Math.min(255, j.master));
    if (typeof j.blackout === 'boolean') liveState.blackout = j.blackout;
    const actifs = (j.dmx || []).length;
    if (actifs) console.log(`✓ Sortie DMX restaurée (master ${Math.round(liveState.master/255*100)}%${liveState.blackout ? ', BLACKOUT actif' : ''})`);
  } catch(e) { console.warn('⚠ Instantané DMX illisible — démarrage à zéro.'); }
}

function flushActiveEffects() {
  aeTimer = null;
  if (aeInFlight) { aePending = true; return; }
  aeInFlight = true;
  let payload;
  try { payload = JSON.stringify(instantanePersistant(), null, 2); }
  catch(e) { aeInFlight = false; return; }
  const tmp = LIVE_STATE_FILE + '.tmp';
  fs.writeFile(tmp, payload, 'utf8', err => {
    if (err) { aeInFlight = false; return; }
    fs.rename(tmp, LIVE_STATE_FILE, () => {
      aeInFlight = false;
      if (aePending) { aePending = false; saveActiveEffects(); }
    });
  });
}

function saveActiveEffects() {
  if (aeTimer) return;                // une écriture est déjà programmée
  aeTimer = setTimeout(flushActiveEffects, AE_DEBOUNCE_MS);
  if (aeTimer.unref) aeTimer.unref();
}

// L'arrêt propre ne doit pas perdre le dernier état : là, le synchrone est le
// bon outil — on ne rend plus d'images, il n'y a plus de cadence à tenir.
function saveActiveEffectsNow() {
  if (aeTimer) { clearTimeout(aeTimer); aeTimer = null; }
  try { fs.writeFileSync(LIVE_STATE_FILE, JSON.stringify(instantanePersistant(), null, 2), 'utf8'); } catch(e) {}
}
process.on('SIGTERM', () => { saveActiveEffectsNow(); process.exit(0); });
process.on('SIGINT',  () => { saveActiveEffectsNow(); process.exit(0); });
liveState.activeEffects = loadActiveEffects();
restaurerInstantane();

/* Un `shutdown -h now` au terminal, une prise débranchée : le processus n'a pas
   toujours le temps de recevoir SIGTERM. On prend donc une photo régulière de
   la sortie — mais seulement si elle a bougé, pour ne pas user la carte SD à
   écrire toutes les 5 secondes un fichier identique. */
let empreinteDmx = '';
function empreinteSortie() {
  let h = 0;
  for (const u of liveState.universes) {
    for (let i = 0; i < 512; i++) h = (h * 31 + u[i]) >>> 0;
  }
  return h + ':' + liveState.master + ':' + (liveState.blackout ? 1 : 0);
}
const dmxSnapTimer = setInterval(() => {
  const e = empreinteSortie();
  if (e === empreinteDmx) return;
  empreinteDmx = e;
  saveActiveEffects();
}, 5000);
if (dmxSnapTimer.unref) dmxSnapTimer.unref();

// ── Overlays d'édition transitoires (aides visuelles du Programmer) ──
// Non persistés : réinitialisés à OFF au reboot. Appliqués à la sortie OLA
// au-dessus du programmer (donc indépendants du navigateur une fois poussés).
let editOverlay = { highlight: { active:false, ids:[] }, solo: { active:false, ids:[] } };
// Valeur DMX d'OUVERTURE du shutter utilisée par Highlight (réglable dans ⚙️ Réglages).
function highlightShutterValue() {
  const s = consoleData.settings;
  return (s && s.highlightShutter != null) ? s.highlightShutter : 255;
}

// ── Cache de protection Master (reproduit côté serveur pour un scaling correct
//    avant envoi à OLA, quelle que soit la provenance du changement) ──
// Index fixture-par-id (O(1)) — reconstruit à chaque changement de patch.
let fixtureById = new Map();
function rebuildFixtureIndexServer() {
  fixtureById = new Map(consoleData.fixtures.map(f => [f.id, f]));
}
let masterProtectedChannels = { 1:new Set(), 2:new Set(), 3:new Set(), 4:new Set() };
// Groupe d'attribut par canal (pour les temps de fondu par groupe) : idx -> 'intensity'|'position'|'color'|'beam'
let channelGroupByU = { 1:{}, 2:{}, 3:{}, 4:{} };
function roleToGroup(role) {
  if (role === 'dimmer' || role === 'dimmer_fine') return 'intensity';
  if (role === 'pan' || role === 'tilt' || role === 'pan_fine' || role === 'tilt_fine') return 'position';
  if (['red','green','blue','white','amber','uv','cct','color'].includes(role)) return 'color';
  return 'beam';
}
// Canaux de POSITION (pan/tilt + fine) : préservés pendant le blackout
// (les lyres gardent leur orientation, seule la lumière coupe).
let positionChannels = { 1:new Set(), 2:new Set(), 3:new Set(), 4:new Set() };

function getChannelPatchInfoServer(universeNum, chIdx) {
  for (const f of consoleData.fixtures) {
    if (f.universe !== universeNum) continue;
    const startIdx = f.startAddr - 1;
    const endIdx = startIdx + Math.max(1, f.footprint||1) - 1;
    if (chIdx < startIdx || chIdx > endIdx) continue;
    const offsetInFixture = chIdx - startIdx + 1;
    if (f.channels && Array.isArray(f.channels)) {
      const chDef = f.channels.find(c => c.offset === offsetInFixture);
      if (chDef && chDef.role && chDef.role !== 'none') return { role: chDef.role };
    }
    if (f.panOffset      && offsetInFixture === f.panOffset)      return { role: 'pan' };
    if (f.panFineOffset  && offsetInFixture === f.panFineOffset)  return { role: 'pan_fine' };
    if (f.tiltOffset     && offsetInFixture === f.tiltOffset)     return { role: 'tilt' };
    if (f.tiltFineOffset && offsetInFixture === f.tiltFineOffset) return { role: 'tilt_fine' };
    if (f.dimmerOffset   && offsetInFixture === f.dimmerOffset)   return { role: 'dimmer' };
    return { role: 'other' };
  }
  return null;
}

function rebuildMasterProtectionCacheServer() {
  rebuildFixtureIndexServer();
  for (let u = 1; u <= 4; u++) { masterProtectedChannels[u] = new Set(); positionChannels[u] = new Set(); channelGroupByU[u] = {}; }
  consoleData.fixtures.forEach(f => {
    const startIdx = f.startAddr - 1;
    const footprint = Math.max(1, f.footprint||1);
    for (let off = 1; off <= footprint; off++) {
      const chIdx = startIdx + off - 1;
      if (chIdx < 0 || chIdx >= 512) continue;
      const info = getChannelPatchInfoServer(f.universe, chIdx);
      if (info) channelGroupByU[f.universe][chIdx] = roleToGroup(info.role);
      if (info && info.role !== 'dimmer' && info.role !== 'dimmer_fine') {
        masterProtectedChannels[f.universe].add(chIdx);
      }
      // Canaux de position à préserver pendant le blackout
      if (info && ['pan','pan_fine','tilt','tilt_fine'].includes(info.role)) {
        positionChannels[f.universe].add(chIdx);
      }
    }
  });
}


// Buffers de travail réutilisés (mono-thread, usage synchrone) — évite d'allouer
// deux tableaux de 512 à chaque push (30 fps × univers actifs).
const EMPTY_SET = new Set();
const _scratchCopy = new Array(512);
const _scratchOut  = new Array(512);
// ═══════════════════════════════════════════════════════════════════════════
//  CŒUR DE SORTIE UNIFIÉ
//  Avant : treize endroits appelaient pushUniverseToOLA() sur leur propre
//  minuterie (moteur d'effets, fondus, chase, cuelist, exécuteurs, handlers
//  WebSocket). Le même univers partait trois ou quatre fois par image, à des
//  phases sans rapport entre elles, et dans le désordre. C'était la première
//  cause des saccades.
//
//  Maintenant : ces appels ne font plus que MARQUER l'univers. Une boucle
//  unique compose et sort chaque univers exactement une fois par image, à
//  cadence corrigée par échéance. C'est le modèle des consoles MA et Onyx :
//  un seul moteur de sortie, tout le reste n'est qu'une source qui l'alimente.
// ═══════════════════════════════════════════════════════════════════════════
const RENDER_HZ = Math.max(10, Math.min(60, parseInt(process.env.RENDER_HZ, 10) || 40));
const dirtyUniverses = new Set();   // à sortir vers OLA à la prochaine image
const uiDirtyUniverses = new Set(); // à diffuser aux navigateurs (cadence propre)

// Les anciens sites d'appel conservent ce nom : ils marquent, ils ne sortent plus.
function pushUniverseToOLA(universeNum) {
  if (universeNum >= 1 && universeNum <= 4) {
    dirtyUniverses.add(universeNum);
    uiDirtyUniverses.add(universeNum);
  }
}

// Sortie réelle d'un univers — appelée UNIQUEMENT par la boucle de rendu.
function outputUniverse(universeNum) {
  const base = liveState.universes[universeNum-1];
  // Overlay Programmer + édition : couche prioritaire sur une COPIE (base préservée).
  const prog = liveState.activeEffects && liveState.activeEffects.programmer;
  const hasEdit = editOverlay.highlight.active || editOverlay.solo.active;
  const hasExec = anyExecutorActive();
  let raw = base;
  if ((prog && prog.active) || hasEdit || hasExec) {
    for (let i = 0; i < 512; i++) _scratchCopy[i] = base[i];
    if (hasExec) compositeExecutorsToBuffer(universeNum, _scratchCopy);   // HTP sous le programmer
    if (prog && prog.active) applyProgrammerToBuffer(universeNum, _scratchCopy);
    if (hasEdit) applyEditOverlays(universeNum, _scratchCopy);
    raw = _scratchCopy;
  }
  const out = _scratchOut;
  if (liveState.blackout) {
    // Blackout : tout à zéro SAUF les canaux de position (pan/tilt gardés).
    const posSet = positionChannels[universeNum] || EMPTY_SET;
    for (let i = 0; i < 512; i++) out[i] = posSet.has(i) ? raw[i] : 0;
  } else {
    const protectedSet = masterProtectedChannels[universeNum] || EMPTY_SET;
    const m = liveState.master;
    for (let i = 0; i < 512; i++) out[i] = protectedSet.has(i) ? raw[i] : Math.round(raw[i] * m / 255);
  }
  // Un seul POST en vol par univers. L'agent HTTP est plafonné à 6 sockets :
  // quand OLA ralentit, les requêtes s'empilaient et ressortaient en rafale —
  // des images groupées, donc du mouvement haché. On saute plutôt l'image et
  // on remarque l'univers : la suivante porte de toute façon l'état à jour.
  if (olaInFlight[universeNum-1]) {
    olaSkippedFrames++;
    dirtyUniverses.add(universeNum);
    return;
  }
  olaInFlight[universeNum-1] = true;
  proxyToOLA('/set_dmx', 'POST', remapUniverseParam(`u=${universeNum}&d=${out.join(',')}`), () => {
    olaInFlight[universeNum-1] = false;
  });
}
const olaInFlight = [false, false, false, false];
let olaSkippedFrames = 0;

// ── Boucle de rendu ──────────────────────────────────────────────────────
// setInterval ne garantit pas sa cadence : sous charge les tics s'espacent et
// l'écart se cumule. On vise une ÉCHÉANCE absolue et on corrige à chaque tour.
let renderTimer = null;
let renderDeadline = 0;
let renderJitterMax = 0;      // pire écart observé, exposé au diagnostic
let renderLateFrames = 0;

function renderLoop() {
  const now = nowMs();
  const late = now - renderDeadline;
  if (late > renderJitterMax) renderJitterMax = late;
  if (late > 20) renderLateFrames++;

  try { engineTick(); } catch(e) { console.error('[Moteur] erreur dans engineTick :', e.message); }

  if (dirtyUniverses.size) {
    // Copie puis vidage AVANT la sortie : outputUniverse peut remarquer un
    // univers (POST déjà en vol) et il doit revenir à l'image suivante, pas
    // être effacé par le clear qui suivrait.
    const todo = Array.from(dirtyUniverses);
    dirtyUniverses.clear();
    for (let i = 0; i < todo.length; i++) outputUniverse(todo[i]);
  }

  const step = 1000 / RENDER_HZ;
  renderDeadline += step;
  // Décrochage franc (suspension système, scan Wi-Fi bloquant) : on se
  // resynchronise au lieu de rattraper des dizaines d'images d'un coup.
  const drift = nowMs() - renderDeadline;
  if (drift > step * 4) renderDeadline = nowMs() + step;
  renderTimer = setTimeout(renderLoop, Math.max(0, renderDeadline - nowMs()));
}

// Diagnostic de cadence : RENDER_STATS=1 pour suivre la gigue en direct.
// Sur une console, la gigue est LA mesure qui compte — un mouvement haché est
// toujours une image arrivée en retard, jamais une image mal calculée.
if (process.env.RENDER_STATS === '1') {
  setInterval(() => {
    console.log(`[Rendu] gigue max ${renderJitterMax.toFixed(1)} ms · images en retard ${renderLateFrames} · images OLA sautées ${olaSkippedFrames} · clients ${wsClients.size}`);
    renderJitterMax = 0; renderLateFrames = 0; olaSkippedFrames = 0;
  }, 2000).unref();
}

function startRenderLoop() {
  if (renderTimer) return;
  renderDeadline = nowMs() + 1000 / RENDER_HZ;
  renderTimer = setTimeout(renderLoop, 1000 / RENDER_HZ);
  console.log(`[Rendu] Boucle de sortie unifiée démarrée à ${RENDER_HZ} images/s`);
}

// ═══════════════════════════════════════════════════════════════════════════
//  MOTEUR D'EFFETS CÔTÉ SERVEUR
//  Tourne en continu sur le Pi (indépendant de tout navigateur). Calcule
//  mouvement / couleur / intensité et écrit dans liveState.universes, puis
//  pousse vers OLA. Fermer la page web n'arrête plus rien.
// ═══════════════════════════════════════════════════════════════════════════
const fxtByIdServer = id => fixtureById.get(id);

function hexToRgbServer(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex||'');
  return m ? { r:parseInt(m[1],16), g:parseInt(m[2],16), b:parseInt(m[3],16) } : { r:255, g:0, b:0 };
}
function hsvToRgbServer(h, s, v) {
  const i = Math.floor(h*6), f = h*6-i;
  const p = v*(1-s), q = v*(1-f*s), t = v*(1-(1-f)*s);
  let r,g,b;
  switch (i%6) {
    case 0: r=v;g=t;b=p; break; case 1: r=q;g=v;b=p; break;
    case 2: r=p;g=v;b=t; break; case 3: r=p;g=q;b=v; break;
    case 4: r=t;g=p;b=v; break; case 5: r=v;g=p;b=q; break;
  }
  return { r:Math.round(r*255), g:Math.round(g*255), b:Math.round(b*255) };
}

// Écrit une valeur 8 bits sur un rôle d'une fixture (gère OFL + patch manuel + fine)
// targetU (optionnel) : buffer d'univers cible ; par défaut l'univers live de la fixture.
// Permet d'écrire dans un buffer overlay (programmer) sans muter la base.
function writeFixtureChannelServer(f, role, val8, targetU, touchedSet) {
  const uData = targetU || liveState.universes[f.universe-1];
  if (!uData) return false;
  // ── Corrections de patch pan/tilt ──
  // Appliquées ICI, au seul point d'écriture : tout en bénéficie (programmer,
  // effets, cuelists, positions générées…) sans cas particulier ailleurs.
  if (f.swapPanTilt) {
    if (role === 'pan') role = 'tilt';
    else if (role === 'tilt') role = 'pan';
    else if (role === 'pan_fine') role = 'tilt_fine';
    else if (role === 'tilt_fine') role = 'pan_fine';
  }
  if ((role === 'pan'  || role === 'pan_fine')  && f.invertPan)  val8 = 255 - val8;
  if ((role === 'tilt' || role === 'tilt_fine') && f.invertTilt) val8 = 255 - val8;
  const mark = i => { if (touchedSet) touchedSet.add(i); };
  if (f.channels && Array.isArray(f.channels)) {
    const chDef = f.channels.find(c => c.role === role);
    if (chDef) {
      const fineDef = f.channels.find(c => c.role === role + '_fine');
      const absIdx = f.startAddr - 1 + chDef.offset - 1;
      if (absIdx < 0 || absIdx >= 512) return false;
      if (fineDef) {
        const val16 = Math.round(val8/255*65535);
        uData[absIdx] = Math.floor(val16/256); mark(absIdx);
        const fi = f.startAddr - 1 + fineDef.offset - 1;
        if (fi>=0 && fi<512) { uData[fi] = val16 % 256; mark(fi); }
      } else { uData[absIdx] = val8; mark(absIdx); }
      return true;
    }
    return false;
  }
  let offset, fineOffset;
  if (role==='pan')        { offset=f.panOffset;    fineOffset=f.panFineOffset; }
  else if (role==='tilt')  { offset=f.tiltOffset;   fineOffset=f.tiltFineOffset; }
  else if (role==='dimmer'){ offset=f.dimmerOffset;  fineOffset=0; }
  if (!offset) return false;
  const absIdx = f.startAddr - 1 + offset - 1;
  if (absIdx<0 || absIdx>=512) return false;
  if (fineOffset) {
    const val16 = Math.round(val8/255*65535);
    uData[absIdx] = Math.floor(val16/256); mark(absIdx);
    const fi = f.startAddr - 1 + fineOffset - 1;
    if (fi>=0 && fi<512) { uData[fi] = val16 % 256; mark(fi); }
  } else { uData[absIdx] = val8; mark(absIdx); }
  return true;
}

// ═══════════════════════════════════════════════════════════════════════════
//  PROGRAMMER (couche d'édition prioritaire — style MA/Onyx)
//  Espace temporaire : les valeurs saisies (sélection → attribut) écrasent la
//  sortie SANS modifier la base (scènes/effets). « Clear » restaure la base.
//  État persisté dans live_state.json → survit au reboot ; appliqué à la sortie
//  OLA quel que soit le nombre de navigateurs ouverts (0 inclus).
// ═══════════════════════════════════════════════════════════════════════════
function getProgrammer() {
  const ae = liveState.activeEffects;
  if (!ae.programmer) ae.programmer = { active:false, values:{} };
  return ae.programmer;
}

// Univers touchés par le programmer (pour ne pousser que ceux-là)
function programmerUniverses() {
  const set = new Set();
  const prog = getProgrammer();
  if (!prog.active) return set;
  for (const fid in prog.values) {
    const f = fxtByIdServer(Number(fid));
    if (f) set.add(f.universe);
  }
  return set;
}

// Applique les valeurs du programmer dans un buffer d'univers (copie de la base)
function applyProgrammerToBuffer(universeNum, buf) {
  const prog = getProgrammer();
  if (!prog.active) return false;
  let touched = false;
  for (const fid in prog.values) {
    const f = fxtByIdServer(Number(fid));
    if (!f || f.universe !== universeNum) continue;
    const attrs = prog.values[fid];
    for (const role in attrs) {
      const v = Math.max(0, Math.min(255, Math.round(attrs[role])));
      if (writeFixtureChannelServer(f, role, v, buf)) touched = true;
    }
  }
  return touched;
}

// Fusionne des valeurs dans le programmer. values = { fixtureId: { role: val0-255 } }
function mergeProgrammer(values) {
  const prog = getProgrammer();
  if (!values || typeof values !== 'object') return;
  for (const fid in values) {
    const attrs = values[fid];
    if (!attrs || typeof attrs !== 'object') continue;
    if (!prog.values[fid]) prog.values[fid] = {};
    for (const role in attrs) {
      prog.values[fid][role] = Math.max(0, Math.min(255, Math.round(attrs[role])));
    }
  }
  prog.active = Object.keys(prog.values).length > 0;
  saveActiveEffects();
}

// Vide le programmer (tout, ou seulement certaines fixtures / attributs)
function clearProgrammer(fixtureIds, roles) {
  const prog = getProgrammer();
  if (!fixtureIds || !fixtureIds.length) {
    prog.values = {};
  } else {
    fixtureIds.forEach(fid => {
      const key = String(fid);
      if (!prog.values[key]) return;
      if (roles && roles.length) {
        roles.forEach(r => { delete prog.values[key][r]; });
        if (!Object.keys(prog.values[key]).length) delete prog.values[key];
      } else {
        delete prog.values[key];
      }
    });
  }
  prog.active = Object.keys(prog.values).length > 0;
  saveActiveEffects();
}

// Construit un instantané 512 canaux (base + programmer composité) pour un univers.
// Sert au Record → scène : on enregistre ce qui SORT réellement.
function compositeUniverseSnapshot(universeNum) {
  const base = liveState.universes[universeNum-1];
  const buf = base ? base.slice() : new Array(512).fill(0);
  applyProgrammerToBuffer(universeNum, buf);
  return buf;
}

// Delta du programmer : uniquement les canaux réellement modifiés → { u: { idx: val } }
// Sert au Record en mode TRACKING (on n'enregistre que les changements).
function programmerDeltaByUniverse() {
  const prog = getProgrammer();
  const out = {};
  for (const fid in prog.values) {
    const f = fxtByIdServer(Number(fid));
    if (!f) continue;
    const u = f.universe;
    const tmp = new Array(512).fill(0);
    const touched = new Set();
    for (const role in prog.values[fid]) {
      writeFixtureChannelServer(f, role, prog.values[fid][role], tmp, touched);
    }
    if (!out[u]) out[u] = {};
    touched.forEach(idx => { out[u][idx] = tmp[idx]; });
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
//  POSITIONS (façon MA3) — calibration + génération de grille
//  On pointe les fixtures sur quelques points de référence, on mémorise le
//  pan/tilt PROPRE À CHAQUE machine, puis on interpole pour générer une grille
//  complète de presets sélectifs. Plus fiable qu'un calcul 3D théorique.
// ═══════════════════════════════════════════════════════════════════════════

// Valeur courante d'un rôle : priorité au programmer, sinon la sortie live
function readFixtureRoleServer(f, role) {
  const prog = getProgrammer();
  const pv = prog.values[f.id];
  if (pv && pv[role] != null) return pv[role];   // le programmer stocke déjà des valeurs logiques
  // Lecture depuis la sortie : on applique l'opération INVERSE des corrections
  // de patch, pour retrouver la valeur logique (utile à la calibration).
  let phys = role;
  if (f.swapPanTilt) {
    if (role === 'pan') phys = 'tilt';
    else if (role === 'tilt') phys = 'pan';
  }
  let offset = 0;
  if (f.channels) { const cd = f.channels.find(c => c.role === phys); if (cd) offset = cd.offset; }
  if (!offset) {
    if (phys === 'pan') offset = f.panOffset;
    else if (phys === 'tilt') offset = f.tiltOffset;
    else if (phys === 'dimmer') offset = f.dimmerOffset;
  }
  if (!offset) return null;
  const arr = liveState.universes[f.universe-1];
  if (!arr) return null;
  const idx = (f.startAddr - 1) + (offset - 1);
  if (idx < 0 || idx >= 512) return null;
  let v = arr[idx] || 0;
  if (phys === 'pan'  && f.invertPan)  v = 255 - v;
  if (phys === 'tilt' && f.invertTilt) v = 255 - v;
  return v;
}

// Capture le pan/tilt courant de chaque fixture dans un point de référence
function captureCalibPoint(calib, gi, gj) {
  const values = {};
  let n = 0;
  (calib.fixtureIds || []).forEach(fid => {
    const f = fxtByIdServer(fid); if (!f) return;
    const pan = readFixtureRoleServer(f, 'pan'), tilt = readFixtureRoleServer(f, 'tilt');
    if (pan != null && tilt != null) { values[fid] = { pan, tilt }; n++; }
  });
  let ref = (calib.refs || []).find(r => r.gi === gi && r.gj === gj);
  if (!ref) { ref = { gi, gj, values: {} }; calib.refs = calib.refs || []; calib.refs.push(ref); }
  ref.values = values;
  return n;
}

// Interpolation bilinéaire sur la grille de calibration (u,v dans [0,1])
function interpPanTiltServer(calib, fid, u, v) {
  const gx = Math.max(2, calib.gx || 2), gy = Math.max(2, calib.gy || 2);
  const fx = u * (gx - 1), fy = v * (gy - 1);
  let i0 = Math.max(0, Math.min(gx - 2, Math.floor(fx)));
  let j0 = Math.max(0, Math.min(gy - 2, Math.floor(fy)));
  const tx = fx - i0, ty = fy - j0;
  const at = (gi, gj) => {
    const r = (calib.refs || []).find(r => r.gi === gi && r.gj === gj);
    return (r && r.values && r.values[fid]) ? r.values[fid] : null;
  };
  const c00 = at(i0, j0), c10 = at(i0+1, j0), c01 = at(i0, j0+1), c11 = at(i0+1, j0+1);
  if (!c00 || !c10 || !c01 || !c11) return null;
  const lerp = (a, b, t) => a + (b - a) * t;
  const clamp = x => Math.max(0, Math.min(255, Math.round(x)));
  return {
    pan:  clamp(lerp(lerp(c00.pan,  c10.pan,  tx), lerp(c01.pan,  c11.pan,  tx), ty)),
    tilt: clamp(lerp(lerp(c00.tilt, c10.tilt, tx), lerp(c01.tilt, c11.tilt, tx), ty))
  };
}

// Génère une grille de presets Position sélectifs à partir d'une calibration
function generatePositionPresets(calib, cols, rows, prefix, middleMode) {
  cols = Math.max(1, Math.min(30, parseInt(cols) || 1));
  rows = Math.max(1, Math.min(30, parseInt(rows) || 1));
  const made = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      // middleMode : centre les positions au lieu de coller aux bords (nb impair)
      const u = cols > 1 ? (middleMode ? (i + 0.5) / cols : i / (cols - 1)) : 0.5;
      const v = rows > 1 ? (middleMode ? (j + 0.5) / rows : j / (rows - 1)) : 0.5;
      const byFixture = {};
      let n = 0;
      (calib.fixtureIds || []).forEach(fid => {
        const pt = interpPanTiltServer(calib, fid, u, v);
        if (pt) { byFixture[fid] = { pan: pt.pan, tilt: pt.tilt }; n++; }
      });
      if (!n) continue;
      const p = {
        id: Date.now() + made.length,
        name: (prefix || calib.name || 'Pos') + ' ' + (j + 1) + '-' + (i + 1),
        type: 'position',
        values: {},                 // vide : ce preset est sélectif
        byFixture,
        calibId: calib.id,
        createdAt: new Date().toISOString()
      };
      consoleData.palettes.push(p);
      made.push(p);
    }
  }
  return made;
}

// Diffuse l'état programmer à tous les navigateurs (affichage rouge des valeurs)
function broadcastProgrammer(exceptSocket) {
  const prog = getProgrammer();
  broadcastWs({ type:'programmer', active: prog.active, values: prog.values }, exceptSocket);
}

// Pousse vers OLA tous les univers touchés par le programmer (après merge/clear)
function pushProgrammerUniverses(prevUniverses) {
  const set = new Set(programmerUniverses());
  // Inclure les univers précédemment touchés (pour restaurer la base après un clear)
  if (prevUniverses) prevUniverses.forEach(u => set.add(u));
  set.forEach(u => {
    pushUniverseToOLA(u);
  });
}

// ── Overlays d'édition : HIGHLIGHT et SOLO ──
const INTENSITY_ROLES = ['dimmer','red','green','blue','white','amber','uv'];

function applyEditOverlays(universeNum, buf) {
  // SOLO : éteint (intensité 0) toutes les fixtures NON sélectionnées de l'univers
  if (editOverlay.solo.active) {
    const soloSet = new Set(editOverlay.solo.ids.map(Number));
    consoleData.fixtures.forEach(f => {
      if (f.universe !== universeNum || soloSet.has(f.id)) return;
      const roles = new Set((f.channels||[]).map(c => c.role));
      INTENSITY_ROLES.forEach(r => {
        if (roles.has(r) || (r==='dimmer' && f.dimmerOffset)) writeFixtureChannelServer(f, r, 0, buf);
      });
    });
  }
  // HIGHLIGHT : amène les fixtures sélectionnées à un état BIEN VISIBLE.
  // Intensité seule ne suffit pas sur une LED/lyre : sans shutter ouvert et sans
  // couleur, dimmer plein = noir. On force donc un BLANC PLEIN, SHUTTER OUVERT :
  //   dimmer=255 · shutter=valeur réglable (⚙️ Réglages) · blanc complet (W + RGB=255)
  // Overlay non destructif : OFF restaure la base/programmer (couleur incluse).
  if (editOverlay.highlight.active) {
    editOverlay.highlight.ids.map(Number).forEach(id => {
      const f = fxtByIdServer(id);
      if (!f || f.universe !== universeNum) return;
      const roles = new Set((f.channels||[]).map(c => c.role));
      if (roles.has('dimmer') || f.dimmerOffset) writeFixtureChannelServer(f, 'dimmer', 255, buf);
      if (roles.has('shutter')) writeFixtureChannelServer(f, 'shutter', highlightShutterValue(), buf);
      // Couleur : blanc plein pour être visible (RGBW → tout à fond)
      ['white','red','green','blue'].forEach(r => { if (roles.has(r)) writeFixtureChannelServer(f, r, 255, buf); });
    });
  }
}

function allFixtureUniverses() {
  const s = new Set();
  consoleData.fixtures.forEach(f => s.add(f.universe));
  if (!s.size) s.add(1);
  return s;
}
// Pousse tous les univers contenant des fixtures (pour appliquer/retirer highlight ou solo)
function pushEditUniverses() {
  allFixtureUniverses().forEach(u => {
    pushUniverseToOLA(u);
  });
}
function broadcastEditState(exceptSocket) {
  broadcastWs({ type:'editState', highlight: editOverlay.highlight, solo: editOverlay.solo }, exceptSocket);
}

// ── Répartition de la phase entre les machines ──────────────────────────────
// Le décalage entre machines, c'est ce qui transforme « toutes pareil » en
// vague, en éventail ou en symétrie. Un décalage fixe en degrés (mode manuel)
// oblige à recalculer à la main dès qu'on ajoute une machine : 360/N. Les modes
// « spread » et « wing » le font pour nous et restent justes quel que soit le
// nombre de machines assignées.
//   spread : les N machines se partagent T tours complets → vague continue
//   wing   : symétrie miroir depuis le centre → éventail qui s'ouvre
//   manual : décalage fixe par machine (comportement historique)
function fxPhaseDegServer(cfg, idx, n) {
  const mode = cfg.phaseMode || (cfg.phaseOffset ? 'manual' : 'none');
  const tours = Math.max(1, Math.min(4, cfg.spreadTurns || 1));
  if (mode === 'none' || n <= 1) return 0;
  if (mode === 'spread') return (idx * 360 * tours) / n;
  if (mode === 'wing') {
    // Les deux moitiés s'écartent en miroir depuis le centre du groupe.
    const centre = (n - 1) / 2;
    const dist   = Math.abs(idx - centre);
    const distMax = centre || 1;
    return (dist / distMax) * 360 * tours / 2;
  }
  return idx * (cfg.phaseOffset || 0);
}

// ── Calcul d'une frame de mouvement (FX de l'onglet FX) ──
function runMoveFxFrame(fx, elapsed) {
  const period = fx.speed || 4;
  const _saw = a => { const t=((a/(2*Math.PI))%1+1)%1; return t*2-1; };
  const _tri = a => { const t=((a/(2*Math.PI))%1+1)%1; return t<0.5?t*4-1:3-t*4; };
  const _pulse = a => Math.sin(a)>=0?1:-1;
  fx.fixtureIds.forEach((fid, idx) => {
    const f = fxtByIdServer(fid); if (!f) return;
    const phaseRad = fxPhaseDegServer(fx, idx, fx.fixtureIds.length)*Math.PI/180;
    const baseAngle = 2*Math.PI*elapsed/period + phaseRad;
    const xAngle = baseAngle + (fx.xOffset||0)*Math.PI/180;
    const yAngle = baseAngle + (fx.yOffset||0)*Math.PI/180;
    let panN=0, tiltN=0;
    switch (fx.shape) {
      case 'circle':     panN=Math.sin(xAngle); tiltN=Math.cos(yAngle); break;
      case 'figure8':    panN=Math.sin(xAngle); tiltN=Math.sin(2*yAngle); break;
      case 'line':       panN=Math.sin(xAngle); tiltN=0; break;
      case 'lineV':      panN=0; tiltN=Math.sin(yAngle); break;
      case 'square':     panN=_pulse(xAngle); tiltN=_pulse(yAngle+Math.PI/2); break;
      case 'triangle':   panN=_tri(xAngle); tiltN=_tri(yAngle+Math.PI/2); break;
      case 'diamond':    panN=_tri(xAngle); tiltN=_tri(yAngle); break;
      case 'tilt':       panN=0; tiltN=Math.sin(yAngle); break;
      case 'pan':        panN=Math.sin(xAngle); tiltN=0; break;
      case 'saw':        panN=_saw(xAngle); tiltN=_saw(yAngle+Math.PI/2); break;
      case 'sawRev':     panN=-_saw(xAngle); tiltN=-_saw(yAngle+Math.PI/2); break;
      case 'pulse':      panN=_pulse(xAngle)*0.5; tiltN=_pulse(yAngle)*0.5; break;
      case 'bounce':     panN=Math.sin(xAngle); tiltN=Math.abs(Math.sin(yAngle)); break;
      case 'swing':      panN=Math.sin(xAngle); tiltN=Math.sin(xAngle)*Math.sin(xAngle)*0.3; break;
      case 'spiral':     { const r=Math.abs(Math.sin(xAngle*0.5)); panN=r*Math.sin(xAngle); tiltN=r*Math.cos(yAngle); } break;
      case 'lemniscate': { const d=1+Math.sin(xAngle)*Math.sin(xAngle); panN=Math.cos(xAngle)/d; tiltN=Math.sin(xAngle)*Math.cos(xAngle)/d; } break;
      case 'random':     panN=Math.sin(xAngle*1.3)*0.6+Math.sin(xAngle*0.51+phaseRad)*0.4; tiltN=Math.cos(yAngle*0.87)*0.6+Math.sin(yAngle*1.7+phaseRad)*0.4; break;
      // ── Ajouts : le répertoire classique qui manquait ──
      // Ballyhoo : pan et tilt sur des fréquences non harmoniques, la figure
      // ne se referme jamais. C'est LE mouvement de balayage de concert.
      case 'ballyhoo':   panN=Math.sin(xAngle*1.0); tiltN=Math.sin(yAngle*1.618+Math.PI/3); break;
      case 'circleCCW':  panN=Math.sin(-xAngle); tiltN=Math.cos(yAngle); break;
      case 'zigzag':     panN=_tri(xAngle); tiltN=_pulse(yAngle*2)*0.6; break;
      // Étoile à 5 branches : rayon modulé cinq fois par tour.
      case 'star':       { const r=0.45+0.55*Math.abs(Math.cos(xAngle*2.5)); panN=r*Math.sin(xAngle); tiltN=r*Math.cos(yAngle); } break;
      case 'nod':        panN=Math.sin(xAngle)*0.12; tiltN=Math.sin(yAngle)*0.9; break;
      case 'wave':       panN=Math.sin(xAngle)*0.85; tiltN=Math.sin(yAngle*2)*0.35; break;
      // Spirale qui s'ouvre puis se referme, au lieu de rester à rayon constant.
      case 'spiralOut':  { const r=((elapsed/period)%1); panN=r*Math.sin(xAngle*6); tiltN=r*Math.cos(yAngle*6); } break;
      case 'cross':      { const t=((elapsed/period)%1); panN=(t<0.5)?Math.sin(xAngle*2):0; tiltN=(t<0.5)?0:Math.sin(yAngle*2); } break;
      // Chase de position : une seule machine bouge à la fois, les autres tiennent le centre.
      case 'chasePos':   { const n=fx.fixtureIds.length||1; const active=Math.floor((elapsed/period)*n)%n;
                           if (idx===active) { panN=Math.sin(xAngle*4); tiltN=Math.cos(yAngle*4); } else { panN=0; tiltN=0; } } break;
      // Balayage lent facon poursuite : longue traversee, retour rapide.
      case 'search':     { const t=((elapsed/period)%1); panN=(t<0.8)?(t/0.8)*2-1:1-((t-0.8)/0.2)*2; tiltN=Math.sin(yAngle*0.5)*0.25; } break;
      default:           panN=Math.sin(xAngle); tiltN=Math.cos(yAngle);
    }
    const panSize=(fx.sizePan/100)*127, tiltSize=(fx.sizeTilt/100)*127;
    let panVal=Math.round(fx.centerPan+panN*panSize);
    let tiltVal=Math.round(fx.centerTilt+tiltN*tiltSize);
    panVal=Math.max(0,Math.min(255,panVal)); tiltVal=Math.max(0,Math.min(255,tiltVal));
    writeFixtureChannelServer(f,'pan',panVal);
    writeFixtureChannelServer(f,'tilt',tiltVal);
  });
}

// ── Calcul d'une frame couleur intégrée ──
function runColorFrame(cfg, elapsed) {
  const period = cfg.speed || 4;
  const A = hexToRgbServer(cfg.colorA), B = hexToRgbServer(cfg.colorB);
  const lerp=(a,b,t)=>Math.round(a+(b-a)*t);
  const N=cfg.fixtureIds.length;
  cfg.fixtureIds.forEach((fid, idx) => {
    const f=fxtByIdServer(fid); if(!f) return;
    const phDeg=fxPhaseDegServer(cfg, idx, N);
    const baseAngle=2*Math.PI*elapsed/period+phDeg*Math.PI/180;
    let rgb;
    switch (cfg.shape) {
      case 'rainbow': { const hue=((elapsed/period)+phDeg/360)%1; rgb=hsvToRgbServer((hue+1)%1,1,1); break; }
      case 'fade2':   { const t=0.5+0.5*Math.sin(baseAngle); rgb={r:lerp(A.r,B.r,t),g:lerp(A.g,B.g,t),b:lerp(A.b,B.b,t)}; break; }
      case 'snap2':   rgb=Math.sin(baseAngle)>=0?A:B; break;
      case 'chase2':  { const active=Math.floor((elapsed/period)*N)%N; rgb=(idx===active)?A:B; break; }
      case 'pulseCol':{ const t=Math.max(0,Math.sin(baseAngle)); rgb={r:lerp(0,A.r,t),g:lerp(0,A.g,t),b:lerp(0,A.b,t)}; break; }
      case 'fire':    { const v=0.55+0.45*Math.random(); rgb={r:Math.round(255*v),g:Math.round((60+Math.random()*80)*v),b:0}; break; }
      // ── Ajouts couleur ──
      // Strobe coloré : la couleur A claque sur fond noir, pas de fondu.
      case 'strobeCol':{ const t=((baseAngle/(2*Math.PI))%1+1)%1; rgb=(t<0.5)?A:{r:0,g:0,b:0}; break; }
      case 'police':  { const t=((baseAngle/(2*Math.PI))%1+1)%1;
                        rgb=(t<0.25)?{r:255,g:0,b:0}:(t<0.5)?{r:0,g:0,b:0}:(t<0.75)?{r:0,g:40,b:255}:{r:0,g:0,b:0}; break; }
      // Bougie : oscillation lente + grain aléatoire sur un blanc chaud.
      case 'candle':  { const v=0.68+0.18*Math.sin(baseAngle*3.1)+0.14*Math.random();
                        rgb={r:Math.round(255*v),g:Math.round(150*v),b:Math.round(55*v)}; break; }
      // Scintillement : chaque machine s'allume brièvement au hasard.
      case 'sparkle': { const on=Math.random()<0.12; rgb=on?{r:255,g:255,b:255}:{r:0,g:0,b:0}; break; }
      // Dégradé figé A→B réparti sur le groupe : un fondu dans l'espace, pas dans le temps.
      case 'gradient':{ const t=N>1?idx/(N-1):0; rgb={r:lerp(A.r,B.r,t),g:lerp(A.g,B.g,t),b:lerp(A.b,B.b,t)}; break; }
      // Couleur tirée au hasard, changée à chaque cycle, différente par machine.
      case 'randomCol':{ const graine=Math.floor(elapsed/period)+idx*7.13;
                         const hue=(Math.sin(graine*12.9898)*43758.5453)%1; rgb=hsvToRgbServer((hue+1)%1,1,1); break; }
      default:        { const hue=((elapsed/period)+phDeg/360)%1; rgb=hsvToRgbServer((hue+1)%1,1,1); }
    }
    writeFixtureChannelServer(f,'red',rgb.r); writeFixtureChannelServer(f,'green',rgb.g); writeFixtureChannelServer(f,'blue',rgb.b);
  });
}

// ── Calcul d'une frame intensité intégrée ──
function runDimmerFrame(cfg, elapsed) {
  const period=cfg.speed||2;
  const depth=Math.max(0,Math.min(100,cfg.depth))/100;
  const N=cfg.fixtureIds.length;
  cfg.fixtureIds.forEach((fid, idx) => {
    const f=fxtByIdServer(fid); if(!f) return;
    const baseAngle=2*Math.PI*elapsed/period+fxPhaseDegServer(cfg, idx, N)*Math.PI/180;
    const sawUp=((baseAngle/(2*Math.PI))%1+1)%1;
    let wave;
    switch (cfg.shape) {
      case 'sine':    wave=0.5+0.5*Math.sin(baseAngle); break;
      case 'ramp':    wave=sawUp; break;
      case 'rampRev': wave=1-sawUp; break;
      case 'strobe':  wave=(sawUp<0.5)?1:0; break;
      case 'chaseDim':{ const active=Math.floor((elapsed/period)*N)%N; wave=(idx===active)?1:0; break; }
      case 'flicker': wave=0.5+0.3*Math.sin(baseAngle*7.3)+0.2*(Math.random()-0.5); break;
      case 'bounceD': wave=Math.abs(Math.sin(baseAngle)); break;
      // ── Ajouts intensité ──
      // Kick : attaque instantanée puis décroissance — le contraire d'une rampe.
      case 'kick':    wave=Math.pow(1-sawUp, 3); break;
      // Double flash : deux coups rapprochés, puis silence.
      case 'dblFlash':wave=(sawUp<0.08||(sawUp>0.16&&sawUp<0.24))?1:0; break;
      // Respiration : montée et descente très douces, jamais au noir complet.
      case 'breathe': wave=0.25+0.75*Math.pow(0.5+0.5*Math.sin(baseAngle),2); break;
      // Scintillement aléatoire, machine par machine.
      case 'sparkleD':wave=(Math.random()<0.10)?1:0; break;
      // Strobe inversé : noir bref sur fond allumé.
      case 'invStrobe':wave=(sawUp<0.15)?0:1; break;
      // Chase inverse : la machine active est la seule ÉTEINTE.
      case 'chaseOff':{ const active=Math.floor((elapsed/period)*N)%N; wave=(idx===active)?0:1; break; }
      // Escalier : paliers francs au lieu d'une rampe continue.
      case 'steps':   wave=Math.floor(sawUp*5)/4; break;
      default:        wave=0.5+0.5*Math.sin(baseAngle);
    }
    wave=Math.max(0,Math.min(1,wave));
    const val=Math.round(255*((1-depth)+depth*wave));
    writeFixtureChannelServer(f,'dimmer',val);
    if(val>0) writeFixtureChannelServer(f,'shutter',255);
  });
}

// ── PIXEL-MAPPING : effets génératifs sur une matrice de fixtures RGB ──
const matrixByIdServer = id => consoleData.matrices.find(m => m.id === id);
function matrixCellColor(type, x, y, cols, rows, t, cfg) {
  const spd = cfg.speed || 1;
  const A = hexToRgbServer(cfg.colorA || '#ff0000'), B = hexToRgbServer(cfg.colorB || '#0000ff');
  const lerp = (a,b,r) => Math.round(a + (b-a)*r);
  const nx = cols > 1 ? x/(cols-1) : 0, ny = rows > 1 ? y/(rows-1) : 0;
  switch (type) {
    case 'rainbow':  return hsvToRgbServer(((nx + t*spd*0.15)%1+1)%1, 1, 1);
    case 'rainbowY': return hsvToRgbServer(((ny + t*spd*0.15)%1+1)%1, 1, 1);
    case 'rainbowD': return hsvToRgbServer(((((nx+ny)/2) + t*spd*0.15)%1+1)%1, 1, 1);
    case 'gradient': { const r=nx; return { r:lerp(A.r,B.r,r), g:lerp(A.g,B.g,r), b:lerp(A.b,B.b,r) }; }
    case 'chase':    { const on = Math.floor((t*spd*2)%cols) === x; return on ? A : {r:0,g:0,b:0}; }
    case 'chaseY':   { const on = Math.floor((t*spd*2)%rows) === y; return on ? A : {r:0,g:0,b:0}; }
    case 'scrollH':  { const v=0.5+0.5*Math.sin(nx*Math.PI*2 - t*spd*3); return { r:lerp(A.r,B.r,v), g:lerp(A.g,B.g,v), b:lerp(A.b,B.b,v) }; }
    case 'plasma':   { const v=0.5+0.5*Math.sin(nx*6+t*spd)*Math.cos(ny*6 - t*spd*0.7); return { r:lerp(A.r,B.r,v), g:lerp(A.g,B.g,v), b:lerp(A.b,B.b,v) }; }
    case 'fire':     { const base=Math.max(0,1-ny); const flick=0.6+0.4*Math.sin(t*spd*8 + x*1.7 + y); const v=Math.max(0,Math.min(1,base*flick)); return { r:Math.round(255*v), g:Math.round(120*v*v), b:0 }; }
    case 'sparkle':  { let s=Math.sin(x*12.9+y*78.2+Math.floor(t*spd*6)*43.1)*43758.5; s=((s%1)+1)%1; return s>0.85 ? {r:255,g:255,b:255} : {r:0,g:0,b:0}; }
    default:         return hsvToRgbServer(((nx + t*spd*0.15)%1+1)%1, 1, 1);
  }
}
// ── Émetteur Art-Net (ArtDmx) direct sur le réseau ──
let artnetSocket = null;
let artnetSeq = {};
function getArtnetSocket() {
  if (!artnetSocket) {
    artnetSocket = dgram.createSocket('udp4');
    artnetSocket.on('error', () => {});
    try { artnetSocket.bind(() => { try { artnetSocket.setBroadcast(true); } catch(e){} }); } catch(e){}
  }
  return artnetSocket;
}
// data512 : tableau 0-255 ; universe : Port-Address 15 bits (Net<<8 | Subnet<<4 | Univers)
function sendArtnet(ip, universe, data512, keyId) {
  if (!ip) return;
  const sock = getArtnetSocket();
  const seq = ((artnetSeq[keyId] || 0) % 255) + 1; artnetSeq[keyId] = seq;
  const hdr = Buffer.alloc(18);
  hdr.write('Art-Net\0', 0, 'latin1');   // ID (8 octets, null inclus)
  hdr.writeUInt16LE(0x5000, 8);          // OpCode ArtDmx (little-endian)
  hdr.writeUInt8(0, 10); hdr.writeUInt8(14, 11); // ProtVer 14 (hi, lo)
  hdr.writeUInt8(seq, 12);               // Sequence
  hdr.writeUInt8(0, 13);                 // Physical
  hdr.writeUInt8(universe & 0xFF, 14);   // SubUni (Subnet+Universe)
  hdr.writeUInt8((universe >> 8) & 0x7F, 15); // Net
  hdr.writeUInt16BE(512, 16);            // Length
  const pkt = Buffer.concat([hdr, Buffer.from(data512)]);
  try { sock.send(pkt, 0, pkt.length, 6454, ip, () => {}); } catch(e){}
}
// Rendu d'une matrice en mode Art-Net : pixels → canaux consécutifs → UDP
const _artnetScratch = new Array(512).fill(0);
function runMatrixArtnet(matrix, cfg, elapsed) {
  const cols = matrix.cols || 1, rows = matrix.rows || 1;
  const bright = (cfg.bright != null ? cfg.bright : 100) / 100;
  const start = (matrix.artnetStart || 1) - 1;
  const buf = _artnetScratch; buf.fill(0);
  const cl = v => Math.max(0, Math.min(255, Math.round(v)));
  for (let idx = 0; idx < cols*rows; idx++) {
    const x = idx % cols, y = Math.floor(idx / cols);
    const c = matrixCellColor(cfg.type || 'rainbow', x, y, cols, rows, elapsed, cfg);
    const base = start + idx*3;
    if (base+2 < 512) { buf[base]=cl(c.r*bright); buf[base+1]=cl(c.g*bright); buf[base+2]=cl(c.b*bright); }
  }
  sendArtnet(matrix.artnetIp, matrix.artnetUniverse || 0, buf, 'mx'+matrix.id);
}
function runMatrixFrame(matrix, cfg, elapsed) {
  if (matrix.outMode === 'artnet') { runMatrixArtnet(matrix, cfg, elapsed); return; }
  const cols = matrix.cols || 1;
  const bright = (cfg.bright != null ? cfg.bright : 100) / 100;
  matrix.cells.forEach((cell, idx) => {
    if (!cell || cell.fixtureId == null) return;
    const f = fxtByIdServer(cell.fixtureId); if (!f) return;
    const x = idx % cols, y = Math.floor(idx / cols);
    const c = matrixCellColor(cfg.type || 'rainbow', x, y, cols, matrix.rows||1, elapsed, cfg);
    writeFixtureChannelServer(f, 'red',   Math.round(c.r * bright));
    writeFixtureChannelServer(f, 'green', Math.round(c.g * bright));
    writeFixtureChannelServer(f, 'blue',  Math.round(c.b * bright));
    writeFixtureChannelServer(f, 'dimmer', 255); // sans effet si la fixture n'a pas de dimmer
  });
}

// ── Boucle principale du moteur (30 fps) ──
let engineT0 = nowSec();
let engineTimer = null;
let engineActiveUniverses = new Set();

function engineTick() {
  if (!engineNeeded()) return;   // appelé à chaque image : sortie immédiate si rien ne tourne
  const elapsed = nowSec() - engineT0;
  const ae = liveState.activeEffects;
  engineActiveUniverses.clear();
  let anyActive = false;

  // 1. Effets de mouvement (FX)
  (ae.fxIds||[]).forEach(id => {
    const fx = consoleData.fx.find(f => f.id === id);
    if (fx && fx.fixtureIds && fx.fixtureIds.length) {
      const type = fx.fxType || 'move';
      if (type === 'move')       runMoveFxFrame(fx, elapsed);
      else if (type === 'color') runColorFrame({ ...fx, colorA:fx.colorA, colorB:fx.colorB }, elapsed);
      else if (type === 'dimmer')runDimmerFrame({ ...fx, depth:fx.sizePan }, elapsed);
      fx.fixtureIds.forEach(fid => { const f=fxtByIdServer(fid); if(f) engineActiveUniverses.add(f.universe); });
      anyActive = true;
    }
  });

  // 2. Effets intégrés couleur/intensité (Playback)
  const live = ae.live || {};
  if (live.color && live.color.cfg) {
    runColorFrame(live.color.cfg, elapsed);
    live.color.cfg.fixtureIds.forEach(fid => { const f=fxtByIdServer(fid); if(f) engineActiveUniverses.add(f.universe); });
    anyActive = true;
  }
  if (live.dimmer && live.dimmer.cfg) {
    runDimmerFrame(live.dimmer.cfg, elapsed);
    live.dimmer.cfg.fixtureIds.forEach(fid => { const f=fxtByIdServer(fid); if(f) engineActiveUniverses.add(f.universe); });
    anyActive = true;
  }

  // 3. Pixel-mapping (effets matrice)
  const mfx = ae.matrixFx || {};
  for (const mid in mfx) {
    const matrix = matrixByIdServer(Number(mid));
    const cfg = mfx[mid];
    if (!matrix || !cfg) continue;
    if (matrix.outMode === 'artnet') {
      runMatrixFrame(matrix, cfg, elapsed);   // envoi UDP direct, pas d'univers OLA
      anyActive = true;
    } else if (matrix.cells && matrix.cells.length) {
      runMatrixFrame(matrix, cfg, elapsed);
      matrix.cells.forEach(c => { if (c && c.fixtureId!=null) { const f=fxtByIdServer(c.fixtureId); if(f) engineActiveUniverses.add(f.universe); } });
      anyActive = true;
    }
  }

  if (anyActive) {
    // On se contente de MARQUER. La boucle de rendu sort les univers, la boucle
    // d'interface diffuse aux navigateurs — à sa propre cadence. Plus aucune
    // sérialisation JSON ni écriture socket dans le chemin de rendu DMX : c'est
    // ce couplage qui faisait saccader la sortie dès qu'un client traînait.
    engineActiveUniverses.forEach(pushUniverseToOLA);
  }
}

function engineNeeded() {
  const ae = liveState.activeEffects;
  if (!ae) return false;
  if ((ae.fxIds||[]).length > 0) return true;
  if (ae.live && (ae.live.color || ae.live.dimmer)) return true;
  if (ae.matrixFx && Object.keys(ae.matrixFx).length > 0) return true;
  return false;
}

// La boucle de rendu tourne en permanence : engineTick ressort aussitôt quand
// il n'y a rien à calculer. Cette fonction ne sert plus qu'à journaliser les
// transitions — les sites d'appel existants restent valides.
let engineWasActive = false;
function ensureEngineRunning() {
  const need = engineNeeded();
  if (need === engineWasActive) return;
  engineWasActive = need;
  console.log(need ? '[Moteur] Effets démarrés' : '[Moteur] Tous les effets arrêtés');
}

// ═══════════════════════════════════════════════════════════════════════════
//  MOTEUR CHASE / CUELIST CÔTÉ SERVEUR
//  Enchaîne des scènes dans le temps (BPM ou temps par étape), avec fades.
//  Tourne sur le Pi : perdre la connexion ou fermer la page n'arrête rien.
// ═══════════════════════════════════════════════════════════════════════════
const scByIdServer = id => consoleData.scenes.find(s => s.id === id);

// Applique une scène (snap) dans liveState puis pousse à OLA + navigateurs
function applySceneServer(sc) {
  if (!sc) return;
  const u = sc.universe || 1;
  const uData = liveState.universes[u-1];
  if (!uData) return;
  for (let i=0;i<512;i++) uData[i] = sc.channels[i]||0;
  pushUniverseToOLA(u);
}

// Fade progressif vers une scène (steps à 30fps)
let fadeTimers = {};
function fadeToSceneServer(sc, secs, tag) {
  if (!sc) return;
  const u = sc.universe || 1;
  const uData = liveState.universes[u-1];
  if (!uData) return;
  if (fadeTimers[tag]) { clearInterval(fadeTimers[tag]); delete fadeTimers[tag]; }
  const sv = [...uData];
  // La progression est lue sur l'horloge, pas comptée en nombre de tics.
  // setInterval ne garantit pas sa cadence : dès que la boucle d'événements
  // est chargée (pixel-mapping, 4 univers, scan WiFi), les tics s'espacent et
  // un fade de 3 s en durait 4. Sur une console, un fade de 3 s dure 3 s.
  const durMs = Math.max(1, secs * 1000);
  const t0 = nowMs();
  fadeTimers[tag] = setInterval(() => {
    const r = Math.min(1, (nowMs() - t0) / durMs);
    for (let i=0;i<512;i++) uData[i] = Math.round(sv[i] + ((sc.channels[i]||0)-sv[i])*r);
    pushUniverseToOLA(u);
    if (r >= 1) { clearInterval(fadeTimers[tag]); delete fadeTimers[tag]; }
  }, 1000/30);
}

// ── CHASE ──
let chaseState = { playing:false, chaseId:null, step:0, timer:null, stepStart:0, stepMs:0, stepOnBpm:true };
function startChaseServer(chaseId) {
  const chase = consoleData.chases.find(c => c.id === chaseId);
  if (!chase || !chase.steps || !chase.steps.length) return;
  stopChaseServer();
  chaseState = { playing:true, chaseId, step:0, timer:null, stepStart:nowMs(), stepMs:0, stepOnBpm:true };
  liveState.activeEffects.chaseId = chaseId;
  saveActiveEffects();
  runChaseStepServer();
  console.log(`[Chase] Démarré : ${chase.name}`);
}
function runChaseStepServer() {
  if (!chaseState.playing) return;
  const chase = consoleData.chases.find(c => c.id === chaseState.chaseId);
  if (!chase || !chase.steps.length) return;
  const step = chase.steps[chaseState.step];
  if (step) {
    const sc = scByIdServer(step.sceneId);
    if (sc) {
      const fd = chase.fadeTime || 0;
      if (fd > 0) fadeToSceneServer(sc, fd, 'chase');
      else applySceneServer(sc);
    }
    broadcastWs({ type:'chaseStep', chaseId: chase.id, step: chaseState.step });
  }
  // Étape à durée fixe (step.time) ou au tempo du chase. On mémorise laquelle,
  // et quand elle a commencé : sans ça, impossible de replanifier proprement
  // quand le tempo change en cours de route.
  const onBpm = !(step && step.time);
  const ms = onBpm ? (60000/(chase.bpm||120)) : step.time*1000;
  chaseState.stepStart = nowMs();
  chaseState.stepMs = ms;
  chaseState.stepOnBpm = onBpm;
  chaseState.timer = setTimeout(advanceChaseStep, ms);
}

function advanceChaseStep() {
  const chase = consoleData.chases.find(c => c.id === chaseState.chaseId);
  if (!chase || !chase.steps.length) return;
  chaseState.step++;
  if (chaseState.step >= chase.steps.length) {
    if (chase.loop !== false) chaseState.step = 0;
    else { stopChaseServer(); return; }
  }
  runChaseStepServer();
}

// ── Tempo en direct ──────────────────────────────────────────────────────
// Taper le tempo pendant qu'un chase tourne doit s'entendre TOUT DE SUITE.
// Avant, le nouveau BPM n'était lu qu'au démarrage de l'étape suivante : sur un
// chase lent, on attendait plusieurs secondes avant d'entendre son propre tap.
// Ici on recalcule l'étape en cours au prorata du temps déjà écoulé.
function setChaseTempoLive(bpm) {
  bpm = Math.max(20, Math.min(600, Math.round(+bpm || 0)));
  if (!bpm) return null;
  const chase = consoleData.chases.find(c => c.id === chaseState.chaseId);
  if (!chase) return null;

  chase.bpm = bpm;
  saveData(consoleData);

  // Étape à durée fixe : le tempo ne la concerne pas, elle finit comme prévu.
  if (chaseState.playing && chaseState.stepOnBpm) {
    const newMs = 60000 / bpm;
    const elapsed = nowMs() - chaseState.stepStart;
    if (chaseState.timer) clearTimeout(chaseState.timer);
    const remaining = newMs - elapsed;
    if (remaining <= 0) {
      // Le tempo accéléré rend l'étape déjà finie : on enchaîne immédiatement.
      advanceChaseStep();
    } else {
      chaseState.stepMs = newMs;
      chaseState.timer = setTimeout(advanceChaseStep, remaining);
    }
  }
  console.log(`[Chase] Tempo → ${bpm} BPM${chaseState.playing ? ' (étape en cours replanifiée)' : ''}`);
  broadcastWs({ type:'chaseTempo', chaseId: chase.id, bpm });
  return { chaseId: chase.id, bpm };
}
function stopChaseServer() {
  if (chaseState.timer) clearTimeout(chaseState.timer);
  chaseState = { playing:false, chaseId:null, step:0, timer:null, stepStart:0, stepMs:0, stepOnBpm:true };
  liveState.activeEffects.chaseId = null;
  saveActiveEffects();
  broadcastWs({ type:'chaseStop' });
}

// ═══ TRACKING ═══
// En mode tracking, chaque cue ne stocke que ses CHANGEMENTS (cue.delta = {u:{idx:val}}).
// L'état de sortie d'un cue = accumulation des deltas depuis le début jusqu'à lui
// (chaque canal garde sa dernière valeur définie = « track »). block/unblock ci-dessous.
function cuelistUniversesServer(cl) {
  const set = new Set();
  (cl.cues||[]).forEach(c => { if (c.delta) Object.keys(c.delta).forEach(u => set.add(+u)); });
  if (!set.size) set.add(1);
  return set;
}
// Calcule le buffer 512 d'un univers pour le cue `idx` (deltas 0..idx accumulés)
function computeTrackedUniverseServer(cl, idx, u) {
  const buf = new Array(512).fill(0);
  for (let k = 0; k <= idx && k < cl.cues.length; k++) {
    const d = cl.cues[k].delta && cl.cues[k].delta[u];
    if (d) for (const i in d) buf[+i] = d[i];
  }
  return buf;
}
// ── Fondu par GROUPE d'attribut (timing avancé, style MA) ──
// timing = { fade, delay, intensity:{fade,delay}, position:{...}, color:{...}, beam:{...} }
// Chaque groupe peut avoir son propre temps de fondu et son propre délai de départ.
let cueFadeTimers = {}; // tag -> interval
function clearCueFades() {
  Object.keys(cueFadeTimers).forEach(t => { clearInterval(cueFadeTimers[t]); delete cueFadeTimers[t]; });
}
function resolveGroupTiming(timing, grp) {
  const g = (timing && timing[grp]) || {};
  const fade  = g.fade  != null ? +g.fade  : (timing && timing.fade  != null ? +timing.fade  : 0);
  const delay = g.delay != null ? +g.delay : (timing && timing.delay != null ? +timing.delay : 0);
  return { fade: Math.max(0, fade), delay: Math.max(0, delay) };
}
function fadeUniversePerGroup(u, target, timing, tag) {
  const uData = liveState.universes[u-1]; if (!uData) return;
  if (cueFadeTimers[tag]) { clearInterval(cueFadeTimers[tag]); delete cueFadeTimers[tag]; }
  const groupMap = channelGroupByU[u] || {};
  const groups = {
    intensity: resolveGroupTiming(timing, 'intensity'),
    position:  resolveGroupTiming(timing, 'position'),
    color:     resolveGroupTiming(timing, 'color'),
    beam:      resolveGroupTiming(timing, 'beam')
  };
  const start = uData.slice();
  const chDur = new Array(512), chDelay = new Array(512);
  for (let i = 0; i < 512; i++) {
    const gg = groups[groupMap[i] || 'beam'] || groups.beam;
    chDur[i] = gg.fade; chDelay[i] = gg.delay;
  }
  const maxEnd = Math.max(groups.intensity.fade+groups.intensity.delay, groups.position.fade+groups.position.delay,
                          groups.color.fade+groups.color.delay, groups.beam.fade+groups.beam.delay);
  if (maxEnd <= 0) { // snap
    for (let i = 0; i < 512; i++) uData[i] = target[i];
    pushUniverseToOLA(u);
    return;
  }
  const t0 = nowSec();
  cueFadeTimers[tag] = setInterval(() => {
    const el = nowSec() - t0;
    for (let i = 0; i < 512; i++) {
      const d = chDur[i], dl = chDelay[i];
      const r = d <= 0 ? (el >= dl ? 1 : 0) : Math.max(0, Math.min(1, (el - dl) / d));
      uData[i] = Math.round(start[i] + (target[i] - start[i]) * r);
    }
    pushUniverseToOLA(u);
    if (el >= maxEnd) { clearInterval(cueFadeTimers[tag]); delete cueFadeTimers[tag]; }
  }, 1000/30);
}
// Applique un cue trackant avec timing par groupe (multi-univers)
function applyTrackedCueServer(cl, idx, cue) {
  const timing = (cue && cue.timing) || { fade: cue ? (cue.fade||0) : 0 };
  cuelistUniversesServer(cl).forEach(u => {
    const target = computeTrackedUniverseServer(cl, idx, u);
    fadeUniversePerGroup(u, target, timing, 'cuelist_u'+u);
  });
}
// « Block » un cue : y stocker l'état tracké complet (rend le cue autonome)
function blockCueServer(cl, idx) {
  const cue = cl.cues[idx]; if (!cue) return;
  cue.delta = {};
  cuelistUniversesServer(cl).forEach(u => {
    const state = computeTrackedUniverseServer(cl, idx, u);
    const d = {}; state.forEach((v,i) => { if (v !== 0) d[i] = v; });
    cue.delta[u] = d;
  });
  cue.block = true;
}

// ═══════════════════════════════════════════════════════════════════════════
//  EXECUTORS — banques de restitution (faders + boutons) fusionnées HTP
//  Chaque executor est assigné à une cuelist ou une scène. Son fader règle
//  l'intensité (canaux dimmer) ; les autres canaux passent quand il est actif.
//  Fusion HTP (max par canal) au-dessus de la base, sous le programmer.
//  Tourne côté serveur : les faders tiennent même sans navigateur.
// ═══════════════════════════════════════════════════════════════════════════
let executorRuntime = {}; // id -> { level:0-255, cueIdx:-1, flash:bool }
function getExecRt(id) {
  if (!executorRuntime[id]) executorRuntime[id] = { level:0, cueIdx:-1, flash:false };
  return executorRuntime[id];
}
function execEffLevel(rt) { return rt ? (rt.flash ? 255 : (rt.level||0)) : 0; }
function anyExecutorActive() {
  for (const e of consoleData.executors) { if (execEffLevel(executorRuntime[e.id]) > 0) return true; }
  return false;
}
// Buffer source (512) d'un executor pour un univers donné (ou null)
function executorSourceBuffer(exec, universeNum) {
  if (exec.type === 'scene') {
    const sc = scByIdServer(exec.targetId);
    return (sc && (sc.universe||1) === universeNum) ? sc.channels : null;
  }
  if (exec.type === 'cuelist') {
    const cl = consoleData.cuelists.find(c => c.id === exec.targetId);
    if (!cl || !cl.cues.length) return null;
    const rt = getExecRt(exec.id);
    let idx = rt.cueIdx >= 0 ? rt.cueIdx : 0;
    if (idx >= cl.cues.length) idx = cl.cues.length - 1;
    if (cl.tracking) return computeTrackedUniverseServer(cl, idx, universeNum);
    const sc = scByIdServer(cl.cues[idx].sceneId);
    return (sc && (sc.universe||1) === universeNum) ? sc.channels : null;
  }
  return null;
}
// Fusionne (HTP) tous les executors actifs dans buf
function compositeExecutorsToBuffer(universeNum, buf) {
  const protectedSet = masterProtectedChannels[universeNum] || EMPTY_SET;
  for (const exec of consoleData.executors) {
    const eff = execEffLevel(executorRuntime[exec.id]);
    if (eff <= 0) continue;
    const src = executorSourceBuffer(exec, universeNum);
    if (!src) continue;
    for (let i = 0; i < 512; i++) {
      const sv = src[i] || 0;
      // Canaux dimmer scalés par le fader ; autres (pan/tilt/couleur) à pleine valeur.
      const v = protectedSet.has(i) ? sv : Math.round(sv * eff / 255);
      if (v > buf[i]) buf[i] = v; // HTP : le plus fort gagne
    }
  }
}
function pushExecutorUniverses() {
  allFixtureUniverses().forEach(u => {
    pushUniverseToOLA(u);
  });
}
function persistExecLevels() {
  const m = {};
  consoleData.executors.forEach(e => { const rt = executorRuntime[e.id]; if (rt && rt.level > 0) m[e.id] = rt.level; });
  liveState.activeEffects.executors = m;
  saveActiveEffects();
}
function broadcastExecutors(exceptSocket) {
  const st = {};
  consoleData.executors.forEach(e => { const rt = executorRuntime[e.id]; if (rt) st[e.id] = { level:rt.level, cueIdx:rt.cueIdx, flash:rt.flash }; });
  broadcastWs({ type:'executors', state: st }, exceptSocket);
}

// ── CUELIST ──
let cuelistState = { playing:false, cuelistId:null, idx:-1, timer:null };
function goCueServer(cuelistId, targetIdx) {
  const cl = consoleData.cuelists.find(c => c.id === cuelistId);
  if (!cl || !cl.cues.length) return;
  if (cuelistState.timer) { clearTimeout(cuelistState.timer); cuelistState.timer = null; }
  let idx = (targetIdx != null) ? targetIdx
          : (cuelistState.cuelistId === cuelistId ? cuelistState.idx + 1 : 0);
  if (idx >= cl.cues.length) idx = 0;
  const cue = cl.cues[idx];
  cuelistState = { playing:true, cuelistId, idx, timer:null };
  // Nettoie tout fondu cuelist en cours (tags 'cuelist' ou 'cuelist_uX') pour
  // éviter qu'un fondu résiduel continue lors d'un changement de mode.
  Object.keys(fadeTimers).forEach(t => { if (t.indexOf('cuelist') === 0) { clearInterval(fadeTimers[t]); delete fadeTimers[t]; } });
  clearCueFades();
  if (cl.tracking) {
    // Mode tracking : applique l'état accumulé (deltas 0..idx) avec timing par groupe
    applyTrackedCueServer(cl, idx, cue);
  } else {
    const sc = scByIdServer(cue.sceneId);
    if (sc) {
      if (cue.fade > 0) fadeToSceneServer(sc, cue.fade, 'cuelist');
      else applySceneServer(sc);
    }
  }
  liveState.activeEffects.cuelistId = cuelistId;
  liveState.activeEffects.cueIdx = idx;
  saveActiveEffects();
  broadcastWs({ type:'cueGo', cuelistId, idx });
  // Auto-follow
  if (cue.delay > 0 && idx < cl.cues.length-1) {
    cuelistState.timer = setTimeout(() => goCueServer(cuelistId, idx+1), cue.delay*1000);
  }
}
function stopCuelistServer() {
  if (cuelistState.timer) clearTimeout(cuelistState.timer);
  clearCueFades();
  cuelistState = { playing:false, cuelistId:null, idx:-1, timer:null };
  liveState.activeEffects.cuelistId = null;
  liveState.activeEffects.cueIdx = -1;
  saveActiveEffects();
  broadcastWs({ type:'cueStop' });
}

// Reprise au démarrage du serveur
setTimeout(() => {
  const ae = liveState.activeEffects;
  if (ae.chaseId) startChaseServer(ae.chaseId);
  if (ae.cuelistId != null && ae.cueIdx >= 0) goCueServer(ae.cuelistId, ae.cueIdx);
  // Réapplique le programmer s'il était actif avant le reboot
  const prog = getProgrammer();
  if (prog.active && Object.keys(prog.values).length) {
    programmerUniverses().forEach(u => pushUniverseToOLA(u));
    console.log('[Programmer] Restauré au démarrage — valeurs réappliquées à la sortie');
  }
  // Restaure les niveaux d'executors sauvegardés
  const execLevels = liveState.activeEffects.executors || {};
  let anyExec = false;
  Object.keys(execLevels).forEach(id => {
    const rt = getExecRt(Number(id)); rt.level = execLevels[id]; rt.cueIdx = 0; anyExec = true;
  });
  if (anyExec) { pushExecutorUniverses(); console.log('[Executors] Niveaux restaurés au démarrage'); }
}, 1500);



// ── Poignée de main WebSocket (RFC 6455), sans dépendance externe ──
function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }

  // Le WebSocket accepte des commandes qui pilotent le DMX : il doit passer
  // les mêmes contrôles que l'API, sans quoi il en serait la porte dérobée.
  // Note : les navigateurs n'appliquent pas la politique d'origine aux
  // WebSockets — cette vérification doit donc être faite ici, côté serveur.
  if (!originAllowed(req)) {
    console.warn('[Sécurité] WebSocket refusé, origine:', req.headers.origin);
    try { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch(e){}
    socket.destroy(); return;
  }
  if (!isAuthenticated(req)) {
    console.warn('[Sécurité] WebSocket refusé, non authentifié');
    try { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); } catch(e){}
    socket.destroy(); return;
  }
  const acceptKey = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '\r\n'
  ].join('\r\n'));

  // Node peut avoir déjà bufferisé des octets reçus avant l'écoute de 'data' — on les récupère.
  socket.wsBuffer = (head && head.length) ? Buffer.from(head) : Buffer.alloc(0);
  socket.wsFragments = null;     // réassemblage des messages fragmentés
  socket.wsFragLen = 0;
  socket.wsFragOpcode = 0;
  socket.wsAwaitingPong = false; // keepalive
  socket.wsDropped = 0;          // frames sautées pour cause de contre-pression
  // Désactive l'algorithme de Nagle : le DMX est fait de petits paquets
  // fréquents, les regrouper ajoute de la latence sur les mouvements.
  try { socket.setNoDelay(true); } catch(e) {}
  wsClients.add(socket);
  const clientAddr = socket.remoteAddress || '?';
  console.log(`[WS] Client connecté depuis ${clientAddr} (total: ${wsClients.size})`);

  socket.on('data', chunk => handleWsData(socket, chunk));
  socket.on('close', () => { wsClients.delete(socket); console.log(`[WS] Client déconnecté (${clientAddr}) — total: ${wsClients.size}`); });
  socket.on('error', () => wsClients.delete(socket));

  // Traite immédiatement tout ce qui était déjà dans le buffer head
  if (socket.wsBuffer.length) handleWsData(socket, Buffer.alloc(0));

  // État initial pour ce nouveau client
  sendWsMessage(socket, { type:'init', universes: liveState.universes, master: liveState.master, blackout: liveState.blackout, activeEffects: liveState.activeEffects, programmer: getProgrammer(), editState: { highlight: editOverlay.highlight, solo: editOverlay.solo }, executors: (() => { const st={}; consoleData.executors.forEach(e=>{ const rt=executorRuntime[e.id]; if(rt) st[e.id]={level:rt.level,cueIdx:rt.cueIdx,flash:rt.flash}; }); return st; })(), matrixFx: liveState.activeEffects.matrixFx || {}, chaseState: { chaseId: chaseState.chaseId, step: chaseState.step, playing: chaseState.playing }, cuelistState: { cuelistId: cuelistState.cuelistId, idx: cuelistState.idx, playing: cuelistState.playing } });
}

// Plafonds. Les messages légitimes de la console (un univers = 512 valeurs)
// pèsent quelques kilo-octets ; 1 Mo laisse une marge confortable tout en
// empêchant un client hostile de faire gonfler la mémoire du Pi sans limite.
const WS_MAX_MESSAGE = 1024 * 1024;
const WS_MAX_BUFFER  = 2 * 1024 * 1024;

function closeWs(socket, code, raison) {
  if (raison) console.warn('[WS] Fermeture:', raison, '—', socket.remoteAddress || '?');
  try {
    const p = Buffer.alloc(2); p.writeUInt16BE(code || 1000, 0);
    socket.write(encodeWsFrame(p, 0x8));
  } catch(e) {}
  try { socket.end(); } catch(e) {}
  try { socket.destroy(); } catch(e) {}
  wsClients.delete(socket);
}

function handleWsData(socket, chunk) {
  socket.wsBuffer = Buffer.concat([socket.wsBuffer, chunk]);

  // Un tampon qui enfle sans jamais former de trame complète = client
  // défectueux ou hostile. On coupe plutôt que de laisser filer la mémoire.
  if (socket.wsBuffer.length > WS_MAX_BUFFER) {
    return closeWs(socket, 1009, 'tampon de réception saturé');
  }

  while (true) {
    let frame;
    try {
      frame = tryParseWsFrame(socket.wsBuffer);
    } catch (e) {
      return closeWs(socket, 1002, 'trame invalide (' + e.message + ')');
    }
    if (!frame) break;
    socket.wsBuffer = socket.wsBuffer.slice(frame.totalLength);

    // ── Trames de contrôle : jamais fragmentées, traitées immédiatement ──
    if (frame.opcode === 0x8) return closeWs(socket, 1000, null);
    if (frame.opcode === 0x9) { sendWsRaw(socket, frame.payload, 0xA); continue; }
    if (frame.opcode === 0xA) { socket.wsAwaitingPong = false; continue; }  // pong reçu

    // ── Trames de données, éventuellement fragmentées ──
    // opcode 0x1/0x2 = première trame, 0x0 = continuation, fin signalée par FIN.
    // Sans ce réassemblage, un navigateur qui fragmente un message long voyait
    // sa commande silencieusement ignorée.
    if (frame.opcode === 0x1 || frame.opcode === 0x2) {
      socket.wsFragOpcode = frame.opcode;
      socket.wsFragments = [frame.payload];
      socket.wsFragLen = frame.payload.length;
    } else if (frame.opcode === 0x0) {
      if (!socket.wsFragments) return closeWs(socket, 1002, 'continuation sans trame initiale');
      socket.wsFragments.push(frame.payload);
      socket.wsFragLen += frame.payload.length;
    } else {
      return closeWs(socket, 1002, 'opcode inconnu 0x' + frame.opcode.toString(16));
    }

    if (socket.wsFragLen > WS_MAX_MESSAGE) {
      return closeWs(socket, 1009, 'message trop volumineux');
    }
    if (!frame.fin) continue;   // message incomplet, on attend la suite

    const complet = socket.wsFragments.length === 1
      ? socket.wsFragments[0]
      : Buffer.concat(socket.wsFragments, socket.wsFragLen);
    const opcode = socket.wsFragOpcode;
    socket.wsFragments = null; socket.wsFragLen = 0; socket.wsFragOpcode = 0;

    if (opcode === 0x1) {
      try { handleWsMessage(socket, JSON.parse(complet.toString('utf8'))); } catch(e) {}
    }
  }
}

function tryParseWsFrame(buf) {
  if (buf.length < 2) return null;
  const firstByte = buf[0], secondByte = buf[1];
  const fin = !!(firstByte & 0x80);
  const opcode = firstByte & 0x0f;
  const masked = !!(secondByte & 0x80);
  let payloadLen = secondByte & 0x7f;
  let offset = 2;

  // Les trames de contrôle (0x8 close, 0x9 ping, 0xA pong) doivent être
  // courtes et non fragmentées — RFC 6455 §5.5.
  if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
    throw new Error('trame de contrôle malformée');
  }

  if (payloadLen === 126) {
    if (buf.length < offset+2) return null;
    payloadLen = buf.readUInt16BE(offset); offset += 2;
  } else if (payloadLen === 127) {
    if (buf.length < offset+8) return null;
    // Longueur sur 64 bits. L'ancien code ne lisait que les 32 bits de poids
    // faible : une trame annonçant 2^32+10 octets était comprise comme 10.
    const hi = buf.readUInt32BE(offset);
    const lo = buf.readUInt32BE(offset+4);
    if (hi !== 0 || lo > WS_MAX_MESSAGE) throw new Error('longueur annoncée hors limites');
    payloadLen = lo; offset += 8;
  }
  if (payloadLen > WS_MAX_MESSAGE) throw new Error('longueur annoncée hors limites');

  let maskKey;
  if (masked) {
    if (buf.length < offset+4) return null;
    maskKey = buf.slice(offset, offset+4); offset += 4;
  }
  if (buf.length < offset + payloadLen) return null;
  let payload = buf.slice(offset, offset+payloadLen);
  if (masked) {
    const unmasked = Buffer.alloc(payload.length);
    for (let i=0;i<payload.length;i++) unmasked[i] = payload[i] ^ maskKey[i%4];
    payload = unmasked;
  }
  return { opcode, payload, fin, totalLength: offset+payloadLen };
}

function encodeWsFrame(payloadBuf, opcode) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80|opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80|opcode; header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80|opcode; header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendWsRaw(socket, payload, opcode) {
  try { socket.write(encodeWsFrame(payload, opcode)); } catch(e) {}
}
function sendWsMessage(socket, obj) {
  try { socket.write(encodeWsFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x1)); } catch(e) {}
}

// Seuil de contre-pression : au-delà, le client n'absorbe plus ce qu'on lui
// envoie. Une frame DMX pèse ~2 Ko et il en part 15 par seconde ; 256 Ko en
// attente signifient déjà plusieurs secondes de retard.
// 256 Ko laissaient un client mort accumuler plusieurs secondes d'images avant
// qu'on cesse de lui écrire. 48 Ko, c'est environ vingt images de retard : bien
// au-delà de ce qu'un client sain accumule, bien en deçà de ce qui coûte cher.
const WS_BACKPRESSURE = 48 * 1024;
// Plafond dur : au-delà, le client n'est plus lent, il est parti. On coupe.
const WS_HARD_CEILING = 512 * 1024;

// Types de messages que l'on peut sauter sans conséquence sur un client lent :
// ce sont des instantanés, la frame suivante remplace la précédente. Tout le
// reste (refresh, progRecorded, init…) est un événement ponctuel et doit passer.
const WS_SKIPPABLE = new Set(['dmx', 'programmer', 'executors']);

function broadcastWs(obj, exceptSocket) {
  if (!wsClients.size) return; // personne de connecté → pas de sérialisation inutile
  const frame = encodeWsFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x1);
  const skippable = WS_SKIPPABLE.has(obj && obj.type);
  wsClients.forEach(s => {
    if (s === exceptSocket) return;
    // socket.write() renvoie false quand le tampon noyau est plein. L'ignorer
    // faisait grossir la mémoire du serveur indéfiniment sur un client lent
    // (tablette en limite de portée Wi-Fi). Pour du monitoring DMX, perdre une
    // image est sans conséquence ; saturer la RAM du Pi en a une.
    // Tampon au plafond : le client n'absorbe plus rien depuis un moment. Même
    // les messages ponctuels n'ont plus de sens pour lui — on ferme au lieu de
    // continuer à écrire dans le vide.
    if (s.writableLength > WS_HARD_CEILING) {
      console.log('[WS] Client muet (tampon saturé) — fermeture');
      try { s.destroy(); } catch(e) {}
      wsClients.delete(s);
      return;
    }
    if (skippable && s.writableLength > WS_BACKPRESSURE) {
      s.wsDropped = (s.wsDropped || 0) + 1;
      return;
    }
    try { s.write(frame); } catch(e) {}
  });
}

// ── Boucle de diffusion vers les navigateurs ─────────────────────────────
// Strictement séparée du rendu. C'est le cœur du correctif : auparavant la
// boucle d'effets sérialisait un tableau de 512 entrées par univers puis
// écrivait dans chaque socket, en ligne. Un onglet fermé brutalement laisse un
// socket fantôme — ni 'close' ni 'error' — dont le tampon noyau se remplit ;
// chaque write() s'allongeait et retardait l'image suivante. Fermer une fenêtre
// faisait donc saccader la sortie DMX. Ici, plus rien de tout cela ne peut
// atteindre le rendu : au pire l'affichage du moniteur perd une image.
const UI_HZ = Math.max(2, Math.min(30, parseInt(process.env.UI_HZ, 10) || 12));
setInterval(() => {
  if (!uiDirtyUniverses.size) return;
  if (!wsClients.size) { uiDirtyUniverses.clear(); return; }
  uiDirtyUniverses.forEach(u => {
    broadcastWs({ type:'dmx', universe: u, data: liveState.universes[u-1] });
  });
  uiDirtyUniverses.clear();
}, 1000 / UI_HZ).unref();

// ── Keepalive ────────────────────────────────────────────────────────────
// Un client parti brutalement (Wi-Fi coupé, tablette en veille, navigateur
// tué) ne provoque ni 'close' ni 'error' : le socket reste ouvert côté serveur
// et broadcastWs continue de lui écrire. Sur une soirée, ces fantômes
// s'accumulent. Un ping sans réponse tranche la question.
// Un client est déclaré mort après deux cycles sans pong (40 s par défaut).
// Abaissable par WS_PING_MS pour les tests.
// 20 s laissaient un fantôme vivre jusqu'à 40 s après la fermeture d'un onglet.
// C'est exactement la fenêtre pendant laquelle la sortie saccadait. À 5 s, un
// client mort disparaît en 10 s au pire ; le coût d'un ping est négligeable.
const WS_PING_INTERVAL_MS = Math.max(500, parseInt(process.env.WS_PING_MS, 10) || 5000);

setInterval(() => {
  wsClients.forEach(s => {
    if (s.wsAwaitingPong) {
      // Aucun pong depuis le ping précédent : le client ne répond plus.
      closeWs(s, 1001, 'aucune réponse au ping');
      return;
    }
    if (s.wsDropped) {
      console.warn(`[WS] ${s.wsDropped} frame(s) sautée(s) sur client lent ${s.remoteAddress || '?'}`);
      s.wsDropped = 0;
    }
    s.wsAwaitingPong = true;
    sendWsRaw(s, Buffer.alloc(0), 0x9);
  });
}, WS_PING_INTERVAL_MS).unref();
// Diffuse à TOUS les clients (y compris l'émetteur d'origine, pour rester simple) qu'une
// liste (scènes/chases/cuelists/fixtures/fx/groupes) a changé, pour qu'ils se resynchronisent.
function broadcastRefresh(what) {
  broadcastWs({ type:'refresh', what });
}

function handleWsMessage(socket, msg) {
  if (!msg || !msg.type) return;
  if (msg.type === 'ping') {
    sendWsMessage(socket, { type:'pong' });
  } else if (msg.type === 'dmx' && msg.universe>=1 && msg.universe<=4 && Array.isArray(msg.data)) {
    const u = msg.universe;
    liveState.universes[u-1] = msg.data.slice(0, 512);
    pushUniverseToOLA(u);
  } else if (msg.type === 'master') {
    liveState.master = Math.max(0, Math.min(255, +msg.value || 0));
    for (let u=1; u<=4; u++) pushUniverseToOLA(u);
    broadcastWs({ type:'master', value: liveState.master }, socket);
  } else if (msg.type === 'blackout') {
    liveState.blackout = !!msg.value;
    for (let u=1; u<=4; u++) pushUniverseToOLA(u);
    broadcastWs({ type:'blackout', value: liveState.blackout }, socket);
  } else if (msg.type === 'activeEffects') {
    // Un appareil a démarré/arrêté un effet → on met à jour l'état partagé
    if (msg.fxIds !== undefined)   liveState.activeEffects.fxIds = Array.isArray(msg.fxIds) ? msg.fxIds : [];
    if (msg.chaseId !== undefined) liveState.activeEffects.chaseId = msg.chaseId || null;
    saveActiveEffects();
    ensureEngineRunning(); // (re)démarre ou arrête le moteur serveur
    broadcastWs({ type:'activeEffects', fxIds: liveState.activeEffects.fxIds, chaseId: liveState.activeEffects.chaseId }, socket);
  } else if (msg.type === 'liveEffects') {
    // Effets intégrés (couleur/intensité) lancés depuis le Playback
    liveState.activeEffects.live = msg.effects || {};
    saveActiveEffects();
    ensureEngineRunning();
    broadcastWs({ type:'liveEffects', effects: liveState.activeEffects.live }, socket);
  } else if (msg.type === 'chaseTempo') {
    // Tap tempo en direct sur le chase en cours (vue Chase ou Playback).
    setChaseTempoLive(msg.bpm);
  } else if (msg.type === 'chaseStart') {
    startChaseServer(msg.chaseId);
  } else if (msg.type === 'chaseStop') {
    stopChaseServer();
  } else if (msg.type === 'cueGo') {
    goCueServer(msg.cuelistId, msg.idx);
  } else if (msg.type === 'cueStop') {
    stopCuelistServer();
  } else if (msg.type === 'progMerge') {
    // Saisie dans le programmer : { values: { fixtureId: { role: val } } }
    const prev = new Set(programmerUniverses());
    mergeProgrammer(msg.values);
    const us = [...programmerUniverses()];
    console.log('[Programmer] progMerge reçu — fixtures:', Object.keys(getProgrammer().values).length, '· univers poussés:', us.join(',')||'aucun');
    pushProgrammerUniverses(prev);
    broadcastProgrammer();
  } else if (msg.type === 'progClear') {
    // Clear total ou ciblé : { fixtureIds?:[...], roles?:[...] }
    const prev = new Set(programmerUniverses());
    clearProgrammer(msg.fixtureIds, msg.roles);
    pushProgrammerUniverses(prev);
    broadcastProgrammer();
  } else if (msg.type === 'progRecord') {
    // Enregistre la sortie composité (base + programmer) en scène
    const universe = msg.universe || 1;
    const snapshot = compositeUniverseSnapshot(universe);
    const scene = {
      id: Date.now(),
      name: msg.name || `Scène ${consoleData.scenes.length + 1}`,
      universe,
      channels: snapshot
    };
    consoleData.scenes.push(scene);
    saveData(consoleData);
    if (msg.clear !== false) {
      const prev = new Set(programmerUniverses());
      clearProgrammer();
      pushProgrammerUniverses(prev);
      broadcastProgrammer();
    }
    sendWsMessage(socket, { type:'progRecorded', sceneId: scene.id, name: scene.name });
    broadcastRefresh('scenes');
  } else if (msg.type === 'progHighlight') {
    editOverlay.highlight = { active: !!msg.active, ids: Array.isArray(msg.fixtureIds) ? msg.fixtureIds : [] };
    if (!editOverlay.highlight.ids.length) editOverlay.highlight.active = false;
    console.log('[Programmer] Highlight', editOverlay.highlight.active?'ON':'OFF', '— fixtures:', editOverlay.highlight.ids.join(',')||'aucune');
    pushEditUniverses();
    broadcastEditState();
  } else if (msg.type === 'progSolo') {
    editOverlay.solo = { active: !!msg.active, ids: Array.isArray(msg.fixtureIds) ? msg.fixtureIds : [] };
    if (!editOverlay.solo.ids.length) editOverlay.solo.active = false;
    console.log('[Programmer] Solo', editOverlay.solo.active?'ON':'OFF', '— fixtures:', editOverlay.solo.ids.join(',')||'aucune');
    pushEditUniverses();
    broadcastEditState();
  } else if (msg.type === 'progRecordCue') {
    // Cuelist cible : existante (par id) ou nouvelle (avec option tracking)
    let cl = (msg.cuelistId != null) ? consoleData.cuelists.find(c => c.id === msg.cuelistId) : null;
    if (!cl) {
      cl = { id: Date.now()+1, name: msg.cuelistName || `Cuelist ${consoleData.cuelists.length+1}`, cues: [], tracking: !!msg.tracking, createdAt: new Date().toISOString() };
      consoleData.cuelists.push(cl);
    }
    if (cl.tracking) {
      // TRACKING : n'enregistre que le delta du programmer (les changements)
      const delta = programmerDeltaByUniverse();
      cl.cues.push({ name: msg.name || `Cue ${cl.cues.length+1}`, delta, fade: msg.fade!=null?msg.fade:1, delay: msg.delay!=null?msg.delay:0 });
    } else {
      // SNAPSHOT : enregistre le composite complet en scène
      const universe = msg.universe || 1;
      const scene = { id: Date.now(), name: msg.name || `Cue ${Date.now()}`, universe, channels: compositeUniverseSnapshot(universe), createdAt: new Date().toISOString() };
      consoleData.scenes.push(scene);
      cl.cues.push({ name: msg.name || `Cue ${cl.cues.length+1}`, sceneId: scene.id, fade: msg.fade!=null?msg.fade:1, delay: msg.delay!=null?msg.delay:0 });
      broadcastRefresh('scenes');
    }
    saveData(consoleData);
    if (msg.clear !== false) {
      const prev = new Set(programmerUniverses());
      clearProgrammer();
      pushProgrammerUniverses(prev);
      broadcastProgrammer();
    }
    sendWsMessage(socket, { type:'progRecordedCue', cuelistId: cl.id, cuelistName: cl.name, cueIndex: cl.cues.length-1, tracking: !!cl.tracking });
    broadcastRefresh('cuelists');
  } else if (msg.type === 'cueBlock') {
    // Rendre un cue autonome (block) : y figer l'état tracké complet
    const cl = consoleData.cuelists.find(c => c.id === msg.cuelistId);
    if (cl && cl.tracking && cl.cues[msg.idx]) {
      blockCueServer(cl, msg.idx);
      saveData(consoleData);
      broadcastRefresh('cuelists');
    }
  } else if (msg.type === 'execFader') {
    const rt = getExecRt(msg.execId);
    rt.level = Math.max(0, Math.min(255, +msg.level || 0));
    if (rt.cueIdx < 0 && rt.level > 0) rt.cueIdx = 0; // premier cue en montant le fader
    persistExecLevels();
    pushExecutorUniverses();
    broadcastExecutors(socket);
  } else if (msg.type === 'execFlash') {
    const rt = getExecRt(msg.execId);
    rt.flash = !!msg.on;
    if (rt.flash && rt.cueIdx < 0) rt.cueIdx = 0;
    pushExecutorUniverses();
    broadcastExecutors();
  } else if (msg.type === 'execGo') {
    const rt = getExecRt(msg.execId);
    const exec = consoleData.executors.find(e => e.id === msg.execId);
    if (exec && exec.type === 'cuelist') {
      const cl = consoleData.cuelists.find(c => c.id === exec.targetId);
      if (cl && cl.cues.length) rt.cueIdx = (rt.cueIdx + 1) % cl.cues.length;
    } else { rt.cueIdx = 0; }
    if (rt.level <= 0) rt.level = 255; // Go monte l'executor s'il était à 0
    persistExecLevels();
    pushExecutorUniverses();
    broadcastExecutors();
  } else if (msg.type === 'execOff') {
    const rt = getExecRt(msg.execId);
    rt.level = 0; rt.flash = false; rt.cueIdx = -1;
    persistExecLevels();
    pushExecutorUniverses();
    broadcastExecutors();
  } else if (msg.type === 'matrixStart') {
    if (msg.matrixId != null && msg.cfg) {
      liveState.activeEffects.matrixFx[msg.matrixId] = msg.cfg;
      saveActiveEffects();
      ensureEngineRunning();
      broadcastWs({ type:'matrixFx', state: liveState.activeEffects.matrixFx }, socket);
    }
  } else if (msg.type === 'matrixStop') {
    if (msg.matrixId != null) {
      delete liveState.activeEffects.matrixFx[msg.matrixId];
      saveActiveEffects();
      // Éteint la matrice (sinon elle resterait figée sur la dernière frame)
      const matrix = matrixByIdServer(Number(msg.matrixId));
      if (matrix && matrix.outMode === 'artnet') {
        sendArtnet(matrix.artnetIp, matrix.artnetUniverse || 0, new Array(512).fill(0), 'mx'+matrix.id);
      } else if (matrix && matrix.cells) {
        const us = new Set();
        matrix.cells.forEach(c => { if (c && c.fixtureId!=null) { const f=fxtByIdServer(c.fixtureId); if(f){ ['red','green','blue','dimmer'].forEach(r=>writeFixtureChannelServer(f,r,0)); us.add(f.universe); } } });
        us.forEach(pushUniverseToOLA);
      }
      ensureEngineRunning();
      broadcastWs({ type:'matrixFx', state: liveState.activeEffects.matrixFx }, socket);
    }
  }
}

// ─── Persistance des données (scènes, chases, cuelists, fixtures, fx) ────────
const SHOW_VIDE = () => ({ scenes: [], chases: [], cuelists: [], fixtures: [], fx: [], groups: [], universes: [1] });

// Le contenu de console_data.json est-il fiable ?
// Passe à false quand le show a dû être récupéré depuis une sauvegarde : dans
// ce cas le fichier principal contient encore des données corrompues, et il ne
// faut surtout pas le promouvoir en .bak — cela détruirait la copie saine.
let dataFileTrusted = true;

// Charge le show en essayant, dans l'ordre : le fichier principal, puis la
// sauvegarde .bak, puis la plus récente sauvegarde horodatée. Ne renvoie un
// show vide qu'en tout dernier recours — un show vide silencieux, c'est le
// patch et toutes les cuelists perdus sans que l'opérateur soit prévenu.
function loadData() {
  const candidats = [
    { f: DATA_FILE,   label: 'fichier principal' },
    { f: BACKUP_FILE, label: 'sauvegarde .bak' }
  ];
  try {
    if (fs.existsSync(BACKUP_DIR)) {
      fs.readdirSync(BACKUP_DIR)
        .filter(n => n.endsWith('.json'))
        .sort().reverse()
        .slice(0, 5)
        .forEach(n => candidats.push({ f: path.join(BACKUP_DIR, n), label: 'sauvegarde ' + n }));
    }
  } catch (e) {}

  for (const c of candidats) {
    try {
      if (!fs.existsSync(c.f)) continue;
      const brut = fs.readFileSync(c.f, 'utf8');
      if (!brut.trim()) continue;
      const data = JSON.parse(brut);
      if (c.f !== DATA_FILE) {
        console.warn(`⚠ ${path.basename(DATA_FILE)} illisible — show restauré depuis la ${c.label}.`);
        dataFileTrusted = false;
      }
      return data;
    } catch (e) {
      console.error(`Lecture impossible (${c.label}) :`, e.message);
    }
  }
  console.warn('⚠ Aucun show récupérable — démarrage sur un show vide.');
  dataFileTrusted = false;
  return SHOW_VIDE();
}

// Écriture atomique.
// fs.writeFileSync tronque le fichier avant d'écrire : une coupure de courant
// à cet instant — banal sur un Pi en tournée — laissait un JSON incomplet et
// le show entier était perdu. On écrit dans un fichier temporaire, puis on
// renomme : rename() est atomique sur un même volume, le fichier final est
// donc toujours soit l'ancien complet, soit le nouveau complet.
function saveDataNow(data) {
  const tmp = DATA_FILE + '.tmp';
  try {
    const json = JSON.stringify(data, null, 2);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, json);
      fs.fsyncSync(fd);        // force l'écriture physique sur la carte SD
    } finally {
      fs.closeSync(fd);
    }
    // Génération précédente conservée avant d'être remplacée — mais seulement
    // si on la sait saine (cf. dataFileTrusted).
    if (dataFileTrusted) {
      try { if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, BACKUP_FILE); } catch(e) {}
    }
    fs.renameSync(tmp, DATA_FILE);
    dataFileTrusted = true;   // ce qui est sur le disque vient d'être écrit par nous
    return true;
  } catch (e) {
    console.error('Erreur sauvegarde données:', e.message);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch(e2) {}
    return false;
  }
}

// Sauvegarde différée.
// saveData() est appelé depuis ~40 endroits, parfois à chaque mouvement de
// fader : réécrire 40 Ko de JSON à chaque fois use prématurément la carte SD,
// première cause de panne sur Raspberry Pi. On regroupe les appels rapprochés.
let saveTimer = null;
let savePending = null;
const SAVE_DEBOUNCE_MS = 500;

function saveData(data) {
  savePending = data;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const d = savePending; savePending = null;
    if (d) saveDataNow(d);
  }, SAVE_DEBOUNCE_MS);
}

// Vide la file d'attente immédiatement (avant un arrêt ou un export)
function flushSave() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (savePending) { const d = savePending; savePending = null; saveDataNow(d); }
}

// Sauvegarde horodatée : une par démarrage, plus une par heure d'utilisation.
// Permet de revenir en arrière après une fausse manœuvre, pas seulement après
// une corruption de fichier.
function snapshotShow() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const nom = `show_${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.json`;
    fs.copyFileSync(DATA_FILE, path.join(BACKUP_DIR, nom));
    // Ne conserve que les 20 dernières (≈ plusieurs semaines d'exploitation)
    const anciennes = fs.readdirSync(BACKUP_DIR).filter(n => n.endsWith('.json')).sort();
    while (anciennes.length > 20) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, anciennes.shift())); } catch(e) {}
    }
  } catch (e) { console.error('Sauvegarde horodatée impossible:', e.message); }
}

// Arrêt propre : ne jamais perdre une modification en attente de sauvegarde.
['SIGINT','SIGTERM'].forEach(sig => {
  process.on(sig, () => {
    console.log(`\n[Arrêt] Signal ${sig} — sauvegarde du show avant de quitter.`);
    flushSave();
    process.exit(0);
  });
});

let consoleData = loadData();
// Si le show a été récupéré depuis une sauvegarde, on réécrit tout de suite le
// fichier principal : sans cela il resterait corrompu sur le disque jusqu'à la
// prochaine modification, et un nouveau redémarrage repartirait du .bak.
if (!dataFileTrusted) {
  if (saveDataNow(consoleData)) console.log('✓ console_data.json réparé à partir de la sauvegarde.');
}
snapshotShow();                                   // point de retour au démarrage
setInterval(snapshotShow, 60 * 60 * 1000).unref(); // puis une par heure
// Rétrocompatibilité : s'assurer que les nouveaux tableaux existent
if (!consoleData.fixtures) consoleData.fixtures = [];
if (!consoleData.fx) consoleData.fx = [];
if (!consoleData.groups) consoleData.groups = [];
if (!consoleData.palettes) consoleData.palettes = [];
if (!consoleData.settings) consoleData.settings = {};
if (consoleData.settings.highlightShutter == null) consoleData.settings.highlightShutter = 255;
// Dimensions de la salle et de la scène (mètres) — pilotent le visualiseur 3D
// Dimensions TOUJOURS stockées en mètres ; 'unit' ne concerne que l'affichage.
if (!consoleData.settings.venue) consoleData.settings.venue =
  { roomW: 20, roomD: 30, roomH: 8, stageW: 12, stageD: 8, stageH: 1, trussH: 6.5, unit: 'm' };
if (!consoleData.settings.venue.unit) consoleData.settings.venue.unit = 'm';
// Écran d'état ST7735S — désactivé par défaut (aucun impact sans écran branché)
if (!consoleData.settings.display) consoleData.settings.display = { enabled: false };
if (!consoleData.profiles)  consoleData.profiles  = [];   // gabarits de fixtures réutilisables
if (!consoleData.executors) consoleData.executors = [];
if (!consoleData.matrices) consoleData.matrices = [];
if (!consoleData.posCalib) consoleData.posCalib = [];   // jeux de calibration de position
rebuildMasterProtectionCacheServer(); // initialise le cache dès le démarrage

// ═══════════════════════════════════════════════════════════════════════════
//  PROFILS DE FIXTURES — gabarits de canaux réutilisables
//
//  Open Fixture Library ne couvre pas tout. Sans profils, patcher six machines
//  identiques absentes d'OFL imposait de ressaisir tous les canaux six fois.
//  Un profil retient le gabarit (canaux + rôles) ; l'adresse et l'univers
//  restent propres à chaque fixture patchée.
//
//  Les profils marqués builtin sont fournis avec la console : ils sont
//  réinstallés au démarrage s'ils manquent, et ne peuvent pas être supprimés.
// ═══════════════════════════════════════════════════════════════════════════

// Ecriture compacte : [rôle, libellé]. L'offset est la position dans le tableau.
function modeDepuisListe(nom, liste) {
  return {
    name: nom,
    footprint: liste.length,
    channels: liste.map((c, i) => ({ offset: i + 1, role: c[0], name: c[1] }))
  };
}

// Elation DARTZ 360 — d'après la fiche constructeur « DMX Channel Values /
// Functions (25 DMX Channels) », logiciel ≥ 1.1.4. Trois modes.
const DARTZ_COMMUN_FIN = [
  ['gobo',    'Gobos fixes'],
  ['prism',   'Prisme 8 faces'],
  ['other',   'Rot. prisme 8F'],
  ['prism',   'Prisme 6 faces'],
  ['other',   'Rot. prisme 6F'],
  ['shutter', 'Shutter / Strobe']
];
const DARTZ_QUEUE = [
  ['focus',   'Focus'],
  ['frost',   'Frost'],
  ['other',   'Modes dimmer'],
  ['ptspeed', 'Vitesse Pan/Tilt'],
  ['other',   'Fonctions spéciales']
];

// ULTRA WASH ZOOM LCG-MHW730Z — d'apres le manuel constructeur v1.0,
// section « 9. PROTOCOLE DMX ». Trois modes : 16 / 22 / 50 canaux.
// Base commune aux trois modes (canaux 1..15).
const UWZ_BASE_15 = [
  ['pan',       'Pan'],
  ['pan_fine',  'Pan Fine'],
  ['tilt',      'Tilt'],
  ['tilt_fine', 'Tilt Fine'],
  ['ptspeed',   'Vitesse Pan/Tilt'],
  ['dimmer',    'Dimmer'],
  ['shutter',   'Shutter / Strobe'],
  ['red',       'Rouge'],
  ['green',     'Vert'],
  ['blue',      'Bleu'],
  ['white',     'Blanc'],
  ['zoom',      'Zoom'],
  ['colorwheel','Couleur virtuelle'],
  ['cct',       'Temperature couleur'],
  ['other',     'Lampe tungstene virtuelle']
];
// Canaux 16..21 : matrice / patterns (modes 22 et 50 canaux).
const UWZ_PATTERNS = [
  ['colorwheel','Couleur avant-plan'],
  ['dimmer',    'Dimmer avant-plan'],
  ['colorwheel','Couleur arriere-plan'],
  ['dimmer',    'Dimmer arriere-plan'],
  ['gobo',      'Patterns'],
  ['other',     'Pattern statique / vitesse']
];
// Canaux 22..49 du mode 50 : 7 pixels RGBW.
const UWZ_PIXELS = Array.from({ length: 7 }, (_, i) => ([
  ['red',   `Rouge pixel ${i + 1}`],
  ['green', `Vert pixel ${i + 1}`],
  ['blue',  `Bleu pixel ${i + 1}`],
  ['white', `Blanc pixel ${i + 1}`]
])).flat();
const UWZ_SPECIAL = [['other', 'Fonctions speciales / reset']];

const PROFILS_FOURNIS = [
  {
    key: 'lcg/ultra-wash-zoom-mhw730z',
    name: 'ULTRA WASH ZOOM LCG-MHW730Z',
    manufacturer: 'LCG',
    note: "Manuel constructeur v1.0 — section 9 Protocole DMX",
    modes: [
      modeDepuisListe('16 canaux', [...UWZ_BASE_15, ...UWZ_SPECIAL]),
      modeDepuisListe('22 canaux', [...UWZ_BASE_15, ...UWZ_PATTERNS, ...UWZ_SPECIAL]),
      modeDepuisListe('50 canaux', [...UWZ_BASE_15, ...UWZ_PATTERNS, ...UWZ_PIXELS, ...UWZ_SPECIAL])
    ]
  },
  {
    key: 'elation/dartz-360',
    name: 'Elation DARTZ 360',
    manufacturer: 'Elation',
    note: 'Fiche constructeur, logiciel ≥ 1.1.4',
    modes: [
      modeDepuisListe('Basic (19 canaux)', [
        ['pan',   'Pan'],
        ['tilt',  'Tilt'],
        ['other', 'Pan continu'],
        ['other', 'Tilt continu'],
        ['red',   'Rouge'],
        ['green', 'Vert'],
        ['blue',  'Bleu'],
        ...DARTZ_COMMUN_FIN,
        ['dimmer', 'Dimmer'],
        ...DARTZ_QUEUE
      ]),
      modeDepuisListe('Standard (22 canaux)', [
        ['pan',       'Pan'],
        ['pan_fine',  'Pan Fine'],
        ['tilt',      'Tilt'],
        ['tilt_fine', 'Tilt Fine'],
        ['other',     'Pan continu'],
        ['other',     'Tilt continu'],
        ['red',       'Rouge'],
        ['green',     'Vert'],
        ['blue',      'Bleu'],
        ...DARTZ_COMMUN_FIN,
        ['dimmer',      'Dimmer'],
        ['dimmer_fine', 'Dimmer Fine'],
        ...DARTZ_QUEUE
      ]),
      modeDepuisListe('Extended (25 canaux)', [
        ['pan',        'Pan'],
        ['pan_fine',   'Pan Fine'],
        ['tilt',       'Tilt'],
        ['tilt_fine',  'Tilt Fine'],
        ['other',      'Pan continu'],
        ['other',      'Tilt continu'],
        ['red',        'Rouge'],
        ['red_fine',   'Rouge Fine'],
        ['green',      'Vert'],
        ['green_fine', 'Vert Fine'],
        ['blue',       'Bleu'],
        ['blue_fine',  'Bleu Fine'],
        ...DARTZ_COMMUN_FIN,
        ['dimmer',      'Dimmer'],
        ['dimmer_fine', 'Dimmer Fine'],
        ...DARTZ_QUEUE
      ])
    ]
  }
];

function installerProfilsFournis() {
  let ajoutes = 0;
  PROFILS_FOURNIS.forEach(p => {
    const existant = consoleData.profiles.find(x => x.key === p.key);
    if (existant) {
      // Mise à jour du gabarit si la définition fournie a évolué, sans toucher
      // aux profils que l'utilisateur a créés lui-même.
      if (existant.builtin) Object.assign(existant, p, { builtin: true, id: existant.id });
      return;
    }
    consoleData.profiles.push({
      id: Date.now() + ajoutes,
      builtin: true,
      createdAt: new Date().toISOString(),
      ...p
    });
    ajoutes++;
  });
  if (ajoutes) {
    saveDataNow(consoleData);
    console.log(`✓ ${ajoutes} profil(s) de fixture installé(s)`);
  }
}
installerProfilsFournis();

// ═══════════════════════════════════════════════════════════════════════════
//  IMPORT D'UN PATCH EXTERNE (ONYX, ou toute feuille de patch)
//
//  ONYX exporte son patch en XML (Show Settings > Patch Tasks > Export Patch).
//  Le schéma exact varie d'une version à l'autre, et rien ne garantit qu'un
//  export de 2019 ressemble à celui d'aujourd'hui. On ne code donc AUCUN
//  chemin de balise en dur : on parcourt l'arbre, on repère les nœuds qui
//  ressemblent à une machine (ils portent une adresse), et on lit les champs
//  par correspondance approximative de noms. Un CSV est accepté de la même
//  façon — c'est le format d'échange le plus courant entre régies.
// ═══════════════════════════════════════════════════════════════════════════

// Petit lecteur XML sans dépendance : suffisant pour une feuille de patch.
function parserXml(src) {
  const propre = src.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const racine = { tag: '#root', attrs: {}, enfants: [], texte: '' };
  const pile = [racine];
  const re = /<\s*(\/)?\s*([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/)?\s*>|([^<]+)/g;
  let m;
  while ((m = re.exec(propre)) !== null) {
    const [, fermant, tag, attrsBruts, autoferme, texte] = m;
    if (texte !== undefined) {
      const t = texte.trim();
      if (t) pile[pile.length - 1].texte += (pile[pile.length - 1].texte ? ' ' : '') + decodeXml(t);
      continue;
    }
    if (fermant) {
      if (pile.length > 1) pile.pop();
      continue;
    }
    const attrs = {};
    const ra = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let a;
    while ((a = ra.exec(attrsBruts || '')) !== null) attrs[a[1].toLowerCase()] = decodeXml(a[2] !== undefined ? a[2] : a[3]);
    const noeud = { tag, attrs, enfants: [], texte: '' };
    pile[pile.length - 1].enfants.push(noeud);
    if (!autoferme) pile.push(noeud);
  }
  return racine;
}
function decodeXml(s) {
  return String(s).replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"')
                  .replace(/&apos;/g,"'").replace(/&#(\d+);/g,(_,d)=>String.fromCharCode(+d))
                  .replace(/&amp;/g,'&');
}

// Tous les couples clé/valeur d'un nœud : attributs + enfants feuilles.
function champsDuNoeud(n) {
  const c = { ...n.attrs };
  n.enfants.forEach(e => {
    if (!e.enfants.length && e.texte) c[e.tag.toLowerCase()] = e.texte;
    Object.entries(e.attrs).forEach(([k, v]) => { if (c[k] === undefined) c[k] = v; });
  });
  if (n.texte) c['#texte'] = n.texte;
  return c;
}

// Correspondance approximative : on cherche la première clé qui contient l'un
// des mots demandés, sans se soucier de la casse ni des séparateurs.
function champ(c, mots, exclure) {
  const cles = Object.keys(c);
  for (const mot of mots) {
    for (const k of cles) {
      const nk = k.toLowerCase().replace(/[_\-.\s]/g, '');
      if (!nk.includes(mot)) continue;
      if (exclure && exclure.some(x => nk.includes(x))) continue;
      const v = String(c[k]).trim();
      if (v) return v;
    }
  }
  return '';
}
// Schéma confirmé du rapport de patch ONYX (d'après FixtureReport.XML.ONYX.xslt) :
//   <Fixtures>
//     <Fixture nr name manufacturer displayName>
//       <DMXChannel universe startAddress panInverted tiltInverted panTiltSwapped/>
//   Le modèle est dans displayName — il n'existe pas d'attribut de type séparé —
//   et le rapport ne donne AUCUN nombre de canaux : on le déduit plus bas.
const MOTS = {
  nom:    ['fixturename','instrumentname','name','label','libelle'],
  type:   ['fixturetype','instrumenttype','producttype','displayname','type','model','product','profile'],
  fab:    ['manufacturer','make','vendor','marque'],
  mode:   ['dmxmode','personality','mode'],
  univers:['universe','univers','uni','port'],
  adresse:['dmxaddress','startaddress','startchannel','address','adresse','addr','patch','channel'],
  taille: ['channelcount','channelsused','footprint','dmxfootprint','chancount','numchannels','channels'],
  numero: ['fixtureid','fixturenum','unitnumber','number','id','nr']
};

// ONYX écrit souvent le mode dans le nom affiché : « Colorado 1 Quad Zoom 12ch ».
// C'est notre seule source de nombre de canaux dans un rapport de patch.
function canauxDepuisLibelle(txt) {
  const m = String(txt).match(/(\d{1,3})\s*(?:ch\b|chan|channels?|canaux|k?dmx)/i);
  const n = m ? parseInt(m[1], 10) : 0;
  return (n > 0 && n <= 512) ? n : null;
}

function nombre(v) {
  const m = String(v).match(/-?\d+/);
  return m ? parseInt(m[0], 10) : null;
}
// « 3.025 », « 3/25 », « 3-25 » : univers + adresse dans un seul champ.
function separerUniversAdresse(v) {
  const m = String(v).match(/^\s*(\d{1,3})\s*[./\-:]\s*(\d{1,3})\s*$/);
  return m ? { universe: +m[1], address: +m[2] } : null;
}

function lireFixtureDepuisChamps(c) {
  const brutAdresse = champ(c, MOTS.adresse);
  let universe = nombre(champ(c, MOTS.univers));
  let address  = nombre(brutAdresse);
  const combine = separerUniversAdresse(brutAdresse);
  if (combine) { universe = universe || combine.universe; address = combine.address; }
  if (!address || address < 1 || address > 512) return null;

  const type = champ(c, MOTS.type) || '';
  const fab  = champ(c, MOTS.fab)  || '';
  const nom  = champ(c, MOTS.nom)  || (type ? type : 'Machine');
  const taille = nombre(champ(c, MOTS.taille)) || canauxDepuisLibelle(type);
  // Corrections d'orientation : ONYX les exporte, autant les reprendre plutôt
  // que de laisser l'opérateur redécouvrir que sa lyre part à l'envers.
  const vrai = v => v && v !== '0' && !/^(false|no)$/i.test(v);
  return {
    name: nom.slice(0, 40),
    type: type.slice(0, 80),
    manufacturer: fab.slice(0, 40),
    mode: (champ(c, MOTS.mode) || '').slice(0, 40),
    universe: Math.min(4, Math.max(1, universe || 1)),
    startAddr: address,
    footprint: (taille && taille > 0 && taille <= 512) ? taille : null,
    numero: nombre(champ(c, MOTS.numero)),
    invertPan:   vrai(champ(c, ['paninverted','invertpan'])),
    invertTilt:  vrai(champ(c, ['tiltinverted','inverttilt'])),
    swapPanTilt: vrai(champ(c, ['pantiltswapped','swappantilt']))
  };
}

function lirePatchXml(src) {
  const racine = parserXml(src);
  const trouvees = [];
  // Parcours en POST-ordre : on descend d'abord. Un conteneur comme <Fixtures>
  // hérite des attributs de ses enfants et ressemblerait sinon lui-même à une
  // machine — on n'aurait importé que la première.
  (function parcours(n) {
    let sousTrouvees = 0;
    n.enfants.forEach(e => { sousTrouvees += parcours(e); });
    if (sousTrouvees) return sousTrouvees;
    const f = lireFixtureDepuisChamps(champsDuNoeud(n));
    if (f && (f.type || f.name !== 'Machine')) { trouvees.push(f); return 1; }
    return 0;
  })(racine);
  return trouvees;
}

function lirePatchCsv(src) {
  const lignes = src.split(/\r?\n/).filter(l => l.trim());
  if (lignes.length < 2) return [];
  const sep = [';', ',', '\t'].map(s => ({ s, n: (lignes[0].match(new RegExp('\\' + s, 'g')) || []).length }))
                              .sort((a, b) => b.n - a.n)[0].s;
  const decoupe = l => l.split(sep).map(v => v.trim().replace(/^"|"$/g, ''));
  const entetes = decoupe(lignes[0]).map(h => h.toLowerCase());
  const out = [];
  for (let i = 1; i < lignes.length; i++) {
    const vals = decoupe(lignes[i]);
    const c = {};
    entetes.forEach((h, j) => { if (h) c[h] = vals[j] || ''; });
    const f = lireFixtureDepuisChamps(c);
    if (f) out.push(f);
  }
  return out;
}

// Le rapport de patch ONYX ne contient pas le nombre de canaux. Quand ni le
// libellé ni la bibliothèque ne le donnent, on le déduit de l'écart avec la
// machine suivante dans le même univers : c'est exactement ainsi qu'un
// opérateur lit une feuille de patch.
function deduireEmpreintes(liste) {
  const parUnivers = {};
  liste.forEach(f => { (parUnivers[f.universe] = parUnivers[f.universe] || []).push(f); });
  Object.values(parUnivers).forEach(groupe => {
    groupe.sort((a, b) => a.startAddr - b.startAddr);
    groupe.forEach((f, i) => {
      if (f.footprint) return;
      const suivant = groupe[i + 1];
      const ecart = suivant ? suivant.startAddr - f.startAddr : null;
      // Deux machines à la même adresse : on ne déduit rien.
      f.footprintDeduit = (ecart && ecart > 0 && ecart <= 512) ? ecart : null;
    });
  });
  return liste;
}

/* ═══════════════════════════════════════════════════════════════════════════
   LECTURE DIRECTE D'UN FICHIER .OnyxShow

   Un .OnyxShow est une sauvegarde Microsoft SQL Server de la base du show —
   parfois zippée, parfois brute. Aucune documentation publique : ce décodeur
   a été écrit en analysant cinq shows réels. Il descend jusqu'aux pages de
   8 Ko de la base, décode les lignes, retrouve le catalogue des tables, puis
   recoupe trois tables pour reconstituer le patch :

     Fixture      → nom de la machine, numéro, type
     FixtureType  → fabricant, modèle, mode
     (table DMX)  → univers et adresse de chaque canal

   Rien n'est deviné : la jointure se fait sur les identifiants GUID réels.
   Si une seule étape échoue, on renvoie une erreur plutôt qu'un patch
   approximatif — un patch faux coûte plus cher qu'un patch absent.
   ═══════════════════════════════════════════════════════════════════════════ */
const zlib = require('zlib');

// Un .OnyxShow zippé ne contient qu'une entrée : la sauvegarde elle-même.
function extraireArchiveOnyx(buf) {
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) return buf;  // pas un ZIP
  const methode = buf.readUInt16LE(8);
  const lNom = buf.readUInt16LE(26), lExtra = buf.readUInt16LE(28);
  const debut = 30 + lNom + lExtra;
  if (methode === 0) return buf.subarray(debut);
  return zlib.inflateRawSync(buf.subarray(debut), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
}

// L'alignement des pages change selon la version de sauvegarde : on le mesure.
function alignementPages(d) {
  const compte = new Map();
  const limite = Math.min(d.length - 8192, 4000000);
  for (let off = 0; off < limite; off += 512) {
    if (d[off] === 1 && d[off + 1] === 1) {
      const k = off % 8192;
      compte.set(k, (compte.get(k) || 0) + 1);
    }
  }
  let meilleur = 0, max = 0;
  for (const [k, n] of compte) if (n > max) { max = n; meilleur = k; }
  return meilleur;
}
function* pagesOnyx(d) {
  const base = alignementPages(d);
  for (let off = base; off < d.length - 8192; off += 8192) {
    if (d[off] === 1 && d[off + 1] === 1) yield off;
  }
}

// Découpe une page en lignes via son tableau de slots (en fin de page).
function lignesPage(d, off) {
  const n = d.readUInt16LE(off + 22);
  if (!n || n > 500) return [];
  const slots = [];
  for (let i = 0; i < n; i++) slots.push(d.readUInt16LE(off + 8192 - 2 * (i + 1)));
  slots.sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (s < 96 || s > 8150) continue;
    out.push(d.subarray(off + s, off + (i + 1 < slots.length ? slots[i + 1] : 8192)));
  }
  return out;
}

// Format de ligne SQL Server : partie fixe, bitmap de nullité, colonnes variables.
function decoderLigne(r) {
  if (r.length < 8) return null;
  const fl = r.readUInt16LE(2);
  if (fl < 4 || fl + 2 > r.length) return null;
  const fixe = r.subarray(4, fl);
  let p = fl;
  const nc = r.readUInt16LE(p); p += 2;
  if (nc <= 0 || nc > 200) return { fixe, var: [] };
  p += Math.ceil(nc / 8);
  if (p + 2 > r.length) return { fixe, var: [] };
  const nv = r.readUInt16LE(p); p += 2;
  if (nv <= 0 || nv > 200) return { fixe, var: [] };
  const fins = [];
  for (let i = 0; i < nv; i++) {
    if (p + 2 > r.length) return { fixe, var: [] };
    fins.push(r.readUInt16LE(p)); p += 2;
  }
  const cols = [];
  let deb = p;
  for (const f of fins) {
    const nul = !!(f & 0x8000), fin = f & 0x7fff;
    if (fin < deb || fin > r.length) { cols.push(null); continue; }
    cols.push(nul ? null : r.subarray(deb, fin));
    deb = fin;
  }
  return { fixe, var: cols };
}

/* Les sauvegardes contiennent quelques octets altérés (protection de secteur) :
   un caractère sur mille voit son octet haut passer à une valeur parasite.
   « PROFIL » devient « ɐROFIL ». On répare : au-delà de U+2000, si l'octet bas
   est un caractère imprimable, c'est lui le bon. */
function texteOnyx(b) {
  if (!b || b.length < 2) return '';
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) {
    let code = b[i] | (b[i + 1] << 8);
    if (code === 0) break;
    if (code > 0x2000 && (code & 0xff) >= 32 && (code & 0xff) < 127) code &= 0xff;
    s += String.fromCharCode(code);
  }
  return s.trim();
}

function lireOnyxShow(bufBrut) {
  const d = extraireArchiveOnyx(bufBrut);
  if (d.length < 100000) throw new Error('fichier trop petit pour une sauvegarde de show');

  // 1) Catalogue des tables : sysschobjs (partie fixe de 44 octets, 1 colonne texte)
  const nomsTables = new Map();                 // id -> nom
  for (const off of pagesOnyx(d)) {
    for (const r of lignesPage(d, off)) {
      const l = decoderLigne(r);
      if (!l || l.fixe.length !== 44 || !l.var.length) continue;
      const nom = texteOnyx(l.var[0]);
      if (nom) nomsTables.set(l.fixe.readInt32LE(0), nom);
    }
  }
  const idDe = nom => { for (const [i, n] of nomsTables) if (n === nom) return i; return null; };
  const idFixture = idDe('Fixture'), idType = idDe('FixtureType');
  if (idFixture == null) throw new Error('table Fixture introuvable — format de sauvegarde non reconnu');

  // 2) Types : fabricant / modèle / mode (lus d'abord, ils servent à repérer
  //    le champ « type » dans les lignes de machines).
  const types = new Map();
  if (idType != null) {
    for (const off of pagesOnyx(d)) {
      if (d.readInt32LE(off + 24) !== idType) continue;
      for (const r of lignesPage(d, off)) {
        const l = decoderLigne(r);
        if (!l || !l.var || l.fixe.length < 16) continue;
        const v = l.var.map(texteOnyx).filter(Boolean);
        if (v.length < 3) continue;
        // v[0] = chemin interne « ABFixtureType4:Fabricant/Modèle/Mode.xml »
        types.set(l.fixe.subarray(0, 16).toString('hex'),
                  { fabricant: v[1] || '', modele: v[2] || '', mode: v[3] || '' });
      }
    }
  }

  /* 3) Les machines ne référencent pas directement leur type mais un
     « groupe de canaux » ; la table FixtureTypeDMXChannelGroup fait le lien.
     Sans ce détour, fabricant et modèle restaient vides. */
  const versType = new Map();
  const idGroupe = idDe('FixtureTypeDMXChannelGroup');
  if (idGroupe != null) {
    for (const off of pagesOnyx(d)) {
      if (d.readInt32LE(off + 24) !== idGroupe) continue;
      for (const r of lignesPage(d, off)) {
        const l = decoderLigne(r);
        if (!l || l.fixe.length < 32) continue;
        // Structure constante : identifiant du groupe en tête, type juste après.
        const ref = l.fixe.subarray(0, 16).toString('hex');
        const typ = l.fixe.subarray(16, 32).toString('hex');
        if (types.has(typ)) versType.set(ref, typ);
      }
    }
  }

  // 4) Machines patchées : nom, numéro, type.
  //    La longueur de ligne varie selon la version d'ONYX (73, 77, 81, 87…) :
  //    on ne fige aucun décalage, on repère le type en cherchant un GUID connu.
  const machines = new Map();                   // guid hex -> {nom, num, type}
  for (const off of pagesOnyx(d)) {
    if (d.readInt32LE(off + 24) !== idFixture) continue;
    for (const r of lignesPage(d, off)) {
      const l = decoderLigne(r);
      if (!l || l.fixe.length < 48) continue;
      const nom = (l.var || []).map(texteOnyx).find(Boolean) || '';
      let type = '';
      for (let a = 16; a + 16 <= l.fixe.length; a++) {
        const g = l.fixe.subarray(a, a + 16).toString('hex');
        if (types.has(g) || versType.has(g)) { type = g; break; }
      }
      // Numéro de machine : premier entier plausible après les identifiants.
      let num = 0;
      for (let a = 32; a + 4 <= Math.min(l.fixe.length, 48); a += 4) {
        const v = l.fixe.readUInt32LE(a);
        if (v > 0 && v < 100000) { num = v; break; }
      }
      machines.set(l.fixe.subarray(0, 16).toString('hex'), { nom, num, type });
    }
  }
  if (!machines.size) throw new Error('aucune machine dans ce show');

  // 5) Patch : la table dont les lignes portent un identifiant de machine.
  //    On la reconnaît à son contenu, pas à son nom — celui-ci change selon
  //    les versions d'ONYX et se trouve parfois altéré dans la sauvegarde.
  const canaux = new Map();                     // guid -> [{universe, adresse}]
  for (const off of pagesOnyx(d)) {
    if (d.readInt32LE(off + 24) === idFixture) continue;
    for (const r of lignesPage(d, off)) {
      const l = decoderLigne(r);
      if (!l || l.fixe.length !== 35) continue;
      const g = l.fixe.subarray(17, 33).toString('hex');
      if (!machines.has(g)) continue;
      const u = l.fixe[4], a = l.fixe.readUInt16LE(10);
      if (u < 1 || u > 64 || a < 1 || a > 512) continue;
      if (!canaux.has(g)) canaux.set(g, []);
      canaux.get(g).push({ universe: u, adresse: a });
    }
  }
  if (!canaux.size) throw new Error('patch introuvable dans ce show (machines non patchées ?)');

  // 6) Assemblage
  const out = [];
  for (const [g, chans] of canaux) {
    const m = machines.get(g);
    const t = types.get(m.type) || types.get(versType.get(m.type)) || {};
    const adrs = chans.map(c => c.adresse).sort((a, b) => a - b);
    out.push({
      name: (m.nom || t.modele || 'Machine ' + m.num).slice(0, 40),
      type: t.modele || '',
      manufacturer: t.fabricant || '',
      mode: t.mode || '',
      universe: Math.min(4, Math.max(1, chans[0].universe)),
      startAddr: adrs[0],
      // Le nombre de lignes de canaux est une borne basse : l'écart avec la
      // machine suivante reste la mesure la plus fiable (calculée plus loin).
      footprint: null,
      canauxLus: adrs.length,
      numero: m.num
    });
  }
  out.sort((a, b) => a.universe - b.universe || a.startAddr - b.startAddr);
  return out;
}

// ── Appariement avec la bibliothèque locale ────────────────────────────────
// On note chaque candidat : les mots du type ONYX qu'on retrouve dans le nom
// OFL, plus un bonus si un mode a exactement le bon nombre de canaux.
function apparierFixture(f) {
  const recherche = `${f.manufacturer} ${f.type}`.toLowerCase().trim();
  if (!recherche) return { oflKey: null, oflMode: null, profilId: null, confiance: 0 };

  // Comparaison par MOTS entiers : « MAC Aura » ne doit pas s'apparier à
  // « SmartMAC » sous prétexte que « mac » y figure quelque part.
  // Et le MODÈLE pèse plus lourd que le fabricant : tous les Martin du monde
  // partagent le mot « martin », ce n'est pas ça qui identifie la machine.
  const motsDe = s => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(m => m.length > 1);
  const motsType = motsDe(f.type).filter(m => m.length > 1);
  const motsFab  = motsDe(f.manufacturer);
  const mots = [...motsType, ...motsFab].filter(m => m.length > 2);
  const compte = (dico, liste) => liste.filter(m =>
    dico.includes(m) || dico.some(d => d.length > 3 && (d.startsWith(m) || m.startsWith(d)))).length;
  const score = (hay) => {
    const dico = motsDe(hay);
    const t = compte(dico, motsType);
    const fb = compte(dico, motsFab);
    return { t, fb, total: t * 3 + fb,
             couverture: motsType.length ? t / motsType.length : 0 };
  };

  // 1) Profils fournis / créés par l'utilisateur : ils gagnent, c'est du sur-mesure.
  let meilleurProfil = null, scoreProfil = 0;
  (consoleData.profiles || []).forEach(p => {
    const s = score(`${p.manufacturer||''} ${p.name}`);
    if (!s.t) return;                       // aucun mot du modèle : on passe
    const mode = (p.modes || []).find(m => f.footprint && m.footprint === f.footprint) || null;
    const total = s.total + (mode ? 3 : 0);
    if (total > scoreProfil) { scoreProfil = total; meilleurProfil = { p, mode, s }; }
  });
  if (meilleurProfil && meilleurProfil.mode) {
    return {
      oflKey: null, oflMode: null,
      profilId: meilleurProfil.p.id, profilNom: meilleurProfil.p.name,
      profilMode: meilleurProfil.mode.name,
      footprintPropose: meilleurProfil.mode.footprint,
      confiance: Math.round(meilleurProfil.s.couverture * 70) + 30
    };
  }

  // 2) Open Fixture Library.
  if (!oflIndex) return { oflKey: null, oflMode: null, profilId: null, confiance: 0 };
  const manus = oflLibrary.manufacturers || {};
  let best = null, bestScore = 0;
  for (const e of oflIndex) {
    const mName = (manus[e.manufacturerKey] && manus[e.manufacturerKey].name) || e.manufacturerKey;
    const s = score(`${mName} ${e.name}`);
    if (!s.t) continue;                     // aucun mot du modèle : on passe
    const def = oflLibrary.fixtures[e.key];
    const modes = (def && def.modes) || [];
    let mode = null;
    if (f.footprint) mode = modes.find(m => (m.channels || []).length === f.footprint) || null;
    if (f.mode) {
      const parNom = modes.find(m => String(m.name).toLowerCase() === f.mode.toLowerCase());
      if (parNom && (!f.footprint || (parNom.channels||[]).length === f.footprint)) mode = parNom;
    }
    const total = s.total + (mode ? 3 : 0);
    if (total > bestScore) { bestScore = total; best = { e, mode, modes, s }; }
  }
  if (!best) return { oflKey: null, oflMode: null, profilId: null, confiance: 0 };
  const mode = best.mode || best.modes[0] || null;
  return {
    oflKey: best.e.key,
    oflNom: best.e.name,
    oflMode: mode ? mode.name : null,
    footprintPropose: mode ? (mode.channels || []).length : null,
    exact: !!best.mode,
    // La confiance dit à l'opérateur s'il doit vérifier : sans mode exact,
    // ou avec un modèle partiellement reconnu, elle chute et la ligne est
    // signalée en jaune dans la feuille d'import.
    confiance: Math.round(best.s.couverture * 70) + (best.mode ? 30 : 0)
  };
}

/* Dimensions réelles de la machine, pour le visualiseur 3D.
   Le modèle 3D était dessiné à une taille fixe d'environ 60 cm : sur un plateau
   de 16 × 8 pieds, une lyre paraissait plus large que la scène. Open Fixture
   Library donne les dimensions physiques (en mm) et l'angle de faisceau pour
   une bonne partie du catalogue — on les joint à la fixture pour que la 3D soit
   à l'échelle. Calculé à la volée : les patchs existants en profitent aussi. */
function enrichirPhysique(f) {
  if (!f || f.physique || !f.oflKey || !oflLibrary) return f;
  const def = oflLibrary.fixtures[f.oflKey];
  const p = def && def.physical;
  if (!p) return f;
  const dim = p.dimensions;                       // [largeur, hauteur, profondeur] en mm
  const lens = p.lens && p.lens.degreesMinMax;
  const physique = {};
  if (Array.isArray(dim) && dim.length === 3) {
    physique.l = dim[0] / 1000; physique.h = dim[1] / 1000; physique.p = dim[2] / 1000;
  }
  if (Array.isArray(lens) && lens.length) {
    physique.angleMin = lens[0]; physique.angleMax = lens[lens.length - 1];
  }
  return Object.keys(physique).length ? { ...f, physique } : f;
}

// ─── Open Fixture Library (OFL) — 100% LOCAL, aucun accès réseau ─────────────
const OFL_LIBRARY_FILE = path.join(__dirname, 'ofl-library.json');
let oflLibrary = null;   // { manufacturers: {...}, fixtures: { "manu/key": {...} } }
let oflIndex = null;     // [{ key, manufacturerKey, name }]

function loadOflLibrary() {
  try {
    if (!fs.existsSync(OFL_LIBRARY_FILE)) {
      console.warn('\u26a0 ofl-library.json introuvable \u2014 la recherche OFL sera indisponible.');
      console.warn('  Copie ce fichier a cote de server.js pour activer le patch depuis Open Fixture Library.');
      return;
    }
    const raw = fs.readFileSync(OFL_LIBRARY_FILE, 'utf8');
    oflLibrary = JSON.parse(raw);
    oflIndex = Object.keys(oflLibrary.fixtures).map(key => {
      const manufacturerKey = key.split('/')[0];
      const fixturePart = key.split('/')[1] || '';
      const readable = fixturePart.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      return { key, manufacturerKey, name: readable };
    });
    console.log(`\u2713 Bibliotheque OFL chargee : ${oflIndex.length} fixtures, ${Object.keys(oflLibrary.manufacturers).length} fabricants (100% local)`);
  } catch (e) {
    console.error('\u2717 Erreur chargement ofl-library.json:', e.message);
    oflLibrary = null;
    oflIndex = null;
  }
}
loadOflLibrary(); // chargement synchrone au demarrage du serveur

// ─── Parseur OFL → canaux exploitables ───────────────────────────────────────
// Transforme une definition OFL + un mode en liste de canaux types avec offsets.
function parseOFLMode(fixtureDef, modeName) {
  const available = fixtureDef.availableChannels || {};

  // Map des alias fine → { coarseKey, byteIndex }
  const fineMap = {};
  for (const [ck, cd] of Object.entries(available)) {
    (cd.fineChannelAliases || []).forEach((alias, i) => {
      fineMap[alias] = { coarseKey: ck, byteIndex: i + 1 };
    });
  }

  // Type representatif d'un canal.
  // Beaucoup de definitions OFL commencent par une plage NoFunction (un canal
  // prisme vaut « ouvert » de 0 a 31 avant d'activer le prisme). Prendre
  // aveuglement capabilities[0] classait donc ces canaux en « autre ».
  // On retient la premiere capacite porteuse de sens.
  const SANS_INTERET = new Set(['nofunction', 'unknown', 'reserved']);
  const chanType = (cd) => {
    if (!cd) return 'Unknown';
    if (cd.capability && cd.capability.type) return cd.capability.type;
    const liste = cd.capabilities || [];
    const utile = liste.find(c => c && c.type && !SANS_INTERET.has(String(c.type).toLowerCase()));
    return (utile && utile.type) || (liste[0] && liste[0].type) || 'Unknown';
  };
  const defaultVal = (cd) => (cd && typeof cd.defaultValue === 'number') ? cd.defaultValue : 0;

  const mode = (fixtureDef.modes || []).find(m => m.name === modeName) || (fixtureDef.modes || [])[0];
  if (!mode) return null;

  const channels = [];
  (mode.channels || []).forEach((chKey, idx) => {
    const dmxOffset = idx + 1; // 1-based offset depuis l'adresse de depart

    // Certains modes utilisent des "matrix channel inserts" (objets, pas des strings)
    // au lieu d'une simple cle de canal. On les affiche comme "autre" plutot que de planter.
    if (chKey !== null && typeof chKey === 'object') {
      channels.push({ offset: dmxOffset, key: null, name: '(canal matriciel)', type: 'Matrix', role: 'other', defaultValue: 0 });
      return;
    }
    if (chKey === null) {
      channels.push({ offset: dmxOffset, key: null, name: '(vide)', type: 'Nothing', role: 'none', defaultValue: 0 });
      return;
    }
    if (available[chKey]) {
      const cd = available[chKey];
      const t = chanType(cd);
      channels.push({
        offset: dmxOffset, key: chKey, name: chKey, type: t,
        role: roleFromType(t, chKey), defaultValue: defaultVal(cd),
        fineAliases: cd.fineChannelAliases || []
      });
    } else if (fineMap[chKey]) {
      const { coarseKey, byteIndex } = fineMap[chKey];
      const coarseType = chanType(available[coarseKey]);
      channels.push({
        offset: dmxOffset, key: chKey, name: chKey,
        type: 'Fine', role: roleFromType(coarseType, coarseKey) + '_fine',
        coarseKey, byteIndex, defaultValue: 0
      });
    } else {
      channels.push({ offset: dmxOffset, key: chKey, name: chKey, type: 'Unknown', role: 'other', defaultValue: 0 });
    }
  });

  return {
    modeName: mode.name,
    shortName: mode.shortName || mode.name,
    channelCount: channels.length,
    channels
  };
}

// Deduit un "role" simple exploitable par la console a partir du type OFL
function roleFromType(type, key) {
  const t = (type || '').toLowerCase();
  const k = (key || '').toLowerCase();
  if (t === 'pan') return 'pan';
  if (t === 'tilt') return 'tilt';
  if (t === 'intensity') return 'dimmer';
  if (t === 'colorintensity') {
    if (k.includes('red')) return 'red';
    if (k.includes('green')) return 'green';
    if (k.includes('blue')) return 'blue';
    if (k.includes('white')) return 'white';
    if (k.includes('amber')) return 'amber';
    if (k.includes('uv')) return 'uv';
    return 'color';
  }
  if (t === 'shutterstrobe') return 'shutter';
  if (t === 'wheelslot') return k.includes('color') ? 'colorwheel' : 'gobo';
  if (t === 'prism') return 'prism';
  if (t === 'frost') return 'frost';
  if (t === 'focus') return 'focus';
  if (t === 'zoom') return 'zoom';
  if (t === 'iris') return 'iris';
  if (t === 'colortemperature') return 'cct';
  if (t === 'pantiltspeed') return 'ptspeed';
  return 'other';
}

// ─── Proxy vers OLA ─────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
//  ÉCRAN D'ÉTAT ST7735S (160x80 SPI)
//  Un script Python pilote le SPI/GPIO ; on lui envoie l'état en JSON (stdin).
//  Désactivé par défaut : rien ne change si aucun écran n'est branché.
// ═══════════════════════════════════════════════════════════════════════════
const { spawn } = require('child_process');
let dispProc = null, dispTimer = null, dispRetry = 0, dispError = null, dispThrottleCache = null;

function displayEnabled() {
  const d = consoleData.settings && consoleData.settings.display;
  return !!(d && d.enabled);
}
// Toutes les interfaces joignables, pas seulement la « principale ».
// Le Pi peut très bien diffuser son point d'accès ET être branché en Ethernet :
// deux adresses valides, et l'opérateur doit voir celle qui le concerne. On les
// renvoie toutes, l'écran les fait défiler.
function interfacesActivesServer() {
  const ifs = os.networkInterfaces();
  const ap = [], eth = [], wifi = [], autre = [];
  for (const name in ifs) {
    for (const a of ifs[name]) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('192.168.77.')) { ap.push({ ip: a.address, mode: 'AP', iface: name }); continue; }
      if (/^(eth|en(?!.*p2p)|end|enp|eno)/.test(name)) eth.push({ ip: a.address, mode: 'LAN', iface: name });
      else if (/^(wlan|wl|wlp)/.test(name)) wifi.push({ ip: a.address, mode: 'WIFI', iface: name });
      else autre.push({ ip: a.address, mode: 'LAN', iface: name });
    }
  }
  // Priorité d'affichage : AP > Ethernet > WiFi > autre
  return [...ap, ...eth, ...wifi, ...autre];
}

function primaryIpServer() {
  const l = interfacesActivesServer();
  return l.length ? { ip: l[0].ip, mode: l[0].mode } : { ip: '', mode: '—' };
}
function currentCueLabelServer() {
  if (!cuelistState.playing || cuelistState.cuelistId == null) return null;
  const cl = consoleData.cuelists.find(c => c.id === cuelistState.cuelistId);
  if (!cl) return null;
  const cue = cl.cues[cuelistState.idx];
  return cl.name + ' · ' + (cuelistState.idx + 1) + '/' + cl.cues.length + (cue && cue.name ? ' ' + cue.name : '');
}
function buildDisplayState() {
  const net = primaryIpServer();
  const mt = os.totalmem(), mf = os.freemem();
  let alert = null;
  let undervolt = false;
  const t = dispThrottleCache;
  if (t != null) {
    // Sous-tension en cours (0x1) OU déjà survenue depuis le démarrage (0x10000,
    // mémorisé) : petit éclair jaune sur la ligne du GM, pas d'écran plein cadre.
    // Une chute est souvent trop brève pour être vue en direct — comme l'éclair
    // qui reste affiché sur le bureau.
    if ((t & 0x1) || (t & 0x10000)) undervolt = true;
    // Bridage CPU en cours : ça, ça justifie l'écran d'alerte.
    if (t & 0x4) alert = 'CPU bride (thermique)';
  }
  const temp = readCpuTempServer();
  if (!alert && temp != null && temp >= 80) alert = 'Temperature ' + temp + 'C';
  return {
    ip: net.ip, netMode: net.mode,
    // Liste complète : l'écran alterne quand il y en a plusieurs.
    ifaces: interfacesActivesServer().map(i => ({ ip: i.ip, mode: i.mode })),
    cpu: cpuUsagePctServer(),
    temp,
    mem: mt ? Math.round((mt - mf) / mt * 100) : 0,
    ola: olaReachable,
    blackout: !!liveState.blackout,
    master: Math.round(liveState.master / 255 * 100),
    cue: currentCueLabelServer(),
    clients: wsClients.size,
    alert,
    undervolt
  };
}
function startDisplay() {
  if (dispProc || !displayEnabled()) return;
  const script = path.join(__dirname, 'display.py');
  if (!fs.existsSync(script)) { dispError = 'display.py introuvable'; return; }
  // Brochage et orientation figés dans display.py (Waveshare 0.96" 160x80 :
  // DC=GPIO25/p22, RST=GPIO27/p13, BL=GPIO18/p12, rotation 0, couleurs inversées).
  try {
    dispProc = spawn('python3', [script], { stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (e) { dispError = e.message; dispProc = null; return; }
  dispError = null;
  dispProc.stderr.on('data', d => {
    const m = d.toString().trim();
    if (m) { dispError = m.split('\n')[0]; console.error('[Écran]', m); }
  });
  dispProc.on('exit', (code) => {
    dispProc = null;
    if (dispTimer) { clearInterval(dispTimer); dispTimer = null; }
    // Codes 2/3 = dépendances manquantes ou init impossible : inutile de boucler
    if (code === 2 || code === 3) { console.error('[Écran] Arrêt définitif (code ' + code + ')'); return; }
    if (displayEnabled() && dispRetry < 5) {
      dispRetry++;
      setTimeout(startDisplay, 5000 * dispRetry);
    }
  });
  dispProc.stdin.on('error', () => {});
  console.log('[Écran] Afficheur ST7735S démarré');
  // Rafraîchit les drapeaux Pi (sous-tension) toutes les 10 s seulement
  throttledInfoServer(v => { dispThrottleCache = v; });
  let tick = 0;
  dispTimer = setInterval(() => {
    if (!dispProc || !dispProc.stdin.writable) return;
    if (++tick % 10 === 0) throttledInfoServer(v => { dispThrottleCache = v; });
    try { dispProc.stdin.write(JSON.stringify(buildDisplayState()) + '\n'); } catch (e) {}
  }, 1000);
}
function stopDisplay() {
  if (dispTimer) { clearInterval(dispTimer); dispTimer = null; }
  if (dispProc) { try { dispProc.stdin.end(); } catch(e){} try { dispProc.kill(); } catch(e){} dispProc = null; }
}
function applyDisplaySetting() {
  dispRetry = 0; dispError = null;
  stopDisplay();                                   // relance propre (brochage modifié)
  if (displayEnabled()) setTimeout(startDisplay, 300);
}
setTimeout(applyDisplaySetting, 2500);   // au démarrage, après chargement des données

// ═══════════════════════════════════════════════════════════════════════════
//  VERSION
//
//  Le numéro est fixé à la main dans version.json : c'est lui qui a du sens
//  pour l'utilisateur. Mais un numéro seul ment dès qu'on édite un fichier sur
//  la machine sans le changer — et c'est exactement ce qui arrive quand on
//  corrige quelque chose en tournée. On calcule donc en plus une EMPREINTE des
//  fichiers de l'application : deux machines qui affichent la même empreinte
//  font tourner exactement le même code, sans discussion possible.
// ═══════════════════════════════════════════════════════════════════════════
const FICHIERS_VERSIONNES = ['server.js', 'index.html', 'display.py'];

let versionInfo = null;
function calculerVersion() {
  let base = { version: '0.0.0', nom: 'OLA DMX Console', date: null, notes: '' };
  try {
    const f = path.join(__dirname, 'version.json');
    if (fs.existsSync(f)) base = { ...base, ...JSON.parse(fs.readFileSync(f, 'utf8')) };
  } catch (e) { /* version.json absent ou illisible : on continue */ }

  const h = crypto.createHash('sha256');
  const fichiers = [];
  let plusRecent = 0;
  FICHIERS_VERSIONNES.forEach(nom => {
    const chemin = path.join(__dirname, nom);
    try {
      const contenu = fs.readFileSync(chemin);
      const st = fs.statSync(chemin);
      h.update(nom).update(contenu);
      if (st.mtimeMs > plusRecent) plusRecent = st.mtimeMs;
      fichiers.push({
        nom,
        taille: st.size,
        modifie: new Date(st.mtimeMs).toISOString(),
        empreinte: crypto.createHash('sha256').update(contenu).digest('hex').slice(0, 8)
      });
    } catch (e) { fichiers.push({ nom, absent: true }); }
  });

  return {
    ...base,
    empreinte: h.digest('hex').slice(0, 12),
    // Date du fichier le plus récemment modifié : c'est la vraie date du code
    // qui tourne, pas celle qu'on a oublié de mettre à jour dans version.json.
    build: plusRecent ? new Date(plusRecent).toISOString() : null,
    node: process.version,
    fichiers
  };
}
function infosVersion() {
  if (!versionInfo) versionInfo = calculerVersion();
  return versionInfo;
}
console.log(`  ${infosVersion().nom} v${infosVersion().version} · empreinte ${infosVersion().empreinte}`);

// ═══════════════════════════════════════════════════════════════════════════
//  TÉLÉMÉTRIE SYSTÈME (santé du serveur)
// ═══════════════════════════════════════════════════════════════════════════
let _cpuPrevSample = null;
// % CPU calculé sur le delta depuis le dernier appel (0 au tout premier)
function cpuUsagePctServer() {
  let idle = 0, total = 0;
  os.cpus().forEach(c => { for (const t in c.times) total += c.times[t]; idle += c.times.idle; });
  let pct = 0;
  if (_cpuPrevSample) {
    const dt = total - _cpuPrevSample.total, di = idle - _cpuPrevSample.idle;
    if (dt > 0) pct = Math.max(0, Math.min(100, (1 - di/dt) * 100));
  }
  _cpuPrevSample = { total, idle };
  return Math.round(pct);
}
// Température CPU (°C) — /sys sur Raspberry Pi
function readCpuTempServer() {
  try {
    const raw = fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8');
    const v = parseInt(raw.trim(), 10);
    if (!isNaN(v)) return Math.round(v / 100) / 10;
  } catch(e) {}
  return null;
}
// Occupation disque de la partition racine
function diskInfoServer(cb) {
  exec('df -k / | tail -1', { timeout: 3000 }, (err, stdout) => {
    if (err || !stdout) return cb(null);
    const p = stdout.trim().split(/\s+/);
    const total = (+p[1]||0)*1024, used = (+p[2]||0)*1024, avail = (+p[3]||0)*1024;
    cb({ total, used, avail, pct: total ? Math.round(used/total*100) : 0 });
  });
}
// Drapeaux d'alerte Raspberry Pi (sous-tension, throttling thermique…).
// `vcgencmd` parle à la puce VideoCore via /dev/vcio (root:video) : le compte du
// service doit être dans le groupe `video`, sinon la commande échoue avec
// « failed to open vchiq instance ». On chemine explicitement (le PATH d'un
// service systemd n'inclut pas toujours /opt/vc/bin) et on retient la dernière
// erreur pour la remonter dans /api/system au lieu de la masquer.
let throttledLastError = null;
const VCGENCMD_BIN = ['/usr/bin/vcgencmd', '/opt/vc/bin/vcgencmd', 'vcgencmd'];
function throttledInfoServer(cb, binIdx) {
  const i = binIdx || 0;
  if (i >= VCGENCMD_BIN.length) { throttledLastError = 'vcgencmd introuvable'; return cb(null); }
  execFile(VCGENCMD_BIN[i], ['get_throttled'], { timeout: 2000 }, (err, stdout) => {
    if (err) {
      // ENOENT sur ce chemin → on essaie le suivant. Autre erreur (permission,
      // vchiq) → on la retient et on abandonne : inutile d'insister.
      if (err.code === 'ENOENT') return throttledInfoServer(cb, i + 1);
      throttledLastError = (err.message || String(err)).replace(/\s+/g, ' ').trim();
      return cb(null);
    }
    const m = /0x([0-9a-fA-F]+)/.exec(stdout || '');
    if (!m) { throttledLastError = 'sortie vcgencmd inattendue'; return cb(null); }
    throttledLastError = null;
    cb(parseInt(m[1], 16));
  });
}

let olaReachable = false;   // dernier état de communication avec OLA (affiché sur l'écran)

// Agent keep-alive : réutilise les connexions TCP vers OLA (évite d'en ouvrir
// une par frame à 30 fps). Gros gain CPU/latence sur le Pi.
const olaAgent = new http.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 4 });
function proxyToOLA(olaPath, method, body, callback) {
  const options = {
    hostname: OLA_HOST,
    port: OLA_PORT,
    path: olaPath,
    method: method || 'GET',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    agent: olaAgent
  };

  const req = http.request(options, (res) => {
    let data = '';
    res.on('data', chunk => data += chunk);
    res.on('end', () => { olaReachable = true; callback(null, data, res.statusCode); });
  });

  req.on('error', (e) => { olaReachable = false; callback(e, null, 500); });

  if (body) req.write(body);
  req.end();
}

// ═══════════════════════════════════════════════════════════════════════════
//  MAPPING D'UNIVERS Console → OLA
//  La console numérote les univers à partir de 1 (Univers 1..4).
//  OLA les numérote à partir de 0 (Univers 0..3).
//  Décalage appliqué à un seul endroit : console N → OLA (N + OLA_UNIVERSE_OFFSET).
// ═══════════════════════════════════════════════════════════════════════════
const OLA_UNIVERSE_OFFSET = 0; // console N → OLA N (la boîte FTDI est patchée sur l'univers 1 d'OLA)

// Réécrit le paramètre u= d'un corps/URL set_dmx|get_dmx pour appliquer le décalage.
function remapUniverseParam(str) {
  if (!str) return str;
  return str.replace(/(^|[&?])u=(\d+)/g, (m, sep, num) => {
    const olaU = parseInt(num, 10) + OLA_UNIVERSE_OFFSET;
    return `${sep}u=${olaU < 0 ? 0 : olaU}`;
  });
}

// ═══════════════════════════════════════════════════════════════════════════
//  SÉCURITÉ — deux couches indépendantes
//
//  1. Anti-CSRF (toujours active, invisible pour l'opérateur)
//     Sans elle, un site web ouvert dans un navigateur du même réseau peut
//     envoyer un POST /api/system/power et éteindre la console en plein show.
//     On vérifie que l'origine de la requête correspond bien à la console.
//
//  2. Mot de passe (désactivé par défaut, à activer dans les réglages)
//     Empêche les autres appareils du réseau de piloter la console.
//     Volontairement optionnel : personne ne doit se retrouver verrouillé
//     hors de sa propre console pendant une représentation.
//     Oubli du mot de passe → voir la procédure de secours plus bas.
// ═══════════════════════════════════════════════════════════════════════════

// Routes accessibles sans être authentifié (sinon on ne pourrait pas se connecter)
const PUBLIC_PATHS = new Set(['/api/auth/status', '/api/auth/login']);

// Routes destructrices : refusées d'office à une origine étrangère
const SENSITIVE_PREFIXES = ['/api/system/', '/api/network/', '/api/import', '/api/settings'];

// ── Couche 1 : l'origine correspond-elle à la console elle-même ? ──
function originAllowed(req) {
  const origin = req.headers.origin;
  // Pas d'en-tête Origin → requête hors navigateur (curl, appli native, sonde
  // de supervision). Le CSRF ne concerne que les navigateurs : on laisse passer.
  if (!origin) return true;
  try {
    const o = new URL(origin);
    const host = (req.headers.host || '').split(':')[0];
    // Même machine, quel que soit le port (8080 ou 80) ou le nom utilisé
    // pour l'atteindre (IP, console.local, localhost).
    return o.hostname === host || o.hostname === 'localhost' || o.hostname === '127.0.0.1';
  } catch (e) { return false; }
}

// ── Couche 2 : sessions par jeton ──
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;   // 12 h : couvre montage + show
let sessions = new Map();                      // token -> { expires }

function authConfig() {
  const s = (consoleData.settings && consoleData.settings.auth) || {};
  return { enabled: !!s.enabled, hash: s.hash || '', salt: s.salt || '' };
}
function hashPassword(pass, salt) {
  return crypto.scryptSync(String(pass), salt, 32).toString('hex');
}
function newSession() {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { expires: Date.now() + SESSION_TTL_MS });
  return token;
}
function sessionValid(token) {
  if (!token) return false;
  const s = sessions.get(token);
  if (!s) return false;
  if (s.expires < Date.now()) { sessions.delete(token); return false; }
  return true;
}
// Purge horaire des sessions expirées (évite une Map qui grossit sans fin)
setInterval(() => {
  const now = Date.now();
  sessions.forEach((s, t) => { if (s.expires < now) sessions.delete(t); });
}, 60 * 60 * 1000).unref();

function cookieToken(req) {
  const raw = req.headers.cookie || '';
  const m = /(?:^|;\s*)dmx_session=([a-f0-9]+)/.exec(raw);
  return m ? m[1] : null;
}
function isAuthenticated(req) {
  if (!authConfig().enabled) return true;   // mot de passe non configuré
  return sessionValid(cookieToken(req));
}

// Comparaison à durée constante : ne révèle pas le mot de passe octet par octet
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ── Lecture du corps de requête avec plafond ──
// Sans limite, « body += chunk » sur un POST de 2 Go sature la RAM du Pi
// et tue le service — donc le show.
function readBody(req, res, done) {
  let body = '';
  let size = 0;
  let aborted = false;
  const plafond = (req.url || '').startsWith('/api/patch/') ? MAX_BODY_IMPORT : MAX_BODY_BYTES;
  req.on('data', chunk => {
    if (aborted) return;
    size += chunk.length;
    if (size > plafond) {
      aborted = true;
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Requête trop volumineuse (${Math.round(plafond/1048576)} Mo maximum)` }));
      req.destroy();
      return;
    }
    body += chunk;
  });
  req.on('end', () => { if (!aborted) done(body); });
  req.on('error', () => { aborted = true; });
}

// ─── Serveur HTTP ────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  // CORS — restreint à la console elle-même.
  // L'ancien « * » autorisait n'importe quel site web à lire les réponses.
  const origin = req.headers.origin;
  if (origin && originAllowed(req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // ── Servir le frontend ──────────────────────────────────────────────────
  if (pathname === '/' || pathname === '/index.html') {
    const filePath = path.join(__dirname, 'index.html');
    if (fs.existsSync(filePath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(filePath));
    } else {
      res.writeHead(404);
      res.end('index.html introuvable');
    }
    return;
  }
  // ── Three.js embarqué (visualiseur 3D, fonctionne hors-ligne) ──
  if (pathname === '/three.min.js') {
    const filePath = path.join(__dirname, 'three.min.js');
    if (fs.existsSync(filePath)) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'max-age=86400' });
      res.end(fs.readFileSync(filePath));
    } else { res.writeHead(404); res.end('three.min.js introuvable'); }
    return;
  }

  // ── API locale ──────────────────────────────────────────────────────────
  if (pathname.startsWith('/api/')) {
    const refuse = (msg, code) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: msg }));
    };

    // Couche 1 — anti-CSRF. Les lectures simples restent ouvertes ; seules les
    // écritures et les routes sensibles exigent une origine légitime.
    const writes = req.method !== 'GET';
    const sensitive = SENSITIVE_PREFIXES.some(p => pathname.startsWith(p));
    if ((writes || sensitive) && !originAllowed(req)) {
      console.warn('[Sécurité] Origine refusée:', req.headers.origin, '→', pathname);
      return refuse('Origine non autorisée', 403);
    }

    // Couche 2 — mot de passe, si activé.
    if (!PUBLIC_PATHS.has(pathname) && !isAuthenticated(req)) {
      return refuse('Authentification requise', 401);
    }

    readBody(req, res, (body) => {
      handleAPI(pathname, req.method, body, parsedUrl.query, res, req);
    });
    return;
  }

  // ── Proxy OLA ───────────────────────────────────────────────────────────
  if (pathname.startsWith('/ola/')) {
    let olaPath = pathname.replace('/ola', '') + (req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '');
    // Décalage d'univers console→OLA sur les chemins qui contiennent u= dans l'URL (ex: get_dmx?u=1)
    if (/\/(set_dmx|get_dmx)/.test(olaPath)) olaPath = remapUniverseParam(olaPath);
    // Le proxy OLA pilote directement les sorties DMX : mêmes garde-fous que l'API.
    if (req.method !== 'GET' && !originAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Origine non autorisée' }));
      return;
    }
    if (!isAuthenticated(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Authentification requise' }));
      return;
    }
    readBody(req, res, (body) => {
      // Décalage aussi dans le corps POST (set_dmx envoie u=&d= en body)
      if (/\/(set_dmx|get_dmx)/.test(olaPath)) body = remapUniverseParam(body);
      proxyToOLA(olaPath, req.method, body, (err, data, status) => {
        if (err) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'OLA non disponible: ' + err.message }));
        } else {
          // Retraduit les IDs OLA (0-based) → console (1-based) dans universe_info
          if (/universe_info/.test(olaPath)) {
            try {
              const j = JSON.parse(data);
              if (Array.isArray(j.universes)) {
                j.universes = j.universes.map(u => ({ ...u, id: (typeof u.id === 'number' ? u.id - OLA_UNIVERSE_OFFSET : u.id) }));
              }
              data = JSON.stringify(j);
            } catch(e) { /* laisse tel quel si non-JSON */ }
          }
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(data);
        }
      });
    });
    return;
  }

  res.writeHead(404);
  res.end('Non trouvé');
});

// ─── Gestion API locale ──────────────────────────────────────────────────────
function handleAPI(pathname, method, body, query, res, req) {
  const sendJSON = (data, status, headers) => {
    res.writeHead(status || 200, Object.assign({ 'Content-Type': 'application/json' }, headers || {}));
    res.end(JSON.stringify(data));
  };
  const clientIp = (req && req.socket && req.socket.remoteAddress) || '?';

  let parsed = {};
  try { parsed = body ? JSON.parse(body) : {}; } catch (e) {}

  // ── Authentification ──
  // État : le front interroge cette route au chargement pour savoir s'il doit
  // afficher l'écran de connexion.
  if (pathname === '/api/auth/status' && method === 'GET') {
    return sendJSON({ enabled: authConfig().enabled, authenticated: isAuthenticated(req) });
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const cfg = authConfig();
    if (!cfg.enabled) return sendJSON({ ok: true, note: 'Aucun mot de passe configuré' });
    const attempt = hashPassword(parsed.password || '', cfg.salt);
    if (!safeEqual(attempt, cfg.hash)) {
      console.warn('[Sécurité] Échec de connexion depuis', clientIp);
      // Petit délai : rend le balayage de mots de passe fastidieux
      return setTimeout(() => sendJSON({ error: 'Mot de passe incorrect' }, 401), 600);
    }
    const token = newSession();
    console.log('[Sécurité] Connexion réussie depuis', clientIp);
    return sendJSON({ ok: true }, 200, {
      'Set-Cookie': `dmx_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS/1000}`
    });
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const t = cookieToken(req);
    if (t) sessions.delete(t);
    return sendJSON({ ok: true }, 200, {
      'Set-Cookie': 'dmx_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'
    });
  }

  // Définir / changer / retirer le mot de passe.
  // Si un mot de passe existe déjà, il faut le fournir pour le modifier.
  if (pathname === '/api/auth/password' && method === 'POST') {
    const cfg = authConfig();
    if (cfg.enabled) {
      const current = hashPassword(parsed.current || '', cfg.salt);
      if (!safeEqual(current, cfg.hash)) return sendJSON({ error: 'Mot de passe actuel incorrect' }, 403);
    }
    const next = String(parsed.password || '');
    if (next === '') {
      // Retrait de la protection
      consoleData.settings.auth = { enabled: false };
      saveData(consoleData);
      sessions.clear();
      console.log('[Sécurité] Mot de passe retiré — console ouverte sur le réseau local');
      return sendJSON({ ok: true, enabled: false });
    }
    if (next.length < 4) return sendJSON({ error: 'Mot de passe : 4 caractères minimum' }, 400);
    const salt = crypto.randomBytes(16).toString('hex');
    consoleData.settings.auth = { enabled: true, salt, hash: hashPassword(next, salt) };
    saveData(consoleData);
    sessions.clear();   // invalide les sessions ouvertes ailleurs
    const token = newSession();
    console.log('[Sécurité] Mot de passe défini — appareil courant reconnecté');
    return sendJSON({ ok: true, enabled: true }, 200, {
      'Set-Cookie': `dmx_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS/1000}`
    });
  }

  // ── Scènes ──
  if (pathname === '/api/scenes' && method === 'GET') {
    return sendJSON(consoleData.scenes);
  }
  if (pathname === '/api/scenes' && method === 'POST') {
    const scene = {
      id: Date.now(),
      name: parsed.name || 'Scène ' + (consoleData.scenes.length + 1),
      universe: parsed.universe || 1,
      channels: parsed.channels || new Array(512).fill(0),
      // ── Look complet ─────────────────────────────────────────────────────
      // Une scène ne retenait que 512 valeurs figées : rappeler un état qui
      // contenait un mouvement gelait les lyres sur une image. On mémorise
      // donc aussi ce qui TOURNAIT au moment de l'enregistrement — effets FX,
      // chase, effets couleur/intensité du Playback. Absent (undefined) sur
      // les scènes d'avant : elles ne touchent pas aux effets en cours.
      fxIds:   Array.isArray(parsed.fxIds) ? parsed.fxIds : undefined,
      chaseId: parsed.chaseId !== undefined ? parsed.chaseId : undefined,
      live:    parsed.live || undefined,
      // Emplacement (1..12) dans la barre d'accès rapide des Faders. Une seule
      // scène par emplacement : on libère celui-ci s'il était déjà pris.
      slot:    (parsed.slot >= 1 && parsed.slot <= 12) ? parsed.slot : undefined,
      createdAt: new Date().toISOString()
    };
    if (scene.slot) consoleData.scenes.forEach(s => { if (s.slot === scene.slot) delete s.slot; });
    consoleData.scenes.push(scene);
    saveData(consoleData);
    broadcastRefresh('scenes');
    return sendJSON(scene, 201);
  }
  if (pathname.startsWith('/api/scenes/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.scenes = consoleData.scenes.filter(s => s.id !== id);
    saveData(consoleData);
    broadcastRefresh('scenes');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/scenes/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.scenes.findIndex(s => s.id === id);
    if (idx >= 0) {
      consoleData.scenes[idx] = { ...consoleData.scenes[idx], ...parsed };
      saveData(consoleData);
      broadcastRefresh('scenes');
      return sendJSON(consoleData.scenes[idx]);
    }
    return sendJSON({ error: 'Scène introuvable' }, 404);
  }

  // ── Chases ──
  if (pathname === '/api/chases' && method === 'GET') {
    return sendJSON(consoleData.chases);
  }
  if (pathname === '/api/chases' && method === 'POST') {
    const chase = {
      id: Date.now(),
      name: parsed.name || 'Chase ' + (consoleData.chases.length + 1),
      steps: parsed.steps || [],
      bpm: parsed.bpm || 120,
      loop: parsed.loop !== undefined ? parsed.loop : true,
      createdAt: new Date().toISOString()
    };
    consoleData.chases.push(chase);
    saveData(consoleData);
    broadcastRefresh('chases');
    return sendJSON(chase, 201);
  }
  if (pathname.startsWith('/api/chases/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.chases = consoleData.chases.filter(c => c.id !== id);
    saveData(consoleData);
    broadcastRefresh('chases');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/chases/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.chases.findIndex(c => c.id === id);
    if (idx >= 0) {
      consoleData.chases[idx] = { ...consoleData.chases[idx], ...parsed };
      saveData(consoleData);
      broadcastRefresh('chases');
      return sendJSON(consoleData.chases[idx]);
    }
    return sendJSON({ error: 'Chase introuvable' }, 404);
  }

  // ── Cuelists ──
  if (pathname === '/api/cuelists' && method === 'GET') {
    return sendJSON(consoleData.cuelists);
  }
  if (pathname === '/api/cuelists' && method === 'POST') {
    const cuelist = {
      id: Date.now(),
      name: parsed.name || 'Cuelist ' + (consoleData.cuelists.length + 1),
      cues: parsed.cues || [],
      createdAt: new Date().toISOString()
    };
    consoleData.cuelists.push(cuelist);
    saveData(consoleData);
    broadcastRefresh('cuelists');
    return sendJSON(cuelist, 201);
  }
  if (pathname.startsWith('/api/cuelists/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.cuelists = consoleData.cuelists.filter(c => c.id !== id);
    saveData(consoleData);
    broadcastRefresh('cuelists');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/cuelists/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.cuelists.findIndex(c => c.id === id);
    if (idx >= 0) {
      consoleData.cuelists[idx] = { ...consoleData.cuelists[idx], ...parsed };
      saveData(consoleData);
      broadcastRefresh('cuelists');
      return sendJSON(consoleData.cuelists[idx]);
    }
    return sendJSON({ error: 'Cuelist introuvable' }, 404);
  }

  // ── Fixtures (patch pan/tilt) ──
  if (pathname === '/api/fixtures' && method === 'GET') {
    return sendJSON(consoleData.fixtures.map(enrichirPhysique));
  }
  if (pathname === '/api/fixtures' && method === 'POST') {
    const fixture = {
      id: Date.now(),
      name: parsed.name || 'Fixture ' + (consoleData.fixtures.length + 1),
      universe: parsed.universe || 1,
      startAddr: parsed.startAddr || 1,
      footprint: parsed.footprint || 4,
      panOffset: parsed.panOffset || 0,
      panFineOffset: parsed.panFineOffset || 0,
      tiltOffset: parsed.tiltOffset || 0,
      tiltFineOffset: parsed.tiltFineOffset || 0,
      dimmerOffset: parsed.dimmerOffset || 0,
      // Données OFL optionnelles
      source: parsed.source || 'manual',   // 'manual' | 'ofl'
      oflKey: parsed.oflKey || null,       // "manufacturer/fixture"
      oflMode: parsed.oflMode || null,     // nom du mode
      channels: parsed.channels || null,   // canaux résolus [{offset,name,type,role,...}]
      // Corrections d'orientation : elles n'étaient acceptées qu'en modification,
      // donc un patch importé perdait l'inversion pan/tilt exportée par ONYX.
      invertPan:   !!parsed.invertPan,
      invertTilt:  !!parsed.invertTilt,
      swapPanTilt: !!parsed.swapPanTilt,
      createdAt: new Date().toISOString()
    };
    consoleData.fixtures.push(fixture);
    saveData(consoleData);
    rebuildMasterProtectionCacheServer();
    broadcastRefresh('fixtures');
    return sendJSON(fixture, 201);
  }
  // Placement sur le plan 2D : [{id,x,y}] en % (0-100). Léger : pas de rebuild patch.
  if (pathname === '/api/fixtures/layout' && method === 'POST') {
    const items = Array.isArray(parsed) ? parsed : (parsed.items || []);
    let n = 0;
    items.forEach(it => {
      const f = consoleData.fixtures.find(x => x.id === it.id);
      if (f) {
        f.x = Math.max(0, Math.min(100, +it.x));
        f.y = Math.max(0, Math.min(100, +it.y));
        n++;
      }
    });
    saveData(consoleData);
    return sendJSON({ ok: true, updated: n });
  }
  // Placement 3D par fixture : [{id,x,y,z,ry,rx,rz}] — position monde + orientation de montage
  if (pathname === '/api/fixtures/place3d' && method === 'POST') {
    const items = Array.isArray(parsed) ? parsed : (parsed.items || []);
    let n = 0;
    items.forEach(it => {
      const f = consoleData.fixtures.find(x => x.id === it.id);
      if (f) {
        f.p3 = { x:+it.x||0, y:+it.y||0, z:+it.z||0, ry:+it.ry||0, rx:+it.rx||0, rz:+it.rz||0 };
        n++;
      }
    });
    saveData(consoleData);
    return sendJSON({ ok: true, updated: n });
  }
  if (pathname.startsWith('/api/fixtures/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.fixtures = consoleData.fixtures.filter(f => f.id !== id);
    saveData(consoleData);
    rebuildMasterProtectionCacheServer();
    broadcastRefresh('fixtures');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/fixtures/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.fixtures.findIndex(f => f.id === id);
    if (idx >= 0) {
      consoleData.fixtures[idx] = { ...consoleData.fixtures[idx], ...parsed };
      saveData(consoleData);
      rebuildMasterProtectionCacheServer();
      broadcastRefresh('fixtures');
      return sendJSON(consoleData.fixtures[idx]);
    }
    return sendJSON({ error: 'Fixture introuvable' }, 404);
  }

  // ── FX (effets de mouvement) ──
  if (pathname === '/api/fx' && method === 'GET') {
    return sendJSON(consoleData.fx);
  }
  if (pathname === '/api/fx' && method === 'POST') {
    const fx = {
      id: Date.now(),
      name: parsed.name || 'FX ' + (consoleData.fx.length + 1),
      fixtureIds: parsed.fixtureIds || [],
      shape: parsed.shape || 'circle',
      speed: parsed.speed || 4,
      sizePan: parsed.sizePan !== undefined ? parsed.sizePan : 50,
      sizeTilt: parsed.sizeTilt !== undefined ? parsed.sizeTilt : 50,
      centerPan: parsed.centerPan !== undefined ? parsed.centerPan : 128,
      centerTilt: parsed.centerTilt !== undefined ? parsed.centerTilt : 128,
      phaseOffset: parsed.phaseOffset || 0,
      phaseMode: parsed.phaseMode || 'none',
      spreadTurns: parsed.spreadTurns || 1,
      xOffset: parsed.xOffset || 0,
      yOffset: parsed.yOffset || 0,
      fxType: parsed.fxType || 'move',       // move | color | dimmer
      colorA: parsed.colorA || '#ff2244',
      colorB: parsed.colorB || '#2244ff',
      createdAt: new Date().toISOString()
    };
    consoleData.fx.push(fx);
    saveData(consoleData);
    broadcastRefresh('fx');
    return sendJSON(fx, 201);
  }
  if (pathname.startsWith('/api/fx/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.fx = consoleData.fx.filter(f => f.id !== id);
    saveData(consoleData);
    broadcastRefresh('fx');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/fx/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.fx.findIndex(f => f.id === id);
    if (idx >= 0) {
      consoleData.fx[idx] = { ...consoleData.fx[idx], ...parsed };
      saveData(consoleData);
      broadcastRefresh('fx');
      return sendJSON(consoleData.fx[idx]);
    }
    return sendJSON({ error: 'FX introuvable' }, 404);
  }

  // ── OFL : Recherche de fixtures (100% local, aucun réseau) ──
  if (pathname === '/api/ofl/search' && method === 'GET') {
    const q = (query.q || '').toLowerCase().trim();
    if (!q || q.length < 2) return sendJSON({ results: [] });
    if (!oflIndex) return sendJSON({ results: [], error: 'Bibliothèque OFL non chargée (ofl-library.json manquant)' });

    const manus = oflLibrary.manufacturers || {};
    const results = [];
    for (const entry of oflIndex) {
      const mName = (manus[entry.manufacturerKey] && manus[entry.manufacturerKey].name) || entry.manufacturerKey;
      const hay = (entry.key + ' ' + mName + ' ' + entry.name).toLowerCase();
      if (hay.includes(q)) {
        results.push({ key: entry.key, name: entry.name, manufacturer: mName, manufacturerKey: entry.manufacturerKey });
        if (results.length >= 100) break;
      }
    }
    results.sort((a,b) => {
      const an = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bn = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      return an - bn || a.name.localeCompare(b.name);
    });
    return sendJSON({ results });
  }

  // ── OFL : Détail d'une fixture (modes disponibles) ──
  if (pathname === '/api/ofl/fixture' && method === 'GET') {
    const key = query.key;
    if (!key || !key.includes('/')) return sendJSON({ error: 'Clé invalide' }, 400);
    if (!oflLibrary) return sendJSON({ error: 'Bibliothèque OFL non chargée' }, 503);
    const def = oflLibrary.fixtures[key];
    if (!def) return sendJSON({ error: 'Fixture introuvable dans la bibliothèque locale' }, 404);
    const modes = (def.modes || []).map(m => ({
      name: m.name,
      shortName: m.shortName || m.name,
      channelCount: (m.channels || []).length
    }));
    return sendJSON({
      key, name: def.name, categories: def.categories || [],
      manufacturer: key.split('/')[0],
      modes
    });
  }

  // ── OFL : Résolution complète d'un mode (canaux typés) ──
  if (pathname === '/api/ofl/resolve' && method === 'GET') {
    const key = query.key;
    const modeName = query.mode;
    if (!key || !key.includes('/')) return sendJSON({ error: 'Clé invalide' }, 400);
    if (!oflLibrary) return sendJSON({ error: 'Bibliothèque OFL non chargée' }, 503);
    const def = oflLibrary.fixtures[key];
    if (!def) return sendJSON({ error: 'Fixture introuvable dans la bibliothèque locale' }, 404);
    const resolved = parseOFLMode(def, modeName);
    if (!resolved) return sendJSON({ error: 'Mode introuvable' }, 404);
    return sendJSON({
      key, name: def.name,
      manufacturer: key.split('/')[0],
      categories: def.categories || [],
      physical: def.physical || null,
      ...resolved
    });
  }

  // ── Import d'un patch ONYX (XML) ou d'une feuille de patch (CSV) ──
  // ONYX exporte son patch depuis Menu principal > Show Settings > Patch Tasks.
  // On analyse le fichier, on tente d'apparier chaque type de machine avec la
  // bibliothèque OFL et les profils, puis on RENVOIE UN APERÇU : rien n'est
  // patché tant que l'opérateur n'a pas validé. Un patch qui s'écrit tout seul
  // dans le show sans qu'on l'ait relu, c'est une soirée perdue.
  if (pathname === '/api/patch/analyse' && method === 'POST') {
    // Deux entrées possibles : un texte (XML/CSV) ou un fichier .OnyxShow
    // complet transmis en base64.
    const b64 = (parsed && parsed.fichier) || '';
    const texte = (parsed && parsed.contenu) || '';
    if (!b64 && !texte.trim()) return sendJSON({ error: 'Fichier vide' }, 400);
    try {
      const brut = b64
        ? lireOnyxShow(Buffer.from(b64, 'base64'))
        : (texte.trimStart().startsWith('<') ? lirePatchXml(texte) : lirePatchCsv(texte));
      if (!brut.length) {
        return sendJSON({ error: "Aucune machine reconnue dans ce fichier. Envoie-moi un extrait : le format d'export varie selon la version d'ONYX." }, 422);
      }
      deduireEmpreintes(brut);
      const lignes = brut.map((f, i) => {
        const app = apparierFixture(f);
        // Priorité : nombre de canaux du fichier > mode trouvé > écart déduit.
        const empreinte = f.footprint || app.footprintPropose || f.footprintDeduit || null;
        const source = f.footprint ? 'fichier'
                     : app.footprintPropose ? 'biblio'
                     : f.footprintDeduit ? 'ecart' : null;
        return { ...f, ligne: i + 1, ...app, empreinte, empreinteSource: source };
      });
      return sendJSON({
        source: b64 ? 'onyxshow' : (texte.trimStart().startsWith('<') ? 'xml' : 'csv'),
        total: lignes.length,
        apparies: lignes.filter(l => l.oflKey || l.profilId).length,
        fixtures: lignes
      });
    } catch (e) {
      return sendJSON({ error: 'Lecture impossible : ' + e.message }, 422);
    }
  }

  // ── OFL : Statut de la bibliothèque locale ──
  if (pathname === '/api/ofl/status' && method === 'GET') {
    return sendJSON({
      loaded: !!oflLibrary,
      fixtureCount: oflIndex ? oflIndex.length : 0,
      manufacturerCount: oflLibrary ? Object.keys(oflLibrary.manufacturers).length : 0
    });
  }

  // ── Groupes de fixtures ──
  // ── Profils de fixtures (gabarits réutilisables) ──
  if (pathname === '/api/profiles' && method === 'GET') {
    return sendJSON(consoleData.profiles);
  }
  if (pathname === '/api/profiles' && method === 'POST') {
    const nom = String(parsed.name || '').trim();
    if (!nom) return sendJSON({ error: 'Nom requis' }, 400);
    if (!Array.isArray(parsed.modes) || !parsed.modes.length) {
      return sendJSON({ error: 'Au moins un mode requis' }, 400);
    }
    for (const m of parsed.modes) {
      if (!Array.isArray(m.channels) || !m.channels.length) {
        return sendJSON({ error: `Mode « ${m.name || '?'} » sans canaux` }, 400);
      }
    }
    // Même nom → on remplace le mode existant plutôt que d'empiler les doublons.
    const existant = consoleData.profiles.find(
      p => !p.builtin && p.name.toLowerCase() === nom.toLowerCase()
    );
    if (existant) {
      parsed.modes.forEach(nouveau => {
        const i = existant.modes.findIndex(m => m.name === nouveau.name);
        if (i >= 0) existant.modes[i] = nouveau;
        else existant.modes.push(nouveau);
      });
      saveData(consoleData);
      broadcastRefresh('profiles');
      return sendJSON(existant, 200);
    }
    const profil = {
      id: Date.now(),
      name: nom,
      manufacturer: String(parsed.manufacturer || '').trim(),
      note: String(parsed.note || '').trim(),
      builtin: false,
      modes: parsed.modes,
      createdAt: new Date().toISOString()
    };
    consoleData.profiles.push(profil);
    saveData(consoleData);
    broadcastRefresh('profiles');
    return sendJSON(profil, 201);
  }
  if (pathname.startsWith('/api/profiles/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3], 10);
    const p = consoleData.profiles.find(x => x.id === id);
    if (!p) return sendJSON({ error: 'Profil introuvable' }, 404);
    if (p.builtin) return sendJSON({ error: 'Profil fourni avec la console — non modifiable' }, 403);
    if (parsed.name !== undefined)         p.name = String(parsed.name).trim() || p.name;
    if (parsed.manufacturer !== undefined) p.manufacturer = String(parsed.manufacturer).trim();
    if (parsed.note !== undefined)         p.note = String(parsed.note).trim();
    if (Array.isArray(parsed.modes) && parsed.modes.length) p.modes = parsed.modes;
    saveData(consoleData);
    broadcastRefresh('profiles');
    return sendJSON(p);
  }
  if (pathname.startsWith('/api/profiles/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3], 10);
    const i = consoleData.profiles.findIndex(x => x.id === id);
    if (i < 0) return sendJSON({ error: 'Profil introuvable' }, 404);
    if (consoleData.profiles[i].builtin) {
      return sendJSON({ error: 'Profil fourni avec la console — non supprimable' }, 403);
    }
    consoleData.profiles.splice(i, 1);
    saveData(consoleData);
    broadcastRefresh('profiles');
    return sendJSON({ ok: true });
  }

  if (pathname === '/api/groups' && method === 'GET') {
    return sendJSON(consoleData.groups);
  }
  if (pathname === '/api/groups' && method === 'POST') {
    const group = {
      id: Date.now(),
      name: parsed.name || 'Groupe ' + (consoleData.groups.length + 1),
      fixtureIds: parsed.fixtureIds || [],
      createdAt: new Date().toISOString()
    };
    consoleData.groups.push(group);
    saveData(consoleData);
    broadcastRefresh('groups');
    return sendJSON(group, 201);
  }
  if (pathname.startsWith('/api/groups/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.groups = consoleData.groups.filter(g => g.id !== id);
    saveData(consoleData);
    broadcastRefresh('groups');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/groups/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.groups.findIndex(g => g.id === id);
    if (idx >= 0) {
      consoleData.groups[idx] = { ...consoleData.groups[idx], ...parsed };
      saveData(consoleData);
      broadcastRefresh('groups');
      return sendJSON(consoleData.groups[idx]);
    }
    return sendJSON({ error: 'Groupe introuvable' }, 404);
  }

  // ── Univers ──
  if (pathname === '/api/universes' && method === 'GET') {
    proxyToOLA('/json/universe_info', 'GET', null, (err, data) => {
      if (err) return sendJSON({ universes: [{ id: 1, name: 'Univers 1' }] });
      try {
        const parsed = JSON.parse(data);
        // OLA renvoie des IDs 0-based → retraduit en 1-based pour la console
        if (Array.isArray(parsed.universes)) {
          parsed.universes = parsed.universes.map(u => ({ ...u, id: (typeof u.id === 'number' ? u.id - OLA_UNIVERSE_OFFSET : u.id) }));
        }
        return sendJSON(parsed);
      } catch (e) {
        return sendJSON({ universes: [{ id: 1, name: 'Univers 1' }] });
      }
    });
    return;
  }



  // ── Palettes (Intensité / Couleur / Position / Beam) ──
  if (pathname === '/api/palettes' && method === 'GET') {
    return sendJSON(consoleData.palettes);
  }
  if (pathname === '/api/palettes' && method === 'POST') {
    const palette = {
      id: Date.now(),
      name: parsed.name || 'Palette ' + (consoleData.palettes.length + 1),
      type: parsed.type || 'color',       // color | position | intensity | beam
      values: parsed.values || {},         // { role: valeur }
      createdAt: new Date().toISOString()
    };
    consoleData.palettes.push(palette);
    saveData(consoleData);
    broadcastRefresh('palettes');
    return sendJSON(palette, 201);
  }
  if (pathname.startsWith('/api/palettes/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.palettes = consoleData.palettes.filter(p => p.id !== id);
    saveData(consoleData);
    broadcastRefresh('palettes');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/palettes/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.palettes.findIndex(p => p.id === id);
    if (idx >= 0) {
      consoleData.palettes[idx] = { ...consoleData.palettes[idx], ...parsed };
      saveData(consoleData);
      broadcastRefresh('palettes');
      return sendJSON(consoleData.palettes[idx]);
    }
    return sendJSON({ error: 'Palette introuvable' }, 404);
  }

  // ── Executors (assignations) ──
  if (pathname === '/api/executors' && method === 'GET') {
    return sendJSON(consoleData.executors);
  }
  if (pathname === '/api/executors' && method === 'POST') {
    const exec = {
      id: Date.now(),
      page: parsed.page != null ? parsed.page : 0,
      slot: parsed.slot != null ? parsed.slot : 0,
      type: parsed.type === 'scene' ? 'scene' : 'cuelist',
      targetId: parsed.targetId,
      name: parsed.name || ''
    };
    // Remplace une éventuelle assignation existante sur la même case
    consoleData.executors = consoleData.executors.filter(e => !(e.page === exec.page && e.slot === exec.slot));
    consoleData.executors.push(exec);
    saveData(consoleData);
    broadcastRefresh('executors');
    return sendJSON(exec, 201);
  }
  if (pathname.startsWith('/api/executors/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.executors = consoleData.executors.filter(e => e.id !== id);
    delete executorRuntime[id];
    saveData(consoleData);
    broadcastRefresh('executors');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/executors/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.executors.findIndex(e => e.id === id);
    if (idx >= 0) {
      consoleData.executors[idx] = { ...consoleData.executors[idx], ...parsed };
      saveData(consoleData);
      broadcastRefresh('executors');
      return sendJSON(consoleData.executors[idx]);
    }
    return sendJSON({ error: 'Executor introuvable' }, 404);
  }

  // ── Positions : calibrations + génération de grille ──
  if (pathname === '/api/poscalib' && method === 'GET') {
    return sendJSON(consoleData.posCalib);
  }
  if (pathname === '/api/poscalib' && method === 'POST') {
    const calib = {
      id: Date.now(),
      name: parsed.name || 'Calibration ' + (consoleData.posCalib.length + 1),
      gx: Math.max(2, Math.min(4, parseInt(parsed.gx) || 2)),
      gy: Math.max(2, Math.min(4, parseInt(parsed.gy) || 2)),
      fixtureIds: Array.isArray(parsed.fixtureIds) ? parsed.fixtureIds : [],
      refs: [],
      createdAt: new Date().toISOString()
    };
    consoleData.posCalib.push(calib);
    saveData(consoleData);
    broadcastRefresh('poscalib');
    return sendJSON(calib, 201);
  }
  if (pathname.startsWith('/api/poscalib/') && pathname.endsWith('/capture') && method === 'POST') {
    const id = parseInt(pathname.split('/')[3]);
    const calib = consoleData.posCalib.find(c => c.id === id);
    if (!calib) return sendJSON({ error: 'Calibration introuvable' }, 404);
    const n = captureCalibPoint(calib, parseInt(parsed.gi) || 0, parseInt(parsed.gj) || 0);
    saveData(consoleData);
    broadcastRefresh('poscalib');
    return sendJSON({ ok: true, captured: n, calib });
  }
  if (pathname.startsWith('/api/poscalib/') && pathname.endsWith('/generate') && method === 'POST') {
    const id = parseInt(pathname.split('/')[3]);
    const calib = consoleData.posCalib.find(c => c.id === id);
    if (!calib) return sendJSON({ error: 'Calibration introuvable' }, 404);
    const need = calib.gx * calib.gy;
    const have = (calib.refs || []).filter(r => Object.keys(r.values || {}).length).length;
    if (have < need) return sendJSON({ error: 'Calibration incomplète : ' + have + '/' + need + ' points capturés' }, 400);
    const made = generatePositionPresets(calib, parsed.cols, parsed.rows, parsed.prefix, !!parsed.middleMode);
    saveData(consoleData);
    broadcastRefresh('palettes');
    return sendJSON({ ok: true, created: made.length, names: made.map(p => p.name) });
  }
  if (pathname.startsWith('/api/poscalib/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.posCalib.findIndex(c => c.id === id);
    if (idx < 0) return sendJSON({ error: 'Calibration introuvable' }, 404);
    consoleData.posCalib[idx] = { ...consoleData.posCalib[idx], ...parsed };
    saveData(consoleData);
    broadcastRefresh('poscalib');
    return sendJSON(consoleData.posCalib[idx]);
  }
  if (pathname.startsWith('/api/poscalib/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.posCalib = consoleData.posCalib.filter(c => c.id !== id);
    saveData(consoleData);
    broadcastRefresh('poscalib');
    return sendJSON({ ok: true });
  }

  // ── Matrices (pixel-mapping) ──
  if (pathname === '/api/matrices' && method === 'GET') {
    return sendJSON(consoleData.matrices);
  }
  if (pathname === '/api/matrices' && method === 'POST') {
    const cols = Math.max(1, Math.min(64, parseInt(parsed.cols) || 1));
    const rows = Math.max(1, Math.min(64, parseInt(parsed.rows) || 1));
    const matrix = {
      id: Date.now(),
      name: parsed.name || 'Matrice ' + (consoleData.matrices.length + 1),
      cols, rows,
      cells: Array.isArray(parsed.cells) ? parsed.cells.slice(0, cols*rows) : new Array(cols*rows).fill(null),
      outMode: parsed.outMode === 'artnet' ? 'artnet' : 'fixtures',
      artnetIp: parsed.artnetIp || '',
      artnetUniverse: parsed.artnetUniverse != null ? parsed.artnetUniverse : 0,
      artnetStart: parsed.artnetStart != null ? parsed.artnetStart : 1,
      createdAt: new Date().toISOString()
    };
    while (matrix.cells.length < cols*rows) matrix.cells.push(null);
    consoleData.matrices.push(matrix);
    saveData(consoleData);
    broadcastRefresh('matrices');
    return sendJSON(matrix, 201);
  }
  if (pathname.startsWith('/api/matrices/') && method === 'DELETE') {
    const id = parseInt(pathname.split('/')[3]);
    consoleData.matrices = consoleData.matrices.filter(m => m.id !== id);
    delete liveState.activeEffects.matrixFx[id];
    saveData(consoleData);
    broadcastRefresh('matrices');
    return sendJSON({ ok: true });
  }
  if (pathname.startsWith('/api/matrices/') && method === 'PUT') {
    const id = parseInt(pathname.split('/')[3]);
    const idx = consoleData.matrices.findIndex(m => m.id === id);
    if (idx >= 0) {
      consoleData.matrices[idx] = { ...consoleData.matrices[idx], ...parsed };
      saveData(consoleData);
      broadcastRefresh('matrices');
      return sendJSON(consoleData.matrices[idx]);
    }
    return sendJSON({ error: 'Matrice introuvable' }, 404);
  }

  // ── Télémétrie système (santé du Raspberry Pi) ──
  if (pathname === '/api/system' && method === 'GET') {
    const mt = os.totalmem(), mf = os.freemem();
    const base = {
      hostname: os.hostname(),
      platform: os.platform() + ' ' + os.arch(),
      uptime: os.uptime(),
      serverUptime: Math.round(process.uptime()),
      load: os.loadavg(),
      cpuPct: cpuUsagePctServer(),
      cpuCount: os.cpus().length,
      cpuModel: (os.cpus()[0] || {}).model || '',
      tempC: readCpuTempServer(),
      mem: { total: mt, free: mf, used: mt - mf, pct: mt ? Math.round((mt - mf) / mt * 100) : 0 },
      procMemMB: Math.round(process.memoryUsage().rss / 1048576),
      nodeVersion: process.version,
      wsClients: wsClients.size,
      olaReachable,
      display: { enabled: displayEnabled(), running: !!dispProc, error: dispError },
      access: { port: PORT, port80: port80Ok, mdns: os.hostname() + '.local' },
      version: infosVersion()
    };
    diskInfoServer(disk => {
      throttledInfoServer(thr => sendJSON({ ...base, disk, throttled: thr, throttledError: thr == null ? throttledLastError : null }));
    });
    return;
  }

  // ── Version de l'application ──
  // Recalculée à la demande : après une mise à jour de fichier sans
  // redémarrage, on veut voir la nouvelle empreinte, pas celle du démarrage.
  if (pathname === '/api/version' && method === 'GET') {
    versionInfo = null;
    return sendJSON(infosVersion());
  }

  // ── Alimentation / redémarrage ──
  if (pathname === '/api/system/power' && method === 'POST') {
    const CMDS = {
      shutdown:       { args: ['shutdown','-h','now'],                       label: 'Extinction du Pi' },
      reboot:         { args: ['reboot'],                                    label: 'Redémarrage du Pi' },
      restartConsole: { args: ['systemctl','restart','ola-dmx-console'],     label: 'Redémarrage de la console' },
      restartOla:     { args: ['systemctl','restart','olad'],                label: 'Redémarrage d\'OLA' }
    };
    const act = CMDS[parsed.action];
    if (!act) return sendJSON({ error: 'Action inconnue' }, 400);
    // Vérifie d'abord que sudo est utilisable sans mot de passe (sinon retour explicite)
    exec('sudo -n true', { timeout: 3000 }, (err) => {
      if (err) {
        return sendJSON({ error: 'sudo sans mot de passe indisponible',
          hint: "Ajoute une règle sudoers pour l'utilisateur du service (ex. via visudo) autorisant shutdown/reboot/systemctl." }, 403);
      }
      console.log('[Système]', act.label, '— demandé par', clientIp);
      sendJSON({ ok: true, action: parsed.action, label: act.label });
      // On répond AVANT d'exécuter (la commande coupe le serveur)
      setTimeout(() => {
        execFile('sudo', act.args, (e) => { if (e) console.error('[Système] Échec:', act.label, e.message); });
      }, 700);
    });
    return;
  }

  // ── Nom réseau (.local via Avahi) ──
  if (pathname === '/api/system/hostname' && method === 'POST') {
    const name = String(parsed.name || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) {
      return sendJSON({ error: 'Nom invalide (lettres, chiffres et tirets, sans espace)' }, 400);
    }
    exec('sudo -n true', { timeout: 3000 }, (err) => {
      if (err) return sendJSON({ error: 'sudo sans mot de passe indisponible' }, 403);
      // Deux appels execFile enchaînés plutôt qu'un « && » dans un shell.
      execFile('sudo', ['hostnamectl','set-hostname', name], { timeout: 15000 }, (e2) => {
        if (e2) return sendJSON({ error: 'Échec : ' + e2.message }, 500);
        execFile('sudo', ['systemctl','restart','avahi-daemon'], { timeout: 15000 }, (e3) => {
          // Le nom est déjà changé : un échec du redémarrage d'Avahi n'est pas
          // bloquant, il retarde seulement la prise en compte du .local.
          if (e3) console.warn('[Réseau] Avahi non redémarré :', e3.message);
          console.log('[Réseau] Nom changé en', name);
          sendJSON({ ok: true, mdns: name + '.local' });
        });
      });
    });
    return;
  }

  // ── Réglages généraux ──
  if (pathname === '/api/settings' && method === 'GET') {
    return sendJSON(consoleData.settings || {});
  }
  if (pathname === '/api/settings' && method === 'POST') {
    const before = JSON.stringify(consoleData.settings.display || {});
    const prevDisplay = consoleData.settings.display || {};
    consoleData.settings = { ...(consoleData.settings||{}), ...parsed };
    // Fusion (et non remplacement) des réglages d'écran : garder le brochage
    if (parsed.display) consoleData.settings.display = { ...prevDisplay, ...parsed.display };
    // Pages masquées : on filtre sur la liste connue et on refuse de tout
    // masquer — sinon l'interface devient inutilisable après un rechargement.
    if (parsed.hiddenPages !== undefined) {
      const PAGES = ['faders','banks','cuelist','programmer','patch','playback','executors','matrix','viz3d'];
      const h = Array.isArray(parsed.hiddenPages)
        ? parsed.hiddenPages.filter(p => PAGES.includes(p)) : [];
      consoleData.settings.hiddenPages = (h.length >= PAGES.length) ? [] : h;
    }
    if (parsed.sceneKeysEnabled !== undefined)
      consoleData.settings.sceneKeysEnabled = !!parsed.sceneKeysEnabled;
    if (consoleData.settings.highlightShutter != null)
      consoleData.settings.highlightShutter = Math.max(0, Math.min(255, +consoleData.settings.highlightShutter));
    saveData(consoleData);
    // Relance l'afficheur si l'activation OU le brochage a changé
    if (JSON.stringify(consoleData.settings.display || {}) !== before) applyDisplaySetting();
    return sendJSON(consoleData.settings);
  }

  // ── Export du show complet (téléchargement JSON) ──
  if (pathname === '/api/export' && method === 'GET') {
    const stamp = new Date().toISOString().slice(0,19).replace(/[:T]/g,'-');
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="dmx-show-${stamp}.json"`
    });
    // Le fichier de show circule (clé USB, e-mail) : on en retire l'empreinte
    // du mot de passe, qui n'a rien à y faire.
    const exporte = { ...consoleData };
    if (exporte.settings) {
      exporte.settings = { ...exporte.settings };
      delete exporte.settings.auth;
    }
    res.end(JSON.stringify(exporte, null, 2));
    return;
  }

  // ── Import du show complet (remplace toutes les données) ──
  if (pathname === '/api/import' && method === 'POST') {
    if (!parsed || typeof parsed !== 'object') return sendJSON({ error: 'JSON invalide' }, 400);
    // Validation minimale de structure
    const required = ['scenes','chases','cuelists','fixtures'];
    for (const k of required) {
      if (parsed[k] !== undefined && !Array.isArray(parsed[k])) {
        return sendJSON({ error: `Champ "${k}" invalide (doit être un tableau)` }, 400);
      }
    }
    // Point de retour avant d'écraser le show courant
    flushSave();
    snapshotShow();
    // Les réglages de la console (mot de passe, salle, écran) et les objets
    // liés au matériel ne font pas partie du show importé : les reconstruire
    // à vide déconnecterait l'opérateur et viderait ses exécuteurs.
    consoleData = {
      scenes:    parsed.scenes    || [],
      chases:    parsed.chases    || [],
      cuelists:  parsed.cuelists  || [],
      fixtures:  parsed.fixtures  || [],
      fx:        parsed.fx        || [],
      groups:    parsed.groups    || [],
      palettes:  parsed.palettes  || [],
      universes: parsed.universes || [1],
      settings:  consoleData.settings || {},
      executors: Array.isArray(parsed.executors) ? parsed.executors : (consoleData.executors || []),
      matrices:  Array.isArray(parsed.matrices)  ? parsed.matrices  : (consoleData.matrices  || []),
      posCalib:  Array.isArray(parsed.posCalib)  ? parsed.posCalib  : (consoleData.posCalib  || [])
    };
    saveData(consoleData);
    rebuildMasterProtectionCacheServer();
    ['scenes','chases','cuelists','fixtures','fx','groups','palettes'].forEach(w => broadcastRefresh(w));
    return sendJSON({ ok: true, counts: {
      scenes: consoleData.scenes.length, chases: consoleData.chases.length,
      cuelists: consoleData.cuelists.length, fixtures: consoleData.fixtures.length,
      fx: consoleData.fx.length, groups: consoleData.groups.length, palettes: consoleData.palettes.length
    }});
  }

  // ── API Réseau ─────────────────────────────────────────────────────────────

  // Statut complet (mode, interfaces, configs)
  if (pathname === '/api/network/status' && method === 'GET') {
    return sendJSON({
      mode:       isApActive() ? 'ap' : 'client',
      autoAP:     networkState.autoAP,
      interfaces: getNetworkInterfaces(),
      apConfig:   { ssid: networkState.apConfig.ssid, pass: networkState.apConfig.pass, ip: networkState.apConfig.ip },
      wifiConfig: { ssid: networkState.wifiConfig.ssid }, // on ne renvoie jamais le mot de passe client
      apAvailable: fs.existsSync(NETWORK_SCRIPT),
      sudoReady:  sudoReady()
    });
  }

  // Changer de mode (ap | client)
  if (pathname === '/api/network/set-mode' && method === 'POST') {
    const newMode = parsed.mode;
    if (newMode !== 'ap' && newMode !== 'client') return sendJSON({ error: 'Mode invalide' }, 400);
    const currentlyAP = isApActive();
    if ((newMode==='ap' && currentlyAP) || (newMode==='client' && !currentlyAP)) {
      networkState.mode = newMode; saveNetworkState(networkState);
      return sendJSON({ ok:true, mode:newMode, message:'Déjà dans ce mode' });
    }
    runNetworkScript(newMode, null, (err, out) => {
      if (err) return sendJSON({ error: 'Échec: '+err.message, detail:out }, 500);
      networkState.mode = newMode; saveNetworkState(networkState);
      return sendJSON({ ok:true, mode:newMode });
    });
    return;
  }

  // Toggle auto-AP
  if (pathname === '/api/network/auto-ap' && method === 'POST') {
    networkState.autoAP = !!parsed.enabled;
    saveNetworkState(networkState);
    return sendJSON({ ok:true, autoAP: networkState.autoAP });
  }

  // Modifier la config AP (SSID + mot de passe) et redémarrer si actif
  if (pathname === '/api/network/ap-config' && method === 'POST') {
    const ssid = (parsed.ssid || '').trim();
    const pass = (parsed.pass || '').trim();
    if (!ssid) return sendJSON({ error:'SSID requis' }, 400);
    if (pass && pass.length < 8) return sendJSON({ error:'Mot de passe : 8 caractères minimum' }, 400);
    // Mettre à jour la config en mémoire et sur disque
    networkState.apConfig.ssid = ssid;
    if (pass) networkState.apConfig.pass = pass;
    saveNetworkState(networkState);
    writeApConfigEnv();
    // Si le mode AP est actif, relancer avec la nouvelle config
    if (isApActive()) {
      // D'abord couper, puis relancer avec nouvelle config
      runNetworkScript('client', null, (err1) => {
        setTimeout(() => {
          runNetworkScript('ap', networkState.apConfig, (err2, out) => {
            if (err2) return sendJSON({ error: 'Config sauvegardée mais redémarrage AP échoué: '+err2.message }, 500);
            return sendJSON({ ok:true, ssid, restarted:true });
          });
        }, 2000);
      });
      return;
    }
    return sendJSON({ ok:true, ssid, restarted:false });
  }

  // Scanner les réseaux WiFi disponibles
  if (pathname === '/api/network/wifi-scan' && method === 'GET') {
    exec('sudo iwlist wlan0 scan 2>/dev/null', { timeout:12000 }, (err, stdout) => {
      if (err) {
        // Fallback : nmcli si disponible
        exec('nmcli -t -f SSID,SIGNAL,SECURITY dev wifi list 2>/dev/null', { timeout:8000 }, (e2, out2) => {
          if (e2) return sendJSON({ networks:[], error:'Scan indisponible' });
          const networks = [];
          const seen = new Set();
          for (const line of out2.split('\n')) {
            const parts = line.split(':');
            if (parts.length < 3) continue;
            const ssid = parts[0].trim();
            if (!ssid || seen.has(ssid)) continue;
            seen.add(ssid);
            networks.push({ ssid, signal: parseInt(parts[1])||0, secured: parts[2]!=='--' });
          }
          networks.sort((a,b)=>b.signal-a.signal);
          return sendJSON({ networks });
        });
        return;
      }
      // Parser iwlist
      const networks = [];
      const seen = new Set();
      const cells = stdout.split('Cell ');
      for (const cell of cells.slice(1)) {
        const ssidM   = cell.match(/ESSID:"([^"]*)"/);
        const signalM = cell.match(/Signal level[=:](-?\d+)/);
        const wpaM    = cell.match(/WPA|WPA2|WEP/);
        const ssid = ssidM ? ssidM[1] : null;
        if (!ssid || seen.has(ssid)) continue;
        seen.add(ssid);
        const sigRaw  = signalM ? parseInt(signalM[1]) : -80;
        const signal  = Math.max(0, Math.min(100, Math.round((sigRaw + 100) * 2)));
        networks.push({ ssid, signal, secured: !!wpaM });
      }
      networks.sort((a,b)=>b.signal-a.signal);
      return sendJSON({ networks });
    });
    return;
  }

  // Connecter à un réseau WiFi (mode client)
  if (pathname === '/api/network/wifi-connect' && method === 'POST') {
    const ssid = String(parsed.ssid || '').trim();
    const pass = String(parsed.pass || '');
    if (!ssid) return sendJSON({ error:'SSID requis' }, 400);
    // 802.11 : le SSID fait au plus 32 octets, la passphrase WPA au plus 63.
    if (Buffer.byteLength(ssid) > 32)  return sendJSON({ error:'SSID trop long (32 octets maximum)' }, 400);
    if (Buffer.byteLength(pass) > 63)  return sendJSON({ error:'Mot de passe trop long (63 octets maximum)' }, 400);
    networkState.wifiConfig = { ssid, pass };
    saveNetworkState(networkState);

    // Utilise nmcli si dispo, sinon wpa_supplicant
    const useNm = (() => { try { execSync('which nmcli', {timeout:1000}); return true; } catch(e) { return false; } })();

    if (useNm) {
      // execFile passe les arguments directement à nmcli, sans shell intermédiaire :
      // un SSID contenant "; rm -rf / ;" est traité comme un simple nom de réseau.
      const args = ['nmcli','dev','wifi','connect', ssid];
      if (pass) args.push('password', pass);
      args.push('ifname','wlan0');
      execFile('sudo', args, { timeout:25000 }, (err, out, errOut) => {
        if (err) return sendJSON({ error: 'Connexion échouée: '+err.message+' — '+((out||'')+(errOut||'')) }, 500);
        return sendJSON({ ok:true, ssid });
      });
    } else {
      // wpa_supplicant — écrire wpa_supplicant.conf
      // Les valeurs vont dans un fichier de configuration à guillemets : on
      // neutralise backslash et guillemet, et on refuse tout saut de ligne
      // (qui permettrait d'injecter des directives wpa_supplicant arbitraires).
      if (/[\r\n]/.test(ssid) || /[\r\n]/.test(pass)) {
        return sendJSON({ error:'SSID ou mot de passe invalide (saut de ligne interdit)' }, 400);
      }
      const escConf = v => String(v||'').replace(/\\/g,'\\\\').replace(/"/g,'\\"');
      const cfg = `ctrl_interface=DIR=/var/run/wpa_supplicant GROUP=netdev
update_config=1
country=CA

network={
  ssid="${escConf(ssid)}"
  ${pass?`psk="${escConf(pass)}"`:'key_mgmt=NONE'}
}
`;
      try {
        fs.writeFileSync('/etc/wpa_supplicant/wpa_supplicant.conf', cfg, 'utf8');
        exec('sudo wpa_cli -i wlan0 reconfigure', { timeout:10000 }, (err) => {
          if (err) return sendJSON({ error:'Reconfiguration échouée: '+err.message }, 500);
          return sendJSON({ ok:true, ssid });
        });
      } catch(e) { return sendJSON({ error:'Impossible d\'écrire wpa_supplicant.conf: '+e.message }, 500); }
    }
    return;
  }

  sendJSON({ error: 'Route inconnue' }, 404);
}

// ── Upgrade HTTP -> WebSocket (temps réel multi-appareils) ──
server.on('upgrade', (req, socket, head) => {
  acceptWebSocket(req, socket, head);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n✗ Port ${PORT} déjà utilisé. Lance: sudo fuser -k ${PORT}/tcp\n`);
  } else {
    console.error('Erreur serveur:', err.message);
  }
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  const ifaces = getNetworkInterfaces();
  console.log(`\n╔══════════════════════════════════════╗`);
  console.log(`║   OLA DMX Console — Serveur actif    ║`);
  ifaces.forEach(i => console.log(`║   http://${i.ip}:${PORT}`.padEnd(41) + '║'));
  console.log(`║   OLA cible: ${OLA_HOST}:${OLA_PORT}         ║`);
  console.log(`╚══════════════════════════════════════╝\n`);
  startRenderLoop();
  startPort80();

  // La boucle de rendu ne sort que les univers modifiés : sans ce rappel, les
  // valeurs restaurées après une coupure resteraient en mémoire sans jamais
  // partir vers OLA — les machines resteraient éteintes. On réémet plusieurs
  // fois car OLA met quelques secondes à répondre après un démarrage du Pi.
  [1500, 4000, 9000].forEach(ms => {
    const t = setTimeout(() => { for (let u = 1; u <= 4; u++) dirtyUniverses.add(u); }, ms);
    if (t.unref) t.unref();
  });
});

// ── Écoute aussi le port 80 pour se passer du « :8080 » dans l'adresse ──
// Les ports < 1024 exigent une autorisation : si elle manque, on continue
// simplement sur 8080 sans jamais faire échouer le démarrage.
let port80Server = null, port80Ok = false;
function startPort80() {
  if (PORT === 80) { port80Ok = true; return; }
  try {
    port80Server = http.createServer((req, res) => server.emit('request', req, res));
    port80Server.on('upgrade', (req, socket, head) => acceptWebSocket(req, socket, head));
    port80Server.on('error', (err) => {
      port80Ok = false;
      if (err.code === 'EACCES') {
        console.log(`[Port 80] Non autorisé — accès via :${PORT} uniquement.`);
        console.log(`[Port 80] Pour l'activer : sudo setcap 'cap_net_bind_service=+ep' $(readlink -f $(which node))`);
      } else if (err.code === 'EADDRINUSE') {
        console.log('[Port 80] Déjà utilisé par un autre service (serveur web ?).');
      } else {
        console.log('[Port 80] Indisponible :', err.message);
      }
      try { port80Server.close(); } catch(e){}
      port80Server = null;
    });
    port80Server.listen(80, '0.0.0.0', () => {
      port80Ok = true;
      const h = os.hostname();
      console.log(`[Port 80] Actif — accès sans port, ex. http://${h}.local`);
    });
  } catch (e) {
    port80Ok = false;
  }
}
