import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {
    cpuUsage,
    diskRates,
    netRates,
    readCpuTemperature,
    readCpuTimes,
    readDiskCounters,
    readDiskUsage,
    readGpus,
    readLinkSpeed,
    readMemory,
    readMountPoints,
    readNetCounters
} from './sampler.js';
import {
    formatSensor,
    formatTopBar,
    isGpuKind,
    isNetKind,
    kindTarget,
    loadSensors,
    sensorIcon,
    sensorLevel,
    sensorName,
    storageNames
} from './sensors.js';

const LEVEL_CLASSES = ['warning', 'critical'];
const MAX_AVERAGE_SAMPLES = 10;
const ALWAYS_READ = ['cpu', 'memory', 'swap'];

/**
 * Adds the resource monitor indicator to the top bar while the extension is enabled, in the area and position
 * chosen in the preferences.
 */
export default class ResourceMonitorExtension extends Extension {

    #settings = null;
    #indicator = null;
    /**
     * Creates the indicator and adds it to the top bar.
     */
    enable() {
        this.#settings = this.getSettings();
        this.#settings.connectObject(
            'changed::panel-box', () => this.#placeIndicator(),
            'changed::panel-index', () => this.#placeIndicator(),
            this
        );
        this.#placeIndicator();
    }

    /**
     * Replaces the indicator so it sits in the configured top-bar area and position.
     */
    #placeIndicator() {
        this.#indicator?.destroy();
        this.#indicator = new Indicator(this);
        const index = this.#settings.get_uint('panel-index');
        Main.panel.addToStatusArea(this.uuid, this.#indicator, index, this.#settings.get_string('panel-box'));
    }

    /**
     * Destroys the indicator.
     */
    disable() {
        this.#settings.disconnectObject(this);
        this.#settings = null;
        this.#indicator.destroy();
        this.#indicator = null;
    }
}

/**
 * A top-bar button that shows one icon and value per configured sensor, lists every sensor's full reading in its menu,
 * and polls the resources on a shared timer.
 */
class Indicator extends PanelMenu.Button {

    static {
        GObject.registerClass(this);
    }

