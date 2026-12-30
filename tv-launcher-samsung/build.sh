#!/bin/sh
# Builds an unsigned TV Home .wgt for one Samsung TV.
#   ./build.sh http://192.168.1.241:8890 bedroom
# Output: TVHome-<room>.wgt. Install it with TizenBrew Device Manager or Tizen Studio
# (Tizen Studio signs it with your Samsung certificate during install).
set -e
SERVER="${1:?usage: build.sh <dashboard-url> <room-id>}"
ROOM="${2:?usage: build.sh <dashboard-url> <room-id>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/TVHome-$ROOM.wgt"
TMP="$(mktemp -d)"
cp "$HERE/config.xml" "$HERE/icon.png" "$TMP/"
# reuse the dashboard's TV home page, pointed at the server
sed -e "s#window.TVDASH_BASE || ''#window.TVDASH_BASE || '$SERVER'#" \
    -e "s#new URLSearchParams(location.search).get('room')#'$ROOM'#" \
    -e 's#src="/brands.js"#src="brands.js"#' \
    "$HERE/../public/tv.html" > "$TMP/index.html"
cp "$HERE/../public/brands.js" "$TMP/"
# unique app id per room so several TVs/rooms don't clash
sed -i "s#NwTvHome01.TVHome#NwTvHome01.TVHome$(echo "$ROOM" | tr -cd 'a-zA-Z0-9')#" "$TMP/config.xml"
rm -f "$OUT"
(cd "$TMP" && python3 -c "import zipfile,os,sys;z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED);[z.write(f) for f in os.listdir('.')];z.close()" "$OUT")
rm -rf "$TMP"
echo "Built $OUT"
