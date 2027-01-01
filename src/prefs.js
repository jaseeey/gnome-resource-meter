import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {
    areNvidiaCardsSuspended,
    GB,
    GIB,
    listDisks,
    listGpus,
    listMounts,
    listNetworkInterfaces,
    readCpuTemperature,
    readDiskUsage,
    readGpus,
    readLinkSpeed,
    readMemory
} from './sampler.js';
import {
    createSensor,
    DISPLAY_MODES,
    displayModeLabel,
    displayModeOf,
    hasDecimals,
    hasDisplayModes,
    isBinarySize,
    isGpuKind,
    loadSensors,
    MAX_DECIMALS,
    RATE_UNITS,
    saveSensors,
    sensorFamily,
    sensorName,
    storageNames,
    thresholdUnit
} from './sensors.js';

const PANEL_BOXES = [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']];
const DECIMALS_SUBTITLES = {size: 'For sizes', rate: 'For rates', temperature: 'For temperatures'};
const LICENSE_URL = 'https://www.gnu.org/licenses/old-licenses/gpl-2.0.html';
const PREFS_CSS = `
    row.sensor-row:drop(active) { box-shadow: none; }
    row.sensor-row.drop-above { box-shadow: inset 0 2px var(--accent-bg-color); }
    row.sensor-row.drop-below { box-shadow: inset 0 -2px var(--accent-bg-color); }
    .about-icon {
        padding: 18px;
        border-radius: 22px;
        color: var(--accent-fg-color);
        background: linear-gradient(
            to bottom,
            color-mix(in srgb, var(--accent-bg-color) 80%, white),
            var(--accent-bg-color)
        );
        box-shadow: 0 2px 6px alpha(black, 0.25);
    }
    .about-version {
        padding: 3px 12px;
        border-radius: 999px;
        color: var(--accent-color);
        background: color-mix(in srgb, var(--accent-bg-color) 15%, transparent);
    }
`;

/**
 * Preferences window for adding sensors, choosing how each is shown and setting its thresholds.
 */
export default class ResourceMonitorPreferences extends ExtensionPreferences {

    /**
     * Fills the preferences window with the sensor list, general settings and an About section.
     *
     * @param {Adw.PreferencesWindow} window - The window to fill.
     * @returns {Promise<void>} - Resolves once the page is added.
     */
    async fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const resources = await this.#readResources(settings);
        this.#addStyles(window);
        const page = new Adw.PreferencesPage();
        page.add(new SensorsEditor(
            settings, resources, window, shouldProbeNvidia => this.#readResources(settings, shouldProbeNvidia)
        ).group);
        page.add(this.#buildGeneralGroup(settings));
        page.add(this.#buildAboutGroup());
        window.add(page);
    }

    /**
     * Reads the resources that can be offered as sensors, probing NVIDIA GPUs only when asked or already configured.
     *
     * @param {Gio.Settings} settings - The extension settings.
     * @param {boolean} [shouldProbeNvidia] - Whether to run nvidia-smi even when no GPU sensor is configured.
     * @returns {Promise<Map<string, Resource>>} - Detected resources keyed by sensor kind.
     */
    async #readResources(settings, shouldProbeNvidia = false) {
        const {memory, swap} = await readMemory();
        const gpus = await this.#readGpus(settings, shouldProbeNvidia);
        const names = new Map([...gpus.map(gpu => [`gpu:${gpu.id}`, gpu.name]), ...await storageNames()]);
        const mounts = [];
        for (const {mount} of await listMounts()) {
            mounts.push(['Storage', `disk:${mount}`, (await readDiskUsage(mount))?.total ?? 0]);
        }
        const disks = (await listDisks()).flatMap(disk => [
            ['Storage', `disk-read:${disk}`, 0],
            ['Storage', `disk-write:${disk}`, 0]
        ]);
        const networks = [];
        for (const name of await listNetworkInterfaces()) {
            const speed = await readLinkSpeed(name);
            networks.push(['Network', `net-down:${name}`, speed], ['Network', `net-up:${name}`, speed]);
        }
        const resources = [
            ['Processor', 'cpu', 0],
            ...(await readCpuTemperature() === null ? [] : [['Processor', 'cpu-temp', 0]]),
            ['Memory', 'memory', memory.total],
            ['Memory', 'swap', swap.total],
            ...gpus.flatMap(gpu => [
                ['Graphics', `gpu:${gpu.id}`, gpu.total],
                ...(gpu.load === null ? [] : [['Graphics', `gpu-load:${gpu.id}`, 100]]),
                ...(gpu.temperature === null ? [] : [['Graphics', `gpu-temp:${gpu.id}`, 0]])
            ]),
            ...mounts,
            ...disks,
            ...networks
        ];
        return new Map(resources.map(([category, kind, total]) => [
            kind, {category, name: sensorName(kind, names), total}
        ]));
    }

    /**
     * Reads GPU names and totals, using nvidia-smi only when a probe is requested or a GPU sensor is already configured
     * and the cards are not suspended.
     *
     * @param {Gio.Settings} settings - The extension settings.
     * @param {boolean} shouldProbeNvidia - Whether to run nvidia-smi even when no GPU sensor is configured.
     * @returns {Promise<import('./sampler.js').GpuUsage[]>} - The GPUs to offer as sensors.
     */
    async #readGpus(settings, shouldProbeNvidia) {
        const hasGpuSensor = loadSensors(settings).some(sensor => isGpuKind(sensor.kind));
        // Opening preferences must not run nvidia-smi unless a GPU sensor is already configured or one is being added.
        const shouldProbe = shouldProbeNvidia || (hasGpuSensor && !await areNvidiaCardsSuspended());
        if (!shouldProbe) {
            return listGpus();
        }
        const {gpus} = await readGpus(null);
        return gpus.length > 0 ? gpus : await listGpus();
    }

    /**
     * Loads the preferences stylesheet and removes it when the window closes.
     *
     * @param {Adw.PreferencesWindow} window - The window whose display receives the stylesheet.
     */
    #addStyles(window) {
        const css = new Gtk.CssProvider();
        css.load_from_string(PREFS_CSS);
        Gtk.StyleContext.add_provider_for_display(window.get_display(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        window.connect('close-request', () => {
            Gtk.StyleContext.remove_provider_for_display(window.get_display(), css);
            return false;
        });
    }

    /**
     * Builds the general settings group for the update interval, averaging, thresholds and top-bar placement.
     *
     * @param {Gio.Settings} settings - The extension settings.
     * @returns {Adw.PreferencesGroup} - The general settings group.
     */
    #buildGeneralGroup(settings) {
        const group = new Adw.PreferencesGroup({title: 'General'});
        group.add(this.#buildSpinRow(settings, 'update-interval', 'Update interval', 'Seconds between updates'));
        group.add(this.#buildSpinRow(settings, 'average-samples', 'Average over',
            'Updates averaged to smooth out spikes; 1 for none'));
        group.add(this.#buildSpinRow(settings, 'switch-back-margin', 'Switch-back margin (%)',
            'How far below a threshold a value must fall before its colour clears'));
        group.add(this.#buildPanelBoxRow(settings));
        group.add(this.#buildSpinRow(settings, 'panel-index', 'Position in top bar',
            'Order among the other icons in that area; 0 is first'));
        return group;
    }

    /**
     * Builds a spin row bound to an integer settings key, using the schema range.
     *
     * @param {Gio.Settings} settings - The extension settings.
     * @param {string} key - The settings key to bind.
     * @param {string} title - The row title.
     * @param {string} subtitle - The row subtitle.
     * @returns {Adw.SpinRow} - The bound spin row.
     */
    #buildSpinRow(settings, key, title, subtitle) {
        const range = settings.settings_schema.get_key(key).get_range().recursiveUnpack()[1];
        const row = Adw.SpinRow.new_with_range(range[0], range[1], 1);
        row.set({title, subtitle});
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    /**
     * Builds the row that chooses which top-bar area holds the indicator.
     *
     * @param {Gio.Settings} settings - The extension settings.
     * @returns {Adw.ComboRow} - The top-bar area row.
     */
    #buildPanelBoxRow(settings) {
        const row = new Adw.ComboRow({
            title: 'Top-bar area',
            model: Gtk.StringList.new(PANEL_BOXES.map(([, label]) => label)),
            selected: Math.max(PANEL_BOXES.findIndex(([box]) => box === settings.get_string('panel-box')), 0)
        });
        row.connect('notify::selected', () => settings.set_string('panel-box', PANEL_BOXES[row.selected][0]));
        return row;
    }

    /**
     * Builds the About group with the extension icon, name, version, description and license.
     *
     * @returns {Adw.PreferencesGroup} - The About group.
     */
    #buildAboutGroup() {
        const group = new Adw.PreferencesGroup();
        const card = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_top: 12,
            margin_bottom: 12
        });
        const icon = new Gtk.Image({
            gicon: new Gio.FileIcon({file: this.dir.get_child('icons').get_child('processor-symbolic.svg')}),
            pixel_size: 48,
            halign: Gtk.Align.CENTER,
            css_classes: ['about-icon']
        });
        const name = new Gtk.Label({label: this.metadata.name, css_classes: ['title-1']});
        const version = new Gtk.Label({
            label: this.metadata['version-name'] ?? `Version ${this.metadata.version}`,
            halign: Gtk.Align.CENTER,
            css_classes: ['about-version']
        });
        const description = new Gtk.Label({
            label: this.metadata.description,
            wrap: true,
            justify: Gtk.Justification.CENTER,
            max_width_chars: 48,
            css_classes: ['dim-label']
        });
        const license = new Gtk.Label({
            label: `Released under the <a href="${LICENSE_URL}">GNU GPL v2.0 or later</a>`,
            use_markup: true,
            css_classes: ['caption']
        });
        for (const child of [icon, name, version, description, license]) {
            card.append(child);
        }
        group.add(card);
        return group;
    }
}

