---
status: accepted
---

# Eventos de leads al bus compartido `demos-leads`

Decisión del dueño del 2026-12-06, común a las siete demos (especificación "Leads de las demos en HubSpot"): toda persona registrada en una demo y no bloqueada es un lead en HubSpot, y se la saca si después se la bloquea. Lo hace un circuito compartido del proyecto `craftech/demos` (repo `labs`): un bus de EventBridge con nombre fijo `demos-leads`, un solo consumidor que habla con HubSpot y una conciliación horaria contra Cognito. Cuadrilla no llama a HubSpot: publica eventos. Complementa ADR-0026 (leads), ADR-0029 (celular y bloqueo) y ADR-0030 (registros).

## La decisión

### 1. Qué publica y dónde

| Evento | Momento | Dónde |
|---|---|---|
| `lead.registrado` | el correo se confirmó (el lead pasa a `CONFIRMED` en el post confirmation) | `LeadStream`, en el `MODIFY` a `CONFIRMED` (`leads/stream.ts` `onConfirmed`) |
| `lead.verificado` | la cuenta verificó el celular (enrolamiento, no cada ingreso) | `LeadStream`, junto con el aviso de lead, solo cuando el aviso sale (`SENT`): una vez por lead |
| `cuenta.bloqueada` / `cuenta.desbloqueada` | el operador bloquea o desbloquea | `npm run console:block` (`scripts/console/block.ts`), después del bloqueo |

- `Source` `craftech.demos`, `EventBusName` `demos-leads`, `Detail` versión 1 del contrato (`leads/events.ts` `LeadEventDetail`, zod estricto): `demo` `cuadrilla`, `cuentaId` (el `sub` de Cognito), `email` en minúsculas, y en `lead.registrado` `nombre`, `empresa`, `cargo`, `idioma`, `consentimientoContacto`, `consentimientoVersion`, `utmSource`, `utmCampaign`; en `lead.verificado`, `telefono`; `ocurrioEn` en todos.
- Los dos eventos del lead salen de `LeadStream` y no del disparador de Cognito: ya recibe la confirmación del lead (es el punto donde se procesa ese registro) y el aviso del celular, tiene el lead completo y no suma tiempo a los 5 s que Cognito le da al disparador. Un solo rol publica.

### 2. Quién queda afuera

No se publica nada (`leads/events.ts` `leadEventExclusion`) para: personal e invitados entregados (`guest-NN`; no tienen lead), cuentas de automatización (`phoneCheck AUTOMATION`), direcciones `@craftech.io` (y sus subdominios), el simulador de SES (`@simulator.amazonses.com`, origen `QA`) y leads sin el consentimiento de contacto. El bloqueo lee la fila del registro (origen `SIGNUP`, automatización) y el lead (consentimiento, origen) antes de publicar.

### 3. En el mejor esfuerzo

- Puerto `LeadEventPublisher` con el cliente de EventBridge (`PutEvents`, 2 s, un solo intento: `CLIENT_TIMEOUTS.leadEvents`) y un doble en memoria para las pruebas. Una entrada rechazada por el bus cuenta como falla.
- Una falla deja una línea `lead.event.not_published` con `metric LeadEventNotPublished`, el tipo y el `cuentaId`; el alta, el aviso y el bloqueo siguen igual. La conciliación horaria del circuito la recupera. Nunca el correo ni el teléfono en un registro.

### 4. Permisos

- `LeadStream`: `events:PutEvents` solo sobre `arn:aws:events:us-east-1:776805327629:event-bus/demos-leads` (`infra/leads-spec.ts` `LEAD_EVENTS_BUS_ARN`).
- Techo de permisos (`infra/bootstrap/ci-role.yaml`, `DeployBoundary`): la sentencia `InvokeAccountDeletionByName` pasa a `NamedTargets` y suma `events:PutEvents` y el ARN del bus; `WebAclReadsOfThisApp` deja la ACL global (desde ADR-0030 el borde es compartido). Así el techo queda en 6.137 de 6.144 caracteres por la cuenta del repo (5.472 en el JSON real). Se aplica a mano antes de fusionar. El rol de despliegue no cambia.
- `console:block` publica con el profile del operador.

## Alternativas descartadas

- **Publicar `lead.registrado` desde el disparador de post confirmation.** Suma hasta 2 s a una espera de Cognito y un segundo rol con permiso sobre el bus.
- **Llamar a HubSpot desde la demo.** Lo descarta la decisión del dueño: un solo consumidor con reintentos y registro propio.

## Consecuencias

- Antes de desplegar: el bus `demos-leads` tiene que existir (lo crea `craftech/demos`); sin él, las publicaciones fallan y quedan como líneas `LeadEventNotPublished` (el alta sigue).
- (Resuelto el 2026-12-06: el aviso versión `2026-12-06` nombra a HubSpot.) El aviso de privacidad (versión `2026-11-27`) no nombraba a HubSpot entre los encargados: los datos de contacto de los leads con consentimiento van a HubSpot. Hace falta una versión nueva del aviso con la validación legal de P-06 (`docs/pending.md` P-11).
