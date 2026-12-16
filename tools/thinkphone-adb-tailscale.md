# ThinkPhone: wireless ADB over Tailscale (guide for the user)

Goal: let haswell reach the Motorola ThinkPhone with `adb` from anywhere on the Tailscale network, so the
Rust server (`tools/build-server-android.ps1`) can be installed and checked without a USB cable.

Claude does **not** turn any of this on. Every step on the phone is done by you, by hand.

## ⚠ Cyber approval first

Ask cyber before starting. Each of these can be refused:

- **Developer options and wireless debugging.** ADB gives whoever is paired full shell access to the phone:
  install apps, read app data, change settings.
- **The Tailscale app on the phone.** This is an app install, so it falls under the rule that every installed
  app needs cyber approval. Without it the phone has no Tailscale IP, and this guide does not apply.
  The fallback is ADB over the local Wi-Fi from a PC on the same network.
- **The ThinkPhone's enterprise security (ThinkShield / Moto Secure) or a company policy** may block
  developer options entirely. If the menu is missing or greyed out, stop and ask cyber or IT.

Keep the risk small:
- Restrict the phone's ADB port to haswell only with a Tailscale ACL.
- Turn wireless debugging off when it isn't being used.
- Revoke the pairing when the work is done (Developer options → *Revoke USB debugging authorizations*).

## Requirements

- Android 11 or newer (wireless debugging was introduced in Android 11).
- The phone connected to Wi-Fi. Android only enables wireless debugging while connected to Wi-Fi, even when
  the connection itself goes through Tailscale.
- The Tailscale app installed on the phone and logged in to the same tailnet as haswell.
- On haswell, `adb` at `C:\Android\sdk\platform-tools\adb.exe`.

## Steps

### 1. Enable developer options (once)
*Settings → About phone* → tap **Build number** 7 times → enter the PIN when asked.

### 2. Turn on wireless debugging
*Settings → System → Developer options* → **Wireless debugging** → on → accept *"Allow on this network"*.

The wireless debugging screen shows **IP address & Port**, e.g. `192.168.x.x:37xxx`.
This is the **connect port**. It changes every time wireless debugging is turned on, and after a reboot.

### 3. Get the phone's Tailscale IP
In the Tailscale app, note the phone's IP (`100.x.y.z`). From now on, use this IP instead of the Wi-Fi IP.

### 4. Pair (once per computer)
On the phone: *Wireless debugging → Pair device with pairing code*. The phone shows:
- a 6-digit **code**
- a **pairing port**, different from the connect port

On haswell:

```
adb pair 100.x.y.z:<pairing-port>
# type the 6-digit code when asked
```

Expected: `Successfully paired to ...`. Pairing must use the explicit IP and port, because automatic
discovery (mDNS) does not work across Tailscale.

### 5. Connect
```
adb connect 100.x.y.z:<connect-port>
adb devices          # should list 100.x.y.z:<port>  device
```

Every later session only needs step 5, as long as the pairing is still valid. If wireless debugging was
turned off or the phone rebooted, first read the new connect port on the phone.

## Problems

| Symptom | Likely cause |
|---|---|
| `failed to connect` | The connect port changed: read it again on the phone. Or Tailscale is off on the phone or on haswell. |
| `adb pair` timeout | The pairing dialog was closed on the phone (the code expires), or you used the connect port instead of the pairing port. |
| Wireless debugging turns itself off | The phone changed Wi-Fi network or lost Wi-Fi. |
| Device shows `unauthorized` | Pairing was revoked: repeat step 4. |
| Developer options missing or greyed out | Blocked by company policy: ask cyber or IT. |

## Turn it off when done
- Developer options → **Wireless debugging** → off.
- Optional: Developer options → **Revoke USB debugging authorizations**.
