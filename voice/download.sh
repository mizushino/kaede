#!/usr/bin/env bash
# Sourcing this file again for TTS preserves the verified ASR preferences.
declare -A voice_ipv4_hosts

download() {
  local url=$1 file=$2 sha=$3
  if [[ -f "$file" ]] && echo "$sha  $file" | sha256sum --check --status; then
    return
  fi
  local -a args=(-fLsS --retry 3 --connect-timeout 20)
  if [[ -n ${VOICE_SETUP_DOH_URL:-} ]]; then
    args+=(--doh-url "$VOICE_SETUP_DOH_URL")
  fi
  args+=("$url" -o "$file.part")
  local host=${url#*://}
  host=${host%%/*}
  local -a family=()
  if [[ ${voice_ipv4_hosts[$host]:-0} == 1 ]]; then
    family=(--ipv4)
  fi

  echo "$file をダウンロードしています。" >&2
  # Only print curl's repeated DNS errors if the fallback also fails.
  local status=0 errors
  errors=$(curl "${family[@]}" "${args[@]}" 2>&1) || status=$?
  if (( status == 6 || (${#family[@]} && (status == 7 || status == 28)) )); then
    if (( ${#family[@]} )); then
      echo "$file を IPv4 で取得できなかったため、通常の接続で再試行します。" >&2
      family=()
    else
      echo "$file の配信先を名前解決できなかったため、IPv4 で再試行します。" >&2
      family=(--ipv4)
    fi
    status=0
    errors=$(curl "${family[@]}" "${args[@]}" 2>&1) || status=$?
  fi
  if (( status != 0 )); then
    if [[ -n $errors ]]; then printf '%s\n' "$errors" >&2; fi
    echo "$file のダウンロードに失敗しました（curl $status）。" >&2
    if (( status == 6 )); then
      echo "配信先の名前を解決できません。DNS 設定を確認してください。セットアップ時だけ VOICE_SETUP_DOH_URL で DNS over HTTPS を指定できます。" >&2
    fi
    return "$status"
  fi
  # Conditional callers disable Bash's errexit inside this function.
  echo "$sha  $file.part" | sha256sum --check || return 1
  mv "$file.part" "$file" || return 1
  voice_ipv4_hosts[$host]=${#family[@]}
}
