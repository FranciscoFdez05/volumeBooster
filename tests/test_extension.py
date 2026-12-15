"""Tests de extremo a extremo de volumeBooster sobre Chromium."""

import pytest
from conftest import (
    ExtensionBrowser,
    MediaServer,
    loudAmplitude,
    quietAmplitude,
    waitUntil,
)
from playwright.sync_api import Page

relativeTolerance = 0.1


def setSlider(popup: Page, selector: str, value: int) -> None:
    """Mueve un slider como lo haría el usuario, con su evento input."""
    popup.locator(selector).first.fill(str(value))


def waitForTrackStatus(popup: Page, text: str) -> None:
    """Espera a que alguna pista del popup muestre el estado indicado."""
    popup.locator(".trackStatus", has_text=text).first.wait_for(timeout=10000)


@pytest.mark.parametrize("volume", [0, 50, 200, 500])
def testElementModeScalesTabOutput(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer, volume: int
) -> None:
    """El audio que sale de la pestaña se multiplica por el volumen elegido."""
    url = mediaServer.addPage("/basic.html", "<audio id=a src=/quiet.wav loop></audio>")
    _, tabId = extensionBrowser.openPage(url)
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude, rel=0.1)

    popup = extensionBrowser.openPopup(tabId)
    setSlider(popup, "#volumeSlider", volume)
    waitForTrackStatus(popup, "Amplificando")

    expectedPeak = quietAmplitude * volume / 100
    assert extensionBrowser.measureTab(tabId) == pytest.approx(
        expectedPeak, rel=relativeTolerance, abs=0.001
    )
    assert extensionBrowser.getBadge(tabId) == f"{volume}%"


def testLimiterAvoidsClipping(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Con un tono fuerte al 500% el limitador evita superar el fondo de escala."""
    url = mediaServer.addPage("/loud.html", "<audio src=/loud.wav loop></audio>")
    _, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    popup.get_by_role("button", name="500%").click()
    waitForTrackStatus(popup, "Amplificando")
    assert popup.locator("#highVolumeNotice").is_visible()
    assert extensionBrowser.measureTab(tabId) < 1

    popup.locator("#limiterSwitch").uncheck()
    waitUntil(lambda: not extensionBrowser.getState(tabId)["limiter"])
    assert extensionBrowser.measureTab(tabId) >= 1


def testTrackCanBeExcluded(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Una pista desactivada ni se amplifica ni se conecta a Web Audio."""
    url = mediaServer.addPage(
        "/tracks.html",
        "<audio title=Uno src=/quiet.wav loop></audio><video title=Dos src=/quiet.wav loop></video>",
    )
    page, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    popup.get_by_role("switch", name="Amplificar Dos").uncheck()
    setSlider(popup, "#volumeSlider", 200)
    waitForTrackStatus(popup, "Amplificando")
    popup.locator(".trackStatus", has_text="Desactivada").wait_for()

    page.evaluate("() => document.querySelector('audio').pause()")
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude, rel=0.1)
    page.evaluate(
        "() => { document.querySelector('audio').play(); document.querySelector('video').pause(); }"
    )
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude * 2, rel=0.1)


def testTrackVolumeMultipliesGlobal(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """El volumen de la pista se combina con el global sin pasar del 500%."""
    url = mediaServer.addPage("/multiply.html", "<audio src=/quiet.wav loop></audio>")
    _, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    setSlider(popup, ".trackSlider", 200)
    waitForTrackStatus(popup, "Amplificando")
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude * 2, rel=0.1)

    setSlider(popup, "#volumeSlider", 400)
    waitUntil(lambda: extensionBrowser.getState(tabId)["volume"] == 400)
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude * 5, rel=0.1)


