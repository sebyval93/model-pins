// Model Pins
// Pin a few models (each remembered with the connection profile it lives on)
// and switch between them from a small menu in the chat bar.
//
// The connection is only ever read and changed through SillyTavern's own slash
// commands (/model, /profile, /api, /api-url), so no core module is imported.

const MODULE = 'modelPins';
const EXTENSION_PATH = 'third-party/model-pins';
const LOG = '[model-pins]';
const DEFAULT_MAX_PINS = 5;
const MIN_MAX_PINS = 1;
const MAX_MAX_PINS = 99;
const REMOVE_GUARD_MS = 500;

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
    'ONLINE_STATUS_CHANGED',
];

/** @typedef {{ model: string, profileId: string|null, api: string }} Pin */

let switching = false;
let toggling = false;
let menuVisible = false;
let renderToken = 0;
let refreshTimer = null;
let lastRemoveAt = 0;
/** @type {JQuery<HTMLElement>|null} */
let $button = null;
/** @type {JQuery<HTMLElement>|null} */
let $menu = null;
let popper = null;

const ctx = () => SillyTavern.getContext();

/** @param {any} pin */
function isValidPin(pin) {
    return !!pin && typeof pin === 'object' && typeof pin.model === 'string' && pin.model.trim() !== '';
}

/** @returns {{ pins: Pin[], maxPins?: number }} */
function getSettings() {
    const extensionSettings = ctx().extensionSettings;
    if (!extensionSettings[MODULE] || typeof extensionSettings[MODULE] !== 'object') {
        extensionSettings[MODULE] = { pins: [] };
    }
    const settings = extensionSettings[MODULE];
    if (!Array.isArray(settings.pins)) {
        settings.pins = [];
    }
    // One malformed entry (e.g. a hand-edited settings file) must not break the menu.
    if (!settings.pins.every(isValidPin)) {
        settings.pins = settings.pins.filter(isValidPin);
    }
    return settings;
}

