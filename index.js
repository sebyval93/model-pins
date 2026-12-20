// Model Pins
// Pin up to five models (each remembered with the connection profile it lives on)
// and switch between them from a small menu in the chat bar.
//
// The connection is only ever read and changed through SillyTavern's own slash
// commands (/model, /profile, /api, /api-url), so no core module is imported.

const MODULE = 'modelPins';
const LOG = '[model-pins]';
const MAX_PINS = 5;

const MISSING_PROFILE_MESSAGE = 'The connection profile for this pin no longer exists. Remove the pin and pin the model again.';

// Chat Completion model controls that get a pin toggle beside their heading.
const TOGGLE_CONTROLS = '#custom_model_id, select[id^="model_"][id$="_select"]';
const TOGGLE_EXCLUDED = new Set(['model_custom_select']);

const REFRESH_EVENTS = [
    'CHATCOMPLETION_MODEL_CHANGED',
    'CHATCOMPLETION_SOURCE_CHANGED',
    'MAIN_API_CHANGED',
    'CONNECTION_PROFILE_LOADED',
    'CONNECTION_PROFILE_UPDATED',
    'CONNECTION_PROFILE_DELETED',
];

/** @typedef {{ model: string, profileId: string|null, api: string }} Pin */

let switching = false;
let toggling = false;
let menuVisible = false;
let renderToken = 0;
let refreshTimer = null;
/** @type {JQuery<HTMLElement>|null} */
let $button = null;
/** @type {JQuery<HTMLElement>|null} */
let $menu = null;
let popper = null;

const ctx = () => SillyTavern.getContext();

/** @returns {{ pins: Pin[] }} */
function getSettings() {
    const extensionSettings = ctx().extensionSettings;
    if (!extensionSettings[MODULE] || typeof extensionSettings[MODULE] !== 'object') {
        extensionSettings[MODULE] = { pins: [] };
    }
    if (!Array.isArray(extensionSettings[MODULE].pins)) {
        extensionSettings[MODULE].pins = [];
    }
    return extensionSettings[MODULE];
}

/** Connection-manager settings, or null when that extension is disabled. */
function getConnectionManager() {
    const cm = ctx().extensionSettings.connectionManager;
    return cm && Array.isArray(cm.profiles) ? cm : null;
}

/**
 * Wraps a value so the slash-command parser takes it literally:
 * quoted, with the quote, the pipe and the closure end escaped.
 * @param {string} value
 */
