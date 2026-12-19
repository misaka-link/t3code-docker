#!/bin/sh
set -eu

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
CODER_USER="coder"
CODER_HOME="${CODER_HOME:-/home/coder}"
T3GW_DATA_DIR="${T3GW_DATA_DIR:-/data/gateway}"
T3CODE_HOME="${T3CODE_HOME:-/data/t3}"
T3GW_PROVIDERS_DIR="${T3GW_PROVIDERS_DIR:-/data/providers}"
T3GW_SNAPSHOTS_DIR="${T3GW_SNAPSHOTS_DIR:-/data/snapshots}"
T3_WORKSPACE="${T3_WORKSPACE:-/workspace}"
DBUS_RUNTIME_DIR="/run/t3-dbus"

# 1. Align unprivileged `coder` UID/GID with host PUID/PGID so bind-mounted /workspace stays clean
if [ "$(id -u)" = "0" ]; then
  current_gid="$(id -g "$CODER_USER" 2>/dev/null || echo 1000)"
  current_uid="$(id -u "$CODER_USER" 2>/dev/null || echo 1000)"
  if [ "$PGID" != "$current_gid" ]; then
    groupmod -o -g "$PGID" "$CODER_USER" 2>/dev/null || true
  fi
  if [ "$PUID" != "$current_uid" ]; then
    usermod -o -u "$PUID" "$CODER_USER" 2>/dev/null || true
  fi

  # 2. Enforce strict kernel DAC boundary: /data/gateway & /data/snapshots are 0700 (unreadable by coder/agents!)
  mkdir -p "$T3GW_DATA_DIR" "$T3GW_SNAPSHOTS_DIR"
  chmod 0700 "$T3GW_DATA_DIR" "$T3GW_SNAPSHOTS_DIR"
  chown root:root "$T3GW_DATA_DIR" "$T3GW_SNAPSHOTS_DIR"

  # 3. Prepare top-level mount roots with no-dereference ownership, then execute all inner
  #    file/symlink operations as unprivileged `coder` to prevent symlink/TOCTOU clobbering
  mkdir -p "$T3CODE_HOME" "$T3GW_PROVIDERS_DIR" "$CODER_HOME" "$T3_WORKSPACE"
  chown -h "$PUID:$PGID" "$T3CODE_HOME" "$T3GW_PROVIDERS_DIR" "$CODER_HOME"
  chown -h "$PUID:$PGID" "$T3_WORKSPACE" 2>/dev/null || true

  if [ "$PUID" != "$current_uid" ] || [ "$PGID" != "$current_gid" ]; then
    chown -RP "$PUID:$PGID" "$T3CODE_HOME" "$T3GW_PROVIDERS_DIR" "$CODER_HOME" 2>/dev/null || true
  fi

  # Prepare private runtime directory for Gateway's supervised shared D-Bus session
  # (lifecycle of dbus-daemon & gnome-keyring-daemon is owned by Gateway's SecretServiceSupervisor)
  if command -v dbus-daemon >/dev/null 2>&1; then
    if [ -L "$DBUS_RUNTIME_DIR" ]; then
      rm -f "$DBUS_RUNTIME_DIR"
    fi
    mkdir -p "$DBUS_RUNTIME_DIR"
    chown -h "$PUID:$PGID" "$DBUS_RUNTIME_DIR"
    chmod 0700 "$DBUS_RUNTIME_DIR"
  fi

  gosu "$CODER_USER" env \
    T3CODE_HOME="$T3CODE_HOME" \
    T3GW_PROVIDERS_DIR="$T3GW_PROVIDERS_DIR" \
    CODER_HOME="$CODER_HOME" \
    T3_WORKSPACE="$T3_WORKSPACE" \
    sh -ceu '
      mkdir -p \
        "$T3CODE_HOME/userdata" \
        "$T3CODE_HOME/bin" \
        "$T3CODE_HOME/runtime/versions" \
        "$T3CODE_HOME/.staging" \
        "$T3CODE_HOME/.keyrings" \
        "$T3GW_PROVIDERS_DIR/npm-global" \
        "$T3GW_PROVIDERS_DIR/mise" \
        "$T3GW_PROVIDERS_DIR/mise-config" \
        "$T3GW_PROVIDERS_DIR/cargo" \
        "$T3GW_PROVIDERS_DIR/rustup" \
        "$CODER_HOME/.local/bin" \
        "$CODER_HOME/.local/share" \
        "$CODER_HOME/.config"

      # Maintain a version-agnostic `$T3CODE_HOME/bin/t3` shim that delegates to `runtime/current`
      tmp_shim="$T3CODE_HOME/bin/.t3.tmp.$$"
      cat > "$tmp_shim" <<EOF
