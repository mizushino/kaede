#!/usr/bin/env bash
download() {
  local url=$1 file=$2 sha=$3
  if [[ -f "$file" ]] && echo "$sha  $file" | sha256sum --check --status; then
    return
  fi
  # Conditional callers disable Bash's errexit inside this function.
  curl -fLsS --retry 3 --connect-timeout 20 "$url" -o "$file.part" || return 1
  echo "$sha  $file.part" | sha256sum --check || return 1
  mv "$file.part" "$file"
}
