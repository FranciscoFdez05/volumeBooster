"""Fixtures de los tests de extremo a extremo.

Cargan la extensión en un Chromium real, sirven páginas con tonos de amplitud
conocida y miden el audio que sale de la pestaña.
"""

import hashlib
import io
import json
import math
import struct
import sys
import threading
import time
import wave
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from playwright.sync_api import BrowserContext, Page, Worker, sync_playwright

extensionPath = Path(__file__).resolve().parent.parent / "extension"
sampleRate = 48000
quietAmplitude = 0.05
loudAmplitude = 0.8
defaultTimeoutSeconds = 10


def buildTone(amplitude: float, seconds: int = 2) -> bytes:
    """Genera un WAV mono con un seno de 440 Hz.

    Args:
        amplitude: Amplitud de pico, entre 0 y 1.
        seconds: Duración; con segundos enteros el bucle no produce saltos.

    Returns:
        Contenido del archivo WAV.
    """
    samples = (
        int(amplitude * 32767 * math.sin(2 * math.pi * 440 * index / sampleRate))
        for index in range(sampleRate * seconds)
    )
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as waveFile:
        waveFile.setnchannels(1)
        waveFile.setsampwidth(2)
        waveFile.setframerate(sampleRate)
        waveFile.writeframes(b"".join(struct.pack("<h", sample) for sample in samples))
    return buffer.getvalue()


class MediaServer:
    """Servidor HTTP local con contenido registrado por cada test."""

    def __init__(self) -> None:
        """Arranca el servidor en un puerto libre de 127.0.0.1."""
        self.resources: dict[str, tuple[str, bytes]] = {
            "/quiet.wav": ("audio/wav", buildTone(quietAmplitude)),
            "/loud.wav": ("audio/wav", buildTone(loudAmplitude)),
            "/silence.wav": ("audio/wav", buildTone(0)),
        }
        self.redirects: dict[str, str] = {}
        mediaServer = self

        class Handler(BaseHTTPRequestHandler):
            """Sirve los recursos y redirecciones registrados."""

            def do_GET(self) -> None:
                """Responde con el recurso, una redirección o un 404."""
                if self.path in mediaServer.redirects:
                    self.send_response(302)
                    self.send_header("Location", mediaServer.redirects[self.path])
                    self.end_headers()
                    return
                if self.path not in mediaServer.resources:
                    self.send_error(404)
                    return
                contentType, body = mediaServer.resources[self.path]
                self.send_response(200)
                self.send_header("Content-Type", contentType)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except ConnectionError:
                    # El navegador cancela descargas al cerrar o navegar.
                    self.close_connection = True

            def log_message(self, *args: Any) -> None:
                """Evita que cada petición ensucie la salida de pytest."""

        self.httpServer = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self.httpServer.server_port}"
        threading.Thread(target=self.httpServer.serve_forever, daemon=True).start()

    def addPage(self, path: str, body: str) -> str:
        """Registra una página HTML y devuelve su URL."""
        html = f"<!DOCTYPE html><meta charset='utf-8'><title>Test</title>{body}"
        self.resources[path] = ("text/html", html.encode())
        return self.origin + path

    def close(self) -> None:
        """Detiene el servidor."""
        self.httpServer.shutdown()
        self.httpServer.server_close()


def waitUntil(
    condition: Callable[[], Any], timeoutSeconds: float = defaultTimeoutSeconds
) -> Any:
    """Espera a que la condición devuelva un valor verdadero.

    Raises:
        AssertionError: Si se agota el tiempo.
    """
    deadline = time.monotonic() + timeoutSeconds
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError("La condición no se ha cumplido a tiempo")


def getExtensionId() -> str:
    """Calcula el id que Chromium asigna a una extensión sin empaquetar."""
    encoding = "utf-16-le" if sys.platform == "win32" else "utf-8"
    digest = hashlib.sha256(str(extensionPath).encode(encoding)).hexdigest()[:32]
    return "".join(chr(ord("a") + int(character, 16)) for character in digest)


measurePeakScript = """async (node) => {
  const analyser = node.context.createAnalyser();
  const samples = new Float32Array(analyser.fftSize);
  node.connect(analyser);
  await new Promise((resolve) => setTimeout(resolve, 600));
  let peak = 0;
  for (let round = 0; round < 5; round += 1) {
    analyser.getFloatTimeDomainData(samples);
    samples.forEach((sample) => { peak = Math.max(peak, Math.abs(sample)); });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  node.disconnect(analyser);
  return peak;
}"""


