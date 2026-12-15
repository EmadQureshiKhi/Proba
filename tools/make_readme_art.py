"""README art for Proba: hero lockups and three diagrams, drawn with Pillow.

    python -m tools.make_readme_art            write every image to assets/readme/
    python -m tools.make_readme_art --check    report what would change, write nothing

Pillow lives in a local virtualenv, never installed globally:

    python3 -m venv tools/.venv && tools/.venv/bin/pip install Pillow
    PYTHONDONTWRITEBYTECODE=1 tools/.venv/bin/python -m tools.make_readme_art

Why it is built this way (each rule exists because the alternative was measured broken):
- The accent is the web app's own `--brand` token, parsed from apps/web/src/styles/tokens.css, so a figure
  cannot disagree with the product. Every other light colour is the fixed diagram palette, so these figures
  read as one set with other projects'.
- The mark is the Bowl P, rebuilt here from the same numbers apps/web/src/ui/Logo.tsx exports (MARK_STEM,
  MARK_BOWL, MARK_COLORS, the tile radius and the group scale), parsed from that file. There is no PNG copy of
  the mark to drift. The bowl path is a half-disc joined to a one-unit bar, so it is drawn as a pieslice from
  -90 to 90 degrees plus a rectangle; a full ellipse would cover the gap that separates bowl and stem.
- tokens.css has no dark theme, so the hero's dark palette is derived from the mark's own ink tile: the card is
  a few points lighter than the tile, so the tile still reads as a tile on it, and the dark accent is the brand
  colour moved in value by `readable_accent` until it clears AA on that card.
- The text accent is derived (`readable_accent`) to clear 4.5:1 on both the card and the tinted band; the raw
  accent is decorative only. `audit` runs first and writes nothing on a failure.
- Translucent washes are pre-composited (`blend`): ImageDraw overwrites alpha instead of compositing.
- Drawn at 2x and reduced with LANCZOS at 960 wide; canvas heights are even.
- One `flow` pass feeds both measurement and drawing; gutters widen to fit arrow labels. A line that cannot fit
  its column (an unbreakable identifier, a tree note past the card edge) stops the run instead of clipping.
- Type is SF Pro and SF Mono from /System/Library/Fonts. Both are variable fonts: without setting the axes
  every weight renders as the default instance (SF Mono's default is Light), so each font object sets its
  weight explicitly. A missing font exits 2 rather than letting Pillow substitute one, because a substitute
  invalidates every measurement.
"""

from __future__ import annotations

import colorsys
import hashlib
import io
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets" / "readme"
TOKENS = ROOT / "apps" / "web" / "src" / "styles" / "tokens.css"
LOGO = ROOT / "apps" / "web" / "src" / "ui" / "Logo.tsx"
FONTS = {
    "sans": "/System/Library/Fonts/SFNS.ttf",
    "mono": "/System/Library/Fonts/SFNSMono.ttf",
}
WEIGHTS = {"regular": 400, "semibold": 590, "bold": 700}

SCALE = 2
FIGURE_WIDTH = 960


def px(value: float) -> int:
    return int(round(value * SCALE))


# ---------- colour ----------


