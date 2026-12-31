// src/connectors/connection-card-lifecycle.ts -- one service's card in Settings, under Apps (Connect,
// Manage, Disconnect) as ONE lifecycle.
// What the server says (`read_*`: every read of GET /connect, which is the truth) and what the person does
// (`connect_press`, `disconnect_press`) are its events.
//
//   idle           not connected: Connect is offered
//   connecting     Connect (or Finish connecting) was pressed and the browser is on its way to the
//                  service: the link is disabled, so a second press is not a second flow. A page
//                  shown again (the back button restores it as it was) is `idle` again
//   connected      at least one approval is in place
//   disconnecting  the person confirmed Disconnect: it stays so until a read CONFIRMS it, and a
//                  read that still says connected is believed
//   refused        the service said the team has no access: no Connect, whatever else is pressed
//   error          the card could not be read: the person is told, and may try again
//
// The card component is src/connectors/connections.tsx (Connections); the table is decided in
// connection-card-lifecycle.test.ts.

import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";
import type { Card } from "./connect.ts";

export type ConnectionCardState =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnecting"
  | "refused"
  | "error";
export type ConnectionCardEvent =
  | "connect_press"
  | "page_shown"
  | "read_connected"
  | "read_unconnected"
  | "read_refused"
  | "read_failed"
  | "disconnect_press"
  | "disconnect_done"
  | "disconnect_failed";

export const connectionCard = defineLifecycle<
  ConnectionCardState,
  ConnectionCardEvent
>({
  name: "connection_card",
  initial: "idle",
  events: [
    "connect_press",
    "page_shown",
    "read_connected",
    "read_unconnected",
    "read_refused",
    "read_failed",
    "disconnect_press",
    "disconnect_done",
    "disconnect_failed",
  ],
  states: {
    idle: {
      on: {
        connect_press: { to: "connecting", effects: ["leave-for-service"] },
        read_connected: { to: "connected" },
        read_unconnected: { to: "idle" },
        read_refused: { to: "refused" },
        read_failed: { to: "error" },
      },
    },
    connecting: {
      on: {
        page_shown: { to: "idle" },
        read_connected: { to: "connected" },
        read_unconnected: { to: "idle" },
        read_refused: { to: "refused" },
        read_failed: { to: "error" },
      },
    },
    connected: {
      on: {
        connect_press: { to: "connecting", effects: ["leave-for-service"] },
        read_connected: { to: "connected" },
        read_unconnected: { to: "idle" },
        read_refused: { to: "refused" },
        read_failed: { to: "connected" },
        disconnect_press: { to: "disconnecting", effects: ["send-disconnect"] },
      },
    },
    disconnecting: {
      on: {
        read_connected: { to: "connected" },
        read_unconnected: { to: "idle" },
        read_refused: { to: "refused" },
        read_failed: { to: "error" },
        disconnect_done: { to: "disconnecting", effects: ["read-again"] },
        disconnect_failed: { to: "connected", effects: ["say-failed"] },
      },
    },
    refused: {
      on: {
        read_connected: { to: "connected" },
        read_unconnected: { to: "idle" },
        read_refused: { to: "refused" },
        read_failed: { to: "refused" },
      },
    },
    error: {
      on: {
        connect_press: { to: "connecting", effects: ["leave-for-service"] },
        read_connected: { to: "connected" },
        read_unconnected: { to: "idle" },
        read_refused: { to: "refused" },
        read_failed: { to: "error" },
      },
    },
  },
});

/** The event a card's read of the server is: its rows say connected (some), refused, or neither. */
export function readEvent(
  card: Pick<Card, "refused" | "some"> | null | undefined,
): ConnectionCardEvent {
  if (!card) return "read_failed";
  if (card.refused) return "read_refused";
  return card.some ? "read_connected" : "read_unconnected";
}
