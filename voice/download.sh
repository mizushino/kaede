#!/usr/bin/env bash
download() {
  local url=$1 file=$2 sha=$3
  if [[ -f "$file" ]] && echo "$sha  $file" | sha256sum --check --status; then
    return
  fi
  local -a dns=()
  if [[ -n ${VOICE_SETUP_DOH_URL:-} ]]; then
    dns=(--doh-url "$VOICE_SETUP_DOH_URL")
  fi
  # Conditional callers disable Bash's errexit inside this function.
  curl -fLsS --retry 3 --connect-timeout 20 "${dns[@]}" "$url" -o "$file.part" || {
    local status=$?
    echo "$file のダウンロードに失敗しました（curl $status）。" >&2
    if (( status == 6 )); then
      echo "配信先の名前を解決できません。DNS 設定を確認してください。セットアップ時だけ VOICE_SETUP_DOH_URL で DNS over HTTPS を指定できます。" >&2
    fi
    return "$status"
  }
  echo "$sha  $file.part" | sha256sum --check || return 1
  mv "$file.part" "$file"
}
