"""Generate the opaque iOS AppIcon PNG from the shared mobile icon."""

from pathlib import Path
import sys

from PIL import Image


if __name__ == "__main__":
    source = Path(__file__).resolve().parents[1] / "assets" / "workstudio-icon.png"
    with Image.open(source) as image:
        image.convert("RGB").resize((1024, 1024), Image.Resampling.LANCZOS).save(sys.argv[1], optimize=True)