class ExtensionBrowser:
    """Acceso a la extensión cargada: popup, estado, badge y medición de audio."""

    def __init__(self, context: BrowserContext) -> None:
        """Espera a que el service worker esté disponible."""
        self.context = context
        self.worker: Worker = (
            context.service_workers[0]
            if context.service_workers
            else context.wait_for_event("serviceworker")
        )
        self.baseUrl = self.worker.url.removesuffix("background.js")

    def openPage(self, url: str, play: bool = True) -> tuple[Page, int]:
        """Abre una página, reproduce sus medios y devuelve también su tabId."""
        page = self.context.new_page()
        page.goto(url)
        tabId = self.worker.evaluate(
            "async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id"
        )
        if play:
            # El clic es el gesto que exige la política de reproducción automática.
            page.mouse.click(5, 5)
            page.evaluate(
                "() => document.querySelectorAll('audio,video').forEach((media) => media.play())"
            )
        return page, tabId

    def openPopup(self, tabId: int) -> Page:
        """Abre popup.html en una pestaña haciéndole creer que la activa es tabId."""
        popup = self.context.new_page()
        popup.add_init_script(f"chrome.tabs.query = async () => [{{ id: {tabId} }}];")
        popup.goto(self.baseUrl + "popup.html")
        popup.locator("#controls:not([inert])").wait_for()
        return popup

    def getState(self, tabId: int) -> dict[str, Any] | None:
        """Lee el estado de la pestaña guardado en storage.session."""
        return self.worker.evaluate("(tabId) => loadTabState(tabId)", tabId)

    def getBadge(self, tabId: int) -> str:
        """Devuelve el texto del badge de la pestaña."""
        return self.worker.evaluate("(tabId) => chrome.action.getBadgeText({ tabId })", tabId)

    def measureTab(self, tabId: int) -> float:
        """Captura la pestaña y devuelve el pico de lo que suena en ella.

        Solo sirve en modo por pista: Chrome admite una captura por pestaña.
        """
        streamId = self.worker.evaluate(
            "(tabId) => chrome.tabCapture.getMediaStreamId({ targetTabId: tabId })", tabId
        )
        meter = self.context.new_page()
        # Una página de la extensión sin scripts que interfieran en la mensajería.
        meter.goto(self.baseUrl + "icons/icon.svg")
        peak = meter.evaluate(
            """async (streamId) => {
              const stream = await navigator.mediaDevices.getUserMedia({
                audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } }
              });
              const context = new AudioContext();
              const measurePeak = %s;
              const peak = await measurePeak(context.createMediaStreamSource(stream));
              stream.getTracks().forEach((track) => track.stop());
              return peak;
            }"""
            % measurePeakScript,
            streamId,
        )
        meter.close()
        return peak

    def evaluateOffscreen(self, expression: str) -> Any:
        """Evalúa una expresión en el offscreen document mediante CDP.

        Returns:
            El valor, o None si no hay offscreen document.
        """
        session = self.context.new_cdp_session(self.context.pages[0])
        targets = session.send("Target.getTargets", {"filter": [{}]})["targetInfos"]
        target = next(
            (
                info
                for info in targets
                if info["type"] == "background_page" and info["url"].endswith("offscreen.html")
            ),
            None,
        )
        if target is None:
            return None
        replies: list[dict[str, Any]] = []
        session.on(
            "Target.receivedMessageFromTarget",
            lambda event: replies.append(json.loads(event["message"])),
        )
        attached = session.send(
            "Target.attachToTarget", {"targetId": target["targetId"], "flatten": False}
        )
        command = {
            "id": 1,
            "method": "Runtime.evaluate",
            "params": {"expression": expression, "awaitPromise": True, "returnByValue": True},
        }
        session.send(
            "Target.sendMessageToTarget",
            {"sessionId": attached["sessionId"], "message": json.dumps(command)},
        )
        deadline = time.monotonic() + defaultTimeoutSeconds
        while not replies and time.monotonic() < deadline:
            # Playwright solo entrega eventos CDP mientras atiende su bucle.
            self.context.pages[0].wait_for_timeout(50)
        session.detach()
        assert replies, "El offscreen document no ha respondido"
        result = replies[0]["result"]
        assert "exceptionDetails" not in result, result
        return result["result"].get("value")

    def measureCapture(self, tabId: int) -> float:
        """Devuelve el pico que el modo pestaña completa envía a los altavoces."""
        return self.evaluateOffscreen(
            f"""(() => {{
              const capture = captures.get({tabId});
              const node = capture.usesLimiter ? capture.trimNode : capture.gainNode;
              return ({measurePeakScript})(node);
            }})()"""
        )


@pytest.fixture(scope="session")
def mediaServer() -> Iterator[MediaServer]:
    """Servidor del mismo origen que las páginas de prueba."""
    server = MediaServer()
    yield server
    server.close()


@pytest.fixture(scope="session")
def otherOriginServer() -> Iterator[MediaServer]:
    """Servidor en otro puerto, es decir, de origen cruzado y sin CORS."""
    server = MediaServer()
    yield server
    server.close()


@pytest.fixture(params=[True], ids=["invoked"])
def extensionBrowser(
    request: pytest.FixtureRequest, tmp_path: Path
) -> Iterator[ExtensionBrowser]:
    """Chromium con la extensión cargada y un perfil nuevo.

    El popup real no se puede pulsar desde Playwright, así que por defecto la
    extensión se autoriza por línea de comandos en lugar de con activeTab. Con el
    parámetro False se comprueba el caso en que falta ese permiso.
    """
    arguments = [
        f"--disable-extensions-except={extensionPath}",
        f"--load-extension={extensionPath}",
    ]
    if request.param:
        arguments.append(f"--allowlisted-extension-id={getExtensionId()}")
    with sync_playwright() as playwright:
        context = playwright.chromium.launch_persistent_context(
            str(tmp_path / "profile"),
            channel="chromium",
            headless=True,
            args=arguments,
            # Playwright silencia el navegador por defecto y no habría nada que medir.
            ignore_default_args=["--mute-audio"],
        )
        yield ExtensionBrowser(context)
        context.close()
