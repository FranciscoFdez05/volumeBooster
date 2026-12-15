// Service worker: única fuente de verdad del estado de cada pestaña. Coordina el
// popup, los content scripts (modo por pista) y el offscreen document (modo
// pestaña completa).
//
// PROTOCOLO DE MENSAJES
// Todos los mensajes son objetos con un campo "type".
//
// popup -> background
//   { type: "popupOpened", tabId }              Responde con tabView.
//   { type: "listPanels" }                      Responde [{ tabId, hostname }] (Vivaldi).
//   { type: "collectTracks", tabId }            Pide a los marcos que envíen trackReport.
//   { type: "setVolume", tabId, volume }        Volumen global, 0-500.
//   { type: "setTrack", tabId, key, volume, enabled }
//   { type: "setMode", tabId, mode }            mode: "auto" | "element" | "tab".
//   { type: "setLimiter", tabId, enabled }
//   { type: "setRemember", tabId, enabled }     Memoria por sitio, para todos los sitios.
//   { type: "resetTab", tabId }                 Volumen y pistas al 100%.
//
// content -> background
//   { type: "frameReady", hostname }            Responde con contentSettings.
//   { type: "sourceBlocked" }                   Medio de origen cruzado sin CORS, sin enrutar.
//   { type: "sourceSilent" }                    Medio ya enrutado que solo entrega silencio.
//
// content -> popup
//   { type: "trackReport", tracks }
//     track: { key, kind, name, playing, status }
//     status: "idle" | "active" | "waitingGesture" | "blocked" | "silent" | "unavailable"
//
// background -> content
//   { type: "ping" }                            Responde { hostname }.
//   { type: "applySettings", settings }         settings: contentSettings.
//   { type: "collectTracks" }                   Responde emitiendo trackReport.
//     contentSettings: { engaged, volume, limiter, tracks: { [key]: { volume, enabled } } }
//
// background -> offscreen (target: "offscreen"; responde { ok, error?, activeCaptures })
//   { type: "startCapture", tabId, streamId, volume, limiter }
//   { type: "updateCapture", tabId, volume, limiter }
//   { type: "stopCapture", tabId }
//
// offscreen -> background
//   { type: "captureEnded", tabId }             El navegador ha cortado la captura.
//
// background -> popup
//   { type: "stateChanged", tabId, view }       view: tabView.

const minVolume = 0;
const maxVolume = 500;
const neutralVolume = 100;
const volumeStep = 5;
const commandStep = 25;
const siteSaveDelayMs = 500;
const validModes = ["auto", "element", "tab"];
const activeBadgeColor = "#0f766e";
const pendingBadgeColor = "#6b7280";
const offscreenQueueKey = "offscreen";

const taskQueues = new Map();
const pendingSiteSaves = new Map();

// Las operaciones leen, modifican y guardan el estado de forma asíncrona. Sin una
// cola por clave, dos mensajes seguidos del slider se pisarían entre sí.
function runInQueue(queueKey, task) {
  const previousTask = taskQueues.get(queueKey) ?? Promise.resolve();
  const currentTask = previousTask.then(task);
  const settledTask = currentTask.catch(() => {}).then(() => {
    if (taskQueues.get(queueKey) === settledTask) {
      taskQueues.delete(queueKey);
    }
  });
  taskQueues.set(queueKey, settledTask);
  return currentTask;
}

function normalizeVolume(value) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return neutralVolume;
  }
  const steppedValue = Math.round(numericValue / volumeStep) * volumeStep;
  return Math.min(maxVolume, Math.max(minVolume, steppedValue));
}

// --- Persistencia -----------------------------------------------------------

function createDefaultSettings() {
  return {
    volume: neutralVolume,
    mode: "auto",
    limiter: true,
    tracks: {},
    silentRouting: false
  };
}

function pickSettings(state) {
  const { volume, mode, limiter, tracks, silentRouting } = state;
  return { volume, mode, limiter, tracks, silentRouting };
}