function quoteArg(value) {
    const escaped = String(value)
        .replace(/["|]/g, '\\$&')
        .replace(/:}/g, '\\:}');
    return `"${escaped}"`;
}

/**
 * Runs a slash command and returns its pipe result as a string ('' on failure).
 * @param {string} text
 * @returns {Promise<string>}
 */
async function runCommand(text) {
    try {
        const result = await ctx().executeSlashCommandsWithOptions(text, {
            handleExecutionErrors: true,
            handleParserErrors: true,
        });
        const pipe = result?.pipe;
        return pipe === undefined || pipe === null ? '' : String(pipe);
    } catch (error) {
        console.error(LOG, 'Command failed:', text, error);
        return '';
    }
}

/**
 * @param {string|null} profileId
 * @returns {object|undefined}
 */
function findProfile(profileId) {
    if (!profileId) {
        return undefined;
    }
    return getConnectionManager()?.profiles.find(p => p.id === profileId);
}

/**
 * True when the profile is selected and the live API (and URL, if the profile has one)
 * still match it, i.e. the user has not changed the connection by hand since loading it.
 * @param {object} profile
 * @param {string|null} [liveApi] Already-known result of /api
 */
async function isProfileLive(profile, liveApi = null) {
    const cm = getConnectionManager();
    if (!profile || !cm || cm.selectedProfile !== profile.id) {
        return false;
    }
    if (profile.api) {
        const api = liveApi ?? (await runCommand('/api')).trim();
        if (api !== profile.api) {
            return false;
        }
    }
    if (profile['api-url']) {
        const url = (await runCommand('/api-url quiet=true')).trim();
        if (url !== profile['api-url']) {
            return false;
        }
    }
    return true;
}

/**
 * The model in use, the profile it lives on (only if that profile is still live), and the API.
 * @returns {Promise<Pin>}
 */
async function getCurrent() {
    const model = (await runCommand('/model quiet=true')).trim();
    const api = (await runCommand('/api')).trim();
    let profileId = null;
    const cm = getConnectionManager();
    const profile = findProfile(cm?.selectedProfile ?? null);
    if (profile && await isProfileLive(profile, api)) {
        profileId = profile.id;
    }
    return { model, profileId, api };
}

/**
 * @param {Pin} a
 * @param {Pin} b
 */
function samePin(a, b) {
    if (!a || !b || a.model !== b.model) {
        return false;
    }
    const aProfile = a.profileId ?? null;
    const bProfile = b.profileId ?? null;
    if (aProfile !== bProfile) {
        return false;
    }
    // Profile-less pins are bound to the API they were made on.
    return aProfile !== null || a.api === b.api;
}

/** @param {string} model */
function shortName(model) {
    const tail = String(model).split('/').pop();
    return tail || String(model);
}

/** @param {Pin} pin */
function pinContextLabel(pin) {
    if (!pin.profileId) {
        return { text: pin.api || 'no profile', missing: false };
    }
    const profile = findProfile(pin.profileId);
    if (!profile) {
        return { text: 'missing profile', missing: true };
    }
    return { text: profile.name, missing: false };
}

function isGenerating() {
    return document.body.dataset.generating === 'true';
}

function saveAndRefresh() {
    ctx().saveSettingsDebounced();
    return Promise.all([renderMenu(), refreshToggles()]);
}

async function togglePinCurrent() {
    if (toggling) {
        return;
    }
    toggling = true;
    try {
        const current = await getCurrent();
        if (!current.model) {
            toastr.warning('No model is selected.');
            return;
        }
        const pins = getSettings().pins;
        const index = pins.findIndex(p => samePin(p, current));
        if (index !== -1) {
            pins.splice(index, 1);
        } else if (pins.length >= MAX_PINS) {
            toastr.warning('You can pin up to 5 models. Unpin one first.');
        } else {
            pins.push({ model: current.model, profileId: current.profileId, api: current.api });
        }
    } catch (error) {
        console.error(LOG, 'Pin toggle failed', error);
    } finally {
        toggling = false;
        await saveAndRefresh();
    }
}

/** @param {number} index */
function removePin(index) {
    const pins = getSettings().pins;
    if (index < 0 || index >= pins.length) {
        return;
    }
    pins.splice(index, 1);
    return saveAndRefresh();
}

/** @param {boolean} busy */
function setBusy(busy) {
    if (!$button) {
        return;
    }
    $button
        .toggleClass('model-pins-busy', busy)
        .toggleClass('fa-thumbtack', !busy)
        .toggleClass('fa-spinner fa-spin', busy)
        .attr('title', busy ? 'Switching model…' : 'Pinned models');
}

/** @param {Pin} pin */
async function switchToPin(pin) {
    if (isGenerating() || switching || !pin) {
        return;
    }
    switching = true;
    setBusy(true);
    try {
        let profileChanged = false;

        if (pin.profileId) {
            const profile = findProfile(pin.profileId);
            if (!profile) {
                toastr.error(MISSING_PROFILE_MESSAGE);
                return;
            }
            if (!(await isProfileLive(profile))) {
                const loaded = await runCommand(`/profile await=true timeout=5000 ${quoteArg(profile.name)}`);
                if (!loaded || getConnectionManager()?.selectedProfile !== profile.id) {
                    toastr.error(`Could not load the connection profile "${profile.name}".`);
                    return;
                }
                profileChanged = true;
            }
        } else {
            const api = (await runCommand('/api')).trim();
            if (api !== pin.api) {
                toastr.warning(`This pin was saved without a connection profile and only works on the ${pin.api} API.`);
                return;
            }
        }

        const previous = (await runCommand('/model quiet=true')).trim();
        const result = (await runCommand(`/model quiet=true ${quoteArg(pin.model)}`)).trim();
        if (result !== pin.model) {
            // /model picks the closest match when the id is not in the list: undo that.
            if (!profileChanged && previous && result !== previous) {
                await runCommand(`/model quiet=true ${quoteArg(previous)}`);
            }
            toastr.error(`The model "${pin.model}" is not available on this connection.`);
            return;
        }
        toastr.success(`Switched to ${shortName(pin.model)}`);
    } catch (error) {
        console.error(LOG, 'Switch failed', error);
        toastr.error('Could not switch to the pinned model.');
    } finally {
        switching = false;
        setBusy(false);
        scheduleRefresh();
    }
}

async function renderMenu() {
    if (!$menu) {
        return;
    }
    const token = ++renderToken;
    const current = await getCurrent();
    if (token !== renderToken) {
        return; // a newer render is under way
    }

    const pins = getSettings().pins;
    const rows = [];

    if (!pins.length) {
        rows.push($('<div class="model-pins-empty"></div>').text('No pinned models yet.'));
    }

    pins.forEach((pin, index) => {
        const active = samePin(pin, current);
        const label = pinContextLabel(pin);
        const $row = $('<div class="model-pins-row interactable" tabindex="0"></div>')
            .attr('data-index', index)
            .attr('title', pin.model)
            .toggleClass('model-pins-active', active);
        $row.append(
            $('<span class="model-pins-mark fa-solid fa-check"></span>'),
            $('<span class="model-pins-name"></span>').text(shortName(pin.model)),
            $('<span class="model-pins-profile"></span>').text(label.text).toggleClass('model-pins-missing', label.missing),
            $('<span class="model-pins-remove fa-solid fa-xmark interactable" tabindex="0" title="Remove pin"></span>'),
        );
        rows.push($row);
    });

    const currentPinned = !!current.model && pins.some(p => samePin(p, current));
    rows.push($('<hr>'));
    rows.push(
        $('<div class="model-pins-current interactable" tabindex="0"></div>').append(
            $('<span class="fa-solid fa-thumbtack"></span>'),
            $('<span></span>').text(currentPinned ? 'Unpin current model' : 'Pin current model'),
        ),
    );

    $menu.empty().append(rows);
    popper?.update();
}

async function refreshToggles() {
    attachToggles();
    const current = await getCurrent();
    const pinned = !!current.model && getSettings().pins.some(p => samePin(p, current));
    $('.model-pins-toggle')
        .toggleClass('model-pins-pinned', pinned)
        .attr('title', pinned ? 'Unpin current model' : 'Pin current model');
}

function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshToggles().catch(error => console.error(LOG, 'Refresh failed', error));
        if (menuVisible) {
            renderMenu().catch(error => console.error(LOG, 'Render failed', error));
        }
    }, 50);
}

