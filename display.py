#!/usr/bin/env python3
# ═══════════════════════════════════════════════════════════════════════════
#  OLA DMX Console — Afficheur d'état ST7735S (160x80 SPI)
#
#  Piloté par server.js : reçoit une ligne JSON par mise à jour sur stdin.
#  Aucun serveur graphique requis — écriture SPI directe (charge négligeable).
#
#  Dépendances (sur le Pi) :
#     sudo apt install -y python3-pip libopenjp2-7
#     pip3 install --break-system-packages luma.lcd pillow
#
#  Câblage officiel Waveshare 0.96inch LCD Module (broches physiques du Pi) :
#     VCC→3.3V (p17)   GND→GND (p20)    DIN→GPIO10/MOSI (p19)
#     CLK→GPIO11 (p23) CS→GPIO8/CE0 (p24)
#     DC→GPIO25 (p22)  RST→GPIO27 (p13) BL→GPIO18 (p12)
#  Rotation 0 = lecture avec les câbles vers le haut.
#  Ajustable par variables d'environnement, ou depuis ⚙️ Réglages.
# ═══════════════════════════════════════════════════════════════════════════
import sys, os, json, time

def env_int(name, default):
    try: return int(os.environ.get(name, default))
    except (TypeError, ValueError): return default

# ─── Configuration (surchargeable par variables d'environnement) ───
W        = env_int('DISP_W', 160)
H        = env_int('DISP_H', 80)
ROTATE   = env_int('DISP_ROTATE', 0)     # 0 = câbles vers le haut (paysage 160x80)
H_OFFSET = env_int('DISP_H_OFFSET', 1)   # décalages propres au module 160x80
V_OFFSET = env_int('DISP_V_OFFSET', 26)
# Valeurs par défaut = brochage officiel Waveshare 0.96inch LCD Module
GPIO_DC  = env_int('DISP_DC', 25)   # broche physique 22
GPIO_RST = env_int('DISP_RST', 27)  # broche physique 13
GPIO_BL  = env_int('DISP_BL', 18)   # broche physique 12  (-1 si BL câblé sur 3.3V)
INVERSE  = env_int('DISP_INVERSE', 1)   # 1 = inversion des couleurs (requis sur bien des 160x80)
SPI_PORT = env_int('DISP_SPI_PORT', 0)
SPI_DEV  = env_int('DISP_SPI_DEV', 0)
SPEED    = env_int('DISP_SPEED', 16000000)

try:
    from luma.core.interface.serial import spi
    from luma.lcd.device import st7735
    from PIL import Image, ImageDraw, ImageFont
except ImportError as e:
    sys.stderr.write("DISPLAY_MISSING_DEPS: %s\n" % e)
    sys.stderr.write("Installe : pip3 install --break-system-packages luma.lcd pillow\n")
    sys.exit(2)

# L'API de luma.lcd varie selon les versions pour le rétroéclairage :
# on tente plusieurs constructions jusqu'à ce que l'une aboutisse.
def build_device():
    import importlib
    base = dict(width=W, height=H, rotate=ROTATE,
                h_offset=H_OFFSET, v_offset=V_OFFSET, bgr=True)
    if INVERSE:
        base['inverse'] = True
    gpio_mod = None
    for mod in ('RPi.GPIO', 'rpi_lgpio'):
        try:
            gpio_mod = importlib.import_module(mod); break
        except Exception:
            continue

    attempts = []
    # 1) Rétroéclairage piloté, avec objet GPIO explicite (ce que luma exige souvent)
    if GPIO_BL >= 0 and gpio_mod is not None:
        attempts.append(("BL GPIO%d + objet GPIO" % GPIO_BL,
                         dict(base, gpio=gpio_mod, gpio_LIGHT=GPIO_BL, active_low=False)))
    # 2) Rétroéclairage désactivé explicitement (BL câblé sur 3.3V) — le plus fiable
    attempts.append(("sans pilotage du retroeclairage", dict(base, gpio_LIGHT=None)))
    # 3) Objet GPIO fourni, sans broche de rétroéclairage
    if gpio_mod is not None:
        attempts.append(("objet GPIO seul", dict(base, gpio=gpio_mod, gpio_LIGHT=None)))
    # 4) Construction brute (valeurs par défaut de luma)
    attempts.append(("defauts luma", base))
    # 5) Sans le paramètre inverse (versions de luma qui ne le connaissent pas)
    if 'inverse' in base:
        noinv = {k: v for k, v in base.items() if k != 'inverse'}
        attempts.append(("sans parametre inverse", noinv))

    errors = []
    for label, kw in attempts:
        try:
            dev = st7735(serial, **kw)
            sys.stderr.write("DISPLAY_MODE_OK: %s\n" % label)
            return dev
        except Exception as e:
            errors.append("%s -> %s" % (label, e))
    raise RuntimeError(" | ".join(errors))