function areDefaultSettings(settings) {
  return JSON.stringify(settings) === JSON.stringify(createDefaultSettings());
}

function getSiteKey(hostname) {
  return `site:${hostname}`;
}

function getTabKey(tabId) {
  return `tab:${tabId}`;
}

async function isMemoryEnabled() {
  const { rememberSites = true } = await chrome.storage.local.get("rememberSites");
  return rememberSites;
}

async function loadSiteSettings(hostname) {
  const defaultSettings = createDefaultSettings();
  if (!hostname || !(await isMemoryEnabled())) {
    return defaultSettings;
  }
  const siteKey = getSiteKey(hostname);
  const storedItems = await chrome.storage.local.get(siteKey);
  return { ...defaultSettings, ...storedItems[siteKey] };
}

// Arrastrar el slider genera decenas de cambios por segundo: solo se escribe en
// disco el último.
function scheduleSiteSave(state) {
  const { hostname, incognito } = state;
  if (!hostname || incognito) {
    return;
  }
  const settings = pickSettings(state);
  clearTimeout(pendingSiteSaves.get(hostname));
  pendingSiteSaves.set(hostname, setTimeout(() => {
    pendingSiteSaves.delete(hostname);
    saveSiteSettings(hostname, settings).catch(logError);
  }, siteSaveDelayMs));
}

async function saveSiteSettings(hostname, settings) {
  if (!(await isMemoryEnabled())) {
    return;
  }
  const siteKey = getSiteKey(hostname);
  if (areDefaultSettings(settings)) {
    await chrome.storage.local.remove(siteKey);
  } else {
    await chrome.storage.local.set({ [siteKey]: settings });
  }
}

// El estado vive en storage.session porque el service worker se descarga tras unos
// segundos sin actividad y perdería cualquier variable global.
async function loadTabState(tabId) {
  const tabKey = getTabKey(tabId);
  const storedItems = await chrome.storage.session.get(tabKey);
  return storedItems[tabKey] ?? null;
}

async function saveTabState(tabId, state) {
  await chrome.storage.session.set({ [getTabKey(tabId)]: state });
}

async function createTabState(hostname, incognito) {
  return {
    ...(await loadSiteSettings(hostname)),
    hostname,
    incognito,
    captured: false,
    captureFailed: false,
    autoFallback: false
  };
}

// --- Reglas de modo ---------------------------------------------------------

function resolveMode(state) {
  if (state.mode !== "auto") {
    return state.mode;
  }
  return state.autoFallback || state.silentRouting ? "tab" : "element";
}

// En Auto, mientras la captura no esté en marcha (por ejemplo, porque falta abrir
// el popup) las pistas que sí se pueden enrutar siguen amplificándose.
function isElementModeEngaged(state) {
  if (state.mode === "auto") {
    return !state.captured && !state.silentRouting;
  }
  return state.mode === "element";
}

function buildContentSettings(state) {
  return {
    engaged: isElementModeEngaged(state),
    volume: state.volume,
    limiter: state.limiter,
    tracks: state.tracks
  };
}

async function buildTabView(state) {
  return {
    supported: true,
    ...pickSettings(state),
    hostname: state.hostname,
    incognito: state.incognito,
    activeMode: resolveMode(state),
    captured: state.captured,
    captureFailed: state.captureFailed,
    remember: await isMemoryEnabled()
  };
}

// --- Comunicación -----------------------------------------------------------

function logError(error) {
  console.warn("volumeBooster:", error);
}

// Devuelve null si nadie escucha: es lo normal en páginas sin content script o con
// el popup cerrado.
async function sendToTab(tabId, message, options = {}) {
  try {
    return (await chrome.tabs.sendMessage(tabId, message, options)) ?? null;
  } catch {
    return null;
  }
}

async function notifyPopup(tabId, state) {
  const message = { type: "stateChanged", tabId, view: await buildTabView(state) };
  await chrome.runtime.sendMessage(message).catch(() => {});
}

