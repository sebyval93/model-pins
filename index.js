// Model Pins
// Pin a few models (each remembered with the connection profile it lives on)
// and switch between them from a small menu in the chat bar.
//
// The connection is only ever read and changed through SillyTavern's own slash
// commands (/model, /profile, /api, /api-url) and, after a profile load, the current
// API's own Connect button, so no core module is imported.

const MODULE = 'modelPins';
const LOG = '[model-pins]';
const REMOVE_GUARD_MS = 500;
// How long a switch waits for a connection check to finish. SillyTavern puts no time limit on a
// check, so past this the switch reports that it is still connecting, not that it failed.
const CONNECT_TIMEOUT_MS = 60000;
// With auto-connect on, SillyTavern reconnects by itself ~100 ms after the API is reset;
// give it this long to start before pressing Connect ourselves.
const AUTO_CONNECT_GRACE_MS = 1000;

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
// Drag-to-reorder state: no re-render while a drag is in progress (it is replayed afterwards),
// and the click that follows a drop is not taken as a switch, a removal or an outside click.
let dragging = false;
let renderPending = false;
let suppressClicksUntil = 0;
const DRAG_CLICK_GUARD_MS = 400;
/** The pins in the order the menu rows were rendered; rows point into this by data-index. */
let renderedPins = [];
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

/** @returns {{ pins: Pin[] }} */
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
    // Left over from a version that had a pin limit.
    delete settings.maxPins;
    return settings;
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
        if (index !== -1) {
            pins.splice(index, 1);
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
    // Only a class: the spinner is drawn by CSS inside the button's own clipped box, so the
    // button never changes size and nothing around it overflows while it spins.
    $button
        .toggleClass('model-pins-busy', busy)
        .attr('title', busy ? 'Switching model…' : 'Pinned models');
}

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** True when the current status check bypass is the user's own setting, not a failed check. */
function bypassIsIntended() {
    const c = ctx();
    if (c.mainApi === 'textgenerationwebui') {
        return !!c.textCompletionSettings?.bypass_status_check;
    }
    if (c.mainApi === 'openai') {
        const cc = c.chatCompletionSettings;
        // Newer SillyTavern: a Custom provider set to a manual model list skips the check on purpose.
        if (cc?.chat_completion_source === 'custom') {
            return cc?.custom_provider_state?.active?.models?.mode === 'manual';
        }
        return cc?.chat_completion_source === 'openai' && !!cc?.bypass_status_check;
    }
    return false;
}

/**
 * 'up', 'down' (no connection) or 'unconfirmed' (the check failed but SillyTavern still allows sending:
 * "Status check bypassed", or on newer SillyTavern Custom connections "Not checked; use Test Message").
 */
function connectionState() {
    const c = ctx();
    const status = c.onlineStatus;
    if (!status || status === 'no_connection') {
        return 'down';
    }
    const tr = (text) => (typeof c.translate === 'function' ? c.translate(text) : text);
    const unverified = [tr('Status check bypassed'), tr('Not checked; use Test Message')];
    if (unverified.includes(status) && !bypassIsIntended()) {
        return 'unconfirmed';
    }
    return 'up';
}

/**
 * Make sure the connection is actually up before a model is set: after a profile load (loading a
 * profile that carries a saved key rotates that key, and SillyTavern resets the connection when a
 * key rotates), or whenever nothing is connected yet (page load with auto-connect off). Only
 * SillyTavern's auto-connect option reconnects by itself. So: wait for a check SillyTavern runs itself, and if
 * none comes, press the current API's Connect button once and wait for that check to finish.
 * @param {string} apiKey Result of /api (a key of CONNECT_API_MAP)
 * @returns {Promise<{ state: 'up'|'unconfirmed'|'down'|'pending' }>} 'unconfirmed' is SillyTavern's
 *   "Status check bypassed": the check failed but sending is still allowed (a dead endpoint, or one
 *   that answers chat requests without offering a model list). 'pending' means the wait ran out
 *   while a check was still running, so the connection may yet come up.
 */
