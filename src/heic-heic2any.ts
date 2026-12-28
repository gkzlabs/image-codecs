/**
 * Optional HEIC decoder loader for `heic2any`.
 *
 * This is the only module that contains the sibling literal `import('heic2any')`
 * so consumer bundlers resolve the optional peer only when this subpath is used.
 */
export async function loadHeic2Any(): Promise<unknown> {
  return import('heic2any');
}