async function updateBadge(tabId, state) {
  const text = state.volume === neutralVolume ? "" : `${state.volume}%`;
  const isPending = resolveMode(state) === "tab" && !state.captured;
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" });
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: isPending ? pendingBadgeColor : activeBadgeColor
    });
  } catch {
    // La pestaña se ha cerrado mientras se procesaba el cambio.
  }
}

// --- Offscreen document y captura de pestaña --------------------------------

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

// Todas las órdenes pasan por una cola común: Chrome solo admite un offscreen
// document y no se puede cerrar mientras otra pestaña está arrancando su captura.
function sendToOffscreen(message) {
  return runInQueue(offscreenQueueKey, async () => {
    const isStart = message.type === "startCapture";
    if (!(await hasOffscreenDocument())) {
      if (!isStart) {
        return { ok: false, activeCaptures: 0 };
      }
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["USER_MEDIA"],
        justification: "Amplificar el audio capturado de la pestaña con Web Audio."
      });
    }
    const response = (await chrome.runtime
      .sendMessage({ ...message, target: "offscreen" })
      .catch(logError)) ?? { ok: false, error: "Sin respuesta", activeCaptures: 0 };
    if (response.activeCaptures === 0) {
      await chrome.offscreen.closeDocument();
    }
    return response;
  });
}

async function startCapture(tabId, state) {
  try {
    // Falla si el usuario no ha invocado la extensión en esta página (activeTab).
    // Se pide antes de silenciar el modo por pista para no cortar nada en vano.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    await sendToTab(tabId, {
      type: "applySettings",
      settings: { ...buildContentSettings(state), engaged: false }
    });
    const response = await sendToOffscreen({
      type: "startCapture",
      tabId,
      streamId,
      volume: state.volume,
      limiter: state.limiter
    });
    if (!response.ok) {
      throw new Error(response.error);
    }
    state.captured = true;
    state.captureFailed = false;
  } catch (error) {
    logError(error);
    state.captured = false;
    state.captureFailed = true;
  }
}

// Con la captura en marcha, pasar por el 100% no la detiene: cortarla y reabrirla
// mientras se arrastra el slider produciría saltos. releaseIdle sí la libera.
async function reconcileCapture(tabId, state, releaseIdle) {
  const isNeutral = state.volume === neutralVolume;
  const keepsIdleCapture = state.captured && !releaseIdle;
  const wantsCapture = resolveMode(state) === "tab" && (!isNeutral || keepsIdleCapture);

  if (!wantsCapture) {
    if (state.captured) {
      await sendToOffscreen({ type: "stopCapture", tabId });
    }
    state.captured = false;
    state.captureFailed = false;
    return;
  }
  if (state.captured) {
    const { volume, limiter } = state;
    const response = await sendToOffscreen({ type: "updateCapture", tabId, volume, limiter });
    if (response.ok) {
      return;
    }
  }
  await startCapture(tabId, state);
}

// --- Ciclo de vida del estado -----------------------------------------------

async function publishState(tabId, state) {
  await saveTabState(tabId, state);
  await Promise.all([
    sendToTab(tabId, { type: "applySettings", settings: buildContentSettings(state) }),
    updateBadge(tabId, state),
    notifyPopup(tabId, state)
  ]);
}

// mutate recibe el estado y puede devolver false para cancelar la actualización.
function updateTab(tabId, mutate, { releaseIdle = false } = {}) {
  return runInQueue(tabId, async () => {
    const state = await loadTabState(tabId);
    if (!state || mutate(state) === false) {
      return;
    }
    await reconcileCapture(tabId, state, releaseIdle);
    await publishState(tabId, state);
    scheduleSiteSave(state);
  });
}

