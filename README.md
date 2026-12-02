# n8n-loomly

Paquete comunitario no oficial para n8n autohospedado. Lee directamente la aplicación web de Loomly con tu sesión y usa su historial para disparar workflows. El mismo paquete permite enviar esos eventos por webhook a otro workflow o a otro servicio. El flujo funciona con n8n y Loomly, sin Zapier ni el MCP.

## Instalación

Se ha probado con n8n autohospedado **2.49.9** y Node.js **24**. Instala el paquete compilado de la [Release v0.3.1](https://github.com/borborborja/n8n-nodes-loomly/releases/tag/v0.3.1) con el usuario que ejecuta n8n.

```bash
npm install --prefix "$HOME/.n8n/nodes" https://github.com/borborborja/n8n-nodes-loomly/releases/download/v0.3.1/n8n-nodes-loomly-0.3.1.tgz
```

Con la imagen oficial de Docker, si tu contenedor se llama `n8n` y usa el directorio de datos predeterminado:

```bash
docker exec -u node n8n npm install --prefix /home/node/.n8n/nodes https://github.com/borborborja/n8n-nodes-loomly/releases/download/v0.3.1/n8n-nodes-loomly-0.3.1.tgz
docker restart n8n
```

Después de instalar, reinicia n8n. Si usas un directorio de datos personalizado, apunta `--prefix` a su subdirectorio `nodes`. En modo cola, instala el mismo paquete en los procesos que cargan o ejecutan los workflows. [Instalación manual de nodos](https://docs.n8n.io/integrations/community-nodes/installation-and-management/manual-installation/)

Para leer o escribir en Loomly, crea una credencial **Loomly Web Session**. En un navegador donde ya tengas iniciada tu sesión en **app.loomly.com**, abre las herramientas de desarrollador y busca la cookie `_loomly_session` en la sección de almacenamiento. Copia únicamente su valor al campo **Session Cookie** de n8n. Comprueba el acceso ejecutando **Loomly → Calendar → List**. Si Loomly caduca la sesión, sustituye ese valor por el de una sesión válida. Si Loomly rota la cookie durante un sondeo o una operación, se reutiliza en esa ejecución. La credencial de n8n conserva el valor guardado. n8n cifra la credencial y el nodo limita su uso a `https://app.loomly.com`. Los PDF se descargan desde el host de documentos de Loomly sin enviar la cookie.

## Eventos y webhooks desde la web

El selector **Calendars** se carga con los calendarios que puede ver la credencial **Loomly Web Session**. Puedes elegir varios y n8n guarda sus IDs. En **Calendar Scope**, usa **All Visible Calendars** para seguir todos los calendarios visibles o **Enter Calendar IDs** para indicarlos manualmente.

Los workflows guardados con la versión 1 del trigger conservan sus IDs y su configuración. Para usar el selector en un workflow existente, añade un **Loomly Trigger** nuevo, conecta la misma credencial y selecciona sus calendarios y filtros. Los nodos nuevos usan la versión 2.

1. Añade **Loomly Trigger**, elige una credencial **Loomly Web Session**, el intervalo y los eventos. En **Calendar Scope**, usa **Selected Calendars** y elige los calendarios en **Calendars**. Cada opción muestra su nombre y su ID.
2. Conecta tus acciones directamente al disparador o conéctalo a **Loomly → Event → Send Webhook**. También puedes importar el [workflow de ejemplo](examples/loomly-webhook-delivery.json).
3. Para enviar un webhook, configura una credencial **Loomly Webhook Destination** con la URL HTTPS y un secreto compartido de al menos 32 caracteres. Si el destino es otro workflow de n8n, añade allí **Loomly Webhook**, selecciona una credencial **Loomly Webhook Secret** con el mismo secreto, publica el workflow receptor y copia su URL de producción a la credencial de destino.
4. Publica el workflow que lee Loomly. La primera lectura correcta establece una referencia. Genera luego un evento en Loomly y espera al siguiente sondeo.

**Loomly Trigger** consulta los posts de los calendarios y lee el historial web de cada post dentro de la ventana seleccionada. El intervalo de n8n determina la frecuencia. La ventana incluye el mes en curso y, por defecto, un mes anterior y uno siguiente. El número de calendarios, las páginas por mes y los posts consultados afectan a la duración. Puedes filtrar por calendario, estado actual, destino de una transición, red, etiqueta y nombre de canal personalizado. Los valores del mismo filtro se combinan con OR y los filtros se combinan con AND. Usa `calendar_id:label_id` para las etiquetas y selecciona sus calendarios.

| Tipo | Qué observa en el historial |
| --- | --- |
| `loomly.comment.created` | Comentario interno con visibilidad explícita. |
| `loomly.comment.edited` | Fecha `last_edited_at` posterior a la creación del comentario. Loomly expone el texto actual y la última edición observable. |
| `loomly.post.created` | Entrada de historial de creación de un post. |
| `loomly.post.edited` | Edición y nombres de los campos que cambió. |
| `loomly.post.assignment_changed` | Cambio entre dos listas de IDs de usuarios asignados. |
| `loomly.post.state_changed` | Estado anterior y destino de la transición. |
| `loomly.post.transition_guarded` | La aplicación registró una intervención de una regla del workflow. |
| `loomly.post.publish_result` | Entrada de publicación. Incluye el canal y el resultado cuando el historial los identifica. |
| `loomly.post.published` | Transición global del post al estado publicado. |
| `loomly.post.publish_failed` | Transición global del post al estado de error. |
| `loomly.custom_channel.publish_required` | Un Custom Channel programado llegó a su hora y el historial web no registra su publicación correcta. Se selecciona explícitamente. |

Los dos estados de publicación globales se seleccionan por separado y pueden acompañar al aviso de cambio de estado. Los comentarios privados requieren habilitar **Include Private Comments** tanto en el disparador como en el receptor. Los comentarios con visibilidad desconocida se excluyen.

Un sondeo que falla conserva el punto de lectura previo. El disparador usa IDs estables para evitar repetir las entradas ya vistas. Cambiar los filtros o la credencial seleccionada establece una referencia nueva. El modo manual devuelve hasta diez eventos recientes que Loomly haya devuelto para los filtros seleccionados y conserva el cursor de producción. Si el nodo de envío está conectado, una ejecución manual también puede emitir webhooks. La cobertura se limita a las vistas paginadas y al historial que devuelve Loomly. No se pueden observar los cambios de posts fuera de la ventana si Loomly no los devuelve.

**Send Webhook** envía JSON con los campos `type`, `id`, `timestamp` y `data`. Pone el secreto en `X-Loomly-Webhook-Secret` y el ID estable en `Idempotency-Key`. La solicitud no sigue redirecciones. **Loomly Webhook** responde `202` si admite el evento, `204` si lo descartan sus filtros, `401` si falla la autenticación y `400` si el JSON no cumple el contrato. El resultado de envío `acknowledged` confirma la respuesta HTTP. El cursor del sondeo registra eventos cuando los entrega a n8n. Para recuperar un fallo del destino, usa el evento de la ejecución fallida y conserva su ID. El workflow de ejemplo permite que los demás eventos del lote sigan su curso cuando falla un envío.

```json
{
  "type": "loomly.post.state_changed",
  "id": "loomly:12:34:fixture",
  "timestamp": "2026-11-30T12:00:00.000Z",
  "data": {
    "calendar_id": 12,
    "post_id": 34,
    "post_url": "https://app.loomly.com/calendars/12/posts/34",
    "from_state": "draft",
    "to_state": "pending_approval"
  }
}
```

## Publicar un Custom Channel en Telegram o X

Importa el [workflow de publicación por nombre](examples/loomly-custom-channel-routing.json). Elige tu credencial **Loomly Web Session** y, elige uno o más calendarios en **Calendars** dentro de **Loomly Trigger**. En Loomly, selecciona **Custom Channel**, ponle el nombre deseado en el post y prográmalo. Cuando llegue la hora efectiva de ese canal, el disparador consulta el post y su historial en la web. Excluye borradores, posts ya publicados en ese canal y los que Loomly identifica como programados manualmente fuera de su flujo de programación. [Custom Channel en Loomly](https://loomly.zendesk.com/hc/en-us/articles/38970534476827-How-to-Set-Up-Custom-Channels-in-Loomly)

- **Telegram** publica el texto en el Chat ID que configures. Usa un bot con permiso para publicar en ese canal. [Credenciales de Telegram en n8n](https://docs.n8n.io/integrations/builtin/credentials/telegram/) · [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage)
- **X** publica el texto en la cuenta que conectes con una credencial OAuth2 de X con acceso de escritura. [Credenciales de X en n8n](https://docs.n8n.io/integrations/builtin/credentials/twitter/)

El evento conserva el nombre original en `data.custom_channel_name`. El Switch usa `data.custom_channel_key`, que normaliza mayúsculas y espacios sin quitar acentos. Puedes añadir una rama por cada nombre y configurar un destino distinto. El evento entrega `scheduled_at`, el `copy` efectivo, `copy_mode` y la disponibilidad de medios. Si se personalizan la hora o el texto de un canal, el nodo usa esos valores. [Contenido genérico y personalizado en Loomly](https://loomly.zendesk.com/hc/en-us/articles/39256457269531-3-Post-Builder)

La plantilla publica texto. Los posts con adjuntos, medios sin confirmar, contenido vacío, nombres sin ruta o errores de publicación quedan en la salida de revisión. La automatización empieza a seguir vencimientos tras su primera lectura correcta. Las ejecuciones manuales del disparador no emiten este evento. Después de una publicación externa, puedes usar **Mark as Published** en Loomly.

## Recuperar imágenes desde el webhook

El evento `loomly.custom_channel.publish_required` devuelve dos listas de fotos. `data.images` contiene las imágenes **efectivas del Custom Channel**. Si Loomly hereda el contenido general, contiene las mismas referencias que `data.general_images`. Si el canal tiene una variante vacía, conserva `[]`. `data.general_images` contiene las fotos generales independientemente de la variante del canal. Una lista `null` indica que el detalle web no permite confirmar esa colección. `data.media_mode` distingue `custom`, `inherit` y `unavailable`. [Contenido y medios por canal en Loomly](https://loomly.zendesk.com/hc/en-us/articles/39256457269531-3-Post-Builder)

Cada referencia incluye `attachment_id` y, cuando Loomly los devuelve, `media_id` y `file_name`. Activa **Include Image URLs** en el disparador si quieres enviar además una URL temporal en cada referencia disponible. El receptor conserva los enlaces de almacenamiento reconocidos. Trátalos como enlaces de acceso al archivo si reenvías el evento. Al cambiar esta opción se conserva el cursor de eventos.

Para obtener el archivo en n8n, conecta **Loomly → Attachment → Download Post Images** después del disparador o de **Loomly Webhook**. Usa `data.calendar_id` y `data.post_id` del evento, y elige **Custom Channel (Effective)** o **General**. Puedes elegir un `attachment_id` concreto o dejarlo vacío para devolver un elemento por foto, en `binary.data` por defecto. El nodo consulta el post actual, busca las imágenes de ese origen y descarga una URL recién obtenida. Acepta JPEG, PNG, GIF y WebP de hasta 20 MiB por foto. El nodo prioriza el original si está disponible y prueba las variantes de Loomly si falla la lectura. [Datos binarios en n8n](https://docs.n8n.io/build/work-with-data/handle-special-data-types/work-with-files-and-images.md)

El [workflow de descarga de imágenes](examples/loomly-download-images.json) recibe el evento y descarga las dos colecciones en ramas separadas. Al usarlo, selecciona **Loomly Webhook Secret** en el receptor y **Loomly Web Session** en las acciones de descarga. El archivo queda vinculado al evento original en n8n. Para usar su texto con la imagen, puedes referenciar `{{ $('Loomly Webhook').item.json.data.copy }}` desde el nodo posterior.

## Acciones

| Recurso | Operaciones |
| --- | --- |
| Calendar | Listar calendarios visibles para la sesión. |
| Label | Listar las etiquetas de un calendario. |
| Post | Listar posts, consultar el detalle, crear un borrador, preparar su edición, editarlo o pasar un borrador a aprobación pendiente o a programación nativa. |
| Comment | Listar, añadir y responder comentarios internos del post. La respuesta se añade al hilo cronológico y toma la visibilidad de origen por defecto. |
| History | Leer el historial por post y filtrar por la acción que registra Loomly. |
| Attachment | Descargar las fotos efectivas de un Custom Channel o las generales del post, y descargar un PDF adjunto a un comentario visible. |
| Event | Entregar un evento del disparador a un destino webhook HTTPS. |

**Post → List** devuelve un objeto con `posts` y `coverage`. Activa **Read All Pages** con mes y año explícitos para recorrer esa vista hasta encontrar una página vacía. Consulta `pagination_complete` y `max_pages_reached` en el resultado.

**Create Draft** requiere al menos una red disponible. Puedes aportar asunto, texto, fecha y campos adicionales como `{"label_ids":[123],"channels":{"linkedin":{"copy":"Texto para LinkedIn"}}}`. El borrador conserva su estado aunque tenga fecha planificada.

**Update** admite `subject`, `copy`, `date`, `services`, `label_ids`, `labels_mode`, `custom_channel_name` y texto por red en `channels`. Si omites `labels_mode`, se añaden las etiquetas. Usa `replace` para sustituirlas. Puedes usar `{"channels":{"linkedin":{"copy":{"mode":"set","value":"Texto propio"}}}}` o `{"channels":{"linkedin":{"copy":{"mode":"inherit"}}}}`. El nodo preserva las relaciones de medios existentes. Las operaciones de carga de medios, publicación inmediata y borrado quedan fuera del contrato de esta versión.

La edición comprueba los permisos sobre el borrador y permite pasar la revisión de **Prepare Update** para detectar cambios entre la preparación y la escritura. La programación nativa exige permisos de Loomly y fechas futuras efectivas para los canales seleccionados. Si una escritura queda en estado incierto, consulta primero el calendario o el post identificado en el error. Deja **Retry On Fail** desactivado para las escrituras. La verificación posterior confirma el estado observado, y Loomly no ofrece aquí una clave de idempotencia ni una edición atómica por revisión.

## Investigación y pruebas

El [informe de investigación](docs/RESEARCH.md) recoge las fuentes de n8n, los contratos de la web de Loomly y los límites de la cobertura. Cada acción que depende de la web puede requerir ajustes si Loomly cambia su HTML o sus rutas internas.

```bash
npm ci
npm test
npm pack
```

Las pruebas usan respuestas sintéticas del HTML y el historial de Loomly. Cubren la autenticación, las transiciones y la privacidad, la paginación, los cursores del disparador y la entrega del webhook. El smoke de n8n usa OpenSSL, una instancia aislada y un tarball local. Para ejecutarlo, indica el binario de n8n 2.49.9 y el paquete.

```bash
node test/smoke-n8n.mjs /ruta/al/binario/n8n ./n8n-nodes-loomly-0.3.1.tgz
```