def testDetectsShadowDomIframesAndLateElements(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer, otherOriginServer: MediaServer
) -> None:
    """Se detectan medios en shadow DOM, en iframes y añadidos más tarde."""
    frameUrl = otherOriginServer.addPage(
        "/frame.html", "<audio title=EnIframe src=/quiet.wav></audio>"
    )
    url = mediaServer.addPage(
        "/nested.html",
        f"""<div id=host></div><iframe src="{frameUrl}"></iframe><script>
        document.getElementById("host").attachShadow({{ mode: "open" }}).innerHTML =
          "<audio title=EnShadow src=/quiet.wav></audio>";
        </script>""",
    )
    page, tabId = extensionBrowser.openPage(url, play=False)
    popup = extensionBrowser.openPopup(tabId)
    for name in ("EnIframe", "EnShadow"):
        popup.locator(".trackName", has_text=name).wait_for()

    setSlider(popup, "#volumeSlider", 200)
    waitUntil(lambda: extensionBrowser.getState(tabId)["volume"] == 200)
    popup.close()
    page.mouse.click(5, 5)
    # Sin popup no hay sondeo: solo el MutationObserver puede encontrarlo.
    page.evaluate(
        """() => {
          const media = document.createElement("audio");
          media.src = "/quiet.wav";
          media.loop = true;
          const wrapper = document.createElement("div");
          wrapper.append(media);
          document.getElementById("host").shadowRoot.append(wrapper);
          media.play();
        }"""
    )
    page.wait_for_timeout(1500)
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude * 2, rel=0.1)


def testSettingsAreRememberedPerSite(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Los ajustes vuelven al recargar y dejan de hacerlo sin memoria por sitio."""
    url = mediaServer.addPage("/memory.html", "<audio src=/quiet.wav loop></audio>")
    page, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    setSlider(popup, "#volumeSlider", 200)
    waitUntil(
        lambda: extensionBrowser.worker.evaluate("() => chrome.storage.local.get()").get(
            "site:127.0.0.1"
        )
    )
    popup.close()

    page.reload()
    page.mouse.click(5, 5)
    page.evaluate("() => document.querySelector('audio').play()")
    page.wait_for_timeout(500)
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude * 2, rel=0.1)
    assert extensionBrowser.getBadge(tabId) == "200%"

    popup = extensionBrowser.openPopup(tabId)
    popup.locator("#rememberSwitch").uncheck()
    waitUntil(
        lambda: extensionBrowser.worker.evaluate("() => isMemoryEnabled()") is False
    )
    page.reload()
    waitUntil(lambda: extensionBrowser.getState(tabId)["volume"] == 100)
    assert extensionBrowser.getBadge(tabId) == ""


def testResetRestoresVolumeAndTracks(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Reset deja el volumen y las pistas al 100% y borra lo guardado."""
    url = mediaServer.addPage("/reset.html", "<audio src=/quiet.wav loop></audio>")
    _, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    setSlider(popup, "#volumeSlider", 300)
    setSlider(popup, ".trackSlider", 50)
    waitUntil(lambda: extensionBrowser.getState(tabId)["tracks"])
    popup.locator("#resetButton").click()
    waitUntil(lambda: extensionBrowser.getState(tabId)["volume"] == 100)
    assert extensionBrowser.getState(tabId)["tracks"] == {}
    assert popup.locator("#volumeSlider").input_value() == "100"
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude, rel=0.1)
    waitUntil(
        lambda: "site:127.0.0.1"
        not in extensionBrowser.worker.evaluate("() => chrome.storage.local.get()")
    )