async function handleFrameReady(message, sender) {
  const tabId = sender.tab.id;
  if (sender.frameId !== 0) {
    const state = await loadTabState(tabId);
    return state && buildContentSettings(state);
  }
  // El marco principal solo se anuncia al cargar un documento nuevo, así que
  // equivale a una navegación: se descarta el estado de la página anterior.
  return runInQueue(tabId, async () => {
    const previousState = await loadTabState(tabId);
    const state = await createTabState(String(message.hostname ?? ""), sender.tab.incognito);
    state.captured = previousState?.captured ?? false;
    await reconcileCapture(tabId, state, true);
    await publishState(tabId, state);
    return buildContentSettings(state);
  });
}

async function discardState(tabId, state) {
  if (state?.captured) {
    await sendToOffscreen({ type: "stopCapture", tabId });
  }
  await chrome.storage.session.remove(getTabKey(tabId));
}

function clearTab(tabId) {
  return runInQueue(tabId, async () => discardState(tabId, await loadTabState(tabId)));
}

// Las pestañas abiertas antes de instalar la extensión no tienen content script.
// activeTab permite inyectarlo cuando el usuario abre el popup o usa un atajo.
async function ensureTabReady(tabId) {
  let pong = await sendToTab(tabId, { type: "ping" }, { frameId: 0 });
  if (!pong) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ["content.js"]
      });
    } catch {
      return false;
    }
    pong = await sendToTab(tabId, { type: "ping" }, { frameId: 0 });
  }
  if (!pong) {
    return false;
  }
  await runInQueue(tabId, async () => {
    if (!(await loadTabState(tabId))) {
      const { incognito } = await chrome.tabs.get(tabId);
      await saveTabState(tabId, await createTabState(pong.hostname, incognito));
    }
  });
  return true;
}

// --- Paneles web de Vivaldi -------------------------------------------------

// Vivaldi ejecuta la extensión en sus paneles web y les asigna un tabId, pero
// tabs.query no los devuelve. Se reconocen porque tienen estado y responden sin
// figurar entre las pestañas. En los demás navegadores la lista queda vacía.
async function listPanels() {
  const [storedItems, openTabs] = await Promise.all([
    chrome.storage.session.get(null),
    chrome.tabs.query({})
  ]);
  const openTabIds = new Set(openTabs.map((tab) => tab.id));
  const hiddenTabIds = Object.keys(storedItems)
    .map((tabKey) => Number(tabKey.slice(getTabKey("").length)))
    .filter((tabId) => !openTabIds.has(tabId));
  const panels = await Promise.all(hiddenTabIds.map(describePanel));
  return panels.filter(Boolean);
}

async function describePanel(tabId) {
  const pong = await sendToTab(tabId, { type: "ping" }, { frameId: 0 });
  return pong && { tabId, hostname: pong.hostname };
}

// --- Mensajes del popup -----------------------------------------------------

async function handlePopupOpened({ tabId }) {
  if (!(await ensureTabReady(tabId))) {
    return { supported: false };
  }
  // Abrir el popup concede activeTab: es el momento de reintentar una captura
  // pendiente y de que los marcos reanuden su AudioContext.
  await updateTab(tabId, () => {});
  return buildTabView(await loadTabState(tabId));
}

function resetState(state) {
  state.volume = neutralVolume;
  state.tracks = {};
  state.autoFallback = false;
  state.silentRouting = false;
}

function applyTrackChange(state, { key, volume, enabled }) {
  const trackKey = String(key);
  const trackSettings = { volume: normalizeVolume(volume), enabled: Boolean(enabled) };
  if (trackSettings.volume === neutralVolume && trackSettings.enabled) {
    delete state.tracks[trackKey];
  } else {
    state.tracks[trackKey] = trackSettings;
  }
}

async function handleSetRemember({ tabId, enabled }) {
  await chrome.storage.local.set({ rememberSites: Boolean(enabled) });
  // Republica el estado; al activarla, además guarda los ajustes actuales.
  await updateTab(tabId, () => {});
}