async function ensureConnected(apiKey) {
    const c = ctx();
    const selector = c.CONNECT_API_MAP?.[apiKey]?.button ?? null;
    const button = selector ? document.querySelector(selector) : null;
    const checkRunning = () => !!button && button.classList.contains('disabled');
    const autoConnect = !!c.powerUserSettings?.auto_connect;
    const start = Date.now();
    let clicked = false;

    await delay(150); // let checks cancelled by the profile load settle
    while (Date.now() - start < CONNECT_TIMEOUT_MS) {
        const state = connectionState();
        if (state === 'up') {
            return { state };
        }
        if (!checkRunning()) {
            if (clicked) {
                // Our own check has finished without a confirmed connection.
                return { state };
            }
            if (!autoConnect || Date.now() - start >= AUTO_CONNECT_GRACE_MS) {
                if (!button) {
                    return { state };
                }
                $(button).trigger('click');
                clicked = true;
            }
        }
        await delay(100);
    }
    const state = connectionState();
    return { state: state !== 'up' && checkRunning() ? 'pending' : state };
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
        let connection = null;
        // What the messages name: the pin's profile, or the API for a profile-less pin.
        let target = `the ${pin.api} API`;

        if (pin.profileId) {
            const profile = findProfile(pin.profileId);
            if (!profile) {
                toastr.error(MISSING_PROFILE_MESSAGE);
                return;
            }
            target = `"${profile.name}"`;
            if (!(await isProfileLive(profile))) {
                // timeout=0: wait for the profile to be applied, not for a connection that
                // nothing may start; ensureConnected() takes care of that.
                const loaded = await runCommand(`/profile await=true timeout=0 ${quoteArg(profile.name)}`);
                if (!loaded || getConnectionManager()?.selectedProfile !== profile.id) {
                    toastr.error(`Could not load the connection profile "${profile.name}".`);
                    return;
                }
                loadedProfileName = profile.name;
                // The model is set only once the connection is up, so list-based sources have their list.
                connection = await ensureConnected((await runCommand('/api')).trim());
            }
        } else {
            const api = (await runCommand('/api')).trim();
            if (api !== pin.api) {
                toastr.warning(`This pin was saved without a connection profile and only works on the ${pin.api} API.`);
                return;
            }
        }

        // On every path: if nothing is connected (e.g. right after page load with auto-connect off),
        // connect before setting the model, so list-based sources have their model list. When the
        // connection is already up or unconfirmed it is left alone, so a same-profile switch stays instant.
        if (!connection && connectionState() === 'down') {
            connection = await ensureConnected((await runCommand('/api')).trim());
        }

        // When a profile was just loaded, this is that profile's own model.
        const previous = (await runCommand('/model quiet=true')).trim();
        const result = (await runCommand(`/model quiet=true ${quoteArg(pin.model)}`)).trim();
        const modelOk = result === pin.model;
        let now = pin.model;
        if (!modelOk) {
            // /model picks the closest match when the id is not in the list: undo that.
            let restored = !result || result === previous;
            if (previous && result !== previous) {
                const back = (await runCommand(`/model quiet=true ${quoteArg(previous)}`)).trim();
                restored = back === previous;
            }
            now = restored ? previous : (await runCommand('/model quiet=true')).trim();
        } else {
            await syncCustomModelSelect(pin.model);
        }

        if (connection && connection.state === 'pending') {
            if (modelOk) {
                toastr.warning(`Still connecting to ${target}. The model is set to "${pin.model}".`);
            } else {
                const using = now ? ` (using "${now}")` : '';
                toastr.warning(`Still connecting to ${target}. The model "${pin.model}" could not be set${using}. Select the pin again once connected.`);
            }
            return;
        }

        if (connection && connection.state === 'down') {
            const modelText = modelOk
                ? `the model is set to "${pin.model}"`
                : `the model "${pin.model}" could not be set${now ? ` (using "${now}")` : ''}`;
            const detail = loadedProfileName
                ? `The profile is loaded and ${modelText}.`
                : `${modelText.charAt(0).toUpperCase()}${modelText.slice(1)}.`;
            toastr.error(`Could not connect to ${target}. ${detail} Press Connect in API Connections to try again.`);
            return;
        }

        if (!modelOk) {
            const using = now ? ` Using "${now}".` : '';
            if (loadedProfileName) {
                toastr.error(`The model "${pin.model}" is not available on the "${loadedProfileName}" connection. The profile was loaded with its own model.${using}`);
            } else {
                toastr.error(`The model "${pin.model}" is not available on this connection. The model was not changed.${using}`);
            }
            return;
        }
        if (connection && connection.state === 'unconfirmed') {
            toastr.warning(`Switched to ${shortName(pin.model)}, but the connection to ${target} could not be verified.`);
        } else {
            toastr.success(`Switched to ${shortName(pin.model)}`);
        }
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
    if (dragging) {
        renderPending = true; // never rebuild the rows under a drag; replayed when it ends
        return;
    }
    const token = ++renderToken;
    const current = await getCurrent();
    if (token !== renderToken) {
        return; // a newer render is under way
    }
    if (dragging) {
        renderPending = true;
        return;
    }

    const pins = getSettings().pins;
    renderedPins = pins.slice();
    const $list = $('<div class="model-pins-list"></div>').toggleClass('model-pins-unsortable', pins.length < 2);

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
            $('<span class="model-pins-grip fa-solid fa-grip-vertical" title="Drag to reorder"></span>'),
            $('<span class="model-pins-mark fa-solid fa-check"></span>'),
            $('<span class="model-pins-name"></span>').text(ambiguous ? pin.model : short),
            $('<span class="model-pins-profile"></span>').text(label.text).toggleClass('model-pins-missing', label.missing),
            $('<span class="model-pins-remove fa-solid fa-xmark interactable" tabindex="0" title="Remove pin"></span>'),
        );
        $list.append($row);
    });

    const currentPinned = !!current.model && pins.some(p => samePin(p, current));
    // With no model in use (typically: not connected yet, so a list-based source has no list),
    // there is nothing to pin: say why instead of offering it.
    const nothingToPin = !current.model;
    const $current = $('<div class="model-pins-current interactable" tabindex="0"></div>')
        .toggleClass('model-pins-disabled', nothingToPin)
        .attr('aria-disabled', nothingToPin ? 'true' : null)
        .attr('title', nothingToPin ? (connectionState() === 'down' ? 'Not connected to API: connect first to pin a model' : 'No model is selected') : null)
        .append(
            $('<span class="fa-solid fa-thumbtack"></span>'),
            $('<span></span>').text(currentPinned ? 'Unpin current model' : 'Pin current model'),
        );
    if (nothingToPin) {
        $current.append($('<span class="model-pins-note"></span>').text(connectionState() === 'down' ? 'not connected' : 'no model selected'));
    }
    const $footer = $('<div class="model-pins-footer"></div>').append($('<hr>'), $current);

    const scrollTop = $menu.find('.model-pins-list').scrollTop() ?? 0;
    $menu.find('.model-pins-list.ui-sortable').sortable('destroy');
    $menu.empty().append($list, $footer);
    $list.scrollTop(scrollTop);
    if (pins.length > 1) {
        makeSortable($list);
    }
    fitMenuHeight();
    popper?.update();
}

