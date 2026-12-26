import { join } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import { exists, type PackageJson } from './project'
import { modulesFolders } from './start-programs'
import { wslFolder } from './wsl'

/** What `npm run` finds a package's program as, in a `node_modules/.bin`. */
const binFiles = (dir: string) => (IS_WINDOWS && !wslFolder(dir) ? ['.cmd', '.exe'] : [''])
/** A real app has a few hundred at most; the project writes the list. */
const MAX_PACKAGES = 1000

/** Whether `npm run` in `dir` finds the program: in its node_modules/.bin, or one further up. */
export async function hasProgram(dir: string, bin: string): Promise<boolean> {
  for (const modules of modulesFolders(dir)) {
    for (const file of binFiles(dir))
      if (await exists(join(modules, '.bin', bin + file))) return true
  }
  return false
}

/** Whether every package `pkg` (the package.json in `dir`) asks for is there to be used. */
export async function hasPackages(dir: string, pkg: PackageJson): Promise<boolean> {
  const optional = Object.keys(pkg.optionalDependencies ?? {})
  const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
    .filter((name) => /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name) && !optional.includes(name))
    .slice(0, MAX_PACKAGES)
  const folders = modulesFolders(dir)
  const has = async (name: string) => {
    for (const modules of folders) if (await exists(join(modules, name))) return true
    return false
  }
  return (await Promise.all(names.map(has))).every(Boolean)
}

/**
 * What packages with a part built for one system say when only another system's is installed: a
 * node_modules copied from another computer, or shared with a container. An install adds this
 * one's. (Not a part that was compiled there, as an install leaves that as it is.)
 */
const OTHER_SYSTEM = [
  // Rolldown (Vite 8), Tailwind, Rspack, Oxc; Rollup's (Vite 7) has the second sentence only
  /Cannot find native binding/,
  /npm has a bug related to optional dependencies/,
  /You installed esbuild for another platform/,
  /The package "@esbuild\/[\w-]+" could not be found/,
  // Lightning CSS, and others that load the file by its name
  /Cannot find module '[^']*\b(?:darwin|linux|win32)-(?:arm64|x64)[^']*'/,
]

export const isForOtherSystem = (line: string) => OTHER_SYSTEM.some((message) => message.test(line))
