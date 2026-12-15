// Interfaz del popup. No guarda estado propio: pinta el que publica background.js y
// le envía las acciones del usuario. Los mensajes están documentados en ese archivo.

const neutralVolume = 100;
const maxVolume = 500;
const highVolumeThreshold = 300;
const sendIntervalMs = 60;
const trackPollIntervalMs = 1000;
const trackExpiryMs = 2500;
const localEditGraceMs = 500;

const statusLabels = {
  idle: "Sin amplificar",
  active: "Amplificando",
  waitingGesture: "Pendiente de un clic en la página",
  blocked: "Origen cruzado sin CORS",
  silent: "Sin señal: recarga la página",
  unavailable: "Controlada por la página"
};

const noticeByStatus = {
  waitingGesture: "gestureNotice",
  blocked: "blockedNotice",
  silent: "silentNotice",
  unavailable: "unavailableNotice"
};

const getById = (id) => document.getElementById(id);

const frameReports = new Map();
const trackRows = new Map();
const pendingMessages = new Map();
const lastEditTimes = new WeakMap();
let sendTimer = null;
let tabId = null;
let activeTabId = null;
let view = null;

// --- Envío de acciones ------------------------------------------------------

function sendAction(message) {
  return chrome.runtime.sendMessage({ ...message, tabId });
}

function flushPendingMessages() {
  clearTimeout(sendTimer);
  sendTimer = null;
  pendingMessages.forEach((message) => sendAction(message));
  pendingMessages.clear();
}

// Al arrastrar un slider solo interesa el último valor de cada intervalo.
function queueAction(controlKey, message) {
  pendingMessages.set(controlKey, message);
  sendTimer ??= setTimeout(flushPendingMessages, sendIntervalMs);
}

// --- Sliders ----------------------------------------------------------------

function markEdited(slider) {
  lastEditTimes.set(slider, Date.now());
}

// Las respuestas llegan con retraso y moverían el slider hacia atrás mientras el
// usuario aún lo arrastra.
function updateSlider(slider, output, volume) {
  if (Date.now() - (lastEditTimes.get(slider) ?? 0) > localEditGraceMs) {
    slider.value = volume;
  }
  output.textContent = `${slider.value}%`;
  slider.setAttribute("aria-valuetext", `${slider.value} por ciento`);
}

// --- Pistas -----------------------------------------------------------------

function getVisibleTracks() {
  const expiryTime = Date.now() - trackExpiryMs;
  const visibleTracks = [];
  frameReports.forEach((report, frameId) => {
    if (report.receivedAt < expiryTime) {
      frameReports.delete(frameId);
      return;
    }
    report.tracks.forEach((track) => visibleTracks.push({ ...track, id: `${frameId}|${track.key}` }));
  });
  return visibleTracks;
}

function getTrackSettings(trackKey) {
  return view.tracks[trackKey] ?? { volume: neutralVolume, enabled: true };
}

function createTrackRow(track) {
  const fragment = getById("trackTemplate").content.cloneNode(true);
  const row = {
    element: fragment.querySelector(".track"),
    name: fragment.querySelector(".trackName"),
    output: fragment.querySelector(".trackOutput"),
    toggle: fragment.querySelector(".trackSwitch"),
    slider: fragment.querySelector(".trackSlider"),
    status: fragment.querySelector(".trackStatus")
  };
  const queueTrackChange = () => {
    const volume = Number(row.slider.value);
    const enabled = row.toggle.checked;
    view.tracks[track.key] = { volume, enabled };
    queueAction(track.id, { type: "setTrack", key: track.key, volume, enabled });
    render();
  };
  row.slider.addEventListener("input", () => {
    markEdited(row.slider);
    queueTrackChange();
  });
  row.toggle.addEventListener("change", queueTrackChange);
  getById("trackList").append(row.element);
  return row;
}

