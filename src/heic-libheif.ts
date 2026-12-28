/**
 * Optional HEIC decoder loader for `libheif-js`.
 *
 * Uses the browser wasm-bundle entry (`libheif-js/wasm-bundle`) so consumer
 * bundlers resolve the WASM path correctly.
 */
export async function loadLibheif(): Promise<unknown> {
  return import('libheif-js/wasm-bundle');
}
