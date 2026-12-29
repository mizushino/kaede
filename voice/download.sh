#!/usr/bin/env bash
download() {
  local url=$1 file=$2 sha=$3
  if [[ -f "$file" ]] && echo "$sha  $file" | sha256sum --check --status; then
    return
  fi
  curl -fLsS --retry 3 --connect-timeout 20 "$url" -o "$file.part"
  echo "$sha  $file.part" | sha256sum --check
  mv "$file.part" "$file"
}
