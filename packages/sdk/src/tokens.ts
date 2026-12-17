const encoder = new TextEncoder();

export function estimateTokensFromText(text: string): number {
  return Math.ceil(encoder.encode(text).byteLength / 3.5);
}
