#!/usr/bin/env bash
# Build the web app and deploy it to Vercel as a static site with the API proxied to the VM.
# Usage: deploy/vercel/deploy.sh [--prod]
#   PROBA_DEPLOY=mainnet   the mainnet frontend: its own Vercel project, /api rewritten to the mainnet API host
#   PROBA_DEPLOY=demo      the sample-data demo: a mock build (no API, no wallet, no money) with a view switcher
#   PROBA_OTHER_URL=...    the other network's frontend, for the network switcher (omit to hide the switcher)
#   PROBA_DEMO_URL=...     testnet only: the demo site, linked from the landing
#   PROBA_LIVE_URL=...     demo only: the live site, linked from the demo's bar
#   PROBA_SITE_URL=...     this site's own address: writes robots.txt and sitemap.xml for it and copies llms.txt
#   PROBA_OLD_URL=...      the address this site used before its domain, linked at sign-in (passkeys stay on the site they were made on)
#   PROBA_SITEMAP_PATHS=.. extra paths for the sitemap, space-separated (public campaign and report pages)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NET="${PROBA_DEPLOY:-testnet}"
OUT="$ROOT/.data/vercel-out-$NET"
PROJECT="$ROOT/.data/vercel-project.json"
if [ "$NET" = mainnet ]; then PROJECT="$ROOT/.data/vercel-project-mainnet.json"; fi
if [ "$NET" = demo ]; then PROJECT="$ROOT/.data/vercel-project-demo.json"; fi
cd "$ROOT/apps/web"
rm -rf "$OUT" && mkdir -p "$OUT"
if [ "$NET" = demo ]; then
  # The mock layer serves every /api call in the browser; this build goes to its own folder, never to dist/.
  VITE_PROBA_MOCK=1 VITE_PROBA_DEMO=1 VITE_PROBA_NETWORK=testnet VITE_PROBA_LIVE_URL="${PROBA_LIVE_URL:-}" npx vite build --outDir "$OUT" --emptyOutDir
  grep -v '"source": "/api/' "$ROOT/deploy/vercel/vercel.json" > "$OUT/vercel.json"
else
  VITE_PROBA_NETWORK="$NET" VITE_PROBA_OTHER_NETWORK_URL="${PROBA_OTHER_URL:-}" VITE_PROBA_DEMO_URL="${PROBA_DEMO_URL:-}" VITE_PROBA_OLD_SITE_URL="${PROBA_OLD_URL:-}" npx vite build
  cp -R "$ROOT/apps/web/dist/." "$OUT/"
fi
if [ "$NET" = demo ]; then
  :
elif [ "$NET" = mainnet ]; then
  sed -e 's#https://api\.#https://api-mainnet.#' "$ROOT/deploy/vercel/vercel.json" > "$OUT/vercel.json"
else
  cp "$ROOT/deploy/vercel/vercel.json" "$OUT/vercel.json"
fi
[ "$NET" = demo ] || cp "$ROOT/deploy/vercel/middleware.js" "$OUT/middleware.js"
# For crawlers and AI agents: what the site is (llms.txt), what may be read (robots.txt) and its public pages.
if [ -n "${PROBA_SITE_URL:-}" ]; then
  cp "$ROOT/llms.txt" "$OUT/llms.txt"
  printf 'User-agent: *\nAllow: /\n\nSitemap: %s/sitemap.xml\n' "$PROBA_SITE_URL" > "$OUT/robots.txt"
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    for p in / /campaigns /how-it-runs /signup /signin /llms.txt ${PROBA_SITEMAP_PATHS:-}; do echo "  <url><loc>${PROBA_SITE_URL}${p}</loc></url>"; done
    echo '</urlset>'
  } > "$OUT/sitemap.xml"
fi
mkdir -p "$OUT/.vercel"
[ -f "$PROJECT" ] && cp "$PROJECT" "$OUT/.vercel/project.json"
cd "$OUT"
if [ "$NET" != testnet ] && [ ! -f "$PROJECT" ]; then
  # Same Vercel team as the testnet project (PROBA_VERCEL_SCOPE names it).
  vercel link --yes --project "proba-$NET" ${PROBA_VERCEL_SCOPE:+--scope "$PROBA_VERCEL_SCOPE"}
fi
vercel deploy --yes "$@"
[ -f "$OUT/.vercel/project.json" ] && cp "$OUT/.vercel/project.json" "$PROJECT"

# A deploy can end without changing the site: check that the address really serves this build.
if [[ " $* " == *" --prod "* && -n "${PROBA_SITE_URL:-}" ]]; then
  BUILT="$(grep -oE 'index-[^"]*\.js' "$OUT/index.html" | head -1)"
  for _ in $(seq 1 20); do
    if curl -fsS "$PROBA_SITE_URL/?deploy=$RANDOM" | grep -qF "$BUILT"; then echo "live: $PROBA_SITE_URL serves $BUILT"; exit 0; fi
    sleep 3
  done
  echo "NOT LIVE: $PROBA_SITE_URL does not serve $BUILT" >&2
  exit 1
fi