#!/bin/sh
# Managed by T3 Docker Gateway: dynamically delegates to active runtime/current slot.
default_home='"'"'${T3CODE_HOME}'"'"'
home="\${T3CODE_HOME:-\$default_home}"
export T3CODE_HOME="\$home"
if [ -x "\$home/runtime/current/t3" ]; then
  export T3CODE_CLI_PATH="\$home/bin/t3"
  exec "\$home/runtime/current/t3" "\$@"
fi
if [ -x "\$home/runtime/current/t3-server-launcher" ]; then
  exec "\$home/runtime/current/t3-server-launcher" "\$@"
fi
echo "Active T3 Code runtime not found under \$home/runtime/current" >&2
exit 127
EOF
      chmod 0755 "$tmp_shim"
      mv -f "$tmp_shim" "$T3CODE_HOME/bin/t3"
      ln -sfn "$T3CODE_HOME/bin/t3" "$CODER_HOME/.local/bin/t3"

      # Persist unlocked GNOME keyring under $T3CODE_HOME/.keyrings
      chmod 0700 "$T3CODE_HOME/.keyrings"
      if [ ! -L "$T3CODE_HOME/.keyrings/login.keyring" ] && [ ! -f "$T3CODE_HOME/.keyrings/login.keyring" ]; then
        printf "login" > "$T3CODE_HOME/.keyrings/default"
        printf "[keyring]\ndisplay-name=login\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n" > "$T3CODE_HOME/.keyrings/login.keyring"
        chmod 0600 "$T3CODE_HOME/.keyrings/default" "$T3CODE_HOME/.keyrings/login.keyring"
      fi
      if [ ! -e "$CODER_HOME/.local/share/keyrings" ] && [ ! -L "$CODER_HOME/.local/share/keyrings" ]; then
        ln -s "$T3CODE_HOME/.keyrings" "$CODER_HOME/.local/share/keyrings"
      fi
      if [ ! -e "$CODER_HOME/workspace" ] && [ ! -L "$CODER_HOME/workspace" ]; then
        ln -s "$T3_WORKSPACE" "$CODER_HOME/workspace"
      fi

      # 4. Seed bundled T3 Code release into persistent volume (and upgrade CLI-only slot to .deb when running full)
      if [ -d "/opt/t3-seed" ] && [ -f "/opt/t3-seed/.seed-version" ]; then
        seed_ver="$(cat /opt/t3-seed/.seed-version)"
        target_slot="$T3CODE_HOME/runtime/versions/$seed_ver"
        needs_seed=0
        if [ ! -f "$target_slot/.install-complete" ]; then
          needs_seed=1
        elif [ -f "/opt/t3-seed/slot/t3-server-launcher" ] && [ ! -f "$target_slot/t3-server-launcher" ]; then
          needs_seed=1
        elif [ -f "$target_slot/t3-server-launcher" ] && ! "$target_slot/t3-server-launcher" --version >/dev/null 2>&1; then
          needs_seed=1
        elif [ ! -f "$target_slot/t3-server-launcher" ] && [ ! -x "$target_slot/t3" ]; then
          needs_seed=1
        fi

        if [ "$needs_seed" = "1" ]; then
          rm -rf "$target_slot"
          cp -a "/opt/t3-seed/slot" "$target_slot"
          printf "%s\n" "$seed_ver" > "$target_slot/.install-complete"
        fi
        if [ ! -L "$T3CODE_HOME/runtime/current" ] || [ ! -e "$T3CODE_HOME/runtime/current" ]; then
          ln -sfn "$target_slot" "$T3CODE_HOME/runtime/current"
        fi
      fi

      # Ensure every unpacked .deb slot exposes a `t3` entrypoint matching upstream pinnedRuntimePaths
      for slot_dir in "$T3CODE_HOME/runtime/versions"/*; do
        if [ -d "$slot_dir" ] && [ -x "$slot_dir/t3-server-launcher" ] && [ ! -x "$slot_dir/t3" ]; then
          cp -a "$slot_dir/t3-server-launcher" "$slot_dir/t3"
          chmod 0755 "$slot_dir/t3"
        fi
      done
    '

  export CODER_USER="coder"
fi

# Never let Gateway inherit unmanaged NODE_ENV, DISPLAY, LC_ALL, LANGUAGE, ELECTRON_RUN_AS_NODE,
# or DBUS_SESSION_BUS_ADDRESS (direct `docker exec` processes still receive Dockerfile's DBUS_SESSION_BUS_ADDRESS)
unset NODE_ENV DISPLAY LC_ALL LANGUAGE ELECTRON_RUN_AS_NODE DBUS_SESSION_BUS_ADDRESS

exec node /opt/t3-gateway/packages/gateway/dist/index.js
