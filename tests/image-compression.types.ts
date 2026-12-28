/**
 * Compile-time contract check: the adapter's structural codec types must remain
 * assignable to the core's public types. Executed by `tsc` (typecheck:test).
 */
import type { CompressionOptions, ImageCompressionConfig } from '@gkzlabs/image-compression';
import type { CompressionCodecsBundle, CompressionCodecsOptions, CompressionPreset } from '../src/image-compression.js';

type Assert<T extends true> = T;
type BundleCodecs = CompressionCodecsBundle['codecs'];

export type CodecsAssignableToOptions = Assert<
  BundleCodecs extends NonNullable<CompressionOptions['codecs']> ? true : false
>;
export type CodecsAssignableToConfig = Assert<
  BundleCodecs extends NonNullable<ImageCompressionConfig['codecs']> ? true : false
>;
export type AcceleratorAssignable = Assert<
  NonNullable<CompressionCodecsBundle['accelerator']> extends NonNullable<
    CompressionOptions['accelerator']
  >
    ? true
    : false
>;

export const presetCheck: CompressionPreset = 'fast';
export const presetOptionCheck: CompressionCodecsOptions = { preset: 'small' };
