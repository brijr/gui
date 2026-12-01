import type { GuiApi } from '../../../shared/ipc'

// Read `window.gui` on each access rather than binding it once at module load, so tests that
// import renderer modules in the same process each see their own `window.gui` stand-in.
export const gui: GuiApi = new Proxy({} as GuiApi, {
  get: (_target, prop) => Reflect.get(window.gui, prop),
})
