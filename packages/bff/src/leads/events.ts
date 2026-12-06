// The lead events of the account's shared circuit (ADR-0031, the "Leads de las demos en HubSpot" spec): the
// demo never calls HubSpot; it puts one event on the shared EventBridge bus `demos-leads` (created and read by
// craftech/demos in the labs repository) at three moments, and a single consumer there keeps HubSpot in step.
//
//   lead.registrado      the email of an own sign-up was confirmed           LeadStream, pending → CONFIRMED
//   lead.verificado      its account verified a phone (enrolment only)        LeadStream, with the notice
//   cuenta.bloqueada     the operator blocked the account                      console:block --block
//   cuenta.desbloqueada  the operator unblocked it                             console:block --unblock
//
// Never published for an excluded account: an `@craftech.io` address, the SES mailbox simulator (the QA
// seam's addresses, origin QA), an automation account, a lead without the contact consent, and anything that
// is not a guest of the own sign-up (`guest-NN`, staff: they have no lead). Best effort: one `PutEvents` with
// a 2 s deadline and no retry (a retry could duplicate the event); a failure leaves one operation line
// (`LeadEventNotPublished`) and the user's flow goes on. The circuit's hourly reconciliation recovers it.
// No log line carries the email or the phone: the type, the `cuentaId` and the outcome only.
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { z } from "zod";
import { CLIENT_TIMEOUTS, awsClientConfig } from "../lib/clients";
import type { Logger } from "../lib/log";
import { LEAD_SUB_PREFIX, type Lead } from "./model";

export const LEAD_EVENTS_BUS = "demos-leads";
export const LEAD_EVENTS_BUS_ARN = "arn:aws:events:us-east-1:776805327629:event-bus/demos-leads";
export const LEAD_EVENTS_SOURCE = "craftech.demos";
export const LEAD_EVENTS_DEMO = "cuadrilla";
export const LEAD_EVENTS_VERSION = 1;

export const LeadEventType = z.enum(["lead.registrado", "lead.verificado", "cuenta.bloqueada", "cuenta.desbloqueada"]);
export type LeadEventType = z.infer<typeof LeadEventType>;

const Text = z.string().trim().min(1).max(200);

/** `Detail` of every event (version 1 of the contract); the fields of one event only where it carries them. */
export const LeadEventDetail = z
  .object({
    version: z.literal(LEAD_EVENTS_VERSION),
    demo: z.literal(LEAD_EVENTS_DEMO),
    cuentaId: z.string().min(1).max(128),
    email: z.string().min(3).max(320).regex(/^[^\sA-Z@]+@[^\sA-Z@]+$/, "lower-case address"),
    nombre: Text.optional(),
    empresa: Text.optional(),
    cargo: Text.optional(),
    telefono: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(),
    idioma: z.enum(["es", "en"]).optional(),
    consentimientoContacto: z.boolean().optional(),
    consentimientoVersion: z.string().min(1).max(32).optional(),
    utmSource: Text.optional(),
    utmCampaign: Text.optional(),
    ocurrioEn: z.iso.datetime({ offset: true }),
  })
  .strict();
export type LeadEventDetail = z.infer<typeof LeadEventDetail>;

export interface LeadEventEntry {
  readonly type: LeadEventType;
  readonly detail: LeadEventDetail;
}

/** The port: puts one event on the bus, or throws. */
export interface LeadEventPublisher {
  publish(entry: LeadEventEntry): Promise<void>;
}

/** EventBridge `PutEvents` to `demos-leads`: 2 s and one attempt (lib/clients.ts `leadEvents`). */
export function eventBridgeLeadPublisher(client?: Pick<EventBridgeClient, "send">): LeadEventPublisher {
  let events = client;
  return {
    async publish(entry) {
      events ??= new EventBridgeClient(awsClientConfig(CLIENT_TIMEOUTS.leadEvents));
      const output = await events.send(
        new PutEventsCommand({ Entries: [{ EventBusName: LEAD_EVENTS_BUS, Source: LEAD_EVENTS_SOURCE, DetailType: entry.type, Detail: JSON.stringify(LeadEventDetail.parse(entry.detail)) }] }),
      );
      if ((output.FailedEntryCount ?? 0) > 0) throw Object.assign(new Error("the event bus refused the entry"), { name: output.Entries?.[0]?.ErrorCode ?? "PutEventsFailedEntry" });
    },
  };
}

export interface MemoryLeadEventPublisher extends LeadEventPublisher {
  readonly published: LeadEventEntry[];
  /** The next publications fail with an error of this name. */
  failWith: string | undefined;
}

/** The double of the tests and the local servers: keeps every entry, sends nothing. */
export function memoryLeadEventPublisher(): MemoryLeadEventPublisher {
  const publisher: MemoryLeadEventPublisher = {
    published: [],
    failWith: undefined,
    async publish(entry) {
      if (publisher.failWith !== undefined) throw Object.assign(new Error("publication failed"), { name: publisher.failWith });
      publisher.published.push({ type: entry.type, detail: LeadEventDetail.parse(entry.detail) });
    },
  };
  return publisher;
}

export type LeadEventExclusion = "INTERNAL_DOMAIN" | "SES_SIMULATOR" | "QA_ORIGIN" | "AUTOMATION" | "NO_CONTACT_CONSENT" | "NOT_SIGNUP_GUEST";