/** True while dragging must not start: a switch is loading or a reply is generating. */
function reorderBlocked() {
    return switching || isGenerating();
}

/**
 * Drag-to-reorder by the grip only (jQuery UI sortable, as SillyTavern's own lists use it;
 * touch works through the touch-punch shim SillyTavern loads, with a press-and-hold on mobile).
 * The "Pin current model" entry is outside the list, so it can never be dragged or displaced.
 * @param {JQuery<HTMLElement>} $list
 */
function makeSortable($list) {
    const isMobile = typeof ctx().isMobile === 'function' && ctx().isMobile();
    $list.sortable({
        items: '> .model-pins-row',
        handle: '.model-pins-grip',
        axis: 'y',
        // No 'containment': jQuery UI clamps to the list's visible box measured at drag start, which
        // breaks dropping past rows scrolled into view. The list clips the dragged row anyway.
        tolerance: 'pointer',
        placeholder: 'model-pins-placeholder',
        forcePlaceholderSize: true,
        delay: isMobile ? 750 : 50, // SillyTavern's getSortableDelay()
        scroll: true,
        scrollSensitivity: 32,
        scrollSpeed: 12,
        // The list scrolls while dragging near its edge; without this, jQuery UI keeps the row
        // positions it measured when the drag started and cannot drop past the rows scrolled in.
        refreshPositions: true,
        disabled: reorderBlocked(),
        start: () => {
            dragging = true;
        },
        stop: () => {
            suppressClicksUntil = Date.now() + DRAG_CLICK_GUARD_MS;
            const order = $list.children('.model-pins-row').map((_, el) => renderedPins[Number(el.getAttribute('data-index'))]).get();
            dragging = false;
            applyOrder(order);
            const pending = renderPending;
            renderPending = false;
            // Re-render in any case so data-index matches the new order (and replay a postponed render).
            renderMenu().catch(error => console.error(LOG, 'Render failed', error));
            if (pending) {
                refreshToggles().catch(error => console.error(LOG, 'Refresh failed', error));
            }
        },
    });
}

