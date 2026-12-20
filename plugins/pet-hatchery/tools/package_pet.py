#!/usr/bin/env python3
"""Package a pet: cut strips/<animation>.png from spritesheet.png, then validate.

A strip is one horizontal PNG holding only an animation's used frames; the mod
reads strips because it cannot crop. Only animations the pet actually draws get
a strip (an all-transparent animation falls back at run time). Stale strips are
removed first.

Usage:
  python tools/package_pet.py PET_DIR [--install] [--install-dir DIR]

PET_DIR holds pet.json and spritesheet.png. --install copies the validated
package to ~/.claude/pets/<id>/ (or DIR/<id>/ with --install-dir). Exit 1 if
validation fails; nothing is installed in that case.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
import tempfile
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pet_spec  # noqa: E402
import validate_pet  # noqa: E402


def cut_strips(pet_dir: Path) -> list[str]:
    """Write strips for every drawn animation; return their names."""
    pet = pet_spec.load_pet_json(pet_dir / "pet.json")
    cw, ch = pet["cell"]["width"], pet["cell"]["height"]
    sheet = pet_spec.safe_rel(pet_dir, pet.get("spritesheetPath", "spritesheet.png"))
    strips_dir = pet_spec.safe_strips_dir(pet_dir, pet)
    if sheet is None or strips_dir is None:
        raise ValueError(
            "spritesheetPath must be a relative path inside the package and stripsPath a subfolder of it "
            "(not the package or spritesheet folder)"
        )
    atlas = Image.open(sheet).convert("RGBA")
    strips_dir.mkdir(parents=True, exist_ok=True)
    anims = pet_spec.resolve_animations(pet)
    # strips_dir is a dedicated subfolder (never the package or atlas folder), so its
    # top-level PNGs are stale strips; the atlas is still skipped as a last guard.
    for old in strips_dir.glob("*.png"):
        if old.resolve() != sheet:
            old.unlink()
    written = []
    rows = atlas.height // ch
    for name, a in sorted(anims.items(), key=lambda kv: (kv[1].get("row") is None, kv[1].get("row"))):
        if not isinstance(a.get("row"), int) or not isinstance(a.get("frames"), int):
            continue
        cells = []
        for i in range(a["frames"]):
            r, c = pet_spec.frame_cell(a["row"], i)
            if r >= rows:
                break
            cells.append(atlas.crop(pet_spec.cell_box(cw, ch, r, c)))
        if len(cells) != a["frames"] or not any(cell.getchannel("A").getbbox() for cell in cells):
            continue
        strip = Image.new("RGBA", (a["frames"] * cw, ch), (0, 0, 0, 0))
        for i, cell in enumerate(cells):
            strip.paste(cell, (i * cw, 0))
        strip.save(strips_dir / f"{name}.png", optimize=True)
        written.append(name)
    return written


# Scratch folders the hatch-pet skill keeps in the package folder; never installed.
SCRATCH = ("__pycache__", ".git", "frames", "strips-src", "qa")


def install(pet_dir: Path, base: Path | None = None) -> Path:
    """Copy the package to <base>/<id>, replacing an existing copy atomically.

    Installing a package onto itself is a no-op. The new copy is built in a
    sibling temp folder first, so a failed copy never loses the installed pet.
    """
    pet = pet_spec.load_pet_json(pet_dir / "pet.json")
    dest = (base or Path.home() / ".claude" / "pets") / pet["id"]
    src_real, dest_real = pet_dir.resolve(), dest.resolve()
    if dest.exists() and dest_real == src_real:
        return dest
    if dest_real.is_relative_to(src_real) or src_real.is_relative_to(dest_real):
        raise OSError(f"refusing to install: {pet_dir} and {dest} contain one another")
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=f".{pet['id']}.", dir=dest.parent))
    staged = tmp / "pet"
    backup = tmp / "old"
    try:
        shutil.copytree(pet_dir, staged, ignore=shutil.ignore_patterns(*SCRATCH))
        if dest.exists():
            print(f"replacing the installed pet at {dest}", file=sys.stderr)
            os.replace(dest, backup)
        try:
            os.replace(staged, dest)
        except OSError:
            if backup.exists():
                os.replace(backup, dest)
            raise
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return dest


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Cut strips from the atlas, validate, optionally install.")
    p.add_argument("pet_dir", type=Path)
    p.add_argument("--install", action="store_true", help="copy to ~/.claude/pets/<id>/ after validation")
    p.add_argument("--install-dir", type=Path, help="install under this directory instead of ~/.claude/pets")
    a = p.parse_args(argv)
    try:
        written = cut_strips(a.pet_dir)
    except (OSError, KeyError, ValueError) as e:
        print(f"error: cannot package {a.pet_dir}: {e}", file=sys.stderr)
        return 1
    print(f"cut {len(written)} strips: {', '.join(written)}")
    rep = validate_pet.validate(a.pet_dir)
    print(validate_pet.render(rep, a.pet_dir))
    if not rep.ok:
        return 1
    if a.install or a.install_dir:
        try:
            print(f"installed to {install(a.pet_dir, a.install_dir)}")
        except OSError as e:
            print(f"error: cannot install {a.pet_dir}: {e}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
