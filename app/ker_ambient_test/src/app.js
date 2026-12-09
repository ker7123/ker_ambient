// SPDX-License-Identifier: GPL-3.0-or-later
// Based on ker_cluster_toggle/src/app.js (ker7123; from carplay_map_toggle, Copyright (C) 2026 Isaak)
/**
 * ker_ambient_test - "Ambient test": turns the turn signal light (ker-ambient 0.2.0) on or off, and tries the ambient light colour
 * control of ker-ambient: step through the light IDs one at a time (each lit alone for 30 s), pick a colour, light it for 5 s, sweep IDs 1-31 to see
 * which light is where, and measure how fast colour changes go through. Stop puts every light
 * back to normal.
 *
 * One LT_State_Wide page: a title, five lines and twelve buttons (the first: turn signal light on/off). The app connects the
 * service's control socket while its page is visible. Rows change TEXT and ENABLED state
 * only, never visibility (ID7 caveat).
 */
'use strict';

const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const { AmbientControl } = require('./control.js');

const logger = logging.getSDKLogger();

const STATE_NAME = 'ST_OnlineApps_KerAmbientTest';
const LINES = ['kaState', 'kaNow', 'kaRes1', 'kaRes2', 'kaRes3'];
const BUTTONS = {
    kaTurn: (c) => c.turnToggle(),
    kaIdDown: (c) => c.idDown(),
    kaIdUp: (c) => c.idUp(),
    kaColor: (c) => c.nextColor(),
    kaLight: (c) => c.light(),
    kaSweep: (c) => c.sweep(),
    kaAll: (c) => c.pickAll(),
    kaColours: (c) => c.colours(),
    kaBlink: (c) => c.blink(),
    kaSpeed: (c) => c.speed(),
    kaFast: (c) => c.fast(),
    kaStop: (c) => c.stop()
};
const PRESS_DEDUPE_MS = 400;

