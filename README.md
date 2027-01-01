# Resource Meter

![Resource Meter listing icon](icon.png)

A GNOME Shell extension that shows CPU, memory, GPU, disk and network usage, plus temperatures, in the top bar. Each
sensor gets its own icon and value, which turns orange at a warning threshold and red at a critical one, so a busy
resource stands out at a glance.

Clicking the indicator opens a menu that lists every sensor with its full reading, such as `RAM 95% (30.3/31.8GiB)`,
with shortcuts to GNOME System Monitor and the extension's preferences. A sensor with no reading yet shows
`Unavailable` in the menu.

## Features

* **Processor**: CPU usage and CPU package temperature
* **Memory**: RAM and swap usage
* **Graphics**: VRAM usage for each NVIDIA or AMD GPU, plus load and temperature when the GPU reports them
* **Storage**: space used on each mounted drive, and the read and write rates of each physical disk
* **Network**: download and upload rates for each physical network interface
* Per-sensor thresholds, display format, units, decimal places and an optional label
* Averaging and a switch-back margin to stop values and colours from flickering
* A choice of where the indicator sits in the top bar

A new install shows CPU, RAM and swap. Every sensor is optional and can be added more than once, for example to watch
two drives or two GPUs side by side.

CPU usage and disk and network rates need two samples, so they appear after the first update interval. Memory, disk
space and temperatures can show on the first reading. Until at least one sensor has a value, the top bar shows a
processor icon.

## Requirements

* GNOME Shell 48, 49, 50 or 51 (tested on 51)
* NVIDIA GPUs: `nvidia-smi` on the `PATH`, which comes with the proprietary driver
* AMD GPUs: the `amdgpu` kernel driver, read through sysfs
* CPU temperature: one of the `coretemp` (Intel), `k10temp` or `zenpower` (AMD), or `cpu_thermal` (Arm) hwmon
  drivers

Integrated Intel graphics share system RAM and have no VRAM of their own, so they are not listed. Preferences can
still name an NVIDIA card from the kernel when `nvidia-smi` is missing; reading that card needs `nvidia-smi`.

## Installation

### From source

You need `git`, `make` and the `gnome-extensions` tool, which ships with GNOME Shell.

```sh
git clone https://github.com/jaseeey/gnome-resource-meter.git
cd gnome-resource-meter
make install
```

Log out and back in so GNOME Shell finds the new extension, then turn it on in the Extensions app or with:

```sh
gnome-extensions enable resource-meter@jasey.io
```

To update, pull the latest changes, run `make install` again and log out and back in. GNOME Shell keeps an
extension's code loaded until the session ends, so new code only takes effect after logging back in.

### Uninstalling

```sh
gnome-extensions uninstall resource-meter@jasey.io
```

## Configuration

Open the preferences from the indicator's menu, or from the Extensions app.

### Sensors

Add sensors with the **+** button. They appear in the top bar in list order, and can be reordered by dragging. Drives
are named after the partition they live on, such as `Disk (/home on sda1)`, looking through LUKS and LVM layers to the
physical partition.

Sensors can have these settings. Preferences omit a setting that does not apply:

| Setting            | What it does                                                                                       |
|--------------------|----------------------------------------------------------------------------------------------------|
| **Label**          | A short name shown in square brackets before the value, such as `[Work] 54%`. Press Apply to save  |
| **Show**           | A percentage (`95%`), the value (`30.3GiB`), value/max (`30.3/31.8GiB`) or both                    |
| **Units**          | For rates: automatic bits (`Kbps` to `Gbps`), automatic bytes (`KB/s` to `GB/s`) or one fixed unit |
| **Decimal places** | 0 to 2; sizes default to 1 and everything else to 0. Hidden for CPU usage and GPU load             |
| **Warning**        | Where the value turns orange. See the defaults below                                               |
| **Critical**       | Where the value turns red. See the defaults below                                                  |

CPU usage and GPU load are always shown as percentages, and temperatures and disk rates always as values. Network
sensors without a link speed, such as Wi-Fi or a disconnected interface, are always shown as the rate. Preferences
omit Show for those sensors, and for CPU usage, GPU load, temperatures and disk rates. Percentages are whole numbers.

Default thresholds:

* Usage and sizes: warning 75%, critical 90%
* Temperatures: warning 80°C, critical 95°C
* Rates: 75% and 90% of the maximum rate. For a network sensor that is the link speed. When the maximum is unknown,
  the defaults are 750 and 900 in the stored unit (Mbps for network, MB/s for disk)

Size thresholds can be entered as a percentage or as a size, and the two stay in step. Warning stays at or below
critical. Rate thresholds use the sensor's fixed unit, or Mbps (network) or MB/s (disk) when the unit is automatic.
When a network interface reports a link speed, its thresholds can also be entered as a percentage of that speed.
When the link speed is unknown, the sensor shows only the rate and takes its thresholds as a rate.

