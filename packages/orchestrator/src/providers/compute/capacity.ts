/** What a host can hold. */
export interface ServerSize {
  cpus: number;
  /** GiB. */
  memory: number;
  /** GiB of local disk. */
  storage: number;
}

export interface HostCapacity {
  size: ServerSize;
  /** How messages name it, already quoted: `` `cpx32` `` or "stated capacity". */
  label: string;
}
