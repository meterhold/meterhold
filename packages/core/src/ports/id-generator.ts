export interface IdGeneratorPort {
  newReservationId(): string;
}

export function createRandomIdGenerator(): IdGeneratorPort {
  return {
    newReservationId() {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      let hex = "";
      for (const byte of bytes) {
        hex += byte.toString(16).padStart(2, "0");
      }
      return `res_${hex}`;
    },
  };
}