const popupHandlers = {
  popupOpened: handlePopupOpened,
  listPanels,
  collectTracks: ({ tabId }) => sendToTab(tabId, { type: "collectTracks" }),
  setVolume: ({ tabId, volume }) => updateTab(tabId, (state) => {
    state.volume = normalizeVolume(volume);
  }),
  setTrack: (message) => updateTab(message.tabId, (state) => applyTrackChange(state, message)),
  setMode: ({ tabId, mode }) => updateTab(tabId, (state) => {
    if (!validModes.includes(mode)) {
      return false;
    }
    state.mode = mode;
    state.autoFallback = false;
    state.silentRouting = false;
  }),
  setLimiter: ({ tabId, enabled }) => updateTab(tabId, (state) => {
    state.limiter = Boolean(enabled);
  }),
  setRemember: handleSetRemember,
  resetTab: ({ tabId }) => updateTab(tabId, resetState, { releaseIdle: true }),
  captureEnded: handleCaptureEnded
};

// --- Mensajes del content script y del offscreen document -------------------

// Si la captura falla el estado se vuelve a publicar y el content script repite el
// aviso; cancelar cuando la marca ya está puesta evita un bucle infinito.
function handleSourceProblem(flagName) {
  return (message, sender) => updateTab(sender.tab.id, (state) => {
    if (state.mode !== "auto" || state[flagName]) {
      return false;
    }
    state[flagName] = true;
  });
}

const contentHandlers = {
  frameReady: handleFrameReady,
  sourceBlocked: handleSourceProblem("autoFallback"),
  sourceSilent: handleSourceProblem("silentRouting")
};

// No pasa por updateTab porque este reiniciaría la captura que se acaba de cortar.
function handleCaptureEnded({ tabId }) {
  return runInQueue(tabId, async () => {
    const state = await loadTabState(tabId);
    if (!state?.captured) {
      return;
    }
    await sendToOffscreen({ type: "stopCapture", tabId });
    state.captured = false;
    state.captureFailed = true;
    await publishState(tabId, state);
  });
}

// --- Eventos de Chrome ------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Una página web comprometida podría hablar en nombre de su content script: las
  // órdenes de control solo se aceptan desde páginas de la propia extensión.
  const isExtensionPage = sender.url?.startsWith(chrome.runtime.getURL("")) ?? false;
  const handlers = isExtensionPage ? popupHandlers : contentHandlers;
  if (!Object.hasOwn(handlers, message?.type) || (!isExtensionPage && !sender.tab)) {
    return false;
  }
  Promise.resolve(handlers[message.type](message, sender))
    .then((response) => sendResponse(response ?? null))
    .catch((error) => {
      logError(error);
      sendResponse(null);
    });
  return true;
});

const commandMutations = {
  volumeUp: (state) => {
    state.volume = normalizeVolume(state.volume + commandStep);
  },
  volumeDown: (state) => {
    state.volume = normalizeVolume(state.volume - commandStep);
  },
  volumeReset: resetState
};

async function handleCommand(command, tab) {
  const mutation = commandMutations[command];
  if (!mutation || !tab?.id || !(await ensureTabReady(tab.id))) {
    return;
  }
  await updateTab(tab.id, mutation, { releaseIdle: command === "volumeReset" });
}

chrome.commands.onCommand.addListener((command, tab) => {
  handleCommand(command, tab).catch(logError);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTab(tabId).catch(logError);
});

// Las páginas internas (chrome://, tienda) no ejecutan el content script y por
// tanto nunca envían frameReady: si la nueva página no responde, se limpia aquí.
// El ping va dentro de la cola para no borrar el estado de un frameReady posterior.
function clearUnreachableTab(tabId) {
  return runInQueue(tabId, async () => {
    const state = await loadTabState(tabId);
    if (state && !(await sendToTab(tabId, { type: "ping" }, { frameId: 0 }))) {
      await discardState(tabId, state);
    }
  });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "complete") {
    clearUnreachableTab(tabId).catch(logError);
  }
});
