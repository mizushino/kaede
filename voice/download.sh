#!/usr/bin/env bash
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
  # Conditional callers disable Bash's errexit inside this function.
  local status=0
  curl "${args[@]}" || status=$?
  # Some WSL resolvers fail dual-stack lookups even when IPv4 works.
  if (( status == 6 )); then
    echo "$file の配信先を名前解決できなかったため、IPv4 で再試行します。" >&2
    status=0
    curl --ipv4 "${args[@]}" || status=$?
  fi
  if (( status != 0 )); then
    echo "$file のダウンロードに失敗しました（curl $status）。" >&2
    if (( status == 6 )); then
      echo "配信先の名前を解決できません。DNS 設定を確認してください。セットアップ時だけ VOICE_SETUP_DOH_URL で DNS over HTTPS を指定できます。" >&2
    fi
    return "$status"
  fi
  echo "$sha  $file.part" | sha256sum --check || return 1
  mv "$file.part" "$file"
}
