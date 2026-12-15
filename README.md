[🇪🇸 Español](README.md) | [🇬🇧 English](README.en.md)

<p align="center">
  <img src="extension/icons/icon128.png" alt="volumeBooster" width="128">
</p>

<h1 align="center">volumeBooster</h1>

<p align="center">
  <a href="https://github.com/FranciscoFdez05/volumeBooster/releases/latest"><img src="https://img.shields.io/github/v/release/FranciscoFdez05/volumeBooster?label=versi%C3%B3n" alt="Versión"></a>
  <img src="https://img.shields.io/badge/JavaScript-sin%20dependencias-F7DF1E" alt="JavaScript sin dependencias">
  <img src="https://img.shields.io/badge/Manifest-V3-0F766E" alt="Manifest V3">
  <img src="https://img.shields.io/badge/Chromium-116%2B-4285F4" alt="Chromium 116 o superior">
  <a href="LICENSE"><img src="https://img.shields.io/badge/Licencia-MIT-blue" alt="Licencia MIT"></a>
</p>

---

Extensión para Vivaldi y otros navegadores Chromium que sube el volumen de una pestaña hasta el 500% y permite elegir qué vídeos o audios de la página se amplifican.

<p align="center">
  <img src="docs/images/popup.png" alt="Popup de volumeBooster con dos pistas, una de ellas desactivada" width="340">
</p>

## ✨ Características ✨

- **Volumen por pestaña**: de 0% a 500%, con botones rápidos y reset.
- **Control por pista**: cada `<audio>` y `<video>` tiene su propio volumen y un interruptor para dejarlo intacto.
- **Dos modos de amplificación**: por pista o pestaña completa. En Auto, la extensión pasa a pestaña completa si una pista no se puede amplificar por separado.
- **Memoria por sitio**: los ajustes se guardan en el navegador y se reaplican al volver. Se puede desactivar, y en incógnito no se guarda nada.
- **Paneles web de Vivaldi**: el popup permite elegir entre la pestaña actual y cada panel abierto, con volúmenes independientes.
- **Limitador**: reduce la distorsión al amplificar. Activado por defecto.
- **Badge y atajos de teclado**: el icono muestra el porcentaje cuando no es 100%, y los atajos se pueden cambiar.
- **Ligera en reposo**: en las páginas sin ajustes no observa el contenido ni crea nodos de audio.

## 🖥 Requisitos

| Para | Necesitas |
|---|---|
| **Usarla** | Un navegador basado en Chromium 116 o superior (Vivaldi, Chrome, Edge, Brave...) |
| **Ejecutar los tests** | Python 3.10 o superior, con `requirements-dev.txt` |

## 📦 Guía de instalación ⚙

1. Descarga [**volumeBooster.zip**](https://github.com/FranciscoFdez05/volumeBooster/releases/latest/download/volumeBooster.zip) y descomprímelo en una carpeta que no vayas a borrar: el navegador carga la extensión desde ahí.
2. Abre `vivaldi://extensions` (`chrome://extensions` en otros navegadores) y activa el **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y elige la carpeta `volumeBooster`, la que contiene `manifest.json`.
4. Recarga las pestañas que ya tenías abiertas.

### Actualizar

Descarga el ZIP nuevo, sustituye el contenido de la misma carpeta y pulsa el botón de recargar de la extensión en `vivaldi://extensions`. Si no cambias la carpeta de sitio, los ajustes guardados se conservan. Los cambios de cada versión están en el [CHANGELOG](CHANGELOG.md).

### Desde el código fuente

```bash
git clone https://github.com/FranciscoFdez05/volumeBooster.git
```

Sigue los mismos pasos, pero elige la carpeta `extension` del repositorio.

## 📋 Guía de uso 🕹

1. Abre una página con audio o vídeo y pulsa el icono de volumeBooster.
2. Mueve el slider o usa los botones rápidos. Por encima del 300% aparece un aviso: ese volumen puede distorsionar y dañar altavoces u oídos.
3. En **Pistas**, ajusta cada elemento o apaga su interruptor para que suene sin cambios. El volumen de la pista se multiplica por el de la pestaña (200% y 50% dan 100%), con un máximo del 500%.
4. **Reset** devuelve la pestaña y sus pistas al 100%.

### Modos

| Modo | Qué hace | Cuándo usarlo |
|---|---|---|
| **Auto** | Usa el modo por pista y cambia a pestaña completa si hace falta | Por defecto |
| **Por pista** | Amplifica cada elemento por separado | Para subir unas pistas y otras no |
| **Pestaña completa** | Captura y amplifica todo el audio de la pestaña | Si no se detectan pistas o el audio viene de otro dominio |

Si el badge está en gris, la captura de la pestaña aún no está activa: abre el popup para iniciarla. El navegador solo la permite después de usar la extensión en esa página.

### Atajos

| Atajo | Acción |
|---|---|
| `Alt+Shift+Flecha arriba` | Subir un 25% |
| `Alt+Shift+Flecha abajo` | Bajar un 25% |
| `Alt+Shift+0` | Reset |

Se cambian en `vivaldi://extensions/shortcuts` (`chrome://extensions/shortcuts` en otros navegadores).

### En Vivaldi

- **Paneles web**: si hay alguno abierto, el popup muestra la lista **Controlar** para elegir entre la pestaña actual y el panel. En los paneles solo funciona la amplificación por pista.
- **Mosaico de pestañas**: el popup actúa sobre la pestaña activa.
- **Atajos que no responden**: Vivaldi a veces no entrega los atajos a las extensiones. Prueba a reiniciarlo o a poner el atajo como **Global** en `vivaldi://extensions/shortcuts`.

### Limitaciones conocidas

- **CORS en el modo por pista**: el navegador no deja procesar audio de otro dominio si el servidor no lo autoriza. Esas pistas solo se amplifican en modo pestaña completa.
- **Pistas sin señal**: si un elemento ya amplificado cambia a un audio de otro dominio sin CORS, se queda mudo hasta recargar la página. El popup lo avisa.
- **Contenido con DRM**: el contenido protegido puede no amplificarse en ninguno de los dos modos.
- **Audio fuera del alcance del modo por pista**: no se detectan los medios en shadow DOM cerrados, en iframes a los que la extensión no puede acceder, los que la página reproduce sin insertarlos en el documento ni los sonidos generados con Web Audio. Usa el modo pestaña completa.
- **Pestaña completa al volver a un sitio**: el ajuste se recuerda, pero hay que abrir el popup para reactivar la captura.
- **Una captura por pestaña**: este modo falla si otra extensión ya está capturando la pestaña.
- **Paneles web con audio de otro dominio**: Vivaldi no permite capturar un panel, así que ese audio solo se amplifica abriendo la página en una pestaña.
- **Páginas internas**: no funciona en `vivaldi://`, `chrome://` ni en la tienda de extensiones.

## 🤝 Contribuciones 🤝

1. Haz un fork del repositorio.
2. Crea una rama: `git checkout -b feature/nueva-funcionalidad`.
3. Comprueba que los tests pasan. Usan un Chromium real y miden el audio de salida:

   ```bash
   python -m venv .venv
   source .venv/bin/activate    # En Windows: .venv\Scripts\activate
   pip install -r requirements-dev.txt
   playwright install chromium
   python -m pytest tests
   ```

4. Haz commit y abre un Pull Request.

## 📜 Licencia

Este proyecto está bajo la licencia MIT. Consulta el archivo [LICENSE](LICENSE).

---

Developed with ❤ by [Francisco](https://github.com/FranciscoFdez05)