# Pré-réservation des broches avec une valeur initiale explicite.
# Indispensable avec le RPi.GPIO basé sur lgpio (Bookworm) : son setup() lit la
# broche avant de la réserver, ce qui provoque 'GPIO not allocated'. Fournir
# initial= contourne cette lecture.
try:
    import RPi.GPIO as _G
    _G.setwarnings(False)
    _G.setmode(_G.BCM)
    for _p in (GPIO_DC, GPIO_RST, GPIO_BL):
        if _p is not None and _p >= 0:
            try: _G.setup(_p, _G.OUT, initial=_G.LOW)
            except Exception: pass
except Exception:
    pass

try:
    serial = spi(port=SPI_PORT, device=SPI_DEV, gpio_DC=GPIO_DC, gpio_RST=GPIO_RST,
                 bus_speed_hz=SPEED)
    device = build_device()
    try:
        device.backlight(True)
    except Exception:
        pass          # rétroéclairage câblé en dur : sans importance
except Exception as e:
    msg = str(e)
    if 'not allocated' in msg:
        # Cause classique sur Bookworm : le shim rpi-lgpio remplace RPi.GPIO et
        # son setup() lit la broche avant de la reserver -> lgpio refuse.
        sys.stderr.write("DISPLAY_INIT_FAILED: rpi-lgpio incompatible avec luma "
                         "(sudo apt remove python3-rpi-lgpio && sudo apt install python3-rpi.gpio)\n")
    else:
        sys.stderr.write("DISPLAY_INIT_FAILED: %s\n" % msg)
    sys.exit(3)

# ─── Polices ───
_FONT_CACHE = {}
def font(size, bold=False):
    # Mise en cache : render() tourne une fois par seconde, recharger un TTF
    # a chaque appel serait du gaspillage pur.
    key = (size, bold)
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    paths = ["/usr/share/fonts/truetype/dejavu/DejaVuSans%s.ttf" % ("-Bold" if bold else ""),
             "/usr/share/fonts/truetype/liberation/LiberationSans%s.ttf" % ("-Bold" if bold else "")]
    f = None
    for p in paths:
        if os.path.exists(p):
            try:
                f = ImageFont.truetype(p, size); break
            except Exception: pass
    if f is None:
        f = ImageFont.load_default()
    _FONT_CACHE[key] = f
    return f

F_BIG   = font(15, True)
F_MED   = font(11, True)
F_SMALL = font(9)
F_TINY  = font(8)

CYAN=(41,199,214); GREEN=(58,208,122); ORANGE=(255,176,46)
RED=(255,68,68); WHITE=(232,236,241); GREY=(120,132,148); DARK=(28,34,46)
YELLOW=(255,214,10)

def draw_bolt(d, x, y, col=YELLOW):
    """Petit éclair, boîte ~7x12, coin haut-gauche en (x, y)."""
    pts = [(x+4, y), (x, y+7), (x+3, y+7), (x+1, y+12),
           (x+7, y+4), (x+4, y+4), (x+6, y)]
    d.polygon(pts, fill=col)