/**
 * Nearest preceding h4 of a model control: a sibling of the control or of its parent.
 * @param {Element} control
 */
function findHeading(control) {
    let element = control;
    for (let depth = 0; element && depth < 2; depth++) {
        let sibling = element.previousElementSibling;
        while (sibling) {
            if (sibling.tagName === 'H4') {
                return sibling;
            }
            sibling = sibling.previousElementSibling;
        }
        element = element.parentElement;
    }
    return null;
}

/** Adds the pin toggle to every Chat Completion model heading that lacks one (idempotent). */
function attachToggles() {
    const root = document.getElementById('openai_api');
    if (!root) {
        return;
    }
    for (const control of root.querySelectorAll(TOGGLE_CONTROLS)) {
        if (TOGGLE_EXCLUDED.has(control.id)) {
            continue;
        }
        const heading = findHeading(control);
        if (!heading || heading.querySelector('.model-pins-toggle')) {
            continue;
        }
        const icon = document.createElement('i');
        icon.className = 'model-pins-toggle fa-solid fa-thumbtack interactable';
        icon.tabIndex = 0;
        icon.title = 'Pin current model';
        heading.append(icon);
    }
}

function hideMenu() {
    if (!menuVisible || !$menu) {
        return;
    }
    menuVisible = false;
    $menu.stop(true, true).fadeOut(125);
}

async function showMenu() {
    if (menuVisible || !$menu) {
        return;
    }
    menuVisible = true;
    await renderMenu();
    if (!menuVisible) {
        return;
    }
    $menu.stop(true, true).fadeIn(125);
    popper?.update();
}

function addButtonAndMenu() {
    if (document.getElementById('model_pins_button')) {
        return;
    }
    $button = $('<div id="model_pins_button" class="fa-solid fa-thumbtack interactable" title="Pinned models" tabindex="0"></div>');
    $menu = $('<div id="model_pins_menu" class="options-content" style="display: none;"></div>');
    $(document.body).append($menu);
    $('#leftSendForm').append($button);

    popper = Popper.createPopper($button.get(0), $menu.get(0), {
        placement: 'top-start',
        modifiers: [
            { name: 'preventOverflow', options: { padding: 4 } },
            { name: 'flip', options: { padding: 4 } },
        ],
    });

    $button.on('click', async () => {
        if (isGenerating() || switching) {
            return;
        }
        if (menuVisible) {
            hideMenu();
        } else {
            await showMenu();
        }
    });

    $menu.on('click', '.model-pins-remove', async function (event) {
        event.stopPropagation();
        const index = Number($(this).closest('.model-pins-row').attr('data-index'));
        await removePin(index);
    });

    $menu.on('click', '.model-pins-current', async function (event) {
        event.stopPropagation();
        await togglePinCurrent();
    });

    $menu.on('click', '.model-pins-row', async function (event) {
        event.stopPropagation();
        if (isGenerating() || switching) {
            return;
        }
        const index = Number($(this).attr('data-index'));
        const pin = getSettings().pins[index];
        hideMenu();
        await switchToPin(pin);
    });

    $(document).on('click', function (event) {
        if (!menuVisible) {
            return;
        }
        if ($(event.target).closest('#model_pins_menu, #model_pins_button').length) {
            return;
        }
        hideMenu();
    });
}

function init() {
    getSettings();
    addButtonAndMenu();
    attachToggles();

    $(document).on('click', '.model-pins-toggle', async function (event) {
        event.preventDefault();
        event.stopPropagation();
        await togglePinCurrent();
    });
    $(document).on('input', '#custom_model_id', scheduleRefresh);

    const { eventSource, eventTypes } = ctx();
    for (const name of REFRESH_EVENTS) {
        if (eventTypes[name]) {
            eventSource.on(eventTypes[name], scheduleRefresh);
        }
    }
    eventSource.on(eventTypes.GENERATION_STARTED, hideMenu);
    eventSource.on(eventTypes.APP_READY, scheduleRefresh);
}

jQuery(() => {
    try {
        init();
    } catch (error) {
        console.error(LOG, 'Init failed', error);
    }
});
