import type { Identity } from './types.js';

/** @public The isolated phone dependency tree consumes this client contract. */
export type RoomViewClientOptions = {
  readonly baseUrl: string;
  readonly publicOrigin?: string;
  readonly identity: Pick<Identity, 'secretKey' | 'publicKey'>;
  readonly fetch?: typeof fetch;
  readonly onPhysicalRequest?: (request: {
    readonly method: 'GET' | 'POST';
    readonly path: string;
  }) => void;
};

/** @public The isolated phone dependency tree consumes this client contract. */
export class RoomViewHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Room view request failed (${status} ${code})`);
    this.name = 'RoomViewHttpError';
  }
}

export * from '@beeline/api-contract/phone';