/* RHMI event values arrive as booleans, or as 1/0 on some HMIs. */
function isTrue(raw) {
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

class KerAmbientTestApp extends OnlineApp {
    constructor() {
        super();
        this._state = null;
        this._components = {};
        this._actionById = {};
        this._lastPress = {};
        this._written = {};
        this._visible = false;
        this._sawForeground = false;
        this._shutdownPromise = null;
        this._control = new AmbientControl({ log: logger });
        this._control.on('change', () => this._render());

        this.on('initialized', () => {
            this._appInitialized()
                .catch((err) => logger.error(`ker_ambient_test init failed: ${err && err.message}`));
        });
        this.on('shutdown', (reason) => this._handleShutdown(reason));
        this.on('error', (err) => logger.warn(`OnlineApp error: ${err && err.message}`));
        this.on('entryPointExecute', (uuid) => this._onEntryPointExecute(uuid));
        this.on('changeVisibility', (data) => {
            if (data && data.visible === false) {
                this._setVisible(false);
            }
        });
    }

    _appInitialized() {
        logger.info(`ker_ambient_test ${this.getAppId()} v${this._packageJson.version} starting`);
        if (!this.rhmiApplication) {
            logger.info('no RhmiApplication for this start reason; initializing without a screen');
            return this.initialized();
        }
        const foregroundStart = this._startedForeground();
        return this._setupRhmi()
            .then(() => this._registerEntryPoints())
            .then(() => {
                // A foreground start declares itself ACTIVE before initialized()
                // reports the first app status, so the manager keeps it running.
                if (foregroundStart) {
                    this.registerActive();
                }
                return this.initialized();
            })
            .then(() => {
                if (foregroundStart) {
                    this._sawForeground = true;
                    this._setVisible(true);
                }
                const lastUuid = this.getLastExecutedEntryPointUuid &&
                    this.getLastExecutedEntryPointUuid();
                return lastUuid ? this._onEntryPointExecute(lastUuid) : undefined;
            });
    }

    _startedForeground() {
        const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK',
            'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];
        const data = this.getVisibilityData && this.getVisibilityData();
        const reason = (data && data.reason) || this.startReason;
        return FOREGROUND_REASONS.includes(reason);
    }

    /* ---- RHMI ---- */
    _setupRhmi() {
        const rhmi = this.rhmiApplication;
        this._state = rhmi.getByName(STATE_NAME);
        if (!this._state) {
            return Promise.reject(new Error(`uiDescription has no ${STATE_NAME}`));
        }
        const names = LINES.concat(Object.keys(BUTTONS));
        names.forEach((name) => { this._components[name] = rhmi.getByName(name); });
        const missing = names.filter((name) => !this._components[name]);
        if (missing.length) {
            return Promise.reject(new Error(`uiDescription lacks ${missing.join(', ')}`));
        }
        Object.keys(BUTTONS).forEach((name) => this._bind(name, () => BUTTONS[name](this._control)));
        // Presses also arrive as the application's raw 'userEvent'; both paths
        // land in _press, which drops a press delivered twice to one.
        rhmi.on('userEvent', (ev) => {
            const entry = ev && ev.eventType === 'ACTION' && this._actionById[Number(ev.sourceId)];
            if (entry) {
                this._press(entry.name, entry.handler);
            }
        });
        rhmi.on('applicationStackChanged', (stack) => {
            // The app holds the foreground while the stack has a ROOT_APP slot;
            // the empty stack seen during startup is ignored.
            const keys = stack && typeof stack === 'object' ? Object.keys(stack) : [];
            if (!keys.length) {
                return;
            }
            if (Object.prototype.hasOwnProperty.call(stack, 'ROOT_APP')) {
                this._sawForeground = true;
                this._setVisible(true);
            } else if (this._sawForeground) {
                this._setVisible(false);
            }
        });
        rhmi.on('restoreHmi', () => {
            logger.info('RESTORE_HMI: re-pushing page content');
            this._written = {};
            this._render();
        });
        this._state.on('visible', (event) => {
            const visible = isTrue(event && event.visible);
            if (visible) {
                this._sawForeground = true;
            }
            this._setVisible(visible);
        });
        return Promise.resolve(this._state.updateResources()).then(() => {
            logger.info(`page ready: ${names.length} components found`);
            this._render();
        });
    }

    _bind(name, handler) {
        const comp = this._components[name];
        let id = null;
        try {
            id = comp.getId();
        } catch (e) {
            id = null;
        }
        if (id !== null) {
            this._actionById[Number(id)] = { name, handler };
        }
        logger.info(`BIND OK: ${name} (id ${id})`);
        comp.on('action', () => this._press(name, handler));
    }

    _press(name, handler) {
        const now = Date.now();
        if (now - (this._lastPress[name] || 0) < PRESS_DEDUPE_MS) {
            return;
        }
        this._lastPress[name] = now;
        logger.info(`BUTTON ACTION ${name}`);
        try {
            handler();
        } catch (err) {
            logger.warn(`${name} failed: ${err && err.message}`);
        }
    }

    /* The app manager inserts the public tile from application.json and hands
     * it to the app at start; the SDK emits 'entryPointExecute' on a tap. */
    _registerEntryPoints() {
        const descriptions = (this.appDescription &&
            this.appDescription.application.entryPoints) || [];
        const ours = this.getEntryPoints().find(
            (ep) => descriptions.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours) {
            return Promise.reject(new Error('no entry point handed over by the manager'));
        }
        const description = ours.getDescription();
        return ours.init()
            .then(() => this.rhmiApplication.mapEntryState(description.uuid, this._state))
            .then(() => Promise.resolve()
                .then(() => ours.entryPoint.setText(description.textId))
                .then(() => (description.icon ? ours.entryPoint.setIcon(description.icon) : undefined))
                .catch((err) => logger.warn(`entry point text/icon: ${err && err.message}`)))
            .then(() => ours.setAvailability('ENABLED'))
            .then(() => logger.info(`entry point ${description.name} ENABLED`));
    }

    _onEntryPointExecute(uuid) {
        if (this._shutdownPromise || !this.rhmiApplication || !uuid) {
            return Promise.resolve();
        }
        this._sawForeground = true;
        this._setVisible(true);
        return Promise.resolve(this.rhmiApplication.openEntryState(uuid))
            .catch((err) => logger.warn(`openEntryState failed: ${err && err.message}`));
    }

    /* ---- visibility ---- */
    _setVisible(visible) {
        if (this._shutdownPromise || this._visible === visible) {
            return;
        }
        this._visible = visible;
        logger.info(`page ${visible ? 'visible' : 'hidden'}`);
        this._reportVisibilityStatus(visible);
        if (visible) {
            this._control.open();
        } else {
            this._control.close();
        }
    }

    _reportVisibilityStatus(visible) {
        if (!this._initialized || !this._appStatusService) {
            return;
        }
        const reports = visible ?
            [this.registerActive(), this.registerHmiVisible()] :
            [this.unregisterHmiVisible(), this.registerInactive()];
        reports.forEach((report) => Promise.resolve(report).catch((err) =>
            logger.warn(`app status report failed: ${err && err.message}`)));
    }

    /* ---- rendering ---- */
    /* Writes text into a component's row unless it already shows it. */
    _write(name, text) {
        if (this._written[name] !== text) {
            this._written[name] = text;
            Promise.resolve(this._components[name].setValue(0, 'Text', text, 'Text'))
                .catch((err) => logger.warn(`${name} render failed: ${err && err.message}`));
        }
    }

    /* Enables a button unless it already holds that state. */
    _setEnabled(name, enabled) {
        const key = `enabled:${name}`;
        if (this._written[key] !== enabled) {
            this._written[key] = enabled;
            Promise.resolve(this._components[name].setEnabled(enabled))
                .catch((err) => logger.warn(`${name} enable failed: ${err && err.message}`));
        }
    }

    _render() {
        if (!this._state || this._shutdownPromise) {
            return;
        }
        const c = this._control;
        const texts = c.lines();
        LINES.forEach((name, i) => this._write(name, texts[i]));
        this._write('kaIdDown', `◀ Previous ID (lights ID ${c.id <= 1 ? 31 : c.id - 1})`);
        this._write('kaIdUp', `▶ Next ID (lights ID ${c.id >= 31 ? 1 : c.id + 1})`);
        this._write('kaColor', `Colour: ${c.colorName()}`);
        this._write('kaLight', `Light ID ${c.id} ${c.colorName()} (5 s)`);
        this._write('kaTurn', c.turnText());
        this._setEnabled('kaTurn', c.connected());
        const which = c.id === 0 ? 'ID 0 (all)' : `ID ${c.id}`;
        this._write('kaAll', c.id === 0 ? 'ID 0 (all) chosen' : 'Choose ID 0 (all at once)');
        this._write('kaColours', `Colour change test on ${which} (every 1 s)`);
        this._write('kaBlink', `Blink test on ${which} (turn signal 0.64 s, 10x)`);
        this._write('kaSpeed', `Speed test on ID ${Math.max(1, c.id)} (20 changes, waits for each)`);
        this._write('kaFast', `Fast test on ID ${Math.max(1, c.id)} (20 changes, no waiting)`);
        /* Never hide a button (ID7 caveat); disable the tests while one runs or the service is not there. */
        const free = c.connected() && !c.busy();
        ['kaIdDown', 'kaIdUp', 'kaLight', 'kaColours', 'kaBlink', 'kaSweep', 'kaSpeed', 'kaFast'].forEach((name) => this._setEnabled(name, free));
        this._setEnabled('kaStop', c.connected());
    }

    /* ---- shutdown ---- */
    _handleShutdown(reason) {
        if (this._shutdownPromise) {
            return this._shutdownPromise;
        }
        logger.info(`ker_ambient_test shutdown: ${JSON.stringify(reason)}`);
        this._control.close();
        this._shutdownPromise = Promise.resolve()
            .then(() => this.destroyBundles().catch((err) =>
                logger.info(`destroyBundles: ${err && err.message}`)))
            .then(() => process.exit(0));
        return this._shutdownPromise;
    }
}

const app = new KerAmbientTestApp();
app.start().catch((err) => {
    /* Stays resident so the manager can stop or restart it. */
    logger.error(`ker_ambient_test failed to start: ${err && err.message}`);
});
