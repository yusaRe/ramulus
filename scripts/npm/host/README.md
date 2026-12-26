[简体中文](README.zh-CN.md)

# Ramulus Host

Run the Host, browser Workbench, CLI, terminal and search tools on your own machine. Your projects and Agent accounts stay on the server. Install Git and the Agent CLIs you need as the same user.

## Guided installation and pairing

For a release with guided Linux setup, use a private terminal as a regular user on glibc Linux x64 or ARM64. The installer needs Bash, curl, tar and GNU core utilities. Review the [installer](https://ramulus.dev/install.sh) before running it.

```sh
curl -fsSL https://ramulus.dev/install.sh | bash
```

The installer checks the matching portable archive's size and SHA-256, then installs under `~/.local/opt/ramulus-host`. It leaves an existing installation untouched. Without an interactive terminal it stops after installation. To continue, run `~/.local/opt/ramulus-host/ramulus-host onboard`.

1. Choose **Workstation** for a fresh virtual desktop, browser detection, FFmpeg and Chinese font support, or **Development server** for projects, terminals and Agents with no desktop dependencies. The default is Workstation. Below 1 GiB of available memory, the guide recommends Development server. Both choices remain available. On Debian and Ubuntu, review missing system packages in apt. Minimal images may also ask for the system time zone. If installation is interrupted, finish the package manager's recovery steps and rerun `onboard`. If fontconfig reports no Simplified Chinese font, the workstation plan requests Noto CJK fonts. Debian includes Chromium in the workstation plan. Where snapd is available, Ubuntu offers a separate Chromium installation. Other distributions need their own package manager. Install and sign in to your preferred Agent CLIs as the same user.
2. At the default location, port and profile, the guide offers a systemd user service when a user manager is running and no service is registered. Otherwise, keep the foreground terminal open. A verified running Host goes directly to pairing.
3. Choose access separately for each trusted device. **Personal device** grants access to Host files, all workspaces, Computer, administration and Agent dispatch. **Coding** allows reading, operating and dispatching to all current and future workspaces. Both can run commands as your Linux user. Use the Workbench's device invitation settings for narrower permissions. Press Enter at the device prompt to skip.
4. The first two choices use your configured encrypted Relay or enable the official Relay. No public port is required. Paste the invitation into **Pair a computer** on Desktop or Mobile, scan the QR code when it fits your terminal, or open an HTTPS invitation in your browser. A self-hosted Relay without a web shell can return an app link. If the terminal font breaks the QR code, paste the link or reduce the terminal font size before generating another invitation. Verify the fingerprint and permissions before confirming. For a local browser over an SSH tunnel instead, choose **3** and follow the printed instructions.

For full access from your own devices, choose **4 My Ramulus account**. If the portable Host is already running, use `./ramulus-host connect` or `./ramulus-host-nightly connect` from its installation directory. For a custom port, add `--port <port>` before `connect`. Keep the terminal open and follow the link on another device, or enter the code in **Settings → Ramulus Account → Approve sign-in on another computer**. Only approve your own request when both codes match. A signed-in Host skips this step. The guide asks separately before enabling the official encrypted Relay and checks the Host list. Choose `y` for access across networks or press Enter to keep the current network settings. Sign in to the same account on your phone or tablet and choose **Connect** when a route appears.

Invitations are private, expire after ten minutes and work once. For another device, select another invitation or use `~/.local/opt/ramulus-host/ramulus-host connect` in a second terminal. If Relay setup is unavailable, check `./ramulus-host cli host relay` or choose SSH. Use **Device pairing** to review and revoke individual devices. Keep links and QR codes out of logs, recordings and shared terminals.

## Linux without Node or npm

Use the portable `.tar.gz` for glibc Linux. Choose `arm64` for aarch64 or `x64` for x86_64. Download the matching checksum from the same release. In a fresh directory, replace `ARCHIVE` with the downloaded filename.

```sh
sha256sum -c ARCHIVE.sha256 && tar -xzf ARCHIVE
cd ramulus-host
./ramulus-host
```

Keep this terminal open. No root privileges, system Node, Desktop or system service are required.

## Servers with Node

You can use the [general launcher](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/README.md) on supported platforms with Node 24.x from 24.22.2 and tar. Run `npx --yes --ignore-scripts ramulus-ai --port 14317 serve`. The launcher downloads and verifies the runtime as needed. Pair with `npx --yes --ignore-scripts ramulus-ai --port 14317 host pair` from a second terminal. On Linux, use glibc on ARM64 or x64. The steps below use the portable archive.

## Bundled tools

Portable Beta 3 includes Node, `uv`, `uvx` and `rg`. Builds starting with portable Beta 4 also include npm and npx. In these builds the Workbench terminal inherits the Host's tool path in an interactive, non-login shell. Your interactive shell configuration can still change that path. To check the tools from SSH, run the following commands in the extracted directory.

```sh
./bin/npm --version
./bin/npx --version
./bin/uvx --version
./bin/rg --version
```

These commands leave the system PATH unchanged. New npm and Python packages can require network access. Install your own Git and Agent CLIs outside the extracted directory so they survive upgrades.

## Computer on Linux

The x64 and ARM64 Linux archives include `bin/ramulus-computer`. Use the same Host profile, SSH tunnel and pairing steps below in all modes.

- **Server only** — `./ramulus-host` works without a desktop. Projects, Agents and the Workbench terminal stay available. Browser can use an installed Chromium-based browser headlessly. For a nonstandard installation set `RAMULUS_BROWSER_BIN` to its absolute executable path.
- **Existing desktop** — Start the Host from a terminal in the local X11 session. It starts Computer automatically. An SSH-forwarded display such as `localhost:10.0` does not qualify. For a user service, make the graphical session's `DISPLAY`, `XAUTHORITY`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` available to the service and restart it after login.
- **Wayland** — XWayland may only show X11 applications. For experimental native capture and input, run `RAMULUS_COMPUTER_ENABLE_WAYLAND=1 ./ramulus-host` in the session with `WAYLAND_DISPLAY` and the session bus available. Keep `DISPLAY` if the compositor provides XWayland. For Sway or another wlroots compositor, use `./ramulus-host setup --wlroots` to check `wtype` for keyboard input and `grim` for fallback capture in place of virtual desktop tools. Add `--install` on Debian or Ubuntu to request them. Capture, control and permission prompts depend on the compositor.

### Virtual desktop on a headless server

Run `setup` to check the driver, desktop tools and Git before starting a Host. Add `--browser` to require a supported browser too. The check prints any missing commands or shared library. Use `--json` for scripts. Exit 0 means the requested prerequisites were found, 1 means a check failed. These checks do not launch a desktop or create a profile.

On Debian or Ubuntu, add `--install` to update the apt index, run the displayed package installation through apt and check again. The launcher uses sudo for the package manager when needed. Review the system prompt. Debian can install Chromium with `--browser`. On Ubuntu, install your preferred Chrome or Chromium separately. On other distributions, use the reported missing tools and your package manager. Run the Host as a regular user.

```sh
./ramulus-host setup
./ramulus-host setup --install
./ramulus-host serve --virtual-desktop
```

Stop a running Host before switching modes. In the paired Workbench, open **Computer** and select the **1440 × 900 display** to use the terminal. Some programs, including xterm, can ignore background keystrokes targeted at one window. Start other graphical applications from that terminal or the Workbench terminal. For the portable user service, append `--virtual-desktop` to the unit's `ExecStart` command before enabling it.

The launcher starts Xvfb with private X authorization and TCP disabled, a session bus, Openbox and a terminal. These apps run with your Linux account's access to files and programs. Save your work before stopping or restarting the Host. Each launch creates a fresh desktop. Omit the flag to return to normal server mode.

After installing Chromium, run `./ramulus-host cli browser status` to refresh browser detection without restarting. For remote Browser video, an optional system `ffmpeg` with `libvpx` enables the WebRTC path on supported connections.

Check the connection menu in the Workbench when a remote view updates slowly. Free Relay limits Computer to muted snapshots at up to one frame every two seconds. Browser uses periodic previews on a metered Relay. Installing FFmpeg does not change these limits. For smoother interaction, use a reachable direct route where available.

Check `./ramulus-host cli computer status` and `./ramulus-host cli computer targets`. If startup fails, run `./bin/ramulus-computer --version` to check the shared libraries. Set `RAMULUS_COMPUTER_AUTOSTART=0` to disable automatic startup or `RAMULUS_COMPUTER_BIN` to an absolute replacement executable path. Driver source and rebuild instructions are in `legal/Ramulus-computer-source.tar.gz` and `legal/linux-driver-rebuild.txt`.

## Connect from your computer

1. Run the following command **on your computer**. Substitute your SSH alias or destination for `user@server`. Keep the tunnel open. A new profile listens only on loopback. Leave the cloud firewall closed to port 14317.

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
   ```

2. In a second terminal **on the server**, run `./ramulus-host pair` in the same directory. Open the private one-time link in your own browser on your computer. Keep the link out of chat, logs and shared terminals.
3. Reconnect using the same tunnel and browser at <http://127.0.0.1:14317>. Pair again only if the session expired, was revoked or the browser lost its data. To grant another device limited access, create a workspace invitation with the required permissions instead of sharing your own link.

## Keep it running

On a VPS with a running systemd user manager, you can place the extracted directory at `~/.local/opt/ramulus-host`. Stop the foreground Host with Ctrl+C first. To start at user login, review the included unit and run these commands from that directory.

```sh
mkdir -p ~/.config/systemd/user
cp -i ramulus-host.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ramulus-host.service
systemctl --user status ramulus-host.service
```

Use `systemctl --user disable --now ramulus-host.service` to turn it off. Running after the last logout depends on the server's user manager and linger policy. On UserLAnd or systems without systemd, use a persistent terminal such as tmux if available. Android can stop the Linux session. Restart the same command and reconnect. Do not run two supervisors for one profile.

## Inspect and upgrade

For a supervised installation use `ramulus-host patches status`, `ramulus-host patches on` or `ramulus-host patches off` with the service profile and port. The Nightly command is `ramulus-host-nightly`. Only signed releases selected for standalone services can switch when idle. Foreground sessions still need an explicit upgrade.

- Run `./ramulus-host status` or `./ramulus-host doctor` on the server. Use `./ramulus-host cli --help` for project commands.
- If a port is busy, pass `--port 15321` before each command and change both ports in the tunnel. By default each port has its own persistent profile at `~/.ramulus-host-preview/<port>`, separate from Desktop's data. Ports must be 1024–65535 excluding Desktop's 4317 and Nightly Desktop's 24784.
- Set `RAMULUS_HOME` consistently to a private absolute directory that does not overlap either Desktop installation or your `~/Ramulus` workspaces. A previously configured Host retains its LAN and Relay settings.
- Stop the Host, back up the profile and your workspaces, and unpack a verified update into a fresh directory. Use the same profile and port. Keep the old program and matching backup until you have verified the update. Removing the program leaves your data intact.

See [legal](legal/) for dependency and runtime notices.

## Nightly package versions

Desktop Nightly packages its matching Host, CLI and Web under the same `MAJOR.MINOR.PATCH-nightly.N` version and source commit. Nightly Host archives are not published as npm releases; the npm release train keeps its Stable and Beta version rules.

The standalone Nightly Host runs as `ramulus-host-nightly` on `127.0.0.1:24317` by default. Each port has a dedicated profile at `~/.ramulus-host-nightly/<port>`, even if both channels use the same port at different times. The portable Linux archive extracts into `ramulus-host-nightly/`. Adapt the command, tunnel port and directories above and use the separate `ramulus-host-nightly.service` unit.
