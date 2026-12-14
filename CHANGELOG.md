# Changelog

## [Unreleased]

### Added

- El checkout consulta ahora un endpoint privado y sin caché del CMS, autenticado con el secreto de sincronización, para validar siempre el stock y los precios actuales sin consumir las instantáneas públicas.

- El checkout valida los códigos secretos contra el CMS y aplica su porcentaje después del descuento global, exclusivamente a Plantas carnívoras y Otras plantas. Mercado Pago recibe únicamente los precios recalculados por el servidor.

- El checkout reconstruye precios, disponibilidad y descuento global desde el catálogo público del CMS antes de crear la preferencia de Mercado Pago. El importe ya no depende de precios guardados en el navegador.
- El backend conserva el email opcional enviado desde el checkout en los pedidos pendientes y aprobados, aun cuando Mercado Pago no devuelva el email del pagador.

### Security

- Cada checkout conserva en Mercado Pago sólo los IDs de variantes y cantidades necesarios para que el CMS valide y descuente inventario una vez que el pago se aprueba. No se agregan datos personales ni secretos.
- El backend migra del SDK legado de Mercado Pago 1.x al SDK oficial 3.4.0. Se eliminan las dependencias transitivas vulnerables del cliente anterior y las preferencias y consultas de pago usan `MercadoPagoConfig`, `Preference` y `Payment`.
- Se incorpora `package-lock.json` para que Render instale exactamente las versiones auditadas en lugar de resolver versiones distintas en cada despliegue.

- El backend restringe CORS a los orígenes publicados, la vista previa del CMS y entornos locales/LAN; se pueden agregar dominios futuros mediante `ALLOWED_ORIGINS` sin incluir secretos.
- Las solicitudes JSON se limitan a 100 KB y los errores de origen, tamaño o formato se responden de forma controlada.
- Se documentó como requisito antes de producción que los precios y el stock deben validarse contra el CMS al integrar la web pública definitiva; el carrito histórico aún los envía desde el navegador.

### Fixed

- En modo de prueba, los retornos de Checkout Pro pasan primero por el backend antes de mostrar la página pública de resultado. Así un pago aprobado sincroniza el pedido pendiente en el CMS y puede descontar stock incluso si el Webhook de prueba no confirma el evento.
- El checkout de prueba autoriza explícitamente el origen de la vista previa pública de Cloudflare; así puede crear una preferencia de Mercado Pago sin ampliar CORS a dominios desconocidos.
- La validación manual de Webhooks acepta `ts` y `v1` en cualquier orden, obtiene el ID desde query o body, exige el manifiesto completo `id;request-id;ts` y valida el HMAC hexadecimal con comparación de tiempo constante; la sincronización de respaldo por retorno permanece intacta.
- Las preferencias de prueba ya no fuerzan una `notification_url` propia: usan el Webhook global firmado de la aplicación aislada `Junky Moldy Pruebas`, cuya simulación oficial validó con `200`. Producción no cambia.
- El diagnóstico temporal de Webhooks de prueba ahora registra el manifiesto HMAC exacto y el indicador `live_mode` recibido, sin mostrar secretos ni el cuerpo completo; permite comparar un único evento rechazado con el soporte oficial de Mercado Pago.
- El diagnóstico temporal incluye una huella SHA-256 truncada de la clave que Render cargó, para comprobar de forma segura que coincide con la clave configurada en Mercado Pago sin mostrarla ni transmitirla.
- Se agregó diagnóstico temporal de firmas inválidas, habilitado únicamente con `PAYMENT_MODE=test` y `WEBHOOK_DIAGNOSTICS=true`, que registra encabezados y URL técnicos recibidos sin exponer secretos, credenciales, cuerpo del pedido ni datos personales; producción no cambia.
- Las preferencias de prueba agregan `source_news=webhooks` a `notification_url` para que Mercado Pago envíe Webhooks firmados en lugar de notificaciones IPN; producción no cambia.
- En `PAYMENT_MODE=test`, la validación manual de Webhooks replica el validador oficial actual de Node: conserva exactamente `data.id`, normaliza las claves de `x-signature`, omite campos ausentes del manifiesto y mantiene la comparación HMAC-SHA256 en tiempo constante. Producción conserva su comportamiento anterior.
- Las preferencias creadas con `PAYMENT_MODE=test` requieren `PUBLIC_BASE_URL` e incluyen `notification_url` apuntando a `${PUBLIC_BASE_URL}/webhook?source_news=webhooks`; las preferencias de producción continúan usando exclusivamente la URL configurada en Mercado Pago.
- La validación de firmas de Webhooks ahora omite `request-id` del manifiesto HMAC cuando Mercado Pago no envía ese encabezado, según el comportamiento del SDK oficial. Esto evita rechazar con 401 pagos legítimos de Checkout Pro en modo prueba, sin aceptar firmas inválidas.
- Cuando se elige retiro en persona, el servidor descarta dirección, ciudad y notas para que datos de un envío anterior nunca se asocien al nuevo pedido.
- La simulación oficial de Webhooks de Mercado Pago responde exitosamente sin intentar consultar su identificador ficticio `123456` como si fuera un pago real.
- El webhook de Mercado Pago ahora valida exclusivamente el `data.id` firmado en la URL y responde correctamente a comprobaciones incompletas, sin generar reintentos innecesarios.
- Se eliminan espacios accidentales al leer la firma secreta de Render y se registran únicamente indicadores técnicos seguros cuando una firma es rechazada.
- Las preferencias de producción no reemplazan la URL de Webhooks configurada en Mercado Pago; el modo de prueba define su URL por preferencia para asegurar que las notificaciones lleguen al servicio de pruebas.
- Se agregó diagnóstico seguro para confirmar si dirección y ciudad llegan desde el checkout de prueba, sin escribir datos personales en los logs.

### Changed

- La comprobación oficial de Webhooks de Mercado Pago con el identificador ficticio `123456` responde `200` aun cuando el simulador no incluya firma. No crea pedidos, no consulta pagos ni modifica stock; los pagos reales conservan validación HMAC obligatoria.
- Las URL de retorno de Mercado Pago pueden usar `STOREFRONT_BASE_URL`, separada de la URL técnica de Render. Así el comprador vuelve a una pantalla pública de Junky Moldy luego de pagar, mientras el servidor continúa recibiendo Webhooks en su propia URL.
- Las alertas de Telegram y email incluyen teléfono y correo del comprador cuando el checkout los recibió.
- Las alertas y la sincronización de pedidos conservan la dirección indicada y las notas adicionales del checkout.
- En pruebas, el pedido se guarda como pendiente antes de abrir Mercado Pago; así dirección y ciudad no dependen de la memoria temporal de Render ni del contenido parcial del webhook.

### Added

- Avisos opcionales de pagos aprobados por Telegram y correo, configurados exclusivamente mediante secretos de Render.
- Diagnosticos seguros de webhook y sincronizacion de respaldo al volver desde un pago de prueba aprobado.
- En pruebas, se conserva el pedido temporalmente durante el checkout para sincronizar el retorno aprobado sin depender de una consulta a Mercado Pago.
- Modo aislado de pruebas de Mercado Pago mediante `PAYMENT_MODE=test`.
- Página de resultado de prueba y URL de notificación configurable para validar webhooks.

### Changed

- Los pagos de prueba no se envían a la planilla de pedidos de producción y se identifican con el prefijo `TEST-`.