/**
 * Edits the list of sensors: adding and removing them, their display mode, and their warning and critical
 * thresholds, which can be set as a percentage or in the resource's unit (GB or GiB, or Mbps of the link
 * speed) with the two kept in step.
 */
class SensorsEditor {

    #settings;
    #resources;
    #group;
    #window;
    #readResources;
    #rows = [];
    #sensors = [];
    #savedJson = '';
    #isSyncing = false;
    /**
     * Builds the sensors group and keeps it in step with the stored configuration until the window closes.
     *
     * @param {Gio.Settings} settings - The extension settings holding the sensor configuration.
     * @param {Map<string, Resource>} resources - The detected resources by sensor kind.
     * @param {Adw.PreferencesWindow} window - The window the group is shown in, used for actions and cleanup.
     * @param {function(boolean=): Promise<Map<string, Resource>>} readResources - Reloads resources, probing GPUs.
     */
    constructor(settings, resources, window, readResources) {
        this.#settings = settings;
        this.#resources = resources;
        this.#window = window;
        this.#readResources = readResources;
        this.#group = new Adw.PreferencesGroup({
            title: 'Sensors',
            description: 'Shown in the top bar in this order; drag the handles to reorder. Each turns orange at its '
                + 'warning level and red at its critical level.'
        });
        this.#group.set_header_suffix(this.#buildAddButton(window));
        this.#reload();
        const changedId = settings.connect('changed::sensor-config', () => this.#onSensorsChanged());
        window.connect('close-request', () => {
            settings.disconnect(changedId);
            return false;
        });
    }

    /**
     * Builds the add-sensor menu from the detected resources, grouped by category.
     *
     * @param {Adw.PreferencesWindow} window - The window that owns the add action.
     * @returns {Gtk.MenuButton} - The button that opens the add menu.
     */
    #buildAddButton(window) {
        const actions = new Gio.SimpleActionGroup();
        const addAction = new Gio.SimpleAction({name: 'add', parameter_type: new GLib.VariantType('s')});
        addAction.connect('activate', (_action, kind) => this.#add(kind.unpack()));
        actions.add_action(addAction);
        window.insert_action_group('sensors', actions);
        const sections = new Map();
        for (const [kind, {category, name}] of this.#resources) {
            // Menu labels treat an underscore as a mnemonic, which would hide it in names such as luks_data.
            const item = Gio.MenuItem.new(name.replaceAll('_', '__'), null);
            item.set_action_and_target_value('sensors.add', new GLib.Variant('s', kind));
            if (!sections.has(category)) {
                sections.set(category, new Gio.Menu());
            }
            sections.get(category).append_item(item);
        }
        const menu = new Gio.Menu();
        for (const [category, section] of sections) {
            menu.append_section(category, section);
        }
        return new Gtk.MenuButton({
            icon_name: 'list-add-symbolic',
            tooltip_text: 'Add sensor',
            menu_model: menu,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat']
        });
    }

    /**
     * Adds a sensor of the given kind, probes GPUs when the new sensor needs them, and expands the new row.
     *
     * @param {string} kind - The resource to add, such as memory or gpu:nvidia-0.
     * @returns {Promise<void>} - Resolves once the sensor list has been saved and redrawn.
     */
    async #add(kind) {
        this.#sensors.push(createSensor(kind, this.#resources.get(kind)?.total ?? 0));
        this.#save();
        if (isGpuKind(kind)) {
            this.#resources = await this.#readResources(true);
            this.#group.set_header_suffix(this.#buildAddButton(this.#window));
        }
        this.#reload();
        this.#rows.at(-1).expanded = true;
    }

    /**
     * Reloads the sensor rows when the stored configuration changed outside this editor.
     */
    #onSensorsChanged() {
        if (JSON.stringify(loadSensors(this.#settings)) !== this.#savedJson) {
            this.#reload();
        }
    }

    /**
     * Rebuilds the sensor rows from the stored configuration.
     */
    #reload() {
        for (const row of this.#rows) {
            this.#group.remove(row);
        }
        this.#sensors = loadSensors(this.#settings);
        this.#savedJson = JSON.stringify(this.#sensors);
        this.#rows = this.#sensors.map(sensor => this.#buildRow(sensor));
        for (const row of this.#rows) {
            this.#group.add(row);
        }
    }

    /**
     * Builds one expandable row for a sensor, with its label, display, units, decimals and thresholds.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor to show.
     * @returns {Adw.ExpanderRow} - The row for the sensor.
     */
    #buildRow(sensor) {
        const resource = this.#resources.get(sensor.kind);
        const total = resource?.total ?? 0;
        const title = resource?.name ?? `${sensorName(sensor.kind, new Map())} · not detected`;
        const row = new Adw.ExpanderRow({title});
        // Added rather than set through css_classes, which would drop libadwaita's own expander class.
        row.add_css_class('sensor-row');
        row.add_prefix(this.#buildDragHandle(row));
        row.add_controller(this.#buildDropTarget(row));
        row.add_suffix(this.#buildRemoveButton(sensor));
        row.add_row(this.#buildLabelRow(sensor, row));
        const displayRow = hasDisplayModes(sensor.kind, total) ? this.#buildDisplayRow(sensor, row) : null;
        if (displayRow) {
            row.add_row(displayRow);
        }
        if (sensorFamily(sensor.kind) === 'rate') {
            row.add_row(this.#buildUnitRow(sensor));
        }
        if (hasDecimals(sensor.kind)) {
            row.add_row(this.#buildDecimalsRow(sensor, displayRow));
        }
        row.add_row(this.#buildThresholdRow(sensor, 'warning', 'Warning (orange)', total, row));
        row.add_row(this.#buildThresholdRow(sensor, 'critical', 'Critical (red)', total, row));
        this.#updateSummary(sensor, row);
        return row;
    }

    /**
     * Builds the drag handle that starts a reorder of the given row.
     *
     * @param {Adw.ExpanderRow} row - The sensor row to drag.
     * @returns {Gtk.Image} - The drag handle.
     */
    #buildDragHandle(row) {
        const handle = new Gtk.Image({icon_name: 'list-drag-handle-symbolic', css_classes: ['dim-label']});
        handle.set_cursor(Gdk.Cursor.new_from_name('grab', null));
        const source = new Gtk.DragSource({actions: Gdk.DragAction.MOVE});
        source.connect('prepare', () => Gdk.ContentProvider.new_for_value(row));
        source.connect('drag-begin', (_source, drag) => {
            const icon = new Adw.ActionRow({title: row.title, subtitle: row.subtitle, width_request: row.get_width()});
            icon.add_css_class('card');
            Gtk.DragIcon.get_for_drag(drag).child = icon;
        });
        handle.add_controller(source);
        return handle;
    }

    /**
     * Builds the drop target that reorders sensors when a row is dropped on the given row.
     *
     * @param {Adw.ExpanderRow} row - The sensor row that accepts the drop.
     * @returns {Gtk.DropTarget} - The drop target.
     */
    #buildDropTarget(row) {
        const target = Gtk.DropTarget.new(Adw.ExpanderRow.$gtype, Gdk.DragAction.MOVE);
        target.preload = true;
        target.connect('motion', (_target, _x, y) => {
            const gap = this.#dropGap(row, y);
            this.#showDropGap(target.value && this.#dropIndex(target.value, gap) >= 0 ? gap : -1);
            return Gdk.DragAction.MOVE;
        });
        target.connect('leave', () => this.#showDropGap(-1));
        target.connect('drop', (_target, dragged, _x, y) => {
            this.#showDropGap(-1);
            return this.#moveRow(dragged, this.#dropIndex(dragged, this.#dropGap(row, y)));
        });
        return target;
    }

    /**
     * Returns the gap index under the pointer, above the row or below it.
     *
     * @param {Adw.ExpanderRow} row - The row under the pointer.
     * @param {number} y - The pointer position within the row.
     * @returns {number} - The gap before the row, or the gap after it.
     */
    #dropGap(row, y) {
        return this.#rows.indexOf(row) + (y > row.get_height() / 2 ? 1 : 0);
    }

    /**
     * Shows the drop indicator at a gap, or clears every indicator when the gap is negative.
     *
     * @param {number} gap - The gap to highlight, or -1 to clear the indicators.
     */
    #showDropGap(gap) {
        for (const row of this.#rows) {
            row.remove_css_class('drop-above');
            row.remove_css_class('drop-below');
        }
        // Each gap has one line: on top of the row after it, or under the last row for the end of the list.
        if (gap >= 0 && gap < this.#rows.length) {
            this.#rows[gap].add_css_class('drop-above');
        } else if (gap === this.#rows.length) {
            this.#rows.at(-1).add_css_class('drop-below');
        }
    }

    /**
     * Returns the destination index for a dragged row, or -1 when the drop would not move it.
     *
     * @param {Adw.ExpanderRow} dragged - The row being dragged.
     * @param {number} gap - The gap the row was dropped on.
     * @returns {number} - The index to move the row to, or -1 when it stays put.
     */
    #dropIndex(dragged, gap) {
        const from = this.#rows.indexOf(dragged);
        const to = from < gap ? gap - 1 : gap;
        return from < 0 || from === to ? -1 : to;
    }

    /**
     * Moves a dragged sensor to a new index and rebuilds the rows after the drop finishes.
     *
     * @param {Adw.ExpanderRow} dragged - The row being dragged.
     * @param {number} to - The destination index, or -1 to leave the order unchanged.
     * @returns {boolean} - True when the sensor was moved.
     */
    #moveRow(dragged, to) {
        if (to < 0) return false;
        const [sensor] = this.#sensors.splice(this.#rows.indexOf(dragged), 1);
        this.#sensors.splice(to, 0, sensor);
        this.#save();
        // Rebuild after the drop finishes, since the dragged row is still in use during the signal.
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.#reload();
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    /**
     * Builds the button that removes a sensor and rebuilds the list.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor to remove.
     * @returns {Gtk.Button} - The remove button.
     */
    #buildRemoveButton(sensor) {
        const button = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            tooltip_text: 'Remove sensor',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat']
        });
        button.connect('clicked', () => {
            this.#sensors.splice(this.#sensors.indexOf(sensor), 1);
            this.#save();
            this.#reload();
        });
        return button;
    }

    /**
     * Builds the row that edits the short label shown in the top bar.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor whose label is edited.
     * @param {Adw.ExpanderRow} expander - The row whose summary is updated after a save.
     * @returns {Adw.EntryRow} - The label row.
     */
    #buildLabelRow(sensor, expander) {
        const row = new Adw.EntryRow({
            title: 'Label in top bar, such as Work',
            text: sensor.label,
            show_apply_button: true
        });
        row.connect('apply', () => {
            sensor.label = row.text.trim();
            this.#save();
            this.#updateSummary(sensor, expander);
        });
        return row;
    }

    /**
     * Builds the row that chooses how the sensor is shown in the top bar.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor whose display mode is edited.
     * @param {Adw.ExpanderRow} expander - The row whose summary is updated after a save.
     * @returns {Adw.ComboRow} - The display mode row.
     */
    #buildDisplayRow(sensor, expander) {
        const row = new Adw.ComboRow({
            title: 'Show',
            model: Gtk.StringList.new(this.#displayModeLabels(sensor)),
            selected: Math.max(DISPLAY_MODES.findIndex(([mode]) => mode === sensor.display), 0)
        });
        row.connect('notify::selected', () => {
            sensor.display = DISPLAY_MODES[row.selected][0];
            this.#save();
            this.#updateSummary(sensor, expander);
        });
        return row;
    }

    /**
     * Builds the row that chooses the rate unit, then rebuilds the thresholds in that unit.
     *
     * @param {import('./sensors.js').Sensor} sensor - The rate sensor whose unit is edited.
     * @returns {Adw.ComboRow} - The units row.
     */
    #buildUnitRow(sensor) {
        const row = new Adw.ComboRow({
            title: 'Units',
            model: Gtk.StringList.new(RATE_UNITS.map(([, label]) => label)),
            selected: Math.max(RATE_UNITS.findIndex(([unit]) => unit === sensor.unit), 0)
        });
        row.connect('notify::selected', () => {
            sensor.unit = RATE_UNITS[row.selected][0];
            this.#save();
            // The thresholds switch unit too, so rebuild the rows once this signal has finished.
            const index = this.#sensors.indexOf(sensor);
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this.#reload();
                this.#rows[index].expanded = true;
                return GLib.SOURCE_REMOVE;
            });
        });
        return row;
    }

    /**
     * Builds the row that chooses decimal places and refreshes the display-mode labels when they change.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor whose decimals are edited.
     * @param {Adw.ComboRow|null} displayRow - The display mode row to refresh, or null when the sensor has none.
     * @returns {Adw.SpinRow} - The decimal places row.
     */
    #buildDecimalsRow(sensor, displayRow) {
        const row = Adw.SpinRow.new_with_range(0, MAX_DECIMALS, 1);
        row.set({
            title: 'Decimal places',
            subtitle: DECIMALS_SUBTITLES[sensorFamily(sensor.kind)],
            value: sensor.decimals
        });
        row.connect('notify::value', () => {
            sensor.decimals = row.value;
            this.#save();
            if (displayRow) {
                const {selected, model} = displayRow;
                model.splice(0, model.get_n_items(), this.#displayModeLabels(sensor));
                displayRow.selected = selected;
            }
        });
        return row;
    }

    /**
     * Returns the display-mode labels for a sensor, including an example in its unit and decimal places.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor whose labels are built.
     * @returns {string[]} - One label per display mode.
     */
    #displayModeLabels(sensor) {
        return DISPLAY_MODES.map(([mode]) => displayModeLabel(sensor.kind, mode, sensor.decimals, sensor.unit));
    }

    /**
     * Builds a threshold row with one spin button per unit the threshold can be edited in.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor whose threshold is edited.
     * @param {string} key - The threshold to edit: warning or critical.
     * @param {string} title - The row title.
     * @param {number} total - The resource maximum used to convert between percentage and absolute units.
     * @param {Adw.ExpanderRow} expander - The row whose summary is updated after a save.
     * @returns {Adw.ActionRow} - The threshold row.
     */
    #buildThresholdRow(sensor, key, title, total, expander) {
        const row = new Adw.ActionRow({title});
        const views = this.#thresholdViews(sensor, total).map(view => {
            const spin = this.#buildSpinButton(view.upper, view.step, view.digits);
            row.add_suffix(spin);
            row.add_suffix(new Gtk.Label({label: view.unit, css_classes: ['dim-label']}));
            return {...view, spin};
        });
        this.#showThreshold(views, sensor[key]);
        // Re-parsing the rounded text on focus-out reports the displayed value; ignore it so the pinned value
        // does not drift.
        for (const {spin, toView, toStored, digits} of views) {
            spin.connect('value-changed', () => {
                if (!this.#isSyncing && !this.#isShownValue(spin.value, toView(sensor[key]), digits)) {
                    this.#setThreshold(sensor, key, expander, views, toStored(spin.value));
                }
            });
        }
        return row;
    }

    /**
     * Returns the units a threshold can be edited in, with the conversions to and from the stored value.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor whose threshold units are chosen.
     * @param {number} total - The resource maximum, or 0 when it is unknown.
     * @returns {Object[]} - The threshold views, each with a unit, range and conversion functions.
     */
    #thresholdViews(sensor, total) {
        const same = value => value;
        const family = sensorFamily(sensor.kind);
        if (family === 'rate') return this.#rateViews(sensor, total);
        if (family === 'temperature') {
            return [{unit: '°C', upper: 150, step: 1, digits: 1, toView: same, toStored: same}];
        }
        const percent = {unit: '%', upper: 100, step: 1, digits: 1, toView: same, toStored: same};
        const [unit, bytes] = isBinarySize(sensor.kind) ? ['GiB', GIB] : ['GB', GB];
        const size = {
            unit,
            upper: total / bytes,
            step: 0.1,
            digits: 2,
            toView: value => value / 100 * total / bytes,
            toStored: value => value * bytes / total * 100
        };
        return family === 'size' && total > 0 ? [percent, size] : [percent];
    }

    /**
     * Returns the rate and percentage views for a rate sensor's threshold.
     *
     * @param {import('./sensors.js').Sensor} sensor - The rate sensor.
     * @param {number} total - The link speed or maximum rate, or 0 when it is unknown.
     * @returns {Object[]} - The rate view, plus the percentage view when the maximum is known.
     */
    #rateViews(sensor, total) {
        const [unit, factor] = thresholdUnit(sensor);
        // A threshold saved above a since-renegotiated link speed stays visible rather than clamped.
        const upper = total > 0 ? Math.max(total, sensor.critical) : 100000;
        const isLargeUnit = unit.startsWith('G');
        const rate = {
            unit,
            upper: upper * factor,
            step: isLargeUnit ? 0.1 : 1,
            digits: isLargeUnit ? 2 : 1,
            toView: value => value * factor,
            toStored: value => value / factor
        };
        const percent = {
            unit: '%',
            upper: upper / total * 100,
            step: 1,
            digits: 1,
            toView: value => value / total * 100,
            toStored: value => value / 100 * total
        };
        return total > 0 ? [rate, percent] : [rate];
    }

    /**
     * Builds a spin button for a threshold view.
     *
     * @param {number} upper - The largest value the button accepts.
     * @param {number} step - The increment of each step.
     * @param {number} digits - Decimal places shown.
     * @returns {Gtk.SpinButton} - The spin button.
     */
    #buildSpinButton(upper, step, digits) {
        return new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({lower: 0, upper, step_increment: step, page_increment: step * 10}),
            digits,
            width_chars: 6,
            valign: Gtk.Align.CENTER
        });
    }

    /**
     * Tells whether a spin value is the rounded text already shown for the stored threshold.
     *
     * @param {number} value - The value reported by the spin button.
     * @param {number} stored - The stored threshold converted into the view's unit.
     * @param {number} digits - Decimal places shown by the spin button.
     * @returns {boolean} - True when the value matches the displayed rounding of the stored threshold.
     */
    #isShownValue(value, stored, digits) {
        return Math.abs(value - stored) <= 0.5 * 10 ** -digits + 1e-9;
    }

    /**
     * Stores a threshold, keeping warning at or below critical, and updates the row summary.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor whose threshold changed.
     * @param {string} key - The threshold that changed: warning or critical.
     * @param {Adw.ExpanderRow} expander - The row whose summary is updated.
     * @param {Object[]} views - The threshold views to keep in step.
     * @param {number} value - The new threshold in the stored unit.
     */
    #setThreshold(sensor, key, expander, views, value) {
        const ordered = key === 'warning' ? Math.min(value, sensor.critical) : Math.max(value, sensor.warning);
        sensor[key] = ordered;
        this.#showThreshold(views, ordered);
        this.#save();
        this.#updateSummary(sensor, expander);
    }

    /**
     * Writes a stored threshold into every spin button without treating the update as a user edit.
     *
     * @param {Object[]} views - The threshold views to update.
     * @param {number} value - The stored threshold.
     */
    #showThreshold(views, value) {
        this.#isSyncing = true;
        for (const {spin, toView} of views) {
            spin.value = toView(value);
        }
        this.#isSyncing = false;
    }

    /**
     * Saves the current sensor list and remembers the JSON that was written.
     */
    #save() {
        this.#savedJson = JSON.stringify(this.#sensors);
        saveSensors(this.#settings, this.#sensors);
    }

    /**
     * Updates a sensor row's subtitle from its label, display mode and thresholds.
     *
     * @param {import('./sensors.js').Sensor} sensor - The sensor the row shows.
     * @param {Adw.ExpanderRow} row - The row whose subtitle is updated.
     */
    #updateSummary(sensor, row) {
        const total = this.#resources.get(sensor.kind)?.total ?? 0;
        const [, mode] = DISPLAY_MODES.find(([value]) => value === displayModeOf(sensor, total)) ?? DISPLAY_MODES[0];
        const family = sensorFamily(sensor.kind);
        const [unit, factor] = family === 'rate' ? thresholdUnit(sensor) : [family === 'temperature' ? '°C' : '%', 1];
        const format = value => `${Number((value * factor).toFixed(2))}${unit}`;
        const thresholds = `Warning at ${format(sensor.warning)} · Critical at ${format(sensor.critical)}`;
        const details = hasDisplayModes(sensor.kind, total) ? `${mode} · ${thresholds}` : thresholds;
        row.subtitle = sensor.label ? `[${sensor.label}] · ${details}` : details;
    }

    /**
     * The preferences group holding the sensor rows.
     *
     * @returns {Adw.PreferencesGroup} - The group to add to a page.
     */
    get group() {
        return this.#group;
    }
}

/**
 * A resource that can be added as a sensor, with the category, name and maximum used by the preferences.
 *
 * @typedef {Object} Resource
 * @property {string} category - The add-menu section, such as Processor or Storage.
 * @property {string} name - The readable resource name.
 * @property {number} total - The maximum used for thresholds and display modes, or 0 when there is none.
 */

