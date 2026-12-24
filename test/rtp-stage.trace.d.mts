export class PacketRing {
  constructor(size?: number)
  add(stamp: number, ...at: number[]): void
  rows(): number[][]
}
export function controlSpans(limit?: number): {
  begin(method: string, clients: number): () => void
  rows(): [string, number, number, number | null][]
}
