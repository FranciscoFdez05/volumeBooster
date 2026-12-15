// Modo por pista. Se ejecuta en cada marco y amplifica sus <audio> y <video> con
// MediaElementAudioSourceNode -> GainNode -> limitador -> destination.
// Los mensajes están documentados al inicio de background.js.
//
// En una página sin ajustes este script solo envía frameReady y queda a la espera:
// ni observa el DOM ni crea nodos de audio.

(() => {
  // background.js puede reinyectar el archivo en pestañas que ya lo tienen.
  if (globalThis.volumeBoosterLoaded) {
    return;
  }
  globalThis.volumeBoosterLoaded = true;

  const neutralVolume = 100;
  const maxVolume = 500;
  const maxNameLength = 60;
  const gainSmoothingSeconds = 0.015;
  const silenceCheckIntervalMs = 500;
  const silentChecksLimit = 10;
  const idleSuspendDelayMs = 5000;
  const lateShadowRootDelayMs = 2000;
  const gestureEvents = ["pointerdown", "pointerup", "keydown", "click"];
  const mediaEvents = ["playing", "pause", "ended", "volumechange", "emptied"];

  // Misma compensación del limitador que en offscreen.js, donde se explica.
  const limiterThresholdDb = -3;
  const limiterRatio = 20;
  const limiterMakeupDb = -limiterThresholdDb * (1 - 1 / limiterRatio) * 0.6;
  const limiterTrimGain = 10 ** (-limiterMakeupDb / 20);

  let settings = { engaged: true, volume: neutralVolume, limiter: true, tracks: {} };
  let audioContext = null;
  let idleSuspendTimer = null;
  let lateShadowRootTimer = null;
  let isWaitingGesture = false;

  // createMediaElementSource solo se puede llamar una vez por elemento. La ficha,
  // con sus nodos, se guarda en un WeakMap para reutilizarla si el elemento sale
  // del DOM y vuelve, sin impedir que el navegador libere los que ya no existen.
  const trackByElement = new WeakMap();
  const liveTracks = new Set();

  // --- Mensajería -----------------------------------------------------------

  // Tras actualizar la extensión, los content scripts antiguos quedan huérfanos y
  // sendMessage lanza una excepción síncrona en lugar de rechazar la promesa.
  async function sendToExtension(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch {
      return null;
    }
  }

  // --- Identidad de las pistas ----------------------------------------------

  // El id o la ruta identifican la pista entre visitas. Los blob: cambian en cada
  // carga, así que para ellos solo queda el orden de aparición.
  function buildTrackKey(element) {
    const frameName = window === window.top ? "top" : location.hostname + location.pathname;
    const identity = element.id ? `#${element.id}` : getMediaPath(element);
    const baseKey = `${frameName}|${element.localName}|${identity}`;
    const usedKeys = new Set([...liveTracks].map((track) => track.key));
    let ordinal = 0;
    while (usedKeys.has(`${baseKey}|${ordinal}`)) {
      ordinal += 1;
    }
    return `${baseKey}|${ordinal}`;
  }

  function getMediaUrl(element) {
    try {
      return new URL(element.currentSrc || element.src, document.baseURI);
    } catch {
      return null;
    }
  }

  function getMediaPath(element) {
    const hasSource = Boolean(element.currentSrc || element.src);
    const mediaUrl = hasSource ? getMediaUrl(element) : null;
    return mediaUrl?.protocol.startsWith("http") ? mediaUrl.pathname : "";
  }

  function decodeFileName(path) {
    const fileName = path.split("/").pop();
    try {
      return decodeURIComponent(fileName);
    } catch {
      return fileName;
    }
  }

  function getTrackName(track) {
    const { element } = track;
    const kindLabel = element.localName === "video" ? "Vídeo" : "Audio";
    const name = element.title.trim()
      || element.getAttribute("aria-label")?.trim()
      || decodeFileName(getMediaPath(element))
      || `${kindLabel} ${track.number}`;
    return name.length > maxNameLength ? `${name.slice(0, maxNameLength - 3)}...` : name;
  }

  // --- Cálculo del volumen --------------------------------------------------

  // Como en una mesa de mezclas, el volumen de la pista multiplica al global. Una
  // pista desactivada suena tal cual, al margen del slider global.
  function getTargetVolume(track) {
    const { volume = neutralVolume, enabled = true } = settings.tracks[track.key] ?? {};
    if (!settings.engaged || !enabled) {
      return neutralVolume;
    }
    return Math.min(maxVolume, settings.volume * volume / neutralVolume);
  }

  function isNeutral() {
    const changesSomeTrack = Object.values(settings.tracks)
      .some((track) => track.enabled && track.volume !== neutralVolume);
    return !settings.engaged || (settings.volume === neutralVolume && !changesSomeTrack);
  }

  function isPlaying(element) {
    return !element.paused && !element.ended;
  }

  function isAudible(element) {
    return isPlaying(element) && !element.muted && element.volume > 0
      && element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  }

  // --- AudioContext ---------------------------------------------------------

  function getAudioContext() {
    if (!audioContext) {
      audioContext = new AudioContext();
      audioContext.addEventListener("statechange", handleContextStateChange);
    }
    return audioContext;
  }

  function handleContextStateChange() {
    if (audioContext.state === "running") {
      stopWaitingGesture();
    }
    syncAllTracks();
  }

  // resume() no resuelve hasta que la política de reproducción automática lo
  // permite, así que además se reintenta en el primer gesto del usuario.
  function resumeAudioContext() {
    if (!audioContext || audioContext.state === "running") {
      return;
    }
    audioContext.resume().catch(() => {});
    if (!isWaitingGesture) {
      isWaitingGesture = true;
      gestureEvents.forEach((name) => window.addEventListener(name, resumeAudioContext, true));
    }
  }

  function stopWaitingGesture() {
    isWaitingGesture = false;
    gestureEvents.forEach((name) => window.removeEventListener(name, resumeAudioContext, true));
  }

  // Un AudioContext en marcha consume CPU aunque solo procese silencio.
  function updateIdleSuspension() {
    clearTimeout(idleSuspendTimer);
    const hasRoutedPlayback = [...liveTracks]
      .some((track) => track.graph && isPlaying(track.element));
    if (audioContext?.state !== "running" || hasRoutedPlayback) {
      return;
    }
    idleSuspendTimer = setTimeout(() => {
      audioContext.suspend().catch(() => {});
    }, idleSuspendDelayMs);
  }

  // --- Detección de medios sin CORS -----------------------------------------

  // createMediaElementSource es irreversible: un medio de origen cruzado sin CORS
  // quedaría mudo hasta recargar la página. Por eso se comprueba antes de enrutar.
  function isSourceBlocked(element) {
    if (element.srcObject) {
      return false;
    }
    const mediaUrl = getMediaUrl(element);
    const isCrossOrigin = Boolean(mediaUrl?.protocol.startsWith("http"))
      && mediaUrl.origin !== location.origin;
    if (isCrossOrigin && element.crossOrigin === null) {
      return true;
    }
    // Una URL del mismo origen puede redirigir a otro. captureStream aplica la misma
    // comprobación que Web Audio, pero lanza SecurityError en vez de enmudecer.
    try {
      element.captureStream?.().getTracks().forEach((mediaTrack) => mediaTrack.stop());
      return false;
    } catch (error) {
      return error.name === "SecurityError";
    }
  }

  // Red de seguridad para lo que no se puede predecir (DRM, cambios de fuente en un
  // elemento ya enrutado): ceros exactos mientras se decodifica audio indican que el
  // navegador está censurando la señal. Deja de medir en cuanto hay sonido.
  function startSilenceCheck(track) {
    stopSilenceCheck(track);
    const { element, graph } = track;
    const analyserNode = audioContext.createAnalyser();
    const samples = new Float32Array(analyserNode.fftSize);
    let silentChecks = 0;
    let decodedBytes = element.webkitAudioDecodedByteCount;
    graph.sourceNode.connect(analyserNode);

    const checkTimer = setInterval(() => {
      if (!isAudible(element) || audioContext.state !== "running") {
        return;
      }
      analyserNode.getFloatTimeDomainData(samples);
      if (samples.some((sample) => sample !== 0)) {
        stopSilenceCheck(track);
        return;
      }
      const isDecodingAudio = element.webkitAudioDecodedByteCount > decodedBytes;
      decodedBytes = element.webkitAudioDecodedByteCount;
      silentChecks += isDecodingAudio ? 1 : 0;
      if (silentChecks >= silentChecksLimit) {
        stopSilenceCheck(track);
        markAsSilent(track);
      }
    }, silenceCheckIntervalMs);

    track.stopCheck = () => {
      clearInterval(checkTimer);
      graph.sourceNode.disconnect(analyserNode);
    };
  }

  function stopSilenceCheck(track) {
    track.stopCheck?.();
    track.stopCheck = null;
  }

  // El elemento ya está enrutado, así que una fuente sin CORS lo deja mudo: se avisa
  // en el acto en lugar de esperar a medir el silencio.
  function checkNewSource(track) {
    stopSilenceCheck(track);
    if (isSourceBlocked(track.element)) {
      markAsSilent(track);
    } else {
      startSilenceCheck(track);
    }
  }

  function markAsSilent(track) {
    track.status = "silent";
    sendToExtension({ type: "sourceSilent" });
  }

  // --- Grafo de audio por pista ---------------------------------------------

  function createGraph(element) {
    const sourceNode = audioContext.createMediaElementSource(element);
    const gainNode = audioContext.createGain();
    sourceNode.connect(gainNode);
    gainNode.connect(audioContext.destination);
    return { sourceNode, gainNode, limiterNode: null, usesLimiter: false };
  }

  function getLimiter(graph) {
    if (!graph.limiterNode) {
      graph.limiterNode = new DynamicsCompressorNode(audioContext, {
        threshold: limiterThresholdDb,
        knee: 0,
        ratio: limiterRatio,
        attack: 0.001,
        release: 0.2
      });
      const trimNode = new GainNode(audioContext, { gain: limiterTrimGain });
      graph.limiterNode.connect(trimNode).connect(audioContext.destination);
    }
    return graph.limiterNode;
  }

  // Los nodos no se pueden retirar del elemento: al volver al 100% la cadena queda
  // en ganancia 1 y sin limitador, que equivale al sonido original.
  function updateGraph(graph, targetVolume) {
    const usesLimiter = settings.limiter && targetVolume > neutralVolume;
    if (usesLimiter !== graph.usesLimiter) {
      graph.gainNode.disconnect();
      graph.gainNode.connect(usesLimiter ? getLimiter(graph) : audioContext.destination);
      graph.usesLimiter = usesLimiter;
    }
    graph.gainNode.gain.setTargetAtTime(
      targetVolume / neutralVolume, audioContext.currentTime, gainSmoothingSeconds
    );
  }

  function routeTrack(track) {
    if (isSourceBlocked(track.element)) {
      track.status = "blocked";
      sendToExtension({ type: "sourceBlocked" });
      return;
    }
    // Enrutar hacia un contexto suspendido cortaría el sonido. Se espera a que
    // arranque; statechange vuelve a sincronizar las pistas.
    if (getAudioContext().state !== "running") {
      track.status = "waitingGesture";
      resumeAudioContext();
      return;
    }
    try {
      track.graph = createGraph(track.element);
    } catch {
      // La propia página u otra extensión ya ha conectado el elemento a Web Audio.
      track.status = "unavailable";
      return;
    }
    startSilenceCheck(track);
  }

  function syncTrack(track) {
    const { element } = track;
    const targetVolume = getTargetVolume(track);
    if (!track.graph) {
      track.status = "idle";
      if (targetVolume !== neutralVolume && isAudible(element)) {
        routeTrack(track);
      }
    }
    if (track.graph) {
      updateGraph(track.graph, targetVolume);
      if (track.status !== "silent") {
        track.status = targetVolume === neutralVolume ? "idle" : "active";
      }
      if (isPlaying(element)) {
        resumeAudioContext();
      }
    }
  }

  function syncAllTracks() {
    liveTracks.forEach(syncTrack);
    updateIdleSuspension();
  }

  // --- Descubrimiento de elementos ------------------------------------------

  function handleMediaEvent(event) {
    const track = trackByElement.get(event.currentTarget);
    // Un elemento retirado del DOM puede volver a sonar sin volver a insertarse.
    liveTracks.add(track);
    if (track.graph && event.type === "emptied") {
      track.status = "idle";
      track.needsCheck = true;
    }
    if (track.graph && event.type === "playing" && track.needsCheck) {
      track.needsCheck = false;
      checkNewSource(track);
    }
    syncTrack(track);
    updateIdleSuspension();
  }

  function registerMedia(element) {
    let track = trackByElement.get(element);
    if (!track) {
      const sameKindTracks = [...liveTracks]
        .filter((liveTrack) => liveTrack.element.localName === element.localName);
      track = {
        element,
        key: buildTrackKey(element),
        number: sameKindTracks.length + 1,
        graph: null,
        status: "idle",
        stopCheck: null,
        needsCheck: false
      };
      trackByElement.set(element, track);
      mediaEvents.forEach((name) => element.addEventListener(name, handleMediaEvent));
    }
    if (!liveTracks.has(track)) {
      liveTracks.add(track);
      syncTrack(track);
    }
  }

  function inspectElement(element) {
    if (element.localName === "audio" || element.localName === "video") {
      registerMedia(element);
    } else if (element.shadowRoot) {
      domWatcher.observe(element.shadowRoot);
      scanTree(element.shadowRoot);
    } else if (element.localName.includes("-")) {
      scheduleLateShadowRootScan();
    }
  }

  function scanTree(root) {
    if (root.nodeType === Node.ELEMENT_NODE) {
      inspectElement(root);
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) {
      inspectElement(walker.currentNode);
    }
  }

  // attachShadow no genera mutaciones: un componente que se registra después de
  // insertarse pasaría inadvertido sin esta segunda pasada.
  function scheduleLateShadowRootScan() {
    if (!domWatcher.isActive() || lateShadowRootTimer) {
      return;
    }
    lateShadowRootTimer = setTimeout(() => {
      scanTree(document);
      lateShadowRootTimer = null;
    }, lateShadowRootDelayMs);
  }

  // Un elemento fuera del DOM y en pausa se olvida; si sigue sonando, se conserva.
  function pruneTracks() {
    liveTracks.forEach((track) => {
      if (!track.element.isConnected && !isPlaying(track.element)) {
        stopSilenceCheck(track);
        liveTracks.delete(track);
      }
    });
  }

  // Agrupa las mutaciones y las procesa cuando el hilo principal está libre, para
  // no penalizar a las páginas que modifican el DOM constantemente.
  function createDomWatcher() {
    let observedRoots = new WeakSet();
    const pendingNodes = new Set();
    let isRunning = false;
    let isFlushScheduled = false;

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            pendingNodes.add(node);
          }
        });
      }
      if (!isFlushScheduled) {
        isFlushScheduled = true;
        requestIdleCallback(flushPendingNodes, { timeout: 1000 });
      }
    });

    function flushPendingNodes() {
      isFlushScheduled = false;
      const addedNodes = [...pendingNodes];
      pendingNodes.clear();
      addedNodes.filter((node) => node.isConnected).forEach(scanTree);
      pruneTracks();
    }

    function observe(root) {
      if (isRunning && !observedRoots.has(root)) {
        observedRoots.add(root);
        observer.observe(root, { childList: true, subtree: true });
      }
    }

    return {
      observe,
      isActive: () => isRunning,
      start() {
        if (!isRunning) {
          isRunning = true;
          observe(document);
          scanTree(document);
        }
      },
      stop() {
        observer.disconnect();
        observedRoots = new WeakSet();
        isRunning = false;
      }
    };
  }

  const domWatcher = createDomWatcher();

  // --- Entrada de mensajes --------------------------------------------------

  function applySettings(nextSettings) {
    if (!nextSettings) {
      return;
    }
    settings = nextSettings;
    if (isNeutral()) {
      domWatcher.stop();
    } else {
      domWatcher.start();
    }
    syncAllTracks();
  }

  // Solo llega mientras el popup está abierto, así que se puede explorar el DOM
  // entero sin dejar un observador instalado en páginas sin ajustes.
  function reportTracks() {
    scanTree(document);
    pruneTracks();
    const tracks = [...liveTracks].map((track) => ({
      key: track.key,
      kind: track.element.localName,
      name: getTrackName(track),
      playing: isPlaying(track.element),
      status: track.status
    }));
    if (tracks.length > 0) {
      sendToExtension({ type: "trackReport", tracks });
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "ping") {
      sendResponse({ hostname: location.hostname });
    } else if (message.type === "applySettings") {
      applySettings(message.settings);
    } else if (message.type === "collectTracks") {
      reportTracks();
    }
    return false;
  });

  async function announceFrame() {
    const initialSettings = await sendToExtension({
      type: "frameReady",
      hostname: location.hostname
    });
    applySettings(initialSettings);
  }

  // Al volver atrás desde bfcache la página reaparece sin ejecutar el script otra vez.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      announceFrame();
    }
  });

  // Una página prerenderizada aún no es la que el usuario ve en la pestaña.
  if (document.prerendering) {
    document.addEventListener("prerenderingchange", announceFrame, { once: true });
  } else {
    announceFrame();
  }
})();