def bar(d, x, y, w, h, pct, color):
    d.rectangle([x, y, x+w, y+h], fill=DARK)
    fill = int(max(0, min(100, pct)) / 100.0 * w)
    if fill > 0:
        d.rectangle([x, y, x+fill, y+h], fill=color)

def lvl_color(pct, warn=75, crit=90):
    return RED if pct >= crit else (ORANGE if pct >= warn else GREEN)

def render_portrait(s):
    """Mise en page verticale (câbles vers le haut) — 80 x 160."""
    W_, H_ = device.width, device.height
    img = Image.new('RGB', (W_, H_), 'black')
    d = ImageDraw.Draw(img)

    if s.get('alert'):
        d.rectangle([0, 0, W_, H_], fill=(90, 0, 0))
        d.text((4, 8), "ALERTE", font=F_MED, fill=WHITE)
        txt = str(s.get('alert'))
        y = 30
        for i in range(0, min(len(txt), 60), 12):
            d.text((4, y), txt[i:i+12], font=F_SMALL, fill=WHITE); y += 12
        d.text((4, H_-14), s.get('ip', ''), font=F_TINY, fill=(255, 200, 200))
        device.display(img)
        return

    # Bandeau réseau (alterne si plusieurs interfaces sont actives)
    ip, mode, idx, nb = iface_courante(s)
    mode_col = ORANGE if mode == 'AP' else (GREEN if mode == 'WIFI' else CYAN)
    d.rectangle([0, 0, W_, 26], fill=DARK)
    d.text((3, 2), mode, font=F_MED, fill=mode_col)
    if nb > 1:
        px = 5 + int(text_w(d, mode, F_MED))
        for i in range(nb):
            plein = (i == idx)
            d.ellipse([px, 5, px + 4, 9], fill=mode_col if plein else None,
                      outline=mode_col if not plein else None)
            px += 7
    d.text((3, 14), ip or 'hors ligne', font=F_SMALL, fill=WHITE)

    # Jauges
    cpu = s.get('cpu', 0); mem = s.get('mem', 0); temp = s.get('temp')
    d.text((3, 32), "CPU %d%%" % cpu, font=F_SMALL, fill=GREY)
    bar(d, 3, 44, W_-6, 8, cpu, lvl_color(cpu, 75, 90))
    d.text((3, 58), "MEM %d%%" % mem, font=F_SMALL, fill=GREY)
    bar(d, 3, 70, W_-6, 8, mem, lvl_color(mem, 80, 92))
    if temp is not None:
        tc = RED if temp >= 75 else (ORANGE if temp >= 65 else GREEN)
        d.text((3, 84), "%d°C" % temp, font=F_MED, fill=tc)

    # OLA + master / blackout
    ola_ok = s.get('ola', False)
    d.text((3, 102), "OLA", font=F_SMALL, fill=GREY)
    d.text((30, 102), "OK" if ola_ok else "HS", font=F_SMALL, fill=GREEN if ola_ok else RED)
    if s.get('blackout'):
        d.rectangle([3, 116, W_-3, 130], fill=RED)
        d.text((7, 118), "BLACKOUT", font=F_SMALL, fill=WHITE)
    else:
        _gm = s.get('master', 100)
        d.text((3, 116), "Master %d%%" % _gm, font=F_SMALL,
               fill=WHITE if _gm >= 100 else ORANGE)

    # Cue
    d.rectangle([0, H_-26, W_, H_], fill=DARK)
    cue = s.get('cue')
    if cue:
        d.text((3, H_-24), cue[:13], font=F_TINY, fill=CYAN)
        if len(cue) > 13:
            d.text((3, H_-14), cue[13:26], font=F_TINY, fill=CYAN)
    else:
        d.text((3, H_-18), "Aucun cue", font=F_SMALL, fill=GREY)
    device.display(img)