export interface ExclusionInput {
  readonly email: string;
  readonly origin?: Lead["origin"];
  readonly contactAccepted?: boolean;
  readonly automation?: boolean;
  /** False for staff and invited guests (`guest-NN`): they have no lead. */
  readonly signupGuest: boolean;
}

/** Why an account never reaches the circuit; `undefined` when it does. */
export function leadEventExclusion(input: ExclusionInput): LeadEventExclusion | undefined {
  const domain = input.email.slice(input.email.lastIndexOf("@") + 1).toLowerCase();
  if (!input.signupGuest) return "NOT_SIGNUP_GUEST";
  if (domain === "craftech.io" || domain.endsWith(".craftech.io")) return "INTERNAL_DOMAIN";
  if (domain === "simulator.amazonses.com") return "SES_SIMULATOR";
  if (input.origin === "QA") return "QA_ORIGIN";
  if (input.automation === true) return "AUTOMATION";
  if (input.contactAccepted !== true) return "NO_CONTACT_CONSENT";
  return undefined;
}

/** The Cognito `sub` of a confirmed lead (`SUB#<sub>`, or the stored one). */
export function cuentaIdOf(lead: Pick<Lead, "subKey" | "cognitoSub">): string | undefined {
  if (lead.cognitoSub !== undefined) return lead.cognitoSub;
  return lead.subKey?.startsWith(LEAD_SUB_PREFIX) === true ? lead.subKey.slice(LEAD_SUB_PREFIX.length) : undefined;
}

const leadExclusion = (lead: Lead): LeadEventExclusion | undefined =>
  leadEventExclusion({ email: lead.email, origin: lead.origin, contactAccepted: lead.consents.CONTACT.accepted, signupGuest: true });

/** `lead.registrado` of a confirmed lead, or why there is none. */
export function registeredEvent(lead: Lead, at: Date): LeadEventEntry | LeadEventExclusion {
  const excluded = leadExclusion(lead);
  const cuentaId = cuentaIdOf(lead);
  if (excluded !== undefined) return excluded;
  if (cuentaId === undefined) return "NOT_SIGNUP_GUEST";
  return {
    type: "lead.registrado",
    detail: {
      version: LEAD_EVENTS_VERSION,
      demo: LEAD_EVENTS_DEMO,
      cuentaId,
      email: lead.email.toLowerCase(),
      ...(lead.name === undefined ? {} : { nombre: lead.name }),
      ...(lead.company === undefined ? {} : { empresa: lead.company }),
      ...(lead.jobTitle === undefined ? {} : { cargo: lead.jobTitle }),
      idioma: lead.locale === "en" ? "en" : "es",
      consentimientoContacto: lead.consents.CONTACT.accepted,
      consentimientoVersion: lead.consents.CONTACT.textVersion,
      ...(lead.utm?.source === undefined ? {} : { utmSource: lead.utm.source }),
      ...(lead.utm?.campaign === undefined ? {} : { utmCampaign: lead.utm.campaign }),
      ocurrioEn: (lead.confirmedAt === undefined ? at : new Date(lead.confirmedAt)).toISOString(),
    },
  };
}

/** `lead.verificado` of a lead whose account verified its phone, or why there is none. */
export function verifiedEvent(lead: Lead, at: Date): LeadEventEntry | LeadEventExclusion {
  const excluded = leadExclusion(lead);
  const cuentaId = cuentaIdOf(lead);
  if (excluded !== undefined) return excluded;
  if (cuentaId === undefined || lead.phone === undefined || lead.phoneVerifiedAt === undefined) return "NOT_SIGNUP_GUEST";
  return {
    type: "lead.verificado",
    detail: { version: LEAD_EVENTS_VERSION, demo: LEAD_EVENTS_DEMO, cuentaId, email: lead.email.toLowerCase(), telefono: lead.phone, ocurrioEn: new Date(lead.phoneVerifiedAt ?? at.toISOString()).toISOString() },
  };
}

/** `cuenta.bloqueada` / `cuenta.desbloqueada` of the operator's block. */
export function accountEvent(type: "cuenta.bloqueada" | "cuenta.desbloqueada", account: { readonly cuentaId: string; readonly email: string }, at: Date): LeadEventEntry {
  return { type, detail: { version: LEAD_EVENTS_VERSION, demo: LEAD_EVENTS_DEMO, cuentaId: account.cuentaId, email: account.email.toLowerCase(), ocurrioEn: at.toISOString() } };
}

export type PublishOutcome = "PUBLISHED" | "FAILED" | LeadEventExclusion;

/** Best effort: publishes, or logs why not; never throws. */
export async function publishLeadEvent(publisher: LeadEventPublisher, log: Logger, event: LeadEventEntry | LeadEventExclusion, type: LeadEventType): Promise<PublishOutcome> {
  if (typeof event === "string") {
    log.info("lead.event.excluded", { type, reason: event });
    return event;
  }
  try {
    await publisher.publish(event);
  } catch (error) {
    log.warn("lead.event.not_published", { type, cuentaId: event.detail.cuentaId, metric: "LeadEventNotPublished", value: 1, errorName: error instanceof Error ? error.name : "Unknown" });
    return "FAILED";
  }
  log.info("lead.event.published", { type, cuentaId: event.detail.cuentaId, metric: "LeadEventPublished", value: 1 });
  return "PUBLISHED";
}
