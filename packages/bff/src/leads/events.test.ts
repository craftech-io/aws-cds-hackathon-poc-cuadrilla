// The lead events of the shared circuit (ADR-0031, FL-128): the contract of `Detail`, the exclusions, the
// `PutEvents` of the publisher (2 s, one attempt, a refused entry is a failure) and the best effort that
// never throws. The EventBridge client is a double: nothing reaches AWS.
import type { PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { describe, expect, it } from "vitest";
import { LEAD_EVENTS_BUS_ARN as GRANTED_BUS_ARN, SIGNUP_ROLES } from "../../../../infra/leads-spec";
import { CLIENT_TIMEOUTS } from "../lib/clients";
import { createLogger } from "../lib/log";
import { LEAD_EVENTS_BUS, LEAD_EVENTS_BUS_ARN, LeadEventDetail, accountEvent, eventBridgeLeadPublisher, leadEventExclusion, memoryLeadEventPublisher, publishLeadEvent } from "./events";

const AT = new Date("2026-12-06T15:00:00.000Z");
const blocked = accountEvent("cuenta.bloqueada", { cuentaId: "sub-7", email: "Ana@Correo-Ficticio.MX" }, AT);

describe("the lead events [FL-128]", () => {
  it("[FL-128] go to the fixed bus demos-leads of the account, with a 2 s deadline and a single attempt", () => {
    expect(LEAD_EVENTS_BUS).toBe("demos-leads");
    expect(LEAD_EVENTS_BUS_ARN).toBe("arn:aws:events:us-east-1:776805327629:event-bus/demos-leads");
    expect(CLIENT_TIMEOUTS.leadEvents).toMatchObject({ requestTimeoutMs: 2_000, maxAttempts: 1 });
    // Only LeadStream publishes, and only on that bus.
    expect(GRANTED_BUS_ARN).toBe(LEAD_EVENTS_BUS_ARN);
    const publishers = Object.entries(SIGNUP_ROLES).filter(([, role]) => role.grants.some((grant) => grant.actions.includes("events:PutEvents")));
    expect(publishers.map(([name]) => name)).toEqual(["LeadStream"]);
    expect(SIGNUP_ROLES.LeadStream.grants.filter((grant) => grant.actions.includes("events:PutEvents"))).toEqual([{ actions: ["events:PutEvents"], resources: [LEAD_EVENTS_BUS_ARN] }]);
  });

  it("[FL-128] PutEvents carries the source, the type and the detail of the contract; a refused entry is a failure", async () => {
    const sent: PutEventsCommand["input"][] = [];
    let failed = 0;
    const client = { send: async (command: PutEventsCommand) => (sent.push(command.input), { FailedEntryCount: failed, Entries: failed > 0 ? [{ ErrorCode: "InternalFailure" }] : [{ EventId: "e-1" }] }) };
    const publisher = eventBridgeLeadPublisher(client as never);
    await publisher.publish(blocked);
    expect(sent).toEqual([{ Entries: [{ EventBusName: "demos-leads", Source: "craftech.demos", DetailType: "cuenta.bloqueada", Detail: JSON.stringify({ version: 1, demo: "cuadrilla", cuentaId: "sub-7", email: "ana@correo-ficticio.mx", ocurrioEn: AT.toISOString() }) }] }]);
    failed = 1;
    await expect(publisher.publish(blocked)).rejects.toMatchObject({ name: "InternalFailure" });
  });

  it("[FL-128] the detail refuses what the contract does not name, and an address in upper case", () => {
    expect(LeadEventDetail.safeParse({ ...blocked.detail, extra: 1 }).success).toBe(false);
    expect(LeadEventDetail.safeParse({ ...blocked.detail, email: "Ana@x.mx" }).success).toBe(false);
    expect(LeadEventDetail.safeParse({ ...blocked.detail, demo: "brain" }).success).toBe(false);
  });

  it("[FL-128] excludes staff and invited guests, @craftech.io, the SES simulator, origin QA, automation and no contact consent", () => {
    const base = { email: "ana@correo-ficticio.mx", origin: "WEB" as const, contactAccepted: true, signupGuest: true };
    expect(leadEventExclusion(base)).toBeUndefined();
    expect(leadEventExclusion({ ...base, signupGuest: false })).toBe("NOT_SIGNUP_GUEST");
    expect(leadEventExclusion({ ...base, email: "ana@craftech.io" })).toBe("INTERNAL_DOMAIN");
    expect(leadEventExclusion({ ...base, email: "ana@ventas.craftech.io" })).toBe("INTERNAL_DOMAIN");
    expect(leadEventExclusion({ ...base, email: "success+qa-1@simulator.amazonses.com" })).toBe("SES_SIMULATOR");
    expect(leadEventExclusion({ ...base, origin: "QA" })).toBe("QA_ORIGIN");
    expect(leadEventExclusion({ ...base, automation: true })).toBe("AUTOMATION");
    expect(leadEventExclusion({ ...base, contactAccepted: false })).toBe("NO_CONTACT_CONSENT");
  });

  it("[FL-128] best effort: a failure is one line with the type and the cuentaId, never the address, and it never throws", async () => {
    const lines: string[] = [];
    const log = createLogger({ level: "debug", sink: (line) => void lines.push(line) });
    const publisher = memoryLeadEventPublisher();
    expect(await publishLeadEvent(publisher, log, blocked, "cuenta.bloqueada")).toBe("PUBLISHED");
    publisher.failWith = "TimeoutError";
    expect(await publishLeadEvent(publisher, log, blocked, "cuenta.bloqueada")).toBe("FAILED");
    expect(await publishLeadEvent(publisher, log, "NO_CONTACT_CONSENT", "lead.registrado")).toBe("NO_CONTACT_CONSENT");
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.map((line) => [line.message, line.metric ?? line.reason])).toEqual([
      ["lead.event.published", "LeadEventPublished"],
      ["lead.event.not_published", "LeadEventNotPublished"],
      ["lead.event.excluded", "NO_CONTACT_CONSENT"],
    ]);
    expect(lines.join("\n")).not.toMatch(/correo-ficticio/i);
    expect(publisher.published).toHaveLength(1);
  });
});
