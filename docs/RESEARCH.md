# Investigación de n8n y Loomly

Revisión del 30 de noviembre de 2026. Para instalar el paquete y configurar los nodos, consulta el [README](../README.md).

## Cómo descubre y ejecuta n8n un nodo

Un paquete comunitario contiene uno o varios nodos y sus credenciales. El nombre npm sigue el patrón `n8n-nodes-<servicio>`, o `@<organización>/n8n-nodes-<servicio>` con ámbito. El manifiesto declara la palabra clave `n8n-community-node-package` y registra los archivos compilados de nodos y credenciales en las listas `n8n.nodes` y `n8n.credentials`. El starter usa `n8nNodesApiVersion: 1`, distribuye `dist` y declara `n8n-workflow` como dependencia par. El archivo opcional `.node.json` aporta metadatos de búsqueda y documentación. Cada clase exportada tiene un identificador estable en `description.name`; el cargador antepone el nombre del paquete al tipo guardado en un workflow. [CLI oficial](https://docs.n8n.io/connect/create-nodes/build-your-node/using-the-n8n-node-tool) · [Manifiesto del starter](https://github.com/n8n-io/n8n-nodes-starter/blob/master/package.json) · [Metadatos](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/codex-files) · [Cargador de nodos](https://github.com/n8n-io/n8n/blob/master/packages/cli/src/load-nodes-and-credentials.ts)

n8n aconseja el estilo declarativo para una API REST estable. El programático permite componer varias peticiones, validar respuestas HTML y JSON, transformar resultados y conservar la relación entre los elementos de entrada y salida. Los disparadores requieren estilo programático. Un mismo paquete puede contener las tres clases, con una credencial distinta para las solicitudes entrantes al webhook. [Estilos de nodo](https://docs.n8n.io/connect/create-nodes/plan-your-node/choose-a-node-building-style) · [Tipos de nodo](https://docs.n8n.io/connect/create-nodes/plan-your-node/choose-a-node-type)

| Componente | Contrato de n8n | Aplicación |
| --- | --- | --- |
| Acción | `execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]>` | Leer parámetros para cada entrada por índice, propagar `pairedItem` y respetar la política de errores del workflow. |
| Sondeo | `poll(this: IPollFunctions): Promise<INodeExecutionData[][] \| null>`, descriptor con `polling: true`, entrada vacía y salida principal | n8n programa consultas periódicas. Devolver `null` cuando no hay cambios y guardar el estado del nodo para comparar lecturas. |
| Webhook | `webhook(this: IWebhookFunctions): Promise<IWebhookResponseData>`, descriptor `webhooks` con método, modo de respuesta y ruta | n8n recibe el POST y ejecuta el workflow si el evento cumple los filtros. Los métodos opcionales `checkExists`, `create` y `delete` sirven para gestionar suscripciones cuando el proveedor publica un contrato de alta y baja. |
| Credencial | Clase `ICredentialType`, campos de tipo contraseña y prueba de conectividad | n8n cifra los datos del formulario. La prueba de sesión consulta un recurso de lectura, y el secreto de entrada del webhook tiene su propia credencial. |

[Interfaces TypeScript](https://github.com/n8n-io/n8n/blob/master/packages/workflow/src/interfaces.ts) · [Tutorial programático](https://docs.n8n.io/connect/create-nodes/build-your-node/tutorial-build-a-programmatic-style-node) · [Vinculación de elementos](https://docs.n8n.io/data/data-mapping/data-item-linking/item-linking-node-building/) · [Credenciales](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/credentials-files) · [Ayudantes HTTP](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/http-request-helpers) · [Sondeo de Gmail](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Google/Gmail/GmailTrigger.node.ts) · [Webhook de GitHub](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Github/GithubTrigger.node.ts)

El descriptor de un nodo define el nombre interno, la versión, las entradas y salidas, el icono, las credenciales y los campos del formulario. El nodo de acciones usa `resource` y `operation` como selectores y `displayOptions` para mostrar solo los campos y las credenciales de la operación seleccionada. Los workflows guardan `type` y `typeVersion`. Conviene conservar ambas referencias al ampliar una versión instalada. [Parámetros del descriptor](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/base-files/standard-parameters) · [Interfaces TypeScript](https://github.com/n8n-io/n8n/blob/master/packages/workflow/src/interfaces.ts)

El selector de calendarios del trigger usa un `multiOptions` con `loadOptionsMethod`. El editor lo carga con la credencial elegida y muestra nombre e ID, mientras el workflow guarda los IDs. El descriptor usa las versiones 1 y 2 para conservar los workflows existentes y añadir el selector a los nuevos. [Versionado de nodos](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/versioning)

### Empaquetado, pruebas y despliegue

- El CLI oficial sigue el flujo `npm create @n8n/node`, `n8n-node build`, `n8n-node lint` y `n8n-node dev`. Este último enlaza los archivos compilados y abre una instancia local separada. La documentación de desarrollo pide Node.js 24. Al consultar npm, el canal estable devolvía n8n 2.49.9, `n8n-workflow` 2.49.7 y `@n8n/node-cli` 0.58.9. [Entorno de desarrollo](https://docs.n8n.io/connect/create-nodes/build-your-node/set-up-your-development-environment) · [Prueba local](https://docs.n8n.io/connect/create-nodes/test-your-node/run-your-node-locally) · [Registro npm de n8n](https://registry.npmjs.org/n8n/latest)
- El paquete usa `tsc` con salida CommonJS y copia el icono al directorio compilado. La prueba de instalación del CLI 0.58.9 con npm falló en el script de instalación de su plugin de ESLint, que exige pnpm. La compilación del paquete no depende de ese script.
- `npm pack --dry-run` valida qué archivos se distribuyen. Una instalación privada permite probar el tarball en n8n autohospedado. En Docker, la guía oficial también permite montar o copiar el compilado en `N8N_CUSTOM_EXTENSIONS`, con acceso al `n8n-workflow` de la imagen. Esa ruta puede asignar el prefijo `CUSTOM` a los tipos. Los workflows que empleen tipos con el prefijo de paquete deben probarse con una instalación como paquete comunitario. [Nodos privados](https://github.com/n8n-io/n8n-docs/blob/main/docs/connect/create-nodes/deploy-your-node/install-private-nodes.md) · [Cargador de directorios](https://github.com/n8n-io/n8n/blob/master/packages/cli/src/load-nodes-and-credentials.ts)
- n8n Cloud permite instalar nodos comunitarios verificados. El flujo de verificación añade requisitos de publicación, procedencia de npm, licencia MIT y reglas sobre archivos, dependencias y acceso al entorno. La exploración local y el tarball son suficientes para el uso privado en n8n autohospedado. [Ayuda para n8n Cloud](https://support.n8n.io/article/how-to-access-and-install-verified-community-nodes-in-n8n-cloud-ikdliw666osnehztowktx0hb) · [Verificación](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/verification-guidelines)
- Los webhooks tienen una URL de prueba y una URL de producción. Para un emisor externo, el proxy expone la URL de producción con HTTPS y el workflow está publicado. En n8n 2.35 y posteriores, `N8N_WEBHOOK_URL` es el nombre actual de la variable que fija la base pública, y el valor de `N8N_PROXY_HOPS` refleja la cadena de proxies. [Webhook de n8n](https://github.com/n8n-io/n8n-docs/blob/main/docs/integrations/builtin/core-nodes/n8n-nodes-base.webhook/README.md) · [Configuración del proxy](https://docs.n8n.io/hosting/configuration/configuration-examples/webhook-url/)

## Contratos de Loomly que se pudieron contrastar

El centro de ayuda de Loomly indica que no ofrece una API pública de integración directa. El repositorio local del MCP aporta evidencia sobre las rutas que usa la aplicación web, su autenticación y los avisos que se pueden derivar del historial. El paquete consulta esas rutas directamente con una sesión web autorizada. Las rutas internas están sujetas a cambios de Loomly. [Ayuda de Loomly](https://loomly.zendesk.com/hc/en-us/articles/38970621662619-How-to-Use-Zapier-to-Connect-Loomly-with-Other-Apps)

| Capacidad | Evidencia y alcance |
| --- | --- |
| Calendarios y etiquetas | El lector del MCP local extrae los calendarios visibles desde el HTML de navegación y consulta `GET /calendars/{calendar_id}/labels` para el catálogo de cada calendario. |
| Listar posts | `GET /calendars/{calendar_id}/list.json` devuelve entradas de un periodo. La ventana, las páginas consultadas y la distinción entre posts y otros elementos del calendario afectan a la cobertura. |
| Detalle de post | `GET /calendars/{calendar_id}/posts/{post_id}` trae el JSON incrustado del panel de workflow. El MCP local documenta una respuesta 406 al solicitar la variante `.json`. |
| Historial y comentarios | `GET /calendars/{calendar_id}/posts/{post_id}/events.json` devuelve los eventos visibles al usuario. Los comentarios internos se identifican con `action=comment`; una respuesta correcta sigue teniendo la cobertura del historial que Loomly haya devuelto. |
| Crear y modificar borradores | La evidencia del MCP local se basa en los formularios del editor y su opción de guardar. La creación, los cambios de contenido y los cambios de etiquetas siguen los permisos de la sesión y necesitan comprobación posterior si el resultado remoto es ambiguo. |
| Solicitar aprobación y programar | `POST /calendars/{calendar_id}/posts/{post_id}/update_state.json` usa CSRF y la transición que permite el workflow. El evento `schedule` corresponde a programación nativa. El MCP local acota sus operaciones al paso desde borrador. |
| Comentario interno | `POST /calendars/{calendar_id}/posts/{post_id}/comments.json` usa CSRF, el texto y su visibilidad. El formulario observado agrega una entrada a la conversación cronológica. |
| Webhook de destino configurable en Loomly | El MCP local recoge pruebas de transporte WebSocket interno y de push móvil. La evidencia disponible no acredita un webhook nativo registrable desde n8n ni una suscripción operativa al WebSocket. |


## Cobertura de eventos

| Evento en el paquete | Evidencia del historial web |
| --- | --- |
| `loomly.comment.created` | Creación de un comentario interno. Los comentarios privados requieren habilitación explícita y una visibilidad reconocible. |
| `loomly.post.state_changed` | Transición registrada en el historial del post. La transición global y el resultado de publicación por canal son datos distintos. |
| `loomly.post.edited` | Edición que Loomly registra en el historial. |
| `loomly.post.assignment_changed` | Cambio de asignación registrado en el historial. |

La tabla recoge las formas observadas al consultar el historial de la aplicación web.

La integración de Zapier documentada por Loomly muestra doce avisos, incluidos creación de ideas e invitaciones y resultados de publicación por canal. Ese catálogo ayuda a identificar qué capacidades existen en el producto. Su cobertura no se puede atribuir a las rutas de historial web. [Catálogo de Loomly](https://www.loomly.com/blog/zapier-integration)

El workflow de entrega usa **Loomly Trigger → Loomly → Event → Send Webhook**. El primer nodo consulta Loomly y emite una entrada por cambio; la acción reenvía esa entrada a un destino HTTPS elegido, que también puede ser **Loomly Webhook** en otro workflow. El receptor valida el secreto de entrega y filtra los tipos conocidos. La lectura inicial fija la referencia del sondeo. Un error de sesión, esquema o paginación se distingue de un periodo sin resultados. La identidad del evento, el post y el calendario permite reconocer duplicados y mantener separados los cambios de distintos posts. La latencia depende del intervalo y la cobertura, de la ventana efectivamente consultada.

## Publicación de Custom Channel

Loomly documenta que el nombre se define por post. Un Custom Channel usa publicación manual a la hora seleccionada. El Post Builder permite personalizar hora, texto y medios por canal. En dos posts programados consultados por GET se verificaron el nombre, las variantes de texto, las asociaciones de medios personalizadas y la distinción de programación del estado del workflow. [Custom Channel en Loomly](https://loomly.zendesk.com/hc/en-us/articles/38970534476827-How-to-Set-Up-Custom-Channels-in-Loomly) · [Post Builder](https://loomly.zendesk.com/hc/en-us/articles/39256457269531-3-Post-Builder)

El disparador deriva `loomly.custom_channel.publish_required` de la fecha efectiva que devuelve la web, el estado del post y el historial por canal. El cliente web representa un resultado publicado mediante una entrada `publish` con proveedor y un indicador de éxito. El nodo consulta el detalle y el historial antes de emitir. El ID del evento incluye calendario, post, canal y hora programada. El workflow enruta el texto a Telegram o X por el nombre normalizado del canal. [Código servido por la aplicación web](https://app.loomly.com/packs/js/7116-ad73c7316d4f27e5348a.js.map) · [Nodo Telegram de n8n](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.telegram/) · [Nodo X de n8n](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.twitter/)

### Imágenes generales y de Custom Channel

El detalle web incluye las asociaciones de las imágenes generales en `post.attachments`. Si `post.media_overrides.custom_channel` indica personalización, las imágenes efectivas salen de `post.overrides.custom_channel.attachments`. Cada asociación `Photo` trae su propio ID y su objeto `attachable`. En una lectura real de los originales y variantes se confirmaron dos rutas de almacenamiento. Amazon S3 sirve los originales en el bucket `calendy`, con el prefijo `/calendy/photos/photos/`. El CDN de Loomly sirve variantes en `imagecdn.loomly.com` bajo `/photos/photos/`. Se verificaron respuestas JPEG y PNG sin enviar la sesión al almacenamiento. [Post Builder](https://loomly.zendesk.com/hc/en-us/articles/39256457269531-3-Post-Builder)

La prueba de integración con n8n 2.49.9 ejecutó un evento real del scheduler sobre un servidor TLS de prueba, entregó ambas colecciones al webhook y comprobó los binarios, los nombres y los MIME en ambas ramas. La prueba de lectura contra Loomly descargó una foto del canal y una general con el cliente del paquete, en JPEG y PNG respectivamente.

El webhook porta las referencias por separado y puede incluir enlaces temporales mediante una opción del disparador. La acción de descarga vuelve a leer el post con la sesión, resuelve el ID de la asociación en el origen elegido y solicita el archivo al host de almacenamiento. Verifica el tipo de archivo y entrega la foto en el campo binario de n8n. [Datos binarios en n8n](https://docs.n8n.io/build/work-with-data/handle-special-data-types/work-with-files-and-images.md)

## Criterios de validación

La comprobación offline cubre los contratos HTTP observados con datos sintéticos, la autenticación y el filtrado del webhook, el checkpoint del sondeo y el contenido del tarball. Una prueba end-to-end con una cuenta de Loomly aporta evidencia adicional sobre el calendario, los permisos y las operaciones que se hayan ejercitado.

La prueba de integración pasó con n8n 2.49.9 y Node.js 24.22.3. El [smoke de n8n](../test/smoke-n8n.mjs) instala el tarball en un directorio temporal y verifica el catálogo de nodos y credenciales. Publica un workflow de prueba, comprueba el rechazo de un POST sin secreto y acepta un evento sintético autenticado con HTTP 202. La ejecución reenvía ese evento a un servidor HTTPS local con el secreto de destino y `Idempotency-Key`. La prueba usa OpenSSL para generar el certificado temporal y mantiene todo el tráfico de ejecución en el equipo.

```bash
npm pack
node test/smoke-n8n.mjs /ruta/a/node_modules/.bin/n8n ./n8n-nodes-loomly-0.3.0.tgz
```

En una comprobación adicional con ese mismo n8n, la acción **Calendar → List** hizo un GET autenticado contra una respuesta HTML sintética servida en el equipo. La ejecución registró el calendario esperado a partir del HTML y el servidor de prueba recibió la cookie de sesión sintética.

La prueba de sondeo aislada confirmó que n8n emite el aviso de Custom Channel a su hora específica, con el nombre original, el texto personalizado y los medios efectivos. Un éxito previo del mismo canal suprimió el aviso. Una publicación exitosa de otro canal no lo suprimió. El siguiente sondeo no repitió el aviso.

El workflow de publicación se importó en n8n 2.49.9 y se ejecutó con destinos de prueba en lugar de cuentas de Telegram y X. Se comprobó el enrutamiento de ambos nombres, la deduplicación y la revisión de contenido vacío, medios presentes o desconocidos y nombres sin ruta. Las verificaciones con una sesión real de Loomly se limitaron a calendarios, posts, detalles, historial y descargas de imágenes mediante GET. Las escrituras se probaron con datos sintéticos.