function renderTrackRow(row, track, isTabMode) {
  const { volume, enabled } = getTrackSettings(track.key);
  row.name.textContent = track.name;
  row.name.title = track.name;
  row.toggle.checked = enabled;
  row.toggle.disabled = isTabMode;
  row.toggle.setAttribute("aria-label", `Amplificar ${track.name}`);
  row.slider.disabled = isTabMode || !enabled;
  row.slider.setAttribute("aria-label", `Volumen de ${track.name}`);
  updateSlider(row.slider, row.output, volume);
  row.status.textContent = [
    track.playing ? "Reproduciendo" : "En pausa",
    enabled ? statusLabels[track.status] : "Desactivada"
  ].join(" · ");
}

// Las filas se actualizan en su sitio: recrearlas en cada sondeo quitaría el foco al
// control que se está manejando con el teclado.
function renderTracks(tracks, isTabMode) {
  const visibleIds = new Set(tracks.map((track) => track.id));
  trackRows.forEach((row, rowId) => {
    if (!visibleIds.has(rowId)) {
      row.element.remove();
      trackRows.delete(rowId);
    }
  });
  tracks.forEach((track) => {
    if (!trackRows.has(track.id)) {
      trackRows.set(track.id, createTrackRow(track));
    }
    renderTrackRow(trackRows.get(track.id), track, isTabMode);
  });
  getById("tracksHint").textContent = getTracksHint(tracks, isTabMode);
}

function getTracksHint(tracks, isTabMode) {
  if (isTabMode) {
    return "En pestaña completa se amplifica todo el audio a la vez, sin control por pista.";
  }
  if (tracks.length === 0) {
    return "No se detectan pistas. Si la página suena, usa el modo pestaña completa.";
  }
  return "";
}

// --- Avisos -----------------------------------------------------------------

function getLoudestVolume(tracks, isTabMode) {
  const trackVolumes = isTabMode ? [] : tracks
    .map((track) => getTrackSettings(track.key))
    .filter((trackSettings) => trackSettings.enabled)
    .map((trackSettings) => view.volume * trackSettings.volume / neutralVolume);
  return Math.min(maxVolume, Math.max(view.volume, ...trackVolumes));
}

function renderNotices(tracks, isTabMode) {
  const statuses = new Set(tracks
    .filter((track) => getTrackSettings(track.key).enabled)
    .map((track) => track.status));
  Object.entries(noticeByStatus).forEach(([status, noticeId]) => {
    // Una pista muda sigue necesitando recargar la página también en modo pestaña.
    const isRelevant = status === "silent"
      || (!isTabMode && !(status === "blocked" && isPanelSelected()));
    getById(noticeId).hidden = !(isRelevant && statuses.has(status));
  });
  const isHighVolume = getLoudestVolume(tracks, isTabMode) > highVolumeThreshold;
  getById("highVolumeNotice").hidden = !isHighVolume;
  getById("volumeOutput").classList.toggle("danger", isHighVolume);
  getById("captureNotice").hidden = !view.captureFailed || isPanelSelected();
  getById("panelNotice").hidden = !isPanelSelected() || (!isTabMode && !statuses.has("blocked"));
  getById("useTabModeButton").hidden = isTabMode || isPanelSelected()
    || !["blocked", "silent", "unavailable"].some((status) => statuses.has(status));
}

// --- Pintado general --------------------------------------------------------

function getRememberHint() {
  if (view.incognito) {
    return "En incógnito no se guarda nada";
  }
  return view.remember ? "Se reaplican al volver a entrar" : "Cada página empieza al 100%";
}

function render() {
  const tracks = getVisibleTracks();
  const isTabMode = view.activeMode === "tab";
  getById("hostname").textContent = view.hostname;
  updateSlider(getById("volumeSlider"), getById("volumeOutput"), view.volume);
  document.querySelectorAll("[data-volume]").forEach((button) => {
    button.setAttribute("aria-pressed", String(Number(button.dataset.volume) === view.volume));
  });
  document.querySelector(`[name="mode"][value="${view.mode}"]`).checked = true;
  document.querySelector('[name="mode"][value="tab"]').disabled = isPanelSelected();
  getById("limiterSwitch").checked = view.limiter;
  getById("rememberSwitch").checked = view.remember;
  getById("rememberHint").textContent = getRememberHint();
  renderTracks(tracks, isTabMode);
  renderNotices(tracks, isTabMode);
}

