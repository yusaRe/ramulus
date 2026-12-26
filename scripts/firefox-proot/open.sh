#!/bin/bash
# Opt-in viewer for an already running local Workbench on Debian arm64 under PRoot.
set -euo pipefail
umask 077
PATH=/usr/bin:/bin

fail() { printf '%s\n' "$1" >&2; exit 1; }
port=${1:-}
[[ $# == 1 && $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) ||
    fail 'Usage: bash scripts/firefox-proot/open.sh PORT (1-65535)'
[[ $EUID != 0 && $(uname -sm) == 'Linux aarch64' && -f /etc/debian_version ]] ||
    fail 'Run as a regular user on Debian arm64.'
[[ ${DISPLAY:-} =~ ^(unix)?:[0-9]+(\.[0-9]+)?$ ]] || fail 'Run inside a local X11 session.'
[[ -x /usr/lib/firefox-esr/firefox-esr && -x /usr/bin/wmctrl ]] || fail 'Install firefox-esr and wmctrl.'
# The dynamic loader splits LD_PRELOAD on whitespace and colons and expands $ tokens.
[[ $HOME == /* && $HOME != *[[:space:]:\$]* ]] || fail 'Unsupported home directory for LD_PRELOAD.'

root=$HOME/.ramulus-firefox-proot
profile=$root/$port
for dir in "$root" "$profile"; do
    mkdir -p -- "$dir"
    [[ ! -L $dir && -O $dir && $(stat -c %a "$dir") == 700 ]] || fail "Expected private directory $dir"
done
exec 9<"$profile"
flock -w 100 9 || fail 'Another launch is in progress.'

window() {
    local lock pid
    lock=$(readlink "$profile/lock") || return 1
    pid=${lock##*+}
    [[ $pid =~ ^[1-9][0-9]*$ && -O /proc/$pid ]] || return 1
    [[ $(readlink "/proc/$pid/exe") == /usr/lib/firefox-esr/firefox-esr ]] || return 1
    grep -zFxq -- "$profile" "/proc/$pid/cmdline" || return 1
    wmctrl -lpx | awk -v p="$pid" -v ready="${1:-}" '
        $3 == p && tolower($4) ~ /firefox/ && (!ready || /Ramulus/) {print $1; exit}'
}

id=$(window || :)
if [[ -n $id ]]; then
    wmctrl -i -a "$id"
    [[ -n $(window ready || :) ]] || fail 'The profile is in use. Check the active Firefox tab.'
    exit 0
fi

url=http://127.0.0.1:$port/
curl -q --noproxy '*' -fsS --max-time 5 -o /dev/null "$url" || fail 'Start the local Workbench first.'
tmp=$(mktemp "$profile/compat.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cc -std=c11 -O2 -Wall -Wextra -Werror -fPIC -shared -fstack-protector-strong \
    -I/usr/include/freetype2 -Wl,-z,relro,-z,now,-z,noexecstack,-z,defs \
    "$(dirname "$0")/compat.c" -ldl -l:libfreetype.so.6 -o "$tmp"
mv -fT -- "$tmp" "$profile/compat.so"

if [[ ! -e $profile/user.js ]]; then
    # Avoid speculative processes, disk cache traffic and expensive software animation on PRoot.
    cat > "$profile/user.js" <<'PREFS'
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.firstrunSkipsHomepage", true);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("browser.startup.page", 0);
user_pref("browser.sessionstore.resume_from_crash", false);
user_pref("browser.newtab.preload", false);
user_pref("dom.ipc.processCount", 2);
user_pref("dom.ipc.processPrelaunch.enabled", false);
user_pref("dom.ipc.forkserver.enable", false);
user_pref("network.dns.disablePrefetch", true);
user_pref("network.prefetch-next", false);
user_pref("browser.cache.disk.enable", false);
user_pref("gfx.webrender.software", true);
user_pref("ui.prefersReducedMotion", 1);
user_pref("layout.frame_rate", 24);
PREFS
    if [[ ${LANGUAGE:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}} == zh_CN* ]]; then
        echo 'user_pref("intl.accept_languages", "zh-CN,zh,en-US,en");' >> "$profile/user.js"
    fi
fi

# Keep Host credentials, other preloads and sandbox overrides out of Firefox.
session=("HOME=$HOME" "USER=$(id -un)" "PATH=$PATH" "DISPLAY=$DISPLAY" "LANG=${LANG:-C.UTF-8}")
for key in XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR XDG_CURRENT_DESKTOP \
           XDG_SESSION_TYPE GTK_IM_MODULE GDK_SCALE GDK_DPI_SCALE XMODIFIERS; do
    [[ -z ${!key:-} ]] || session+=("$key=${!key}")
done
setsid -f env -i "${session[@]}" LD_PRELOAD="$profile/compat.so" /usr/lib/firefox-esr/firefox-esr \
    --new-instance --profile "$profile" --new-window "$url" \
    </dev/null >"$profile/startup.log" 2>&1 9>&-
deadline=$((SECONDS + 90))
while (( SECONDS < deadline )); do
    [[ -z $(window ready || :) ]] || exit 0
    sleep 0.5
done
fail "Could not confirm a Ramulus tab. Check $profile/startup.log"