def fit_font(d, txt, max_w, sizes=(24, 22, 20, 18, 16, 14, 12, 10)):
    """Plus grande police pour laquelle le texte tient dans max_w.
    Une IP courte (10.0.0.5) s'affiche donc plus gros qu'une longue
    (192.168.100.101), au lieu d'imposer une taille unique calee sur le pire cas."""
    for s in sizes:
        f = font(s, True)
        if text_w(d, txt, f) <= max_w:
            return f
    return font(sizes[-1], True)

# ── Alternance entre interfaces ────────────────────────────────────────────
# Le Pi peut diffuser son point d'acces ET etre branche en Ethernet, ou etre en
# WiFi + Ethernet. Une seule adresse affichee, c'est l'autre moitie des gens
# qui ne peut pas se connecter. On fait donc defiler les adresses, une toutes
# les CYCLE_S secondes. Une seule interface : rien ne change, pas de
# clignotement inutile.
CYCLE_S = 4
_cycle = {'idx': 0, 't': 0.0}

def iface_courante(s):
    """Retourne (ip, mode, position, total) pour l'image en cours."""
    lst = s.get('ifaces') or []
    # Repli sur les champs simples si le serveur est plus ancien que ce script.
    if not lst:
        return s.get('ip'), s.get('netMode', '?'), 0, 1
    n = len(lst)
    if n > 1:
        maintenant = time.time()
        if _cycle['t'] == 0.0:
            # Premiere image : on demarre sur l'interface prioritaire, sans
            # sauter directement a la suivante.
            _cycle['t'] = maintenant
        elif maintenant - _cycle['t'] >= CYCLE_S:
            _cycle['t'] = maintenant
            _cycle['idx'] += 1
    idx = _cycle['idx'] % n
    cur = lst[idx]
    return cur.get('ip'), cur.get('mode', '?'), idx, n


