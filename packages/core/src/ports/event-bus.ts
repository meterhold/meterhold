import type { DomainEvent } from "../domain/types.js";

export interface EventBusPort {
  publish(event: DomainEvent): Promise<void>;
}
