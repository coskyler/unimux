"""Regenerate the bundled icons with fonttools, a VS Code extensions directory,
and the matching seti-ui checkout (revision in vs-seti-icon-theme.json).
Usage: python generate-seti-icons.py <extensions-dir> <seti-ui-dir>
"""
import json
import re
import sys
from pathlib import Path

from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.ttLib import TTFont


def generate(extensions, seti):
    source = extensions / "theme-seti/icons"
    theme = json.loads((source / "vs-seti-icon-theme.json").read_text())
    font = TTFont(source / "seti.woff")
    cmap, glyphs = font.getBestCmap(), font.getGlyphSet()
    palette = dict(re.findall(r"^@([\w-]+): (#[\da-f]{6});", (seti / "styles/ui-variables.less").read_text(), re.M))
    color_names = {value: name for name, value in reversed(palette.items())}
    definitions = {key: value for key, value in theme["iconDefinitions"].items() if not key.endswith("_light")}
    icon_by_glyph = {(cmap[int(icon["fontCharacter"][1:], 16)], icon.get("fontColor")): key
                     for key, icon in definitions.items()}
    by_name, by_extension = {}, {}
    # VS Code can infer a language before resolving its icon. Flatten the
    # filename-based associations so the tree can resolve them independently.
    for manifest in sorted(extensions.glob("*/package.json")):
        for lang in json.loads(manifest.read_text()).get("contributes", {}).get("languages", []):
            key = theme["languageIds"].get(lang["id"])
            if key:
                by_name.update((name.lower(), key) for name in lang.get("filenames", []))
                by_extension.update((ext.removeprefix(".").lower(), key) for ext in lang.get("extensions", []))

    mappings = (seti / "styles/components/icons/mapping.less").read_text()
    for pattern, glyph, color in re.findall(r"""\.icon-(?:set|partial)\(['"]([\w.+-]+)['"],\s*['"]([\w-]+)['"],\s*@([\w-]+)\)""", mappings):
        key = icon_by_glyph.get((glyph, palette.get(color)))
        if key:
            target = by_extension if pattern.startswith(".") else by_name
            target[pattern.removeprefix(".").lower()] = key
    by_extension.update(theme["fileExtensions"])
    by_name.update(theme["fileNames"])

    out = Path(__file__).resolve().parents[1] / "src/windows/source/seti"
    out.mkdir(exist_ok=True)
    icons = {"remap": {"file-tree-icon-file": theme["file"]}, "byFileName": by_name, "byFileExtension": by_extension}
    rules = {kind: {name: "seti" + key for name, key in sorted(entries.items())} for kind, entries in icons.items()}
    (out / "associations.json").write_text(json.dumps(rules, indent=2) + "\n")

    symbols = ['<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true">']
    em = font["head"].unitsPerEm
    for key in sorted(set(by_name.values()) | set(by_extension.values()) | {theme["file"]}):
        icon = definitions[key]
        glyph = glyphs[cmap[int(icon["fontCharacter"][1:], 16)]]
        path, bounds = SVGPathPen(glyphs), BoundsPen(glyphs)
        glyph.draw(path)
        glyph.draw(bounds)
        left, bottom, right, top = bounds.bounds
        size = max(em / 1.5, right - left, top - bottom)
        x = (left + right - size) / 2
        y = em - (top + bottom + size) / 2
        view = f"{x:g} {y:g} {size:g} {size:g}"
        color = "var(--seti-" + color_names[icon["fontColor"]] + ")" if "fontColor" in icon else "currentColor"
        symbols.append(f'  <symbol id="seti{key}" viewBox="{view}"><path fill="{color}" transform="translate(0 {em}) scale(1 -1)" d="{path.getCommands()}"/></symbol>')
    (out / "icons.svg").write_text("\n".join([*symbols, "</svg>", ""]))


if __name__ == "__main__":
    generate(Path(sys.argv[1]), Path(sys.argv[2]))
