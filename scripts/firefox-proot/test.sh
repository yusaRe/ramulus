#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

cc -std=c11 -O2 -Wall -Wextra -Werror -I/usr/include/freetype2 \
    compat.test.c -ldl -l:libfreetype.so.6 -o "$tmp/test"
(cd "$tmp" && ./test)

for port in '' 0 08 65536 -1 'http://localhost/' '5173/pair#test' '5173 --profile'; do
    if HOME=$tmp bash open.sh "$port" 2>"$tmp/error"; then exit 1; fi
    grep -q '^Usage:' "$tmp/error"
done
[[ ! -e $tmp/.ramulus-firefox-proot ]]
if [[ $(uname -sm) == 'Linux aarch64' && $EUID != 0 && -x /usr/bin/wmctrl && -x /usr/lib/firefox-esr/firefox-esr ]]; then
    ln -s "$tmp" "$tmp/.ramulus-firefox-proot"
    if HOME=$tmp DISPLAY=:0 bash open.sh 5173 2>"$tmp/error"; then exit 1; fi
    grep -q '^Expected private directory' "$tmp/error"
    [[ ! -e $tmp/5173 ]]
fi