// --- Destino: pestaña actual o panel web de Vivaldi -------------------------

function isPanelSelected() {
  return tabId !== activeTabId;
}

async function loadTargets() {
  const panels = (await chrome.runtime.sendMessage({ type: "listPanels" })) ?? [];
  if (panels.length === 0) {
    return;
  }
  getById("targetSelect").replaceChildren(
    new Option("Pestaña actual", activeTabId),
    ...panels.map((panel) => new Option(`Panel: ${panel.hostname}`, panel.tabId))
  );
  getById("targetRow").hidden = false;
}

async function selectTarget(nextTabId) {
  flushPendingMessages();
  // Sin vista, los avisos del destino anterior que lleguen tarde se descartan.
  view = null;
  tabId = nextTabId;
  frameReports.clear();
  getById("controls").inert = true;
  const nextView = tabId === null ? null : await sendAction({ type: "popupOpened" });
  if (tabId !== nextTabId) {
    return;
  }
  const isSupported = Boolean(nextView?.supported);
  getById("unsupportedNotice").hidden = isSupported;
  getById("controls").hidden = !isSupported;
  if (isSupported) {
    view = nextView;
    lastEditTimes.delete(getById("volumeSlider"));
    getById("controls").inert = false;
    pollTracks();
  }
}

// --- Eventos ----------------------------------------------------------------

function setVolume(volume) {
  view.volume = volume;
  queueAction("volume", { type: "setVolume", volume });
  render();
}

function bindControls() {
  const volumeSlider = getById("volumeSlider");
  volumeSlider.addEventListener("input", () => {
    markEdited(volumeSlider);
    setVolume(Number(volumeSlider.value));
  });
  document.querySelectorAll("[data-volume]").forEach((button) => {
    button.addEventListener("click", () => {
      lastEditTimes.delete(volumeSlider);
      setVolume(Number(button.dataset.volume));
    });
  });
  getById("resetButton").addEventListener("click", () => {
    pendingMessages.clear();
    [volumeSlider, ...[...trackRows.values()].map((row) => row.slider)]
      .forEach((slider) => lastEditTimes.delete(slider));
    sendAction({ type: "resetTab" });
  });
  document.querySelectorAll('[name="mode"]').forEach((radio) => {
    radio.addEventListener("change", () => sendAction({ type: "setMode", mode: radio.value }));
  });
  getById("useTabModeButton").addEventListener("click", () => {
    sendAction({ type: "setMode", mode: "tab" });
  });
  getById("limiterSwitch").addEventListener("change", (event) => {
    sendAction({ type: "setLimiter", enabled: event.target.checked });
  });
  getById("rememberSwitch").addEventListener("change", (event) => {
    sendAction({ type: "setRemember", enabled: event.target.checked });
  });
  getById("targetSelect").addEventListener("change", (event) => {
    selectTarget(Number(event.target.value));
  });
  // Si se cierra el popup justo después de mover un slider, no se pierde el valor.
  window.addEventListener("pagehide", flushPendingMessages);
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!view) {
    return;
  }
  if (message.type === "stateChanged" && message.tabId === tabId) {
    view = message.view;
    // Un cambio aún sin enviar es más reciente que el estado recibido.
    if (pendingMessages.has("volume")) {
      view.volume = pendingMessages.get("volume").volume;
    }
    render();
  } else if (message.type === "trackReport" && sender.tab?.id === tabId) {
    frameReports.set(sender.frameId, { tracks: message.tracks, receivedAt: Date.now() });
    render();
  }
});

function pollTracks() {
  if (view) {
    sendAction({ type: "collectTracks" });
    render();
  }
}

async function initialize() {
  bindControls();
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = activeTab?.id ?? null;
  setInterval(pollTracks, trackPollIntervalMs);
  await Promise.all([selectTarget(activeTabId), loadTargets()]);
}

initialize();
