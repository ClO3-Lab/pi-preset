![Preset](docs/images/preset.svg)

# pi-preset

[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md)

**Elige un conjunto de herramientas para cada sesión de pi.**

Una ventana está modificando código y otra solo quiere entenderlo. Escribe `/preset` para cambiar el modo de trabajo de la segunda ventana; la primera seguirá funcionando igual.

Un modo puede elegir herramientas, filtrar las skills que ve el modelo y añadir un fragmento de prompt. El cambio solo afecta a la sesión actual. Al volver a abrir la sesión, pi-preset recupera tu elección siguiendo la rama actual.

## Primer uso: prueba el modo «leer código»

1. Extrae el paquete de distribución `pi-preset.tar.gz` en `~/.pi/agent/extensions/pi-preset/` y comprueba que `index.ts` esté directamente dentro de ese directorio (sin una carpeta extra intermedia). Si instalaste la extensión antigua `context-budget`, muévela fuera del directorio `extensions` antes de continuar, para evitar que se carguen dos comandos `/preset` a la vez. Puedes conservar su configuración anterior.
2. Añade un modo en `~/.pi/agent/pi-preset.json`. Si el archivo ya existe, fusiona únicamente la entrada `review` dentro de tu objeto `presets` actual, sin sobrescribir el resto de los ajustes.

```json
{
  "presets": {
    "review": {
      "description": "读代码，解释它是怎么工作的",
      "onlyTools": ["read"],
      "skills": [],
      "appendPrompt": "先解释代码在做什么，再指出值得留意的地方。"
    }
  }
}
```

3. En pi, escribe `/reload` y luego `/preset`. Selecciona `review` y pulsa Enter. Escribe `/preset status` para ver el modo actual y la cantidad de herramientas activas.

![Ilustración del panel de modo de trabajo: las flechas mueven el cursor, Enter aplica y Esc cancela](docs/images/panel.svg)

La interfaz y las notificaciones están actualmente en chino: el título del panel `工作模式` significa «modo de trabajo» y `（当前）` en la salida de comandos significa «(actual)». `● 当前` marca el modo en uso y la flecha indica el modo que estás a punto de elegir. Mover el cursor no cambia de modo; pulsa Esc para salir sin cambios (`Ctrl+C` también cancela).

**¿Quieres volver al estado inicial?** Escribe `/preset reset`. Restaura el conjunto original de herramientas de esta sesión y borra los interruptores temporales.

Si configuraste `PI_CODING_AGENT_DIR`, sustituye `~/.pi/agent` en las rutas anteriores por el directorio que hayas definido. Lo mismo aplica a `~/.pi/agent/skills/` más abajo.

## Úsalo sin abrir el panel

En cualquier cliente compatible con comandos de pi, prueba estas líneas una a una:

```text
/preset list
/preset show review
/preset use review
/preset status
/preset reset
```

Para quitar temporalmente una herramienta, escribe `/preset disable bash`. Para volver a añadirla, usa `/preset enable bash`. **Los interruptores temporales acompañan a la sesión actual**: se conservan incluso si cambias a `default`. Para deshacerlos por completo, usa `reset`.

Cambiar de modo no modifica la configuración compartida. Usa `/preset save 新名字` solo cuando quieras guardar los ajustes para reutilizarlos en otras sesiones (sustituye `新名字` por el nombre que quieras; si lo omites, se usa el nombre del preset actual, siempre que no sea `default`). Antes de guardar, ejecuta `list` para evitar sobrescribir un preset con el mismo nombre.

Si te integras mediante JSONL-RPC, lee `notifyType` y `message` de los mensajes cuyo `type` sea `extension_ui_request` y cuyo `method` sea `notify`. Que la respuesta tenga `success: true` solo indica que pi procesó el comando; también puedes recibirlo si falló el guardado, así que revisa también el nivel y el texto de la notificación.

## Empieza con dos plantillas

¿Acabas de instalarlo y solo ves `default`? Es lo normal. El proyecto incluye estas dos plantillas: basta con añadir a tu configuración las entradas de `presets` que quieras usar.

| Plantilla | Para qué sirve |
| --- | --- |
| [zero](skills/pi-preset/zero.json) | Parte con una lista de herramientas vacía y un catálogo de skills vacío; ideal para hablar solo del contenido que pegues. |
| [minimal](skills/pi-preset/minimal.json) | Conserva las herramientas básicas de lectura/escritura, edición y terminal. Si están instaladas las extensiones correspondientes, también habilita las tareas en segundo plano y `recall`. Su catálogo de skills queda vacío. |

Ninguna de las dos plantillas añade texto al prompt. Para probar la plantilla tal cual está definida, ejecuta primero `/preset reset` (así también limpias posibles interruptores temporales previos) y después `/preset use zero` o `/preset use minimal`.

¿Quieres que pi te ayude a diseñar uno? Copia [el directorio de skills de pi-preset](skills/pi-preset/) completo en `~/.pi/agent/skills/pi-preset/`, ejecuta `/reload` mientras estás en `default` y prueba a decir:

> A partir de minimal, ayúdame a diseñar un modo para revisar código. Primero dime qué herramientas quedarán; no escribas nada en la configuración.

## Modifica un modo por tu cuenta

Copia el `review` de arriba, cámbiale el nombre y ajusta `onlyTools` según la tarea. Si omites `skills`, se conserva el catálogo original de skills; solo con `[]` se vacía. Si prefieres elegir por extensión o grupo de herramientas MCP, quita primero `onlyTools` y luego usa `extensions` y `mcp`.

Estos interruptores deciden qué herramientas y skills puede ver el modelo; **no son un entorno aislado de seguridad**. Los oyentes de eventos de las extensiones pueden seguir ejecutándose, los servicios MCP no se desconectan y los archivos de skills permanecen en el disco.

La documentación de desarrollo está escrita en chino.

[Guía de desarrollo](docs/develop.md) · [Referencia de configuración y comandos](docs/contract.md) · [Apache-2.0](LICENSE)
