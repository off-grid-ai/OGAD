// @echogarden/espeak-ng-emscripten ships no types: an Emscripten factory that resolves to the module.
declare module '@echogarden/espeak-ng-emscripten' {
  const initialize: () => Promise<unknown>
  export default initialize
}