/** The configured pin limit; anything missing or invalid means the default. */
function getMaxPins() {
    const value = getSettings().maxPins;
    return Number.isInteger(value) && value >= MIN_MAX_PINS && value <= MAX_MAX_PINS ? value : DEFAULT_MAX_PINS;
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
 * True when the profile is selected and the live API (and URL, if both sides have one)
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
        if (api !== String(profile.api).trim()) {
            return false;
        }
    }
    const savedUrl = String(profile['api-url'] ?? '').trim();
    if (savedUrl) {
        const liveUrl = (await runCommand('/api-url quiet=true')).trim();
        // An empty live URL means the source has no URL at all: a URL left in the
        // profile from another source (connection-manager never clears it) is stale.
        if (liveUrl && liveUrl !== savedUrl) {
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

/** @param {number} max */
function limitMessage(max) {
    return `You can pin up to ${max} ${max === 1 ? 'model' : 'models'}. Unpin one first.`;
}

function isGenerating() {
    return document.body.dataset.generating === 'true';
}

function saveAndRefresh() {
    ctx().saveSettingsDebounced();
    return Promise.all([renderMenu(), refreshToggles()]);
}

async function togglePinCurrent() {
    if (toggling || switching) {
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
        const max = getMaxPins();
        if (index !== -1) {
            pins.splice(index, 1);
        } else if (pins.length >= max) {
            toastr.warning(limitMessage(max));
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
    document.body.classList.toggle('model-pins-switching', busy);
    if (!$button) {
        return;
    }
    $button
        .toggleClass('model-pins-busy', busy)
        .toggleClass('fa-thumbtack', !busy)
        .toggleClass('fa-spinner fa-spin', busy)
        .attr('title', busy ? 'Switching model…' : 'Pinned models');
}

/**
 * On the Custom source, make the "Available Models" dropdown show the model now in use, without
 * firing its change handler. Otherwise core code that re-fires that change (e.g. after a source
 * re-select) would copy the earlier, stale selection back into the model field.
 * @param {string} model
 */
async function syncCustomModelSelect(model) {
    const select = document.getElementById('model_custom_select');
    if (!(select instanceof HTMLSelectElement)) {
        return;
    }
    if ((await runCommand('/api')).trim() !== 'custom') {
        return;
    }
    if (Array.from(select.options).some(option => option.value === model)) {
        select.value = model;
    }
}

/** @param {Pin} pin */
async function switchToPin(pin) {
    if (isGenerating() || switching || !isValidPin(pin)) {
        return;
    }
    switching = true;
    setBusy(true);
    try {
        let loadedProfileName = null;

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
                loadedProfileName = profile.name;
            }
        } else {
            const api = (await runCommand('/api')).trim();
            if (api !== pin.api) {
                toastr.warning(`This pin was saved without a connection profile and only works on the ${pin.api} API.`);
                return;
            }
        }

        // When a profile was just loaded, this is that profile's own model.
        const previous = (await runCommand('/model quiet=true')).trim();
        const result = (await runCommand(`/model quiet=true ${quoteArg(pin.model)}`)).trim();
        if (result !== pin.model) {
            // /model picks the closest match when the id is not in the list: undo that.
            let restored = !result || result === previous;
            if (previous && result !== previous) {
                const back = (await runCommand(`/model quiet=true ${quoteArg(previous)}`)).trim();
                restored = back === previous;
            }
            const now = restored ? previous : (await runCommand('/model quiet=true')).trim();
            const using = now ? ` Using "${now}".` : '';
            if (loadedProfileName) {
                toastr.error(`The model "${pin.model}" is not available on the "${loadedProfileName}" connection. The profile was loaded with its own model.${using}`);
            } else {
                toastr.error(`The model "${pin.model}" is not available on this connection. The model was not changed.${using}`);
            }
            return;
        }
        await syncCustomModelSelect(pin.model);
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

/** Caps the menu to the room above the button, so it never runs off the top of the screen. */
function fitMenuHeight() {
    if (!$menu || !$button) {
        return;
    }
    const top = $button.get(0).getBoundingClientRect().top;
    $menu.css('max-height', `${Math.max(120, Math.floor(top - 8))}px`);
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
    const $list = $('<div class="model-pins-list"></div>');

    if (!pins.length) {
        $list.append($('<div class="model-pins-empty"></div>').text('No pinned models yet.'));
    }

    const entries = pins.map(pin => ({ pin, label: pinContextLabel(pin), short: shortName(pin.model) }));
    const keyCount = new Map();
    for (const entry of entries) {
        const key = `${entry.short}\u0000${entry.label.text}`;
        keyCount.set(key, (keyCount.get(key) ?? 0) + 1);
    }

    entries.forEach(({ pin, label, short }, index) => {
        // Two rows that would look the same show their full ids instead.
        const ambiguous = keyCount.get(`${short}\u0000${label.text}`) > 1;
        const $row = $('<div class="model-pins-row interactable" tabindex="0"></div>')
            .attr('data-index', index)
            .attr('title', pin.model)
            .toggleClass('model-pins-active', samePin(pin, current));
        $row.append(
            $('<span class="model-pins-mark fa-solid fa-check"></span>'),
            $('<span class="model-pins-name"></span>').text(ambiguous ? pin.model : short),
            $('<span class="model-pins-profile"></span>').text(label.text).toggleClass('model-pins-missing', label.missing),
            $('<span class="model-pins-remove fa-solid fa-xmark interactable" tabindex="0" title="Remove pin"></span>'),
        );
        $list.append($row);
    });

    const currentPinned = !!current.model && pins.some(p => samePin(p, current));
    const $footer = $('<div class="model-pins-footer"></div>').append(
        $('<hr>'),
        $('<div class="model-pins-current interactable" tabindex="0"></div>').append(
            $('<span class="fa-solid fa-thumbtack"></span>'),
            $('<span></span>').text(currentPinned ? 'Unpin current model' : 'Pin current model'),
        ),
    );

    const scrollTop = $menu.find('.model-pins-list').scrollTop() ?? 0;
    $menu.empty().append($list, $footer);
    $list.scrollTop(scrollTop);
    fitMenuHeight();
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
    try {
        await renderMenu();
    } catch (error) {
        menuVisible = false;
        console.error(LOG, 'Render failed', error);
        return;
    }
    if (!menuVisible) {
        return;
    }
    $menu.stop(true, true).fadeIn(125);
    fitMenuHeight();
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
        // The menu is rebuilt after a removal and the next row slides under the pointer:
        // the second click of a double click must not remove that one too.
        const now = Date.now();
        if (now - lastRemoveAt < REMOVE_GUARD_MS) {
            return;
        }
        lastRemoveAt = now;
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

    $(window).on('resize', () => {
        if (menuVisible) {
            fitMenuHeight();
            popper?.update();
        }
    });
}

/**
 * Turns whatever is in the field into a whole number in range.
 * @param {string} raw
 * @returns {number|null} null when the field holds no number at all
 */
function parseMaxPins(raw) {
    const text = String(raw ?? '').trim();
    if (!text) {
        return null;
    }
    const value = Number(text);
    if (!Number.isFinite(value)) {
        return null;
    }
    return Math.min(MAX_MAX_PINS, Math.max(MIN_MAX_PINS, Math.round(value)));
}

/** @param {number} value */
function applyMaxPins(value) {
    if (getSettings().maxPins === value) {
        return;
    }
    getSettings().maxPins = value;
    ctx().saveSettingsDebounced();
    scheduleRefresh();
}

async function addSettingsSection() {
    if (document.getElementById('model_pins_settings')) {
        return;
    }
    const html = await ctx().renderExtensionTemplateAsync(EXTENSION_PATH, 'settings');
    $('#extensions_settings').append(html);

    const $input = $('#model_pins_max');
    $input.attr({ min: MIN_MAX_PINS, max: MAX_MAX_PINS, step: 1 }).val(getMaxPins());

    // While typing: store only values that are already valid, never rewrite the field.
    $input.on('input', function () {
        const text = String($(this).val() ?? '').trim();
        const value = Number(text);
        if (text && Number.isInteger(value) && value >= MIN_MAX_PINS && value <= MAX_MAX_PINS) {
            applyMaxPins(value);
        }
    });

    // On commit (Enter, blur, spinner): bring the field itself to a valid value.
    $input.on('change blur', function () {
        const parsed = parseMaxPins(String($(this).val() ?? ''));
        const value = parsed ?? getMaxPins();
        $(this).val(value);
        applyMaxPins(value);
    });
}

function init() {
    getSettings();
    addButtonAndMenu();
    attachToggles();

    $(document).on('click', '.model-pins-toggle', async function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (switching) {
            return;
        }
        await togglePinCurrent();
    });
    $(document).on('input', '#custom_model_id', scheduleRefresh);
    $(document).on('input change', '#custom_api_url_text', scheduleRefresh);

    const { eventSource, eventTypes } = ctx();
    for (const name of REFRESH_EVENTS) {
        if (eventTypes[name]) {
            eventSource.on(eventTypes[name], scheduleRefresh);
        }
    }
    eventSource.on(eventTypes.GENERATION_STARTED, (_type, _options, dryRun) => {
        if (dryRun) {
            return; // token counting etc.; nothing is being generated
        }
        hideMenu();
    });
    eventSource.on(eventTypes.APP_READY, scheduleRefresh);

    addSettingsSection().catch(error => console.error(LOG, 'Settings section failed', error));
}

jQuery(() => {
    try {
        init();
    } catch (error) {
        console.error(LOG, 'Init failed', error);
    }
});