    #extension;
    #settings;
    #iconDir;
    #box;
    #placeholder;
    #menuSection;
    #sensors = [];
    #readings = new Map();
    #history = new Map();
    #levels = new Map();
    #names = new Map();
    #previousCpu = null;
    #previousNet = null;
    #previousDisk = null;
    #previousTime = 0;
    #hasRateSample = false;
    #netRates = new Map();
    #diskRates = new Map();
    #timerId = 0;
    #cancellable = new Gio.Cancellable();
    #isUpdating = false;
    #isReadingGpus = false;
    #lastGpuError = '';
    /**
     * Builds the top-bar button, its menu and the sensor sections, then starts polling.
     *
     * @param {Extension} extension - The extension that owns the indicator, used for metadata, settings and icons.
     */
    constructor(extension) {
        super(0.5, extension.metadata.name);
        this.#extension = extension;
        this.#settings = extension.getSettings();
        this.#iconDir = extension.dir.get_child('icons');
        this.#box = new St.BoxLayout();
        this.#placeholder = new St.Icon({
            style_class: 'system-status-icon',
            gicon: new Gio.FileIcon({file: this.#iconDir.get_child('processor-symbolic.svg')})
        });
        this.#box.add_child(this.#placeholder);
        this.add_child(this.#box);
        this.#buildMenu();
        this.#settings.connectObject('changed', (_settings, key) => this.#onSettingChanged(key), this);
        this.connect('destroy', () => this.#onDestroy());
        this.#start();
    }

    /**
     * Builds the menu section for sensor rows and the actions that open System Monitor and preferences.
     */
    #buildMenu() {
        this.#menuSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this.#menuSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Open System Monitor', () => this.#openSystemMonitor());
        this.menu.addAction('Preferences', () => this.#extension.openPreferences());
    }

    /**
     * Opens GNOME System Monitor and hides the overview.
     */
    #openSystemMonitor() {
        Shell.AppSystem.get_default().lookup_app('org.gnome.SystemMonitor.desktop')?.activate();
        Main.overview.hide();
    }

    /**
     * Builds the sensor rows, takes the first sample and starts the polling timer.
     *
     * @returns {Promise<void>} - Resolves once the indicator is polling.
     */
    async #start() {
        try {
            await this.#buildSections();
            if (this.#cancellable.is_cancelled()) return;
            await this.#update();
            if (this.#cancellable.is_cancelled()) return;
            this.#restartTimer();
        } catch (err) {
            if (!this.#cancellable.is_cancelled()) {
                throw err;
            }
        }
    }

    /**
     * Applies a settings change: restarts the timer, rebuilds the sensor rows, or redraws the current readings.
     *
     * @param {string} key - The settings key that changed.
     * @returns {Promise<void>} - Resolves once the indicator matches the new settings.
     */
    async #onSettingChanged(key) {
        try {
            if (key === 'update-interval') {
                this.#restartTimer();
            } else if (key === 'sensor-config' || key === 'sensors') {
                await this.#buildSections();
                if (this.#cancellable.is_cancelled()) return;
                this.#dropUnusedReadings();
                await this.#applySamples();
                if (this.#cancellable.is_cancelled()) return;
                this.#render();
                this.#updateGpusIfNeeded();
            } else if (key === 'average-samples' || key === 'switch-back-margin') {
                this.#render();
            }
        } catch (err) {
            if (!this.#cancellable.is_cancelled()) {
                throw err;
            }
        }
    }

    /**
     * Drops stored readings and history for sensors that are no longer configured.
     */
    #dropUnusedReadings() {
        const kinds = new Set(this.#sensors.map(({sensor}) => sensor.kind));
        for (const kind of this.#readings.keys()) {
            if (!kinds.has(kind) && !ALWAYS_READ.includes(kind)) {
                this.#readings.delete(kind);
                this.#history.delete(kind);
            }
        }
        for (const kind of this.#levels.keys()) {
            if (!kinds.has(kind)) {
                this.#levels.delete(kind);
            }
        }
    }

    /**
     * Restarts the polling timer with the configured update interval.
     */
    #restartTimer() {
        this.#stopTimer();
        const interval = this.#settings.get_uint('update-interval');
        this.#timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this.#update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    /**
     * Samples CPU, memory, swap and rates, records the fresh non-GPU readings, redraws the indicator, and refreshes
     * GPUs when a GPU sensor is configured.
     *
     * @returns {Promise<void>} - Resolves once the non-GPU readings are drawn, or sooner when a sample is already running.
     */
    async #update() {
        if (this.#isUpdating) return;
        this.#isUpdating = true;
        try {
            // The first sample has no earlier counters, so CPU and rates stay hidden and are not averaged.
            const isFirstSample = this.#previousCpu === null;
            const cpuTimes = await readCpuTimes(this.#cancellable);
            if (this.#cancellable.is_cancelled()) return;
            const cpu = cpuUsage(this.#previousCpu, cpuTimes);
            this.#previousCpu = cpuTimes;
            const {memory, swap} = await readMemory(this.#cancellable);
            if (this.#cancellable.is_cancelled()) return;
            this.#setReading('cpu', isFirstSample ? null : {used: cpu, total: 1});
            this.#setReading('memory', memory);
            this.#setReading('swap', swap);
            await this.#sampleCounters();
            if (this.#cancellable.is_cancelled()) return;
            await this.#applySamples();
            if (this.#cancellable.is_cancelled()) return;
            if (!isFirstSample) {
                this.#record(kind => !isGpuKind(kind));
            }
            this.#render();
            this.#updateGpusIfNeeded();
        } catch (err) {
            if (!this.#cancellable.is_cancelled()) {
                throw err;
            }
        } finally {
            this.#isUpdating = false;
        }
    }

    /**
     * Reads network and disk counters and stores the rates since the previous sample.
     *
     * @returns {Promise<void>} - Resolves once the rates are stored.
     */
    async #sampleCounters() {
        const now = GLib.get_monotonic_time();
        const seconds = (now - this.#previousTime) / GLib.USEC_PER_SEC;
        const net = await readNetCounters(this.#cancellable);
        const disk = await readDiskCounters(this.#cancellable);
        this.#netRates = netRates(this.#previousNet, net, seconds);
        this.#diskRates = diskRates(this.#previousDisk, disk, seconds);
        this.#hasRateSample = this.#previousNet !== null;
        this.#previousNet = net;
        this.#previousDisk = disk;
        this.#previousTime = now;
    }

    /**
     * Rebuilds the top-bar sections and menu rows from the stored sensor configuration.
     *
     * @returns {Promise<void>} - Resolves once the rows are rebuilt.
     */
    async #buildSections() {
        for (const {section} of this.#sensors) {
            section.destroy();
        }
        this.#menuSection.removeAll();
        for (const [key, name] of await storageNames(this.#cancellable)) {
            this.#names.set(key, name);
        }
        this.#sensors = loadSensors(this.#settings).map(sensor => {
            const iconFile = this.#iconDir.get_child(`${sensorIcon(sensor.kind)}.svg`);
            const section = new Section(iconFile);
            const item = new SensorMenuItem(iconFile);
            this.#box.add_child(section);
            this.#menuSection.addMenuItem(item);
            return {sensor, section, item};
        });
    }

    /**
     * Applies the latest non-GPU samples to the configured sensors, hiding a sensor whose reading is not yet available.
     *
     * @returns {Promise<void>} - Resolves once the readings are applied.
     */
    async #applySamples() {
        const hasDiskSensor = this.#sensors.some(({sensor}) => sensor.kind.startsWith('disk:'));
        const mountPoints = hasDiskSensor ? await readMountPoints(this.#cancellable) : null;
        for (const {sensor: {kind}} of this.#sensors) {
            const target = kindTarget(kind);
            if (isNetKind(kind)) {
                const rate = this.#hasRateSample ? this.#netRates.get(target) : null;
                const used = kind.startsWith('net-down:') ? rate?.down : rate?.up;
                if (rate) {
                    const total = await readLinkSpeed(target, '/sys/class/net', this.#cancellable);
                    this.#setReading(kind, {used, total});
                } else {
                    this.#setReading(kind, null);
                }
            } else if (kind.startsWith('disk-')) {
                const rate = this.#hasRateSample ? this.#diskRates.get(target) : null;
                const used = kind.startsWith('disk-read:') ? rate?.read : rate?.write;
                this.#setReading(kind, rate ? {used, total: 0} : null);
            } else if (kind.startsWith('disk:')) {
                // An unmounted mount point is a plain directory, which would report its parent filesystem.
                this.#setReading(kind, mountPoints.has(target) ? await readDiskUsage(target, this.#cancellable) : null);
            } else if (kind === 'cpu-temp') {
                const temperature = await readCpuTemperature('/sys/class/hwmon', this.#cancellable);
                this.#setReading(kind, temperature === null ? null : {used: temperature, total: 0});
            }
        }
    }

    /**
     * Starts a GPU sample when a GPU sensor is configured, or clears stored GPU readings when none remain.
     */
    #updateGpusIfNeeded() {
        if (this.#sensors.some(({sensor}) => isGpuKind(sensor.kind))) {
            this.#updateGpus();
        } else {
            this.#storeGpus([]);
        }
    }

    /**
     * Reads GPU usage, load and temperature, then records and redraws the GPU readings.
     *
     * @returns {Promise<void>} - Resolves once the GPU readings are stored, or sooner when a read is already running.
     */
    async #updateGpus() {
        if (this.#isReadingGpus) return;
        this.#isReadingGpus = true;
        try {
            const {gpus, errors} = await readGpus(this.#cancellable);
            if (this.#cancellable.is_cancelled()) return;
            this.#logGpuErrors(errors);
            this.#storeGpus(gpus);
            this.#record(isGpuKind);
            this.#render();
        } finally {
            this.#isReadingGpus = false;
        }
    }

    /**
     * Logs GPU read errors once, until the set of messages changes.
     *
     * @param {Error[]} errors - The errors from the latest GPU read.
     */
    #logGpuErrors(errors) {
        const message = errors.map(err => err.message).join('; ');
        if (message && message !== this.#lastGpuError) {
            console.warn(`${this.#extension.uuid}: could not read GPUs: ${message}`);
        }
        this.#lastGpuError = message;
    }

    /**
     * Stores GPU, load and temperature readings and clears GPU sensors whose card is no longer present.
     *
     * @param {import('./sampler.js').GpuUsage[]} gpus - The GPUs from the latest read.
     */
    #storeGpus(gpus) {
        const readings = new Map();
        for (const gpu of gpus) {
            this.#names.set(`gpu:${gpu.id}`, gpu.name);
            readings.set(`gpu:${gpu.id}`, gpu);
            if (gpu.load !== null) {
                readings.set(`gpu-load:${gpu.id}`, {used: gpu.load, total: 100});
            }
            if (gpu.temperature !== null) {
                readings.set(`gpu-temp:${gpu.id}`, {used: gpu.temperature, total: 0});
            }
        }
        for (const kind of [...this.#readings.keys()].filter(isGpuKind)) {
            if (!readings.has(kind)) {
                this.#setReading(kind, null);
            }
        }
        for (const [kind, reading] of readings) {
            this.#setReading(kind, reading);
        }
    }

    /**
     * Stores a reading, or drops it and its history when the sensor has no current value.
     *
     * @param {string} kind - The sensor kind.
     * @param {import('./sampler.js').Usage|import('./sampler.js').GpuUsage|null} reading - The reading, or null.
     */
    #setReading(kind, reading) {
        if (reading) {
            this.#readings.set(kind, reading);
        } else {
            this.#readings.delete(kind);
            this.#history.delete(kind);
        }
    }

    /**
     * Records fresh samples for the sensors the predicate includes, keeping at most the configured history window.
     *
     * @param {function(string): boolean} isIncluded - Selects which sensor kinds to record.
     */
    #record(isIncluded) {
        // Only fresh samples are recorded, so re-applying samples after a settings change does not count one twice.
        for (const [kind, reading] of this.#readings) {
            if (isIncluded(kind)) {
                const samples = this.#history.get(kind) ?? [];
                samples.push(reading.used);
                this.#history.set(kind, samples.slice(-MAX_AVERAGE_SAMPLES));
            }
        }
    }

    /**
     * Redraws each sensor's top-bar section and menu row from the averaged reading and its usage level.
     */
    #render() {
        const margin = this.#settings.get_uint('switch-back-margin');
        for (const {sensor, section, item} of this.#sensors) {
            const reading = this.#averagedReading(sensor.kind);
            const name = sensorName(sensor.kind, this.#names);
            const level = reading ? sensorLevel(sensor, reading, this.#levels.get(sensor.kind), margin) : 'normal';
            this.#levels.set(sensor.kind, level);
            section.visible = Boolean(reading);
            if (reading) {
                section.setReading(formatTopBar(sensor, reading), level);
                section.accessible_name = sensor.label ? `${sensor.label}, ${name}` : name;
            }
            // The menu always shows the full reading, whatever the sensor shows in the top bar.
            item.setReading(name, reading ? formatSensor({...sensor, display: 'both'}, reading) : 'Unavailable', level);
        }
        this.#placeholder.visible = !this.#sensors.some(({section}) => section.visible);
    }

    /**
     * Averages the latest samples of a sensor, or returns the current reading when there is no history yet.
     *
     * @param {string} kind - The sensor kind.
     * @returns {import('./sampler.js').Usage|import('./sampler.js').GpuUsage|undefined} - The averaged reading, or
     *     undefined when the sensor has none.
     */
    #averagedReading(kind) {
        const reading = this.#readings.get(kind);
        const samples = (this.#history.get(kind) ?? []).slice(-this.#settings.get_uint('average-samples'));
        if (!reading || samples.length === 0) return reading;
        return {...reading, used: samples.reduce((total, value) => total + value, 0) / samples.length};
    }

    /**
     * Stops the polling timer and cancels an in-flight GPU read when the indicator is destroyed.
     */
    #onDestroy() {
        this.#stopTimer();
        this.#cancellable.cancel();
        this.#settings = null;
    }

    /**
     * Removes the polling timer when one is running.
     */
    #stopTimer() {
        if (this.#timerId) {
            GLib.source_remove(this.#timerId);
            this.#timerId = 0;
        }
    }
}

/**
 * One icon and value pair in the top bar, colored by its usage level.
 */
class Section extends St.BoxLayout {

    static {
        GObject.registerClass(this);
    }

    #label;
    /**
     * Creates the icon and the label.
     *
     * @param {Gio.File} iconFile - The symbolic icon file to show beside the value.
     */
    constructor(iconFile) {
        super({style_class: 'resource-monitor-section'});
        this.add_child(new St.Icon({style_class: 'resource-monitor-icon', gicon: new Gio.FileIcon({file: iconFile})}));
        this.#label = new St.Label({style_class: 'resource-monitor-label', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this.#label);
    }

    /**
     * Shows a new value and switches the color to match its usage level.
     *
     * @param {string} text - The value to show.
     * @param {string} level - One of normal, warning or critical.
     */
    setReading(text, level) {
        this.#label.text = text;
        this.#setLevelClass(level);
    }

    /**
     * Applies the style class for the usage level and removes the other level classes.
     *
     * @param {string} level - One of normal, warning or critical.
     */
    #setLevelClass(level) {
        for (const name of LEVEL_CLASSES) {
            if (name === level) {
                this.add_style_class_name(name);
            } else {
                this.remove_style_class_name(name);
            }
        }
    }
}

/**
 * A menu row with a sensor's icon, name and full reading, colored by its usage level.
 */
class SensorMenuItem extends PopupMenu.PopupBaseMenuItem {

    static {
        GObject.registerClass(this);
    }

    #name;
    #value;
    /**
     * Creates the icon, name and value labels.
     *
     * @param {Gio.File} iconFile - The symbolic icon file to show beside the name.
     */
    constructor(iconFile) {
        super({reactive: false, style_class: 'resource-monitor-item'});
        this.add_child(new St.Icon({style_class: 'popup-menu-icon', gicon: new Gio.FileIcon({file: iconFile})}));
        this.#name = new St.Label({x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this.#value = new St.Label({style_class: 'resource-monitor-value', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this.#name);
        this.add_child(this.#value);
    }

    /**
     * Shows the sensor's name and reading and switches the color to match its usage level.
     *
     * @param {string} name - The sensor's name.
     * @param {string} text - The reading to show.
     * @param {string} level - One of normal, warning or critical.
     */
    setReading(name, text, level) {
        this.#name.text = name;
        this.#value.text = text;
        this.accessible_name = level === 'normal' ? `${name}: ${text}` : `${name}: ${text}, ${level}`;
        this.#setLevelClass(level);
    }

    /**
     * Applies the style class for the usage level and removes the other level classes.
     *
     * @param {string} level - One of normal, warning or critical.
     */
    #setLevelClass(level) {
        for (const name of LEVEL_CLASSES) {
            if (name === level) {
                this.add_style_class_name(name);
            } else {
                this.remove_style_class_name(name);
            }
        }
    }
}

