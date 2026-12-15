// Modo pestaña completa. Un service worker no tiene Web Audio ni getUserMedia, así
// que la captura y la amplificación se hacen en este documento invisible.
// Cadena: MediaStreamAudioSourceNode -> GainNode -> limitador -> destination.
// Los mensajes están documentados al inicio de background.js.

const neutralVolume = 100;
const gainSmoothingSeconds = 0.015;

// DynamicsCompressorNode añade por su cuenta una ganancia de compensación fija de
// (1 / gananciaA0dB)^0.6. Con umbral -3 dB y ratio 20 son unos +1,7 dB, que se
// restan aquí para que activar el limitador no suba el volumen.
const limiterThresholdDb = -3;
const limiterRatio = 20;
const limiterMakeupDb = -limiterThresholdDb * (1 - 1 / limiterRatio) * 0.6;
const limiterTrimGain = 10 ** (-limiterMakeupDb / 20);

const captures = new Map();
let audioContext = null;

function getAudioContext() {
  audioContext ??= new AudioContext();
  return audioContext;
}

function createLimiter(context) {
  return new DynamicsCompressorNode(context, {
    threshold: limiterThresholdDb,
    knee: 0,
    ratio: limiterRatio,
    attack: 0.001,
    release: 0.2
  });
}

// El limitador solo entra en la cadena al amplificar: por debajo del 100% no puede
// haber clipping y alteraría el sonido original sin motivo.
function applyCaptureSettings(capture, { volume, limiter }) {
  const context = capture.gainNode.context;
  const usesLimiter = limiter && volume > neutralVolume;
  if (usesLimiter !== capture.usesLimiter) {
    capture.gainNode.disconnect();
    capture.gainNode.connect(usesLimiter ? capture.limiterNode : context.destination);
    capture.usesLimiter = usesLimiter;
  }
  // Una rampa corta evita los chasquidos de un cambio de ganancia instantáneo.
  capture.gainNode.gain.setTargetAtTime(
    volume / neutralVolume, context.currentTime, gainSmoothingSeconds
  );
}

function requestTabStream(streamId) {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId }
    },
    video: false
  });
}

async function startCapture({ tabId, streamId, volume, limiter }) {
  stopCapture({ tabId });
  const stream = await requestTabStream(streamId);
  const context = getAudioContext();
  // Al capturar una pestaña Chrome deja de reproducirla por los altavoces: lo único
  // que se oye es lo que esta cadena envía a destination.
  const sourceNode = context.createMediaStreamSource(stream);
  const gainNode = context.createGain();
  const limiterNode = createLimiter(context);
  const trimNode = new GainNode(context, { gain: limiterTrimGain });
  sourceNode.connect(gainNode);
  limiterNode.connect(trimNode).connect(context.destination);

  const capture = { stream, sourceNode, gainNode, limiterNode, trimNode, usesLimiter: null };
  captures.set(tabId, capture);
  applyCaptureSettings(capture, { volume, limiter });
  await context.resume();

  // "ended" no se emite al llamar a track.stop(), solo si corta el navegador.
  stream.getAudioTracks()[0].addEventListener("ended", () => {
    chrome.runtime.sendMessage({ type: "captureEnded", tabId }).catch(() => {});
  });
}

function updateCapture({ tabId, volume, limiter }) {
  const capture = captures.get(tabId);
  if (!capture) {
    throw new Error("No hay captura activa para esta pestaña");
  }
  applyCaptureSettings(capture, { volume, limiter });
}

function stopCapture({ tabId }) {
  const capture = captures.get(tabId);
  if (!capture) {
    return;
  }
  captures.delete(tabId);
  capture.stream.getTracks().forEach((track) => track.stop());
  capture.sourceNode.disconnect();
  capture.gainNode.disconnect();
  capture.limiterNode.disconnect();
  capture.trimNode.disconnect();
}

const handlers = { startCapture, updateCapture, stopCapture };

async function handleMessage(message) {
  try {
    await handlers[message.type](message);
    return { ok: true, activeCaptures: captures.size };
  } catch (error) {
    return { ok: false, error: error.message, activeCaptures: captures.size };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== "offscreen" || !Object.hasOwn(handlers, message.type)) {
    return false;
  }
  handleMessage(message).then(sendResponse);
  return true;
});