def render_landscape(s):
    """Mise en page horizontale 160x80.

    L'ecran est sur le Pi, pas dans le champ de vision de l'operateur : on ne
    le consulte pas pendant le show mais en arrivant devant la machine. La
    question posee est donc « quelle adresse, et est-ce que ca tourne ? ».
    L'adresse occupe en consequence le tiers central, en grand ; l'etat systeme
    tient sur une ligne, et les jauges se reduisent a deux filets discrets.
    """
    W_, H_ = device.width, device.height
    img = Image.new('RGB', (W_, H_), 'black')
    d = ImageDraw.Draw(img)

    # ── Bandeau : mode reseau + navigateurs connectes ──
    ip, mode, idx, nb = iface_courante(s)
    mode_col = ORANGE if mode == 'AP' else (GREEN if mode == 'WIFI' else CYAN)
    mw = int(text_w(d, mode, F_MED)) + 9
    d.rectangle([2, 2, 2 + mw, 15], fill=mode_col)
    d.text((6, 3), mode, font=F_MED, fill=(0, 0, 0))

    # Plusieurs interfaces : petites pastilles pour dire « ce n'est pas la
    # seule adresse, attends deux secondes et tu verras l'autre ».
    if nb > 1:
        px = 6 + mw
        for i in range(nb):
            plein = (i == idx)
            d.ellipse([px, 7, px + 4, 11],
                      fill=mode_col if plein else None,
                      outline=mode_col if not plein else None)
            px += 7

    # Compteur de clients : dit d'un coup d'oeil si la tablette est bien
    # connectee — la premiere chose qu'on verifie quand l'interface ne repond pas.
    cl = s.get('clients', 0)
    ctxt = "%d●" % cl
    d.text((W_ - 3 - text_w(d, ctxt, F_SMALL), 4), ctxt,
           font=F_SMALL, fill=GREEN if cl else GREY)

    # ── L'adresse, en grand ──
    # Centree verticalement dans la bande libre : la police varie selon la
    # longueur de l'adresse, une position fixe collerait le texte a la ligne
    # d'etat sur les IP courtes et laisserait un trou sur les longues.
    txt = ip if ip else "hors ligne"
    f_ip = fit_font(d, txt, W_ - 8)
    band_top, band_bot = 17, 46
    try:
        bb = d.textbbox((0, 0), txt, font=f_ip)
        th, toff = bb[3] - bb[1], bb[1]
    except AttributeError:
        th, toff = f_ip.size, 0
    y_ip = band_top + max(0, ((band_bot - band_top) - th) // 2) - toff
    d.text((4, y_ip), txt, font=f_ip, fill=WHITE if ip else RED)

    # ── Ligne d'etat : OLA, temperature, master ──
    y = 48
    x = 4
    ola_ok = s.get('ola', False)
    d.text((x, y), "OLA", font=F_SMALL, fill=GREY); x += 24
    d.text((x, y), "OK" if ola_ok else "HS", font=F_SMALL,
           fill=GREEN if ola_ok else RED); x += 23

    temp = s.get('temp')
    if temp is not None:
        tc = RED if temp >= 75 else (ORANGE if temp >= 65 else GREEN)
        d.text((x, y), "%d°" % temp, font=F_SMALL, fill=tc)
    x += 27

    if s.get('blackout'):
        d.rectangle([x, y - 1, min(W_ - 2, x + 56), y + 11], fill=RED)
        d.text((x + 4, y), "BLACKOUT", font=F_SMALL, fill=WHITE)
    else:
        # Grand master : sans le prefixe « GM » le pourcentage etait illisible
        # (on le confondait avec une jauge systeme). Il reste a 100% tant que
        # personne ne bouge le fader master — c'est normal.
        gm = s.get('master', 100)
        d.text((x, y), "GM%d%%" % gm, font=F_SMALL,
               fill=WHITE if gm >= 100 else ORANGE)

    # Sous-tension : petit éclair jaune tout à droite de la ligne d'état.
    # Discret mais visible d'un coup d'œil, sans masquer l'écran.
    if s.get('undervolt'):
        draw_bolt(d, W_ - 9, y - 1)

    # ── Jauges discretes ──
    # Conservees pour un diagnostic rapide, mais reduites : une surchauffe ou une
    # sous-tension declenche deja l'ecran d'alerte, elles n'ont pas a monopoliser
    # la moitie de la dalle.
    cpu = s.get('cpu', 0)
    mem = s.get('mem', 0)
    d.text((3, 61), "C", font=F_TINY, fill=GREY)
    bar(d, 14, 64, W_ - 18, 4, cpu, lvl_color(cpu, 75, 90))
    d.text((3, 70), "M", font=F_TINY, fill=GREY)
    bar(d, 14, 73, W_ - 18, 4, mem, lvl_color(mem, 80, 92))

    device.display(img)

def render(s):
    # ── Alerte plein écran (sous-tension / surchauffe) : priorité absolue ──
    if s.get('alert'):
        W_, H_ = device.width, device.height
        img = Image.new('RGB', (W_, H_), 'black')
        d = ImageDraw.Draw(img)
        d.rectangle([0, 0, W_, H_], fill=(90, 0, 0))
        if H_ > W_:
            d.text((4, 8), "ALERTE", font=F_MED, fill=WHITE)
            txt = str(s.get('alert'))
            y = 30
            for i in range(0, min(len(txt), 60), 12):
                d.text((4, y), txt[i:i+12], font=F_SMALL, fill=WHITE); y += 12
            d.text((4, H_-14), s.get('ip', ''), font=F_TINY, fill=(255, 200, 200))
        else:
            d.text((6, 6), "! ALERTE", font=F_BIG, fill=WHITE)
            txt = str(s.get('alert'))[:44]
            d.text((6, 28), txt[:22], font=F_MED, fill=WHITE)
            if len(txt) > 22:
                d.text((6, 42), txt[22:44], font=F_MED, fill=WHITE)
            d.text((6, 62), s.get('ip', ''), font=F_SMALL, fill=(255, 200, 200))
        device.display(img)
        return

    # Bascule automatique selon l'orientation réelle de la dalle
    if device.height > device.width:
        return render_portrait(s)
    return render_landscape(s)

# ─── Séquence d'intro animée ───
F_LOGO = font(22, True)

def text_w(d, txt, f):
    """Largeur de texte, compatible anciennes et nouvelles versions de Pillow."""
    try:
        return d.textlength(txt, font=f)
    except AttributeError:
        try:
            return d.textsize(txt, font=f)[0]
        except Exception:
            return len(txt) * 7

def intro():
    W_, H_ = device.width, device.height
    cy = H_ // 2

    # 1) Balayage lumineux (faisceau qui traverse l'écran)
    for x in range(-24, W_ + 26, 7):
        img = Image.new('RGB', (W_, H_), 'black')
        d = ImageDraw.Draw(img)
        for k in range(14):                      # traînée dégradée derrière le faisceau
            xx = x - k * 2
            if 0 <= xx < W_:
                v = 1.0 - k / 14.0
                d.line([(xx, 0), (xx, H_)], fill=(int(20*v), int(150*v), int(190*v)))
        device.display(img)

    # 2) Apparition du logo en fondu
    logo, sep, dmx = "OLA", "/", "DMX"
    for i in range(11):
        t = i / 10.0
        img = Image.new('RGB', (W_, H_), 'black')
        d = ImageDraw.Draw(img)
        wl = text_w(d, logo, F_LOGO); ws = text_w(d, sep, F_LOGO); wd = text_w(d, dmx, F_LOGO)
        x0 = max(0, (W_ - (wl + ws + wd + 8)) // 2)
        ly = cy - 20
        d.text((x0, ly), logo, font=F_LOGO, fill=(int(41*t), int(199*t), int(214*t)))
        d.text((x0 + wl + 4, ly), sep, font=F_LOGO, fill=(int(90*t), int(100*t), int(115*t)))
        d.text((x0 + wl + ws + 8, ly), dmx, font=F_LOGO, fill=(int(232*t), int(236*t), int(241*t)))
        device.display(img)
        time.sleep(0.02)

    # 3) Sous-titre + barre de chargement
    for i in range(13):
        img = Image.new('RGB', (W_, H_), 'black')
        d = ImageDraw.Draw(img)
        wl = text_w(d, logo, F_LOGO); ws = text_w(d, sep, F_LOGO); wd = text_w(d, dmx, F_LOGO)
        x0 = max(0, (W_ - (wl + ws + wd + 8)) // 2)
        ly = cy - 20
        d.text((x0, ly), logo, font=F_LOGO, fill=CYAN)
        d.text((x0 + wl + 4, ly), sep, font=F_LOGO, fill=(90, 100, 115))
        d.text((x0 + wl + ws + 8, ly), dmx, font=F_LOGO, fill=WHITE)
        sub = "CONSOLE LUMIERE"
        d.text((max(0, (W_ - text_w(d, sub, F_SMALL)) // 2), cy + 6), sub, font=F_SMALL, fill=GREY)
        bw = int(W_ * 0.6); bx = (W_ - bw) // 2; by = cy + 22
        d.rectangle([bx, by, bx + bw, by + 4], fill=DARK)
        d.rectangle([bx, by, bx + int(bw * (i / 12.0)), by + 4], fill=CYAN)
        device.display(img)
        time.sleep(0.045)

    time.sleep(0.4)

if env_int('DISP_INTRO', 1):
    try:
        intro()
    except Exception as e:
        sys.stderr.write("DISPLAY_INTRO_SKIPPED: %s\n" % e)

# ─── Boucle : une ligne JSON par mise à jour ───
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        render(json.loads(line))
    except Exception as e:
        sys.stderr.write("DISPLAY_RENDER_ERR: %s\n" % e)

# stdin fermé → extinction propre
try:
    if GPIO_BL >= 0:
        device.backlight(False)
    device.cleanup()
except Exception:
    pass
