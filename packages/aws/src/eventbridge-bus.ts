import { PutEventsCommand, type EventBridgeClient } from "@aws-sdk/client-eventbridge";
import type { DomainEvent, EventBusPort } from "@meterhold/core";

export class EventBridgeBus implements EventBusPort {
  constructor(
    private readonly client: EventBridgeClient,
    private readonly busName: string,
    private readonly controlPlaneBusName?: string,
  ) {}

  async publish(event: DomainEvent): Promise<void> {
    const detail = JSON.stringify(event.detail);
    const entries = [
      {
        Source: event.source,
        DetailType: event.detailType,
        Detail: detail,
        EventBusName: this.busName,
      },
    ];
    if (this.controlPlaneBusName) {
      entries.push({
        Source: event.source,
        DetailType: event.detailType,
        Detail: detail,
        EventBusName: this.controlPlaneBusName,
      });
    }
    await this.client.send(new PutEventsCommand({ Entries: entries }));
  }
}