def parse_hex(colour: str) -> tuple[int, int, int]:
    text = colour.strip().lstrip("#")
    if len(text) != 6:
        raise ValueError(f"expected #RRGGBB, got {colour!r}")
    return tuple(int(text[i : i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def relative_luminance(colour: str) -> float:
    def channel(value: int) -> float:
        c = value / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    r, g, b = (channel(v) for v in parse_hex(colour))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(foreground: str, background: str) -> float:
    a, b = relative_luminance(foreground), relative_luminance(background)
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)


def meets_aa(foreground: str, background: str) -> bool:
    return contrast_ratio(foreground, background) >= 4.5


def blend(top: str, bottom: str, alpha: float) -> str:
    """`top` at `alpha` over `bottom`, as an opaque hex colour."""
    t, b = parse_hex(top), parse_hex(bottom)
    return "#%02X%02X%02X" % tuple(round(t[i] * alpha + b[i] * (1 - alpha)) for i in range(3))


def readable_accent(accent: str, *surfaces: str) -> str:
    """Nearest colour to `accent` (same hue and saturation) that clears AA on every surface given."""
    hue, saturation, value = colorsys.rgb_to_hsv(*[c / 255 for c in parse_hex(accent)])

    def at(v: float, s: float = saturation) -> str:
        return "#%02X%02X%02X" % tuple(round(c * 255) for c in colorsys.hsv_to_rgb(hue, s, v))

    def passes(colour: str) -> bool:
        return all(meets_aa(colour, s) for s in surfaces)

    if passes(accent):
        return accent
    for step in range(1, 46):
        for direction in (-1, 1):  # outward both ways: darkening is wrong on a dark surface
            v = value + direction * step * 0.02
            if 0.0 <= v <= 1.0 and passes(at(v)):
                return at(v)
    # A bright accent already at full value (coral is) can only get lighter by losing saturation.
    for step in range(1, 46):
        s = saturation - step * 0.02
        if s >= 0.0 and passes(at(value, s)):
            return at(value, s)
    return accent


def required(path: Path) -> str:
    if not path.is_file():
        print(f"ERROR: {path} is missing.")
        raise SystemExit(2)
    return path.read_text()


def css_tokens() -> dict[str, str]:
    """The :root custom properties of the web app that are plain #RRGGBB colours."""
    css = required(TOKENS)
    match = re.search(r"(?m)^:root\s*\{(.*?)\n\}", css, re.S)
    if not match:
        print(f"ERROR: no :root block in {TOKENS}")
        raise SystemExit(2)
    return {k: v.upper() for k, v in re.findall(r"--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;", match.group(1))}


@dataclass(frozen=True)
class Mark:
    """The Bowl P on its 32-unit grid, as Logo.tsx defines it."""

    tile: str
    stem: str
    bowl: str
    tile_radius: float
    stem_box: tuple[float, float, float, float]  # x, y, width, height
    stem_radius: float
    bar: tuple[float, float]  # the bowl's straight part, x0..x1
    bowl_top: float
    bowl_bottom: float
    bowl_radius: float
    centre: tuple[float, float]  # the group's scale origin
    scale: float


def logo_mark() -> Mark:
    source = required(LOGO)

    def find(pattern: str, what: str) -> re.Match[str]:
        match = re.search(pattern, source, re.S)
        if not match:
            print(f"ERROR: {LOGO} no longer defines {what} in the form this script reads.")
            raise SystemExit(2)
        return match

    num = r"(-?[\d.]+)"
    stem = find(r"MARK_STEM\s*=\s*\{\s*x:\s*" + num + r",\s*y:\s*" + num + r",\s*width:\s*" + num + r",\s*height:\s*" + num + r",\s*rx:\s*" + num, "MARK_STEM")
    bowl = find(r'MARK_BOWL\s*=\s*"M' + num + " " + num + "H" + num + "A" + num + " " + num + r" 0 0 1 " + num + " " + num + "H" + num + r'Z"', "MARK_BOWL")
    colours = find(r'MARK_COLORS\s*=\s*\{\s*tile:\s*"(#[0-9A-Fa-f]{6})",\s*stem:\s*"(#[0-9A-Fa-f]{6})",\s*bowl:\s*"(#[0-9A-Fa-f]{6})"', "MARK_COLORS")
    tile = find(r'<rect width="32" height="32" rx="' + num + '"', "the 32x32 tile")
    group = find(r'translate\(' + num + " " + num + r"\) scale\(" + num + r"\) translate\(", "the group transform")
    x0, y0, x1, rx, ry, ex, ey, back = (float(v) for v in bowl.groups())
    if rx != ry or ex != x1 or back != x0 or abs((ey - y0) - 2 * rx) > 1e-9:
        print(f"ERROR: MARK_BOWL in {LOGO} is no longer a half-disc on a bar; update logo_mark().")
        raise SystemExit(2)
    return Mark(
        tile=colours.group(1).upper(),
        stem=colours.group(2).upper(),
        bowl=colours.group(3).upper(),
        tile_radius=float(tile.group(1)),
        stem_box=tuple(float(v) for v in stem.groups()[:4]),  # type: ignore[arg-type]
        stem_radius=float(stem.group(5)),
        bar=(x0, x1),
        bowl_top=y0,
        bowl_bottom=ey,
        bowl_radius=rx,
        centre=(float(group.group(1)), float(group.group(2))),
        scale=float(group.group(3)),
    )


TOKEN = css_tokens()
MARK = logo_mark()
ACCENT = TOKEN["brand"]
LIGHT_SURFACE = "#FAFAFB"
LIGHT_BAND = blend(ACCENT, LIGHT_SURFACE, 0.10)


@dataclass(frozen=True)
class Palette:
    name: str
    page: str
    surface: str
    surface_alt: str
    border: str
    border_strong: str
    text: str
    text_secondary: str
    text_muted: str
    accent: str
    accent_text: str
    band: str
    rule: str


LIGHT = Palette(
    name="light",
    page="#FFFFFF",
    surface=LIGHT_SURFACE,
    surface_alt="#F2F2F4",
    border="#DFDFE4",
    border_strong="#B9B9C2",
    text="#131316",
    text_secondary="#43434E",
    text_muted="#5F5F6B",
    accent=ACCENT,
    accent_text=readable_accent(ACCENT, LIGHT_SURFACE, LIGHT_BAND),
    band=LIGHT_BAND,
    rule="#E4E4E9",
)


def _ink(alpha: float) -> str:
    """White at `alpha` over the mark's ink tile: every dark colour holds the tile's warm tint."""
    return blend("#FFFFFF", MARK.tile, alpha)


_dark_surface = _ink(0.08)
_dark_band = blend(ACCENT, _dark_surface, 0.10)
_dark_accent = readable_accent(ACCENT, _dark_surface, _dark_band)
DARK = Palette(
    name="dark",
    page=_ink(0.05),
    surface=_dark_surface,
    surface_alt=_ink(0.11),
    border=_ink(0.14),
    border_strong=_ink(0.20),
    text=_ink(0.95),
    text_secondary=_ink(0.66),
    text_muted=_ink(0.56),
    accent=_dark_accent,
    accent_text=_dark_accent,
    band=_dark_band,
    rule=_ink(0.14),
)


def audit(palette: Palette) -> list[str]:
    """Every text role against every surface it can land on. AA or it is a defect."""
    problems = []
    for surface_name, surface in (("card", palette.surface), ("band", palette.band)):
        for role in ("text", "text_secondary", "text_muted", "accent_text"):
            colour = getattr(palette, role)
            ratio = contrast_ratio(colour, surface)
            mark = "ok  " if ratio >= 4.5 else "FAIL"
            line = f"  {mark}  {palette.name:5} {role:15} {colour} on the {surface_name} {surface}  {ratio:5.2f}:1"
            print(line)
            if ratio < 4.5:
                problems.append(line.strip())
    return problems


# ---------- the mark ----------


def mark_image(size: int) -> Image.Image:
    """The Bowl P at `size` device pixels, drawn 4x larger and reduced so its curves antialias."""
    big = size * 4
    unit = big / 32
    cx, cy = MARK.centre

    def gx(v: float) -> float:
        return (cx + MARK.scale * (v - cx)) * unit

    def gy(v: float) -> float:
        return (cy + MARK.scale * (v - cy)) * unit

    image = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((0, 0, big - 1, big - 1), radius=MARK.tile_radius * unit, fill=MARK.tile)
    x, y, w, h = MARK.stem_box
    draw.rounded_rectangle((gx(x), gy(y), gx(x + w) - 1, gy(y + h) - 1), radius=MARK.stem_radius * MARK.scale * unit, fill=MARK.stem)
    x0, x1 = MARK.bar
    r = MARK.bowl_radius
    mid = (MARK.bowl_top + MARK.bowl_bottom) / 2
    draw.rectangle((gx(x0), gy(MARK.bowl_top), gx(x1), gy(MARK.bowl_bottom) - 1), fill=MARK.bowl)
    draw.pieslice((gx(x1 - r), gy(mid - r), gx(x1 + r) - 1, gy(mid + r) - 1), start=-90, end=90, fill=MARK.bowl)
    return image.resize((size, size), Image.LANCZOS)


# ---------- type ----------

_font_cache: dict[tuple[str, int], ImageFont.FreeTypeFont] = {}


def font(kind: str, size: int) -> ImageFont.FreeTypeFont:
    key = (kind, size)
    if key not in _font_cache:
        if kind == "mono":
            f = ImageFont.truetype(FONTS["mono"], size * SCALE)
            f.set_variation_by_name("Regular")
        else:
            f = ImageFont.truetype(FONTS["sans"], size * SCALE)
            # axes: Width, Optical Size, GRAD, Weight. Optical size follows the nominal point size.
            f.set_variation_by_axes([100, min(96, max(17, size)), 400, WEIGHTS[kind]])
        _font_cache[key] = f
    return _font_cache[key]


def line_height(f: ImageFont.FreeTypeFont) -> int:
    ascent, descent = f.getmetrics()
    return int((ascent + descent) * 1.32)


def wrap(text: str, f: ImageFont.FreeTypeFont, max_width: int, draw: ImageDraw.ImageDraw) -> list[str]:
    """Wrap on real measured widths. An estimate here is what produces a clipped last word."""
    if not text:
        return []
    lines, words = [], text.split()
    current = words[0]
    for word in words[1:]:
        candidate = f"{current} {word}"
        if draw.textlength(candidate, font=f) <= max_width:
            current = candidate
        else:
            lines.append(current)
            current = word
    lines.append(current)
    for line in lines:
        if draw.textlength(line, font=f) > max_width:
            raise SystemExit(f"ERROR: {line!r} is wider than its column and cannot wrap. Shorten it.")
    return lines


def even(height: int) -> int:
    return height + (height % SCALE)


def finish(image: Image.Image) -> Image.Image:
    return image.resize((image.width // SCALE, image.height // SCALE), Image.LANCZOS)


# ---------- the shared header ----------


class Figure:
    PAD = 30

    def __init__(self, title: str, subtitle: str):
        self.title = title
        self.subtitle = subtitle
        self.width = px(FIGURE_WIDTH)
        self._probe = ImageDraw.Draw(Image.new("RGBA", (8, 8)))
        self.f_sub = font("regular", 9)

    def header_left(self) -> int:
        return px(self.PAD) + px(30) + px(12)

    def subtitle_width(self) -> int:
        return self.width - self.header_left() - px(self.PAD)

    def header_height(self) -> int:
        """A subtitle that wraps to two lines has to push the rule down."""
        lines = max(1, len(wrap(self.subtitle, self.f_sub, self.subtitle_width(), self._probe)))
        return px(self.PAD) + line_height(font("bold", 18)) + lines * line_height(self.f_sub) + px(20)

    def draw_header(self, image: Image.Image, palette: Palette) -> None:
        draw = ImageDraw.Draw(image)
        top = left = px(self.PAD)
        mark = mark_image(px(30))
        image.paste(mark, (left, top), mark)
        draw.text((self.header_left(), top - px(2)), self.title, font=font("bold", 18), fill=palette.text)
        y = top - px(2) + line_height(font("bold", 18))
        for line in wrap(self.subtitle, self.f_sub, self.subtitle_width(), draw):
            draw.text((self.header_left(), y), line, font=self.f_sub, fill=palette.text_muted)
            y += line_height(self.f_sub)
        rule_y = self.header_height() - px(11)
        draw.line([(left, rule_y), (self.width - left, rule_y)], fill=palette.rule, width=SCALE)


# ---------- panels and columns ----------


@dataclass
class Item:
    label: str
    note: str = ""
    mono: bool = False
    accent: bool = False


@dataclass
class Panel:
    title: str
    items: list[Item]
    subtitle: str = ""
    emphasis: bool = False
    x: int = 0
    y: int = 0
    width: int = 0
    height: int = 0


@dataclass
class Columns(Figure):
    columns: list[list[Panel]] = field(default_factory=list)
    arrows: list[tuple[str, str, str]] = field(default_factory=list)
    PANEL_PAD = 15
    ITEM_GAP = 10
    PANEL_GAP = 14
    MIN_GUTTER = 26
    BULLET = 13

    def __init__(self, title: str, subtitle: str, columns: list[list[Panel]], arrows: list[tuple[str, str, str]]):
        super().__init__(title, subtitle)
        self.columns = columns
        self.arrows = arrows
        self.f_title = font("semibold", 12)
        self.f_label = font("semibold", 10)
        self.f_mono = font("mono", 9)
        self.f_note = font("regular", 9)
        self.f_arrow = font("regular", 8)
        emphasised = [p.title for column in columns for p in column if p.emphasis]
        if len(emphasised) != 1:
            raise SystemExit(f"ERROR: {title!r} needs exactly one emphasised panel, has {emphasised}")

    def pad(self) -> int:
        return px(self.PANEL_PAD)

    def measure_gutter(self) -> int:
        """Widen the column gap until the widest arrow label fits with shaft either side."""
        needed = px(self.MIN_GUTTER)
        for _, _, label in self.arrows:
            if label:
                needed = max(needed, int(self._probe.textlength(label, font=self.f_arrow)) + px(26))
        return needed

    def flow(self, panel: Panel, width: int):
        """Every line as (dx, dy, font, text, role, bullet), relative to the panel's padding."""
        inner = width - 2 * self.pad()
        out = []
        y = 0
        for line in wrap(panel.title, self.f_title, inner, self._probe):
            out.append((0, y, self.f_title, line, "title", False))
            y += line_height(self.f_title)
        for line in wrap(panel.subtitle, self.f_sub, inner, self._probe):
            out.append((0, y, self.f_sub, line, "subtitle", False))
            y += line_height(self.f_sub)
        y += px(9)
        text_width = inner - px(self.BULLET)
        for index, item in enumerate(panel.items):
            if index:
                y += px(self.ITEM_GAP)
            f = self.f_mono if item.mono else self.f_label
            role = "label-accent" if item.accent else "label"
            for n, line in enumerate(wrap(item.label, f, text_width, self._probe)):
                out.append((px(self.BULLET), y, f, line, role, n == 0))
                y += line_height(f)
            for line in wrap(item.note, self.f_note, text_width, self._probe):
                out.append((px(self.BULLET), y, self.f_note, line, "note", False))
                y += line_height(self.f_note)
        return out

    def measure(self, panel: Panel, width: int) -> int:
        _, last_y, last_font, *_ = self.flow(panel, width)[-1]
        return self.pad() + last_y + line_height(last_font) + self.pad()

    def layout(self) -> int:
        gutter = self.measure_gutter()
        count = len(self.columns)
        column_width = (self.width - 2 * px(self.PAD) - gutter * (count - 1)) // count
        tallest = 0
        for c, column in enumerate(self.columns):
            x = px(self.PAD) + c * (column_width + gutter)
            y = self.header_height()
            for panel in column:
                panel.x, panel.y, panel.width = x, y, column_width
                panel.height = self.measure(panel, column_width)
                y += panel.height + px(self.PANEL_GAP)
            tallest = max(tallest, y - px(self.PANEL_GAP))
        # every column ends on the same line: the last panel of a shorter column stretches
        for column in self.columns:
            last = column[-1]
            last.height = tallest - last.y
        return even(tallest + px(self.PAD))

    def render(self, palette: Palette) -> Image.Image:
        height = self.layout()
        image = Image.new("RGBA", (self.width, height), palette.page)
        self.draw_header(image, palette)
        draw = ImageDraw.Draw(image)
        colours = {
            "subtitle": palette.text_muted,
            "label": palette.text,
            "label-accent": palette.accent_text,
            "note": palette.text_secondary,
        }
        for column in self.columns:
            for panel in column:
                draw.rounded_rectangle(
                    (panel.x, panel.y, panel.x + panel.width, panel.y + panel.height),
                    radius=px(12),
                    fill=palette.surface,
                    outline=palette.accent if panel.emphasis else palette.border,
                    width=SCALE * (2 if panel.emphasis else 1),
                )
                ox, oy = panel.x + self.pad(), panel.y + self.pad()
                for dx, dy, f, text, role, bullet in self.flow(panel, panel.width):
                    fill = (palette.accent_text if panel.emphasis else palette.text) if role == "title" else colours[role]
                    if bullet:
                        dot = oy + dy + line_height(f) // 2 - px(2)
                        draw.ellipse([ox + px(2), dot, ox + px(6), dot + px(4)], fill=palette.accent)
                    draw.text((ox + dx, oy + dy), text, font=f, fill=fill)
        lookup = {p.title: p for column in self.columns for p in column}
        for source, target, label in self.arrows:
            a, b = lookup[source], lookup[target]
            if b.x <= a.x:
                raise SystemExit(f"ERROR: the arrow {source} -> {target} does not run left to right")
            top = max(a.y, b.y) + px(16)
            bottom = min(a.y + a.height, b.y + b.height) - px(16)
            if top > bottom:
                raise SystemExit(f"ERROR: the arrow {source} -> {target} has no shared height to run along")
            y = (top + bottom) // 2
            x1, x2 = a.x + a.width, b.x
            draw.line([(x1 + px(4), y), (x2 - px(7), y)], fill=palette.border_strong, width=SCALE)
            draw.polygon([(x2 - px(7), y - px(4)), (x2 - px(1), y), (x2 - px(7), y + px(4))], fill=palette.border_strong)
            if label:
                width = int(draw.textlength(label, font=self.f_arrow))
                draw.text(((x1 + x2) // 2 - width // 2, y - line_height(self.f_arrow) - px(2)), label, font=self.f_arrow, fill=palette.text_muted)
        return finish(image)


# ---------- the tree ----------


@dataclass
class Row:
    name: str
    note: str
    depth: int
    directory: bool = False
    band: bool = False


class Tree(Figure):
    INDENT = 16
    STUB = 8
    NAME_GAP = 20
    ROW_GAP = 6
    CARD_PAD = 18

    def __init__(self, title: str, subtitle: str, rows: list[Row]):
        super().__init__(title, subtitle)
        self.rows = rows
        self.f_name = font("mono", 9)
        self.f_note = font("regular", 9)

    def name_column(self) -> int:
        """Measured from the widest rendered name at its own indent, so a deep entry moves the notes."""
        return max(px(self.INDENT) * r.depth + px(self.STUB) + px(4) + int(self._probe.textlength(r.name, font=self.f_name)) for r in self.rows) + px(self.NAME_GAP)

    def row_height(self) -> int:
        return max(line_height(self.f_name), line_height(self.f_note)) + px(self.ROW_GAP)

    def last_child(self, index: int) -> bool:
        depth = self.rows[index].depth
        for r in self.rows[index + 1 :]:
            if r.depth < depth:
                return True
            if r.depth == depth:
                return False
        return True

    def continues(self, index: int, depth: int) -> bool:
        """Does an ancestor at `depth` still have a child below row `index`?"""
        for r in self.rows[index + 1 :]:
            if r.depth < depth:
                return False
            if r.depth == depth:
                return True
        return False

    def render(self, palette: Palette) -> Image.Image:
        top = self.header_height()
        rh = self.row_height()
        card = (px(self.PAD), top, self.width - px(self.PAD), top + 2 * px(self.CARD_PAD) + rh * len(self.rows) - px(self.ROW_GAP))
        height = even(card[3] + px(self.PAD))
        image = Image.new("RGBA", (self.width, height), palette.page)
        self.draw_header(image, palette)
        draw = ImageDraw.Draw(image)
        draw.rounded_rectangle(card, radius=px(12), fill=palette.surface, outline=palette.border, width=SCALE)
        left = card[0] + px(self.CARD_PAD)
        y0 = card[1] + px(self.CARD_PAD)
        notes_x = left + self.name_column()
        notes_right = card[2] - px(self.CARD_PAD)
        for row in self.rows:
            if notes_x + draw.textlength(row.note, font=self.f_note) > notes_right:
                raise SystemExit(f"ERROR: the tree note for {row.name!r} runs past the card. Shorten it.")
        # bands first, so connectors and glyphs land on top; contiguous rows share one band
        i = 0
        while i < len(self.rows):
            if self.rows[i].band:
                j = i
                while j + 1 < len(self.rows) and self.rows[j + 1].band:
                    j += 1
                draw.rounded_rectangle((card[0] + px(6), y0 + i * rh - px(3), card[2] - px(6), y0 + (j + 1) * rh - px(self.ROW_GAP) + px(3)), radius=px(6), fill=palette.band)
                i = j + 1
            else:
                i += 1
        mid = line_height(self.f_name) // 2
        for index, row in enumerate(self.rows):
            y = y0 + index * rh
            x = left + px(self.INDENT) * row.depth
            if row.depth > 0:
                stem = x - px(self.INDENT) + px(4)
                parent_y = y - rh + line_height(self.f_name) - px(2)
                end = y + mid
                draw.line([(stem, parent_y if index > 0 else y), (stem, end)], fill=palette.border_strong, width=SCALE)
                draw.line([(stem, end), (x + px(self.STUB) - px(2), end)], fill=palette.border_strong, width=SCALE)
                for d in range(1, row.depth):
                    if self.continues(index, d):
                        sx = left + px(self.INDENT) * (d - 1) + px(4)
                        draw.line([(sx, y - px(self.ROW_GAP)), (sx, y + rh)], fill=palette.border_strong, width=SCALE)
                if not self.last_child(index):
                    draw.line([(stem, end), (stem, y + rh)], fill=palette.border_strong, width=SCALE)
            name_x = x + (px(self.STUB) + px(4) if row.depth > 0 else 0)
            draw.text((name_x, y), row.name, font=self.f_name, fill=palette.accent_text if row.directory else palette.text)
            draw.text((notes_x, y), row.note, font=self.f_note, fill=palette.text_secondary)
        return finish(image)


# ---------- the hero ----------


def hero(palette: Palette, tagline: str) -> Image.Image:
    width, height = px(FIGURE_WIDTH), px(232)
    inset = px(2)
    card = (inset, inset, width - inset - 1, height - inset - 1)
    gradient = Image.new("RGBA", (width, height))
    g = ImageDraw.Draw(gradient)
    top, bottom = parse_hex(palette.surface), parse_hex(palette.page)
    for row in range(height):
        t = row / max(1, height - 1)
        g.line([(0, row), (width, row)], fill=tuple(int(top[c] + (bottom[c] - top[c]) * t) for c in range(3)))
    mask = Image.new("L", (width, height), 0)
    ImageDraw.Draw(mask).rounded_rectangle(card, radius=px(22), fill=255)
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    image.paste(gradient, (0, 0), mask)
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle(card, radius=px(22), outline=palette.border_strong, width=SCALE)

    mark = mark_image(px(124))
    art_left, art_top, art_right, art_bottom = mark.getchannel("A").getbbox()  # the visible artwork
    art_w, art_h = art_right - art_left, art_bottom - art_top
    f_word, f_tag = font("bold", 60), font("regular", 14)
    word = "Proba"
    word_box = draw.textbbox((0, 0), word, font=f_word)
    tag_box = draw.textbbox((0, 0), tagline, font=f_tag)
    gap, tag_gap, rule_gap, rule_h, rule_w = px(22), px(18), px(20), px(3), px(46)
    block_h = art_h + tag_gap + (tag_box[3] - tag_box[1]) + rule_gap + rule_h
    art_y = inset + (height - inset * 2 - block_h) // 2
    block_w = art_w + gap + (word_box[2] - word_box[0])
    art_x = (width - block_w) // 2
    image.paste(mark, (art_x - art_left, art_y - art_top), mark)
    draw.text((art_x + art_w + gap - word_box[0], art_y + art_h // 2 - (word_box[1] + word_box[3]) // 2), word, font=f_word, fill=palette.text)
    tag_y = art_y + art_h + tag_gap
    draw.text(((width - (tag_box[2] - tag_box[0])) // 2 - tag_box[0], tag_y - tag_box[1]), tagline, font=f_tag, fill=palette.text_muted)
    rule_y = tag_y + (tag_box[3] - tag_box[1]) + rule_gap
    draw.rounded_rectangle(((width - rule_w) // 2, rule_y, (width + rule_w) // 2, rule_y + rule_h), radius=px(2), fill=palette.accent)
    return finish(image)


# ---------- content ----------

TAGLINE = "Pay real testers per verified step, over Fiber Network."


def pipeline() -> Columns:
    budget = Panel(
        "Budget locked, not sent",
        [
            Item("Hold-invoice tranches", "The hub issues each one; Proba keeps its preimage sealed with AES-256-GCM"),
            Item("proba:v1:tranche:<campaign>:<n>", "Paid by the builder's node: a pending TLC that stays in the builder's channel", mono=True),
            Item("Expiry pinned", "tlc_expiry_limit = final_expiry_delta + 4 h, so the hold window is exact"),
        ],
        subtitle="The builder's own browser node",
    )
    step = Panel(
        "A step, with evidence",
        [
            Item("Recording, bug or payment proof", "A payment proof is the app's invoice plus the preimage the tester's node learned paying it"),
            Item("Payout invoice from the tester's node", "Its description ends in <claim>:<sha256>, binding the claim and the evidence hash"),
        ],
        subtitle="The tester's own browser node",
    )
    paid = Panel(
        "Approved, then paid in a second",
        [
            Item("approveInTx", "Builder, automatic, review timeout, operator or reproduction: one path, decided once", mono=True),
            Item("Payout outbox, every 250 ms", "get_payment before every send; a timeout is outcome unknown, never a resend"),
            Item("Fronts at most one tranche", "Sends p only while P + p <= S + T, T being the next locked tranche"),
            Item("0.2 to 0.5 s from approval to paid", "1.4 s median for a burst of 30; a receipt shows only on Fiber Success", accent=True),
            Item("Mainnet: the first 262 CKB on chain", "Approved earnings pay the tester's wallet deposit, which opens their 200 CKB channel; Fiber pays the rest"),
        ],
        subtitle="Proba's hub, over Fiber",
        emphasis=True,
    )
    settle = Panel(
        "Tranche settled by receipts",
        [
            Item("settle_invoice once receipts cover it", "Every settlement is justified by published receipts"),
            Item("Resolved 3 h before fail-back", "Each hold is settled or cancelled before TLC expiry minus 161 min"),
        ],
    )
    close = Panel(
        "Close: refund and cancel",
        [
            Item("Refund the partly used tranche", "To an invoice the builder's own node issued"),
            Item("Cancel the unused tranches", "That money never left the builder's channel"),
        ],
    )
    never = Panel(
        "What it will not do",
        [
            Item("Reward a rating, review or public install", "checkStepPolicy refuses the step text"),
            Item("Pay one step twice", "One payment hash per payout, and fnn refuses a repeat"),
        ],
    )
    return Columns(
        "How one step gets paid",
        "The builder's budget stays locked in their own channel; an approved step is paid over Fiber to an invoice the tester's own browser node issued.",
        [[budget, step], [paid], [settle, close, never]],
        [
            ("Budget locked, not sent", "Approved, then paid in a second", "holds"),
            ("A step, with evidence", "Approved, then paid in a second", "evidence + invoice"),
            ("Approved, then paid in a second", "Tranche settled by receipts", "receipts"),
        ],
    )


def repository() -> Columns:
    server = Panel(
        "apps/server",
        [
            Item("services/payouts.ts", "Exactly-once outbox; rows leased with FOR UPDATE SKIP LOCKED", mono=True, accent=True),
            Item("services/tranches.ts", "Holds, the tranche watcher (2 s), the deadline guard, refund and cancel at close", mono=True),
            Item("services/review.ts", "approveInTx: every approval path, one decision per submission", mono=True),
            Item("services/reconcile.ts", "Boot and every 5 min; freezes payouts on paid-but-not-Success", mono=True),
            Item("services/demo-funder.ts", "Pays the demo campaigns' holds from Proba's demo builder node", mono=True),
            Item("workers/", "Review timeouts, campaign closer, claim expiry, evidence retention", mono=True),
            Item("fiber/rpc.ts", "Hub JSON-RPC on 127.0.0.1, capped at 8 in flight and 50 a second", mono=True),
        ],
        subtitle="Fastify 5, PostgreSQL via Kysely, the hub fnn over RPC",
    )
    web = Panel(
        "apps/web",
        [
            Item("wallet/node.ts", "fiber-js 0.10.1 in the tab; issues payout invoices, pays apps via the hub as trampoline", mono=True),
            Item("wallet/browser-controller.ts", "Boots the node, links to the hub, gets the deposit and channel, backs channels up", mono=True),
            Item("auth/passkey.ts", "One WebAuthn ceremony signs in; its PRF output, through HKDF-SHA-256, derives the node keys", mono=True),
            Item("wallet/channel-backup.ts", "A channel's four keys, sealed with AES-256-GCM under a key from the node key; Proba stores ciphertext only", mono=True, accent=True),
            Item("wallet/channel-restore.ts", "After a force-close and the one-epoch delay, spends the commitment cell back to the wallet", mono=True),
            Item("wallet/leader.ts", "One node per browser profile, held by a Web Lock", mono=True),
        ],
        subtitle="Vite + React 19 SPA; each user's own Fiber node runs in the page",
        emphasis=True,
    )
    shared = Panel(
        "packages/shared",
        [
            Item("steps.ts", "6 step kinds, each with evidence, reviewer, dispute rule and timeout", mono=True, accent=True),
            Item("policy.ts", "No step may reward a rating, a review or a public install", mono=True),
            Item("invoice.ts", "proba:v1 tranche and payout descriptions, parsed by one regex", mono=True),
            Item("api.ts, api-extra.ts", "zod request schemas, and the evidence-hash formulas the server re-checks", mono=True),
            Item("money.ts", "Shannons as bigint; 1 CKB = 10^8", mono=True),
            Item("network.ts", "testnet or mainnet: one deployment serves one network", mono=True),
        ],
        subtitle="Types and rules both sides import",
    )
    return Columns(
        "What is in the repository",
        "Three parts: the API and its jobs beside the hub, the web app that runs each user's own Fiber node, and the rules both share.",
        [[server], [web], [shared]],
        [],
    )


def tree() -> Tree:
    rows = [
        Row("proba/", "pay testers per verified step over Fiber Network", 0, True),
        Row("apps/", "", 1, True),
        Row("server/src/", "Fastify API, background jobs, the hub client", 2, True),
        Row("main.ts", "starts the API and the jobs: outbox 250 ms, tranche watcher 2 s, reconcile 5 min", 3),
        Row("services/", "payouts, tranches, review, reconcile, evidence, custody, ledger", 3, True),
        Row("workers/", "review timeouts, campaign closer, claim expiry, evidence retention", 3, True),
        Row("fiber/", "hub.ts over fnn JSON-RPC; fake-hub.ts for the test suite", 3, True),
        Row("db/migrations/", "SQL, applied at boot", 3, True),
        Row("web/src/", "Vite + React 19 SPA", 2, True),
        Row("auth/passkey.ts", "one passkey ceremony: session plus PRF-derived node keys", 3),
        Row("wallet/", "the user's own wallet: keys, channels and money", 3, True, True),
        Row("node.ts", "fiber-js 0.10.1 node in the tab, invoices and payments", 4, False, True),
        Row("browser-controller.ts", "boot, hub link, deposit, channel, backups, restore", 4, False, True),
        Row("channel-backup.ts", "channel keys sealed with AES-256-GCM, ciphertext to Proba", 4, False, True),
        Row("channel-restore.ts", "spends a force-closed channel's cell back to the wallet", 4, False, True),
        Row("custodial-controller.ts", "testnet fallback when a device cannot run a node", 4, False, True),
        Row("leader.ts", "one node per browser profile, by Web Lock", 4, False, True),
        Row("styles/tokens.css", "design tokens; --brand is the accent of these figures", 3),
        Row("ui/Logo.tsx", "the Bowl P mark these figures redraw", 3),
        Row("packages/shared/src/", "", 1, True),
        Row("steps.ts", "step kinds and their verification rules", 2),
        Row("policy.ts", "no step may reward a rating, review or public install", 2),
        Row("invoice.ts", "proba:v1 invoice descriptions", 2),
        Row("api-extra.ts", "evidence-hash formulas both sides compute", 2),
        Row("tests/e2e/", "journey-real.ts journeys and the Fiber kill test", 1, True),
        Row("deploy/", "VM units, Caddy, mainnet provisioning, Vercel", 1, True),
        Row("scripts/", "verify.ts, vm.sh, tunnel.ts", 1, True),
        Row("tools/make_readme_art.py", "these figures", 1),
    ]
    return Tree("The files", "Where each part lives. The banded subtree is the user's own wallet: it holds the keys and the money.", rows)


# ---------- main ----------


def png(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def main(argv: list[str]) -> int:
    check = "--check" in argv
    for kind, path in FONTS.items():
        if not Path(path).is_file():
            print(f"ERROR: the {kind} font is missing at {path}.")
            return 2
    print(f"accent {ACCENT} from {TOKENS.relative_to(ROOT)} (--brand)")
    problems = audit(DARK) + audit(LIGHT)
    if problems:
        print("Contrast failures; nothing written.")
        return 1
    images = {
        "hero-dark.png": hero(DARK, TAGLINE),
        "hero-light.png": hero(LIGHT, TAGLINE),
        "pipeline.png": pipeline().render(LIGHT),
        "repository.png": repository().render(LIGHT),
        "tree.png": tree().render(LIGHT),
    }
    changed = 0
    for name, image in images.items():
        data = png(image)
        path = OUT / name
        same = path.is_file() and hashlib.sha256(path.read_bytes()).digest() == hashlib.sha256(data).digest()
        if not same:
            changed += 1
            print(f"{'would write' if check else 'wrote'} {path.relative_to(ROOT)} ({image.width}x{image.height})")
            if not check:
                OUT.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
    print(f"{changed} of {len(images)} images {'would change' if check else 'changed'}.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
