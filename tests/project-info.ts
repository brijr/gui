import type { ProjectInfo } from '../src/shared/types'

/** A project as Gui knows it once it's open, with nothing found but what `patch` says. */
export const projectInfo = (patch: Partial<ProjectInfo> = {}): ProjectInfo => ({
  root: '/projects/app',
  name: 'app',
  packageManager: 'npm',
  devCommand: 'npm run dev',
  devScript: null,
  appDir: null,
  custom: null,
  productionScript: null,
  expo: null,
  ...patch,
})
