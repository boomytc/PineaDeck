#!/bin/bash
# Regenerate the checked-in cross-platform icons on macOS.
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'find "$work" -depth -delete' EXIT
mkdir "$work/icon.iconset"
{
  echo '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">'
  echo '<rect x="100" y="100" width="824" height="824" rx="188" fill="#000"/>'
  echo '<g transform="translate(199 222) scale(9.5)" color="white">'
  sed '1d;$d' mark.svg
  echo '</g></svg>'
} > "$work/app.svg"
for size in 16 32 128 256 512; do
  for factor in 1 2; do
    pixels=$((size * factor))
    suffix=""
    if [[ $factor == 2 ]]; then suffix="@2x"; fi
    rsvg-convert -w "$pixels" "$work/app.svg" -o "$work/icon.iconset/icon_${size}x${size}${suffix}.png"
  done
done
iconutil -c icns "$work/icon.iconset" -o icon.icns
cp "$work/icon.iconset/icon_512x512.png" icon.png
magick icon.png -define icon:auto-resize=256,128,64,48,32,24,16 icon.ico
rsvg-convert -w 18 mark.svg -o trayTemplate.png
rsvg-convert -w 36 mark.svg -o trayTemplate@2x.png