/**
 * Stores the pins in the order the rows now show. Pins added meanwhile keep their place at the end;
 * pins removed meanwhile stay removed.
 * @param {Pin[]} order
 */
function applyOrder(order) {
    const settings = getSettings();
    const current = settings.pins;
    const ordered = order.filter(pin => pin && current.includes(pin));
    const rest = current.filter(pin => !ordered.includes(pin));
    const next = [...ordered, ...rest];
    if (next.length === current.length && next.every((pin, i) => pin === current[i])) {
        return;
    }
    settings.pins = next;
    ctx().saveSettingsDebounced();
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
            // top/left instead of a CSS transform: jQuery UI's drag offsets go wrong inside a transformed box
            { name: 'computeStyles', options: { gpuAcceleration: false } },
        ],
    });

    // No drag while a switch is loading or a reply is generating (the sortable listens on the list,
    // so stopping the press at the grip keeps it from ever starting).
    $menu.on('mousedown touchstart', '.model-pins-grip', function (event) {
        if (reorderBlocked()) {
            event.stopPropagation();
            event.preventDefault();
        }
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
        if (now - lastRemoveAt < REMOVE_GUARD_MS || now < suppressClicksUntil || dragging) {
            return;
        }
        lastRemoveAt = now;
        const pin = renderedPins[Number($(this).closest('.model-pins-row').attr('data-index'))];
        await removePin(getSettings().pins.indexOf(pin));
    });

    $menu.on('click', '.model-pins-current', async function (event) {
        event.stopPropagation();
        if ($(this).hasClass('model-pins-disabled') || dragging || Date.now() < suppressClicksUntil) {
            return;
        }
        await togglePinCurrent();
    });

    $menu.on('click', '.model-pins-row', async function (event) {
        event.stopPropagation();
        if (isGenerating() || switching || dragging || Date.now() < suppressClicksUntil) {
            return;
        }
        // The pin this row was rendered for, provided it is still pinned.
        const pin = renderedPins[Number($(this).attr('data-index'))];
        if (!getSettings().pins.includes(pin)) {
            return;
        }
        hideMenu();
        await switchToPin(pin);
    });

    $(document).on('click', function (event) {
        if (!menuVisible) {
            return;
        }
        // Only a real click closes the menu. SillyTavern itself fires jQuery-triggered clicks on its
        // Connect buttons (e.g. when a model is chosen on vLLM-style sources, or by auto-connect),
        // which would otherwise close an open menu out from under the user.
        if (!event.originalEvent) {
            return;
        }
        // Releasing a drag (even outside the menu) is not an outside click.
        if (dragging || Date.now() < suppressClicksUntil) {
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
}

jQuery(() => {
    try {
        init();
    } catch (error) {
        console.error(LOG, 'Init failed', error);
    }
});
