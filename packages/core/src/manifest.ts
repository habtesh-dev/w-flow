import fs from 'node:fs';
import { z } from 'zod';
import { type HexSha256, parseHexSha256 } from './addresses.js';
import { WasmManifestError } from './errors.js';

const WasmManifestSchema = z.object({
  contract: z.string().min(1),
  version: z.string().min(1),
  protocolVersion: z.number().int().positive(),
  rustc: z.string().min(1),
  sorobanSdk: z.string().min(1),
  stellarCli: z.string().min(1),
  target: z.string().min(1),
  wasmPath: z.string().min(1),
  expectedWasmSizeBytes: z.number().int().positive(),
  expectedWasmSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'expectedWasmSha256 must be a lowercase 64-char hex SHA-256'),
});

export interface WasmManifest {
  readonly contract: string;
  readonly version: string;
  readonly protocolVersion: number;
  readonly rustc: string;
  readonly sorobanSdk: string;
  readonly stellarCli: string;
  readonly target: string;
  readonly wasmPath: string;
  readonly expectedWasmSizeBytes: number;
  readonly expectedWasmSha256: HexSha256;
}

/**
 * Pure parser and validator for contracts/wflow-vault/wasm-manifest.json content.
 */
export function parseWasmManifest(input: string | unknown): WasmManifest {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new WasmManifestError(
        `Failed to parse wasm-manifest JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const parsed = WasmManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new WasmManifestError(`Invalid wasm-manifest schema: ${parsed.error.message}`);
  }

  return {
    ...parsed.data,
    expectedWasmSha256: parseHexSha256(parsed.data.expectedWasmSha256, 'expectedWasmSha256'),
  };
}

/**
 * Load and validate a pinned wasm-manifest.json file from disk.
 */
export function loadWasmManifest(manifestPath: string): WasmManifest {
  if (!fs.existsSync(manifestPath)) {
    throw new WasmManifestError(`Pinned wasm manifest not found at: ${manifestPath}`);
  }
  const content = fs.readFileSync(manifestPath, 'utf8');
  return parseWasmManifest(content);
}

/**
 * Primary WFlowVault identity verification gate: observed on-chain executable Wasm hash
 * MUST match the pinned manifest SHA-256 exactly.
 */
export function assertObservedWasmHashMatches(
  observedHashHex: string,
  expectedHashHex: HexSha256,
): void {
  let normalizedObserved: HexSha256;
  try {
    normalizedObserved = parseHexSha256(observedHashHex.toLowerCase(), 'observedWasmHash');
  } catch (err) {
    throw new WasmManifestError(
      err instanceof Error ? err.message : 'Invalid observed Wasm hash format',
      { observedHashHex },
    );
  }

  if (normalizedObserved !== expectedHashHex) {
    throw new WasmManifestError(
      `Vault Wasm hash mismatch: observed ${normalizedObserved} !== expected ${expectedHashHex}`,
      {
        observedWasmHash: normalizedObserved,
        expectedWasmHash: expectedHashHex,
      },
    );
  }
}
