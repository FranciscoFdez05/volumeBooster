# Changelog

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y las versiones, [SemVer](https://semver.org/lang/es/).
El workflow `release.yml` usa la sección de cada versión como notas de la release.

## [0.8.0] - 2026-12-15

Primera versión pública.

### Añadido
- Volumen por pestaña de 0% a 500%, con botones rápidos (100%, 200%, 300% y 500%) y reset.
- Lista de pistas: cada `<audio>` y `<video>` tiene su propio volumen y un interruptor para dejarlo intacto. Se detectan también en iframes, en shadow DOM abiertos y cuando se añaden más tarde.
- Modos **Auto**, **Por pista** y **Pestaña completa**. Auto pasa a pestaña completa si el audio es de otro dominio y no se puede amplificar por separado.
- Control de los paneles web de Vivaldi desde el popup, con un volumen independiente del de la pestaña.
- Limitador contra la distorsión, activado por defecto.
- Ajustes recordados por sitio, con opción de desactivarlo. En incógnito no se guarda nada.
- Porcentaje en el icono cuando el volumen no es 100%.
- Atajos configurables para subir un 25%, bajar un 25% y restablecer.
- Aviso al superar el 300% y avisos cuando una pista no se puede amplificar.
- Tema claro y oscuro automáticos.

### Problemas conocidos
- En Vivaldi los atajos pueden no responder en algunas sesiones.
- El audio de otro dominio dentro de un panel web de Vivaldi no se puede amplificar.