### General

| Setting                 | What it does                                                                                         | Default |
|-------------------------|------------------------------------------------------------------------------------------------------|---------|
| **Update interval**     | Seconds between readings, from 1 to 10                                                               | 2       |
| **Average over**        | Readings averaged before a value is shown, from 1 to 10, to smooth out spikes                        | 1       |
| **Switch-back margin**  | How far below a threshold, as a percentage of it, a value must fall to lose its colour, from 0 to 20 | 5%      |
| **Top-bar area**        | The left, centre or right of the top bar                                                             | Right   |
| **Position in top bar** | The order among the other icons in that area, from 0 to 20, where 0 is first                         | 0       |

### Units

RAM, swap and VRAM are shown in binary units (GiB, 2^30 bytes), as memory is sized and GNOME System Monitor reports it,
so a 32GB graphics card shows as 32GiB. Drives are shown in decimal units (GB, 10^9 bytes), as they are sold and as
Files reports them. The larger unit takes over once the rounded value reaches 1000GB or 1024GiB, so 999.96GB with one
decimal place shows as 1TB.

## How it works

The extension reads everything locally and makes no network requests:

* CPU, memory and swap from `/proc/stat` and `/proc/meminfo`
* Disk space from the mounted filesystems, and disk rates from `/proc/diskstats`
* Network rates from `/proc/net/dev`, and link speeds from `/sys/class/net`
* CPU temperature from hwmon in `/sys/class/hwmon`
* NVIDIA GPUs from `nvidia-smi`, and AMD GPUs (including their temperature) from `/sys/class/drm`

`nvidia-smi` runs while a GPU sensor is configured, and when a GPU sensor is added in preferences. Opening preferences
lists GPUs from the kernel, and runs `nvidia-smi` only when a GPU sensor is already configured and the cards are
awake, or when a GPU sensor is being added. Once the NVIDIA GPUs are known, `nvidia-smi` is skipped while every NVIDIA
card is runtime-suspended, as on hybrid-graphics laptops, so the GPU is not woken. The card then shows 0 VRAM and 0
load, and its temperature is left out. A suspended AMD GPU still reports VRAM; load is shown as 0 and temperature is
left out. A GPU that cannot be read drops out of the top bar and returns once reads succeed.

## Troubleshooting

* **A sensor is missing from the + menu**: the hardware or driver it needs was not found; see
  [Requirements](#requirements). Load and temperature appear only when the GPU reports them.
* **CPU, disk rate or network sensors are missing just after enabling**: they appear after the first update interval,
  once a second sample exists.
* **An NVIDIA sensor is listed but stays unavailable**: `nvidia-smi` is missing or failed; see
  [Requirements](#requirements).
* **The indicator does not appear after installing**: log out and back in, then check that the extension is turned
  on with `gnome-extensions info resource-meter@jasey.io`.
* **Changes do not show after reinstalling**: log out and back in; GNOME Shell cannot reload an extension's code in
  a running session.
* **Anything else**: errors are written to the GNOME Shell log, which you can follow with
  `journalctl -f -o cat /usr/bin/gnome-shell`. Please include the relevant lines when reporting an issue.

## Development

```sh
make test     # run the tests
make pack     # build resource-meter@jasey.io.shell-extension.zip
make install  # build and install for the current user
make clean    # remove build output
```

The tests need `gjs` and `glib-compile-schemas`. They cover the parsers, formatting and settings with sample data in
`tests/sampler.test.js` and temporary directories, plus a few smoke checks against the live `/proc` files.

To try changes without logging out, run `make install`, then start a separate GNOME Shell in a window. Each run is a
fresh session that loads the installed code:

```sh
dbus-run-session gnome-shell --devkit --wayland
```

Source layout:

* `src/extension.js`: the top-bar indicator and its menu
* `src/prefs.js`: the preferences window
* `src/sampler.js`: reading and formatting system data
* `src/sensors.js`: sensor definitions, settings and display rules
* `src/schemas/`: the GSettings schema
* `src/metadata.json`: the extension UUID, Shell versions and settings schema
* `src/stylesheet.css` and `src/stylesheet-light.css`: top-bar and menu colours
* `src/icons/`: symbolic icons and their CC0 licence files
* `icon.png`: the listing icon for GNOME Extensions

Bug reports and pull requests are welcome at
[github.com/jaseeey/gnome-resource-meter](https://github.com/jaseeey/gnome-resource-meter/issues).

## Credits

The CPU, RAM, swap, download and upload icons come from the GNOME System Monitor extension, and the rest were drawn for
this extension. All icons are CC0; see `src/icons/*.license`.

## Licence

GPL-2.0-or-later; see `LICENSE`.