def testCommandsChangeVolume(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Los atajos suben y bajan un 25%, se detienen en 0% y restablecen."""
    url = mediaServer.addPage("/commands.html", "<audio src=/quiet.wav></audio>")
    _, tabId = extensionBrowser.openPage(url, play=False)

    def runCommand(command: str) -> int:
        extensionBrowser.worker.evaluate(
            "([command, id]) => handleCommand(command, { id })", [command, tabId]
        )
        return extensionBrowser.getState(tabId)["volume"]

    assert runCommand("volumeUp") == 125
    assert runCommand("volumeDown") == 100
    assert [runCommand("volumeDown") for _ in range(5)] == [75, 50, 25, 0, 0]
    assert runCommand("volumeReset") == 100


def testTabModeAmplifiesCrossOriginAudio(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer, otherOriginServer: MediaServer
) -> None:
    """En Auto, un medio sin CORS activa la captura y se amplifica una sola vez."""
    url = mediaServer.addPage(
        "/cors.html",
        f"<audio src={otherOriginServer.origin}/quiet.wav loop></audio>"
        "<audio src=/quiet.wav></audio>",
    )
    page, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    setSlider(popup, "#volumeSlider", 300)
    waitUntil(lambda: extensionBrowser.getState(tabId)["captured"])
    # Termina la pista del mismo origen para medir solo la de origen cruzado.
    page.evaluate("() => document.querySelectorAll('audio')[1].pause()")
    assert extensionBrowser.measureCapture(tabId) == pytest.approx(quietAmplitude * 3, rel=0.1)

    # La pista del mismo origen también suena x3, y no x9.
    page.evaluate(
        """() => {
          const [crossOriginMedia, ownMedia] = document.querySelectorAll("audio");
          crossOriginMedia.pause();
          ownMedia.loop = true;
          ownMedia.play();
        }"""
    )
    assert extensionBrowser.measureCapture(tabId) == pytest.approx(quietAmplitude * 3, rel=0.1)

    popup.locator("#resetButton").click()
    waitUntil(lambda: not extensionBrowser.getState(tabId)["captured"])
    assert extensionBrowser.evaluateOffscreen("1") is None


def testRedirectToOtherOriginIsNotMuted(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer, otherOriginServer: MediaServer
) -> None:
    """Una redirección a otro origen se detecta sin enmudecer el elemento."""
    mediaServer.redirects["/redirect.wav"] = f"{otherOriginServer.origin}/quiet.wav"
    url = mediaServer.addPage("/redirect.html", "<audio src=/redirect.wav loop></audio>")
    _, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    popup.locator('[name="mode"][value="element"]').check()
    setSlider(popup, "#volumeSlider", 200)
    waitForTrackStatus(popup, "Origen cruzado")
    assert popup.locator("#useTabModeButton").is_visible()
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude, rel=0.1)


def testSourceThatBecomesSilentIsReported(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer, otherOriginServer: MediaServer
) -> None:
    """Si un elemento ya enrutado pasa a un medio sin CORS, se avisa del silencio."""
    url = mediaServer.addPage("/swap.html", "<audio src=/quiet.wav loop></audio>")
    page, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    setSlider(popup, "#volumeSlider", 200)
    waitForTrackStatus(popup, "Amplificando")
    page.evaluate(
        """(source) => {
          const media = document.querySelector("audio");
          media.src = source;
          media.play();
        }""",
        f"{otherOriginServer.origin}/quiet.wav",
    )
    waitForTrackStatus(popup, "Sin señal")
    assert popup.locator("#silentNotice").is_visible()
    waitUntil(lambda: extensionBrowser.getState(tabId)["silentRouting"])


def testNewSourceKeepsBeingAmplified(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Cambiar a otro medio del mismo origen mantiene la amplificación."""
    url = mediaServer.addPage("/playlist.html", "<audio src=/silence.wav loop></audio>")
    page, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    setSlider(popup, "#volumeSlider", 200)
    waitForTrackStatus(popup, "Amplificando")
    page.evaluate(
        """() => {
          const media = document.querySelector("audio");
          media.src = "/quiet.wav";
          media.play();
        }"""
    )
    page.wait_for_timeout(1500)
    waitForTrackStatus(popup, "Amplificando")
    assert extensionBrowser.measureTab(tabId) == pytest.approx(quietAmplitude * 2, rel=0.1)


def testLeavingThePageReleasesCapture(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Navegar a una página interna o cerrar la pestaña libera la captura."""
    url = mediaServer.addPage("/leave.html", "<audio src=/quiet.wav loop></audio>")
    for leavePage in (lambda page: page.goto("chrome://version"), lambda page: page.close()):
        page, tabId = extensionBrowser.openPage(url)
        popup = extensionBrowser.openPopup(tabId)
        popup.locator('[name="mode"][value="tab"]').check()
        setSlider(popup, "#volumeSlider", 200)
        waitUntil(lambda: extensionBrowser.getState(tabId)["captured"])
        popup.close()
        leavePage(page)
        waitUntil(lambda: extensionBrowser.getState(tabId) is None)
        assert extensionBrowser.evaluateOffscreen("1") is None


@pytest.mark.parametrize("extensionBrowser", [False], ids=["notInvoked"], indirect=True)
def testCaptureWithoutPermissionIsReported(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Sin activeTab la captura falla con un aviso y sin dejar restos."""
    url = mediaServer.addPage("/denied.html", "<audio src=/quiet.wav loop></audio>")
    _, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    popup.locator('[name="mode"][value="tab"]').check()
    setSlider(popup, "#volumeSlider", 200)
    popup.locator("#captureNotice").wait_for()
    assert not extensionBrowser.getState(tabId)["captured"]
    assert extensionBrowser.evaluateOffscreen("1") is None


def testNeutralPageCreatesNothing(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Sin ajustes, abrir el popup no conecta el medio a Web Audio."""
    url = mediaServer.addPage("/neutral.html", "<audio src=/quiet.wav loop></audio>")
    page, tabId = extensionBrowser.openPage(url)
    popup = extensionBrowser.openPopup(tabId)
    waitForTrackStatus(popup, "Sin amplificar")
    # Falla con InvalidStateError si la extensión ya hubiera conectado el elemento.
    page.evaluate(
        "() => new AudioContext().createMediaElementSource(document.querySelector('audio'))"
    )
    setSlider(popup, "#volumeSlider", 200)
    waitForTrackStatus(popup, "Controlada por la página")


def testVivaldiPanelCanBeControlled(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """El popup ofrece los paneles web, que tabs.query no lista, y los amplifica.

    El panel se simula ocultando una pestaña a tabs.query, que es como los presenta
    Vivaldi: así el test es válido en cualquier Chromium.
    """
    panelUrl = mediaServer.addPage("/panel.html", "<audio title=Radio src=/quiet.wav loop></audio>")
    tabUrl = mediaServer.addPage("/tab.html", "<audio title=Propia src=/quiet.wav loop></audio>")
    _, panelId = extensionBrowser.openPage(panelUrl)
    _, tabId = extensionBrowser.openPage(tabUrl)
    extensionBrowser.worker.evaluate(
        """(panelId) => {
          const queryTabs = chrome.tabs.query.bind(chrome.tabs);
          chrome.tabs.query = async (filter) =>
            (await queryTabs(filter)).filter((tab) => tab.id !== panelId);
        }""",
        panelId,
    )
    popup = extensionBrowser.openPopup(tabId)
    popup.locator(".trackName", has_text="Propia").wait_for()
    popup.locator("#targetSelect").select_option(str(panelId))
    popup.locator(".trackName", has_text="Radio").wait_for()
    assert popup.locator(".trackName", has_text="Propia").count() == 0
    assert popup.locator('[name="mode"][value="tab"]').is_disabled()

    setSlider(popup, "#volumeSlider", 200)
    waitForTrackStatus(popup, "Amplificando")
    assert extensionBrowser.getState(tabId)["volume"] == 100
    assert extensionBrowser.measureTab(panelId) == pytest.approx(quietAmplitude * 2, rel=0.1)


def testTabsAreNotOfferedAsPanels(
    extensionBrowser: ExtensionBrowser, mediaServer: MediaServer
) -> None:
    """Sin paneles web no aparece el selector de destino."""
    url = mediaServer.addPage("/noPanel.html", "<audio src=/quiet.wav></audio>")
    extensionBrowser.openPage(url, play=False)
    _, tabId = extensionBrowser.openPage(url, play=False)
    popup = extensionBrowser.openPopup(tabId)
    popup.locator(".trackName").wait_for()
    assert popup.locator("#targetRow").is_hidden()
